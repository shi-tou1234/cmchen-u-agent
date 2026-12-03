const RETRY_DELAYS = [250, 750, 2000];

async function* readEvents(body, signal) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) return;
      buffer += decoder.decode(value, { stream: true });
      let end;
      while ((end = buffer.indexOf("\n\n")) !== -1) {
        const frame = buffer.slice(0, end).trim();
        buffer = buffer.slice(end + 2);
        if (!frame.startsWith("data:")) continue;
        let event;
        try { event = JSON.parse(frame.slice(5)); } catch { continue; }
        if (event && typeof event.type === "string") yield event;
      }
    }
  } finally {
    reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

async function waitToRetry(ms, signal) {
  signal.throwIfAborted();
  await new Promise((resolve) => {
    const wake = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", wake);
      resolve();
    };
    const timer = setTimeout(wake, ms);
    signal.addEventListener("abort", wake, { once: true });
  });
  signal.throwIfAborted();
}

// 只补订阅已知任务。完整消费一条事件后才推进游标，连接截断的半条事件交给下一次补发。
export async function* followChatStream({ response, getRunId, reopen, signal, onRetry }) {
  let cursor = 0;
  let attempts = 0;
  let cursorSupported = true;
  for (;;) {
    let failure;
    try {
      signal.throwIfAborted();
      let stream = response;
      response = null;
      if (!stream) stream = await reopen(cursor, getRunId());
      if (stream.status >= 400 && stream.status < 500) {
        stream.body?.cancel().catch(() => {});
        failure = { terminal: true, error: Object.assign(new Error("续接失败（HTTP " + stream.status + "）"), { status: stream.status }) };
      } else if (!stream.ok || !stream.body) {
        stream.body?.cancel().catch(() => {});
        failure = { error: new Error("续接失败（HTTP " + stream.status + "）") };
      } else {
        for await (const event of readEvents(stream.body, signal)) {
          if (Number.isSafeInteger(event._seq) && event._seq > 0) {
            if (event._seq <= cursor) continue;
            yield event;
            cursor = event._seq;
            attempts = 0;
          } else {
            if (!cursor && event.type !== "stream_end") cursorSupported = false;
            yield event;
          }
          if (event.type === "stream_end") return;
        }
        failure = { error: new Error("连接已断开") };
      }
    } catch (error) {
      failure = { error };
    }
    signal.throwIfAborted();
    if (failure.terminal || !cursorSupported || !getRunId() || attempts >= RETRY_DELAYS.length) throw failure.error;
    onRetry?.();
    await waitToRetry(RETRY_DELAYS[attempts++], signal);
  }
}
