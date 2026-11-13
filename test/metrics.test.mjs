import test from "node:test";
import assert from "node:assert/strict";
import { createGenerationStats, recordGeneration, finishGeneration, generationMetrics } from "../public/js/metrics.js";

test("统计：每轮独立，第二轮用量小于上一轮时仍显示真实输出", () => {
  const first = createGenerationStats(1000);
  first.usage = { input: 1000, output: 900, cached: 800, cacheKnown: true, outputKnown: true };
  const second = createGenerationStats(10000);
  recordGeneration(second, "你好", 11000);
  recordGeneration(second, "你好", 12000);
  finishGeneration(second);
  second.usage = { input: 100, output: 20, cached: 30, cacheKnown: true, outputKnown: true };
  assert.equal(generationMetrics(second, true).output, 20);
  assert.equal(generationMetrics(second, true).tps, 20);
  assert.equal(generationMetrics(second, true).cachePct, 30);
  assert.equal(first.usage.output, 900);
});

test("统计：多次模型生成只累计生成区间，排除工具执行、预填充和 usage 尾包等待", () => {
  const stats = createGenerationStats(1000);
  recordGeneration(stats, "甲", 2000);
  recordGeneration(stats, "乙", 3000);
  finishGeneration(stats, { firstAt: 2000, lastAt: 3000 });
  recordGeneration(stats, "丙", 60000);
  recordGeneration(stats, "丁", 62000);
  finishGeneration(stats, { firstAt: 60000, lastAt: 62000 });
  stats.usage = { output: 120, outputKnown: true };
  const m = generationMetrics(stats, true);
  assert.equal(m.seconds, 3);
  assert.equal(m.tps, 40);
  assert.equal(m.ttft, 1);
});

test("统计：流式用估算而非上一步的冻结用量，结束后才使用完整上游输出", () => {
  const stats = createGenerationStats(1000);
  recordGeneration(stats, "中".repeat(50), 2000);
  recordGeneration(stats, "文".repeat(50), 3000);
  stats.usage = { output: 2, outputKnown: true };
  assert.equal(generationMetrics(stats).output, 100);
  assert.equal(generationMetrics(stats).approx, true);
  assert.equal(generationMetrics(stats, true).output, 2);
});

test("统计：上游明确零缓存显示 0%，未提供数据则不制造命中率", () => {
  const stats = createGenerationStats();
  stats.usage = { input: 100, cached: 0, cacheKnown: true };
  assert.equal(generationMetrics(stats).cachePct, 0);
  stats.usage.cacheKnown = false;
  assert.equal(generationMetrics(stats).cachePct, null);
  stats.usage = { input: 0, cached: 0, cacheKnown: true };
  assert.equal(generationMetrics(stats).cachePct, null);
});

test("统计：重放使用服务器时间戳，单块输出不产生无限或离谱速度", () => {
  const stats = createGenerationStats(1000);
  recordGeneration(stats, "重放", 2000);
  finishGeneration(stats, { firstAt: 2000, lastAt: 2000 });
  assert.equal(generationMetrics(stats, true).ttft, 1);
  assert.equal(generationMetrics(stats, true).tps, null);
  const toolOnly = createGenerationStats(1000);
  finishGeneration(toolOnly, { firstAt: 3000, lastAt: 5000 });
  toolOnly.usage = { output: 20, outputKnown: true };
  assert.equal(generationMetrics(toolOnly, true).tps, 10);
});

test("统计：文字估算不随流式分块变化", () => {
  const a = createGenerationStats(), b = createGenerationStats();
  recordGeneration(a, "中文 abc🙂", 2000);
  for (const char of "中文 abc🙂") recordGeneration(b, char, 2000);
  assert.ok(Math.abs(a.estTok - b.estTok) < 1e-9);
  assert.equal(a.chars, b.chars);
});
