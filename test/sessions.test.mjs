// 会话日志的崩溃恢复：半行 JSONL / 空行 / 非法行都不能让列表或上下文重建炸掉
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { Sessions } from "../core/sessions.mjs";
import { buildHistory, budgetOf } from "../core/context.mjs";
import { tmpDir } from "./helpers.mjs";

test("REL-001：半行 JSONL（断电/拔盘）读取不炸，坏行标记后跳过", () => {
  const dir = tmpDir("ua-sess-");
  const s = new Sessions(dir);
  const id = s.create("s");
  s.append(id, { type: "user", text: "第一句" });
  s.append(id, { type: "assistant_message", text: "第一句的回复" });
  // 模拟写盘写到一半断电：末尾是一条不完整 JSON
  fs.appendFileSync(path.join(dir, `${id}.jsonl`), '{"type":"user","text":"写到一半', "utf8");
  const evs = s.read(id);
  assert.equal(evs[0].type, "user");
  assert.equal(evs[1].type, "assistant_message");
  assert.equal(evs.at(-1).type, "corrupt", "坏行要标成 corrupt，不能整份读不出来");
  // 上下文重建只认已知类型，corrupt 行不应让它抛错或变成用户消息
  const msgs = buildHistory(evs);
  assert.ok(msgs.length >= 2);
  assert.ok(msgs.every((m) => m.role !== "user" || !String(m.text).includes("写到一半")));
});

test("REL-001：忽略空白行，跨块读取标题时不扫描后续日志", (t) => {
  const dir = tmpDir("ua-sess-");
  const s = new Sessions(dir);
  const id = s.create("s");
  fs.appendFileSync(path.join(dir, `${id}.jsonl`), '\n\n   \n{"type":"user","text":"ok"}\n\n', "utf8");
  const evs = s.read(id);
  assert.equal(evs.length, 1);
  assert.equal(evs[0].type, "user");
  assert.equal(s.list()[0].title, "ok");

  const file = s.fileOf(id);
  const text = "开头🧭" + "中文".repeat(2000);
  const head = " \r\n" + JSON.stringify({ type: "user", text }) + "\r\n";
  fs.writeFileSync(file, head + '{"type":"done"}\n'.repeat(8000));
  const readSync = fs.readSync;
  let bytes = 0;
  t.mock.method(fs, "readSync", (...args) => {
    const count = readSync(...args);
    bytes += count;
    return count;
  });
  assert.equal(s.list()[0].title, text.slice(0, 40));
  assert.ok(bytes >= Buffer.byteLength(head) && bytes < Buffer.byteLength(head) + 8192);
  fs.writeFileSync(file, '{"type":"user","text":"无换行"}');
  assert.equal(s.list()[0].title, "无换行");
});

test("会话索引保留旧日志坐标、回退区间和完整上下文预算", () => {
  const s = new Sessions(tmpDir("ua-sess-"));
  const id = s.create();
  const first = { type: "user", text: "旅途中🙂" };
  const last = { type: "user", text: "继续".repeat(100_000) + "🧭" };
  const rows = [
    "  ", JSON.stringify(first), '{坏行', "null",
    JSON.stringify({ type: "assistant_message", text: "旧输出" }),
    JSON.stringify({ type: "rewind", atIndex: 0 }),
    JSON.stringify({ type: "turn_context", text: "新现场" }),
    JSON.stringify(last),
  ];
  fs.writeFileSync(s.fileOf(id), rows.join("\r\n"));
  const options = { limitTokens: 10000, windowTokens: 12000, overheadTokens: 30 };
  const firstPage = s.page(id, { limit: 2, beforeLog: 6, budgetOptions: options });
  assert.deepEqual(firstPage.events.map((event) => event._log), [4, 5]);
  assert.equal(firstPage.total, 3);
  assert.equal(firstPage.from, 1);
  assert.equal(firstPage.interrupted, true);
  assert.deepEqual(firstPage.budget, budgetOf(buildHistory(s.read(id)), options));
  assert.deepEqual(s.page(id, { before: 1, limit: 2 }).events, [{ ...first, _log: 0 }]);
  assert.deepEqual(s.page(id, { limit: 1 }).events, [{ ...last, _log: 6 }]);
  assert.equal(s.budget(id, { limitTokens: 1000000 }).over, false);
  assert.equal(s.budget(id, { limitTokens: 10000 }).over, true);
});

test("翻页只读取选中记录，追加和回退后继续复用字节索引", (t) => {
  const s = new Sessions(tmpDir("ua-sess-"));
  const id = s.create();
  const write = (events) => fs.writeFileSync(s.fileOf(id), events.map((event) => JSON.stringify(event)).join("\n") + "\n");
  const short = Array.from({ length: 30 }, (_, n) => ({ type: "user", text: "页内消息 " + n }));
  write([...short, { type: "assistant_message", text: "大".repeat(300_000) }]);
  s.page(id, { limit: 2 });
  s.append(id, { type: "rewind", atIndex: 29 });
  s.append(id, { type: "user", text: "回退之后" });
  const realRead = fs.readSync;
  let bytes = 0;
  t.mock.method(fs, "readSync", (...args) => {
    const n = realRead(...args);
    bytes += n;
    return n;
  });
  const page = s.page(id, { limit: 3 });
  assert.deepEqual(page.events.map((event) => event._log), [29, 31, 32]);
  assert.ok(bytes < 1024, `被回退的长记录无需读取，实读 ${bytes} 字节`);
  assert.deepEqual(s.page(id, { before: page.from, limit: 2 }).events.map((event) => event._log), [27, 28]);
  assert.equal(s.page(id, { limit: 1, beforeLog: 32 }).events[0].type, "rewind");
  fs.writeFileSync(s.fileOf(id), '{"type":"done"}\n');
  assert.equal(s.page(id).events[0].type, "done", "外部重写后按新文件重建");
  assert.equal(s.page(id).interrupted, false);
  s.remove(id);
  assert.deepEqual(s.page(id).events, []);
});

test("FAT32 时间戳跨过两秒刻度后重新核对同大小日志", (t) => {
  const s = new Sessions(tmpDir("ua-sess-"));
  const id = s.create();
  fs.writeFileSync(s.fileOf(id), '{"type":"user","text":"旧"}\n');
  const realStat = fs.fstatSync;
  const tick = 1796230000000;
  let now = tick + 100;
  t.mock.method(Date, "now", () => now);
  t.mock.method(fs, "fstatSync", (fd) => ({ ...realStat(fd), ctimeMs: 1, mtimeMs: tick }));
  assert.equal(s.page(id).events[0].type, "user");
  fs.writeFileSync(s.fileOf(id), '{"type":"done","text":"新"}\n');
  now = tick + 2000;
  const refreshed = s.page(id);
  assert.equal(refreshed.events[0].type, "done");
  assert.equal(refreshed.interrupted, false);
});

test("收尾预算复用索引，只读保留的上下文和最后一份摘要", (t) => {
  const s = new Sessions(tmpDir("ua-sess-"));
  const id = s.create();
  const rows = [
    { type: "user", text: "被摘要覆盖的旧内容".repeat(80_000) },
    { type: "compact", atIndex: 1, summary: "已被替代" },
    { type: "user", text: "保留这轮", images: [{}] },
    { type: "turn_context", text: "时间和计划" },
    { type: "assistant_message", text: "查看文件" },
    { type: "tool_call", id: "t1", name: "fs_read", args: { path: "test.txt" } },
    { type: "tool_result", id: "t1", name: "fs_read", text: "结果" },
    { type: "compact", atIndex: 2, summary: "当前摘要", keepUsers: [{ text: "保留的用户原话" }] },
    { type: "user", text: "被回退的旧内容".repeat(80_000) },
    { type: "rewind", atIndex: 7 },
  ];
  const file = s.fileOf(id);
  fs.writeFileSync(file, rows.map((e) => JSON.stringify(e)).join("\r\n") + "\r\n");
  assert.deepEqual(s.read(id, { index: true }), rows);
  s.append(id, { type: "user", text: "新消息" });
  s.append(id, { type: "assistant_message", text: "新回复" });
  s.append(id, { type: "done" });
  const options = { limitTokens: 12000, overheadTokens: 15 };
  const realRead = fs.readSync;
  let bytes = 0;
  t.mock.method(fs, "readSync", (...args) => {
    const n = realRead(...args);
    bytes += n;
    return n;
  });
  const compare = () => assert.deepEqual(s.budget(id, options), budgetOf(buildHistory(s.read(id)), options));
  compare();
  assert.ok(bytes < 4096, `压缩和回退后只需读取活动上下文，实读 ${bytes} 字节`);
  s.append(id, { type: "rewind", atIndex: 2 });
  compare(); // 摘要标记本身被后续回退覆盖时，沿用完整重放的摘要选择规则。
  fs.appendFileSync(file, '{"type":"compact","atIndex":13,"summary":"外部追加的摘要"}\n');
  s.append(id, { type: "user", text: "接受外部追加后的下一条消息" });
  compare();
});
