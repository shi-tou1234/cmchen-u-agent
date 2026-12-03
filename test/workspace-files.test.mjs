import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { WorkspaceFiles } from "../core/server/workspace-files.mjs";
import { tmpDir } from "./helpers.mjs";

const paths = (files) => files.map(({ path }) => path);

test("工作区文件索引合并并发扫描，沿用名称排名和目录排除", async (t) => {
  const root = tmpDir("ua-workspace-files-");
  for (const dir of ["match", "node_modules"]) await fs.mkdir(path.join(root, dir));
  for (const file of ["match/a.txt", "match/Match.txt", "Match-Much-Longer.md", "node_modules/match.txt"]) await fs.writeFile(path.join(root, file), "");
  const read = fs.readdir;
  let rootReads = 0;
  t.mock.method(fs, "readdir", (dir, ...args) => {
    if (dir === root) rootReads++;
    return read(dir, ...args);
  });
  const index = new WorkspaceFiles();
  const [all, matched] = await Promise.all([index.list(root, "", 10), index.list(root, "match", 10)]);
  assert.equal(rootReads, 1);
  assert.deepEqual(paths(all), ["match/a.txt", "match/Match.txt", "Match-Much-Longer.md"]);
  assert.deepEqual(paths(matched), ["match/Match.txt", "Match-Much-Longer.md", "match/a.txt"]);
  assert.deepEqual(paths(await index.list(root, "a.txt", 1)), ["match/a.txt"]);
  assert.equal(rootReads, 1);
});

test("工作区切换与主动失效重新扫描，外部新增在快照到期后可搜索", async () => {
  const a = tmpDir("ua-file-root-a-");
  const b = tmpDir("ua-file-root-b-");
  const index = new WorkspaceFiles({ ttlMs: 40 });
  await fs.writeFile(path.join(a, "initial.txt"), "");
  assert.deepEqual(paths(await index.list(a, "", 30)), ["initial.txt"]);
  await fs.writeFile(path.join(a, "edited.txt"), "");
  index.invalidate(a);
  assert.deepEqual(paths(await index.list(a, "edited", 30)), ["edited.txt"]);

  await fs.writeFile(path.join(b, "other.txt"), "");
  assert.deepEqual(paths(await index.list(b, "", 30)), ["other.txt"]);
  await fs.writeFile(path.join(b, "outside.txt"), "");
  await delay(80);
  assert.deepEqual(paths(await index.list(b, "outside", 30)), ["outside.txt"]);
  assert.deepEqual(paths(await index.list(a, "outside", 30)), []);
  await assert.rejects(index.list(path.join(b, "missing"), "", 30), { code: "ENOENT" });
});
