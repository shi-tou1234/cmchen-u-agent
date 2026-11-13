// Portable workspace paths follow the application location.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const isDirectory = (p) => {
  try { return fs.statSync(p).isDirectory(); } catch { return false; }
};

export function resolveEnvironment(settings, { home, hostname = os.hostname(), platform = process.platform, previousHostname = "", directoryExists = isDirectory } = {}) {
  const paths = platform === "win32" ? path.win32 : path.posix;
  const current = { home: paths.resolve(home), hostname, platform };
  const previous = settings.environment;
  const samePath = (a, b) => platform === "win32" ? paths.normalize(a).toLowerCase() === paths.normalize(b).toLowerCase() : paths.normalize(a) === paths.normalize(b);
  const moved = previous
    ? !samePath(previous.home || "", current.home) || previous.hostname !== hostname || previous.platform !== platform
    : !!previousHostname && previousHostname !== hostname;
  const portable = (p) => {
    if (!previous?.home || previous.platform !== platform) return null;
    const rel = paths.relative(previous.home, p);
    if (rel === "" || rel !== ".." && !rel.startsWith(".." + paths.sep) && !paths.isAbsolute(rel)) return paths.resolve(current.home, rel);
    // 同一只盘上的其他项目也跟随盘符；宿主机的其他磁盘不迁移。
    if (platform === "win32" && paths.isAbsolute(p)) {
      const oldRoot = paths.parse(previous.home).root;
      const newRoot = paths.parse(current.home).root;
      if (!samePath(oldRoot, newRoot) && samePath(paths.parse(p).root, oldRoot)) return paths.resolve(newRoot, paths.relative(oldRoot, p));
    }
    return null;
  };
  let workspace = String(settings.workspace || "");
  if (moved) {
    const relocated = workspace ? portable(workspace) : null;
    workspace = relocated && directoryExists(relocated) ? relocated : current.home;
  } else if (!workspace || !directoryExists(workspace)) {
    workspace = current.home;
  }
  const extraRoots = (Array.isArray(settings.extraRoots) ? settings.extraRoots : []).flatMap((p) => {
    if (typeof p !== "string" || !p) return [];
    const candidate = moved ? portable(p) : p;
    return candidate && directoryExists(candidate) ? [candidate] : [];
  });
  const changed = workspace !== (settings.workspace || "") || JSON.stringify(extraRoots) !== JSON.stringify(settings.extraRoots || []);
  return { workspace, extraRoots, environment: current, changed, moved };
}
