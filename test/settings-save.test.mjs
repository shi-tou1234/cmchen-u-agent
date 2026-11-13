import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";

// 执行实际的保存流程，DOM/API 只替换边界，控制延迟来复现自动保存时的编辑竞争。
const source = fs.readFileSync(new URL("../public/js/settings.js", import.meta.url), "utf8");
const saveSource = source.slice(source.indexOf("async function save(opts"), source.indexOf("/* ================= 工作区目录选择"));
function harness() {
  const nodes = new Map();
  const $ = (key) => {
    if (!nodes.has(key)) nodes.set(key, { value: "", checked: false, disabled: false });
    return nodes.get(key);
  };
  $("#wsInput").value = "G:/work";
  const updates = [];
  const requests = [];
  const context = vm.createContext({
    S: { workspace: "G:/work", active: "pv_mock", providers: [], autoApprove: { enabled: true } },
    provs: [{ id: "pv_mock", name: "Mock", protocol: "mock" }, { name: "New", protocol: "openai-chat", secret: "new-key" }],
    active: "New", extraRoots: [], saveInFlight: null, editRevision: 0, dirty: true, autoSaveTimer: null, onSaved: null,
    $, $$: () => [], clearTimeout() {}, setTimeout: () => 1,
    findProvider: (providers, key) => providers.find((p) => p.id === key) || providers.find((p) => p.name === key),
    api: {
      browse: async () => ({}),
      saveSettings: (body) => new Promise((resolve, reject) => requests.push({ body: structuredClone(body), resolve, reject })),
    },
    normalizeAA: (value) => value,
    t: (s) => s, dirtyTip: (...args) => updates.push(args), toast() {},
    readRow() {}, wsHint() {}, renderAutoApprove() {}, broadcastAA() {}, renderExtraRoots() {}, renderCustomInfo() {}, refreshCustomCommands() {},
    askConfirm: async () => true,
    fillProviders: (st) => { context.S.providers = st.providers; context.S.active = st.active; },
    window: { dispatchEvent() {} }, CustomEvent: class {},
  });
  vm.runInContext(saveSource, context);
  const saved = (request, extra = {}) => ({ ...request.body, providers: request.body.providers.map((p) => ({ ...p, id: p.id || "pv_new", secret: p.secret ? "saved-mask" : "" })), active: "pv_new", ...extra });
  return { context, $, updates, requests, saved };
}

test("自动保存：新通道 ID 回填草稿，下次改名保持身份和默认选择", async () => {
  const h = harness();
  const saving = h.context.save({ auto: true });
  h.requests[0].resolve(h.saved(h.requests[0]));
  await saving;
  assert.equal(h.context.provs[1].id, "pv_new");
  assert.equal(h.context.provs[1].secret, "saved-mask");
  assert.equal(h.context.active, "pv_new");
  h.context.provs[1].name = "Renamed";
  const next = h.context.save({ auto: true });
  assert.equal(h.requests[1].body.active, "pv_new");
  assert.equal(h.requests[1].body.providers[1].id, "pv_new");
  h.requests[1].resolve(h.saved(h.requests[1]));
  await next;
});

test("自动保存：慢响应不覆盖较新的工作区、代理、额外目录、权限或密钥草稿", async () => {
  const h = harness();
  const saving = h.context.save({ auto: true });
  h.context.editRevision++;
  h.$("#wsInput").value = "G:/new-work";
  h.$("#kProxy").value = "http://new-proxy";
  h.context.extraRoots = ["G:/new-extra"];
  h.context.S.autoApprove = { enabled: false };
  h.context.provs[1].secret = "newer-key";
  h.requests[0].resolve(h.saved(h.requests[0]));
  await saving;
  assert.equal(h.$("#wsInput").value, "G:/new-work");
  assert.equal(h.$("#kProxy").value, "http://new-proxy");
  assert.deepEqual(h.context.extraRoots, ["G:/new-extra"]);
  assert.equal(h.context.S.autoApprove.enabled, false);
  assert.equal(h.context.provs[1].secret, "newer-key");
  assert.equal(h.context.provs[1].id, "pv_new");
  assert.equal(h.context.dirty, true);
});

test("自动保存：并发保存按顺序发送，不让旧请求最后覆盖新状态", async () => {
  const h = harness();
  const first = h.context.save({ auto: true });
  const second = h.context.save({ auto: true });
  assert.equal(h.requests.length, 1);
  h.requests[0].resolve(h.saved(h.requests[0]));
  await first;
  await Promise.resolve();
  assert.equal(h.requests.length, 2);
  assert.equal(h.requests[1].body.providers[1].id, "pv_new");
  h.requests[1].resolve(h.saved(h.requests[1]));
  await second;
  assert.equal(h.context.saveInFlight, null);
});

test("自动保存：删除默认通道后选剩余通道，失败保留 dirty 并释放保存锁", async () => {
  const h = harness();
  h.context.provs.pop();
  const saving = h.context.save({ auto: true });
  assert.equal(h.requests[0].body.active, "pv_mock");
  h.requests[0].reject(new Error("磁盘不可写"));
  assert.equal(await saving, undefined);
  assert.equal(h.context.dirty, true);
  assert.equal(h.context.saveInFlight, null);
  assert.equal(h.$("#saveSet").disabled, false);
});
