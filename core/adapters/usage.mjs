// Convert per-request cumulative snapshots to deltas before summing requests.
const count = (n) => Number.isFinite(Number(n)) ? Math.max(0, Math.floor(Number(n))) : 0;
const owns = (o, k) => Object.hasOwn(o || {}, k);

export function usageTracker(protocol) {
  let raw = {};
  let previous = { input: 0, output: 0, cached: 0 };
  return (patch = {}) => {
    raw = { ...raw, ...patch };
    const anthropic = protocol === "anthropic";
    const responses = protocol === "openai-responses";
    const details = responses ? raw.input_tokens_details : raw.prompt_tokens_details;
    const cacheKnown = anthropic ? owns(raw, "cache_read_input_tokens") : owns(details, "cached_tokens") || owns(raw, "prompt_cache_hit_tokens");
    let cached = count(anthropic ? raw.cache_read_input_tokens : details?.cached_tokens ?? raw.prompt_cache_hit_tokens);
    let input = anthropic
      ? count(raw.input_tokens) + cached + count(raw.cache_creation_input_tokens)
      : count(responses ? raw.input_tokens : raw.prompt_tokens ?? (count(raw.prompt_cache_miss_tokens) + cached));
    // 兼容旧网关把 prompt_tokens 当作未命中输入：仅在缓存数已超出总量时采用此口径。
    if (!anthropic && !responses && owns(raw, "prompt_tokens") && cached > input) input += cached;
    cached = Math.min(input, cached);
    const outputKnown = owns(raw, anthropic || responses ? "output_tokens" : "completion_tokens");
    const output = count(anthropic || responses ? raw.output_tokens : raw.completion_tokens);
    const next = { input: Math.max(previous.input, input), output: Math.max(previous.output, output), cached: Math.max(previous.cached, cached) };
    const delta = Object.fromEntries(Object.keys(next).map((k) => [k, next[k] - previous[k]]));
    previous = next;
    return { type: "usage", ...delta, cacheKnown, outputKnown };
  };
}
