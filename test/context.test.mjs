// 上下文重建与预算：轮次合并、compact 替换、估算
import test from "node:test";
import assert from "node:assert/strict";
import { buildHistory, budgetOf, estTokens, compactPrompt, tailStartIndex } from "../core/context.mjs";
import { systemPrompt, turnContext } from "../core/agent-loop.mjs";

const ev = (type, extra = {}) => ({ ts: "2026-10-12T00:00:00Z", type, ...extra });

test("buildHistory：一轮含工具的对话合并成 assistant(文本+toolCalls)+tool", () => {
  const events = [
    ev("user", { text: "帮我建文件" }),
    ev("assistant_message", { text: "好的，我来创建。" }),
    ev("tool_call", { id: "c1", name: "fs_write", args: { path: "a.txt" } }),
    ev("tool_result", { id: "c1", name: "fs_write", ok: true, text: "已写入" }),
    ev("assistant_message", { text: "完成了。" }),
  ];
  const msgs = buildHistory(events);
  assert.deepEqual(
    msgs.map((m) => m.role),
    ["user", "assistant", "tool", "assistant"]
  );
  assert.equal(msgs[1].text, "好的，我来创建。");
  assert.equal(msgs[1].toolCalls[0].name, "fs_write");
  assert.equal(msgs[2].toolCallId, "c1");
  assert.equal(msgs[3].text, "完成了。");
});

test("buildHistory：compact 之前的轮次被摘要替代", () => {
  const events = [
    ev("user", { text: "第一轮很长的对话" }),
    ev("assistant_message", { text: "第一轮回复" }),
    ev("compact", { summary: "用户之前让我查过天气。", atIndex: 2, keepTail: 0 }),
    ev("user", { text: "第二轮" }),
    ev("assistant_message", { text: "第二轮回复" }),
  ];
  const msgs = buildHistory(events);
  assert.equal(msgs[0].role, "system");
  assert.match(msgs[0].text, /用户之前让我查过天气/);
  const flat = JSON.stringify(msgs);
  assert.ok(!flat.includes("第一轮很长的对话"), "被压缩的旧内容不应再出现");
  assert.ok(flat.includes("第二轮"), "压缩之后的轮次保留");
});

test("buildHistory：compact 的 atIndex 是「保留尾段」的起点——尾段原文照常重建（2026-10-15 新语义）", () => {
  const events = [
    ev("user", { text: "很长的第一轮" }),
    ev("assistant_message", { text: "第一轮回复" }),
    ev("user", { text: "第二轮：这条要原样留着" }),
    ev("assistant_message", { text: "第二轮回复也留着" }),
    ev("compact", { v: 2, summary: "旧事已摘要", atIndex: 2, keptTokens: 15000 }),
  ];
  const msgs = buildHistory(events);
  assert.match(msgs[0].text, /旧事已摘要/, "摘要要放在最前面");
  const flat = JSON.stringify(msgs);
  assert.ok(!flat.includes("很长的第一轮"), "边界之前的旧内容被摘要替代");
  assert.ok(flat.includes("第二轮：这条要原样留着"), "边界起的事件（保留下来的尾段）要原样重建");
  assert.ok(flat.includes("第二轮回复也留着"), "尾段里的助手回复也要在");
});

test("buildHistory(events, at)：at 记录每条消息的事件下标（压缩换算边界用）", () => {
  const events = [
    ev("user", { text: "甲" }),
    ev("assistant_message", { text: "乙" }),
    ev("user", { text: "丙" }),
  ];
  const at = [];
  const msgs = buildHistory(events, at);
  assert.equal(msgs.length, at.length, "一条消息对应一个下标");
  assert.deepEqual(at, [0, 1, 2]);
});

test("tailStartIndex：从最后一轮往前整轮累计（只落在 user 上，至少保最后一轮）", () => {
  const events = [
    ev("user", { text: "第一轮" }),
    ev("assistant_message", { text: "答一" }),
    ev("user", { text: "第二轮" }),
    ev("assistant_message", { text: "答二" }),
    ev("user", { text: "第三轮" }),
    ev("assistant_message", { text: "答三" }),
  ];
  // 预算够大：三轮都留住 → 起点是第一轮（下标 0）
  assert.equal(tailStartIndex(events, 10000), 0);
  // 预算只够最后一轮：起点 = 第三轮的 user（下标 4）
  assert.equal(tailStartIndex(events, 4), 4);
  // 最后一轮本身超预算也照样保（不然压缩完手上什么都没有）
  assert.equal(tailStartIndex(events, 1), 4);
  // 0 = 不保留（老行为）
  assert.equal(tailStartIndex(events, 0), events.length);
  // floorIndex：上一份摘要已经覆盖的部分不再捞回来
  assert.equal(tailStartIndex(events, 10000, 4), 4);
});

test("compactPrompt：七段式交接模板 + 滚动更新上一份摘要", () => {
  const msgs = [{ role: "user", text: "帮我把端口改成 8080" }, { role: "assistant", text: "改好了" }];
  const p1 = compactPrompt(msgs);
  for (const h of ["## 目标", "## 要求与边界", "## 已定的决定", "## 进度", "## 下一步", "## 相关文件", "## 不能丢的上下文"]) {
    assert.ok(p1.includes(h), `模板要有 ${h}`);
  }
  assert.ok(p1.includes("帮我把端口改成 8080"), "待摘要的原文要在里面");
  assert.ok(!p1.includes("更新成一份合并后的新摘要"), "首次压缩不该走更新模式");
  const p2 = compactPrompt(msgs, { prevSummary: "## 目标\n- 改端口" });
  assert.ok(p2.includes("更新成一份合并后的新摘要"), "有上一份摘要时要走合并模式");
  assert.ok(p2.includes("## 目标\n- 改端口"), "上一份摘要要作为底稿带上");
  const p3 = compactPrompt(msgs, { instruction: "保住 API 细节" });
  assert.ok(p3.includes("保住 API 细节"), "用户点名要保住的东西要带上");
});

test("budgetOf / estTokens", () => {
  assert.equal(estTokens("12345"), 2);
  // 中日韩字符按 1 字 1 token 估（旧版按 2.5 字/token 一律折算，中文场景会低估）
  assert.equal(estTokens("你好世界"), 4);
  assert.equal(estTokens("日a韩🙂全角！"), 6);
  assert.ok(estTokens("中".repeat(100)) > estTokens("x".repeat(100)));
  // 预算按传入的模型额度算；不传就用兜底额度
  const b = budgetOf([{ role: "user", text: "x".repeat(60000) }], { limitTokens: 10000 });
  assert.ok(b.over);
  assert.equal(b.limitTokens, 10000);
  assert.ok(b.chars >= 60000);
  assert.ok(b.pct >= 100);
  // 大窗口模型下同样内容不该再喊"要压缩了"
  const roomy = budgetOf([{ role: "user", text: "x".repeat(60000) }], { limitTokens: 750000, windowTokens: 1000000 });
  assert.equal(roomy.over, false);
  assert.equal(roomy.warn, false);
  assert.equal(roomy.windowTokens, 1000000);
  assert.ok(roomy.pct < 10);
});

test("compactPrompt：传进来什么就摘要什么（尾段取舍归 tailStartIndex，2026-10-15 起）", () => {
  const events = [
    ev("user", { text: "很旧的消息A" }),
    ev("assistant_message", { text: "很旧的回复A" }),
    ev("user", { text: "较新的消息B" }),
    ev("assistant_message", { text: "较新的回复B" }),
  ];
  const keepFrom = tailStartIndex(events, 2); // 预算只够最后一轮 → 边界落在「较新的消息B」
  const at = [];
  const msgs = buildHistory(events, at);
  const older = msgs.slice(0, msgs.findIndex((_, i) => at[i] >= keepFrom));
  const p = compactPrompt(older);
  assert.match(p, /很旧的消息A/, "被摘要的那段要在提示词里");
  assert.ok(!p.includes("较新的消息B"), "留在上下文里的尾段不该再进摘要请求");
});

test("缓存契约：系统提示词只放不变的（AGENTS.md），会变的（记忆/计划/模式/完成标准）走每轮补充", () => {
  const ctx = {
    workspace: "C:/w",
    mode: "confirm",
    memory: "用户偏好简短回答",
    agentsMd: "本项目用 pnpm 构建",
    state: { plan: [{ step: "第一步", status: "doing" }] },
    goal: "测试全绿",
  };
  const sp = systemPrompt(ctx);
  assert.match(sp, /本项目用 pnpm 构建/, "AGENTS.md 基本不变 → 留在系统提示词里（缓存前缀）");
  // 这三样每轮都可能变，留在系统提示词里会把整段缓存打散
  assert.doesNotMatch(sp, /用户偏好简短回答/, "记忆不该在系统提示词里");
  assert.doesNotMatch(sp, /第一步/, "计划不该在系统提示词里");
  assert.doesNotMatch(sp, /测试全绿/, "完成标准不该在系统提示词里");
  assert.doesNotMatch(sp, /当前权限模式/, "权限模式会中途变（计划批准→谨慎），不该进缓存前缀");
  // 同一份 ctx 两次拼出来必须逐字节一样（否则缓存永远不命中）
  assert.equal(systemPrompt({ ...ctx, workspace: "C:/w" }), sp, "同样的输入要得到逐字节相同的系统提示词");
  // 会变的那段：在每轮补充里
  const tc = turnContext(ctx);
  assert.match(tc, /用户偏好简短回答/);
  assert.match(tc, /第一步/);
  assert.match(tc, /测试全绿/);
  assert.match(tc, /当前权限模式/);
  assert.match(tc, /当前时间：/, "时间到分钟也在这段里（每轮变，不能进系统提示词）");
});

test("缓存契约：切权限档（含完全权限）也不改系统提示词——模式相关的句子都在每轮补充里", () => {
  const base = { workspace: "C:/w" };
  const confirmSp = systemPrompt({ ...base }); // 谨慎档
  const fullSp = systemPrompt({ ...base, allowAnyPath: true }); // 完全权限档
  const rootsSp = systemPrompt({ ...base, extraRoots: ["D:/x"] }); // 配了额外目录
  assert.equal(fullSp, confirmSp, "切到完全权限不该改系统提示词（改了整段缓存就白存）");
  assert.equal(rootsSp, confirmSp, "额外目录也不该出现在系统提示词里");
  assert.match(turnContext({ allowAnyPath: true }), /完全权限模式/, "完全权限的提示在每轮补充里");
  assert.match(turnContext({ extraRoots: ["D:/x", "E:/y"] }), /D:\/x、E:\/y/, "额外目录也在每轮补充里");
});

test("缓存契约：换模式/改计划不改系统提示词（前缀逐轮一致才命中）", () => {
  const base = { workspace: "C:/w", agentsMd: "约定" };
  const a = systemPrompt({ ...base, mode: "confirm", state: { plan: [{ step: "甲", status: "pending" }] } });
  const b = systemPrompt({ ...base, mode: "full", state: { plan: [{ step: "乙", status: "done" }] }, memory: "新记忆" });
  assert.equal(a, b, "系统提示词必须与模式/计划/记忆无关");
  assert.notEqual(turnContext({ mode: "confirm", state: { plan: [{ step: "甲", status: "pending" }] }, now: new Date(0) }),
                  turnContext({ mode: "full", now: new Date(0) }), "每轮补充要如实反映变化");
});

test("systemPrompt：被问「你是什么模型」要说清底层通道+模型（且不带钥匙）", () => {
  const sp = systemPrompt({
    workspace: "C:/w",
    mode: "confirm",
    provider: { name: "OpenCode Go", model: "deepseek-v4.1-flash", secret: "sk-should-not-leak" },
  });
  assert.match(sp, /你是 u-agent/);
  assert.match(sp, /OpenCode Go/);
  assert.match(sp, /deepseek-v4\.1-flash/);
  assert.match(sp, /如实回答/, "要有「被问到就如实说」的指令");
  assert.doesNotMatch(sp, /sk-should-not-leak/, "钥匙绝不能进提示词");
  // 没传 provider 时也要有兜底说法（chat 之外的地方调用）
  const sp2 = systemPrompt({ workspace: "C:/w", mode: "confirm" });
  assert.match(sp2, /被问到/);
});

test("配平：悬空 tool_call 补合成结果、顺序按调用排、孤儿 tool 丢掉（严格网关不再 400）", () => {
  // ① 有调用没结果（整轮中途崩/被中止的典型日志形状）
  {
    const events = [
      ev("user", { text: "干活" }),
      ev("assistant_message", { text: "" }),
      ev("tool_call", { id: "c1", name: "fs_read", args: { path: "a.txt" } }),
      ev("tool_call", { id: "c2", name: "fs_read", args: { path: "b.txt" } }),
    ];
    const msgs = buildHistory(events);
    const asst = msgs.find((m) => m.role === "assistant");
    const tools = msgs.filter((m) => m.role === "tool");
    assert.equal(asst.toolCalls.length, 2);
    assert.equal(tools.length, 2, "两个调用都要有结果");
    assert.deepEqual(tools.map((t) => t.toolCallId), ["c1", "c2"], "顺序跟 tool_calls 一致");
    assert.match(tools[0].text, /没有产生结果/, "合成结果要说明情况");
  }
  // ② 只回了一半结果：按调用顺序补齐（不能把 c2 的结果串到 c1 上）
  {
    const events = [
      ev("user", { text: "干活" }),
      ev("assistant_message", { text: "" }),
      ev("tool_call", { id: "c1", name: "fs_read", args: {} }),
      ev("tool_call", { id: "c2", name: "fs_write", args: {} }),
      ev("tool_result", { id: "c2", name: "fs_write", text: "写好了" }),
    ];
    const msgs = buildHistory(events);
    const tools = msgs.filter((m) => m.role === "tool");
    assert.deepEqual(tools.map((t) => t.toolCallId), ["c1", "c2"]);
    assert.match(tools[0].text, /没有产生结果/);
    assert.equal(tools[1].text, "写好了", "真结果要留在它自己那个 id 上");
  }
  // ③ 孤儿 tool（前面没有对应调用）：丢掉
  {
    const events = [ev("user", { text: "干活" }), ev("tool_result", { id: "ghost", name: "fs_read", text: "不该在这" })];
    const msgs = buildHistory(events);
    assert.equal(msgs.filter((m) => m.role === "tool").length, 0, "孤儿 tool 消息要删掉");
  }
});

test("rewind：被回退的那段不进上下文，原位留一句说明", async () => {
  const { buildHistory, rewindRanges, isDropped } = await import("../core/context.mjs");
  const ev = (type, extra = {}, ts = 1) => ({ ts, type, ...extra });
  const events = [
    ev("user", { text: "第一轮：查目录" }),
    ev("assistant_message", { text: "目录如下…" }),
    ev("user", { text: "第二轮：改配置" }),
    ev("assistant_message", { text: "改好了" }),
    ev("user", { text: "第三轮：删库" }),
    ev("tool_call", { id: "t1", name: "fs_delete", args: { path: "a.txt" } }),
    ev("tool_result", { id: "t1", name: "fs_delete", text: "已删除" }),
    ev("assistant_message", { text: "删完了" }),
    ev("rewind", { atIndex: 3, dropped: 4 }), // 回退到第二轮助手回复之后
  ];
  const ranges = rewindRanges(events);
  assert.equal(ranges.length, 1);
  assert.equal(isDropped(ranges, 4), true, "第三轮用户消息应被丢掉");
  assert.equal(isDropped(ranges, 7), true, "丢弃区间的助手回复也应被丢掉");
  assert.equal(isDropped(ranges, 3), false, "回退点之前的不动");
  assert.equal(isDropped(ranges, 8), false, "标记自身不算被丢");

  const msgs = buildHistory(events);
  const texts = msgs.map((m) => m.text || "").join(" | ");
  assert.ok(texts.includes("第二轮：改配置"), "回退点之前的对话要留下");
  assert.ok(!texts.includes("第三轮：删库"), "回退点之后的对话不许进上下文");
  assert.ok(!texts.includes("已删除"), "被丢掉那段的工具结果也不许进");
  assert.ok(msgs.some((m) => m.role === "system" && /回退/.test(m.text)), "要留一句说明，免得模型以为对话断了");
});

test("rewind：回退后又聊新的，新内容正常进上下文", async () => {
  const { buildHistory } = await import("../core/context.mjs");
  const ev = (type, extra = {}) => ({ ts: 1, type, ...extra });
  const events = [
    ev("user", { text: "旧话题" }),
    ev("assistant_message", { text: "旧回复" }),
    ev("user", { text: "走错方向了" }),
    ev("assistant_message", { text: "错误回复" }),
    ev("rewind", { atIndex: 1, dropped: 2 }),
    ev("user", { text: "换个问法" }),
    ev("assistant_message", { text: "新回复" }),
  ];
  const msgs = buildHistory(events);
  const texts = msgs.map((m) => m.text || "").join(" | ");
  assert.ok(texts.includes("旧话题") && texts.includes("旧回复"));
  assert.ok(!texts.includes("错误回复"));
  assert.ok(texts.includes("换个问法") && texts.includes("新回复"), "回退之后聊的算数");
});

/* ===== v9.8：压缩保留用户原文 / 中断检测 ===== */
test("pickRecentUsers：从最新往回保留用户原话，超预算就停", async () => {
  const { pickRecentUsers } = await import("../core/context.mjs");
  const um = (tag, n) => ({ role: "user", text: tag + "x".repeat(n) });
  const msgs = [um("很旧", 1200), { role: "assistant", text: "回复" }, um("中间", 1200), { role: "assistant", text: "好" }, um("最后", 600)];
  // 预算 600：后两条（约 505 token）装得下，最旧那条装不下
  const kept = pickRecentUsers(msgs, 600);
  assert.equal(kept.length, 2);
  assert.ok(kept[0].text.startsWith("中间") && kept[1].text.startsWith("最后"), "从最新往回、保持原顺序");
  assert.ok(!kept.some((m) => m.text.startsWith("很旧")), "预算不够的旧话不塞");
  // 最新一条超预算 → 截断也要留（它就是当前请求）
  const kept2 = pickRecentUsers([um("超长", 100000)], 500);
  assert.equal(kept2.length, 1);
  assert.ok(kept2[0].text.startsWith("超长"));
  assert.match(kept2[0].text, /压缩时截断/);
  // 预算很紧 → 只留最新
  assert.deepEqual(pickRecentUsers(msgs, 260).map((m) => m.text.slice(0, 2)), ["最后"]);
});

test("buildHistory：compact 带 keepUsers 时，摘要后面跟着用户原文", async () => {
  const { buildHistory } = await import("../core/context.mjs");
  const events = [
    ev("user", { text: "第一轮" }),
    ev("assistant_message", { text: "回复一" }),
    ev("compact", { summary: "之前的摘要", keepUsers: [{ text: "用户说过：别动数据库" }], atIndex: 2, keepTail: 0 }),
    ev("user", { text: "第二轮" }),
    ev("assistant_message", { text: "回复二" }),
  ];
  const msgs = buildHistory(events);
  assert.equal(msgs[0].role, "system");
  assert.equal(msgs[1].role, "user");
  assert.equal(msgs[1].text, "用户说过：别动数据库");
  assert.ok(JSON.stringify(msgs).includes("第二轮"));
});

test("wasLastTurnAborted：上一轮以 aborted done 结尾才算中断", async () => {
  const { wasLastTurnAborted } = await import("../core/context.mjs");
  assert.equal(wasLastTurnAborted([ev("user", { text: "x" }), ev("done", { text: "已中止。", aborted: true })]), true);
  assert.equal(wasLastTurnAborted([ev("user", { text: "x" }), ev("done", { text: "完" })]), false);
  assert.equal(wasLastTurnAborted([ev("user", { text: "x" }), ev("done", { aborted: true }), ev("user", { text: "下一轮" })]), false, "又说过话就不算");
  assert.equal(wasLastTurnAborted([]), false);
});
