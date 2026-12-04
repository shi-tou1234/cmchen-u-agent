// 一轮任务的事件留底与 SSE 订阅。慢连接只保留游标，等 drain 后继续读共享事件。
import { sseFrame } from "./reply.mjs";

const BATCH_EVENTS = 64;
const BATCH_CHARS = 64 * 1024;
const PACK_EVENTS = 64;
const PACK_CHARS = 16 * 1024;

function approvalOf(event) {
  const inner = event.type === "subagent_event" ? event.event : event;
  return inner?.type === "confirm_request" ? inner.confirmId : undefined;
}

// 估算缓存权重。大文本只读长度，按双字节字符串计入，另计事件和字段开销。
function retainedWeight(value, depth = 0) {
  if (typeof value === "string") return 24 + 2 * value.length;
  if (!value || typeof value !== "object") return 8;
  if (depth >= 32) return Infinity;
  let bytes = 64;
  if (Array.isArray(value)) {
    for (const item of value) bytes += 8 + retainedWeight(item, depth + 1);
  } else {
    for (const key of Object.keys(value)) bytes += 24 + 2 * key.length + retainedWeight(value[key], depth + 1);
  }
  return bytes;
}

class DeltaBlock {
  constructor(events, start, end) {
    this.start = start;
    this.end = end;
    this.type = events[start].type;
    this.offsets = new Uint32Array(end - start);
    this.times = new Float64Array(end - start);
    const parts = [];
    let offset = 0;
    for (let i = start; i < end; i++) {
      const { delta, at } = events[i];
      this.offsets[i - start] = offset;
      this.times[i - start] = at;
      parts.push(delta);
      offset += delta.length;
    }
    this.text = parts.join("");
  }

  get weight() {
    return 256 + 2 * this.text.length + this.offsets.byteLength + this.times.byteLength + 8 * this.offsets.length;
  }

  suffix(index) {
    return { type: this.type, delta: this.text.slice(this.offsets[index - this.start]), at: this.times.at(-1), _firstAt: this.times[index - this.start], _seq: this.end };
  }
}

export class RunFeed {
  #events = [];
  #delta = null;
  lastGoal = undefined;
  retainedBytes = 0;
  #clients = new Set();
  #approvals = [];
  #ended = false;

  get seq() { return this.#events.length; }

  #sealDeltas() {
    if (!this.#delta) return;
    const { start, bytes } = this.#delta;
    const end = this.seq;
    this.#delta = null;
    if (end - start < 8) return;
    const block = new DeltaBlock(this.#events, start, end);
    this.#events.fill(block, start, end);
    if (Number.isFinite(this.retainedBytes)) this.retainedBytes += block.weight - bytes;
  }

  emit(event) {
    const chars = (event.type === "assistant_delta" || event.type === "reasoning_delta") && typeof event.delta === "string" && Number.isFinite(event.at) && Object.keys(event).length === 3 ? event.delta.length : 0;
    const packable = chars > 0 && chars <= PACK_CHARS;
    if (this.#delta && (!packable || this.#delta.type !== event.type || this.#delta.chars + chars > PACK_CHARS)) this.#sealDeltas();
    if (approvalOf(event)) this.#approvals.push(this.seq);
    if (event.type === "goal") this.lastGoal = event.text;
    const bytes = 8 + retainedWeight(event);
    this.retainedBytes += bytes;
    if (packable) {
      this.#delta ??= { start: this.seq, type: event.type, chars: 0, bytes: 0 };
      this.#delta.chars += chars;
      this.#delta.bytes += bytes;
    }
    this.#events.push(event);
    for (const pump of this.#clients) pump();
    if (this.#delta && this.seq - this.#delta.start >= PACK_EVENTS) this.#sealDeltas();
  }

  finish() {
    this.#sealDeltas();
    this.#ended = true;
    for (const pump of this.#clients) pump();
  }

  subscribe(res, { since = 0, isPending, finalEvent } = {}) {
    const replayEnd = this.seq;
    let next = Math.min(replayEnd, Math.max(0, Math.floor(since) || 0));
    // 上次连接已经收到了审批事件时，重接仍要补发当下待处理的审批。
    const earlierApprovals = isPending ? this.#approvals.filter((index) => index < next && isPending(approvalOf(this.#events[index]))) : [];
    let approvalIndex = 0;
    let scheduled = null;
    let waiting = false;
    let closed = false;
    const hasMore = () => approvalIndex < earlierApprovals.length || next < this.seq;

    const cleanup = () => {
      closed = true;
      clearImmediate(scheduled);
      this.#clients.delete(pump);
      res.off("drain", drained);
      res.off("close", cleanup);
    };
    const drained = () => {
      waiting = false;
      pump();
    };
    const pump = () => {
      if (closed || waiting || scheduled) return;
      if (res.destroyed || res.writableEnded) { cleanup(); return; }
      try {
        let batch = "";
        for (let count = 0; count < BATCH_EVENTS && batch.length < BATCH_CHARS && hasMore(); count++) {
          const earlier = approvalIndex < earlierApprovals.length;
          const index = earlier ? earlierApprovals[approvalIndex++] : next++;
          const event = this.#events[index];
          if (event instanceof DeltaBlock) {
            next = event.end;
            batch += sseFrame(event.suffix(index));
            continue;
          }
          if (finalEvent && event.type === "stream_end") continue;
          const approval = isPending && approvalOf(event);
          if (approval && !isPending(approval)) continue;
          // 已越过的待审批补发不推进游标，后续仍从客户端最后收齐的事件继续。
          batch += sseFrame(earlier ? event : { ...event, _seq: index + 1 });
        }
        if (batch && !res.write(batch)) {
          waiting = true;
          res.once("drain", drained);
          return;
        }
        if (hasMore()) {
          scheduled = setImmediate(() => { scheduled = null; pump(); });
        } else if (this.#ended) {
          cleanup();
          res.end(finalEvent ? sseFrame(finalEvent) : undefined);
        }
      } catch {
        cleanup();
        res.destroy();
      }
    };

    this.#clients.add(pump);
    res.once("close", cleanup);
    pump();
  }
}
