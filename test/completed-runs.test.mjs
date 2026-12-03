import test from "node:test";
import assert from "node:assert/strict";
import { CompletedRuns } from "../core/server/completed-runs.mjs";
import { RunFeed } from "../core/server/run-feed.mjs";

const run = (runId, retainedBytes) => ({ runId, feed: { retainedBytes } });

test("已完成的回放按总权重淘汰，超大轮次不挤走仍能续接的记录", () => {
  const cache = new CompletedRuns({ maxRuns: 3, maxBytes: 1000 });
  cache.set("a", run("a1", 300));
  cache.set("b", run("b1", 300));
  cache.set("c", run("c1", 300));
  cache.set("a", run("a2", 500));
  assert.equal(cache.get("b"), undefined, "替换后的会话按新的完成顺序保留");
  assert.equal(cache.get("a").runId, "a2");
  assert.equal(cache.retainedBytes, 800);
  cache.set("big", run("big1", 1100));
  assert.equal(cache.get("big"), undefined);
  assert.equal(cache.size, 2);
  cache.set("d", run("d1", 80));
  cache.set("e", run("e1", 80));
  assert.equal(cache.get("c"), undefined, "小轮次仍遵循数量上限");
  cache.set("a", run("a3", 1100));
  assert.equal(cache.get("a"), undefined, "超大新轮次不会退回之前已结束的旧轮次");
  assert.equal(cache.retainedBytes, 160);
});

test("服务空闲时按最早截止时间清理，续接读取不延长保留时间", (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 100 });
  const cache = new CompletedRuns({ ttlMs: 20 });
  cache.set("a", run("r1", 100));
  t.mock.timers.tick(10);
  cache.set("b", run("r2", 200));
  assert.equal(cache.get("a").endedAt, 100);
  t.mock.timers.tick(10);
  assert.equal(cache.size, 1, "无需新任务或读取触发到期清理");
  assert.equal(cache.retainedBytes, 200);
  t.mock.timers.tick(10);
  assert.equal(cache.size, 0);
  assert.equal(cache.retainedBytes, 0);
  cache.set("c", run("r3", 300));
  cache.delete("c");
  assert.equal(cache.get("c"), undefined);
  assert.equal(cache.retainedBytes, 0);
});

test("缓存权重包含嵌套的长工具输出与图片", () => {
  const feed = new RunFeed();
  const data = "x".repeat(10000);
  feed.emit({ type: "user", images: [{ mediaType: "image/png", data }] });
  const first = feed.retainedBytes;
  assert.ok(first >= 2 * data.length);
  feed.emit({ type: "subagent_event", event: { type: "tool_result", text: data } });
  assert.ok(feed.retainedBytes >= first + 2 * data.length);
});
