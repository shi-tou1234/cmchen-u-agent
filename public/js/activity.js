// 一条本地状态流。可见页面只在断开时重连，每次重新接收完整快照。
export function createActivityFeed({ open, onEvent, onLocked }) {
  let enabled = false;
  let controller = null;
  let retry = null;
  let retryMs = 1000;

  function setEnabled(next) {
    if (enabled === next) return;
    enabled = next;
    if (enabled) {
      retryMs = 1000;
      connect();
    } else {
      clearTimeout(retry);
      retry = null;
      controller?.abort();
      controller = null;
    }
  }

  async function connect() {
    if (!enabled || controller) return;
    retry = null;
    const current = new AbortController();
    controller = current;
    try {
      const response = await open(current.signal);
      if (controller !== current) return;
      if (response.status === 401) {
        setEnabled(false);
        onLocked();
        return;
      }
      if (!response.ok || !response.body) {
        await response.body?.cancel();
        return;
      }
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done || controller !== current) break;
          buffer += decoder.decode(value, { stream: true });
          let boundary;
          while ((boundary = buffer.indexOf("\n\n")) !== -1) {
            const frame = buffer.slice(0, boundary);
            buffer = buffer.slice(boundary + 2);
            if (!frame.startsWith("data:")) continue;
            const event = JSON.parse(frame.slice(5));
            if (event.type === "locked") {
              setEnabled(false);
              onLocked();
              return;
            }
            if (event.type === "shutdown") setEnabled(false);
            if (event.type === "snapshot") retryMs = 1000;
            onEvent(event);
            if (controller !== current) return;
          }
        }
      } finally {
        reader.cancel().catch(() => {});
      }
    } catch {
      // 网络断开时保留已经显示的状态，等下一份快照校准。
    } finally {
      if (controller === current) {
        controller = null;
        retry = setTimeout(connect, retryMs);
        retryMs = Math.min(retryMs * 2, 30_000);
      }
    }
  }

  return { setEnabled };
}
