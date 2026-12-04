// All usage values belong to this turn; generation excludes tool and prefill waits.
export function createGenerationStats(now = Date.now()) {
  return { t0: now, firstAt: 0, chars: 0, estTok: 0, genMs: 0, segStart: 0, lastAt: 0, usage: null };
}

export function recordGeneration(stats, text, at = Date.now(), firstAt = at) {
  if (!text) return;
  if (!stats.firstAt) stats.firstAt = firstAt;
  if (!stats.segStart) stats.segStart = firstAt;
  stats.lastAt = at;
  for (const ch of text) {
    stats.chars++;
    const cp = ch.codePointAt(0);
    stats.estTok += cp >= 0x2e80 && cp <= 0xd7ff || cp >= 0xf900 && cp <= 0xfaff || cp >= 0xff00 && cp <= 0xffef ? 1 : 1 / 3.6;
  }
}

export function finishGeneration(stats, timing) {
  const first = timing?.firstAt || stats.segStart;
  const last = timing?.lastAt || stats.lastAt;
  if (first) {
    if (!stats.firstAt) stats.firstAt = first;
    stats.genMs += Math.max(0, last - first);
  }
  stats.segStart = 0;
  stats.lastAt = 0;
}

export function generationMetrics(stats, final = false) {
  const ms = stats.genMs + (stats.segStart ? Math.max(0, stats.lastAt - stats.segStart) : 0);
  const usage = stats.usage || {};
  const exact = final && usage.outputKnown === true;
  const output = exact ? usage.output || 0 : stats.estTok;
  return {
    output, approx: !exact, seconds: ms / 1000,
    tps: ms >= 100 ? output / (ms / 1000) : null,
    ttft: stats.firstAt ? Math.max(0, stats.firstAt - stats.t0) / 1000 : null,
    cachePct: usage.cacheKnown && usage.input > 0 ? Math.min(100, Math.round((usage.cached || 0) / usage.input * 100)) : null,
  };
}
