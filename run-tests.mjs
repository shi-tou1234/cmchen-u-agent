// 默认跑日常回归。--full 跑全量，也可传 test/ 下的文件名。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const repo = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const full = args.includes("--full");
const selected = args.filter((arg) => !arg.startsWith("--"));
const unknown = args.find((arg) => arg.startsWith("--") && !["--full", "--force"].includes(arg));

const quickFiles = [
  "vault", "context", "checkpoints", "sessions", "run-feed", "chat-stream", "completed-runs",
  "workspace-files", "settings-save", "ui-render", "loop", "sandbox", "environment",
].map((name) => `test/${name}.test.mjs`);

function batches() {
  if (unknown) throw new Error(`未知参数 ${unknown}`);
  if (full && selected.length) throw new Error("--full 不能和指定测试文件一起用");
  if (selected.length) return [selected.map((file) => {
    const resolved = path.resolve(repo, file);
    const relative = path.relative(path.join(repo, "test"), resolved);
    if (path.isAbsolute(relative) || relative.startsWith("..") || !relative.endsWith(".test.mjs")) {
      throw new Error(`请指定 test/ 下的 .test.mjs 文件：${file}`);
    }
    return path.join("test", relative);
  })];
  if (full) return [fs.readdirSync(path.join(repo, "test")).filter((name) => name.endsWith(".test.mjs")).map((name) => path.join("test", name))];
  return [quickFiles, ["--test-name-pattern=^\\[quick\\]", "test/providers.test.mjs", "test/server.test.mjs"]];
}

async function runBatch(args, project, temp) {
  const child = spawn(process.execPath, ["--test", "--test-reporter=tap", ...args], {
    cwd: project,
    env: { ...process.env, UA_HOME: project, TEMP: temp, TMP: temp, TMPDIR: temp },
    stdio: ["ignore", "pipe", "inherit"],
  });
  const stopped = once(child, "close");
  const lines = createInterface({ input: child.stdout });
  const forward = () => child.kill();
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"];
  for (const signal of signals) process.once(signal, forward);
  let count;
  lines.on("line", (line) => {
    process.stdout.write(line + "\n");
    const summary = /^# tests (\d+)$/.exec(line);
    if (summary) count = Number(summary[1]);
  });
  try {
    const [code] = await stopped;
    return { code: code ?? 1, count };
  } finally {
    for (const signal of signals) process.off(signal, forward);
  }
}

async function main() {
  const run = batches();
  const tempParent = fs.realpathSync(os.tmpdir());
  const scratch = fs.mkdtempSync(path.join(tempParent, "ua-verify-"));
  try {
    const project = path.join(scratch, "project");
    const temp = path.join(scratch, "tmp");
    fs.mkdirSync(project);
    fs.mkdirSync(temp);
    // 只复制源码与示例配置。相对路径、UA_HOME 和所有测试夹具都指向临时目录。
    for (const entry of ["core", "public", "test", "tools", "server.mjs", "config.example.json", "README.md"]) {
      fs.cpSync(path.join(repo, entry), path.join(project, entry), { recursive: true });
    }

    let total = 0;
    for (const batch of run) {
      const { code, count } = await runBatch(batch, project, temp);
      if (code !== 0) return code;
      if (!count) throw new Error("未执行任何测试");
      total += count;
    }
    if (!full && !selected.length && total > 100) throw new Error(`日常回归有 ${total} 项，超过 100 项上限`);
    console.log(`[run-tests] ${total} 项通过（${full ? "全量回归" : selected.length ? "指定文件" : "日常回归"}）`);
    return 0;
  } finally {
    if (path.dirname(scratch) === tempParent && path.basename(scratch).startsWith("ua-verify-")) {
      fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 5 });
    }
  }
}

try {
  process.exitCode = await main();
} catch (error) {
  console.error("[run-tests] " + error.message);
  process.exitCode = 1;
}
