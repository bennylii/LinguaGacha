import { finished } from "node:stream/promises";
import type { JsonRecord } from "../../../domain/json";
import { JsonTool } from "../../../shared/utils/json-tool";
import type { NativeFs } from "../../../native/native-fs";

/** 每个 writer 只保留一批与一个在途写入；超大单条独立写，不截断内容。 */
const JSONL_BATCH_BUDGET = Object.freeze({ bytes: 256 * 1024, records: 1024 });

export type JsonlLineWriter = Readonly<{
  /** 普通追加同步完成；仅刷新批次时返回背压，调用方必须等待。 */
  write(value: JsonRecord): void | Promise<void>;
  close(): Promise<void>;
  destroy(primary_error?: unknown): Promise<void>;
}>;

export function create_jsonl_line_writer(
  native_fs: Pick<NativeFs, "create_write_stream">,
  file_path: string,
  log_cleanup_failure?: (error: unknown) => void,
): JsonlLineWriter {
  const stream = native_fs.create_write_stream(file_path);
  let failure: Error | null = null;
  let lines: string[] = [];
  let bytes = 0;
  let closing: Promise<void> | null = null;
  let destroying: Promise<void> | null = null;
  const remember_error = (error: Error): void => {
    failure ??= error;
  };
  stream.on("error", remember_error);
  // 完成观察必须立即消费拒绝；warning 查询期间也可能发生尚未写入的打开失败。
  const completion = finished(stream, { cleanup: true }).then(
    () => undefined,
    (error: Error) => remember_error(error),
  );
  // finished 在 error 时可能早于 close 结算；Windows 删除目录必须另等句柄关闭。
  const closed = new Promise<void>((resolve) => stream.once("close", resolve));

  function assert_writable(): void {
    if (failure !== null) throw failure;
    if (closing !== null || destroying !== null) throw new Error("JSONL writer is closed");
  }

  async function write_chunk(chunk: string): Promise<void> {
    if (failure !== null) throw failure;
    await new Promise<void>((resolve, reject) => {
      const settle = (error?: Error | null): void => {
        stream.removeListener("error", on_error);
        stream.removeListener("close", on_close);
        if (error === null || error === undefined) resolve();
        else {
          remember_error(error);
          reject(error);
        }
      };
      const on_error = (error: Error): void => settle(error);
      const on_close = (): void =>
        settle(failure ?? new Error("JSONL stream closed before write completed"));
      // 每批监听及时移除；不能反复 race 同一个未结算的完成 Promise 而累积反应。
      stream.once("error", on_error);
      stream.once("close", on_close);
      try {
        stream.write(chunk, settle);
      } catch (error) {
        settle(error instanceof Error ? error : new Error(String(error)));
      }
    });
    if (failure !== null) throw failure;
  }

  function flush(): Promise<void> | undefined {
    if (lines.length === 0) return;
    const chunk = lines.join("");
    lines = [];
    bytes = 0;
    return write_chunk(chunk);
  }

  function append(line: string, size: number): void | Promise<void> {
    if (failure !== null) throw failure;
    if (size > JSONL_BATCH_BUDGET.bytes) return write_chunk(line);
    lines.push(line);
    bytes += size;
    if (bytes >= JSONL_BATCH_BUDGET.bytes || lines.length >= JSONL_BATCH_BUDGET.records) {
      return flush();
    }
  }

  return {
    write(value) {
      assert_writable();
      const line = `${JsonTool.stringifyStrict(value)}\n`;
      const size = Buffer.byteLength(line, "utf8");
      if (bytes + size > JSONL_BATCH_BUDGET.bytes) {
        const pending = flush();
        if (pending !== undefined) return pending.then(() => append(line, size));
      }
      return append(line, size);
    },
    close() {
      if (closing !== null) return closing;
      closing = (async () => {
        if (failure !== null) throw failure;
        if (destroying !== null) throw new Error("JSONL writer is closed");
        await flush();
        if (failure !== null) throw failure;
        stream.end();
        await Promise.all([completion, closed]);
        stream.removeListener("error", remember_error);
        if (failure !== null) throw failure;
      })();
      return closing;
    },
    destroy(primary_error) {
      destroying ??= (async () => {
        lines = [];
        bytes = 0;
        stream.destroy();
        await Promise.all([completion, closed]);
        stream.removeListener("error", remember_error);
        if (failure === null || failure === primary_error) return;
        // 主动销毁未结束的流会报告提前关闭；这不是另一次清理故障。
        if ("code" in failure && failure.code === "ERR_STREAM_PREMATURE_CLOSE") return;
        log_cleanup_failure?.(failure);
      })();
      return destroying;
    },
  };
}
