import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { JsonValue } from "../../domain/json";
import { AppError } from "../../shared/error/app-error";
import { create_volume_epub_fixture, type VolumeDocumentFixture } from "../../test/epub-fixture";
import { ProjectDatabase } from "../database/database-operations";
import { EpubAst } from "../file/epub/epub-ast";
import { ProjectSessionState } from "../project/project-session-state";
import { RuntimeOperationGate } from "../runtime-operation-gate";
import type { NoveliaClient, RemoteChapterTask, RemoteWorkspace } from "./novelia-client";
import { parse_novel_url, sha256_text } from "./novelia-source";
import {
  build_remote_source_binding,
  REMOTE_EPUB_MAP_META_KEY,
  REMOTE_SOURCE_META_KEY,
} from "./remote-source";
import {
  RemoteWorkspaceSubmissionService,
  type RemoteWorkspaceSnapshot,
} from "./workspace-submission-service";
import { build_wenku_epub_map, build_wenku_epub_package } from "./wenku-epub-source";

const NOVEL_URL = "https://n.novelia.cc/novel/kakuyomu/12345";
const WENKU_URL = "https://n.novelia.cc/wenku/12345";
const ASSET_PATH = "テスト小説.txt";
const EPUB_ASSET_PATH = "テスト小説.epub";
const ASSET_TEXT = "# 第一章\n本文一\n本文二";

interface Fixture {
  service: RemoteWorkspaceSubmissionService;
  database: ProjectDatabase;
  session_state: ProjectSessionState;
  runtime_gate: RuntimeOperationGate;
  lg_path: string;
  write_chapter_translation: ReturnType<typeof vi.fn>;
  read_chapter_task: ReturnType<typeof vi.fn>;
  read_workspace: ReturnType<typeof vi.fn>;
}

/** 整本 EPUB 资产的条目与章节映射都来自真实导入管线，用例只声明分卷文档。 */
async function create_epub_asset(documents: VolumeDocumentFixture[]): Promise<{
  bytes: Uint8Array;
  map: ReturnType<typeof build_wenku_epub_map>;
}> {
  const ref = parse_novel_url(WENKU_URL);
  const volume_bytes = await create_volume_epub_fixture(documents);
  const pkg = await build_wenku_epub_package({
    ref,
    metadata: {
      title: "テスト小説",
      title_jp: "テスト小説",
      title_zh: null,
      introduction_jp: "",
      introduction_zh: null,
      glossary: {},
      chapter_count: 1,
      volumes: [{ volume_id: "1.epub", title: "第一卷" }],
    },
    client: { download_wenku_volume_epub: async () => volume_bytes },
  });
  return { bytes: pkg.bytes, map: build_wenku_epub_map(pkg) };
}

/** 工作区、项目条目与上传端口都可注入，用例只声明影响提交结果的事实。 */
async function create_fixture(options: {
  workspace: RemoteWorkspace;
  tasks: RemoteChapterTask[];
  items?: Array<{ src: string; dst: string; status: string }>;
  translation_error?: Error;
  task_error?: Error;
  pending_task?: boolean;
  refresh_credentials?: (origin: string) => Promise<boolean>;
  novel_url?: string;
  project_name?: string;
  /** 提供时按整本 EPUB 资产构造工程，缺失映射用于覆盖旧工程。 */
  epub?: { documents: VolumeDocumentFixture[]; with_map: boolean };
}): Promise<Fixture> {
  const database = new ProjectDatabase("1.0.0");
  const lg_path = path.join(temp_dir, `${options.project_name ?? "demo"}.lg`);
  await database.create_project(lg_path, "demo");
  const session_state = new ProjectSessionState();
  await session_state.mark_loaded(lg_path);
  const novel_url = options.novel_url ?? NOVEL_URL;
  const asset_path = options.epub === undefined ? ASSET_PATH : EPUB_ASSET_PATH;
  const binding = build_remote_source_binding({
    ref: parse_novel_url(novel_url),
    title: "テスト小説",
    asset_path,
    remote_hash: sha256_text(ASSET_TEXT),
    chapter_count: 1,
    synced_at: "2026-10-20T00:00:00.000Z",
  });
  const items = options.items ?? [
    { src: "本文一", dst: "工程一", status: "PROCESSED" },
    { src: "本文二", dst: "工程二", status: "PROCESSED" },
  ];
  const epub_asset =
    options.epub === undefined ? null : await create_epub_asset(options.epub.documents);
  const epub_with_map = options.epub?.with_map === true;
  const epub_items =
    epub_asset === null
      ? []
      : (await new EpubAst().read_from_stream(epub_asset.bytes, asset_path))
          .slice()
          .sort((left, right) => left.row - right.row);
  await database.transaction(lg_path, (writer) => {
    if (epub_asset === null) {
      writer.add_asset(lg_path, asset_path, Buffer.from(ASSET_TEXT), "TXT", null);
      writer.set_items(lg_path, [
        { id: 1, row: 0, src: "# 第一章", dst: "", status: "NONE", file_path: asset_path },
        ...items.map((item, index) => ({
          id: index + 2,
          row: index + 1,
          src: item.src,
          dst: item.dst,
          status: item.status,
          file_path: asset_path,
        })),
      ]);
    } else {
      writer.add_asset(lg_path, asset_path, epub_asset.bytes, "EPUB", null);
      const dst_by_src = new Map(items.map((item) => [item.src, item] as const));
      writer.set_items(
        lg_path,
        epub_items.map((item, index) => {
          const translated = dst_by_src.get(item.src);
          return {
            id: index + 1,
            row: item.row,
            src: item.src,
            dst: translated?.dst ?? "",
            name_src: item.name_src,
            name_dst: item.name_dst,
            extra_field: item.extra_field,
            tag: item.tag,
            file_type: item.file_type,
            file_path: asset_path,
            status: translated?.status ?? "NONE",
            skip_internal_filter: item.skip_internal_filter,
          } as unknown as JsonValue;
        }),
      );
      if (epub_with_map) {
        writer.set_meta(lg_path, REMOTE_EPUB_MAP_META_KEY, epub_asset.map as unknown as JsonValue);
      }
    }
    writer.set_meta(lg_path, REMOTE_SOURCE_META_KEY, binding as unknown as JsonValue);
  });

  let task_index = 0;
  const client = {
    read_workspace: vi.fn(async () => options.workspace),
    read_chapter_task: vi.fn(
      async (
        _ref: unknown,
        _chapter: unknown,
        _options: unknown,
        signal?: AbortSignal,
      ): Promise<RemoteChapterTask> => {
        if (options.task_error !== undefined) throw options.task_error;
        if (options.pending_task === true) {
          return await new Promise<RemoteChapterTask>((_resolve, reject) => {
            signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
          });
        }
        const task = options.tasks[Math.min(task_index, options.tasks.length - 1)]!;
        task_index += 1;
        return task;
      },
    ),
    write_chapter_translation: vi.fn(async () => {
      if (options.translation_error !== undefined) throw options.translation_error;
    }),
  };
  const runtime_gate = new RuntimeOperationGate();
  const service = new RemoteWorkspaceSubmissionService({
    database,
    session_state,
    runtime_gate,
    client: client as unknown as NoveliaClient,
    ...(options.refresh_credentials === undefined
      ? {}
      : { refresh_credentials: options.refresh_credentials }),
  });
  return {
    service,
    database,
    session_state,
    runtime_gate,
    lg_path,
    write_chapter_translation: client.write_chapter_translation,
    read_chapter_task: client.read_chapter_task,
    read_workspace: client.read_workspace,
  };
}

function workspace(chapter_count: number): RemoteWorkspace {
  return {
    title_jp: "テスト小説",
    title_zh: null,
    introduction_jp: "",
    introduction_zh: null,
    glossary_id: "glossary-1",
    glossary: {},
    chapters: Array.from({ length: chapter_count }, (_value, index) => ({
      chapter_id: `chapter-${index + 1}`,
      volume_id: null,
      title: "第一章",
      translated: false,
    })),
  };
}

function task(input: Partial<RemoteChapterTask> = {}): RemoteChapterTask {
  return {
    paragraph_jp: ["本文一", "本文二"],
    old_paragraph_zh: null,
    glossary_id: "glossary-1",
    glossary: {},
    old_glossary_id: null,
    ...input,
  };
}

/** 后台提交没有完成回调，轮询到目标状态再断言。 */
async function wait_for_status(
  service: RemoteWorkspaceSubmissionService,
  status: string,
): Promise<void> {
  await vi.waitFor(
    () => {
      expect(service.get_snapshot().status).toBe(status);
    },
    { timeout: 3_000, interval: 10 },
  );
}

let temp_dir = "";

beforeEach(() => {
  temp_dir = fs.mkdtempSync(path.join(os.tmpdir(), "linguagacha-workspace-"));
});

afterEach(async () => {
  vi.restoreAllMocks();
  fs.rmSync(temp_dir, { recursive: true, force: true });
});

describe("RemoteWorkspaceSubmissionService", () => {
  it.each(["EN", "ZH-HANT"])("目标语言为 %s 时，即使译文完整也不触网", async (language) => {
    const fixture = await create_fixture({ workspace: workspace(1), tasks: [task()] });
    try {
      await fixture.database.transaction(fixture.lg_path, (writer) => {
        writer.set_meta(fixture.lg_path, "target_language", language);
      });
      await expect(fixture.service.start()).rejects.toMatchObject({
        code: "remote.workspace_target_language_unsupported",
      });
      expect(fixture.service.get_snapshot().status).toBe("idle");
      expect(fixture.runtime_gate.get_snapshot().owner).toBeNull();
      expect(fixture.read_workspace).not.toHaveBeenCalled();
      expect(fixture.read_chapter_task).not.toHaveBeenCalled();
      expect(fixture.write_chapter_translation).not.toHaveBeenCalled();
    } finally {
      await fixture.service.dispose();
      await fixture.database.close();
    }
  });

  it.each([
    ["切到另一个已绑定工程", "remote.binding_changed"],
    ["卸载后重开同一路径", "remote.binding_changed"],
    ["更换绑定", "remote.binding_changed"],
    ["改为英文目标语言", "remote.workspace_target_language_unsupported"],
  ])("上传准备期间%s时拒绝旧请求并释放租约", async (scenario, code) => {
    const fixture = await create_fixture({ workspace: workspace(1), tasks: [task()] });
    const other =
      scenario === "切到另一个已绑定工程"
        ? await create_fixture({ workspace: workspace(1), tasks: [task()], project_name: "other" })
        : null;
    const { service, database, lg_path, session_state, runtime_gate } = fixture;
    const read_meta = database.get_all_meta.bind(database);
    const prepared = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    vi.spyOn(database, "get_all_meta").mockImplementationOnce(async (project_path) => {
      const meta = await read_meta(project_path);
      prepared.resolve();
      await resume.promise;
      return meta;
    });
    const published: string[] = [];
    const unsubscribe = service.subscribe((snapshot) => published.push(snapshot.status));
    const start = service.start();
    try {
      await prepared.promise;
      await runtime_gate.run_project_write(async () => {
        if (other !== null) {
          await session_state.mark_loaded(other.lg_path);
        } else if (scenario === "卸载后重开同一路径") {
          await session_state.clear();
          await session_state.mark_loaded(lg_path);
        } else {
          await database.transaction(lg_path, (writer) => {
            if (scenario === "改为英文目标语言") {
              writer.set_meta(lg_path, "target_language", "EN");
            } else {
              const changed = build_remote_source_binding({
                ref: parse_novel_url("https://n.novelia.cc/novel/kakuyomu/98765"),
                title: "新绑定小说",
                asset_path: ASSET_PATH,
                remote_hash: sha256_text(ASSET_TEXT),
                chapter_count: 1,
                synced_at: "2026-10-20T00:00:00.000Z",
              });
              writer.set_meta(lg_path, REMOTE_SOURCE_META_KEY, changed as unknown as JsonValue);
            }
          });
        }
      });
      resume.resolve();

      await expect(start).rejects.toMatchObject({ code });
      expect(service.get_snapshot().status).toBe("idle");
      expect(published).toEqual([]);
      expect(runtime_gate.get_snapshot().owner).toBeNull();
      expect(fixture.read_workspace).not.toHaveBeenCalled();
      expect(fixture.read_chapter_task).not.toHaveBeenCalled();
      expect(fixture.write_chapter_translation).not.toHaveBeenCalled();

      if (scenario === "改为英文目标语言") {
        await runtime_gate.run_project_write(() =>
          database.transaction(lg_path, (writer) =>
            writer.set_meta(lg_path, "target_language", "ZH"),
          ),
        );
      }
      if (other !== null) await session_state.mark_loaded(lg_path);
      await service.start();
      await wait_for_status(service, "completed");
      expect(fixture.write_chapter_translation).toHaveBeenCalledOnce();
      expect(runtime_gate.get_snapshot().owner).toBeNull();
    } finally {
      resume.resolve();
      await Promise.allSettled([start]);
      unsubscribe();
      await service.dispose();
      await database.close();
      await other?.database.close();
    }
  });

  it("关闭等待租约内的上传准备收尾，且不启动远端读取", async () => {
    const { service, database, read_workspace, runtime_gate } = await create_fixture({
      workspace: workspace(1),
      tasks: [task()],
    });
    const read_meta = database.get_all_meta.bind(database);
    const checking = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    vi.spyOn(database, "get_all_meta")
      .mockImplementationOnce(read_meta)
      .mockImplementationOnce(async (project_path) => {
        const meta = await read_meta(project_path);
        checking.resolve();
        await resume.promise;
        return meta;
      });
    const start = service.start();
    try {
      await checking.promise;
      expect(runtime_gate.get_snapshot().owner).toBe("remote_workspace");
      await expect(runtime_gate.run_project_write(() => undefined)).rejects.toMatchObject({
        code: "runtime.busy",
      });
      const closing = service.dispose();
      const rejected = expect(start).rejects.toMatchObject({ code: "runtime.disposed" });
      resume.resolve();
      await rejected;
      await closing;
      expect(runtime_gate.get_snapshot().owner).toBeNull();
      expect(service.get_snapshot().status).toBe("idle");
      expect(read_workspace).not.toHaveBeenCalled();
    } finally {
      resume.resolve();
      await Promise.allSettled([start]);
      await service.dispose();
      await database.close();
    }
  });

  it("只上传工程中已完成的本地译文，不采用站点旧译", async () => {
    const fixture = await create_fixture({
      workspace: workspace(1),
      tasks: [task({ old_paragraph_zh: ["站点一", "站点二"] })],
    });
    try {
      await fixture.service.start();
      await wait_for_status(fixture.service, "completed");

      expect(fixture.write_chapter_translation).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ chapter_id: "chapter-1" }),
        { glossary_id: "glossary-1", paragraphs_zh: ["工程一", "工程二"] },
        expect.any(AbortSignal),
      );
      expect(fixture.service.get_snapshot()).toMatchObject({
        status: "completed",
        totals: { chapters: 1, uploaded: 1, skipped: 0, failed: 0 },
        chapters: [{ state: "uploaded", ready: 2, missing: 0, message: null }],
      });
    } finally {
      await fixture.database.close();
    }
  });

  it("工作区首次读取遇到无效令牌时，续期后才开始逐章上传", async () => {
    const refresh = vi.fn(async () => true);
    const fixture = await create_fixture({
      workspace: workspace(1),
      tasks: [task()],
      refresh_credentials: refresh,
    });
    try {
      fixture.read_workspace.mockRejectedValueOnce(
        new AppError("remote.auth_rejected", {
          public_details: { status: 401, reason: "invalid_token" },
        }),
      );
      await fixture.service.start();
      await wait_for_status(fixture.service, "completed");
      expect(refresh).toHaveBeenCalledExactlyOnceWith("https://n.novelia.cc");
      expect(fixture.read_workspace).toHaveBeenCalledTimes(2);
      expect(fixture.write_chapter_translation).toHaveBeenCalledOnce();
    } finally {
      await fixture.service.dispose();
      await fixture.database.close();
    }
  });

  it("只提交绑定资产的条目，不串用相同行号的其它资产", async () => {
    const fixture = await create_fixture({
      workspace: workspace(1),
      tasks: [task({ old_paragraph_zh: ["站点一", "站点二"] })],
    });
    const existing = await fixture.database.get_all_items(fixture.lg_path);
    await fixture.database.transaction(fixture.lg_path, (writer) => {
      writer.add_asset(fixture.lg_path, "其它.txt", Buffer.from(ASSET_TEXT), "TXT", null);
      writer.set_items(fixture.lg_path, [
        ...existing,
        {
          id: 20,
          row: 0,
          src: "# 第一章",
          dst: "其它标题",
          status: "PROCESSED",
          file_path: "其它.txt",
        },
        {
          id: 21,
          row: 1,
          src: "本文一",
          dst: "其它一",
          status: "PROCESSED",
          file_path: "其它.txt",
        },
        {
          id: 22,
          row: 2,
          src: "本文二",
          dst: "其它二",
          status: "PROCESSED",
          file_path: "其它.txt",
        },
        {
          id: 23,
          row: "invalid",
          src: "本文二",
          dst: "坏行",
          status: "PROCESSED",
          file_path: ASSET_PATH,
        },
      ]);
    });
    const read_all_items = vi.spyOn(fixture.database, "get_all_items");
    const read_asset_items = vi.spyOn(fixture.database, "get_items_by_file_path");
    try {
      await fixture.service.start();
      await wait_for_status(fixture.service, "completed");

      expect(fixture.write_chapter_translation).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ chapter_id: "chapter-1" }),
        { glossary_id: "glossary-1", paragraphs_zh: ["工程一", "工程二"] },
        expect.any(AbortSignal),
      );
      expect(read_all_items).not.toHaveBeenCalled();
      expect(read_asset_items).toHaveBeenCalledTimes(1);
      expect(read_asset_items).toHaveBeenCalledWith(fixture.lg_path, ASSET_PATH);
    } finally {
      await fixture.database.close();
    }
  });

  it("绑定资产缺失时在读取条目前拒绝启动", async () => {
    const fixture = await create_fixture({
      workspace: workspace(1),
      tasks: [task()],
    });
    await fixture.database.transaction(fixture.lg_path, (writer) => {
      writer.delete_asset(fixture.lg_path, ASSET_PATH);
    });
    const read_asset_items = vi.spyOn(fixture.database, "get_items_by_file_path");
    try {
      await expect(fixture.service.start()).rejects.toMatchObject({
        code: "remote.source_not_bound",
        public_details: { reason: "asset_missing", asset_path: ASSET_PATH },
      });
      expect(read_asset_items).not.toHaveBeenCalled();
    } finally {
      await fixture.database.close();
    }
  });

  it("逐章发布 reading、uploading 与 uploaded 进度", async () => {
    const fixture = await create_fixture({
      workspace: workspace(1),
      tasks: [task()],
    });
    const snapshots: RemoteWorkspaceSnapshot[] = [];
    const unsubscribe = fixture.service.subscribe((snapshot) => snapshots.push(snapshot));
    try {
      await fixture.service.start();
      await wait_for_status(fixture.service, "completed");
      unsubscribe();

      const states = new Set(
        snapshots.flatMap((snapshot) => snapshot.chapters.map((chapter) => chapter.state)),
      );
      expect(states).toEqual(new Set(["pending", "reading", "uploading", "uploaded"]));
      const first_uploaded = snapshots.find((snapshot) =>
        snapshot.chapters.some((chapter) => chapter.state === "uploaded"),
      );
      expect(first_uploaded?.totals.uploaded).toBe(1);
    } finally {
      await fixture.database.close();
    }
  });

  it("本地译文缺行时跳过该章并记录缺失行数", async () => {
    const fixture = await create_fixture({
      workspace: workspace(1),
      tasks: [task()],
      items: [
        { src: "本文一", dst: "工程一", status: "PROCESSED" },
        { src: "本文二", dst: "", status: "NONE" },
      ],
    });
    try {
      await fixture.service.start();
      await wait_for_status(fixture.service, "completed");

      expect(fixture.write_chapter_translation).not.toHaveBeenCalled();
      expect(fixture.service.get_snapshot()).toMatchObject({
        status: "completed",
        totals: { chapters: 1, uploaded: 0, skipped: 1, failed: 0 },
        chapters: [
          { state: "skipped", ready: 1, missing: 1, message: "local_translation_incomplete" },
        ],
      });
    } finally {
      await fixture.database.close();
    }
  });

  it("本地译文与站点旧译逐段一致时跳过该章", async () => {
    const fixture = await create_fixture({
      workspace: workspace(1),
      tasks: [task({ old_paragraph_zh: ["站点一 ", "站点二"] })],
      items: [
        { src: "本文一", dst: "站点一", status: "PROCESSED" },
        { src: "本文二", dst: "站点二", status: "PROCESSED" },
      ],
    });
    try {
      await fixture.service.start();
      await wait_for_status(fixture.service, "completed");

      // 内容与站点一致的上传不改变读者可见内容，不发出站点写请求。
      expect(fixture.write_chapter_translation).not.toHaveBeenCalled();
      expect(fixture.service.get_snapshot()).toMatchObject({
        status: "completed",
        totals: { chapters: 1, uploaded: 0, skipped: 1, failed: 0 },
        chapters: [
          { state: "skipped", ready: 2, missing: 0, message: "identical_to_remote_translation" },
        ],
      });
    } finally {
      await fixture.database.close();
    }
  });

  it("本地译文与站点旧译存在差异时照常上传", async () => {
    const fixture = await create_fixture({
      workspace: workspace(1),
      tasks: [task({ old_paragraph_zh: ["站点一", "旧译二"] })],
      items: [
        { src: "本文一", dst: "站点一", status: "PROCESSED" },
        { src: "本文二", dst: "工程二", status: "PROCESSED" },
      ],
    });
    try {
      await fixture.service.start();
      await wait_for_status(fixture.service, "completed");

      expect(fixture.write_chapter_translation).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ chapter_id: "chapter-1" }),
        { glossary_id: "glossary-1", paragraphs_zh: ["站点一", "工程二"] },
        expect.any(AbortSignal),
      );
      expect(fixture.service.get_snapshot()).toMatchObject({
        status: "completed",
        totals: { chapters: 1, uploaded: 1, skipped: 0, failed: 0 },
        chapters: [{ state: "uploaded", ready: 2, missing: 0, message: null }],
      });
    } finally {
      await fixture.database.close();
    }
  });

  it("站点旧译包含缺失标记时不判为一致", async () => {
    const fixture = await create_fixture({
      workspace: workspace(1),
      tasks: [task({ old_paragraph_zh: ["gpt翻译缺失。", "gpt翻译缺失。"] })],
      items: [
        { src: "本文一", dst: "gpt翻译缺失。", status: "PROCESSED" },
        { src: "本文二", dst: "gpt翻译缺失。", status: "PROCESSED" },
      ],
    });
    try {
      await fixture.service.start();
      await wait_for_status(fixture.service, "completed");

      expect(fixture.write_chapter_translation).toHaveBeenCalledTimes(1);
      expect(fixture.service.get_snapshot()).toMatchObject({
        totals: { chapters: 1, uploaded: 1, skipped: 0, failed: 0 },
      });
    } finally {
      await fixture.database.close();
    }
  });

  it("未完成的本地译文不参与上传", async () => {
    const fixture = await create_fixture({
      workspace: workspace(1),
      tasks: [task()],
      items: [
        { src: "本文一", dst: "草稿一", status: "PROCESSING" },
        { src: "本文二", dst: "草稿二", status: "PROCESSING" },
      ],
    });
    try {
      await fixture.service.start();
      await wait_for_status(fixture.service, "completed");

      expect(fixture.write_chapter_translation).not.toHaveBeenCalled();
      expect(fixture.service.get_snapshot().chapters[0]).toMatchObject({
        state: "skipped",
        ready: 0,
        missing: 2,
      });
    } finally {
      await fixture.database.close();
    }
  });

  it("上传遇到术语表失效时刷新任务并重试一次", async () => {
    let upload_attempts = 0;
    const fixture = await create_fixture({
      workspace: workspace(1),
      tasks: [task(), task({ glossary_id: "glossary-2" })],
    });
    try {
      fixture.write_chapter_translation.mockImplementation(async () => {
        upload_attempts += 1;
        if (upload_attempts === 1) throw new Error("glossary changed");
      });
      await fixture.service.start();
      await wait_for_status(fixture.service, "completed");

      expect(upload_attempts).toBe(2);
      expect(fixture.write_chapter_translation).toHaveBeenLastCalledWith(
        expect.anything(),
        expect.anything(),
        { glossary_id: "glossary-2", paragraphs_zh: ["工程一", "工程二"] },
        expect.any(AbortSignal),
      );
      expect(fixture.service.get_snapshot().chapters[0]?.state).toBe("uploaded");
    } finally {
      await fixture.database.close();
    }
  });

  it("连续五章失败后停止并保留失败进度", async () => {
    const fixture = await create_fixture({
      workspace: workspace(6),
      tasks: [task()],
      task_error: new AppError("remote.fetch_failed"),
    });
    try {
      await fixture.service.start();
      await wait_for_status(fixture.service, "failed");

      const snapshot = fixture.service.get_snapshot();
      expect(snapshot.error).toBe("remote.fetch_failed");
      expect(snapshot.totals.failed).toBe(5);
      expect(snapshot.chapters.slice(0, 5).map((chapter) => chapter.state)).toEqual([
        "failed",
        "failed",
        "failed",
        "failed",
        "failed",
      ]);
      expect(snapshot.chapters[5]?.state).toBe("pending");
    } finally {
      await fixture.database.close();
    }
  });

  it("文库形态提交：读取章节任务不带 sync", async () => {
    const fixture = await create_fixture({
      novel_url: "https://n.novelia.cc/wenku/12345",
      workspace: {
        ...workspace(1),
        chapters: [
          { chapter_id: "001.txt", volume_id: "v1.txt", title: "第一章", translated: false },
        ],
      },
      tasks: [task()],
    });
    try {
      await fixture.service.start();
      await wait_for_status(fixture.service, "completed");

      expect(fixture.read_chapter_task).toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        { sync: false },
        expect.any(AbortSignal),
      );
      expect(fixture.service.get_snapshot().totals.uploaded).toBe(1);
    } finally {
      await fixture.database.close();
    }
  });

  it("取消进行中的章节后状态为 cancelled", async () => {
    const fixture = await create_fixture({
      workspace: workspace(1),
      tasks: [task()],
      pending_task: true,
    });
    try {
      await fixture.service.start();
      await vi.waitFor(
        () => {
          expect(fixture.service.get_snapshot().chapters[0]?.state).toBe("reading");
        },
        { timeout: 3_000, interval: 10 },
      );

      const snapshot = await fixture.service.cancel();
      expect(snapshot).toMatchObject({ status: "cancelled", error: "cancelled" });
      expect(fixture.write_chapter_translation).not.toHaveBeenCalled();
    } finally {
      await fixture.database.close();
    }
  });

  it("文库整本 EPUB：按章节映射取文档段落条目并上传", async () => {
    const fixture = await create_fixture({
      novel_url: WENKU_URL,
      workspace: {
        ...workspace(1),
        chapters: [
          {
            chapter_id: "OEBPS.Text.ch1.xhtml",
            volume_id: "1.epub",
            title: "第一章",
            translated: false,
          },
        ],
      },
      tasks: [task({ paragraph_jp: ["日本語一", "日本語二"] })],
      items: [
        { src: "日本語一", dst: "工程一", status: "PROCESSED" },
        { src: "日本語二", dst: "工程二", status: "PROCESSED" },
      ],
      epub: {
        with_map: true,
        documents: [
          { href: "Text/ch1.xhtml", heading: "第一章", paragraphs: ["日本語一", "日本語二"] },
        ],
      },
    });
    const read_all_items = vi.spyOn(fixture.database, "get_all_items");
    const read_asset_items = vi.spyOn(fixture.database, "get_items_by_file_path");
    try {
      await fixture.service.start();
      await wait_for_status(fixture.service, "completed");

      expect(read_all_items).not.toHaveBeenCalled();
      expect(read_asset_items).toHaveBeenCalledTimes(1);
      expect(read_asset_items).toHaveBeenCalledWith(expect.any(String), EPUB_ASSET_PATH);
      expect(fixture.write_chapter_translation).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ chapter_id: "OEBPS.Text.ch1.xhtml" }),
        { glossary_id: "glossary-1", paragraphs_zh: ["工程一", "工程二"] },
        expect.any(AbortSignal),
      );
      expect(fixture.service.get_snapshot()).toMatchObject({
        status: "completed",
        totals: { chapters: 1, uploaded: 1, skipped: 0, failed: 0 },
        chapters: [{ state: "uploaded", ready: 2, missing: 0, message: null }],
      });
    } finally {
      await fixture.database.close();
    }
  });

  it("文库整本 EPUB：只按绑定 EPUB 的行号读取段落", async () => {
    const fixture = await create_fixture({
      novel_url: WENKU_URL,
      workspace: {
        ...workspace(1),
        chapters: [
          {
            chapter_id: "OEBPS.Text.ch1.xhtml",
            volume_id: "1.epub",
            title: "第一章",
            translated: false,
          },
        ],
      },
      tasks: [task({ paragraph_jp: ["日本語一", "日本語二"] })],
      items: [
        { src: "日本語一", dst: "工程一", status: "PROCESSED" },
        { src: "日本語二", dst: "工程二", status: "PROCESSED" },
      ],
      epub: {
        with_map: true,
        documents: [
          { href: "Text/ch1.xhtml", heading: "第一章", paragraphs: ["日本語一", "日本語二"] },
        ],
      },
    });
    const existing = await fixture.database.get_all_items(fixture.lg_path);
    const bytes = await fixture.database.read_asset_content(fixture.lg_path, EPUB_ASSET_PATH);
    await fixture.database.transaction(fixture.lg_path, (writer) => {
      writer.add_asset(fixture.lg_path, "其它.epub", bytes!, "EPUB", null);
      writer.set_items(fixture.lg_path, [
        ...existing,
        ...existing
          .filter((item) => item["file_path"] === EPUB_ASSET_PATH)
          .map((item, index) => ({
            ...item,
            id: 100 + index,
            file_path: "其它.epub",
            dst: "其它译文",
          })),
      ]);
    });
    const read_asset_items = vi.spyOn(fixture.database, "get_items_by_file_path");
    try {
      await fixture.service.start();
      await wait_for_status(fixture.service, "completed");

      expect(fixture.write_chapter_translation).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ chapter_id: "OEBPS.Text.ch1.xhtml" }),
        { glossary_id: "glossary-1", paragraphs_zh: ["工程一", "工程二"] },
        expect.any(AbortSignal),
      );
      expect(read_asset_items).toHaveBeenCalledTimes(1);
      expect(read_asset_items).toHaveBeenCalledWith(fixture.lg_path, EPUB_ASSET_PATH);
    } finally {
      await fixture.database.close();
    }
  });

  it("文库整本 EPUB：段落数不一致时跳过该章，不猜测对应关系", async () => {
    const fixture = await create_fixture({
      novel_url: WENKU_URL,
      workspace: {
        ...workspace(1),
        chapters: [
          {
            chapter_id: "OEBPS.Text.ch1.xhtml",
            volume_id: "1.epub",
            title: "第一章",
            translated: false,
          },
        ],
      },
      tasks: [task({ paragraph_jp: ["日本語一", "日本語二", "站点新增段"] })],
      items: [
        { src: "日本語一", dst: "工程一", status: "PROCESSED" },
        { src: "日本語二", dst: "工程二", status: "PROCESSED" },
      ],
      epub: {
        with_map: true,
        documents: [
          { href: "Text/ch1.xhtml", heading: "第一章", paragraphs: ["日本語一", "日本語二"] },
        ],
      },
    });
    try {
      await fixture.service.start();
      await wait_for_status(fixture.service, "completed");

      expect(fixture.write_chapter_translation).not.toHaveBeenCalled();
      expect(fixture.service.get_snapshot()).toMatchObject({
        status: "completed",
        totals: { chapters: 1, uploaded: 0, skipped: 1, failed: 0 },
        chapters: [{ state: "skipped", ready: 0, missing: 3, message: "local_chapter_mismatch" }],
      });
    } finally {
      await fixture.database.close();
    }
  });

  it("文库整本 EPUB 缺少章节映射时拒绝启动", async () => {
    const fixture = await create_fixture({
      novel_url: WENKU_URL,
      workspace: {
        ...workspace(1),
        chapters: [
          {
            chapter_id: "OEBPS.Text.ch1.xhtml",
            volume_id: "1.epub",
            title: "第一章",
            translated: false,
          },
        ],
      },
      tasks: [task({ paragraph_jp: ["日本語一", "日本語二"] })],
      epub: {
        with_map: false,
        documents: [
          { href: "Text/ch1.xhtml", heading: "第一章", paragraphs: ["日本語一", "日本語二"] },
        ],
      },
    });
    try {
      await expect(fixture.service.start()).rejects.toMatchObject({
        code: "remote.epub_map_missing",
      });
      expect(fixture.read_chapter_task).not.toHaveBeenCalled();
    } finally {
      await fixture.database.close();
    }
  });
});
