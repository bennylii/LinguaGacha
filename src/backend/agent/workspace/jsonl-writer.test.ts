import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Writable } from "node:stream";
import { describe, expect, it } from "vitest";
import { NativeFs } from "../../../native/native-fs";
import { create_jsonl_line_writer } from "./jsonl-writer";
import type { JsonRecord } from "../../../domain/json";

/** 只替换流协作者；生产入口仍使用 NativeFs 的文件流。 */
function create_writer(stream: Writable) {
  return create_jsonl_line_writer(
    { create_write_stream: () => stream as fs.WriteStream },
    "test.jsonl",
  );
}

describe("JSONL writer", () => {
  it("真实文件保留空集合、Unicode、跨批顺序和末尾换行", async () => {
    using directory = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-jsonl-"));
    const file = path.join(directory.path, "rows.jsonl");
    const writer = create_jsonl_line_writer(new NativeFs(), file);
    const rows = Array.from({ length: 2300 }, (_, id) => ({ id, text: '姫🙂\n"' }));
    for (const row of rows) {
      const pending = writer.write(row);
      if (pending !== undefined) await pending;
    }
    await writer.close();
    expect(fs.readFileSync(file, "utf8")).toBe(
      rows.map((row) => `${JSON.stringify(row)}\n`).join(""),
    );
    const empty = create_jsonl_line_writer(new NativeFs(), file);
    await empty.close();
    expect(fs.readFileSync(file, "utf8")).toBe("");
  });

  it("按字节刷新，超大单条独立写入，背压时不消费后续条目", async () => {
    const chunks: Buffer[] = [];
    const releases: (() => void)[] = [];
    const stream = new Writable({
      write(chunk: Buffer, _encoding, callback) {
        chunks.push(Buffer.from(chunk));
        releases.push(() => callback());
      },
    });
    const writer = create_writer(stream);
    let consumed = 0;
    const rows = [{ text: "中".repeat(50_000) }, { text: "🙂".repeat(100_000) }, { last: true }];
    const writing = (async () => {
      for (const row of rows) {
        consumed += 1;
        const pending = writer.write(row);
        if (pending !== undefined) await pending;
      }
      await writer.close();
    })();
    expect(consumed).toBe(2);
    expect(chunks).toHaveLength(1);
    releases.shift()!();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(consumed).toBe(2);
    expect(chunks).toHaveLength(2);
    releases.shift()!();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(consumed).toBe(3);
    releases.shift()!();
    await writing;
    expect(chunks.map((chunk) => chunk.toString())).toEqual(
      rows.map((row) => `${JSON.stringify(row)}\n`),
    );
  });

  it("首次写入前的真实打开失败被观察且可清理", async () => {
    using directory = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-jsonl-open-"));
    const writer = create_jsonl_line_writer(new NativeFs(), directory.path);
    await new Promise<void>((resolve) => setImmediate(resolve));
    await expect(writer.close()).rejects.toBeInstanceOf(Error);
    await writer.destroy();
    fs.renameSync(directory.path, `${directory.path}-closed`);
    fs.renameSync(`${directory.path}-closed`, directory.path);
  });

  it.each(["write", "final"])("%s 失败保留原始错误并等待 close", async (phase) => {
    const failure = Object.assign(new Error("simulated ENOSPC"), { code: "ENOSPC" });
    let release_close: (() => void) | undefined;
    const stream = new Writable({
      write(_chunk, _encoding, callback) {
        callback(phase === "write" ? failure : undefined);
      },
      final(callback) {
        callback(phase === "final" ? failure : undefined);
      },
      destroy(error, callback) {
        release_close = () => callback(error);
      },
    });
    const writer = create_writer(stream);
    writer.write({ id: 1 });
    const closing = writer.close();
    // close 的错误由业务拥有者观察；destroy 还必须等待异步句柄关闭。
    const rejected = expect(closing).rejects.toBe(failure);
    await new Promise<void>((resolve) => setImmediate(resolve));
    let destroyed = false;
    const destroying = writer.destroy().then(() => {
      destroyed = true;
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(destroyed).toBe(false);
    release_close!();
    await rejected;
    await destroying;
    expect(stream.closed).toBe(true);
    expect(stream.listenerCount("error")).toBe(0);
  });

  it("提前关闭解除在途背压且不遗留监听器", async () => {
    const stream = new Writable({
      write() {
        this.destroy();
      },
    });
    const writer = create_writer(stream);
    const pending = writer.write({ text: "x".repeat(300_000) });
    await expect(pending).rejects.toBeInstanceOf(Error);
    await writer.destroy();
    expect(stream.listenerCount("error")).toBe(0);
  });

  it("连续批次不累积监听器，严格序列化失败后可回收", async () => {
    let writes = 0;
    const stream = new Writable({
      write(_chunk, _encoding, callback) {
        writes += 1;
        callback();
      },
    });
    const writer = create_writer(stream);
    const listener_count = stream.listenerCount("error");
    for (let index = 0; index < 60; index += 1) {
      await writer.write({ index, text: "x".repeat(300_000) });
      expect(stream.listenerCount("error")).toBe(listener_count);
    }
    expect(writes).toBe(60);
    const circular: JsonRecord = {};
    circular["self"] = circular;
    expect(() => writer.write(circular)).toThrow();
    await writer.destroy();
    expect(stream.closed).toBe(true);
    expect(stream.listenerCount("error")).toBe(0);
  });
});
