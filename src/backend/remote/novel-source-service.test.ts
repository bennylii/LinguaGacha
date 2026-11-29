import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { JsonValue } from "../../domain/json";
import { AppError } from "../../shared/error/app-error";
import { ProjectDatabase } from "../database/database-operations";
import { EpubAst, is_epub_content_item } from "../file/epub/epub-ast";
import { create_pdf_execution } from "../file/pdf/test-support";
import { GameDirectoryOperations } from "../file/shared/game/game-directory-operations";
import {
  ProjectContentService,
  type RemoteAssetReplaceOptions,
  type RemoteAssetReplaceRequest,
  type RemoteSourceBindOptions,
} from "../project/project-content-service";
import {
  create_volume_epub_fixture,
  read_epub_entry_text,
  type VolumeDocumentFixture,
} from "../../test/epub-fixture";
import { read_zip_fixture, write_zip } from "../../test/zip-fixture";
import type { ProjectFileLock } from "../project/project-file-lock";
import { ProjectSessionState } from "../project/project-session-state";
import { ProjectWriteStore } from "../project/project-write-store";
import { RuntimeOperationGate } from "../runtime-operation-gate";
import type { NoveliaClient, RemoteNovelDownload, RemoteWorkspace } from "./novelia-client";
import { NovelSourceService, type RemoteAssetWriter } from "./novel-source-service";
import { parse_novel_url, sha256_text, type RemoteNovelRef } from "./novelia-source";
import { RemoteSnapshotStore } from "./remote-snapshot-store";
import {
  build_remote_source_binding,
  REMOTE_EPUB_MAP_META_KEY,
  REMOTE_SOURCE_META_KEY,
  type RemoteSourceBinding,
} from "./remote-source";
import { build_wenku_epub_map, build_wenku_epub_package } from "./wenku-epub-source";

const NOVEL_URL = "https://n.novelia.cc/novel/kakuyomu/12345";
const WENKU_URL = "https://n.novelia.cc/wenku/67890";
const ASSET_PATH = "テスト小説.txt";
const CHAPTER_ONE = "# 第一章\n第一行\n第二行";
const CHAPTER_TWO = "# 第二章\n第三行";
const CURRENT_TEXT = `${CHAPTER_ONE}\n${CHAPTER_TWO}`;
const EPUB_ASSET_PATH = "テスト小説.epub";

/** 两章 EPUB 夹具：标题用 h2，正文用 p，便于验证同步保留文档结构。 */
async function create_test_epub(): Promise<Buffer> {
  const zip = new Map<string, string | Uint8Array>();
  zip.set(
    "META-INF/container.xml",
    `<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OPS/package.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>`,
  );
  zip.set(
    "OPS/package.opf",
    `<?xml version="1.0" encoding="UTF-8"?>
<package version="3.0" xmlns="http://www.idpf.org/2007/opf">
  <metadata/>
  <manifest>
    <item id="ch1" href="ch1.xhtml" media-type="application/xhtml+xml"/>
    <item id="ch2" href="ch2.xhtml" media-type="application/xhtml+xml"/>
  </manifest>
  <spine>
    <itemref idref="ch1"/>
    <itemref idref="ch2"/>
  </spine>
</package>`,
  );
  zip.set(
    "OPS/ch1.xhtml",
    `<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml"><body>
<h2>第一章</h2><p>第一行</p><p>第二行</p>
</body></html>`,
  );
  zip.set(
    "OPS/ch2.xhtml",
    `<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml"><body>
<h2>第二章</h2><p>第三行</p>
</body></html>`,
  );
  return await write_zip(zip);
}

interface Fixture {
  service: NovelSourceService;
  database: ProjectDatabase;
  session_state: ProjectSessionState;
  runtime_gate: RuntimeOperationGate;
  snapshots: RemoteSnapshotStore;
  writer: {
    requests: RemoteAssetReplaceRequest[];
    replace_options: Array<RemoteAssetReplaceOptions | undefined>;
    bind_requests: RemoteSourceBinding[];
    bind_options: Array<RemoteSourceBindOptions | undefined>;
  };
  client: {
    download: ReturnType<typeof vi.fn>;
    read_workspace: ReturnType<typeof vi.fn>;
  };
  lg_path: string;
}

/** 每个用例独立 .lg 与 userdata，避免暂存、快照与修订互相影响。 */
async function create_fixture(options: {
  text: string;
  remote_text: string;
  bound?: boolean;
  asset_type?: "TXT" | "PDF" | "EPUB" | "NONE";
  asset_path?: string;
  epub?: Buffer;
  fail_bind?: boolean | "committed";
  name?: string;
  on_download?: (context: {
    database: ProjectDatabase;
    lg_path: string;
    signal: AbortSignal | undefined;
  }) => Promise<void>;
  on_project_lock?: (context: {
    database: ProjectDatabase;
    lg_path: string;
  }) => void | Promise<void>;
  translations?: ReadonlyMap<number, string>;
  target_language?: "ZH" | "EN";
  binding_url?: string;
  download_title?: string;
  read_workspace?: (ref: RemoteNovelRef) => Promise<RemoteWorkspace>;
  refresh_credentials?: (origin: string) => Promise<boolean>;
  real_writer?: boolean;
}): Promise<Fixture> {
  const database = new ProjectDatabase("1.0.0");
  const lg_path = path.join(temp_dir, `${options.name ?? "demo"}.lg`);
  await database.create_project(lg_path, "demo");
  const session_state = new ProjectSessionState();
  await session_state.mark_loaded(lg_path);
  const runtime_gate = new RuntimeOperationGate();
  const paths = {
    get_user_data_path: (...parts: string[]) => path.join(temp_dir, "userdata", ...parts),
  };
  const snapshots = new RemoteSnapshotStore({ paths });
  const writer: Fixture["writer"] = {
    requests: [],
    replace_options: [],
    bind_requests: [],
    bind_options: [],
  };
  const asset_path = options.asset_path ?? ASSET_PATH;
  const client = {
    download: vi.fn(async (_ref: unknown, signal?: AbortSignal): Promise<RemoteNovelDownload> => {
      await options.on_download?.({ database, lg_path, signal });
      return {
        metadata: {
          title: options.download_title ?? "テスト小説",
          title_jp: options.download_title ?? "テスト小説",
          title_zh: null,
          introduction_jp: "",
          introduction_zh: null,
          glossary: {},
          chapter_count: 2,
          volumes: [],
        },
        text: options.remote_text,
        translations: options.translations ?? new Map(),
        filename: asset_path,
        content_hash: sha256_text(options.remote_text),
        chapter_count: 2,
      };
    }),
    read_workspace: vi.fn(
      async (ref: RemoteNovelRef): Promise<RemoteWorkspace> =>
        options.read_workspace?.(ref) ?? create_workspace(2),
    ),
    read_metadata: vi.fn(),
  };
  const lock = {
    run: async <T>(_project_path: string, action: () => Promise<T>): Promise<T> => {
      await options.on_project_lock?.({ database, lg_path });
      return await action();
    },
  };
  const test_writer: RemoteAssetWriter = {
    replace_remote_asset: async (request, replace_options) => {
      writer.requests.push(request);
      writer.replace_options.push(replace_options);
      return { accepted: true as const, changes: [] };
    },
    bind_remote_source: async (request, bind_options) => {
      request.writeSnapshot?.(request.expectedProject.projectPath);
      writer.bind_requests.push(request.binding);
      writer.bind_options.push(bind_options);
      if (options.fail_bind === true) {
        throw new Error("bind failed");
      }
      await database.transaction(lg_path, (database_writer) => {
        database_writer.set_meta(
          lg_path,
          REMOTE_SOURCE_META_KEY,
          request.binding as unknown as JsonValue,
        );
      });
      if (options.fail_bind === "committed") {
        throw new AppError("data.committed_sync_failed");
      }
      return { accepted: true as const, changes: [] };
    },
  };
  const writer_port =
    options.real_writer === true
      ? new ProjectContentService(
          new GameDirectoryOperations(),
          database,
          runtime_gate,
          session_state,
          new ProjectWriteStore(database, () => {}, null),
          create_pdf_execution(),
        )
      : test_writer;
  const service = new NovelSourceService({
    paths,
    database,
    session_state,
    client: client as unknown as NoveliaClient,
    snapshots,
    writer: writer_port,
    project_lock: lock as unknown as ProjectFileLock,
    ...(options.refresh_credentials === undefined
      ? {}
      : { refresh_credentials: options.refresh_credentials }),
  });
  const file_type = options.asset_type ?? "TXT";
  const epub_bytes = options.epub ?? (file_type === "EPUB" ? await create_test_epub() : null);
  const epub_items =
    file_type === "EPUB" && epub_bytes !== null
      ? await new EpubAst().read_from_stream(epub_bytes, asset_path)
      : null;
  await database.transaction(lg_path, (database_writer) => {
    if (file_type !== "NONE") {
      database_writer.add_asset(
        lg_path,
        asset_path,
        file_type === "EPUB" && epub_bytes !== null ? epub_bytes : Buffer.from(options.text),
        file_type,
        null,
      );
      database_writer.set_items(
        lg_path,
        epub_items === null
          ? options.text.split("\n").map((src, row) => ({
              id: row + 1,
              row,
              src,
              dst: `译文:${src}`,
              name_src: null,
              name_dst: null,
              extra_field: "",
              tag: "",
              file_type,
              file_path: asset_path,
              status: "PROCESSED" as const,
              skip_internal_filter: false,
            }))
          : epub_items.map((item, index) => ({
              ...item,
              id: index + 1,
              dst: `译文:${item.src}`,
              status: "PROCESSED" as const,
            })),
      );
    }
    if (options.target_language !== undefined) {
      database_writer.set_meta(lg_path, "target_language", options.target_language);
    }
    if (options.bound !== false) {
      const binding = create_binding(options.text, asset_path, options.binding_url);
      database_writer.set_meta(lg_path, REMOTE_SOURCE_META_KEY, binding as unknown as JsonValue);
    }
  });
  return { service, database, session_state, runtime_gate, snapshots, writer, client, lg_path };
}

/** 文库分卷夹具体：一个已翻译章节，段落带站点双语标记。 */
async function create_bilingual_volume_epub(body: string): Promise<Uint8Array> {
  const zip = new Map<string, string | Uint8Array>();
  zip.set(
    "META-INF/container.xml",
    `<?xml version="1.0" encoding="utf-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>`,
  );
  zip.set(
    "OEBPS/content.opf",
    `<?xml version="1.0" encoding="utf-8"?>
<package version="3.0" xmlns="http://www.idpf.org/2007/opf">
  <metadata/>
  <manifest>
    <item id="ch1" href="Text/ch1.xhtml" media-type="application/xhtml+xml"/>
  </manifest>
  <spine><itemref idref="ch1"/></spine>
</package>`,
  );
  zip.set(
    "OEBPS/Text/ch1.xhtml",
    `<html xmlns="http://www.w3.org/1999/xhtml"><head><title>第一章</title></head><body><h1>第一章</h1>${body}</body></html>`,
  );
  return write_zip(zip);
}

async function create_wenku_service(options: {
  volumes: Array<{ volume_id: string; title: string; bytes?: Uint8Array }>;
}): Promise<{
  service: NovelSourceService;
  database: ProjectDatabase;
  lg_path: string;
  snapshots: RemoteSnapshotStore;
}> {
  const database = new ProjectDatabase("1.0.0");
  const lg_path = path.join(temp_dir, `wenku-${Date.now()}.lg`);
  await database.create_project(lg_path, "wenku");
  const session_state = new ProjectSessionState();
  await session_state.mark_loaded(lg_path);
  const paths = {
    get_user_data_path: (...parts: string[]) => path.join(temp_dir, "userdata", ...parts),
  };
  const snapshots = new RemoteSnapshotStore({ paths });
  const client = {
    read_metadata: vi.fn(async () => ({
      title: "テスト小説",
      title_jp: "テスト小説",
      title_zh: null,
      introduction_jp: "",
      introduction_zh: null,
      glossary: {},
      chapter_count: 1,
      volumes: options.volumes.map((volume) => ({
        volume_id: volume.volume_id,
        title: volume.title,
      })),
    })),
    download_wenku_volume_epub: vi.fn(async (_ref: unknown, volume_id: string) => {
      const volume = options.volumes.find((candidate) => candidate.volume_id === volume_id);
      if (volume?.bytes === undefined) throw new Error("missing volume bytes");
      return volume.bytes;
    }),
    download: vi.fn(),
  };
  const service = new NovelSourceService({
    paths,
    database,
    session_state,
    client: client as unknown as NoveliaClient,
    snapshots,
    writer: {
      replace_remote_asset: async () => ({ accepted: true as const, changes: [] }),
      bind_remote_source: async () => ({ accepted: true as const, changes: [] }),
    },
    project_lock: {
      run: async <T>(_project_path: string, action: () => Promise<T>): Promise<T> => await action(),
    } as unknown as ProjectFileLock,
  });
  return { service, database, lg_path, snapshots };
}

function create_workspace(chapter_count: number): RemoteWorkspace {
  return {
    title_jp: "テスト小説",
    title_zh: null,
    introduction_jp: "",
    introduction_zh: null,
    glossary_id: "no glossary",
    glossary: {},
    chapters: Array.from({ length: chapter_count }, (_value, index) => ({
      chapter_id: `c${index + 1}`,
      volume_id: null,
      title: `第${index + 1}章`,
      translated: false,
    })),
  };
}

function create_binding(
  text: string,
  assetPath = ASSET_PATH,
  url = NOVEL_URL,
): RemoteSourceBinding {
  return build_remote_source_binding({
    ref: parse_novel_url(url),
    title: "テスト小説",
    asset_path: assetPath,
    remote_hash: sha256_text(text),
    chapter_count: 2,
    synced_at: "2026-10-20T00:00:00.000Z",
  });
}

/**
 * 文库整本 EPUB 的同步夹具：本地资产、章节映射与条目都按导入管线产物构造，
 * 远端只替换分卷文档，用来验证文档级预览与写入。
 */
async function create_wenku_epub_fixture(options: {
  local: VolumeDocumentFixture[];
  remote: VolumeDocumentFixture[];
  with_map?: boolean;
}): Promise<{
  service: NovelSourceService;
  database: ProjectDatabase;
  snapshots: RemoteSnapshotStore;
  writer: Fixture["writer"];
  client: { download: ReturnType<typeof vi.fn> };
  lg_path: string;
}> {
  const database = new ProjectDatabase("1.0.0");
  const lg_path = path.join(temp_dir, "wenku-epub.lg");
  await database.create_project(lg_path, "demo");
  const session_state = new ProjectSessionState();
  await session_state.mark_loaded(lg_path);
  const paths = {
    get_user_data_path: (...parts: string[]) => path.join(temp_dir, "userdata", ...parts),
  };
  const snapshots = new RemoteSnapshotStore({ paths });
  const writer: Fixture["writer"] = {
    requests: [],
    replace_options: [],
    bind_requests: [],
    bind_options: [],
  };
  const ref = parse_novel_url(WENKU_URL);
  const metadata = {
    title: "テスト小説",
    title_jp: "テスト小説",
    title_zh: null,
    introduction_jp: "",
    introduction_zh: null,
    glossary: {},
    chapter_count: 1,
    volumes: [{ volume_id: "1.epub", title: "第一卷" }],
  };
  const build = async (documents: VolumeDocumentFixture[]) => {
    const volume_bytes = await create_volume_epub_fixture(documents);
    return await build_wenku_epub_package({
      ref,
      metadata,
      client: { download_wenku_volume_epub: async () => volume_bytes },
    });
  };
  const local = await build(options.local);
  const remote_volume = await create_volume_epub_fixture(options.remote);
  const client = {
    download: vi.fn(),
    read_metadata: vi.fn(async () => metadata),
    download_wenku_volume_epub: vi.fn(async () => remote_volume),
  };
  const service = new NovelSourceService({
    paths,
    database,
    session_state,
    client: client as unknown as NoveliaClient,
    snapshots,
    writer: {
      replace_remote_asset: async (request, options) => {
        writer.requests.push(request);
        writer.replace_options.push(options);
        return { accepted: true as const, changes: [] };
      },
      bind_remote_source: async () => ({ accepted: true as const, changes: [] }),
    } satisfies RemoteAssetWriter,
    project_lock: {
      run: async <T>(_project_path: string, action: () => Promise<T>): Promise<T> => await action(),
    } as unknown as ProjectFileLock,
  });

  const items = await new EpubAst().read_from_stream(local.bytes, EPUB_ASSET_PATH);
  await database.transaction(lg_path, (database_writer) => {
    database_writer.add_asset(lg_path, EPUB_ASSET_PATH, local.bytes, "EPUB", null);
    database_writer.set_items(
      lg_path,
      items.map((item, index) => ({
        ...item,
        id: index + 1,
        dst: is_epub_content_item(item) && !item.src.startsWith("# ") ? `译文:${item.src}` : "",
        status: "PROCESSED" as const,
      })) as unknown as JsonValue[],
    );
    const binding = build_remote_source_binding({
      ref,
      title: "テスト小説",
      asset_path: EPUB_ASSET_PATH,
      remote_hash: sha256_text("local"),
      chapter_count: local.documents.length,
      synced_at: "2026-10-20T00:00:00.000Z",
    });
    database_writer.set_meta(lg_path, REMOTE_SOURCE_META_KEY, binding as unknown as JsonValue);
    if (options.with_map !== false) {
      database_writer.set_meta(
        lg_path,
        REMOTE_EPUB_MAP_META_KEY,
        build_wenku_epub_map(local) as unknown as JsonValue,
      );
    }
  });
  return { service, database, snapshots, writer, client, lg_path };
}

let temp_dir = "";

beforeEach(() => {
  temp_dir = fs.mkdtempSync(path.join(os.tmpdir(), "linguagacha-novel-source-"));
});

afterEach(async () => {
  vi.restoreAllMocks();
  fs.rmSync(temp_dir, { recursive: true, force: true });
});

describe("NovelSourceService", () => {
  it("未绑定工程读取空绑定并拒绝同步", async () => {
    const fixture = await create_fixture({
      text: CURRENT_TEXT,
      remote_text: CURRENT_TEXT,
      bound: false,
    });
    try {
      await expect(fixture.service.read_bound_source()).resolves.toEqual({
        binding: null,
        asset_present: false,
        snapshot_present: false,
      });
      await expect(fixture.service.preview_sync()).rejects.toMatchObject({
        code: "remote.source_not_bound",
      });
      expect(fixture.writer.requests).toHaveLength(0);
    } finally {
      await fixture.database.close();
    }
  });

  it("未绑定工程在唯一 TXT 与站点文本一致时补写绑定与快照", async () => {
    const fixture = await create_fixture({
      text: CURRENT_TEXT,
      remote_text: CURRENT_TEXT,
      bound: false,
    });
    try {
      const before_items = await fixture.database.get_all_items(fixture.lg_path);
      const source = await fixture.service.bind_existing(NOVEL_URL);
      expect(source.binding).toMatchObject({
        origin: "https://n.novelia.cc",
        kind: "web",
        provider_id: "kakuyomu",
        novel_id: "12345",
        title: "テスト小説",
        asset_path: ASSET_PATH,
        remote_hash: sha256_text(CURRENT_TEXT),
      });
      expect(source.asset_present).toBe(true);
      expect(source.snapshot_present).toBe(true);
      expect(fixture.writer.bind_requests).toHaveLength(1);
      expect(fixture.snapshots.read(fixture.lg_path)?.text).toBe(CURRENT_TEXT);
      expect(await fixture.database.get_all_meta(fixture.lg_path)).toMatchObject({
        [REMOTE_SOURCE_META_KEY]: { asset_path: ASSET_PATH, title: "テスト小説" },
      });
      expect(await fixture.database.get_all_items(fixture.lg_path)).toEqual(before_items);
    } finally {
      await fixture.database.close();
    }
  });

  it("补绑定文本不一致时拒绝且不写绑定或快照", async () => {
    const fixture = await create_fixture({
      text: CURRENT_TEXT,
      remote_text: `${CURRENT_TEXT}\n外部修改`,
      bound: false,
    });
    try {
      const before_items = await fixture.database.get_all_items(fixture.lg_path);
      await expect(fixture.service.bind_existing(NOVEL_URL)).rejects.toMatchObject({
        code: "remote.source_mismatch",
        public_details: { reason: "text_changed" },
      });
      expect(
        (await fixture.database.get_all_meta(fixture.lg_path))[REMOTE_SOURCE_META_KEY],
      ).toBeUndefined();
      expect(fixture.snapshots.read(fixture.lg_path)).toBeNull();
      expect(fixture.writer.bind_requests).toHaveLength(0);
      expect(await fixture.database.get_all_items(fixture.lg_path)).toEqual(before_items);
    } finally {
      await fixture.database.close();
    }
  });

  it("没有资产时拒绝补绑定", async () => {
    const fixture = await create_fixture({
      text: CURRENT_TEXT,
      remote_text: CURRENT_TEXT,
      bound: false,
      asset_type: "NONE",
    });
    try {
      await expect(fixture.service.bind_existing(NOVEL_URL)).rejects.toMatchObject({
        code: "remote.source_not_bindable",
        public_details: { reason: "no_assets", asset_count: 0 },
      });
      expect(fixture.writer.bind_requests).toHaveLength(0);
      expect(fixture.snapshots.read(fixture.lg_path)).toBeNull();
    } finally {
      await fixture.database.close();
    }
  });

  it("唯一资产不是可同步正文（PDF）时拒绝补绑定", async () => {
    const fixture = await create_fixture({
      text: CURRENT_TEXT,
      remote_text: CURRENT_TEXT,
      bound: false,
      asset_type: "PDF",
    });
    try {
      await expect(fixture.service.bind_existing(NOVEL_URL)).rejects.toMatchObject({
        code: "remote.source_not_bindable",
        public_details: {
          reason: "asset_not_supported",
          asset_path: ASSET_PATH,
          file_type: "PDF",
        },
      });
      expect(fixture.writer.bind_requests).toHaveLength(0);
      expect(fixture.snapshots.read(fixture.lg_path)).toBeNull();
    } finally {
      await fixture.database.close();
    }
  });

  it("唯一 EPUB 资产不能补绑定，只能整本导入", async () => {
    const fixture = await create_fixture({
      text: CURRENT_TEXT,
      remote_text: CURRENT_TEXT,
      bound: false,
      asset_type: "EPUB",
      asset_path: EPUB_ASSET_PATH,
    });
    try {
      const before_items = await fixture.database.get_all_items(fixture.lg_path);
      await expect(fixture.service.bind_existing(NOVEL_URL)).rejects.toMatchObject({
        code: "remote.source_not_bindable",
        public_details: { reason: "epub_requires_import", asset_path: EPUB_ASSET_PATH },
      });
      expect(fixture.writer.bind_requests).toHaveLength(0);
      expect(fixture.snapshots.read(fixture.lg_path)).toBeNull();
      expect(await fixture.database.get_all_items(fixture.lg_path)).toEqual(before_items);
    } finally {
      await fixture.database.close();
    }
  });

  it("多个 TXT 资产时拒绝补绑定", async () => {
    const fixture = await create_fixture({
      text: CURRENT_TEXT,
      remote_text: CURRENT_TEXT,
      bound: false,
      name: "multiple-txt",
    });
    try {
      await fixture.database.transaction(fixture.lg_path, (writer) => {
        writer.add_asset(fixture.lg_path, "extra.txt", Buffer.from("extra"), "TXT", null);
      });
      await expect(fixture.service.bind_existing(NOVEL_URL)).rejects.toMatchObject({
        code: "remote.source_not_bindable",
        public_details: { reason: "multiple_assets", asset_count: 2 },
      });
      expect(fixture.writer.bind_requests).toHaveLength(0);
    } finally {
      await fixture.database.close();
    }
  });

  it.each(["EPUB", "PDF"] as const)(
    "唯一 TXT 伴随其他资产（%s）时拒绝补绑定",
    async (extra_type) => {
      const fixture = await create_fixture({
        text: CURRENT_TEXT,
        remote_text: CURRENT_TEXT,
        bound: false,
        name: `mixed-${extra_type.toLowerCase()}`,
      });
      try {
        await fixture.database.transaction(fixture.lg_path, (writer) => {
          writer.add_asset(
            fixture.lg_path,
            `extra.${extra_type.toLowerCase()}`,
            Buffer.from("extra"),
            extra_type,
            null,
          );
        });
        await expect(fixture.service.bind_existing(NOVEL_URL)).rejects.toMatchObject({
          code: "remote.source_not_bindable",
          public_details: {
            reason: "multiple_assets",
            asset_count: 2,
            file_types: ["TXT", extra_type],
          },
        });
        expect(fixture.writer.bind_requests).toHaveLength(0);
        expect(fixture.snapshots.read(fixture.lg_path)).toBeNull();
      } finally {
        await fixture.database.close();
      }
    },
  );

  it("唯一 TXT 内容缺失时拒绝补绑定", async () => {
    const fixture = await create_fixture({
      text: CURRENT_TEXT,
      remote_text: CURRENT_TEXT,
      bound: false,
    });
    try {
      vi.spyOn(fixture.database, "read_asset_content").mockResolvedValueOnce(null);
      await expect(fixture.service.bind_existing(NOVEL_URL)).rejects.toMatchObject({
        code: "remote.source_not_bindable",
        public_details: { reason: "asset_missing", asset_path: ASSET_PATH },
      });
      expect(fixture.writer.bind_requests).toHaveLength(0);
      expect(fixture.snapshots.read(fixture.lg_path)).toBeNull();
    } finally {
      await fixture.database.close();
    }
  });

  it("下载期间新增资产时拒绝补绑定", async () => {
    const fixture = await create_fixture({
      text: CURRENT_TEXT,
      remote_text: CURRENT_TEXT,
      bound: false,
      on_download: async ({ database, lg_path }) => {
        await database.transaction(lg_path, (writer) => {
          writer.add_asset(lg_path, "late.epub", Buffer.from("late"), "EPUB", null);
        });
      },
    });
    try {
      await expect(fixture.service.bind_existing(NOVEL_URL)).rejects.toMatchObject({
        code: "remote.source_not_bindable",
        public_details: { reason: "multiple_assets", asset_count: 2 },
      });
      expect(fixture.writer.bind_requests).toHaveLength(0);
      expect(fixture.snapshots.read(fixture.lg_path)).toBeNull();
    } finally {
      await fixture.database.close();
    }
  });

  it("下载期间唯一 TXT 被替换时拒绝补绑定", async () => {
    const fixture = await create_fixture({
      text: CURRENT_TEXT,
      remote_text: CURRENT_TEXT,
      bound: false,
      on_download: async ({ database, lg_path }) => {
        await database.transaction(lg_path, (writer) => {
          writer.delete_asset(lg_path, ASSET_PATH);
          writer.add_asset(lg_path, "renamed.txt", Buffer.from(CURRENT_TEXT), "TXT", null);
        });
      },
    });
    try {
      await expect(fixture.service.bind_existing(NOVEL_URL)).rejects.toMatchObject({
        code: "remote.source_not_bindable",
        public_details: { reason: "asset_changed", asset_path: "renamed.txt" },
      });
      expect(fixture.writer.bind_requests).toHaveLength(0);
      expect(fixture.snapshots.read(fixture.lg_path)).toBeNull();
    } finally {
      await fixture.database.close();
    }
  });

  it("下载期间 TXT 内容变化时拒绝补绑定", async () => {
    const changed_text = `${CURRENT_TEXT}\n下载期间修改`;
    const fixture = await create_fixture({
      text: CURRENT_TEXT,
      remote_text: CURRENT_TEXT,
      bound: false,
      on_download: async ({ database, lg_path }) => {
        await database.transaction(lg_path, (writer) => {
          writer.update_asset(lg_path, ASSET_PATH, Buffer.from(changed_text), "TXT", null);
        });
      },
    });
    try {
      await expect(fixture.service.bind_existing(NOVEL_URL)).rejects.toMatchObject({
        code: "remote.source_mismatch",
        public_details: { reason: "asset_changed", current_hash: sha256_text(changed_text) },
      });
      expect(fixture.writer.bind_requests).toHaveLength(0);
      expect(fixture.snapshots.read(fixture.lg_path)).toBeNull();
    } finally {
      await fixture.database.close();
    }
  });

  it("已绑定工程拒绝重复补绑定", async () => {
    const fixture = await create_fixture({ text: CURRENT_TEXT, remote_text: CURRENT_TEXT });
    try {
      await expect(fixture.service.bind_existing(NOVEL_URL)).rejects.toMatchObject({
        code: "remote.source_already_bound",
      });
      expect(fixture.writer.bind_requests).toHaveLength(0);
    } finally {
      await fixture.database.close();
    }
  });

  it("绑定写入失败时清理快照并保持未绑定", async () => {
    const fixture = await create_fixture({
      text: CURRENT_TEXT,
      remote_text: CURRENT_TEXT,
      bound: false,
      fail_bind: true,
    });
    try {
      await expect(fixture.service.bind_existing(NOVEL_URL)).rejects.toThrow("bind failed");
      expect(
        (await fixture.database.get_all_meta(fixture.lg_path))[REMOTE_SOURCE_META_KEY],
      ).toBeUndefined();
      expect(fixture.snapshots.read(fixture.lg_path)).toBeNull();
      expect(fixture.writer.bind_requests).toHaveLength(1);
    } finally {
      await fixture.database.close();
    }
  });

  it("绑定已提交但通知失败时保留快照", async () => {
    const fixture = await create_fixture({
      text: CURRENT_TEXT,
      remote_text: CURRENT_TEXT,
      bound: false,
      fail_bind: "committed",
    });
    try {
      await expect(fixture.service.bind_existing(NOVEL_URL)).rejects.toMatchObject({
        code: "data.committed_sync_failed",
      });
      expect(
        (await fixture.database.get_all_meta(fixture.lg_path))[REMOTE_SOURCE_META_KEY],
      ).toMatchObject({ asset_path: ASSET_PATH });
      expect(fixture.snapshots.read(fixture.lg_path)?.text).toBe(CURRENT_TEXT);
    } finally {
      await fixture.database.close();
    }
  });

  it("快照写入失败时不提交绑定", async () => {
    const fixture = await create_fixture({
      text: CURRENT_TEXT,
      remote_text: CURRENT_TEXT,
      bound: false,
    });
    try {
      vi.spyOn(fixture.snapshots, "write").mockImplementationOnce(() => {
        throw new Error("disk full");
      });
      await expect(fixture.service.bind_existing(NOVEL_URL)).rejects.toThrow("disk full");
      expect(
        (await fixture.database.get_all_meta(fixture.lg_path))[REMOTE_SOURCE_META_KEY],
      ).toBeUndefined();
      expect(fixture.writer.bind_requests).toHaveLength(0);
    } finally {
      await fixture.database.close();
    }
  });

  it("换源保留资产与条目，更新绑定并清理旧快照", async () => {
    const rebind_url = "https://n.novelia.cc/novel/kakuyomu/67890";
    const fixture = await create_fixture({
      text: CURRENT_TEXT,
      remote_text: `${CURRENT_TEXT}\n新作品行`,
      download_title: "新作品",
    });
    try {
      const before = await fixture.service.read_bound_source();
      const binding = before.binding!;
      const before_items = await fixture.database.get_all_items(fixture.lg_path);
      fixture.snapshots.write(
        fixture.lg_path,
        {
          origin: binding.origin,
          kind: binding.kind,
          provider_id: binding.provider_id,
          novel_id: binding.novel_id,
        },
        CURRENT_TEXT,
      );
      const result = await fixture.service.rebind_existing(rebind_url, undefined, {
        under_agent: true,
      });
      expect(result).toEqual({
        changed: true,
        previous: { url: NOVEL_URL, title: "テスト小説", kind: "web" },
        current: { url: rebind_url, title: "新作品", kind: "web", chapter_count: 2 },
        asset_path: ASSET_PATH,
        text_matches: false,
      });
      expect(fixture.writer.bind_options).toEqual([{ under_agent: true }]);
      expect(
        (await fixture.database.get_all_meta(fixture.lg_path))[REMOTE_SOURCE_META_KEY],
      ).toMatchObject({
        url: rebind_url,
        title: "新作品",
        asset_path: ASSET_PATH,
        chapter_count: 2,
      });
      expect(fixture.snapshots.read(fixture.lg_path)).toBeNull();
      expect(await fixture.database.get_all_items(fixture.lg_path)).toEqual(before_items);
    } finally {
      await fixture.database.close();
    }
  });

  it("换源文本一致时回执 text_matches，同 URL 不触网", async () => {
    const rebind_url = "https://n.novelia.cc/novel/kakuyomu/67890";
    const fixture = await create_fixture({ text: CURRENT_TEXT, remote_text: CURRENT_TEXT });
    try {
      await expect(fixture.service.rebind_existing(rebind_url)).resolves.toMatchObject({
        changed: true,
        text_matches: true,
      });
      const workspace_calls = fixture.client.read_workspace.mock.calls.length;
      const download_calls = fixture.client.download.mock.calls.length;
      await expect(fixture.service.rebind_existing(rebind_url)).resolves.toMatchObject({
        changed: false,
        text_matches: null,
        current: { url: rebind_url, chapter_count: 2 },
      });
      expect(fixture.client.read_workspace).toHaveBeenCalledTimes(workspace_calls);
      expect(fixture.client.download).toHaveBeenCalledTimes(download_calls);
      expect(fixture.writer.bind_requests).toHaveLength(1);
    } finally {
      await fixture.database.close();
    }
  });

  it("换源只比较章节数量，标题差异只进入回执", async () => {
    const rebind_url = "https://n.novelia.cc/novel/kakuyomu/67890";
    const fixture = await create_fixture({
      text: CURRENT_TEXT,
      remote_text: CURRENT_TEXT,
      download_title: "新作品",
      read_workspace: async (ref) => {
        const workspace = create_workspace(2);
        const old = ref.novel_id === "12345";
        return {
          ...workspace,
          title_jp: old ? "旧作品" : "新作品",
          chapters: workspace.chapters.map((chapter, index) => ({
            ...chapter,
            title: old ? `旧标题${index + 1}` : `完全不同的新标题${index + 1}`,
          })),
        };
      },
    });
    try {
      await expect(fixture.service.rebind_existing(rebind_url)).resolves.toMatchObject({
        changed: true,
        previous: { title: "テスト小説" },
        current: { title: "新作品", chapter_count: 2 },
      });
      expect(fixture.writer.bind_requests).toHaveLength(1);
    } finally {
      await fixture.database.close();
    }
  });

  it("换源要求章节数量一致，不一致时不写绑定", async () => {
    const rebind_url = "https://n.novelia.cc/novel/kakuyomu/67890";
    const fixture = await create_fixture({
      text: CURRENT_TEXT,
      remote_text: CURRENT_TEXT,
      read_workspace: async (ref) => create_workspace(ref.novel_id === "12345" ? 2 : 1),
    });
    try {
      await expect(fixture.service.rebind_existing(rebind_url)).rejects.toMatchObject({
        code: "remote.chapter_structure_mismatch",
        public_details: { expected: 2, actual: 1 },
      });
      expect(fixture.writer.bind_requests).toHaveLength(0);
      expect(fixture.client.download).not.toHaveBeenCalled();
    } finally {
      await fixture.database.close();
    }
  });

  it("换源下载期间绑定变化时拒绝写入", async () => {
    const rebind_url = "https://n.novelia.cc/novel/kakuyomu/67890";
    const fixture = await create_fixture({
      text: CURRENT_TEXT,
      remote_text: CURRENT_TEXT,
      on_download: async ({ database, lg_path }) => {
        await database.transaction(lg_path, (writer) => {
          writer.set_meta(lg_path, REMOTE_SOURCE_META_KEY, {
            ...create_binding(CURRENT_TEXT),
            novel_id: "changed",
            url: "https://n.novelia.cc/novel/kakuyomu/changed",
          } as unknown as JsonValue);
        });
      },
    });
    try {
      await expect(fixture.service.rebind_existing(rebind_url)).rejects.toMatchObject({
        code: "remote.binding_changed",
      });
      expect(fixture.writer.bind_requests).toHaveLength(0);
    } finally {
      await fixture.database.close();
    }
  });

  it("换源下载中取消时不写绑定并保留旧绑定", async () => {
    const rebind_url = "https://n.novelia.cc/novel/kakuyomu/67890";
    const controller = new AbortController();
    const fixture = await create_fixture({
      text: CURRENT_TEXT,
      remote_text: CURRENT_TEXT,
      on_download: async ({ signal }) => {
        expect(signal).toBe(controller.signal);
        controller.abort(new Error("下载中取消"));
      },
    });
    try {
      await expect(fixture.service.rebind_existing(rebind_url, controller.signal)).rejects.toThrow(
        "下载中取消",
      );
      expect(fixture.writer.bind_requests).toHaveLength(0);
      expect(
        (await fixture.database.get_all_meta(fixture.lg_path))[REMOTE_SOURCE_META_KEY],
      ).toMatchObject({ url: NOVEL_URL, novel_id: "12345" });
    } finally {
      await fixture.database.close();
    }
  });

  it("换源项目锁内资产消失时拒绝写入", async () => {
    const rebind_url = "https://n.novelia.cc/novel/kakuyomu/67890";
    const fixture = await create_fixture({
      text: CURRENT_TEXT,
      remote_text: CURRENT_TEXT,
      on_project_lock: async ({ database, lg_path }) => {
        await database.transaction(lg_path, (writer) => writer.delete_asset(lg_path, ASSET_PATH));
      },
    });
    try {
      await expect(fixture.service.rebind_existing(rebind_url)).rejects.toMatchObject({
        code: "remote.source_not_bound",
        public_details: { reason: "asset_changed" },
      });
      expect(fixture.writer.bind_requests).toHaveLength(0);
      expect(
        (await fixture.database.get_all_meta(fixture.lg_path))[REMOTE_SOURCE_META_KEY],
      ).toMatchObject({ url: NOVEL_URL });
    } finally {
      await fixture.database.close();
    }
  });

  it("换源绑定写入失败时保留旧绑定与快照", async () => {
    const rebind_url = "https://n.novelia.cc/novel/kakuyomu/67890";
    const fixture = await create_fixture({
      text: CURRENT_TEXT,
      remote_text: CURRENT_TEXT,
      fail_bind: true,
    });
    try {
      const binding = (await fixture.service.read_bound_source()).binding!;
      fixture.snapshots.write(
        fixture.lg_path,
        {
          origin: binding.origin,
          kind: binding.kind,
          provider_id: binding.provider_id,
          novel_id: binding.novel_id,
        },
        CURRENT_TEXT,
      );
      await expect(fixture.service.rebind_existing(rebind_url)).rejects.toThrow("bind failed");
      expect(fixture.writer.bind_requests).toHaveLength(1);
      expect(
        (await fixture.database.get_all_meta(fixture.lg_path))[REMOTE_SOURCE_META_KEY],
      ).toMatchObject({ url: NOVEL_URL });
      expect(fixture.snapshots.read(fixture.lg_path)?.text).toBe(CURRENT_TEXT);
    } finally {
      await fixture.database.close();
    }
  });

  it("换源拒绝未绑定、文库、EPUB 和非网页目标", async () => {
    const rebind_url = "https://n.novelia.cc/novel/kakuyomu/67890";
    const unbound = await create_fixture({
      text: CURRENT_TEXT,
      remote_text: CURRENT_TEXT,
      bound: false,
      name: "rebind-unbound",
    });
    try {
      await expect(unbound.service.rebind_existing(rebind_url)).rejects.toMatchObject({
        code: "remote.source_not_bound",
      });
    } finally {
      await unbound.database.close();
    }

    const wenku = await create_fixture({
      text: CURRENT_TEXT,
      remote_text: CURRENT_TEXT,
      binding_url: WENKU_URL,
      name: "rebind-wenku",
    });
    try {
      await expect(wenku.service.rebind_existing(rebind_url)).rejects.toMatchObject({
        code: "remote.rebind_unsupported",
        public_details: { reason: "wenku_single_channel" },
      });
    } finally {
      await wenku.database.close();
    }

    const epub = await create_fixture({
      text: CURRENT_TEXT,
      remote_text: CURRENT_TEXT,
      asset_type: "EPUB",
      asset_path: EPUB_ASSET_PATH,
      name: "rebind-epub",
    });
    try {
      await expect(epub.service.rebind_existing(rebind_url)).rejects.toMatchObject({
        code: "remote.rebind_unsupported",
        public_details: { reason: "epub_requires_import" },
      });
    } finally {
      await epub.database.close();
    }

    const pdf = await create_fixture({
      text: CURRENT_TEXT,
      remote_text: CURRENT_TEXT,
      asset_type: "PDF",
      name: "rebind-pdf",
    });
    try {
      await expect(pdf.service.rebind_existing(rebind_url)).rejects.toMatchObject({
        code: "remote.rebind_unsupported",
        public_details: { reason: "asset_not_supported" },
      });
    } finally {
      await pdf.database.close();
    }

    const missing_asset = await create_fixture({
      text: CURRENT_TEXT,
      remote_text: CURRENT_TEXT,
      asset_type: "NONE",
      name: "rebind-missing-asset",
    });
    try {
      await expect(missing_asset.service.rebind_existing(rebind_url)).rejects.toMatchObject({
        code: "remote.source_not_bound",
        public_details: { reason: "asset_missing" },
      });
    } finally {
      await missing_asset.database.close();
    }

    const web = await create_fixture({
      text: CURRENT_TEXT,
      remote_text: CURRENT_TEXT,
      name: "rebind-target",
    });
    try {
      await expect(web.service.rebind_existing(WENKU_URL)).rejects.toMatchObject({
        code: "remote.rebind_unsupported",
        public_details: { reason: "target_not_web" },
      });
    } finally {
      await web.database.close();
    }
  });

  it("换源读取目录和下载都支持凭据续期", async () => {
    const rebind_url = "https://n.novelia.cc/novel/kakuyomu/67890";
    let workspace_attempts = 0;
    const refresh_credentials = vi.fn(async () => true);
    const fixture = await create_fixture({
      text: CURRENT_TEXT,
      remote_text: CURRENT_TEXT,
      refresh_credentials,
      read_workspace: async () => {
        workspace_attempts += 1;
        if (workspace_attempts === 1)
          throw new AppError("remote.auth_rejected", {
            public_details: { status: 401, reason: "invalid_token" },
          });
        return create_workspace(2);
      },
    });
    try {
      await expect(fixture.service.rebind_existing(rebind_url)).resolves.toMatchObject({
        changed: true,
      });
      expect(refresh_credentials).toHaveBeenCalledWith("https://n.novelia.cc");
    } finally {
      await fixture.database.close();
    }
  });

  it("换源下载支持凭据续期", async () => {
    const rebind_url = "https://n.novelia.cc/novel/kakuyomu/67890";
    const refresh_credentials = vi.fn(async () => true);
    let download_attempts = 0;
    const fixture = await create_fixture({
      text: CURRENT_TEXT,
      remote_text: CURRENT_TEXT,
      refresh_credentials,
      on_download: async () => {
        download_attempts += 1;
        if (download_attempts === 1)
          throw new AppError("remote.auth_rejected", {
            public_details: { status: 401, reason: "invalid_token" },
          });
      },
    });
    try {
      await expect(fixture.service.rebind_existing(rebind_url)).resolves.toMatchObject({
        changed: true,
      });
      expect(refresh_credentials).toHaveBeenCalledTimes(1);
      expect(refresh_credentials).toHaveBeenCalledWith("https://n.novelia.cc");
      expect(download_attempts).toBe(2);
    } finally {
      await fixture.database.close();
    }
  });

  it("下载整本写入暂存并支持提交快照与重复清理", async () => {
    const fixture = await create_fixture({ text: CURRENT_TEXT, remote_text: CURRENT_TEXT });
    try {
      const prepared = await fixture.service.prepare_import(NOVEL_URL);
      expect(prepared.text).toBe(CURRENT_TEXT);
      expect(prepared.content_hash).toBe(sha256_text(CURRENT_TEXT));
      expect(prepared.binding).toMatchObject({
        origin: "https://n.novelia.cc",
        kind: "web",
        provider_id: "kakuyomu",
        novel_id: "12345",
        asset_path: ASSET_PATH,
      });
      expect(fs.readFileSync(prepared.source_path, "utf8")).toBe(CURRENT_TEXT);

      await prepared.commit_snapshot(fixture.lg_path);
      expect(fixture.snapshots.read(fixture.lg_path)?.text).toBe(CURRENT_TEXT);

      const staging_directory = path.dirname(prepared.source_path);
      await prepared.dispose();
      expect(fs.existsSync(staging_directory)).toBe(false);
      await expect(prepared.dispose()).resolves.toBeUndefined();
    } finally {
      await fixture.database.close();
    }
  });

  it("文库 EPUB 分卷整本导入为单个 EPUB 资产并沿用站点译文", async () => {
    const volume = await create_bilingual_volume_epub(
      `<p style="opacity:0.4;">日本語</p><p>中文</p>`,
    );
    const fixture = await create_wenku_service({
      volumes: [{ volume_id: "1.epub", title: "第一卷", bytes: volume }],
    });
    try {
      const prepared = await fixture.service.prepare_import(WENKU_URL, undefined, {
        translations: true,
      });
      expect(prepared.binding).toMatchObject({
        kind: "wenku",
        novel_id: "67890",
        asset_path: "テスト小説.epub",
        chapter_count: 1,
      });
      expect(path.basename(prepared.source_path)).toBe("テスト小説.epub");
      expect(prepared.text).toContain("日本語");
      expect(prepared.text).not.toContain("中文");

      const bytes = fs.readFileSync(prepared.source_path);
      const items = await new EpubAst().read_from_stream(bytes, "テスト小説.epub");
      const src_by_row = new Map(items.map((item) => [item.row, item.src]));
      const translated_rows = [...prepared.translations.keys()];
      expect(translated_rows).toHaveLength(1);
      expect(src_by_row.get(translated_rows[0]!)).toBe("日本語");
      expect(prepared.translations.get(translated_rows[0]!)).toBe("中文");

      await prepared.commit_snapshot(fixture.lg_path);
      expect(fixture.snapshots.read(fixture.lg_path)?.text).toBe(prepared.text);

      const staging_directory = path.dirname(prepared.source_path);
      await prepared.dispose();
      expect(fs.existsSync(staging_directory)).toBe(false);
    } finally {
      await fixture.database.close();
    }
  });

  it("文库分卷 TXT 与 EPUB 混用时拒绝整本导入", async () => {
    const fixture = await create_wenku_service({
      volumes: [
        { volume_id: "1.epub", title: "第一卷" },
        { volume_id: "2.txt", title: "第二卷" },
      ],
    });
    try {
      await expect(fixture.service.prepare_import(WENKU_URL)).rejects.toMatchObject({
        code: "remote.wenku_mixed_volumes",
      });
    } finally {
      await fixture.database.close();
    }
  });

  it("按绑定资产读取旧条目，相同行号的其它资产不参与对齐", async () => {
    const fixture = await create_fixture({ text: CURRENT_TEXT, remote_text: CURRENT_TEXT });
    const existing = await fixture.database.get_all_items(fixture.lg_path);
    await fixture.database.transaction(fixture.lg_path, (writer) => {
      writer.add_asset(fixture.lg_path, "其它.txt", Buffer.from("其它"), "TXT", null);
      writer.set_items(fixture.lg_path, [
        ...existing,
        {
          id: 100,
          row: 0,
          src: "其它标题",
          dst: "其它:其它标题",
          status: "PROCESSED",
          file_path: "其它.txt",
        },
        {
          id: 101,
          row: 1,
          src: "其它一",
          dst: "其它:其它一",
          status: "PROCESSED",
          file_path: "其它.txt",
        },
        {
          id: 102,
          row: 2,
          src: "其它二",
          dst: "其它:其它二",
          status: "PROCESSED",
          file_path: "其它.txt",
        },
        { id: 200, src: "缺行", dst: "缺行译文", status: "PROCESSED", file_path: ASSET_PATH },
      ]);
    });
    const read_all_items = vi.spyOn(fixture.database, "get_all_items");
    const read_asset_items = vi.spyOn(fixture.database, "get_items_by_file_path");
    try {
      const preview = await fixture.service.preview_sync();
      const align = await fixture.service.read_align_preview({
        stash_id: preview.stash_id,
        chapter_index: 0,
      });
      expect(align.rows.map((row) => [row.row, row.old_src, row.old_dst])).toEqual([
        [0, "# 第一章", "译文:# 第一章"],
        [1, "第一行", "译文:第一行"],
        [2, "第二行", "译文:第二行"],
      ]);
      expect(read_all_items).not.toHaveBeenCalled();
      expect(read_asset_items).toHaveBeenCalledWith(fixture.lg_path, ASSET_PATH);
    } finally {
      await fixture.database.close();
    }
  });

  it("绑定资产缺失时在读取条目前拒绝预览", async () => {
    const fixture = await create_fixture({ text: CURRENT_TEXT, remote_text: CURRENT_TEXT });
    const read_asset_items = vi.spyOn(fixture.database, "get_items_by_file_path");
    vi.spyOn(fixture.database, "read_asset_content").mockResolvedValueOnce(null);
    try {
      await expect(fixture.service.preview_sync()).rejects.toMatchObject({
        code: "remote.source_not_bound",
        public_details: { reason: "asset_missing", asset_path: ASSET_PATH },
      });
      expect(read_asset_items).not.toHaveBeenCalled();
    } finally {
      await fixture.database.close();
    }
  });

  it("整本同步预览收到无效令牌挑战时只续期并重试一次", async () => {
    const refresh = vi.fn(async () => true);
    const fixture = await create_fixture({
      text: CURRENT_TEXT,
      remote_text: CURRENT_TEXT,
      refresh_credentials: refresh,
    });
    try {
      fixture.client.download.mockRejectedValueOnce(
        new AppError("remote.auth_rejected", {
          public_details: { status: 401, reason: "invalid_token" },
        }),
      );
      await expect(fixture.service.preview_sync()).resolves.toMatchObject({
        remote_hash: sha256_text(CURRENT_TEXT),
      });
      expect(refresh).toHaveBeenCalledExactlyOnceWith("https://n.novelia.cc");
      expect(fixture.client.download).toHaveBeenCalledTimes(2);
    } finally {
      await fixture.database.close();
    }
  });

  it("预览保留章级差异，auto 应用写入快照并消费人工覆盖", async () => {
    const remote_text = `${CURRENT_TEXT}\n# 第三章\n第四行`;
    const fixture = await create_fixture({ text: CURRENT_TEXT, remote_text });
    const read_all_items = vi.spyOn(fixture.database, "get_all_items");
    const read_asset_items = vi.spyOn(fixture.database, "get_items_by_file_path");
    try {
      const preview = await fixture.service.preview_sync();
      expect(preview).toMatchObject({
        previous_source: "current_asset",
        snapshot_available: false,
        current_asset_changed: false,
        remote_hash: sha256_text(remote_text),
        files_revision: 0,
        items_revision: 0,
      });
      expect(preview.chapters.find((chapter) => chapter.index === 2)).toMatchObject({
        kind: "chapter",
        title: "第三章",
        status: "added",
      });

      const align = await fixture.service.read_align_preview({
        stash_id: preview.stash_id,
        chapter_index: 2,
      });
      expect(
        align.rows.map((row) => [row.row, row.src, row.decision, row.old_src, row.old_dst]),
      ).toEqual([
        [5, "# 第三章", "retranslate", null, null],
        [6, "第四行", "retranslate", null, null],
      ]);

      await expect(
        fixture.service.apply_sync_request({
          mode: "auto",
          stash_id: preview.stash_id,
          overrides: [{ row: 1, src_hash: "0".repeat(64), action: "keep" }],
        }),
      ).rejects.toMatchObject({ code: "remote.alignment_stale" });

      const applied = await fixture.service.apply_sync_request({
        mode: "auto",
        stash_id: preview.stash_id,
        overrides: [{ row: 1, src_hash: sha256_text("第一行"), action: "keep", dst: "手改译文" }],
      });
      expect(applied.mode).toBe("auto");
      expect(applied.skipped_chapters).toEqual([]);
      expect(applied.binding.remote_hash).toBe(sha256_text(remote_text));
      expect(applied.binding.chapter_count).toBe(3);
      expect(fixture.writer.requests).toHaveLength(1);
      expect(fixture.writer.replace_options).toEqual([undefined]);
      const request = fixture.writer.requests[0]!;
      expect(request.assetPath).toBe(ASSET_PATH);
      expect(request.content).toBe(remote_text);
      expect(request.expectedSectionRevisions).toEqual({ files: 0, items: 0 });
      expect(request.overrides.get(1)).toEqual({ action: "keep", dst: "手改译文" });
      expect(fixture.snapshots.read(fixture.lg_path)?.text).toBe(remote_text);
      expect(read_all_items).not.toHaveBeenCalled();
      expect(read_asset_items).toHaveBeenCalledWith(fixture.lg_path, ASSET_PATH);

      await expect(
        fixture.service.apply_sync_request({ mode: "auto", stash_id: preview.stash_id }),
      ).rejects.toMatchObject({ code: "remote.stash_expired" });
    } finally {
      await fixture.database.close();
    }
  });

  it("Agent 整本同步在写入时声明复用 Agent 写串行", async () => {
    const remote_text = `${CURRENT_TEXT}\n# 第三章\n第四行`;
    const fixture = await create_fixture({ text: CURRENT_TEXT, remote_text });
    try {
      const preview = await fixture.service.preview_sync();
      await fixture.service.apply_sync_request(
        { mode: "auto", stash_id: preview.stash_id },
        { under_agent: true },
      );

      expect(fixture.writer.replace_options).toEqual([{ under_agent: true }]);
    } finally {
      await fixture.database.close();
    }
  });

  it("EPUB 同步写回修改段落并保留未修改章节", async () => {
    const remote_text = `# 第一章\n第一行改\n第二行\n${CHAPTER_TWO}`;
    const fixture = await create_fixture({
      text: CURRENT_TEXT,
      remote_text,
      asset_type: "EPUB",
      asset_path: EPUB_ASSET_PATH,
    });
    try {
      const preview = await fixture.service.preview_sync();
      expect(preview.stats.modified).toBe(1);
      const applied = await fixture.service.apply_sync_request({
        mode: "auto",
        stash_id: preview.stash_id,
      });
      expect(applied.binding.remote_hash).toBe(sha256_text(remote_text));
      const request = fixture.writer.requests[0]!;
      expect(request.assetPath).toBe(EPUB_ASSET_PATH);
      expect(request.content).toBe(remote_text);
      expect(request.assetBytes).toBeInstanceOf(Uint8Array);
      expect(request.itemSeeds).toHaveLength(5);
      expect(request.itemSeeds?.map((seed) => seed.src)).toEqual([
        "第一章",
        "第一行改",
        "第二行",
        "第二章",
        "第三行",
      ]);
      const ch1 = await read_epub_entry_text(request.assetBytes!, "OPS/ch1.xhtml");
      const ch2 = await read_epub_entry_text(request.assetBytes!, "OPS/ch2.xhtml");
      expect(ch1).toContain("<h2>第一章</h2>");
      expect(ch1).toContain("<p>第一行改</p>");
      expect(ch1).toContain("<p>第二行</p>");
      expect(ch2).toContain("<p>第三行</p>");
      const files = await read_zip_fixture(request.assetBytes!);
      const original = await read_zip_fixture(await create_test_epub());
      expect(files.get("OPS/ch2.xhtml")).toEqual(original.get("OPS/ch2.xhtml"));
      expect(files.get("META-INF/container.xml")).toEqual(original.get("META-INF/container.xml"));
      expect(fixture.snapshots.read(fixture.lg_path)?.text).toBe(remote_text);
    } finally {
      await fixture.database.close();
    }
  });

  it("EPUB 同步新增段落和章节后重解析条目与 OPF", async () => {
    const remote_text = `# 第一章\n第一行\n第一行新增\n第二行\n${CHAPTER_TWO}\n# 第三章\n第四行`;
    const fixture = await create_fixture({
      text: CURRENT_TEXT,
      remote_text,
      asset_type: "EPUB",
      asset_path: EPUB_ASSET_PATH,
    });
    try {
      const preview = await fixture.service.preview_sync();
      const applied = await fixture.service.apply_sync_request({
        mode: "auto",
        stash_id: preview.stash_id,
      });
      expect(applied.binding.chapter_count).toBe(3);
      const request = fixture.writer.requests[0]!;
      expect(request.itemSeeds).toHaveLength(8);
      const ch1 = await read_epub_entry_text(request.assetBytes!, "OPS/ch1.xhtml");
      expect(ch1).toContain("<p>第一行新增</p>");
      const files = await read_zip_fixture(request.assetBytes!);
      const new_doc_path = [...files.keys()].find((path) => path.includes("remote-sync-"));
      expect(new_doc_path).toBeDefined();
      const new_doc =
        files.get(new_doc_path!) instanceof Uint8Array
          ? new TextDecoder().decode(files.get(new_doc_path!) as Uint8Array)
          : String(files.get(new_doc_path!));
      expect(new_doc).toContain("第三章");
      expect(new_doc).toContain("第四行");
      const opf =
        files.get("OPS/package.opf") instanceof Uint8Array
          ? new TextDecoder().decode(files.get("OPS/package.opf") as Uint8Array)
          : String(files.get("OPS/package.opf"));
      expect(opf).toContain("remote-sync-1.xhtml");
      expect(opf).toContain('idref="remote-sync-1"');
    } finally {
      await fixture.database.close();
    }
  });

  it("EPUB 在已有章节之间插入新章节时按 spine 顺序写回", async () => {
    const remote_text = [
      "# 第一章",
      "第一行",
      "第二行",
      "# 插章",
      "插行",
      "# 第二章",
      "第三行",
    ].join("\n");
    const fixture = await create_fixture({
      text: CURRENT_TEXT,
      remote_text,
      asset_type: "EPUB",
      asset_path: EPUB_ASSET_PATH,
    });
    try {
      const preview = await fixture.service.preview_sync();
      await fixture.service.apply_sync_request({
        mode: "auto",
        stash_id: preview.stash_id,
      });
      const request = fixture.writer.requests[0]!;
      expect(request.itemSeeds?.map((seed) => seed.src)).toEqual([
        "第一章",
        "第一行",
        "第二行",
        "插章",
        "插行",
        "第二章",
        "第三行",
      ]);
      const files = await read_zip_fixture(request.assetBytes!);
      expect(files.has("OPS/remote-sync-1.xhtml")).toBe(true);
      const opf =
        files.get("OPS/package.opf") instanceof Uint8Array
          ? new TextDecoder().decode(files.get("OPS/package.opf") as Uint8Array)
          : String(files.get("OPS/package.opf"));
      expect(opf.indexOf('idref="ch1"')).toBeLessThan(opf.indexOf('idref="remote-sync-1"'));
      expect(opf.indexOf('idref="remote-sync-1"')).toBeLessThan(opf.indexOf('idref="ch2"'));
    } finally {
      await fixture.database.close();
    }
  });

  it("EPUB 同步删除段落并从条目种子中移除", async () => {
    const remote_text = `# 第一章\n第一行\n${CHAPTER_TWO}`;
    const fixture = await create_fixture({
      text: CURRENT_TEXT,
      remote_text,
      asset_type: "EPUB",
      asset_path: EPUB_ASSET_PATH,
    });
    try {
      const preview = await fixture.service.preview_sync();
      expect(preview.stats.removed).toBe(1);
      await fixture.service.apply_sync_request({
        mode: "auto",
        stash_id: preview.stash_id,
      });
      const request = fixture.writer.requests[0]!;
      expect(request.itemSeeds).toHaveLength(4);
      expect(request.itemSeeds?.map((seed) => seed.src)).toEqual([
        "第一章",
        "第一行",
        "第二章",
        "第三行",
      ]);
      const ch1 = await read_epub_entry_text(request.assetBytes!, "OPS/ch1.xhtml");
      expect(ch1).not.toContain("第二行");
      expect(ch1).toContain("<p>第一行</p>");
      const ch2 = await read_epub_entry_text(request.assetBytes!, "OPS/ch2.xhtml");
      expect(ch2).toContain("<p>第三行</p>");
    } finally {
      await fixture.database.close();
    }
  });

  it("EPUB 资源变化但正文不变时提交仍判为资产过期", async () => {
    const remote_text = `# 第一章\n第一行改\n第二行\n${CHAPTER_TWO}`;
    const fixture = await create_fixture({
      text: CURRENT_TEXT,
      remote_text,
      asset_type: "EPUB",
      asset_path: EPUB_ASSET_PATH,
    });
    try {
      const preview = await fixture.service.preview_sync();
      const current_bytes = await fixture.database.read_asset_content(
        fixture.lg_path,
        EPUB_ASSET_PATH,
      );
      const files = await read_zip_fixture(current_bytes!);
      files.set("OPS/extra.css", "body { color: red; }");
      const changed_bytes = Buffer.from(await write_zip(files));
      await fixture.database.transaction(fixture.lg_path, (writer) => {
        writer.update_asset(fixture.lg_path, EPUB_ASSET_PATH, changed_bytes, "EPUB", null);
      });
      await expect(
        fixture.service.apply_sync_request({ mode: "auto", stash_id: preview.stash_id }),
      ).rejects.toMatchObject({ code: "remote.alignment_stale" });
      expect(fixture.writer.requests).toHaveLength(0);
    } finally {
      await fixture.database.close();
    }
  });

  it("目标语言为简体中文时同步预览读取站点译文并写入行计划", async () => {
    const fixture = await create_fixture({
      text: CURRENT_TEXT,
      remote_text: CURRENT_TEXT,
      translations: new Map([[4, "站点第三行"]]),
      target_language: "ZH",
    });
    try {
      const preview = await fixture.service.preview_sync();
      expect(fixture.client.download).toHaveBeenCalledWith(expect.anything(), undefined, {
        translations: true,
      });
      const align = await fixture.service.read_align_preview({
        stash_id: preview.stash_id,
        chapter_index: 1,
      });
      expect(align.rows.find((row) => row.row === 4)?.remote_dst).toBe("站点第三行");
    } finally {
      await fixture.database.close();
    }
  });

  it("其他目标语言不读取站点译文", async () => {
    const fixture = await create_fixture({
      text: CURRENT_TEXT,
      remote_text: CURRENT_TEXT,
      translations: new Map([[4, "站点第三行"]]),
      target_language: "EN",
    });
    try {
      const preview = await fixture.service.preview_sync();
      expect(fixture.client.download).toHaveBeenCalledWith(expect.anything(), undefined, {
        translations: false,
      });
      const align = await fixture.service.read_align_preview({
        stash_id: preview.stash_id,
        chapter_index: 1,
      });
      expect(align.rows.find((row) => row.row === 4)?.remote_dst).toBeNull();
    } finally {
      await fixture.database.close();
    }
  });

  it("add_only 只追回新增章节并报告被跳过的修改", async () => {
    const remote_text = `# 第一章\n第一行改\n第二行\n${CHAPTER_TWO}\n# 第三章\n第四行`;
    const fixture = await create_fixture({ text: CURRENT_TEXT, remote_text });
    try {
      const preview = await fixture.service.preview_sync();
      expect(preview.chapters.find((chapter) => chapter.index === 0)?.status).toBe("modified");

      await expect(
        fixture.service.apply_sync_request({
          mode: "add_only",
          stash_id: preview.stash_id,
          overrides: [{ row: 1, src_hash: sha256_text("第一行改"), action: "retranslate" }],
        }),
      ).rejects.toMatchObject({ code: "request.validation_failed" });
      expect(fixture.writer.requests).toHaveLength(0);

      const applied = await fixture.service.apply_sync_request({
        mode: "add_only",
        stash_id: preview.stash_id,
      });
      expect(applied.skipped_chapters).toEqual(["第一章"]);
      expect(fixture.writer.requests[0]?.content).toBe(`${CURRENT_TEXT}\n\n# 第三章\n第四行\n`);
      expect(fixture.writer.requests[0]?.overrides.size).toBe(0);
      expect(fixture.snapshots.read(fixture.lg_path)?.text).toBe(
        `${CURRENT_TEXT}\n\n# 第三章\n第四行\n`,
      );
    } finally {
      await fixture.database.close();
    }
  });

  it("预览后资产被替换时整批拒绝并清除暂存", async () => {
    const remote_text = `${CURRENT_TEXT}\n# 第三章\n第四行`;
    const fixture = await create_fixture({ text: CURRENT_TEXT, remote_text });
    try {
      const preview = await fixture.service.preview_sync();
      await fixture.database.transaction(fixture.lg_path, (writer) => {
        writer.update_asset(
          fixture.lg_path,
          ASSET_PATH,
          Buffer.from(`${CURRENT_TEXT}\n外部修改`),
          "TXT",
          null,
        );
      });

      await expect(
        fixture.service.apply_sync_request({ mode: "auto", stash_id: preview.stash_id }),
      ).rejects.toMatchObject({ code: "remote.alignment_stale" });
      expect(fixture.writer.requests).toHaveLength(0);
      await expect(
        fixture.service.apply_sync_request({ mode: "auto", stash_id: preview.stash_id }),
      ).rejects.toMatchObject({ code: "remote.stash_expired" });
    } finally {
      await fixture.database.close();
    }
  });

  it("同步等待期间切到修订相同的工程时，不改写任一工程", async () => {
    const waiting = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    let pause = false;
    const a = await create_fixture({
      name: "a",
      text: CURRENT_TEXT,
      remote_text: `${CURRENT_TEXT}\n# 第三章\n第四行`,
      real_writer: true,
      on_project_lock: async () => {
        if (!pause) return;
        waiting.resolve();
        await resume.promise;
      },
    });
    const b = await create_fixture({
      name: "b",
      text: CHAPTER_ONE,
      remote_text: CHAPTER_ONE,
      binding_url: "https://n.novelia.cc/novel/kakuyomu/54321",
    });
    const read_project = async (fixture: Fixture) => {
      const [asset, items, meta] = await Promise.all([
        fixture.database.read_asset_content(fixture.lg_path, ASSET_PATH),
        fixture.database.get_items_by_file_path(fixture.lg_path, ASSET_PATH),
        fixture.database.get_all_meta(fixture.lg_path),
      ]);
      const binding = meta[REMOTE_SOURCE_META_KEY] as RemoteSourceBinding | undefined;
      return {
        asset: asset?.toString("utf8"),
        items: items.map((item) => ({
          row: item["row"],
          src: item["src"],
          dst: item["dst"],
          status: item["status"],
        })),
        binding:
          binding === undefined
            ? null
            : {
                url: binding.url,
                asset_path: binding.asset_path,
                remote_hash: binding.remote_hash,
                chapter_count: binding.chapter_count,
              },
        snapshot: fixture.snapshots.read(fixture.lg_path)?.text ?? null,
      };
    };
    try {
      const preview = await a.service.preview_sync();
      expect(await b.service.preview_sync()).toMatchObject({
        files_revision: preview.files_revision,
        items_revision: preview.items_revision,
      });
      a.snapshots.write(a.lg_path, preview.binding, CURRENT_TEXT);
      a.snapshots.write(b.lg_path, create_binding(CHAPTER_ONE), CHAPTER_ONE);
      const before = await Promise.all([read_project(a), read_project(b)]);
      pause = true;
      const applied = a.service
        .apply_sync_request({ mode: "auto", stash_id: preview.stash_id })
        .then(
          () => ({ code: "committed" }),
          (error: unknown) => error,
        );
      const reached_write_boundary = await Promise.race([
        waiting.promise.then(() => true),
        applied.then(() => false),
      ]);
      try {
        expect(reached_write_boundary).toBe(true);
        await a.runtime_gate.run_project_write(
          async () => await a.session_state.mark_loaded(b.lg_path),
        );
      } finally {
        resume.resolve();
      }
      expect({
        result: await applied,
        projects: await Promise.all([read_project(a), read_project(b)]),
      }).toMatchObject({ result: { code: "remote.stash_expired" }, projects: before });
    } finally {
      await a.database.close();
      await b.database.close();
    }
  });

  it("补绑定等下载时切到另一个工程，不写入任何绑定或快照", async () => {
    const downloading = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const a = await create_fixture({
      name: "a",
      text: CURRENT_TEXT,
      remote_text: CURRENT_TEXT,
      bound: false,
      real_writer: true,
      on_download: async () => {
        downloading.resolve();
        await resume.promise;
      },
    });
    const b = await create_fixture({
      name: "b",
      text: CURRENT_TEXT,
      remote_text: CURRENT_TEXT,
      bound: false,
    });
    const snapshot_write = vi.spyOn(a.snapshots, "write");
    const snapshot_clear = vi.spyOn(a.snapshots, "clear");
    try {
      const binding = a.service.bind_existing(NOVEL_URL).catch((error: unknown) => error);
      try {
        expect(
          await Promise.race([downloading.promise.then(() => true), binding.then(() => false)]),
        ).toBe(true);
        await a.runtime_gate.run_project_write(
          async () => await a.session_state.mark_loaded(b.lg_path),
        );
      } finally {
        resume.resolve();
      }
      expect(await binding).toMatchObject({
        code: "remote.binding_changed",
        public_details: { reason: "project_changed" },
      });
      for (const fixture of [a, b]) {
        const meta = await fixture.database.get_all_meta(fixture.lg_path);
        expect(meta[REMOTE_SOURCE_META_KEY]).toBeUndefined();
        expect(fixture.snapshots.read(fixture.lg_path)).toBeNull();
      }
      expect(snapshot_write).not.toHaveBeenCalled();
      expect(snapshot_clear).not.toHaveBeenCalled();
    } finally {
      await a.database.close();
      await b.database.close();
    }
  });

  it("同一路径卸载重开后，旧预览既不能读行对照也不能提交", async () => {
    const fixture = await create_fixture({
      text: CURRENT_TEXT,
      remote_text: CURRENT_TEXT,
      real_writer: true,
    });
    try {
      const { stash_id } = await fixture.service.preview_sync();
      await fixture.runtime_gate.run_project_write(async () => {
        await fixture.session_state.clear();
        await fixture.session_state.mark_loaded(fixture.lg_path);
      });

      const outcomes = await Promise.allSettled([
        fixture.service.read_align_preview({ stash_id, chapter_index: 0 }),
        fixture.service.apply_sync_request({ stash_id, mode: "auto" }),
      ]);
      expect(outcomes).toMatchObject([
        { status: "rejected", reason: { code: "remote.stash_expired" } },
        { status: "rejected", reason: { code: "remote.stash_expired" } },
      ]);
      expect(fixture.snapshots.read(fixture.lg_path)).toBeNull();
    } finally {
      await fixture.database.close();
    }
  });

  it("切换工程后，迟到的旧下载不能覆盖新工程的预览", async () => {
    const downloading = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    let first = true;
    const a = await create_fixture({
      name: "a",
      text: CURRENT_TEXT,
      remote_text: CURRENT_TEXT,
      on_download: async () => {
        if (!first) return;
        first = false;
        downloading.resolve();
        await resume.promise;
      },
    });
    const b = await create_fixture({
      name: "b",
      text: CURRENT_TEXT,
      remote_text: CURRENT_TEXT,
      binding_url: "https://n.novelia.cc/novel/kakuyomu/54321",
    });
    try {
      const pending = a.service.preview_sync().catch((error: unknown) => error);
      try {
        expect(
          await Promise.race([downloading.promise.then(() => true), pending.then(() => false)]),
        ).toBe(true);
        await a.runtime_gate.run_project_write(
          async () => await a.session_state.mark_loaded(b.lg_path),
        );
        const preview_b = await a.service.preview_sync();
        expect(preview_b.binding.novel_id).toBe("54321");
        resume.resolve();
        expect(await pending).toMatchObject({
          code: "remote.stash_expired",
          public_details: { reason: "project_changed" },
        });
        await expect(
          a.service.read_align_preview({ stash_id: preview_b.stash_id, chapter_index: 0 }),
        ).resolves.toMatchObject({ stash_id: preview_b.stash_id });
      } finally {
        resume.resolve();
        await pending;
      }
    } finally {
      await a.database.close();
      await b.database.close();
    }
  });

  it.each(["binding_changed", "target_language_changed"] as const)(
    "同步预览不能应用到变更后的工程事实（%s）",
    async (reason) => {
      const fixture = await create_fixture({
        text: CURRENT_TEXT,
        remote_text: CURRENT_TEXT,
        real_writer: true,
      });
      try {
        const { stash_id, files_revision, items_revision } = await fixture.service.preview_sync();
        const next_url = "https://n.novelia.cc/novel/kakuyomu/54321";
        if (reason === "binding_changed") {
          await expect(fixture.service.rebind_existing(next_url)).resolves.toMatchObject({
            changed: true,
          });
        } else {
          await fixture.database.transaction(fixture.lg_path, (writer) => {
            writer.set_meta(fixture.lg_path, "target_language", "EN");
          });
        }
        const meta = await fixture.database.get_all_meta(fixture.lg_path);
        expect(meta["project_runtime_revision.files"] ?? 0).toBe(files_revision);
        expect(meta["project_runtime_revision.items"] ?? 0).toBe(items_revision);

        await expect(
          fixture.service.apply_sync_request({ stash_id, mode: "auto" }),
        ).rejects.toMatchObject({
          code: "remote.alignment_stale",
          public_details: { reason },
        });
        await expect(
          fixture.service.read_align_preview({ stash_id, chapter_index: 0 }),
        ).rejects.toMatchObject({ code: "remote.stash_expired" });
        expect(await fixture.database.get_all_meta(fixture.lg_path)).toEqual(meta);
        expect(fixture.snapshots.read(fixture.lg_path)).toBeNull();
      } finally {
        await fixture.database.close();
      }
    },
  );

  it("同步快照失败时保留已提交原文，并且旧预览不能重放", async () => {
    const remote_text = `${CURRENT_TEXT}\n# 第三章\n第四行`;
    const fixture = await create_fixture({ text: CURRENT_TEXT, remote_text, real_writer: true });
    try {
      const { stash_id } = await fixture.service.preview_sync();
      vi.spyOn(fixture.snapshots, "write").mockImplementationOnce(() => {
        throw new Error("snapshot failed");
      });
      const request = { stash_id, mode: "auto" };
      await expect(fixture.service.apply_sync_request(request)).rejects.toMatchObject({
        code: "data.committed_sync_failed",
        public_details: { committed: true, action: "write_remote_snapshot" },
      });
      expect(
        (await fixture.database.read_asset_content(fixture.lg_path, ASSET_PATH))?.toString("utf8"),
      ).toBe(remote_text);
      const committed = await fixture.database.get_all_meta(fixture.lg_path);
      expect(committed[REMOTE_SOURCE_META_KEY]).toMatchObject({
        remote_hash: sha256_text(remote_text),
      });
      await expect(fixture.service.apply_sync_request(request)).rejects.toMatchObject({
        code: "remote.stash_expired",
      });
      expect(await fixture.database.get_all_meta(fixture.lg_path)).toEqual(committed);
    } finally {
      await fixture.database.close();
    }
  });

  it("预览后条目修订推进时拒绝提交", async () => {
    const remote_text = `${CURRENT_TEXT}\n# 第三章\n第四行`;
    const fixture = await create_fixture({ text: CURRENT_TEXT, remote_text });
    try {
      const preview = await fixture.service.preview_sync();
      await fixture.database.transaction(fixture.lg_path, (writer) => {
        writer.set_meta(fixture.lg_path, "project_runtime_revision.items", 2);
      });

      await expect(
        fixture.service.apply_sync_request({ mode: "auto", stash_id: preview.stash_id }),
      ).rejects.toMatchObject({ code: "data.revision_conflict" });
      expect(fixture.writer.requests).toHaveLength(0);
    } finally {
      await fixture.database.close();
    }
  });

  it("暂存超过十分钟后要求重新预览", async () => {
    const remote_text = `${CURRENT_TEXT}\n# 第三章\n第四行`;
    const fixture = await create_fixture({ text: CURRENT_TEXT, remote_text });
    try {
      const preview = await fixture.service.preview_sync();
      const now = Date.now();
      const spy = vi.spyOn(Date, "now").mockReturnValue(now + 11 * 60 * 1_000);

      await expect(
        fixture.service.apply_sync_request({ mode: "auto", stash_id: preview.stash_id }),
      ).rejects.toMatchObject({ code: "remote.stash_expired" });
      expect(fixture.writer.requests).toHaveLength(0);
      spy.mockRestore();
    } finally {
      await fixture.database.close();
    }
  });

  it("文库整本 EPUB：预览按文档对齐，应用连同章节映射一次写入", async () => {
    const fixture = await create_wenku_epub_fixture({
      local: [
        { href: "Text/ch1.xhtml", heading: "第一章", paragraphs: ["日本語一", "日本語二"] },
        { href: "Text/ch2.xhtml", heading: "第二章", paragraphs: ["日本語三"] },
      ],
      remote: [
        { href: "Text/ch1.xhtml", heading: "第一章", paragraphs: ["日本語一", "日本語二改"] },
        { href: "Text/ch2.xhtml", heading: "第二章", paragraphs: ["日本語三"] },
        { href: "Text/ch3.xhtml", heading: "第三章", paragraphs: ["日本語四"] },
      ],
    });
    try {
      const preview = await fixture.service.preview_sync();
      expect(fixture.client.download).not.toHaveBeenCalled();
      expect(preview).toMatchObject({
        previous_source: "current_asset",
        snapshot_available: false,
        current_asset_changed: false,
        filename: EPUB_ASSET_PATH,
      });
      expect(preview.chapters.map((chapter) => chapter.title)).toEqual([
        "第一章",
        "第二章",
        "第三章",
      ]);
      expect(preview.chapters.map((chapter) => chapter.status)).toEqual([
        "modified",
        "unchanged",
        "added",
      ]);
      expect(preview.stats.added).toBeGreaterThan(0);

      const applied = await fixture.service.apply_sync_request({
        mode: "auto",
        stash_id: preview.stash_id,
        overrides: [],
      });
      expect(applied.binding.chapter_count).toBe(3);
      expect(fixture.writer.requests).toHaveLength(1);
      const request = fixture.writer.requests[0]!;
      expect(request.assetBytes).toBeInstanceOf(Uint8Array);
      expect(request.content).toContain("日本語二改");
      expect(request.content).toContain("日本語四");
      expect(request.binding.asset_path).toBe(EPUB_ASSET_PATH);
      const map = request.extraMeta?.[REMOTE_EPUB_MAP_META_KEY];
      expect(map).toMatchObject({
        version: 1,
        documents: [
          { title: "第一章", state: "active" },
          { title: "第二章", state: "active" },
          { title: "第三章", state: "active" },
        ],
      });
      const snapshot = fixture.snapshots.read(fixture.lg_path);
      expect(snapshot?.text).toBe(request.content);
      expect(snapshot?.key.novel_id).toBe("67890");
    } finally {
      await fixture.database.close();
    }
  });

  it("文库整本 EPUB：仅追加模式保留既有章节原文", async () => {
    const fixture = await create_wenku_epub_fixture({
      local: [{ href: "Text/ch1.xhtml", heading: "第一章", paragraphs: ["旧原文"] }],
      remote: [
        { href: "Text/ch1.xhtml", heading: "第一章", paragraphs: ["新原文"] },
        { href: "Text/ch2.xhtml", heading: "第二章", paragraphs: ["追加原文"] },
      ],
    });
    try {
      const preview = await fixture.service.preview_sync();
      expect(preview.stats.modified).toBeGreaterThan(0);

      await fixture.service.apply_sync_request({
        mode: "add_only",
        stash_id: preview.stash_id,
        overrides: [],
      });
      const request = fixture.writer.requests[0]!;
      expect(request.content).toContain("旧原文");
      expect(request.content).not.toContain("新原文");
      expect(request.content).toContain("追加原文");
    } finally {
      await fixture.database.close();
    }
  });

  it("文库整本 EPUB：Agent 提交时声明复用 Agent 写串行", async () => {
    const fixture = await create_wenku_epub_fixture({
      local: [{ href: "Text/ch1.xhtml", heading: "第一章", paragraphs: ["旧原文"] }],
      remote: [{ href: "Text/ch1.xhtml", heading: "第一章", paragraphs: ["新原文"] }],
    });
    try {
      const preview = await fixture.service.preview_sync();
      await fixture.service.apply_sync_request(
        { mode: "auto", stash_id: preview.stash_id, overrides: [] },
        { under_agent: true },
      );

      expect(fixture.writer.replace_options).toEqual([{ under_agent: true }]);
    } finally {
      await fixture.database.close();
    }
  });

  it("文库整本 EPUB：缺少章节映射时要求重新导入", async () => {
    const fixture = await create_wenku_epub_fixture({
      local: [{ href: "Text/ch1.xhtml", heading: "第一章", paragraphs: ["日本語一"] }],
      remote: [{ href: "Text/ch1.xhtml", heading: "第一章", paragraphs: ["日本語一"] }],
      with_map: false,
    });
    try {
      await expect(fixture.service.preview_sync()).rejects.toMatchObject({
        code: "remote.epub_map_missing",
      });
      expect(fixture.writer.requests).toHaveLength(0);
    } finally {
      await fixture.database.close();
    }
  });
});
