import fs from "node:fs/promises";
import path from "node:path";

const SKIP = /^(node_modules|\.git|\.svn|\.hg|dist|build|out|target|coverage|__pycache__|\.venv|venv|\.next|\.nuxt|\.cache|\.idea|\.vscode|vendor|Pods)$/i;
const MAX_SCAN = 20_000;
const MAX_DEPTH = 12;

async function scan(root) {
  const files = [];
  let visited = 0;
  async function walk(dir, relative, depth) {
    if (visited >= MAX_SCAN || depth > MAX_DEPTH) return;
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch (e) {
      if (depth === 0) throw e;
      return; // 子目录可能在搜索过程中被移动或删掉
    }
    for (const entry of entries) {
      if (visited++ >= MAX_SCAN) return;
      if (SKIP.test(entry.name)) continue;
      const rel = relative ? relative + "/" + entry.name : entry.name;
      if (entry.isDirectory()) await walk(path.join(dir, entry.name), rel, depth + 1);
      else if (entry.isFile()) files.push({ file: { path: rel, name: entry.name }, lowerPath: rel.toLowerCase(), lowerName: entry.name.toLowerCase() });
    }
  }
  await walk(root, "", 0);
  return files;
}

// 工作区只保留一个短时快照。同一轮键入共享扫描，空闲时没有文件监听或周期轮询。
export class WorkspaceFiles {
  #snapshot = null;
  #ttlMs;

  constructor({ ttlMs = 3000 } = {}) { this.#ttlMs = ttlMs; }

  invalidate(root) {
    const snapshot = this.#snapshot;
    if (!snapshot || (root !== undefined && snapshot.root !== root)) return;
    clearTimeout(snapshot.expiry);
    this.#snapshot = null;
  }

  async list(root, query, limit) {
    const current = this.#snapshot;
    if (!current || current.root !== root || current.expiresAt <= performance.now()) {
      this.invalidate();
      const snapshot = { root, expiry: null, expiresAt: Infinity, files: null, pending: null };
      this.#snapshot = snapshot;
      snapshot.pending = scan(root).then((files) => {
        if (this.#snapshot === snapshot) {
          snapshot.files = files;
          snapshot.pending = null;
          snapshot.expiresAt = performance.now() + this.#ttlMs;
          snapshot.expiry = setTimeout(() => { if (this.#snapshot === snapshot) this.invalidate(); }, this.#ttlMs);
          snapshot.expiry.unref();
        }
        return files;
      }, (error) => {
        if (this.#snapshot === snapshot) this.invalidate();
        throw error;
      });
    }
    const snapshot = this.#snapshot;
    const files = snapshot.files ?? await snapshot.pending;
    const matches = [];
    for (const { file, lowerPath, lowerName } of files) {
      if (!lowerPath.includes(query)) continue;
      // 沿用文件名匹配加权、短路径优先，分数相同保留扫描顺序。
      matches.push({ file, score: file.path.length + (lowerName.includes(query) ? 0 : 1000) });
    }
    matches.sort((a, b) => a.score - b.score);
    return matches.slice(0, limit).map(({ file }) => file);
  }
}

export const workspaceFiles = new WorkspaceFiles();
