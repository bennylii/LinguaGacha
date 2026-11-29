import { describe, expect, it, vi } from "vitest";

import { AppError } from "../../shared/error/app-error";
import type {
  NoveliaClient,
  RemoteWebMetadataFull,
  RemoteWenkuMetadataFull,
} from "./novelia-client";
import { RemoteMetadataService } from "./remote-metadata-service";
import type { NovelSourceService } from "./novel-source-service";
import type { RemoteSourceBinding } from "./remote-source";

const WEB_BINDING: RemoteSourceBinding = {
  origin: "https://n.novelia.cc",
  host: "n.novelia.cc",
  kind: "web",
  provider_id: "kakuyomu",
  novel_id: "123456",
  url: "https://n.novelia.cc/novel/kakuyomu/123456",
  title: "测试小说",
  asset_path: "测试小说.txt",
  remote_hash: "hash",
  chapter_count: 3,
  synced_at: "2026-10-01T10:00:00",
};

const WENKU_BINDING: RemoteSourceBinding = {
  ...WEB_BINDING,
  kind: "wenku",
  provider_id: "",
  novel_id: "abc",
  url: "https://n.novelia.cc/wenku/abc",
};

function web_metadata(): RemoteWebMetadataFull {
  return {
    title_jp: "作品",
    title_zh: "作品中文",
    authors: [{ name: "作者", link: null }],
    type: "连载中",
    attentions: [],
    keywords: ["奇幻"],
    points: 0,
    total_characters: 100,
    introduction_jp: "序",
    introduction_zh: "序中",
    toc: [
      { title_jp: "一", title_zh: "一中文", chapter_id: "c1", create_at: 1710000000 },
      { title_jp: "分卷", title_zh: null, chapter_id: null, create_at: null },
      { title_jp: "二", title_zh: "二中文", chapter_id: "c2", create_at: 1710000001 },
    ],
  };
}

function wenku_metadata(): RemoteWenkuMetadataFull {
  return {
    title: "文库作品",
    title_zh: "文库中文",
    cover: "https://example.com/cover",
    authors: ["作者"],
    artists: ["插画"],
    keywords: ["奇幻"],
    level: "一般向",
    introduction: "简介",
    volumes: [
      {
        asin: "B01",
        title: "第一卷",
        title_zh: "第一卷 中文",
        cover: "https://example.com/v1",
        cover_hires: "https://example.com/v1h",
        publisher: "出版社",
        imprint: "文库",
        publish_at: 1710000000,
      },
      {
        asin: "B02",
        title: "第二卷",
        title_zh: null,
        cover: "https://example.com/v2",
        cover_hires: null,
        publisher: null,
        imprint: null,
        publish_at: null,
      },
    ],
    volume_files: [{ volume_id: "v1.epub", total: 12, baidu: 0, youdao: 0, gpt: 12, sakura: 0 }],
  };
}

function apply_titles(
  metadata: RemoteWebMetadataFull,
  toc: Readonly<Record<string, string>>,
): RemoteWebMetadataFull {
  return {
    ...metadata,
    toc: metadata.toc.map((entry) =>
      toc[entry.title_jp] === undefined ? entry : { ...entry, title_zh: toc[entry.title_jp]! },
    ),
  };
}

interface Fixture {
  service: RemoteMetadataService;
  read_web: ReturnType<typeof vi.fn>;
  read_wenku: ReturnType<typeof vi.fn>;
  write_titles: ReturnType<typeof vi.fn>;
  write_web: ReturnType<typeof vi.fn>;
  write_wenku: ReturnType<typeof vi.fn>;
  refresh: ReturnType<typeof vi.fn>;
  set_web: (metadata: RemoteWebMetadataFull) => void;
  set_wenku: (metadata: RemoteWenkuMetadataFull) => void;
  set_binding: (binding: RemoteSourceBinding) => void;
}

function create_service(options?: {
  binding?: RemoteSourceBinding;
  refresh_result?: boolean;
}): Fixture {
  let binding = options?.binding ?? WEB_BINDING;
  let web = web_metadata();
  let wenku = wenku_metadata();
  const read_web = vi.fn(async () => web);
  const read_wenku = vi.fn(async () => wenku);
  const write_titles = vi.fn(async (_ref: unknown, toc: Readonly<Record<string, string>>) => {
    web = apply_titles(web, toc);
  });
  const write_web = vi.fn(async (_ref: unknown, metadata: RemoteWebMetadataFull) => {
    web = metadata;
  });
  const write_wenku = vi.fn(async (_ref: unknown, metadata: RemoteWenkuMetadataFull) => {
    wenku = metadata;
  });
  const client = {
    read_web_metadata_full: read_web,
    read_wenku_metadata_full: read_wenku,
    write_web_chapter_titles: write_titles,
    write_web_metadata: write_web,
    write_wenku_metadata: write_wenku,
  } as unknown as NoveliaClient;
  const refresh = vi.fn(async () => options?.refresh_result ?? true);
  const sources = {
    read_bound_source: vi.fn(async () => ({
      binding,
      asset_present: binding !== null,
      snapshot_present: false,
    })),
  } as unknown as Pick<NovelSourceService, "read_bound_source">;
  return {
    service: new RemoteMetadataService({
      sources,
      client,
      refresh_credentials: refresh,
    }),
    read_web,
    read_wenku,
    write_titles,
    write_web,
    write_wenku,
    refresh,
    set_web: (metadata) => {
      web = metadata;
    },
    set_wenku: (metadata) => {
      wenku = metadata;
    },
    set_binding: (next) => {
      binding = next;
    },
  };
}

describe("RemoteMetadataService", () => {
  it("读取网页完整目录并返回分隔项、绝对位置与版本指纹", async () => {
    const fixture = create_service();

    const result = await fixture.service.read_metadata();

    expect(result).toMatchObject({
      origin: "https://n.novelia.cc",
      host: "n.novelia.cc",
      kind: "web",
      novel: {
        title_jp: "作品",
        title_zh: "作品中文",
        type: "连载中",
        total_characters: 100,
        chapter_count: 2,
        separator_count: 1,
      },
      toc: {
        total: 3,
        offset: 0,
        limit: 100,
        next_offset: null,
        truncated: false,
      },
      volumes: null,
      volume_files: null,
    });
    expect(result.revision).toMatch(/^[0-9a-f]{16}$/u);
    if (result.kind !== "web") throw new Error("unexpected kind");
    expect(result.toc.entries).toEqual([
      { position: 1, title_jp: "一", title_zh: "一中文", chapter_id: "c1", create_at: 1710000000 },
      { position: 2, title_jp: "分卷", title_zh: null, chapter_id: null, create_at: null },
      { position: 3, title_jp: "二", title_zh: "二中文", chapter_id: "c2", create_at: 1710000001 },
    ]);
    expect(fixture.read_wenku).not.toHaveBeenCalled();
  });

  it("分页只裁剪回执并保留目录绝对位置", async () => {
    const fixture = create_service();

    const middle = await fixture.service.read_metadata({ offset: 1, limit: 1 });
    if (middle.kind !== "web") throw new Error("unexpected kind");
    expect(middle.toc).toMatchObject({
      total: 3,
      offset: 1,
      limit: 1,
      next_offset: 2,
      truncated: true,
    });
    expect(middle.toc.entries).toEqual([
      { position: 2, title_jp: "分卷", title_zh: null, chapter_id: null, create_at: null },
    ]);

    const beyond = await fixture.service.read_metadata({ offset: 10, limit: 500 });
    if (beyond.kind !== "web") throw new Error("unexpected kind");
    expect(beyond.toc).toMatchObject({
      offset: 3,
      limit: 200,
      entries: [],
      next_offset: null,
      truncated: false,
    });
  });

  it("版本指纹对相同元数据稳定，可编辑字段变化后失效", async () => {
    const fixture = create_service();
    const first = await fixture.service.read_metadata();
    const second = await fixture.service.read_metadata();
    expect(second.revision).toBe(first.revision);

    const changed = web_metadata();
    changed.toc[0] = { ...changed.toc[0]!, title_zh: "一 新中文" };
    fixture.set_web(changed);
    const third = await fixture.service.read_metadata();
    expect(third.revision).not.toBe(first.revision);
  });

  it("读取文库卷元数据，并与卷文件分开分页", async () => {
    const fixture = create_service({ binding: WENKU_BINDING });

    const result = await fixture.service.read_metadata({ offset: 0, limit: 1 });

    expect(result).toMatchObject({
      kind: "wenku",
      novel: {
        title_jp: "文库作品",
        title_zh: "文库中文",
        level: "一般向",
        volume_count: 2,
        volume_file_count: 1,
      },
      toc: null,
    });
    if (result.kind !== "wenku") throw new Error("unexpected kind");
    expect(result.volumes).toEqual([
      {
        position: 1,
        asin: "B01",
        title: "第一卷",
        title_zh: "第一卷 中文",
        cover: "https://example.com/v1",
        cover_hires: "https://example.com/v1h",
        publisher: "出版社",
        imprint: "文库",
        publish_at: 1710000000,
      },
    ]);
    expect(result.volume_files).toEqual([
      {
        volume_id: "v1.epub",
        total: 12,
        translated: { baidu: 0, youdao: 0, gpt: 12, sakura: 0 },
      },
    ]);
  });

  it("批量更新章节中文标题，写入前复查版本并在成功后重读指纹", async () => {
    const fixture = create_service();
    const initial = await fixture.service.read_metadata();
    if (initial.kind !== "web") throw new Error("unexpected kind");

    const result = await fixture.service.update_chapter_titles({
      updates: [{ chapter_id: "c1", title_zh: "一 新中文" }],
      expected_revision: initial.revision,
    });

    expect(fixture.write_titles).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "web" }),
      { 一: "一 新中文" },
      undefined,
    );
    expect(result).toMatchObject({
      updated: true,
      chapters: [{ chapter_id: "c1", title_jp: "一", title_zh: "一 新中文" }],
    });
    expect(result.revision).toMatch(/^[0-9a-f]{16}$/u);
    expect(result.revision).not.toBe(initial.revision);
    expect(fixture.read_web).toHaveBeenCalledTimes(4);
  });

  it("所有目标标题都已相同时不写站点", async () => {
    const fixture = create_service();
    const initial = await fixture.service.read_metadata();

    const result = await fixture.service.update_chapter_titles({
      updates: [{ chapter_id: "c1", title_zh: "一中文" }],
      expected_revision: initial.revision,
    });

    expect(result).toMatchObject({ updated: false, unchanged: true, revision: initial.revision });
    expect(result.revision).toBe(initial.revision);
    expect(fixture.write_titles).not.toHaveBeenCalled();
    expect(fixture.read_web).toHaveBeenCalledTimes(2);
  });

  it("期望版本不一致时拒绝写入", async () => {
    const fixture = create_service();
    const initial = await fixture.service.read_metadata();

    await expect(
      fixture.service.update_chapter_titles({
        updates: [{ chapter_id: "c1", title_zh: "一 新中文" }],
        expected_revision: "0000000000000000",
      }),
    ).rejects.toMatchObject({
      code: "remote.metadata_changed",
      public_details: {
        expected_revision: "0000000000000000",
        current_revision: initial.revision,
      },
    });
    expect(fixture.write_titles).not.toHaveBeenCalled();
  });

  it("首次读取后元数据变化时在写入前拒绝", async () => {
    const fixture = create_service();
    const initial = await fixture.service.read_metadata();
    const changed = web_metadata();
    changed.toc[2] = { ...changed.toc[2]!, title_zh: "二 他人修改" };
    fixture.set_web(changed);

    await expect(
      fixture.service.update_chapter_titles({
        updates: [{ chapter_id: "c1", title_zh: "一 新中文" }],
        expected_revision: initial.revision,
      }),
    ).rejects.toMatchObject({ code: "remote.metadata_changed" });
    expect(fixture.write_titles).not.toHaveBeenCalled();
  });

  it("等待期间绑定变化时拒绝写入", async () => {
    const fixture = create_service();
    const initial = await fixture.service.read_metadata();
    fixture.read_web.mockImplementationOnce(async () => {
      fixture.set_binding({
        ...WEB_BINDING,
        novel_id: "654321",
        url: "https://n.novelia.cc/novel/kakuyomu/654321",
      });
      return web_metadata();
    });

    await expect(
      fixture.service.update_chapter_titles({
        updates: [{ chapter_id: "c1", title_zh: "一 新中文" }],
        expected_revision: initial.revision,
      }),
    ).rejects.toMatchObject({ code: "remote.binding_changed" });
    expect(fixture.write_titles).not.toHaveBeenCalled();
  });

  it("目标日文标题重复时拒绝，不猜测要改哪一项", async () => {
    const fixture = create_service();
    const duplicate = web_metadata();
    duplicate.toc = [
      { title_jp: "同名", title_zh: "甲", chapter_id: "c1", create_at: null },
      { title_jp: "同名", title_zh: "乙", chapter_id: "c2", create_at: null },
    ];
    fixture.set_web(duplicate);
    const initial = await fixture.service.read_metadata();

    await expect(
      fixture.service.update_chapter_titles({
        updates: [{ chapter_id: "c2", title_zh: "乙 新" }],
        expected_revision: initial.revision,
      }),
    ).rejects.toMatchObject({
      code: "remote.metadata_invalid",
      public_details: { reason: "duplicate_title_jp", title_jp: "同名" },
    });
    expect(fixture.write_titles).not.toHaveBeenCalled();
  });

  it("未知章节、空标题、文库来源和重复参数都有稳定错误", async () => {
    const fixture = create_service();
    const initial = await fixture.service.read_metadata();

    await expect(
      fixture.service.update_chapter_titles({
        updates: [{ chapter_id: "c9", title_zh: "新标题" }],
        expected_revision: initial.revision,
      }),
    ).rejects.toMatchObject({ code: "remote.chapter_not_found" });

    await expect(
      fixture.service.update_chapter_titles({
        updates: [{ chapter_id: "c1", title_zh: "   " }],
        expected_revision: initial.revision,
      }),
    ).rejects.toMatchObject({
      code: "remote.metadata_unsupported",
      public_details: { reason: "web_title_clear_unsupported" },
    });

    await expect(
      fixture.service.update_chapter_titles({
        updates: [
          { chapter_id: "c1", title_zh: "甲" },
          { chapter_id: "c1", title_zh: "乙" },
        ],
        expected_revision: initial.revision,
      }),
    ).rejects.toMatchObject({
      code: "request.validation_failed",
      public_details: { field: "updates", reason: "duplicate_chapter_id" },
    });

    const wenku = create_service({ binding: WENKU_BINDING });
    await expect(
      wenku.service.update_chapter_titles({
        updates: [{ chapter_id: "c1", title_zh: "新标题" }],
        expected_revision: initial.revision,
      }),
    ).rejects.toMatchObject({
      code: "remote.metadata_unsupported",
      public_details: { kind: "wenku", operation: "chapter_titles", reason: "kind_mismatch" },
    });
    expect(fixture.write_titles).not.toHaveBeenCalled();
  });

  it("写入遇到凭据拒绝时续期一次并重试", async () => {
    const fixture = create_service({ refresh_result: true });
    const initial = await fixture.service.read_metadata();
    fixture.write_titles.mockRejectedValueOnce(
      new AppError("remote.auth_rejected", {
        public_details: { status: 401, reason: "invalid_token" },
      }),
    );

    const result = await fixture.service.update_chapter_titles({
      updates: [{ chapter_id: "c1", title_zh: "一 新中文" }],
      expected_revision: initial.revision,
    });

    expect(fixture.refresh).toHaveBeenCalledWith("https://n.novelia.cc");
    expect(fixture.write_titles).toHaveBeenCalledTimes(2);
    expect(result.updated).toBe(true);
  });

  it("续期后仍被拒绝时保留凭据错误，不误报权限问题", async () => {
    const fixture = create_service({ refresh_result: true });
    const initial = await fixture.service.read_metadata();
    fixture.write_titles.mockRejectedValue(
      new AppError("remote.auth_rejected", {
        public_details: { status: 401, reason: "invalid_token" },
      }),
    );

    await expect(
      fixture.service.update_chapter_titles({
        updates: [{ chapter_id: "c1", title_zh: "一 新中文" }],
        expected_revision: initial.revision,
      }),
    ).rejects.toMatchObject({ code: "remote.auth_rejected" });
    expect(fixture.refresh).toHaveBeenCalledTimes(1);
    expect(fixture.write_titles).toHaveBeenCalledTimes(2);
  });

  it("普通远端失败不续期也不自动重试", async () => {
    const fixture = create_service({ refresh_result: true });
    const initial = await fixture.service.read_metadata();
    fixture.write_titles.mockRejectedValue(
      new AppError("remote.fetch_failed", { public_details: { status: 502 } }),
    );

    await expect(
      fixture.service.update_chapter_titles({
        updates: [{ chapter_id: "c1", title_zh: "一 新中文" }],
        expected_revision: initial.revision,
      }),
    ).rejects.toMatchObject({ code: "remote.fetch_failed" });
    expect(fixture.refresh).not.toHaveBeenCalled();
    expect(fixture.write_titles).toHaveBeenCalledTimes(1);
  });

  it("写入成功后重读失败只让 revision 缺失", async () => {
    const fixture = create_service();
    const initial = await fixture.service.read_metadata();
    fixture.read_web
      .mockResolvedValueOnce(web_metadata())
      .mockResolvedValueOnce(web_metadata())
      .mockRejectedValueOnce(new Error("重读失败"));

    const result = await fixture.service.update_chapter_titles({
      updates: [{ chapter_id: "c1", title_zh: "一 新中文" }],
      expected_revision: initial.revision,
    });

    expect(result).toMatchObject({ updated: true, revision: null });
  });

  it("取消信号在触达站点前生效", async () => {
    const fixture = create_service();
    const controller = new AbortController();
    controller.abort(new Error("提前取消"));

    await expect(fixture.service.read_metadata({}, controller.signal)).rejects.toThrow("提前取消");
    expect(fixture.read_web).not.toHaveBeenCalled();
  });

  it("移动网页目录条目后返回新顺序与重读指纹", async () => {
    const fixture = create_service();
    const initial = await fixture.service.read_metadata();

    const result = await fixture.service.update_toc_order({
      from: 1,
      to: 3,
      expected_revision: initial.revision,
    });

    expect(result).toMatchObject({ changed: true, from: 1, to: 3, total: 3 });
    expect(result.revision).toMatch(/^[0-9a-f]{16}$/u);
    expect(result.revision).not.toBe(initial.revision);
    expect(fixture.write_web).toHaveBeenCalledTimes(1);
    const written = fixture.write_web.mock.calls[0]?.[1] as RemoteWebMetadataFull;
    expect(written.toc.map((entry) => entry.title_jp)).toEqual(["分卷", "二", "一"]);
    expect(written).toMatchObject({
      title_jp: "作品",
      type: "连载中",
      total_characters: 100,
      introduction_jp: "序",
    });
    expect(written.toc).toEqual([
      { title_jp: "分卷", title_zh: null, chapter_id: null, create_at: null },
      { title_jp: "二", title_zh: "二中文", chapter_id: "c2", create_at: 1710000001 },
      { title_jp: "一", title_zh: "一中文", chapter_id: "c1", create_at: 1710000000 },
    ]);
  });

  it("目录起止位置相同时不写站点", async () => {
    const fixture = create_service();
    const initial = await fixture.service.read_metadata();

    const result = await fixture.service.update_toc_order({
      from: 2,
      to: 2,
      expected_revision: initial.revision,
    });

    expect(result).toEqual({
      changed: false,
      unchanged: true,
      from: 2,
      to: 2,
      total: 3,
      revision: initial.revision,
    });
    expect(fixture.write_web).not.toHaveBeenCalled();
  });

  it("目录位置非法或越界时拒绝移动", async () => {
    const fixture = create_service();
    const initial = await fixture.service.read_metadata();

    await expect(
      fixture.service.update_toc_order({ from: 0, to: 1, expected_revision: initial.revision }),
    ).rejects.toMatchObject({
      code: "request.validation_failed",
      public_details: { field: "from" },
    });
    await expect(
      fixture.service.update_toc_order({ from: 1, to: 4, expected_revision: initial.revision }),
    ).rejects.toMatchObject({
      code: "request.validation_failed",
      public_details: { field: "to", total: 3 },
    });
    expect(fixture.write_web).not.toHaveBeenCalled();
  });

  it("全量 PUT 必需字段缺失时拒绝，不猜默认值", async () => {
    const fixture = create_service();
    const missing_type = web_metadata();
    missing_type.type = null;
    fixture.set_web(missing_type);
    const first = await fixture.service.read_metadata();

    await expect(
      fixture.service.update_toc_order({ from: 1, to: 2, expected_revision: first.revision }),
    ).rejects.toMatchObject({
      code: "remote.metadata_invalid",
      public_details: { reason: "missing_required_field", field: "type" },
    });

    const missing_characters = web_metadata();
    missing_characters.total_characters = null;
    fixture.set_web(missing_characters);
    const second = await fixture.service.read_metadata();
    await expect(
      fixture.service.update_toc_order({ from: 1, to: 2, expected_revision: second.revision }),
    ).rejects.toMatchObject({
      code: "remote.metadata_invalid",
      public_details: { reason: "missing_required_field", field: "total_characters" },
    });
    expect(fixture.write_web).not.toHaveBeenCalled();
  });

  it("重复日文标题涉及分隔项且译文不同时拒绝重排", async () => {
    const fixture = create_service();
    const duplicate = web_metadata();
    duplicate.toc = [
      { title_jp: "同名", title_zh: "甲", chapter_id: null, create_at: null },
      { title_jp: "同名", title_zh: "乙", chapter_id: "c1", create_at: null },
      { title_jp: "二", title_zh: "二中文", chapter_id: "c2", create_at: null },
    ];
    fixture.set_web(duplicate);
    const initial = await fixture.service.read_metadata();

    await expect(
      fixture.service.update_toc_order({ from: 1, to: 3, expected_revision: initial.revision }),
    ).rejects.toMatchObject({
      code: "remote.metadata_invalid",
      public_details: { reason: "duplicate_title_jp", title_jp: "同名" },
    });
    expect(fixture.write_web).not.toHaveBeenCalled();
  });

  it("网页目录写入遇到凭据拒绝时续期一次并重试", async () => {
    const fixture = create_service({ refresh_result: true });
    const initial = await fixture.service.read_metadata();
    fixture.write_web.mockRejectedValueOnce(
      new AppError("remote.auth_rejected", {
        public_details: { status: 401, reason: "invalid_token" },
      }),
    );

    const result = await fixture.service.update_toc_order({
      from: 1,
      to: 2,
      expected_revision: initial.revision,
    });

    expect(fixture.refresh).toHaveBeenCalledWith("https://n.novelia.cc");
    expect(fixture.write_web).toHaveBeenCalledTimes(2);
    expect(result.changed).toBe(true);
  });

  it("网页全量 PUT 首次无挑战 401 直接映射为权限错误", async () => {
    const fixture = create_service({ refresh_result: true });
    const initial = await fixture.service.read_metadata();
    fixture.write_web.mockRejectedValue(
      new AppError("remote.auth_rejected", { public_details: { status: 401 } }),
    );

    await expect(
      fixture.service.update_toc_order({ from: 1, to: 2, expected_revision: initial.revision }),
    ).rejects.toMatchObject({
      code: "remote.metadata_forbidden",
      public_details: {
        origin: "https://n.novelia.cc",
        operation: "toc_order",
        status: 401,
      },
    });
    expect(fixture.refresh).not.toHaveBeenCalled();
    expect(fixture.write_web).toHaveBeenCalledOnce();
  });

  it("网页全量 PUT 续期后仍被拒绝时映射为权限错误", async () => {
    const fixture = create_service({ refresh_result: true });
    const initial = await fixture.service.read_metadata();
    fixture.write_web
      .mockRejectedValueOnce(
        new AppError("remote.auth_rejected", {
          public_details: { status: 401, reason: "invalid_token" },
        }),
      )
      .mockRejectedValueOnce(
        new AppError("remote.auth_rejected", { public_details: { status: 401 } }),
      );

    await expect(
      fixture.service.update_toc_order({ from: 1, to: 2, expected_revision: initial.revision }),
    ).rejects.toMatchObject({
      code: "remote.metadata_forbidden",
      public_details: {
        origin: "https://n.novelia.cc",
        operation: "toc_order",
        status: 401,
      },
    });
    expect(fixture.refresh).toHaveBeenCalledTimes(1);
    expect(fixture.write_web).toHaveBeenCalledTimes(2);
  });

  it("网页全量 PUT 续期失败时保留凭据错误", async () => {
    const fixture = create_service({ refresh_result: false });
    const initial = await fixture.service.read_metadata();
    fixture.write_web.mockRejectedValue(
      new AppError("remote.auth_rejected", {
        public_details: { status: 401, reason: "invalid_token" },
      }),
    );

    await expect(
      fixture.service.update_toc_order({ from: 1, to: 2, expected_revision: initial.revision }),
    ).rejects.toMatchObject({ code: "remote.auth_rejected" });
    expect(fixture.refresh).toHaveBeenCalledTimes(1);
    expect(fixture.write_web).toHaveBeenCalledTimes(1);
  });

  it("更新文库卷标题与顺序，并清空指定中文标题", async () => {
    const fixture = create_service({ binding: WENKU_BINDING });
    const initial = await fixture.service.read_metadata();

    const result = await fixture.service.update_volumes({
      volumes: [
        { asin: "B02", title: "第二卷 新", title_zh: "第二卷 中文" },
        { asin: "B01", title_zh: null },
      ],
      expected_revision: initial.revision,
    });

    expect(result).toMatchObject({
      changed: true,
      volumes: [
        { position: 1, asin: "B02", title: "第二卷 新", title_zh: "第二卷 中文" },
        { position: 2, asin: "B01", title: "第一卷", title_zh: null },
      ],
    });
    expect(result.revision).not.toBe(initial.revision);
    expect(fixture.write_wenku).toHaveBeenCalledTimes(1);
    const written = fixture.write_wenku.mock.calls[0]?.[1] as RemoteWenkuMetadataFull;
    expect(written.volumes).toEqual([
      {
        asin: "B02",
        title: "第二卷 新",
        title_zh: "第二卷 中文",
        cover: "https://example.com/v2",
        cover_hires: null,
        publisher: null,
        imprint: null,
        publish_at: null,
      },
      {
        asin: "B01",
        title: "第一卷",
        title_zh: null,
        cover: "https://example.com/v1",
        cover_hires: "https://example.com/v1h",
        publisher: "出版社",
        imprint: "文库",
        publish_at: 1710000000,
      },
    ]);
    expect(written).toMatchObject({
      title: "文库作品",
      title_zh: "文库中文",
      cover: "https://example.com/cover",
      authors: ["作者"],
      artists: ["插画"],
      level: "一般向",
      introduction: "简介",
      keywords: ["奇幻"],
    });
  });

  it("文库卷未变化时不写站点", async () => {
    const fixture = create_service({ binding: WENKU_BINDING });
    const initial = await fixture.service.read_metadata();

    const result = await fixture.service.update_volumes({
      volumes: [{ asin: "B01" }, { asin: "B02" }],
      expected_revision: initial.revision,
    });

    expect(result).toMatchObject({ changed: false, unchanged: true, revision: initial.revision });
    expect(fixture.write_wenku).not.toHaveBeenCalled();
  });

  it("文库卷遗漏、未知、重复或缺少封面时拒绝写入", async () => {
    const fixture = create_service({ binding: WENKU_BINDING });
    const initial = await fixture.service.read_metadata();

    await expect(
      fixture.service.update_volumes({
        volumes: [{ asin: "B01" }],
        expected_revision: initial.revision,
      }),
    ).rejects.toMatchObject({
      code: "remote.metadata_invalid",
      public_details: { reason: "missing_volume", asin: "B02" },
    });

    await expect(
      fixture.service.update_volumes({
        volumes: [{ asin: "B01" }, { asin: "B99" }],
        expected_revision: initial.revision,
      }),
    ).rejects.toMatchObject({
      code: "remote.metadata_invalid",
      public_details: { reason: "unknown_volume", asin: "B99" },
    });

    await expect(
      fixture.service.update_volumes({
        volumes: [{ asin: "B01" }, { asin: "B01" }, { asin: "B02" }],
        expected_revision: initial.revision,
      }),
    ).rejects.toMatchObject({
      code: "remote.metadata_invalid",
      public_details: { reason: "duplicate_volume", asin: "B01" },
    });

    const no_cover = wenku_metadata();
    no_cover.volumes[0] = { ...no_cover.volumes[0]!, cover: null };
    fixture.set_wenku(no_cover);
    const next = await fixture.service.read_metadata();
    await expect(
      fixture.service.update_volumes({
        volumes: [{ asin: "B01" }, { asin: "B02" }],
        expected_revision: next.revision,
      }),
    ).rejects.toMatchObject({
      code: "remote.metadata_invalid",
      public_details: { reason: "missing_cover", asin: "B01" },
    });
    expect(fixture.write_wenku).not.toHaveBeenCalled();
  });

  it("文库卷标题或中文标题为空时拒绝请求", async () => {
    const fixture = create_service({ binding: WENKU_BINDING });
    const initial = await fixture.service.read_metadata();

    await expect(
      fixture.service.update_volumes({
        volumes: [{ asin: "B01", title: "  " }, { asin: "B02" }],
        expected_revision: initial.revision,
      }),
    ).rejects.toMatchObject({
      code: "request.validation_failed",
      public_details: { field: "volumes", index: 0, reason: "invalid_title" },
    });

    await expect(
      fixture.service.update_volumes({
        volumes: [{ asin: "B01", title_zh: "" }, { asin: "B02" }],
        expected_revision: initial.revision,
      }),
    ).rejects.toMatchObject({
      code: "request.validation_failed",
      public_details: { field: "volumes", index: 0, reason: "invalid_title_zh" },
    });
    expect(fixture.write_wenku).not.toHaveBeenCalled();
  });

  it("文库全量 PUT 的权限拒绝不触发续期或重放", async () => {
    const fixture = create_service({ binding: WENKU_BINDING, refresh_result: true });
    const initial = await fixture.service.read_metadata();
    fixture.write_wenku.mockRejectedValue(
      new AppError("remote.auth_rejected", { public_details: { status: 403 } }),
    );

    await expect(
      fixture.service.update_volumes({
        volumes: [{ asin: "B02" }, { asin: "B01", title: "第一卷 新" }],
        expected_revision: initial.revision,
      }),
    ).rejects.toMatchObject({
      code: "remote.metadata_forbidden",
      public_details: {
        origin: "https://n.novelia.cc",
        operation: "volumes",
        status: 403,
      },
    });
    expect(fixture.refresh).not.toHaveBeenCalled();
    expect(fixture.write_wenku).toHaveBeenCalledOnce();
  });

  it("工具与来源类型不匹配时返回 metadata_unsupported", async () => {
    const web = create_service();
    await expect(
      web.service.update_volumes({
        volumes: [{ asin: "B01" }],
        expected_revision: "r1",
      }),
    ).rejects.toMatchObject({
      code: "remote.metadata_unsupported",
      public_details: { kind: "web", operation: "volumes", reason: "kind_mismatch" },
    });

    const wenku = create_service({ binding: WENKU_BINDING });
    await expect(
      wenku.service.update_toc_order({ from: 1, to: 2, expected_revision: "r1" }),
    ).rejects.toMatchObject({
      code: "remote.metadata_unsupported",
      public_details: { kind: "wenku", operation: "toc_order", reason: "kind_mismatch" },
    });
  });
});
