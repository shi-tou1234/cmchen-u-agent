import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { readFilePreview } from "../core/server/file-preview.mjs";
import { tmpDir } from "./helpers.mjs";

test("附件预览短读时继续填充，只读取 64 KiB 并关闭文件句柄", async (t) => {
  const file = path.join(tmpDir(), "large.txt");
  const source = "x".repeat(128 * 1024);
  fs.writeFileSync(file, source);
  const open = fs.promises.open;
  let bytesRead = 0;
  let closed = false;
  t.mock.method(fs.promises, "open", async (...args) => {
    const handle = await open(...args);
    return {
      stat: () => handle.stat(),
      async read(buffer, offset, length, position) {
        const result = await handle.read(buffer, offset, Math.min(length, 7000), position);
        bytesRead += result.bytesRead;
        return result;
      },
      async close() { await handle.close(); closed = true; },
    };
  });
  assert.deepEqual(await readFilePreview(file), {
    status: 200, bytes: source.length, text: source.slice(0, 65536), truncated: true,
  });
  assert.equal(bytesRead, 65536);
  assert.equal(closed, true);
});
