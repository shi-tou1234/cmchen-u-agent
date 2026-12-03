import { createGenerationStats } from "./metrics.js";

// 当前页面只有一个对话订阅。旧连接的异步回调凭对象身份交还所有权。
export class ChatRunSlot {
  current = null;

  start({ sessionId, id = "", awaiting = false, startedAt } = {}) {
    const run = {
      sessionId, id, awaiting,
      controller: new AbortController(),
      stats: createGenerationStats(startedAt),
      stopPending: false,
      resuming: false,
    };
    this.current = run;
    return run;
  }

  finish(run) {
    if (!run || this.current !== run) return false;
    this.current = null;
    return true;
  }
}
