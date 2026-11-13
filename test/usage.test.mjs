import test from "node:test";
import assert from "node:assert/strict";
import { usageTracker } from "../core/adapters/usage.mjs";
import { streamChat } from "../core/providers.mjs";
import { mockUpstream, sse } from "./helpers.mjs";

const sumUsage = (events) => events.filter((e) => e.type === "usage").reduce((s, e) => ({ input: s.input + e.input, output: s.output + e.output, cached: s.cached + e.cached }), { input: 0, output: 0, cached: 0 });

test("用量：DeepSeek 输入总量包含命中，重复累计快照只计算一次", () => {
  const track = usageTracker("openai-chat");
  const raw = { prompt_tokens: 1000, completion_tokens: 10, prompt_cache_hit_tokens: 800, prompt_cache_miss_tokens: 200 };
  const a = track(raw), b = track(raw), c = track({ completion_tokens: 20 });
  assert.deepEqual(sumUsage([a, b, c]), { input: 1000, output: 20, cached: 800 });
  assert.equal(c.cacheKnown, true);
  assert.equal(c.outputKnown, true);
  assert.equal(b.output, 0);
});

test("用量：DeepSeek 缺少总输入时使用命中加未命中，明确零值不被替换", () => {
  assert.equal(usageTracker("openai-chat")({ prompt_cache_miss_tokens: 100, prompt_cache_hit_tokens: 900 }).input, 1000);
  assert.equal(usageTracker("openai-chat")({ prompt_tokens: 100, prompt_tokens_details: { cached_tokens: 0 }, prompt_cache_hit_tokens: 80 }).cached, 0);
  const unknown = usageTracker("openai-chat")({ prompt_tokens: 100 });
  assert.equal(unknown.cacheKnown, false);
  assert.equal(unknown.outputKnown, false);
});

test("用量：Anthropic 输入包含缓存读写，start 和 delta 的累计输出不能重复相加", () => {
  const track = usageTracker("anthropic");
  const events = [track({ input_tokens: 100, cache_read_input_tokens: 900, cache_creation_input_tokens: 50, output_tokens: 1 }), track({ output_tokens: 10 }), track({ output_tokens: 10 })];
  assert.deepEqual(sumUsage(events), { input: 1050, output: 10, cached: 900 });
});

test("用量：保留非标准兼容网关的分开报数兜底，正常总量不重复加缓存", () => {
  const u = usageTracker("openai-chat")({ prompt_tokens: 400, prompt_tokens_details: { cached_tokens: 628 } });
  assert.equal(u.input, 1028);
  assert.equal(u.cached, 628);
});

test("用量：Responses 缓存输入不重复加，非数字和负数不污染统计", () => {
  const track = usageTracker("openai-responses");
  const a = track({ input_tokens: 100, input_tokens_details: { cached_tokens: 80 }, output_tokens: 5 });
  assert.deepEqual(sumUsage([a, track({ output_tokens: 12 }), track({ output_tokens: -1 })]), { input: 100, output: 12, cached: 80 });
  assert.equal(usageTracker("openai-chat")({ prompt_tokens: "bad", completion_tokens: Infinity }).input, 0);
});

for (const protocol of ["openai-chat", "openai-responses", "anthropic"]) {
  test("协议流：" + protocol + " 累计 usage 去重，每次请求重新计数", async (t) => {
    const up = await mockUpstream((req, res) => {
      if (protocol === "openai-chat") sse(res, [
        { choices: [{ delta: { content: "你好" } }] },
        { usage: { prompt_tokens: 1000, prompt_cache_hit_tokens: 800, completion_tokens: 10 } },
        { usage: { prompt_tokens: 1000, prompt_cache_hit_tokens: 800, completion_tokens: 10 } },
        { choices: [{ delta: {}, finish_reason: "stop" }] },
      ]);
      else if (protocol === "openai-responses") sse(res, [
        { type: "response.output_text.delta", delta: "你好" },
        { type: "response.completed", response: { status: "completed", usage: { input_tokens: 1000, input_tokens_details: { cached_tokens: 800 }, output_tokens: 10 } } },
      ]);
      else sse(res, [
        { type: "message_start", message: { usage: { input_tokens: 200, cache_read_input_tokens: 800, output_tokens: 1 } } },
        { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "你好" } },
        { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 10 } },
        { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 10 } },
        { type: "message_stop" },
      ]);
    });
    t.after(() => up.close());
    const provider = { protocol, baseURL: up.url, model: "test-model", secret: "test-key" };
    for (let i = 0; i < 2; i++) {
      const events = [];
      for await (const e of streamChat(provider, [{ role: "user", text: "hi" }], [])) events.push(e);
      assert.deepEqual(sumUsage(events), { input: 1000, output: 10, cached: 800 });
      assert.equal(events.at(-1).type, "end");
    }
  });
}
