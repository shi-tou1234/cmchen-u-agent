import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fs from "node:fs";
import os from "node:os";
import { spawnSync } from "node:child_process";
import { makeHome } from "./helpers.mjs";
import { resolveEnvironment } from "../core/environment.mjs";

const old = { home: "G:/agent", hostname: "old-pc", platform: "win32" };
const opts = (dirs, extra = {}) => ({ home: "H:/agent", hostname: "new-pc", platform: "win32", directoryExists: (p) => dirs.some((d) => path.win32.normalize(d).toLowerCase() === path.win32.normalize(p).toLowerCase()), ...extra });

test("环境：盘符变化时应用目录内工作区和额外目录跟着迁移，旧路径存在也不误用", () => {
  const result = resolveEnvironment({ environment: old, workspace: "G:/agent/projects/中文", extraRoots: ["G:/agent/docs", "C:/private", "G:/missing"] }, opts(["G:/agent/projects/中文", "H:/agent/projects/中文", "H:/agent/docs", "C:/private"]));
  assert.equal(result.workspace, path.win32.normalize("H:/agent/projects/中文"));
  assert.deepEqual(result.extraRoots, [path.win32.normalize("H:/agent/docs")]);
  assert.equal(result.moved, true);
});

test("环境：应用目录外同盘项目随 U 盘盘符迁移", () => {
  const result = resolveEnvironment({ environment: old, workspace: "G:/projects/demo", extraRoots: ["G:/shared"] }, opts(["H:/projects/demo", "H:/shared"]));
  assert.equal(result.workspace, path.win32.normalize("H:/projects/demo"));
  assert.deepEqual(result.extraRoots, [path.win32.normalize("H:/shared")]);
});

test("环境：换电脑后外部宿主机目录退回当前应用目录，不接受同名旧目录", () => {
  const result = resolveEnvironment({ environment: old, workspace: "C:/private", extraRoots: ["C:/private"] }, opts(["C:/private"]));
  assert.equal(result.workspace, path.win32.normalize("H:/agent"));
  assert.deepEqual(result.extraRoots, []);
});

test("环境：同电脑同位置保留有效工作区，大小写变化不视为迁移", () => {
  const settings = { environment: old, workspace: "C:/work", extraRoots: ["C:/work"] };
  const result = resolveEnvironment(settings, opts(["C:/work"], { home: "g:/AGENT", hostname: "old-pc" }));
  assert.equal(result.workspace, "C:/work");
  assert.equal(result.moved, false);
  assert.equal(result.changed, false);
});

test("环境：旧配置缺失、无效目录或文件路径自动采用当前应用目录", () => {
  for (const workspace of ["", "I:/missing", "I:/file.txt"]) {
    const result = resolveEnvironment({ workspace, extraRoots: ["I:/missing"] }, opts([]));
    assert.equal(result.workspace, path.win32.normalize("H:/agent"));
    assert.deepEqual(result.extraRoots, []);
  }
});

test("环境：旧配置可由密码锁的电脑标记识别换机，迁移后重复加载不再改变", () => {
  const result = resolveEnvironment({ workspace: "C:/work" }, opts(["C:/work"], { previousHostname: "old-pc" }));
  assert.equal(result.workspace, path.win32.normalize("H:/agent"));
  assert.equal(result.moved, true);
  const again = resolveEnvironment(result, opts(["H:/agent"]));
  assert.equal(again.changed, false);
  assert.equal(again.moved, false);
});

test("环境：跨系统的历史路径不被重新授权", () => {
  const result = resolveEnvironment({ environment: { home: "/media/usb/agent", hostname: "linux", platform: "linux" }, workspace: "/media/usb/work" }, opts([]));
  assert.equal(result.workspace, path.win32.normalize("H:/agent"));
});

test("环境启动：真正载入新 UA_HOME 会迁移并写盘，解锁清缓存后仍保留迁移提示", () => {
  const home = makeHome();
  const oldHome = path.join(os.tmpdir(), "old-uagent-location");
  fs.mkdirSync(path.join(home, "data"), { recursive: true });
  fs.mkdirSync(path.join(home, "project"));
  fs.writeFileSync(path.join(home, "config.json"), JSON.stringify({ providers: [{ id: "pv_mock", name: "Mock", protocol: "mock" }], active: "pv_mock" }));
  fs.writeFileSync(path.join(home, "data", "settings.json"), JSON.stringify({ workspace: path.join(oldHome, "project"), environment: { home: oldHome, hostname: os.hostname(), platform: process.platform } }));
  const script = [
    'import { loadState, invalidateState, saveState } from "./core/server/state.mjs";',
    'const initial = loadState();',
    'invalidateState();',
    'const unlocked = loadState();',
    'const saved = saveState({ workspace: unlocked.workspace });',
    'console.log(JSON.stringify({ workspace: unlocked.workspace, initialNotice: !!initial.workspaceNotice, afterInvalidate: !!unlocked.workspaceNotice, afterSave: saved.workspaceNotice }));',
  ].join("\n");
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", script], { cwd: home, env: { ...process.env, UA_HOME: home }, encoding: "utf8", timeout: 15000, windowsHide: true });
  assert.equal(result.status, 0, result.stderr);
  const actual = JSON.parse(result.stdout.trim());
  assert.equal(actual.workspace, path.join(home, "project"));
  assert.equal(actual.initialNotice, true);
  assert.equal(actual.afterInvalidate, true);
  assert.equal(actual.afterSave, null);
  const settings = JSON.parse(fs.readFileSync(path.join(home, "data", "settings.json")));
  assert.equal(settings.environment.home, home);
  assert.equal(settings.workspace, path.join(home, "project"));
});
