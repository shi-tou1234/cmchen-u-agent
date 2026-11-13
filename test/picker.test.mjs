import test from "node:test";
import assert from "node:assert/strict";

globalThis.localStorage = { getItem: () => null, setItem: () => {} };
const elements = new Map();
const element = (key) => {
  if (!elements.has(key)) elements.set(key, { textContent: "", innerHTML: "", hidden: true, setAttribute() {}, querySelectorAll: () => [], classList: { contains: () => false, toggle() {} } });
  return elements.get(key);
};
globalThis.document = { querySelector: (key) => key === "#toasts" ? null : element(key), querySelectorAll: () => [] };
const events = [];
globalThis.window = { dispatchEvent: (event) => events.push(event) };
globalThis.CustomEvent = class { constructor(type, options) { this.type = type; this.detail = options.detail; } };
const { S, findProvider } = await import("../public/js/state.js");
const { api } = await import("../public/js/api.js");
const { renderModelBtn, pickProviderByName, pickDepthByValue } = await import("../public/js/picker.js");
api.modelInfo = async () => ({ reasoning: true, depths: ["off", "high"] });
const providers = () => [
  { id: "pv_mock", name: "Mock", protocol: "mock" },
  { id: "pv_ds", name: "DeepSeek", protocol: "openai-chat", baseURL: "https://example.invalid", model: "deepseek-chat", secret: "saved" },
];

test("选择器：稳定 ID 优先于碰巧同名的另一个通道", () => {
  const p = providers();
  p[0].name = "pv_ds";
  assert.equal(findProvider(p, "pv_ds"), p[1]);
});

test("选择器：按稳定 ID 渲染 DeepSeek，不回落到第一个 Mock", async () => {
  S.providers = providers(); S.active = "pv_ds";
  renderModelBtn();
  await Promise.resolve();
  assert.equal(element("#modelText").textContent, "DeepSeek · deepseek-chat");
  assert.match(element("#modelBtn").title, /DeepSeek/);
});

test("选择器：保存成功后对话通道、标题、广播与服务端 ID 一致", async () => {
  S.providers = providers(); S.active = S.provider = "pv_mock";
  api.saveSettings = async (body) => {
    assert.equal(body.active, "pv_ds");
    assert.equal(S.active, "pv_mock", "响应前不能假装已经切换");
    return { providers: providers(), active: "pv_ds" };
  };
  assert.equal(await pickProviderByName("DeepSeek"), true);
  assert.equal(S.active, "pv_ds");
  assert.equal(S.provider, "pv_ds");
  assert.match(element("#modelText").textContent, /DeepSeek/);
  assert.equal(events.at(-1).detail.id, "pv_ds");
});

test("选择器：保存失败不改变模型或广播成功，思考深度失败也不污染内存", async () => {
  S.providers = providers(); S.active = S.provider = "pv_mock";
  const n = events.length;
  api.saveSettings = async () => { throw new Error("保存失败"); };
  assert.equal(await pickProviderByName("DeepSeek"), false);
  assert.equal(S.active, "pv_mock");
  assert.equal(S.provider, "pv_mock");
  assert.equal(events.length, n);
  S.active = "pv_ds";
  await pickDepthByValue("high");
  assert.equal(S.providers[1].thinkDepth, undefined);
});
