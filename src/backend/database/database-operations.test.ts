import fs from "node:fs";
import { spawn, execFile } from "node:child_process";
import { promisify } from "node:util";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { build } from "vite";
import { once } from "node:events";
import { NativeFs } from "../../native/native-fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AppError } from "../../shared/error";
import { JsonTool } from "../../shared/utils/json-tool";
import * as preview from "./project-preview";
import * as migrations from "../migration/database-migrations";
import { PROJECT_DATABASE_APPLIED_WRITEBACK_MIGRATIONS_META_KEY } from "../migration/database-migrations";
import { ProjectDataReader } from "../project/project-data-reader";
import {
  ProjectDatabase,
  build_sqlite_file_uri,
  type ProjectDatabaseAccess,
} from "./database-operations";

let temp_dir = "";
let cleanup_databases: ProjectDatabase[] = [];

/** 将测试工程限制在本例临时目录。 */
function project_path(name: string): string {
  return path.join(temp_dir, name);
}

/** 登记真实连接，由 afterEach 先关闭再删除临时目录。 */
function create_database(): ProjectDatabase {
  const database = new ProjectDatabase("1.0.0");
  cleanup_databases.push(database);
  return database;
}

/** 创建真实工程并登记连接清理。 */
async function create_database_project(
  name: string,
): Promise<{ database: ProjectDatabase; lg_path: string }> {
  const database = create_database();
  const lg_path = project_path(`${name}.lg`);
  await database.create_project(lg_path, name);
  return { database, lg_path };
}

/** 从公开读取结果取得指定 meta，保持数据库序列化边界。 */
async function read_meta(
  database: ProjectDatabase,
  project_path: string,
  key: string,
  default_value: unknown,
): Promise<unknown> {
  return (
    ((await database.get_all_meta(project_path)) as Record<string, unknown>)[key] ?? default_value
  );
}

/** 观察 SQLite 是否仍保留 WAL 侧文件。 */
function has_project_sidecar(lg_path: string): boolean {
  return [`${lg_path}-wal`, `${lg_path}-shm`].some((sidecar_path) => fs.existsSync(sidecar_path));
}

/** 复制持有未检查点 WAL 的工程，模拟异常退出后遗留的主文件与 WAL，返回副本路径。 */
function create_crashed_project(lg_path: string, name: string): string {
  const crashed_path = project_path(name);
  using holder = new DatabaseSync(lg_path); // 保持连接，阻止检查点合并 WAL。
  holder.exec("PRAGMA wal_autocheckpoint=0");
  holder.prepare("INSERT INTO meta (key, value) VALUES (?, ?)").run("wal_probe", '"wal"');
  fs.copyFileSync(lg_path, crashed_path);
  fs.copyFileSync(`${lg_path}-wal`, `${crashed_path}-wal`);
  return crashed_path;
}

/** 读取承载已提交数据的主文件与 WAL，缺失记为 null。`-shm` 只是可重建的索引，不参与比较。 */
function read_project_data(lg_path: string): Array<Buffer | null> {
  return ["", "-wal"].map((suffix) =>
    fs.existsSync(lg_path + suffix) ? fs.readFileSync(lg_path + suffix) : null,
  );
}

/** 读取 SQLite 文件头中的自动回收模式，直接观察 .lg 物理契约。 */
function read_auto_vacuum_mode(lg_path: string): number {
  using db = new DatabaseSync(lg_path);
  const row = db.prepare("PRAGMA auto_vacuum").get();
  return Number(row?.["auto_vacuum"] ?? 0);
}

/** 构造使用旧物理模式的最小工程，供首次打开场景验证真实转换。 */
function create_legacy_project(lg_path: string, name: string): void {
  using db = new DatabaseSync(lg_path);
  db.exec(`
    PRAGMA auto_vacuum=NONE;
    CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  `);
  db.prepare("INSERT INTO meta (key, value) VALUES (?, ?)").run(
    "name",
    JsonTool.stringifyStrict(name),
  );
}

beforeEach(() => {
  temp_dir = fs.mkdtempSync(path.join(os.tmpdir(), "linguagacha-database-"));
  cleanup_databases = [];
});

afterEach(async () => {
  for (const database of cleanup_databases.splice(0)) {
    await database.close();
  }
  vi.restoreAllMocks();
  fs.rmSync(temp_dir, { recursive: true, force: true });
});

it(
  "真实 Electron 的预览不改原文件，关闭显式回写 WAL 且不创建缺失文件",
  { timeout: 45_000 },
  async () => {
    await build({
      configFile: false,
      logLevel: "silent",
      build: {
        outDir: path.join(temp_dir, "bundle"),
        lib: {
          entry: path.resolve("src/backend/database/database-operations.ts"),
          formats: ["es"],
          fileName: () => "database.mjs",
        },
        rolldownOptions: { external: [/^node:/u], platform: "node" },
        minify: false,
      },
    });
    const entry = path.join(temp_dir, "probe.mjs");
    fs.writeFileSync(
      entry,
      `
    import assert from 'node:assert/strict';
    import fs from 'node:fs';
    import { DatabaseSync } from 'node:sqlite';
    import { ProjectDatabase } from ${JSON.stringify(pathToFileURL(path.join(temp_dir, "bundle/database.mjs")).href)};
    const file = ${JSON.stringify(path.join(temp_dir, "electron # %.lg"))};
    const database = new ProjectDatabase('1.0.0');
    try {
      await database.create_project(file, 'electron');
      await database.transaction(file, writer => writer.set_meta(file, 'target_app_version', '2.0.0'));
      const original = fs.readFileSync(file);
      const check = () => {
        assert.deepEqual(fs.readFileSync(file), original);
        assert.equal(fs.existsSync(file + '-wal'), false);
        assert.equal(fs.existsSync(file + '-shm'), false);
      };
      await database.read_project_preview(file);
      check();
      await assert.rejects(database.prepare(file), {code: 'project.newer_app_version'});
      check();
      // 保持一个空闲连接，避免其关闭时自动回写掩盖待验证的显式 checkpoint。
      const holder = new DatabaseSync(file);
      try {
        const reader = new DatabaseSync(file, { readOnly: true });
        try {
          reader.exec('BEGIN');
          reader.prepare('SELECT COUNT(*) FROM meta').get();
          await database.transaction(file, writer => writer.set_meta(file, 'electron_checkpoint', 'saved'));
          await assert.rejects(database.close_project(file), { code: 'database.busy' });
          assert.deepEqual(fs.readFileSync(file), original);
        } finally {
          reader.close();
        }
        await database.close_project(file);
        fs.copyFileSync(file, file + '.copy');
        assert.equal((await database.get_all_meta(file + '.copy')).electron_checkpoint, 'saved');
        const copy = new DatabaseSync(file + '.copy', { readOnly: true });
        try {
          assert.equal(copy.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
        } finally {
          copy.close();
        }
      } finally {
        holder.close();
      }
      await assert.rejects(database.close_project(file + '.missing'), { code: 'project.not_found' });
      assert.equal(fs.existsSync(file + '.missing'), false);
      console.log('project-checkpoint-ok', JSON.stringify(process.versions));
    } finally {
      await database.close();
    }
  `,
    );
    const executable = createRequire(import.meta.url)("electron") as string;
    const result = await promisify(execFile)(executable, [entry], {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
      timeout: 30_000,
      windowsHide: true,
    });
    expect(result.stdout).toContain("project-checkpoint-ok");
  },
);

describe("ProjectDatabase", () => {
  it("查询批次拒绝写 SQL，成功与失败都释放连接", async () => {
    const { database, lg_path } = await create_database_project("query");
    const before = fs.readFileSync(lg_path);
    await database.read_project_preview(lg_path);
    expect(fs.readFileSync(lg_path)).toEqual(before);
    expect(has_project_sidecar(lg_path)).toBe(false);
    let handle: DatabaseSync | undefined;
    vi.spyOn(preview, "read_project_preview").mockImplementationOnce((db) => {
      handle = db;
      db.exec("DELETE FROM meta");
      throw new Error("write unexpectedly allowed");
    });
    await expect(database.read_project_preview(lg_path)).rejects.toMatchObject({
      cause: expect.objectContaining({ errcode: 8 }),
    });
    expect(handle?.isOpen).toBe(false);
    expect(fs.readFileSync(lg_path)).toEqual(before);
    expect(has_project_sidecar(lg_path)).toBe(false);
  });

  it("高版本确认绑定重新读取的规范版本，等待期间保持单文件和原始事实", async () => {
    const { database, lg_path } = await create_database_project("newer");
    await database.transaction(lg_path, (writer) =>
      writer.set_meta(lg_path, "target_app_version", "02.001.0"),
    );
    {
      using db = new DatabaseSync(lg_path);
      db.exec("ALTER TABLE assets DROP COLUMN sort_order");
    }
    const original = fs.readFileSync(lg_path);
    for (const confirmation of [undefined, true, "02.001.0", "2.0.0"]) {
      await expect(database.prepare(lg_path, confirmation)).rejects.toMatchObject({
        code: "project.newer_app_version",
        severity: "expected",
        public_details: { target_app_version: "2.1.0", current_app_version: "1.0.0" },
      });
      expect(fs.readFileSync(lg_path)).toEqual(original);
      expect(has_project_sidecar(lg_path)).toBe(false);
    }
    await database.prepare(lg_path, "2.1.0");
    expect(await read_meta(database, lg_path, "target_app_version", "")).toBe("02.001.0");
    await database.transaction(lg_path, (writer) =>
      writer.set_meta(lg_path, "target_app_version", "2.01.00"),
    );
    await database.prepare(lg_path, "2.1.0");
    await database.transaction(lg_path, (writer) =>
      writer.set_meta(lg_path, "target_app_version", "2.2.0"),
    );
    await expect(database.prepare(lg_path, "2.1.0")).rejects.toMatchObject({
      code: "project.newer_app_version",
      public_details: { target_app_version: "2.2.0" },
    });
    expect(has_project_sidecar(lg_path)).toBe(false);
  });

  it("无效版本字段允许准备并在事务中修正，缺失文件不会被查询创建", async () => {
    const { database, lg_path } = await create_database_project("invalid-version");
    {
      using db = new DatabaseSync(lg_path);
      db.exec("UPDATE meta SET value = 'invalid-json' WHERE key = 'target_app_version'");
    }
    await database.prepare(lg_path);
    expect(await read_meta(database, lg_path, "target_app_version", "")).toBe("1.0.0");
    const missing = project_path("missing.lg");
    await expect(database.prepare(missing)).rejects.toMatchObject({
      code: "project.not_found",
      public_details: { filename: "missing.lg" },
    });
    await expect(database.read_project_preview(missing)).rejects.toMatchObject({
      code: "project.not_found",
    });
    expect(fs.existsSync(missing)).toBe(false);
  });

  it.each(["sync", "async"] as const)("%s 作用域在操作完成后释放真实连接", async (mode) => {
    const { database, lg_path } = await create_database_project("scope-timing");
    const entered = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const close = vi.spyOn(DatabaseSync.prototype, "close");
    const read = (reader: ProjectDatabaseAccess) => {
      expect(reader.get_all_meta(lg_path).name).toBe("scope-timing");
      expect(close).not.toHaveBeenCalled();
      return 42;
    };
    if (mode === "sync") expect(await database.read(lg_path, read)).toBe(42);
    else {
      const result = database.read(lg_path, async (reader) => {
        read(reader);
        entered.resolve();
        await finish.promise;
        return 42;
      });
      await entered.promise;
      expect(close).not.toHaveBeenCalled();
      finish.resolve();
      await expect(result).resolves.toBe(42);
    }
    expect(close).toHaveBeenCalledTimes(1);
    expect(has_project_sidecar(lg_path)).toBe(false);
  });

  it("作用域保留主异常、关闭异常及已提交恢复信息", async () => {
    const { database, lg_path } = await create_database_project("scope-errors");
    const main = new Error("operation failed");
    const committed = new AppError("data.committed_sync_failed", {
      public_details: {
        committed: true,
        action: "reload_project",
        section_revisions: { items: 7 },
      },
    });
    for (const error of [main, committed, undefined])
      for (const close_fails of [false, true]) {
        const close = new Error("close failed");
        if (close_fails)
          vi.spyOn(DatabaseSync.prototype, "close").mockImplementationOnce(() => {
            throw close;
          });
        const operation = () => {
          if (error !== undefined) throw error;
          return 42;
        };
        let caught: unknown;
        try {
          const result = await database.read(lg_path, operation);
          expect(result).toBe(42);
        } catch (failure) {
          caught = failure;
        }
        if (error !== undefined && close_fails) {
          expect(caught).toHaveProperty("cause.errors", [
            error,
            expect.objectContaining({ cause: close }),
          ]);
          if (error === committed)
            expect(caught).toMatchObject({
              code: committed.code,
              public_details: committed.public_details,
            });
        } else if (error !== undefined) expect(caught).toBe(error);
        else if (close_fails) expect(caught).toHaveProperty("cause", close);
        else expect(caught).toBeUndefined();
        await database.close();
        vi.restoreAllMocks();
      }
  });

  it("新建拒绝已有目标并保留原有内容", async () => {
    const database = create_database();
    const target = project_path("existing.lg");
    fs.writeFileSync(target, "existing content");
    await expect(
      (async () => await database.create_project(target, "replacement"))(),
    ).rejects.toThrow(expect.objectContaining({ code: "project.already_exists" }));
    expect(fs.readFileSync(target, "utf8")).toBe("existing content");
  });

  it("WAL 初始化失败会关闭连接并删除本次创建的空文件", async () => {
    const database = create_database();
    const target = project_path("failed-wal.lg");
    const original = DatabaseSync.prototype.exec;
    const failure = vi.spyOn(DatabaseSync.prototype, "exec").mockImplementation(function (
      this: DatabaseSync,
      sql,
    ) {
      if (sql === "PRAGMA journal_mode=WAL")
        throw Object.assign(new Error("database is locked"), { errcode: 5 });
      return original.call(this, sql);
    });
    await expect((async () => await database.create_project(target, "failed"))()).rejects.toThrow(
      expect.objectContaining({ code: "database.busy" }),
    );
    expect(fs.existsSync(target)).toBe(false);
    expect(has_project_sidecar(target)).toBe(false);
    failure.mockRestore();
    await database.create_project(target, "retry");
    expect(await read_meta(database, target, "name", "")).toBe("retry");
  });

  it("提交后关闭失败保留工程并明确禁止重放写入", async () => {
    const database = create_database();
    const target = project_path("committed.lg");
    vi.spyOn(DatabaseSync.prototype, "close").mockImplementationOnce(() => {
      throw new Error("close failed");
    });
    await expect(
      (async () => await database.create_project(target, "committed"))(),
    ).rejects.toThrow(
      expect.objectContaining({
        code: "data.committed_sync_failed",
        public_details: { committed: true, action: "reload_project" },
      }),
    );
    expect(fs.existsSync(target)).toBe(true);
    await database.close();
    expect(await read_meta(database, target, "name", "")).toBe("committed");
  });

  it("新建失败且清理失败时保留两个异常与残留文件", async () => {
    const native_fs = new NativeFs();
    const database = new ProjectDatabase("1.0.0", native_fs);
    cleanup_databases.push(database);
    const target = project_path("cleanup-failed.lg");
    vi.spyOn(native_fs, "unlink").mockImplementationOnce(() => {
      throw new Error("remove failed");
    });
    let failure: unknown;
    try {
      await database.create_project(target, "failed", () => {
        throw new Error("initialize failed");
      });
    } catch (error) {
      failure = error;
    }
    expect(failure).toHaveProperty("cause.errors", [
      expect.objectContaining({ cause: expect.objectContaining({ message: "initialize failed" }) }),
      expect.objectContaining({ cause: expect.objectContaining({ message: "remove failed" }) }),
    ]);
    expect(fs.existsSync(target)).toBe(true);
  });

  it.each([false, true])(
    "真实进程持锁：持续占用=%s",
    async (persistent) => {
      const target = project_path("locked.lg");
      // 子进程独立释放锁，父进程阻塞在 DatabaseSync 时仍能观察真实 SQLite 等待行为。
      const child = spawn(
        process.execPath,
        [
          "--input-type=commonjs",
          "-e",
          `
      const { DatabaseSync } = require('node:sqlite');
      const db = new DatabaseSync(process.argv[1]);
      db.exec('PRAGMA journal_mode=DELETE; BEGIN EXCLUSIVE');
      process.on('message', (delay) => {
        setTimeout(() => { db.exec('COMMIT'); db.close(); process.disconnect(); }, delay);
        process.send('armed');
      });
      process.send('locked');
    `,
          target,
        ],
        { stdio: ["ignore", "ignore", "pipe", "ipc"], windowsHide: true },
      );
      const exited = once(child, "exit");
      try {
        await once(child, "message");
        if (!persistent) {
          const armed = once(child, "message");
          child.send(300);
          await armed;
        }
        const database = create_database();
        if (persistent) {
          await expect((async () => await database.prepare(target))()).rejects.toThrow(
            expect.objectContaining({
              code: "database.busy",
              severity: "warning",
              diagnostic_context: expect.objectContaining({
                operation: "query",
                sqlite_code: 5,
              }),
            }),
          );
          child.send(0);
        } else {
          await database.prepare(target);
        }
        await exited;
        await database.prepare(target);
        await database.transaction(target, (writer) =>
          writer.set_meta(target, "name", "available"),
        );
        expect(await read_meta(database, target, "name", "")).toBe("available");
      } finally {
        if (child.exitCode === null) child.kill();
        await exited;
      }
    },
    15000,
  );

  it("新建工程使用 FULL auto-vacuum", async () => {
    const database = create_database();
    const lg_path = project_path("auto-vacuum-full.lg");

    await database.create_project(lg_path, "auto-vacuum-full");

    expect(read_auto_vacuum_mode(lg_path)).toBe(1);
  });

  it("首次打开历史工程时回收空闲页并保留项目事实", async () => {
    const lg_path = project_path("legacy-auto-vacuum.lg");
    create_legacy_project(lg_path, "legacy-auto-vacuum");
    {
      using db = new DatabaseSync(lg_path);
      db.exec("CREATE TABLE retired_payload (data BLOB NOT NULL)");
      db.prepare("INSERT INTO retired_payload (data) VALUES (?)").run(
        Buffer.alloc(2 * 1024 * 1024, 0x41),
      );
      db.exec("DELETE FROM retired_payload");
    }
    const size_before_open = fs.statSync(lg_path).size;
    const database = create_database();

    await database.prepare(lg_path);
    expect(await read_meta(database, lg_path, "name", "")).toBe("legacy-auto-vacuum");

    expect(read_auto_vacuum_mode(lg_path)).toBe(1);
    expect(fs.statSync(lg_path).size).toBeLessThan(size_before_open);
    expect(has_project_sidecar(lg_path)).toBe(false);
  });

  it("物理整理失败时仍可读取历史工程", async () => {
    const lg_path = project_path("deferred-auto-vacuum.lg");
    create_legacy_project(lg_path, "deferred-auto-vacuum");
    const database = create_database();
    const original_exec = DatabaseSync.prototype.exec;
    let vacuum_failed = false;
    vi.spyOn(DatabaseSync.prototype, "exec").mockImplementation(function (this: DatabaseSync, sql) {
      if (sql === "VACUUM") {
        vacuum_failed = true;
        throw new Error("vacuum unavailable");
      }
      return Reflect.apply(original_exec, this, [sql]) as void;
    });

    await database.prepare(lg_path);
    expect(await read_meta(database, lg_path, "name", "")).toBe("deferred-auto-vacuum");
    expect(vacuum_failed).toBe(true);
    expect(read_auto_vacuum_mode(lg_path)).toBe(0);
  });

  it("快照保留原工程字节与副文件，包含异常退出遗留 WAL 中的已提交数据", async () => {
    const { database, lg_path } = await create_database_project("snapshot-clean");
    const crashed_path = create_crashed_project(lg_path, "snapshot-crashed.lg");
    const crashed_bytes = read_project_data(crashed_path);
    const clean_bytes = read_project_data(lg_path);

    await database.export_snapshot(crashed_path, project_path("crashed-copy.lg"));
    await database.export_snapshot(lg_path, project_path("clean-copy.lg"));

    expect(read_project_data(crashed_path)).toEqual(crashed_bytes);
    expect(read_project_data(lg_path)).toEqual(clean_bytes);
    expect(has_project_sidecar(lg_path)).toBe(false); // 无 WAL 时不留下副文件。
    expect(await read_meta(database, project_path("crashed-copy.lg"), "wal_probe", null)).toBe(
      "wal",
    );

    const missing_output = project_path("missing-snapshot.lg");
    await expect(
      database.export_snapshot(project_path("missing.lg"), missing_output),
    ).rejects.toMatchObject({ code: "project.not_found" });
    expect(fs.existsSync(missing_output)).toBe(false);
  });

  it("工程关闭遇到 WAL 读事务时报告 busy，活跃快照和重试后的主文件都包含最新提交", async () => {
    const { database, lg_path } = await create_database_project("checkpoint # %");
    const live_copy = project_path("active-copy.lg");
    const snapshot = project_path("active-snapshot.lg");
    const closed_copy = project_path("closed-copy.lg");
    {
      using reader = new DatabaseSync(lg_path, { readOnly: true });
      reader.exec("BEGIN");
      expect(
        reader.prepare("SELECT value FROM meta WHERE key = 'checkpoint_probe'").get(),
      ).toBeUndefined();
      await database.transaction(lg_path, (writer) =>
        writer.set_meta(lg_path, "checkpoint_probe", "saved"),
      );
      fs.copyFileSync(lg_path, live_copy);
      using stale = new DatabaseSync(live_copy);
      expect(
        stale.prepare("SELECT value FROM meta WHERE key = 'checkpoint_probe'").get(),
      ).toBeUndefined();
      await database.export_snapshot(lg_path, snapshot);
      expect(has_project_sidecar(snapshot)).toBe(false);
      expect(await read_meta(database, snapshot, "checkpoint_probe", null)).toBe("saved");
      await expect(database.close_project(lg_path)).rejects.toMatchObject({
        code: "database.busy",
      });
      expect(await read_meta(database, lg_path, "checkpoint_probe", null)).toBe("saved");
    }
    await database.close_project(lg_path);
    fs.copyFileSync(lg_path, closed_copy);
    expect(await read_meta(database, closed_copy, "checkpoint_probe", null)).toBe("saved");
    using reopened = new DatabaseSync(closed_copy, { readOnly: true });
    expect(reopened.prepare("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
  });

  it("收尾不创建已经移走的工程", async () => {
    const database = create_database();
    const missing = project_path("missing-checkpoint.lg");
    await expect(database.close_project(missing)).rejects.toMatchObject({
      code: "project.not_found",
    });
    expect(fs.existsSync(missing)).toBe(false);
  });

  it("超过 Windows 传统路径上限的长路径工程关闭时仍能显式回写 WAL 且不创建缺失文件", async () => {
    const database = create_database();
    const native = new NativeFs();
    const deep_dir = path.join(temp_dir, "a".repeat(120), "b".repeat(120), "中文 # % space");
    const lg_path = path.join(deep_dir, "long # %.lg");
    const closed_copy = project_path("long-closed-copy.lg");
    const missing = path.join(deep_dir, "missing.lg");
    try {
      expect(lg_path.length).toBeGreaterThan(260);
      await database.create_project(lg_path, "long-checkpoint");
      await database.transaction(lg_path, (writer) =>
        writer.set_meta(lg_path, "checkpoint_probe", "saved"),
      );
      await database.close_project(lg_path);
      native.copy_file(lg_path, closed_copy);
      expect(await read_meta(database, closed_copy, "checkpoint_probe", null)).toBe("saved");
      await expect(database.close_project(missing)).rejects.toMatchObject({
        code: "project.not_found",
      });
      expect(native.exists(missing)).toBe(false);
    } finally {
      await database.close();
      await native.remove_async(path.join(temp_dir, "a".repeat(120)), {
        recursive: true,
        force: true,
      });
    }
  });

  it("替换失败时被覆盖工程连同遗留 WAL 原样归位，成功后新工程不重放旧 WAL", async () => {
    const { lg_path } = await create_database_project("replace-old");
    const target_path = create_crashed_project(lg_path, "replace-target.lg");
    const target_bytes = read_project_data(target_path);
    const { database: next_database, lg_path: next_path } =
      await create_database_project("replace-next");
    await next_database.transaction(next_path, (writer) =>
      writer.set_meta(next_path, "replace_probe", "next"),
    );
    const native = new NativeFs();
    const rename = native.rename.bind(native);
    const rename_spy = vi.spyOn(native, "rename").mockImplementation((source, destination) => {
      if (source === next_path) throw new Error("target locked");
      rename(source, destination);
    });
    const database = new ProjectDatabase("1.0.0", native);
    cleanup_databases.push(database);

    await expect(database.replace_project_file(next_path, target_path)).rejects.toThrow();
    expect(read_project_data(target_path)).toEqual(target_bytes);
    expect(fs.readdirSync(temp_dir).sort()).toEqual([
      "replace-next.lg",
      "replace-old.lg",
      "replace-target.lg",
      "replace-target.lg-wal",
    ]);

    rename_spy.mockRestore();
    await database.replace_project_file(next_path, target_path);
    expect(await read_meta(database, target_path, "replace_probe", null)).toBe("next");
    expect(await read_meta(database, target_path, "wal_probe", null)).toBeNull();
    expect(fs.readdirSync(temp_dir).sort()).toEqual(["replace-old.lg", "replace-target.lg"]);
  });

  it("替换后的备份清理失败仍报告已提交，并保留新工程", async () => {
    const { lg_path: target_path } = await create_database_project("cleanup-old");
    const { lg_path: source_path } = await create_database_project("cleanup-new");
    const native = new NativeFs();
    const database = new ProjectDatabase("1.0.0", native);
    cleanup_databases.push(database);
    vi.spyOn(native, "unlink").mockImplementation(() => {
      throw new Error("backup locked");
    });

    await expect(database.replace_project_file(source_path, target_path)).rejects.toMatchObject({
      code: "data.committed_sync_failed",
      public_details: { committed: true },
    });
    expect(await read_meta(database, target_path, "name", null)).toBe("cleanup-new");
  });

  it("普通 scoped 操作结束后不常驻 WAL 副文件", async () => {
    const database = create_database();
    const lg_path = project_path("scoped.lg");

    await database.create_project(lg_path, "scoped");
    await database.transaction(lg_path, (writer) =>
      writer.set_meta(lg_path, "target_language", "ZH"),
    );
    await read_meta(database, lg_path, "target_language", "");

    expect(has_project_sidecar(lg_path)).toBe(false);
  });

  it("close_project 显式 checkpoint 后只复制主文件仍包含已提交写入", async () => {
    const database = create_database();
    const lg_path = project_path("close-checkpoint.lg");
    await database.create_project(lg_path, "close-checkpoint");

    // 外部连接模拟独立读取 worker 结束后仍有已提交 WAL；close_project 的收尾必须
    // 由真实可写连接合并，而不能只依赖此前业务连接关闭时的偶然 checkpoint。
    const holder = new DatabaseSync(lg_path);
    try {
      holder.exec("PRAGMA wal_autocheckpoint=0");
      holder.prepare("INSERT INTO meta (key, value) VALUES (?, ?)").run("close_probe", '"saved"');
      expect(fs.existsSync(`${lg_path}-wal`)).toBe(true);
      // 未结算的真实读事务阻止 TRUNCATE；close_project 不能把“未合并”伪装成成功。
      holder.exec("BEGIN");
      holder.prepare("SELECT value FROM meta WHERE key = ?").get("close_probe");
      await expect(database.close_project(lg_path)).rejects.toMatchObject({
        code: "database.busy",
      });
      expect(fs.existsSync(`${lg_path}-wal`)).toBe(true);
      holder.exec("ROLLBACK");
    } finally {
      holder.close();
    }

    await database.close_project(lg_path);

    expect(has_project_sidecar(lg_path)).toBe(false);
    const copy_path = project_path("close-checkpoint-copy.lg");
    fs.copyFileSync(lg_path, copy_path);
    expect(has_project_sidecar(copy_path)).toBe(false);
    const copy_url = pathToFileURL(copy_path);
    copy_url.searchParams.set("immutable", "1");
    using copied = new DatabaseSync(copy_url, { readOnly: true });
    expect(copied.prepare("SELECT value FROM meta WHERE key = ?").get("close_probe")).toEqual({
      value: '"saved"',
    });
  }, 15_000);

  it("首次打开旧工程时写回质量规则身份并满足严格读取契约", async () => {
    const { database, lg_path } = await create_database_project("legacy-quality-rule-identity");
    await database.transaction(lg_path, (writer) =>
      writer.set_rules(lg_path, "glossary", [{ src: "缺失身份", dst: "译文" }]),
    );
    const applied_ids = (await read_meta(
      database,
      lg_path,
      PROJECT_DATABASE_APPLIED_WRITEBACK_MIGRATIONS_META_KEY,
      [],
    )) as string[];
    await database.close_project(lg_path);
    // 新工程已执行全部迁移，移除目标 id 才能模拟历史工程首次打开。
    {
      using legacy_db = new DatabaseSync(lg_path);
      legacy_db
        .prepare("UPDATE meta SET value = ? WHERE key = ?")
        .run(
          JsonTool.stringifyStrict(
            applied_ids.filter((id) => id !== "quality-rule-entry-identity"),
          ),
          PROJECT_DATABASE_APPLIED_WRITEBACK_MIGRATIONS_META_KEY,
        );
    }

    await database.prepare(lg_path);
    const quality = await database.read(lg_path, (reader) => {
      const data_reader = new ProjectDataReader(reader);
      return data_reader.build_quality_block(lg_path, data_reader.get_all_meta(lg_path));
    });
    expect(quality.glossary.entries).toHaveLength(1);

    expect(await database.get_rules(lg_path, "glossary")).toEqual([
      { entry_id: expect.any(String), src: "缺失身份", dst: "译文" },
    ]);
    expect(
      await read_meta(
        database,
        lg_path,
        PROJECT_DATABASE_APPLIED_WRITEBACK_MIGRATIONS_META_KEY,
        [],
      ),
    ).toContain("quality-rule-entry-identity");
  });

  it("作用域结束后旧访问对象失效，排队读取等待事务提交", async () => {
    const { database, lg_path } = await create_database_project("queued");
    const entered = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    let saved: ProjectDatabaseAccess | undefined;
    const transaction = database.transaction(lg_path, async (writer) => {
      saved = writer;
      writer.set_meta(lg_path, "value", 42);
      entered.resolve();
      await finish.promise;
    });
    await entered.promise;
    let read_finished = false;
    const read = database.get_all_meta(lg_path).then((meta) => {
      read_finished = true;
      return meta;
    });
    let preview_finished = false;
    const preview = database.read_project_preview(lg_path).then((value) => {
      preview_finished = true;
      return value;
    });
    await Promise.resolve();
    expect(preview_finished).toBe(false);
    expect(read_finished).toBe(false);
    expect(has_project_sidecar(lg_path)).toBe(true);
    finish.resolve();
    await transaction;
    expect(await read).toHaveProperty("value", 42);
    expect((await preview).file_paths).toEqual([]);
    expect(() => saved!.get_all_meta(lg_path)).toThrow();
    expect(has_project_sidecar(lg_path)).toBe(false);
  });

  it("关闭失败保留连接，后续收尾可以重试", async () => {
    const { database, lg_path } = await create_database_project("close-retry");
    vi.spyOn(DatabaseSync.prototype, "close").mockImplementationOnce(() => {
      throw new Error("close failed");
    });
    await expect(database.get_all_meta(lg_path)).rejects.toThrow();
    await database.close();
    expect(has_project_sidecar(lg_path)).toBe(false);
  });

  it("项目数据库初始化失败时关闭连接并保留原始原因", async () => {
    const database = create_database();
    const lg_path = project_path("open-failed.lg");
    fs.writeFileSync(lg_path, "");
    const open_failure = new Error("migration failed");
    let connection_close: ReturnType<typeof vi.spyOn> | null = null;
    vi.spyOn(migrations, "run_project_database_migrations").mockImplementationOnce((db) => {
      connection_close = vi.spyOn(db, "close");
      throw open_failure;
    });

    await expect((async () => await database.prepare(lg_path))()).rejects.toThrow(
      expect.objectContaining({
        cause: open_failure,
        diagnostic_context: expect.objectContaining({ operation: "migration" }),
      }),
    );

    expect(connection_close).not.toBeNull();
    expect(connection_close).toHaveBeenCalledTimes(1);
  });

  it("事务失败时回滚已排队写入", async () => {
    const database = create_database();
    const lg_path = project_path("rollback.lg");
    await database.create_project(lg_path, "rollback");

    await expect(
      database.transaction(lg_path, (database) => {
        database.set_meta(lg_path, "target_language", "ZH");
        throw new Error("rollback");
      }),
    ).rejects.toThrow(
      expect.objectContaining({ cause: expect.objectContaining({ message: "rollback" }) }),
    );

    expect(await read_meta(database, lg_path, "target_language", "missing")).toBe("missing");
  });

  it("创建工程事务失败时先结束 scoped 连接再删除新文件", async () => {
    const database = create_database();
    const lg_path = project_path("create-rollback.lg");

    await expect(
      (async () =>
        await database.create_project(lg_path, "create-rollback", (database) => {
          database.set_meta(lg_path, "target_language", "ZH");
          throw new Error("rollback");
        }))(),
    ).rejects.toThrow(
      expect.objectContaining({ cause: expect.objectContaining({ message: "rollback" }) }),
    );

    expect(fs.existsSync(lg_path)).toBe(false);
    expect(has_project_sidecar(lg_path)).toBe(false);
  });

  it("回滚失败时保留两个原因并关闭失效连接", async () => {
    const { database, lg_path } = await create_database_project("rollback-failed");
    const original = DatabaseSync.prototype.exec;
    vi.spyOn(DatabaseSync.prototype, "exec").mockImplementation(function (this: DatabaseSync, sql) {
      if (sql === "ROLLBACK") throw new Error("rollback failed");
      return original.call(this, sql);
    });
    let failure: unknown;
    try {
      await database.transaction(lg_path, (database) => {
        database.set_meta(lg_path, "target_language", "ZH");
        throw new Error("write failed");
      });
    } catch (error) {
      failure = error;
    }
    expect(failure).toHaveProperty("cause.errors", [
      expect.objectContaining({ message: "write failed" }),
      expect.objectContaining({ message: "rollback failed" }),
    ]);
    expect(has_project_sidecar(lg_path)).toBe(false);
    expect(await read_meta(database, lg_path, "target_language", "missing")).toBe("missing");
  });

  it("build_sqlite_file_uri 正确编码 Windows 盘符、长路径、UNC 与特殊字符且空 authority", () => {
    const cases: Array<[string, boolean, string]> = [
      [
        "C:\\dir # % + & = [1]\\test 中文.lg",
        true,
        "file:///C:/dir%20%23%20%25%20%2B%20%26%20%3D%20%5B1%5D/test%20%E4%B8%AD%E6%96%87.lg?mode=rw",
      ],
      [
        "\\\\?\\C:\\dir # %\\a.lg",
        true,
        "file:////%3F/C:/dir%20%23%20%25/a.lg?mode=rw",
      ],
      [
        "\\\\?\\Volume{1234}\\a #1.lg",
        true,
        "file:////%3F/Volume%7B1234%7D/a%20%231.lg?mode=rw",
      ],
      [
        "\\\\server\\share\\dir\\a # %.lg",
        true,
        "file:////server/share/dir/a%20%23%20%25.lg?mode=rw",
      ],
      [
        "\\\\localhost\\share\\a.lg",
        true,
        "file:////localhost/share/a.lg?mode=rw",
      ],
      [
        "\\\\服务器\\share\\a.lg",
        true,
        "file:////%E6%9C%8D%E5%8A%A1%E5%99%A8/share/a.lg?mode=rw",
      ],
      [
        "\\\\?\\UNC\\localhost\\share\\a # %.lg",
        true,
        "file:////%3F/UNC/localhost/share/a%20%23%20%25.lg?mode=rw",
      ],
      [
        "\\\\?\\UNC\\服务器\\share\\a.lg",
        true,
        "file:////%3F/UNC/%E6%9C%8D%E5%8A%A1%E5%99%A8/share/a.lg?mode=rw",
      ],
    ];
    for (const [native_path, is_windows, expected] of cases) {
      const uri = build_sqlite_file_uri(native_path, { mode: "rw" }, is_windows);
      expect(uri.href).toBe(expected);
      expect(uri.hostname).toBe("");
    }
    const posix_uri = build_sqlite_file_uri("/tmp/a # %/demo.lg", { mode: "rw" }, false);
    expect(posix_uri.searchParams.get("mode")).toBe("rw");
    expect(posix_uri.pathname).toContain("%23");
    expect(posix_uri.pathname).toContain("%25");
  });

  it("read 走 query 模式：缺失文件不建库不建目录，特殊字符长路径可往返打开", async () => {
    const database = create_database();
    const missing_dir = project_path("missing-read-dir");
    const missing = path.join(missing_dir, "absent.lg");

    await expect(database.read(missing, (reader) => reader.get_all_meta(missing))).rejects.toMatchObject(
      {
        code: "project.not_found",
        public_details: { filename: "absent.lg" },
      },
    );
    expect(fs.existsSync(missing)).toBe(false);
    expect(fs.existsSync(missing_dir)).toBe(false);

    const special_dir = path.join(temp_dir, "dir # % + & = [1] 中文");
    fs.mkdirSync(special_dir, { recursive: true });
    const special_lg = path.join(special_dir, "test # % + & = [1] 中文.lg");
    await database.create_project(special_lg, "special");
    expect(await read_meta(database, special_lg, "name", "")).toBe("special");
    await database.close_project(special_lg);
    expect(has_project_sidecar(special_lg)).toBe(false);
  });

  it("suspend_project_access 阻断非 checkpoint 访问并按路径身份匹配，放行关闭与恢复后重读", async () => {
    const { database, lg_path } = await create_database_project("suspend-access");
    await database.transaction(lg_path, (writer) => writer.set_meta(lg_path, "probe", "ok"));
    await database.close_project(lg_path);
    expect(has_project_sidecar(lg_path)).toBe(false);

    const resume_first = database.suspend_project_access(lg_path);
    const resume_second = database.suspend_project_access(lg_path);
    try {
      await expect(database.get_all_meta(lg_path)).rejects.toMatchObject({
        code: "runtime.cancelled",
        diagnostic_context: expect.objectContaining({ reason: "project_checkpoint_in_progress" }),
      });
      await expect(database.read_project_preview(lg_path)).rejects.toMatchObject({
        code: "runtime.cancelled",
      });
      if (process.platform === "win32") {
        const alternate_case = path.join(path.dirname(lg_path), path.basename(lg_path).toUpperCase());
        await expect(database.get_all_meta(alternate_case)).rejects.toMatchObject({
          code: "runtime.cancelled",
        });
      }
      expect(has_project_sidecar(lg_path)).toBe(false);
      await database.close_project(lg_path);
      expect(has_project_sidecar(lg_path)).toBe(false);

      // 嵌套暂停计数：重复调用第一个恢复闭包不会提前放开第二个暂停。
      resume_first();
      resume_first();
      await expect(database.get_all_meta(lg_path)).rejects.toMatchObject({
        code: "runtime.cancelled",
      });
    } finally {
      resume_first();
      resume_second();
    }

    expect(await read_meta(database, lg_path, "probe", "")).toBe("ok");
  });

  it("move_project_file 先收尾遗留 WAL 再搬迁，拒绝已存在目标并支持大小写同文件改名与 EXDEV 回退", async () => {
    const { database, lg_path } = await create_database_project("rename-src");
    const crashed_path = create_crashed_project(lg_path, "rename-crashed.lg");
    expect(has_project_sidecar(crashed_path)).toBe(true);

    const occupied_path = project_path("occupied.lg");
    fs.writeFileSync(occupied_path, "taken");
    expect(() => database.check_rename_project_target(crashed_path, occupied_path)).toThrow(
      expect.objectContaining({ code: "project.already_exists" }),
    );

    const sidecar_only_target = project_path("sidecar-only.lg");
    fs.writeFileSync(`${sidecar_only_target}-wal`, "orphan");
    expect(() => database.check_rename_project_target(crashed_path, sidecar_only_target)).toThrow(
      expect.objectContaining({ code: "project.already_exists" }),
    );
    fs.unlinkSync(`${sidecar_only_target}-wal`);

    const renamed_path = project_path("rename-done.lg");
    await database.move_project_file(crashed_path, renamed_path);
    expect(fs.existsSync(crashed_path)).toBe(false);
    expect(has_project_sidecar(crashed_path)).toBe(false);
    expect(has_project_sidecar(renamed_path)).toBe(false);
    expect(await read_meta(database, renamed_path, "wal_probe", null)).toBe("wal");

    if (process.platform === "win32") {
      const upper_path = project_path("RENAME-DONE.lg");
      expect(database.check_rename_project_target(renamed_path, upper_path)).toBe("same_file");
      await database.move_project_file(renamed_path, upper_path);
      expect(fs.readdirSync(temp_dir)).toContain("RENAME-DONE.lg");
      expect(await read_meta(database, upper_path, "wal_probe", null)).toBe("wal");
    }

    const native = new NativeFs();
    const exdev_db = new ProjectDatabase("1.0.0", native);
    cleanup_databases.push(exdev_db);
    const exdev_source = project_path("exdev-src.lg");
    const exdev_target = project_path("exdev-dst.lg");
    await exdev_db.create_project(exdev_source, "exdev-project");
    vi.spyOn(native, "rename").mockImplementationOnce(() => {
      throw Object.assign(new Error("cross-device link not permitted"), { code: "EXDEV" });
    });
    await exdev_db.move_project_file(exdev_source, exdev_target);
    expect(fs.existsSync(exdev_source)).toBe(false);
    expect(await read_meta(exdev_db, exdev_target, "name", "")).toBe("exdev-project");
  });
});
