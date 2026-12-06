import fs from "node:fs";
import { buildHistory, historyUsage } from "./context.mjs";
import { nowTs } from "./util.mjs";

export const LOG_TYPES = new Set(["user", "turn_context", "assistant_message", "reasoning", "tool_call", "tool_result", "confirm_request", "confirm_result", "error", "done", "mode", "subagent_start", "subagent_summary", "plan", "change", "change_revert", "rewind", "check", "goal", "goal_check"]);
const CONTEXT_TYPES = new Set(["user", "turn_context", "assistant_message", "tool_call", "tool_result", "rewind", "compact"]);
const READ_BLOCK = 256 * 1024;
const MERGE_GAP = 4096;

export function parseLogEvent(line) {
  try {
    const value = JSON.parse(line);
    if (value && typeof value === "object" && !Array.isArray(value)) return value;
  } catch {}
  return { ts: nowTs(), type: "corrupt", raw: line.slice(0, 200) };
}

export function sameLogVersion(a, b) {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size &&
    a.birthtimeMs === b.birthtimeMs && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
}

function fill(fd, buffer, offset, length) {
  let read = 0;
  while (read < length) {
    const n = fs.readSync(fd, buffer, read, length - read, offset + read);
    if (!n) throw new Error("读取会话期间日志被截断");
    read += n;
  }
}

// 冷读一遍物理行。偏移按字节计算，跨块的长行只在完整后解码。
function scanLines(fd, size, visit, blockSize = READ_BLOCK) {
  const buffer = Buffer.allocUnsafe(Math.min(blockSize, size));
  let start = 0;
  let fragments = [];
  for (let offset = 0; offset < size; offset += blockSize) {
    const length = Math.min(blockSize, size - offset);
    fill(fd, buffer, offset, length);
    const chunk = buffer.subarray(0, length);
    let cursor = 0;
    for (let end; (end = chunk.indexOf(10, cursor)) !== -1;) {
      const tail = chunk.subarray(cursor, end);
      const line = fragments.length ? Buffer.concat([...fragments, tail]) : tail;
      if (visit(line, start, offset + end) === false) return false;
      fragments = [];
      cursor = end + 1;
      start = offset + cursor;
    }
    if (cursor < length) fragments.push(Buffer.from(chunk.subarray(cursor)));
  }
  if (fragments.length) visit(Buffer.concat(fragments), start, size);
  return start === size;
}

export function firstLogLine(fd, size) {
  let first = "";
  scanLines(fd, size, (buffer) => {
    const line = buffer.toString("utf8");
    if (!line.trim()) return;
    first = line;
    return false;
  }, 8192);
  return first;
}

export class SessionIndex {
  constructor(version) {
    this.setVersion(version);
    this.visible = []; // { log: 完整日志下标, start, end: 行的字节区间 }
    this.count = 0;
    this.interrupted = false;
    this.terminated = true;
    this.usage = null;
    this.compact = null;
  }

  setVersion(version) {
    this.version = version;
    // FAT32 的修改时间以两秒为一档。同档中的等长外部改写可能保留整份 stat，
    // 因此这一档结束后重扫一次，再将索引视作稳定。
    const mtime = version?.mtimeMs;
    const now = Date.now();
    this.recheckAfter = mtime % 2000 === 0 && mtime <= now && now < mtime + 2000 ? mtime + 2000 : 0;
  }

  matches(version) {
    return sameLogVersion(this.version, version) && (!this.recheckAfter || Date.now() < this.recheckAfter);
  }

  beforeLog(at) {
    let left = 0;
    let right = this.visible.length;
    while (left < right) {
      const middle = Math.floor((left + right) / 2);
      if (this.visible[middle].log < at) left = middle + 1;
      else right = middle;
    }
    return left;
  }

  add(event, start, end) {
    const log = this.count++;
    if (event.type === "rewind" && Number.isInteger(event.atIndex)) {
      this.visible.length = this.beforeLog(event.atIndex + 1);
    }
    const context = CONTEXT_TYPES.has(event.type);
    if (LOG_TYPES.has(event.type)) this.visible.push({ log, start, end, context });
    if (event.type === "compact") this.compact = { start, end, atIndex: event.atIndex };
    if (event.type === "user") this.interrupted = true;
    else if (event.type === "done" || event.type === "error") this.interrupted = false;
    if (context) this.usage = null;
  }

  static scan(fd, version, collect) {
    const index = new SessionIndex(version);
    const events = collect ? [] : undefined;
    index.terminated = scanLines(fd, version.size, (buffer, start, end) => {
      const line = buffer.toString("utf8");
      if (!line.trim()) return;
      const event = parseLogEvent(line);
      index.add(event, start, end);
      events?.push(event);
    });
    return { index, events };
  }

  measure(fd, events) {
    if (!events) {
      // visible 已按原日志坐标处理回退。重建这份子集时只呈现回退提示，避免重放旧坐标。
      const from = this.compact ? this.beforeLog(this.compact.atIndex || 0) : 0;
      const spans = this.visible.slice(from).filter((span) => span.context);
      events = Array.from(this.#readSpans(fd, spans), (event) => event.type === "rewind" ? { type: "rewind" } : event);
      // 只需最后一份摘要；原文范围已由索引裁好。
      if (this.compact) {
        const [compact] = this.#readSpans(fd, [this.compact]);
        events.push({ ...compact, atIndex: 0 });
      }
    }
    this.usage = historyUsage(buildHistory(events));
  }

  readPage(fd, from, to, parsed) {
    const spans = this.visible.slice(from, to);
    if (parsed) return spans.map(({ log }) => ({ ...parsed[log], _log: log }));
    return Array.from(this.#readSpans(fd, spans), (event, i) => ({ ...event, _log: spans[i].log }));
  }

  *#readSpans(fd, spans) {
    for (let cursor = 0; cursor < spans.length;) {
      const start = spans[cursor].start;
      let end = spans[cursor].end;
      let limit = cursor + 1;
      while (limit < spans.length && spans[limit].start - end <= MERGE_GAP && spans[limit].end - start <= READ_BLOCK) {
        end = spans[limit++].end;
      }
      const buffer = Buffer.allocUnsafe(end - start);
      fill(fd, buffer, start, buffer.length);
      while (cursor < limit) {
        const span = spans[cursor++];
        const line = buffer.toString("utf8", span.start - start, span.end - start);
        yield parseLogEvent(line);
      }
    }
  }
}
