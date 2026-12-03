import { activityChanges } from "../activity.mjs";
import { listJobs, runningCount } from "../jobs.mjs";
import { cookieOf, sessionTokens, TOKEN_TTL_MS } from "./auth.mjs";
import { running } from "./perm.mjs";
import { sse, sseHead } from "./reply.mjs";

const clients = new Map();

export function runningSnapshot() {
  return [...running.entries()].map(([sessionId, run]) => ({
    sessionId, runId: run.runId, mode: run.mode, startedAt: run.startedAt,
  }));
}

function jobsSnapshot() {
  return { jobs: listJobs({ includeBytes: false }), running: runningCount() };
}

function remaining(token) {
  const last = sessionTokens.get(token);
  return last === undefined ? 0 : last + TOKEN_TTL_MS - Date.now();
}

function forget(res) {
  clearTimeout(clients.get(res)?.timer);
  clients.delete(res);
}

function send(res, event) {
  try {
    if (!res.destroyed && !res.writableEnded) {
      const writable = sse(res, event);
      if (writable || res.writableLength < 64 * 1024) return true;
    }
  } catch {}
  // 慢客户端重连后会直接收到快照，避免在服务端堆积过时状态。
  forget(res);
  res.destroy();
  return false;
}

function close(res, type) {
  forget(res);
  if (send(res, { type })) res.end();
}

function checkExpiry(res, client) {
  const delay = remaining(client.token);
  if (delay <= 0) return close(res, "locked");
  client.timer = setTimeout(() => checkExpiry(res, client), Math.min(delay, 2_147_483_647));
  client.timer.unref();
}

export function subscribeActivity(req, res) {
  const client = { token: cookieOf(req), timer: null };
  clients.set(res, client);
  res.once("close", () => forget(res));
  sseHead(res);
  if (send(res, { type: "snapshot", runs: runningSnapshot(), ...jobsSnapshot() })) checkExpiry(res, client);
}

export function closeActivity(type) {
  for (const res of clients.keys()) close(res, type);
}

activityChanges.on("change", (type) => {
  if (!clients.size) return;
  const event = type === "runs" ? { type, runs: runningSnapshot() }
    : type === "jobs" ? { type, ...jobsSnapshot() }
    : { type };
  for (const [res, client] of clients) {
    if (remaining(client.token) <= 0) close(res, "locked");
    else send(res, event);
  }
});
