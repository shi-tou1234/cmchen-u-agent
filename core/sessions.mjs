// 会话追加日志（JSONL，全在 U 盘 data/sessions/）。core/sessions.mjs
import fs from "node:fs";
import path from "node:path";
import { nowTs } from "./util.mjs";
import { budgetFromUsage } from "./context.mjs";
import { parseLogEvent, sameLogVersion, SessionIndex } from "./session-index.mjs";

const MAX_INDEXES = 8;
const MAX_INDEXED_EVENTS = 160_000;

// 只读文件头部取首行标题：会话一多，列表每次都整读所有日志太亏（U 盘上尤其）
function firstLineTitle(fp) {
  try {
    const fd = fs.openSync(fp, "r");
    try {
      const buf = Buffer.alloc(8192);
      const n = fs.readSync(fd, buf, 0, buf.length, 0);
      const chunk = buf.subarray(0, n).toString("utf8");
      const first = chunk.split("\n").find((l) => l.trim());
      if (first && chunk.includes("\n")) {
        const ev = JSON.parse(first);
        return ev?.text?.slice(0, 40) || "";
      }
      // 8KB 里没有换行 = 首行超长或被截断（罕见）：退回整读
      const full = fs.readFileSync(fp, "utf8").split("\n").find((l) => l.trim());
      const ev = full && JSON.parse(full);
      return ev?.text?.slice(0, 40) || "";
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return "";
  }
}

export class Sessions {
  constructor(dir) {
    this.dir = dir;
    this._headCache = new Map(); // 文件名 → { mtimeMs, size, title }：没变过的文件不重读
    this._indexes = new Map();
    fs.mkdirSync(dir, { recursive: true });
  }

  fileOf(id) {
    if (!/^[a-z0-9_-]+$/i.test(id)) throw new Error("非法会话 id");
    return path.join(this.dir, `${id}.jsonl`);
  }

  create(prefix = "s") {
    const id = `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    fs.writeFileSync(this.fileOf(id), "", "utf8");
    return id;
  }

  append(id, event) {
    if (!fs.existsSync(this.dir)) fs.mkdirSync(this.dir, { recursive: true }); // 运行中目录被删时自愈
    const file = this.fileOf(id);
    const record = { ts: nowTs(), ...event };
    const line = JSON.stringify(record) + "\n";
    const index = this._indexes.get(id);
    if (!index?.terminated) {
      this._indexes.delete(id);
      fs.appendFileSync(file, line, "utf8");
      return;
    }
    // 用同一个句柄验证写入前后的版本，避免把别的进程的修改误当成本次追加。
    this._indexes.delete(id);
    const fd = fs.openSync(file, "a");
    try {
      let before;
      try { before = fs.fstatSync(fd); } catch {}
      fs.appendFileSync(fd, line, "utf8");
      if (!before || !index.matches(before)) return;
      let after;
      try { after = fs.fstatSync(fd); } catch { return; }
      if (after.size !== before.size + Buffer.byteLength(line)) return;
      index.add(record, before.size, after.size - 1);
      index.setVersion(after);
      this.#rememberIndex(id, index);
    } finally {
      fs.closeSync(fd);
    }
  }

  read(id, { index = false } = {}) {
    if (index) return this.#indexed(id, { collect: true }, (_index, _fd, events) => events);
    const f = this.fileOf(id);
    if (!fs.existsSync(f)) return [];
    return fs
      .readFileSync(f, "utf8")
      .split("\n")
      .filter((l) => l.trim())
      .map(parseLogEvent);
  }

  #rememberIndex(id, index) {
    this._indexes.delete(id);
    if (index.visible.length > MAX_INDEXED_EVENTS) return;
    this._indexes.set(id, index);
    let total = 0;
    for (const cached of this._indexes.values()) total += cached.visible.length;
    for (const [oldest, cached] of this._indexes) {
      if (this._indexes.size <= MAX_INDEXES && total <= MAX_INDEXED_EVENTS) break;
      this._indexes.delete(oldest);
      total -= cached.visible.length;
    }
  }

  #indexed(id, { measure = false, collect = false }, read) {
    const file = this.fileOf(id);
    let fd;
    try {
      fd = fs.openSync(file, "r");
    } catch (e) {
      if (e.code !== "ENOENT") throw e;
      this._indexes.delete(id);
      const empty = new SessionIndex(null);
      empty.usage = { chars: 0, tokens: 0 };
      return read(empty, null, []);
    }
    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        const version = fs.fstatSync(fd);
        let index = this._indexes.get(id);
        let events;
        if (collect || !index?.matches(version)) {
          ({ index, events } = SessionIndex.scan(fd, version, collect || measure));
        }
        if (measure && !index.usage) index.measure(fd, events);
        const result = read(index, fd, events);
        if (sameLogVersion(version, fs.fstatSync(fd))) {
          this.#rememberIndex(id, index);
          return result;
        }
        this._indexes.delete(id);
      }
      throw new Error("读取会话期间日志发生变化");
    } finally {
      fs.closeSync(fd);
    }
  }

  page(id, { before = Infinity, limit = Infinity, beforeLog = Infinity, budgetOptions } = {}) {
    return this.#indexed(id, { measure: !!budgetOptions }, (index, fd, parsed) => {
      const total = index.beforeLog(beforeLog);
      const to = Math.floor(Math.min(before, total));
      const from = Math.max(0, to - Math.floor(limit));
      return {
        events: index.readPage(fd, from, to, parsed),
        total,
        from,
        interrupted: index.interrupted,
        ...(budgetOptions ? { budget: budgetFromUsage(index.usage, budgetOptions) } : {}),
      };
    });
  }

  budget(id, options) {
    return this.#indexed(id, { measure: true }, (index) => budgetFromUsage(index.usage, options));
  }

  remove(id) {
    fs.rmSync(this.fileOf(id), { force: true });
    this._indexes.delete(id);
    this._headCache.delete(`${id}.jsonl`);
  }

  // 从某条消息处「分叉」出一份新会话（原会话不动）：复制 0..atIndex 的事件 + 一条 fork 标记。
  // 玩法：想试另一条路又不想弄脏主线时用；分叉后输入框会带回那条消息的原文。
  fork(id, atIndex) {
    const src = this.read(id);
    if (!src.length) throw new Error("会话不存在");
    const at = Number(atIndex);
    if (!Number.isInteger(at) || at < 0 || at >= src.length) throw new Error("分叉位置不对");
    const newId = this.create("s");
    const lines = src.slice(0, at + 1).map((e) => JSON.stringify(e)).join("\n") + "\n";
    fs.appendFileSync(this.fileOf(newId), lines + JSON.stringify({ ts: nowTs(), type: "fork", from: id, atIndex: at }) + "\n", "utf8");
    return newId;
  }

  list() {
    const files = fs.readdirSync(this.dir).filter((f) => f.endsWith(".jsonl"));
    const seen = new Set(files);
    for (const k of this._headCache.keys()) if (!seen.has(k)) this._headCache.delete(k); // 删过的会话不再占缓存
    return files
      .map((f) => {
        const fp = path.join(this.dir, f);
        const st = fs.statSync(fp);
        let hit = this._headCache.get(f);
        if (!hit || hit.mtimeMs !== st.mtimeMs || hit.size !== st.size) {
          hit = { mtimeMs: st.mtimeMs, size: st.size, title: firstLineTitle(fp) };
          this._headCache.set(f, hit);
        }
        return { id: f.replace(/\.jsonl$/, ""), title: hit.title, mtime: st.mtimeMs, size: st.size };
      })
      .sort((a, b) => b.mtime - a.mtime);
  }
}
