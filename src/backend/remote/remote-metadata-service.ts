import { AppError } from "../../shared/error/app-error";
import { call_with_credential_refresh } from "./credential-refresh";
import type {
  NoveliaClient,
  RemoteWebMetadataFull,
  RemoteWebTocEntry,
  RemoteWenkuMetadataFull,
  RemoteWenkuVolumeMetadata,
} from "./novelia-client";
import { parse_novel_ref, sha256_text, type RemoteNovelRef } from "./novelia-source";
import type { NovelSourceService } from "./novel-source-service";
import { same_remote_source_identity, type RemoteSourceBinding } from "./remote-source";

const METADATA_DEFAULT_LIMIT = 100;
const METADATA_MAX_LIMIT = 200;
const MAX_TITLE_UPDATES = 200;
const REVISION_LENGTH = 16;
/** 站点全量 PUT 只接受这三个类型；GET 允许为 null，不能安全重建请求体。 */
const WEB_NOVEL_TYPES = new Set(["连载中", "已完结", "短篇"]);

export interface RemoteMetadataReadRequest {
  offset?: number;
  limit?: number;
}

export interface RemoteChapterTitleUpdate {
  chapter_id: string;
  title_zh: string;
}

export interface RemoteChapterTitlesUpdateRequest {
  updates: RemoteChapterTitleUpdate[];
  expected_revision: string;
}

export type RemoteWebMetadataNovel = {
  title_jp: string;
  title_zh: string | null;
  type: string | null;
  total_characters: number | null;
  chapter_count: number;
  separator_count: number;
};

export type RemoteWenkuMetadataNovel = {
  title_jp: string;
  title_zh: string;
  level: string;
  volume_count: number;
  volume_file_count: number;
};

export type RemoteMetadataTocEntry = {
  position: number;
  title_jp: string;
  title_zh: string | null;
  chapter_id: string | null;
  create_at: number | null;
};

export type RemoteMetadataTocPage = {
  total: number;
  offset: number;
  limit: number;
  entries: RemoteMetadataTocEntry[];
  next_offset: number | null;
  truncated: boolean;
};

export type RemoteMetadataVolumeEntry = {
  position: number;
  asin: string;
  title: string;
  title_zh: string | null;
  cover: string | null;
  cover_hires: string | null;
  publisher: string | null;
  imprint: string | null;
  publish_at: number | null;
};

export type RemoteMetadataVolumeFile = {
  volume_id: string;
  total: number;
  translated: {
    baidu: number;
    youdao: number;
    gpt: number;
    sakura: number;
  };
};

export type RemoteMetadataReadResult =
  | {
      origin: string;
      host: string;
      kind: "web";
      revision: string;
      novel: RemoteWebMetadataNovel;
      toc: RemoteMetadataTocPage;
      volumes: null;
      volume_files: null;
    }
  | {
      origin: string;
      host: string;
      kind: "wenku";
      revision: string;
      novel: RemoteWenkuMetadataNovel;
      toc: null;
      volumes: RemoteMetadataVolumeEntry[];
      volume_files: RemoteMetadataVolumeFile[];
    };

export type RemoteChapterTitlesUpdateResult = {
  updated: boolean;
  unchanged?: true;
  revision: string | null;
  chapters: Array<{
    chapter_id: string;
    title_jp: string;
    title_zh: string;
  }>;
};

export interface RemoteTocOrderUpdateRequest {
  from: number;
  to: number;
  expected_revision: string;
}

export type RemoteTocOrderUpdateResult = {
  changed: boolean;
  unchanged?: true;
  from: number;
  to: number;
  total: number;
  revision: string | null;
};

/** 卷更新只描述可编辑字段；省略表示保留原值，`title_zh: null` 表示清空。 */
export interface RemoteVolumeUpdate {
  asin: string;
  title?: string;
  title_zh?: string | null;
}

export interface RemoteVolumesUpdateRequest {
  volumes: RemoteVolumeUpdate[];
  expected_revision: string;
}

export type RemoteVolumesUpdateResult = {
  changed: boolean;
  unchanged?: true;
  revision: string | null;
  volumes: Array<{
    position: number;
    asin: string;
    title: string;
    title_zh: string | null;
  }>;
};

export interface RemoteMetadataServiceOptions {
  sources: Pick<NovelSourceService, "read_bound_source">;
  client: NoveliaClient;
  /** 站点拒绝凭据时触发登录链路的 token 续期；CLI 缺席。 */
  refresh_credentials?: ((origin: string) => Promise<boolean>) | undefined;
}

interface ResolvedTitleUpdate {
  chapter_id: string;
  title_jp: string;
  title_zh: string;
  current_title_zh: string | null;
}

interface NormalizedVolumeUpdate {
  asin: string;
  title: string | undefined;
  title_zh: string | null | undefined;
}

interface ResolvedVolumeUpdate {
  volume: RemoteWenkuVolumeMetadata;
  title: string;
  title_zh: string | null;
}

/**
 * 读取绑定作品的完整站点元数据，并按版本校验写入网页章节中文标题。
 * 本站点没有服务端版本接口，`revision` 是客户端指纹，只能缩小读写之间的并发窗口。
 */
export class RemoteMetadataService {
  private readonly sources: RemoteMetadataServiceOptions["sources"];
  private readonly client: NoveliaClient;
  private readonly refresh_credentials: ((origin: string) => Promise<boolean>) | null;

  public constructor(options: RemoteMetadataServiceOptions) {
    this.sources = options.sources;
    this.client = options.client;
    this.refresh_credentials = options.refresh_credentials ?? null;
  }

  /** 读取完整目录或卷元数据；网页目录的分隔项与绝对位置不会被过滤。 */
  public async read_metadata(
    request: RemoteMetadataReadRequest = {},
    signal?: AbortSignal,
  ): Promise<RemoteMetadataReadResult> {
    signal?.throwIfAborted();
    const binding = await this.require_binding();
    const ref = parse_novel_ref(binding.url);
    const page = normalize_page(request);
    if (ref.kind === "web") {
      const metadata = await this.read_web_metadata(ref, signal);
      return build_web_read_result(ref, metadata, page);
    }
    const metadata = await this.read_wenku_metadata(ref, signal);
    return build_wenku_read_result(ref, metadata, page);
  }

  /**
   * 批量替换网页章节中文标题。站点按日文标题更新，重复标题无法只改其中一项；
   * 写入前会重新读取绑定与元数据，避免覆盖等待期间的其他修改。
   */
  public async update_chapter_titles(
    request: RemoteChapterTitlesUpdateRequest,
    signal?: AbortSignal,
  ): Promise<RemoteChapterTitlesUpdateResult> {
    signal?.throwIfAborted();
    const updates = normalize_title_updates(request.updates);
    const expected_revision = normalize_expected_revision(request.expected_revision);
    const binding = await this.require_binding();
    const ref = parse_novel_ref(binding.url);
    if (ref.kind !== "web") {
      throw new AppError("remote.metadata_unsupported", {
        public_details: { kind: ref.kind, operation: "chapter_titles", reason: "kind_mismatch" },
      });
    }
    assert_titles_not_empty(updates);

    const metadata = await this.read_web_metadata(ref, signal);
    const revision = revision_of_web(metadata);
    assert_expected_revision(expected_revision, revision);
    const resolved = resolve_title_updates(metadata.toc, updates);
    const chapters = resolved.map(to_title_update_result);
    if (resolved.every((update) => update.current_title_zh === update.title_zh)) {
      return { updated: false, unchanged: true, revision, chapters };
    }

    // 等待期间换源或元数据变化都拒绝写入，避免把标题提交到旧作品或覆盖他人修改。
    await this.assert_binding_unchanged(binding);
    const latest = await this.read_web_metadata(ref, signal);
    const latest_revision = revision_of_web(latest);
    assert_expected_revision(expected_revision, latest_revision);
    const latest_resolved = resolve_title_updates(latest.toc, updates);
    const latest_chapters = latest_resolved.map(to_title_update_result);
    const changes = latest_resolved.filter((update) => update.current_title_zh !== update.title_zh);
    if (changes.length === 0) {
      return {
        updated: false,
        unchanged: true,
        revision: latest_revision,
        chapters: latest_chapters,
      };
    }

    const toc = Object.fromEntries(changes.map((update) => [update.title_jp, update.title_zh]));
    await call_with_credential_refresh(this.refresh_credentials, ref.origin, () =>
      this.client.write_web_chapter_titles(ref, toc, signal),
    );
    return {
      updated: true,
      revision: await this.read_web_revision_after_write(ref, signal),
      chapters: latest_chapters,
    };
  }

  /**
   * 移动完整网页目录中的一个条目。站点只接受全量 PUT，因此会重建整份目录，
   * 并在写入前拒绝站点按 `titleJp` 合并后可能塌缩译文的重复标题。
   */
  public async update_toc_order(
    request: RemoteTocOrderUpdateRequest,
    signal?: AbortSignal,
  ): Promise<RemoteTocOrderUpdateResult> {
    signal?.throwIfAborted();
    const from = normalize_toc_position(request.from, "from");
    const to = normalize_toc_position(request.to, "to");
    const expected_revision = normalize_expected_revision(request.expected_revision);
    const binding = await this.require_binding();
    const ref = parse_novel_ref(binding.url);
    if (ref.kind !== "web") {
      throw new AppError("remote.metadata_unsupported", {
        public_details: { kind: ref.kind, operation: "toc_order", reason: "kind_mismatch" },
      });
    }

    const metadata = await this.read_web_metadata(ref, signal);
    const revision = revision_of_web(metadata);
    assert_expected_revision(expected_revision, revision);
    assert_web_metadata_writable(metadata);
    assert_toc_position_in_range(from, metadata.toc.length, "from");
    assert_toc_position_in_range(to, metadata.toc.length, "to");
    assert_no_collapsing_titles(metadata.toc);
    if (from === to) {
      return {
        changed: false,
        unchanged: true,
        from,
        to,
        total: metadata.toc.length,
        revision,
      };
    }

    // 等待期间换源或元数据变化都拒绝写入；全量 PUT 会覆盖目录，必须尽量缩小窗口。
    await this.assert_binding_unchanged(binding);
    const latest = await this.read_web_metadata(ref, signal);
    const latest_revision = revision_of_web(latest);
    assert_expected_revision(expected_revision, latest_revision);
    assert_web_metadata_writable(latest);
    assert_toc_position_in_range(from, latest.toc.length, "from");
    assert_toc_position_in_range(to, latest.toc.length, "to");
    assert_no_collapsing_titles(latest.toc);

    const moved = { ...latest, toc: move_toc_entry(latest.toc, from, to) };
    await this.write_full_metadata_with_auth(ref, "toc_order", () =>
      this.client.write_web_metadata(ref, moved, signal),
    );
    return {
      changed: true,
      from,
      to,
      total: moved.toc.length,
      revision: await this.read_web_revision_after_write(ref, signal),
    };
  }

  /**
   * 更新文库卷标题、中文标题与顺序。请求体必须覆盖全部现有 `asin`；
   * 站点把缺少 `asin` 视为删卷并要求管理员，这里在本地先拒绝。
   */
  public async update_volumes(
    request: RemoteVolumesUpdateRequest,
    signal?: AbortSignal,
  ): Promise<RemoteVolumesUpdateResult> {
    signal?.throwIfAborted();
    const updates = normalize_volume_updates(request.volumes);
    const expected_revision = normalize_expected_revision(request.expected_revision);
    const binding = await this.require_binding();
    const ref = parse_novel_ref(binding.url);
    if (ref.kind !== "wenku") {
      throw new AppError("remote.metadata_unsupported", {
        public_details: { kind: ref.kind, operation: "volumes", reason: "kind_mismatch" },
      });
    }

    const metadata = await this.read_wenku_metadata(ref, signal);
    const revision = revision_of_wenku(metadata);
    assert_expected_revision(expected_revision, revision);
    const resolved = resolve_volume_updates(metadata.volumes, updates);
    if (!volumes_changed(metadata.volumes, resolved)) {
      return {
        changed: false,
        unchanged: true,
        revision,
        volumes: to_volume_update_result(resolved),
      };
    }

    await this.assert_binding_unchanged(binding);
    const latest = await this.read_wenku_metadata(ref, signal);
    const latest_revision = revision_of_wenku(latest);
    assert_expected_revision(expected_revision, latest_revision);
    const latest_resolved = resolve_volume_updates(latest.volumes, updates);
    if (!volumes_changed(latest.volumes, latest_resolved)) {
      return {
        changed: false,
        unchanged: true,
        revision: latest_revision,
        volumes: to_volume_update_result(latest_resolved),
      };
    }

    const updated: RemoteWenkuMetadataFull = {
      ...latest,
      volumes: latest_resolved.map((entry) => ({
        ...entry.volume,
        title: entry.title,
        title_zh: entry.title_zh,
      })),
    };
    await this.write_full_metadata_with_auth(ref, "volumes", () =>
      this.client.write_wenku_metadata(ref, updated, signal),
    );
    return {
      changed: true,
      revision: await this.read_wenku_revision_after_write(ref, signal),
      volumes: to_volume_update_result(latest_resolved),
    };
  }

  private async read_web_metadata(
    ref: RemoteNovelRef,
    signal?: AbortSignal,
  ): Promise<RemoteWebMetadataFull> {
    return await call_with_credential_refresh(this.refresh_credentials, ref.origin, () =>
      this.client.read_web_metadata_full(ref, signal),
    );
  }

  private async read_wenku_metadata(
    ref: RemoteNovelRef,
    signal?: AbortSignal,
  ): Promise<RemoteWenkuMetadataFull> {
    return await call_with_credential_refresh(this.refresh_credentials, ref.origin, () =>
      this.client.read_wenku_metadata_full(ref, signal),
    );
  }

  /** 写入已成功；重读失败只让返回的 `revision` 缺失，不把成功回报成失败。 */
  private async read_web_revision_after_write(
    ref: RemoteNovelRef,
    signal?: AbortSignal,
  ): Promise<string | null> {
    try {
      return revision_of_web(await this.read_web_metadata(ref, signal));
    } catch {
      if (signal?.aborted === true) throw signal.reason;
      return null;
    }
  }

  private async read_wenku_revision_after_write(
    ref: RemoteNovelRef,
    signal?: AbortSignal,
  ): Promise<string | null> {
    try {
      return revision_of_wenku(await this.read_wenku_metadata(ref, signal));
    } catch {
      if (signal?.aborted === true) throw signal.reason;
      return null;
    }
  }

  /**
   * 全量 PUT 的权限与登录都归一为 401/403。续期成功但重试仍被拒绝时，
   * 说明账号没有 Member 权限或未满 30 天，映射为 `remote.metadata_forbidden`；
   * 续期不可用或失败时保留凭据错误，不把登录问题伪装成权限问题。
   */
  private async write_full_metadata_with_auth(
    ref: RemoteNovelRef,
    operation: "toc_order" | "volumes",
    write: () => Promise<void>,
  ): Promise<void> {
    try {
      await write();
      return;
    } catch (error) {
      if (!(error instanceof AppError) || error.code !== "remote.auth_rejected") throw error;
      if (this.refresh_credentials === null) throw error;
      const refreshed = await this.refresh_credentials(ref.origin).catch(() => false);
      if (!refreshed) throw error;
      try {
        await write();
        return;
      } catch (retry_error) {
        if (retry_error instanceof AppError && retry_error.code === "remote.auth_rejected") {
          const status = retry_error.public_details.status;
          throw new AppError("remote.metadata_forbidden", {
            cause: retry_error,
            public_details: {
              origin: ref.origin,
              operation,
              status: typeof status === "number" ? status : 401,
            },
          });
        }
        throw retry_error;
      }
    }
  }

  private async require_binding(): Promise<RemoteSourceBinding> {
    const snapshot = await this.sources.read_bound_source();
    if (snapshot.binding === null) throw new AppError("remote.source_not_bound");
    return snapshot.binding;
  }

  private async assert_binding_unchanged(binding: RemoteSourceBinding): Promise<void> {
    const latest = await this.require_binding();
    if (same_remote_source_identity(binding, latest)) return;
    throw new AppError("remote.binding_changed", {
      public_details: { previous_url: binding.url, current_url: latest.url },
    });
  }
}

function normalize_page(request: RemoteMetadataReadRequest): { offset: number; limit: number } {
  const offset =
    Number.isSafeInteger(request.offset) && (request.offset ?? 0) >= 0 ? (request.offset ?? 0) : 0;
  const limit = Number.isSafeInteger(request.limit)
    ? Math.min(Math.max(request.limit ?? METADATA_DEFAULT_LIMIT, 1), METADATA_MAX_LIMIT)
    : METADATA_DEFAULT_LIMIT;
  return { offset, limit };
}

function normalize_title_updates(updates: RemoteChapterTitleUpdate[]): RemoteChapterTitleUpdate[] {
  if (!Array.isArray(updates) || updates.length === 0 || updates.length > MAX_TITLE_UPDATES) {
    throw new AppError("request.validation_failed", {
      public_details: { field: "updates", limit: MAX_TITLE_UPDATES },
    });
  }
  const seen = new Set<string>();
  return updates.map((update, index) => {
    const chapter_id = typeof update.chapter_id === "string" ? update.chapter_id.trim() : "";
    if (chapter_id === "") {
      throw new AppError("request.validation_failed", {
        public_details: { field: "updates", index, reason: "empty_chapter_id" },
      });
    }
    if (seen.has(chapter_id)) {
      throw new AppError("request.validation_failed", {
        public_details: { field: "updates", index, reason: "duplicate_chapter_id" },
      });
    }
    seen.add(chapter_id);
    if (typeof update.title_zh !== "string") {
      throw new AppError("request.validation_failed", {
        public_details: { field: "updates", index, reason: "invalid_title_zh" },
      });
    }
    return { chapter_id, title_zh: update.title_zh };
  });
}

function normalize_toc_position(value: number, field: "from" | "to"): number {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new AppError("request.validation_failed", {
      public_details: { field },
    });
  }
  return value;
}

function assert_toc_position_in_range(position: number, total: number, field: "from" | "to"): void {
  if (position <= total) return;
  throw new AppError("request.validation_failed", {
    public_details: { field, total },
  });
}

function invalid_metadata(reason: string, details: Record<string, string> = {}): AppError {
  return new AppError("remote.metadata_invalid", {
    public_details: { reason, ...details },
  });
}

/** 全量 PUT 要求这些顶层字段可重建；GET 允许为 null 的字段不能猜默认值。 */
function assert_web_metadata_writable(metadata: RemoteWebMetadataFull): void {
  if (metadata.title_jp.trim() === "") {
    throw invalid_metadata("missing_required_field", { field: "title_jp" });
  }
  if (metadata.type === null || !WEB_NOVEL_TYPES.has(metadata.type)) {
    throw invalid_metadata("missing_required_field", { field: "type" });
  }
  if (
    metadata.total_characters === null ||
    !Number.isSafeInteger(metadata.total_characters) ||
    metadata.total_characters < 0
  ) {
    throw invalid_metadata("missing_required_field", { field: "total_characters" });
  }
  if (!Array.isArray(metadata.authors)) {
    throw invalid_metadata("missing_required_field", { field: "authors" });
  }
  if (!Array.isArray(metadata.attentions)) {
    throw invalid_metadata("missing_required_field", { field: "attentions" });
  }
  if (!Array.isArray(metadata.keywords)) {
    throw invalid_metadata("missing_required_field", { field: "keywords" });
  }
  if (metadata.toc.some((entry) => entry.title_jp.trim() === "")) {
    throw invalid_metadata("missing_required_field", { field: "toc" });
  }
}

/**
 * 站点按 `titleJp` 预合并中文标题。重复标题若涉及分隔项且译文不同，
 * 全量 PUT 后可能塌缩成同一译文，因此写入前直接拒绝。
 */
function assert_no_collapsing_titles(toc: readonly RemoteWebTocEntry[]): void {
  const groups = new Map<string, RemoteWebTocEntry[]>();
  for (const entry of toc) {
    const group = groups.get(entry.title_jp);
    if (group === undefined) groups.set(entry.title_jp, [entry]);
    else group.push(entry);
  }
  for (const [title_jp, entries] of groups) {
    if (entries.length < 2) continue;
    if (!entries.some((entry) => entry.chapter_id === null)) continue;
    if (new Set(entries.map((entry) => entry.title_zh)).size <= 1) continue;
    throw new AppError("remote.metadata_invalid", {
      public_details: { reason: "duplicate_title_jp", title_jp },
    });
  }
}

function move_toc_entry(
  toc: readonly RemoteWebTocEntry[],
  from: number,
  to: number,
): RemoteWebTocEntry[] {
  const next = [...toc];
  const [entry] = next.splice(from - 1, 1);
  next.splice(to - 1, 0, entry!);
  return next;
}

function normalize_volume_updates(updates: RemoteVolumeUpdate[]): NormalizedVolumeUpdate[] {
  if (!Array.isArray(updates)) {
    throw new AppError("request.validation_failed", {
      public_details: { field: "volumes" },
    });
  }
  return updates.map((update, index) => {
    if (typeof update !== "object" || update === null) {
      throw new AppError("request.validation_failed", {
        public_details: { field: "volumes", index, reason: "invalid_volume" },
      });
    }
    const asin = typeof update.asin === "string" ? update.asin.trim() : "";
    if (asin === "") {
      throw new AppError("request.validation_failed", {
        public_details: { field: "volumes", index, reason: "empty_asin" },
      });
    }
    const title = update.title;
    if (title !== undefined && (typeof title !== "string" || title.trim() === "")) {
      throw new AppError("request.validation_failed", {
        public_details: { field: "volumes", index, reason: "invalid_title" },
      });
    }
    const title_zh = update.title_zh;
    if (
      title_zh !== undefined &&
      title_zh !== null &&
      (typeof title_zh !== "string" || title_zh.trim() === "")
    ) {
      throw new AppError("request.validation_failed", {
        public_details: { field: "volumes", index, reason: "invalid_title_zh" },
      });
    }
    return { asin, title, title_zh };
  });
}

/** 全量 PUT 会发送全部卷；遗漏、未知或重复 `asin` 都在本地拒绝，不依赖站点管理员判定。 */
function resolve_volume_updates(
  current: readonly RemoteWenkuVolumeMetadata[],
  updates: readonly NormalizedVolumeUpdate[],
): ResolvedVolumeUpdate[] {
  const by_asin = new Map<string, RemoteWenkuVolumeMetadata>();
  for (const volume of current) {
    if (by_asin.has(volume.asin)) {
      throw invalid_metadata("duplicate_volume", { asin: volume.asin });
    }
    by_asin.set(volume.asin, volume);
  }
  const requested = new Set<string>();
  for (const update of updates) {
    if (requested.has(update.asin)) {
      throw invalid_metadata("duplicate_volume", { asin: update.asin });
    }
    requested.add(update.asin);
  }
  for (const update of updates) {
    if (!by_asin.has(update.asin)) {
      throw invalid_metadata("unknown_volume", { asin: update.asin });
    }
  }
  for (const volume of current) {
    if (!requested.has(volume.asin)) {
      throw invalid_metadata("missing_volume", { asin: volume.asin });
    }
  }
  for (const volume of current) {
    if (volume.cover === null || volume.cover.trim() === "") {
      throw invalid_metadata("missing_cover", { asin: volume.asin });
    }
  }
  return updates.map((update) => {
    const volume = by_asin.get(update.asin)!;
    return {
      volume,
      title: update.title ?? volume.title,
      title_zh: update.title_zh === undefined ? volume.title_zh : update.title_zh,
    };
  });
}

function volumes_changed(
  current: readonly RemoteWenkuVolumeMetadata[],
  resolved: readonly ResolvedVolumeUpdate[],
): boolean {
  if (current.length !== resolved.length) return true;
  return resolved.some((entry, index) => {
    const existing = current[index]!;
    return (
      existing.asin !== entry.volume.asin ||
      existing.title !== entry.title ||
      existing.title_zh !== entry.title_zh
    );
  });
}

function to_volume_update_result(resolved: readonly ResolvedVolumeUpdate[]): Array<{
  position: number;
  asin: string;
  title: string;
  title_zh: string | null;
}> {
  return resolved.map((entry, index) => ({
    position: index + 1,
    asin: entry.volume.asin,
    title: entry.title,
    title_zh: entry.title_zh,
  }));
}

function normalize_expected_revision(expected: string): string {
  const revision = typeof expected === "string" ? expected.trim() : "";
  if (revision === "") {
    throw new AppError("request.validation_failed", {
      public_details: { field: "expected_revision" },
    });
  }
  return revision;
}

/** 站点没有清空章节中文标题的接口；空值不当作一次普通更新。 */
function assert_titles_not_empty(updates: readonly RemoteChapterTitleUpdate[]): void {
  const empty = updates.find((update) => update.title_zh.trim() === "");
  if (empty === undefined) return;
  throw new AppError("remote.metadata_unsupported", {
    public_details: {
      kind: "web",
      operation: "chapter_titles",
      reason: "web_title_clear_unsupported",
      chapter_id: empty.chapter_id,
    },
  });
}

function resolve_title_updates(
  toc: readonly RemoteWebTocEntry[],
  updates: readonly RemoteChapterTitleUpdate[],
): ResolvedTitleUpdate[] {
  const title_counts = new Map<string, number>();
  for (const entry of toc) {
    title_counts.set(entry.title_jp, (title_counts.get(entry.title_jp) ?? 0) + 1);
  }
  return updates.map((update) => {
    const matches = toc.filter((entry) => entry.chapter_id === update.chapter_id);
    if (matches.length === 0) {
      throw new AppError("remote.chapter_not_found", {
        public_details: { chapter_id: update.chapter_id },
      });
    }
    const titles = new Set(matches.map((entry) => entry.title_jp));
    if (titles.size !== 1) {
      throw new AppError("remote.metadata_invalid", {
        public_details: { reason: "duplicate_chapter_id", chapter_id: update.chapter_id },
      });
    }
    const entry = matches[0]!;
    const title_jp = entry.title_jp;
    if ((title_counts.get(title_jp) ?? 0) > 1) {
      throw new AppError("remote.metadata_invalid", {
        public_details: { reason: "duplicate_title_jp", title_jp },
      });
    }
    return {
      chapter_id: update.chapter_id,
      title_jp,
      title_zh: update.title_zh,
      current_title_zh: entry.title_zh,
    };
  });
}

function to_title_update_result(update: ResolvedTitleUpdate): {
  chapter_id: string;
  title_jp: string;
  title_zh: string;
} {
  return {
    chapter_id: update.chapter_id,
    title_jp: update.title_jp,
    title_zh: update.title_zh,
  };
}

function assert_expected_revision(expected: string, current: string): void {
  if (expected === current) return;
  throw new AppError("remote.metadata_changed", {
    public_details: { expected_revision: expected, current_revision: current },
  });
}

function build_web_read_result(
  ref: RemoteNovelRef,
  metadata: RemoteWebMetadataFull,
  page: { offset: number; limit: number },
): RemoteMetadataReadResult {
  const offset = Math.min(page.offset, metadata.toc.length);
  const entries = metadata.toc.slice(offset, offset + page.limit).map((entry, index) => ({
    position: offset + index + 1,
    title_jp: entry.title_jp,
    title_zh: entry.title_zh,
    chapter_id: entry.chapter_id,
    create_at: entry.create_at,
  }));
  const next_offset =
    offset + entries.length < metadata.toc.length ? offset + entries.length : null;
  const chapter_count = metadata.toc.filter((entry) => entry.chapter_id !== null).length;
  return {
    origin: ref.origin,
    host: ref.host,
    kind: "web",
    revision: revision_of_web(metadata),
    novel: {
      title_jp: metadata.title_jp,
      title_zh: metadata.title_zh,
      type: metadata.type,
      total_characters: metadata.total_characters,
      chapter_count,
      separator_count: metadata.toc.length - chapter_count,
    },
    toc: {
      total: metadata.toc.length,
      offset,
      limit: page.limit,
      entries,
      next_offset,
      truncated: next_offset !== null,
    },
    volumes: null,
    volume_files: null,
  };
}

function build_wenku_read_result(
  ref: RemoteNovelRef,
  metadata: RemoteWenkuMetadataFull,
  page: { offset: number; limit: number },
): RemoteMetadataReadResult {
  const offset = Math.min(page.offset, metadata.volumes.length);
  const volumes = metadata.volumes.slice(offset, offset + page.limit).map((volume, index) => ({
    position: offset + index + 1,
    asin: volume.asin,
    title: volume.title,
    title_zh: volume.title_zh,
    cover: volume.cover,
    cover_hires: volume.cover_hires,
    publisher: volume.publisher,
    imprint: volume.imprint,
    publish_at: volume.publish_at,
  }));
  return {
    origin: ref.origin,
    host: ref.host,
    kind: "wenku",
    revision: revision_of_wenku(metadata),
    novel: {
      title_jp: metadata.title,
      title_zh: metadata.title_zh,
      level: metadata.level,
      volume_count: metadata.volumes.length,
      volume_file_count: metadata.volume_files.length,
    },
    toc: null,
    volumes,
    volume_files: metadata.volume_files.map((file) => ({
      volume_id: file.volume_id,
      total: file.total,
      translated: {
        baidu: file.baidu,
        youdao: file.youdao,
        gpt: file.gpt,
        sakura: file.sakura,
      },
    })),
  };
}

/** 指纹覆盖会被写入或全量覆盖的字段；计数、派生字段与阅读状态不参与。 */
function revision_of_web(metadata: RemoteWebMetadataFull): string {
  return fingerprint({
    title_jp: metadata.title_jp,
    title_zh: metadata.title_zh,
    authors: metadata.authors.map((author) => ({ name: author.name, link: author.link })),
    type: metadata.type,
    attentions: metadata.attentions,
    keywords: metadata.keywords,
    points: metadata.points,
    total_characters: metadata.total_characters,
    introduction_jp: metadata.introduction_jp,
    introduction_zh: metadata.introduction_zh,
    toc: metadata.toc.map((entry) => ({
      title_jp: entry.title_jp,
      title_zh: entry.title_zh,
      chapter_id: entry.chapter_id,
      create_at: entry.create_at,
    })),
  });
}

function revision_of_wenku(metadata: RemoteWenkuMetadataFull): string {
  return fingerprint({
    title: metadata.title,
    title_zh: metadata.title_zh,
    cover: metadata.cover,
    authors: metadata.authors,
    artists: metadata.artists,
    level: metadata.level,
    introduction: metadata.introduction,
    keywords: metadata.keywords,
    volumes: metadata.volumes.map((volume) => ({
      asin: volume.asin,
      title: volume.title,
      title_zh: volume.title_zh,
      cover: volume.cover,
      cover_hires: volume.cover_hires,
      publisher: volume.publisher,
      imprint: volume.imprint,
      publish_at: volume.publish_at,
    })),
  });
}

function fingerprint(value: unknown): string {
  return sha256_text(JSON.stringify(value)).slice(0, REVISION_LENGTH);
}
