import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { setImmediate } from "node:timers/promises";
import { RunFeed } from "../core/server/run-feed.mjs";
import { createGenerationStats, recordGeneration } from "../public/js/metrics.js";

class Response extends EventEmitter {
  writes = [];
  blocked = false;
  writableEnded = false;

  write(chunk) {
    this.writes.push(chunk);
    return !this.blocked;
  }

  end(chunk) {
    if (chunk) this.writes.push(chunk);
    this.writableEnded = true;
    this.emit("finish");
  }

  events() {
    return this.writes.join("").trim().split("\n\n").filter(Boolean).map((frame) => JSON.parse(frame.slice(6)));
  }
}

test("重连积压分批发送，慢页面等待 drain 时任务和其他页面继续", async () => {
  const feed = new RunFeed();
  const events = Array.from({ length: 300 }, (_, n) => ({ type: "assistant_delta", delta: String(n) }));
  const numbered = events.map((event, n) => ({ ...event, _seq: n + 1 }));
  for (const event of events.slice(0, 256)) feed.emit(event);

  const slow = new Response();
  slow.blocked = true;
  feed.subscribe(slow, { since: 7 });
  assert.equal(slow.writes.length, 1);
  assert.ok(slow.events().length < 249, "只发送首批积压");

  const fast = new Response();
  feed.subscribe(fast, { since: 256 });
  for (const event of events.slice(256)) feed.emit(event);
  feed.finish();
  assert.equal(fast.writableEnded, true);
  assert.deepEqual(fast.events(), numbered.slice(256));
  assert.equal(slow.writableEnded, false);
  assert.equal(slow.writes.length, 1, "背压期间无需为慢连接持续写入");

  slow.blocked = false;
  const finished = once(slow, "finish");
  slow.emit("drain");
  assert.equal(slow.writableEnded, false, "长积压让出事件循环，再发送后续批次");
  await finished;
  assert.deepEqual(slow.events(), numbered.slice(7));
  assert.equal(slow.listenerCount("close"), 0);
});

test("慢连接关闭后移除游标和 drain 监听", async () => {
  const feed = new RunFeed();
  feed.emit({ type: "assistant_delta", delta: "text" });
  const res = new Response();
  res.blocked = true;
  feed.subscribe(res);
  assert.equal(res.listenerCount("drain"), 1);
  res.emit("close");
  feed.emit({ type: "done" });
  feed.finish();
  assert.equal(res.listenerCount("drain"), 0);
  await setImmediate();
  assert.equal(res.writes.length, 1);
});

test("按游标补待审批一次，已处理的审批和已结束的流不重复回放", () => {
  const feed = new RunFeed();
  const cleared = { type: "confirm_request", confirmId: "cleared" };
  const waiting = { type: "subagent_event", event: { type: "confirm_request", confirmId: "waiting" } };
  const delta = { type: "assistant_delta", delta: "text" };
  const end = { type: "stream_end", sessionId: "s-test", runId: "run-test" };
  for (const event of [cleared, waiting, delta]) feed.emit(event);
  for (const since of [0, 2]) {
    const live = new Response();
    feed.subscribe(live, { since, isPending: (id) => id === "waiting" });
    assert.deepEqual(live.events(), [since ? waiting : { ...waiting, _seq: 2 }, { ...delta, _seq: 3 }]);
    live.emit("close");
  }
  feed.emit(end);
  feed.finish();
  const replay = new Response();
  const finalEvent = { ...end, replayed: true };
  feed.subscribe(replay, { isPending: () => false, finalEvent });
  assert.deepEqual(replay.events(), [{ ...delta, _seq: 3 }, finalEvent]);
  assert.equal(replay.writableEnded, true);
});

test("打包旧增量后，游标可以从块中间续接，保留原文、生成计时与控制事件", () => {
  const feed = new RunFeed();
  const fast = new Response();
  feed.subscribe(fast);
  const deltas = Array.from({ length: 70 }, (_, i) => ({ type: "assistant_delta", delta: `${i}汉`, at: 1000 + i }));
  for (const delta of deltas) feed.emit(delta);
  const stop = { type: "done", aborted: true, text: "" };
  feed.emit(stop);
  feed.finish();
  assert.equal(feed.seq, 71, "合并片段不重编号");
  assert.deepEqual(fast.events().slice(0, -1).map(({ delta }) => delta), deltas.map(({ delta }) => delta), "已连上的页面仍逐段收到文字");

  const replay = new Response();
  feed.subscribe(replay, { since: 37 });
  const events = replay.events();
  assert.deepEqual(events[0], {
    type: "assistant_delta", delta: deltas.slice(37, 64).map(({ delta }) => delta).join(""), at: 1063, _firstAt: 1037, _seq: 64,
  });
  assert.equal(events.slice(0, -1).map(({ delta }) => delta).join(""), deltas.slice(37).map(({ delta }) => delta).join(""));
  assert.deepEqual(events.at(-1), { ...stop, _seq: 71 });
  const stats = createGenerationStats(900);
  for (const ev of events.slice(0, -1)) recordGeneration(stats, ev.delta, ev.at, ev._firstAt);
  assert.equal(stats.firstAt, 1037);
  assert.equal(stats.lastAt, 1069);
});
