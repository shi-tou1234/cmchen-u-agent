import test from "node:test";
import assert from "node:assert/strict";
import { followChatStream } from "../public/js/chat-stream.js";

function frame(type, _seq, data = {}) {
  return "data: " + JSON.stringify({ type, _seq, ...data }) + "\n\n";
}

async function collect(stream) {
  const events = [];
  for await (const event of stream) events.push(event);
  return events;
}

test("断流只从最后收齐的事件续接，保留原任务并忽略重复事件", async () => {
  const signal = new AbortController().signal;
  const calls = [];
  const events = await collect(followChatStream({
    response: new Response(frame("user", 1) + frame("assistant_delta", 2, { delta: "前半句" }) + 'data: {"type":"assistant_delta","_seq":3'),
    signal,
    getRunId: () => "run-original",
    reopen: async (since, runId) => {
      calls.push({ since, runId });
      return new Response(frame("assistant_delta", 2, { delta: "重复" }) + frame("assistant_delta", 3, { delta: "后半句" }) + frame("stream_end"));
    },
  }));
  assert.deepEqual(calls, [{ since: 2, runId: "run-original" }]);
  assert.deepEqual(events.map(({ type, delta }) => delta || type), ["user", "前半句", "后半句", "stream_end"]);
});

test("切换会话时终止等待，旧任务不会在后台继续重连", async () => {
  const controller = new AbortController();
  const reason = new Error("切到另一会话");
  await assert.rejects(collect(followChatStream({
    response: new Response(frame("session", 1)),
    getRunId: () => "run-old",
    reopen: () => assert.fail("切换会话后不应该发请求"),
    signal: controller.signal,
    onRetry: () => setTimeout(() => controller.abort(reason), 10),
  })), (error) => error === reason);
});

test("任务已不可续接时结束等待，旧协议没有游标时不重复补放", async () => {
  let opened = 0;
  const reopen = async () => { opened++; return new Response(null, { status: 404 }); };
  const options = { getRunId: () => "run-old", reopen, signal: new AbortController().signal };
  await assert.rejects(collect(followChatStream(options)), /404/);
  await assert.rejects(collect(followChatStream({ ...options, response: new Response(frame("session")) })), /连接已断开/);
  assert.equal(opened, 1);
});
