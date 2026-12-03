import fs from "node:fs";
import { StringDecoder } from "node:string_decoder";

const MAX_PREVIEW_BYTES = 64 * 1024;

export async function readFilePreview(path) {
  let handle;
  try {
    handle = await fs.promises.open(path, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0));
  } catch (error) {
    if (["ENOENT", "ENOTDIR"].includes(error.code)) return { status: 404, error: "文件不存在" };
    const entry = await fs.promises.stat(path).catch(() => null);
    if (error.code === "EISDIR" || (entry && !entry.isFile())) return { status: 400, error: "这不是文件" };
    throw error;
  }

  try {
    const stat = await handle.stat();
    if (!stat.isFile()) return { status: 400, error: "这不是文件" };
    const buffer = Buffer.allocUnsafe(Math.min(stat.size, MAX_PREVIEW_BYTES));
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
      if (!bytesRead) break;
      length += bytesRead;
    }
    const prefix = buffer.subarray(0, length);
    if (prefix.includes(0)) return { status: 400, error: "不是文本文件" };
    const truncated = stat.size > MAX_PREVIEW_BYTES;
    // 达到字节上限时，丢掉尾部被截断的 UTF-8 字符。
    const text = truncated ? new StringDecoder("utf8").write(prefix) : prefix.toString("utf8");
    return { status: 200, text, truncated, bytes: stat.size };
  } finally {
    await handle.close();
  }
}
