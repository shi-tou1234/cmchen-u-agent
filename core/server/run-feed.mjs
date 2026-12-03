// 一轮任务的事件留底与 SSE 订阅。慢连接只保留游标，等 drain 后继续读共享事件。
import { sseFrame } from "./reply.mjs";

const BATCH_EVENTS = 64;
const BATCH_CHARS = 64 * 1024;

function approvalOf(event) {
  const inner = event.type === "subagent_event" ? event.event : event;
  return inner?.type === "confirm_request" ? inner.confirmId : undefined;
}

export class RunFeed {
  events = [];
  #clients = new Set();
  #approvals = [];
  #ended = false;

  emit(event) {
    if (approvalOf(event)) this.#approvals.push(this.events.length);
    this.events.push(event);
    for (const pump of this.#clients) pump();
  }

  finish() {
    this.#ended = true;
    for (const pump of this.#clients) pump();
  }

  subscribe(res, { since = 0, isPending, finalEvent } = {}) {
    const replayEnd = this.events.length;
    let next = Math.min(replayEnd, Math.max(0, Math.floor(since) || 0));
    // 上次连接已经收到了审批事件时，重接仍要补发当下待处理的审批。
    const earlierApprovals = isPending ? this.#approvals.filter((index) => index < next && isPending(approvalOf(this.events[index]))) : [];
    let approvalIndex = 0;
    let scheduled = null;
    let waiting = false;
    let closed = false;
    const hasMore = () => approvalIndex < earlierApprovals.length || next < this.events.length;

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
          const event = this.events[index];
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
