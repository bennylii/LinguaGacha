import path from "node:path";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";

import type { PDFDocumentRecord } from "../../shared/pdf";
import { AppError, is_app_error } from "../../shared/error";
import type { QualitySnapshot } from "../../shared/quality/quality-rule-state";
import type { TextProcessingConfig } from "../../shared/text/text-processing";
import {
  build_proofreading_page_row_id,
  create_empty_proofreading_filter_options,
  proofreading_page_status,
  type ProofreadingClientItem,
  type ProofreadingContextItem,
  type ProofreadingEvaluatedRecord,
  type ProofreadingFile,
  type ProofreadingFilterOptions,
  type ProofreadingFilterPanelState,
  type ProofreadingItemRecord,
  type ProofreadingItemText,
  type ProofreadingListView,
  type ProofreadingPageSummary,
  type ProofreadingRow,
  type ProofreadingTextSource,
  type ProofreadingWarningSummary,
} from "../../shared/proofreading/proofreading-types";
import {
  create_proofreading_client_item,
  build_proofreading_visible_items,
} from "../../shared/proofreading/list";
import {
  createProofreadingEvaluator,
  create_proofreading_evaluated_record,
  type ProofreadingContextQuery,
  type ProofreadingDeltaInput,
  type ProofreadingEvaluatedSlice,
  type ProofreadingFilterPanelQuery,
  type ProofreadingItemsByRowIdsQuery,
  type ProofreadingListViewQuery,
  type ProofreadingListWindow,
  type ProofreadingListWindowQuery,
  type ProofreadingRowIdsRangeQuery,
  type ProofreadingRowIndexQuery,
  type ProofreadingSyncHeader,
  type ProofreadingSyncState,
  type ProofreadingWarningPage,
  type ProofreadingWarningQuery,
} from "../../shared/proofreading/proofreading-reader";
import type {
  ProofreadingQueryBuilder,
  ProofreadingQueryPort,
} from "../../shared/proofreading/proofreading-query-port";
import {
  ProofreadingQueryAdapter,
  create_proofreading_query_schema_v2,
  type ProofreadingQueryAdapterFile,
  type ProofreadingQueryAdapterTextSortLimits,
  type ProofreadingQueryAdapterViewCandidate,
  type ProofreadingQueryAdapterViewQuery,
  type ProofreadingQueryAdapterViewWindow,
} from "./proofreading-query-adapter";
import { database_error } from "./database-error";
import type { NativeFs } from "../../native/native-fs";
import { normalize_item_name_field } from "../../domain/item";

/**
 * schema v2 会话缓存绝对上限（2026-11-14 冻结）：含两代主库、`64 MiB` WAL、
 * SHM 与会话 TEMP；组合校准峰值 `690,705,872` 字节，冻结公式向上取整到
 * 64 MiB 边界即 `768 MiB`（`805,306,368` 字节）。
 */
export const PROOFREADING_QUERY_SESSION_DISK_LIMIT_BYTES = 768 * 1024 * 1024;

const SESSION_DIR_PREFIX = "session-";
const CACHE_FILE_NAME = "cache.sqlite";
const TEMP_DIR_NAME = "temp";
const WAL_SUFFIXES = ["-wal", "-shm"] as const;
const BUSY_TIMEOUT_MS = 5_000;
const PAGE_SIZE = 4_096;
// 920k 行覆盖索引热页约 40 MiB；48 MiB 页缓存显著降低筛查与成员读时的页淘汰，内存仍远低于 1 GiB 上限。
const PAGE_CACHE_BYTES = 48 * 1024 * 1024;
const WAL_AUTOCHECKPOINT_PAGES = 1_000;
// 构建期约每 12 万条在等待计算回包的间隙被动回写一次 WAL，避免提交时一次搬运整段 WAL。
const FULL_BUILD_CHECKPOINT_ITEMS = 120_000;
const WAL_SIZE_LIMIT_BYTES = 64 * 1024 * 1024;
// 同步窗口入口每次最多回收 1,000 行。
const VIEW_COLLECT_ROWS = 1_000;
// 后台排水每轮回收 4,096 行，在批间让出与清理吞吐之间折中。
const VIEW_DRAIN_COLLECT_ROWS = 4_096;
// 列表切换结束后等待短暂空闲再启动后台排水，避免紧邻的交互筛选请求被旧视图删除抢占。
const VIEW_DRAIN_IDLE_DELAY_MS = 100;
// 高水位回压时的同步回收预算；常规磁盘水位下回收交由后台排水，避免拖慢交互列表构建。
const VIEW_BUILD_COLLECT_ROWS = 16_384;
const VIEW_COLLECT_HIGH_WATER_RATIO = 0.75;
// 正文与记录映射按批投影；每批完成后释放，避免整个窗口的正文同时驻留。
const PROJECTION_BATCH_ROWS = 500;
const CONTEXT_RADIUS = 10; // 与共享 reader 的上下文半径保持一致。

// SQLite 扩展码低八位保存主码；错误映射与 Q3 冻结口径一致。
const SQLITE_PRIMARY_CODE_MASK = 0xff;
const SQLITE_PERM = 3;
const SQLITE_BUSY = 5;
const SQLITE_LOCKED = 6;
const SQLITE_READONLY = 8;
const SQLITE_IOERR = 10;
const SQLITE_CORRUPT = 11;
const SQLITE_FULL = 13;
const SQLITE_CANTOPEN = 14;
const SQLITE_NOTADB = 26;

type SessionFileEntry = Readonly<{ rel_path: string; file_type: string }>;

type AdapterState = Readonly<{
  adapter: ProofreadingQueryAdapter;
  project_id: string;
  revisions: ProofreadingSyncState["revisions"];
}>;

type BuildingState = {
  adapter: ProofreadingQueryAdapter;
  header: ProofreadingSyncHeader;
  ids: Set<number>;
  item_count: number;
  next_checkpoint_items: number;
  disposed: boolean;
};

type ViewJob = {
  controller: AbortController;
  settled: Promise<void>;
  settle: () => void;
};

type CollectableView = Readonly<{
  adapter: ProofreadingQueryAdapter;
  view_id: string;
}>;

/** 让出主线程宏任务，使 IPC、增量同步和其他查询能在视图批次之间推进。 */
function yield_to_event_loop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

/** 页面修订在首次出现前保持缺省，避免把“没有 PDF”写成显式 0。 */
function merge_optional_pdf_revision(...values: Array<number | undefined>): { pdf?: number } {
  const defined = values.filter((value): value is number => value !== undefined);
  return defined.length === 0 ? {} : { pdf: Math.max(...defined) };
}

export type ProofreadingQuerySessionOptions = {
  root_dir: string | null; // null 或空串使用 `:memory:`，供无盘测试。
  native_fs: NativeFs;
  text_source: ProofreadingTextSource;
  read_files: () => readonly SessionFileEntry[];
  disk_limit_bytes?: number; // 仅用于小样本超限行为验证。
  text_sort_limits?: ProofreadingQueryAdapterTextSortLimits;
};

/**
 * 生产校对查询会话：拥有单个 SQLite 连接、独占会话目录、活动/候选两代适配器、
 * 页面投影和磁盘上限。查询只返回与共享 reader 相同的公开形状。
 *
 * 线程模型沿用 Q3：一个会话一条连接、单一同步写入口，调用方负责串行访问。
 * 连接、WAL、TEMP 与会话目录都由本类拥有；对外只删除本会话目录。
 */
export class ProofreadingQuerySession implements ProofreadingQueryPort {
  private readonly directory: string | null;
  private readonly file_path: string | null;
  private readonly temp_directory: string | null;
  private readonly native_fs: NativeFs;
  private readonly text_source: ProofreadingTextSource;
  private readonly read_files: () => readonly SessionFileEntry[];
  private readonly disk_limit_bytes: number;
  private readonly text_sort_limits: ProofreadingQueryAdapterTextSortLimits | undefined;
  private db: DatabaseSync | null;
  private active: AdapterState | null = null;
  private building: BuildingState | null = null;
  private closed = false;
  private next_generation = 0;
  private project_id = "";
  private revisions: ProofreadingSyncState["revisions"] = {
    files: 0,
    items: 0,
    quality: 0,
    proofreading: 0,
  };
  private source_language = "";
  private target_language = "";
  private file_entries: SessionFileEntry[] = [];
  private default_filters: ProofreadingFilterOptions = create_empty_proofreading_filter_options();
  private page_status_by_id = new Map<string, ProofreadingPageSummary>();
  private page_text_by_key = new Map<string, string>();
  private view_job: ViewJob | null = null;
  private collectable_views = new Map<string, CollectableView>();
  private collect_drain_timer: ReturnType<typeof setTimeout> | null = null;
  private collect_drain_immediate: ReturnType<typeof setImmediate> | null = null;
  // 存储致命错误关闭会话后保留原始原因，让等待已取消构建的接替请求得到同一故障。
  private fatal_error: AppError | null = null;
  private quality: QualitySnapshot | null = null;
  private processing_config: TextProcessingConfig | null = null;
  private evaluator:
    | ((items: readonly ProofreadingItemRecord[]) => ProofreadingEvaluatedSlice)
    | null = null;

  private constructor(options: ProofreadingQuerySessionOptions, db: DatabaseSync) {
    this.directory = options.root_dir === null || options.root_dir === "" ? null : options.root_dir;
    this.file_path = this.directory === null ? null : path.join(this.directory, CACHE_FILE_NAME);
    this.temp_directory = this.directory === null ? null : path.join(this.directory, TEMP_DIR_NAME);
    this.native_fs = options.native_fs;
    this.text_source = options.text_source;
    this.read_files = options.read_files;
    this.disk_limit_bytes = options.disk_limit_bytes ?? PROOFREADING_QUERY_SESSION_DISK_LIMIT_BYTES;
    this.text_sort_limits = options.text_sort_limits;
    this.db = db;
  }

  /**
   * 创建会话。文件模式先回收本进程外残留会话目录，再独占创建 `session-<pid>-<id>`；
   * 打开或建表失败时立即关闭连接并删除本会话目录，不留下半初始化缓存。
   */
  public static async create(
    options: ProofreadingQuerySessionOptions,
  ): Promise<ProofreadingQuerySession> {
    const root_dir = options.root_dir === null ? "" : options.root_dir.trim();
    let directory: string | null = null;
    let db: DatabaseSync | null = null;
    try {
      if (root_dir !== "") {
        const root = path.resolve(root_dir);
        options.native_fs.make_dir(root);
        await recover_proofreading_query_session_residue(root, options.native_fs);
        directory = path.join(
          root,
          `${SESSION_DIR_PREFIX}${process.pid}-${randomUUID().replace(/-/g, "")}`,
        );
        // 目录名已含进程与随机身份；同步创建避免启动期线程池繁忙把会话创建推迟数秒。
        options.native_fs.make_dir(directory);
        options.native_fs.make_dir(path.join(directory, TEMP_DIR_NAME));
        db = new DatabaseSync(
          options.native_fs.to_native_path(path.join(directory, CACHE_FILE_NAME)),
          {
            timeout: BUSY_TIMEOUT_MS,
          },
        );
        configure_session_database(db, path.join(directory, TEMP_DIR_NAME));
      } else {
        db = new DatabaseSync(":memory:", { timeout: BUSY_TIMEOUT_MS });
        configure_session_database(db, null);
      }
      create_proofreading_query_schema_v2(db);
      const session = new ProofreadingQuerySession({ ...options, root_dir: directory }, db);
      return session;
    } catch (cause) {
      close_database(db);
      if (directory !== null) {
        await options.native_fs
          .remove_async(directory, { recursive: true, force: true })
          .catch(() => undefined);
      }
      throw wrap_storage_error(cause, directory ?? "", "create_session");
    }
  }

  // ---------------------------------------------------------------------------
  // 同步入口
  // ---------------------------------------------------------------------------

  public begin_evaluated_full(input: ProofreadingSyncHeader): ProofreadingQueryBuilder {
    return this.run("begin_full", () => {
      this.assert_open();
      if (this.building !== null) {
        throw new AppError("runtime.internal_invariant", {
          diagnostic_context: { reason: "proofreading_query_session_candidate_exists" },
        });
      }
      if (this.project_id !== "" && this.project_id !== input.projectId) {
        throw new AppError("runtime.internal_invariant", {
          diagnostic_context: { reason: "proofreading_query_session_project_mismatch" },
        });
      }
      // 旧代只在候选成功后切换；候选文件来自当前缓存事实，页面路径沿用旧代声明。
      const previous = this.active;
      const same_project = previous !== null && this.project_id === input.projectId;
      const files_snapshot = this.file_entries;
      const files_revision_snapshot = this.revisions.files;
      const generation_id = `session-${++this.next_generation}`;
      const adapter = new ProofreadingQueryAdapter({
        db: this.require_db(),
        generation_id,
        files: this.build_candidate_files(same_project ? previous : null),
        text_source: this.text_source,
        text_identity: { projectId: input.projectId, revisions: { ...input.revisions } },
        page_text_source: {
          readPageText: (file_path, page) =>
            this.page_text_by_key.get(build_proofreading_page_row_id(file_path, page)) ?? null,
        },
        ...(this.text_sort_limits === undefined
          ? { text_sort_limits: { max_workspace_rows: 2_000_000 } }
          : { text_sort_limits: this.text_sort_limits }),
      });
      const state: BuildingState = {
        adapter,
        header: input,
        ids: new Set<number>(),
        item_count: 0,
        next_checkpoint_items: FULL_BUILD_CHECKPOINT_ITEMS,
        disposed: false,
      };
      // checkpoint 设置先于候选登记：若连接拒绝该 pragma，会话不会留下无法清理的候选。
      this.begin_full_build();
      this.building = state;

      return {
        append: (items, slice) => {
          this.run("append_full", () => {
            if (state.disposed) {
              throw new AppError("runtime.internal_invariant", {
                diagnostic_context: { reason: "proofreading_query_session_builder_closed" },
              });
            }
            const evaluations = new Map(
              slice.evaluations.map(({ item_id, evaluation }) => [item_id, evaluation]),
            );
            if (
              evaluations.size !== slice.evaluations.length ||
              evaluations.size !== items.length
            ) {
              throw new AppError("runtime.internal_invariant", {
                diagnostic_context: { reason: "proofreading_batch_mismatch" },
              });
            }
            const batch_ids = new Set<number>();
            for (const item of items) {
              if (
                !Number.isSafeInteger(item.item_id) ||
                item.item_id < 1 ||
                batch_ids.has(item.item_id) ||
                state.ids.has(item.item_id) ||
                !evaluations.has(item.item_id)
              ) {
                throw new AppError("runtime.internal_invariant", {
                  diagnostic_context: {
                    reason: "proofreading_batch_identity_invalid",
                    item_id: item.item_id,
                  },
                });
              }
              batch_ids.add(item.item_id);
            }
            if (state.item_count + items.length > input.total_item_count) {
              throw new AppError("runtime.internal_invariant", {
                diagnostic_context: { reason: "proofreading_batch_identity_invalid" },
              });
            }
            const records = items.map((item) => {
              const evaluation = evaluations.get(item.item_id);
              if (evaluation === undefined) {
                throw new AppError("runtime.internal_invariant", {
                  diagnostic_context: {
                    reason: "proofreading_batch_identity_invalid",
                    item_id: item.item_id,
                  },
                });
              }
              return create_proofreading_evaluated_record(item, evaluation);
            });
            adapter.append_items(records);
            for (const item_id of batch_ids) state.ids.add(item_id);
            state.item_count += items.length;
            // 计算线程处理下一批时，主线程只做写入；把 WAL 回写摊进这段并行窗口。
            if (state.item_count >= state.next_checkpoint_items) {
              this.checkpoint_full_build();
              state.next_checkpoint_items = state.item_count + FULL_BUILD_CHECKPOINT_ITEMS;
            }
            this.enforce_disk_limit("append_full");
          });
        },
        commit: () =>
          this.run("commit_full", () => {
            this.cancel_view_build();
            if (state.disposed) {
              throw new AppError("runtime.internal_invariant", {
                diagnostic_context: { reason: "proofreading_query_session_builder_closed" },
              });
            }
            if (state.item_count !== input.total_item_count) {
              throw new AppError("runtime.internal_invariant", {
                diagnostic_context: { reason: "proofreading_item_count_mismatch" },
              });
            }
            if (same_project && previous !== null) {
              adapter.copy_pages_from(this.require_generation(previous));
            }
            adapter.commit({ expected_items: input.total_item_count });
            // 全量候选已提交，恢复常规 checkpoint 并一次性回收构建期 WAL。
            this.finish_full_build();

            // 文件/页面事实独立同步，可能在文本构建期间前进；修订只前进不回退，并把
            // 构建期间更新的文件排列补到已经完成的候选代上。
            const files_advanced =
              same_project &&
              (this.file_entries !== files_snapshot ||
                this.revisions.files !== files_revision_snapshot);
            if (files_advanced) {
              adapter.sync_files(this.to_adapter_files(this.file_entries));
            }
            const revisions: ProofreadingSyncState["revisions"] = same_project
              ? {
                  items: input.revisions.items,
                  quality: input.revisions.quality,
                  proofreading: input.revisions.proofreading,
                  files: Math.max(
                    input.revisions.files,
                    previous.revisions.files,
                    this.revisions.files,
                  ),
                  ...merge_optional_pdf_revision(
                    input.revisions.pdf,
                    previous.revisions.pdf,
                    this.revisions.pdf,
                  ),
                }
              : { ...input.revisions };
            this.revisions = revisions;
            this.source_language = input.processingConfig.source_language;
            this.target_language = input.processingConfig.target_language;
            this.quality = structuredClone(input.quality);
            this.processing_config = structuredClone(input.processingConfig);
            this.evaluator = createProofreadingEvaluator({
              quality: this.quality,
              processingConfig: this.processing_config,
            });
            this.default_filters = adapter.read_default_filters();
            this.project_id = input.projectId;
            if (!same_project) {
              // 新工程先发布空文件/页面摘要；随后的独立同步再填充事实，和 reader 一致。
              this.file_entries = [];
              this.page_status_by_id = new Map();
              this.page_text_by_key = new Map();
            }
            this.active = { adapter, project_id: input.projectId, revisions };
            state.disposed = true;
            this.building = null;

            if (previous !== null) {
              previous.adapter.invalidate_active_view();
              previous.adapter.delete_generation(this.require_generation(previous));
              this.drop_collectable_views(previous.adapter);
            }
            this.update_text_identity();
            this.enforce_disk_limit("commit_full");
            return this.build_sync_state();
          }),
        dispose: () => {
          if (state.disposed) return;
          state.disposed = true;
          if (this.building === state) this.building = null;
          try {
            adapter.delete_generation(
              this.require_generation({
                adapter,
                project_id: this.project_id,
                revisions: this.revisions,
              }),
            );
          } catch {
            // 丢弃候选失败不能让调用方误以为活动代失效；会话在下次打开时整体重建。
          }
          this.abort_full_build();
        },
      };
    });
  }

  public sync_files(
    files: readonly { rel_path: string; file_type: string }[],
    revision: number,
  ): ProofreadingSyncState {
    return this.run("sync_files", () => {
      this.cancel_view_build();
      const active = this.require_active();
      const next_entries = [...files];
      const changed = active.adapter.sync_files(this.to_adapter_files(next_entries));
      this.file_entries = next_entries;
      // 排序事实未变化时既有视图仍然有效，不重建成员与面板可见顺序。
      if (changed) {
        active.adapter.invalidate_active_view();
        this.queue_collectable_views(active.adapter);
        this.collect_queued_views(VIEW_COLLECT_ROWS * 4);
      }
      this.revisions = { ...this.revisions, files: revision };
      this.update_text_identity();
      this.enforce_disk_limit("sync_files");
      return this.build_sync_state();
    });
  }

  public sync_pages(documents: PDFDocumentRecord[], revision: number): ProofreadingSyncState {
    return this.run("sync_pages", () => {
      this.cancel_view_build();
      const active = this.require_active();
      active.adapter.replace_pages(
        documents.flatMap(({ file_path, document }) =>
          document.pages.map((page) => ({ file_path, page })),
        ),
      );
      this.rebuild_page_projection(documents);
      this.revisions = { ...this.revisions, pdf: revision };
      this.update_text_identity();
      this.enforce_disk_limit("sync_pages");
      return this.build_sync_state();
    });
  }

  public apply_item_delta(input: ProofreadingDeltaInput): ProofreadingSyncState {
    return this.run("apply_item_delta", () => {
      this.cancel_view_build();
      const active = this.require_active();
      if (input.projectId !== this.project_id) {
        throw new AppError("runtime.internal_invariant", {
          diagnostic_context: { reason: "proofreading_runtime_requires_project_sync" },
        });
      }
      if (
        input.revisions.quality !== this.revisions.quality ||
        input.revisions.proofreading < this.revisions.proofreading
      ) {
        throw new AppError("runtime.internal_invariant", {
          diagnostic_context: {
            reason: "proofreading_runtime_delta_revision_incompatible",
            current_revisions: { ...this.revisions },
            input_revisions: input.revisions,
          },
        });
      }
      const evaluator = this.evaluator;
      if (evaluator === null) {
        throw new AppError("runtime.internal_invariant", {
          diagnostic_context: { reason: "proofreading_query_session_evaluator_missing" },
        });
      }
      const slice = evaluator(input.upsertItems);
      const evaluations = new Map(
        slice.evaluations.map(({ item_id, evaluation }) => [item_id, evaluation]),
      );
      const records = input.upsertItems.map((item) => {
        const evaluation = evaluations.get(item.item_id);
        if (evaluation === undefined) {
          throw new AppError("runtime.internal_invariant", {
            diagnostic_context: {
              reason: "proofreading_batch_identity_invalid",
              item_id: item.item_id,
            },
          });
        }
        return create_proofreading_evaluated_record(item, evaluation);
      });
      active.adapter.apply_item_deltas(records);
      this.revisions = {
        items: input.revisions.items,
        quality: input.revisions.quality,
        proofreading: input.revisions.proofreading,
        files: this.revisions.files,
        ...(this.revisions.pdf === undefined ? {} : { pdf: this.revisions.pdf }),
      };
      this.default_filters = active.adapter.read_default_filters();
      this.update_text_identity();
      this.enforce_disk_limit("apply_item_delta");
      return this.build_sync_state();
    });
  }

  // ---------------------------------------------------------------------------
  // 查询入口
  // ---------------------------------------------------------------------------

  public async read_list_view(query: ProofreadingListViewQuery): Promise<ProofreadingListView> {
    return this.run_async("read_list_view", () => this.build_list_view(query));
  }

  /**
   * 视图构建按会话串行：新请求撤销旧构建并等待其退出，避免两个候选交错。
   * 批次之间让出主线程，期间增量同步可推进；适配器按 `data_version` 拒绝混读。
   */
  private async build_list_view(query: ProofreadingListViewQuery): Promise<ProofreadingListView> {
    const previous = this.view_job;
    previous?.controller.abort();
    let settle!: () => void;
    const settled = new Promise<void>((resolve) => {
      settle = resolve;
    });
    const job: ViewJob = { controller: new AbortController(), settled, settle };
    this.view_job = job;
    const controller = job.controller;
    try {
      await previous?.settled;
      const active = this.assert_view_job_current(controller);
      const adapter_query: ProofreadingQueryAdapterViewQuery = {
        filters: query.filters,
        sort_state: query.sort_state,
        search: {
          keywords: [query.keyword],
          scope: query.scope,
          is_regex: query.is_regex,
          case_sensitive: false,
        },
        abort_signal: controller.signal,
        ...(query.window_start === undefined ? {} : { window_start: query.window_start }),
        ...(query.window_count === undefined ? {} : { window_count: query.window_count }),
        ...(query.window_anchor === undefined ? {} : { window_anchor: query.window_anchor }),
      };
      const create_result = (window: ProofreadingQueryAdapterViewWindow): ProofreadingListView => ({
        projectId: this.project_id,
        revisions: { ...this.revisions },
        view_id: window.view_id,
        row_count: window.row_count,
        window_start: window.window_start,
        window_rows: this.assemble_window_rows(active.adapter, window.row_ids),
        invalid_regex_message: window.invalid_regex_message ?? null,
      });

      // 相同筛选/排序/搜索且事实未变化时复用活动视图，重复请求只读窗口。
      const reused = active.adapter.read_reusable_list_view(adapter_query);
      if (reused !== null) {
        this.defer_collect_drain();
        return create_result(reused);
      }

      // 新构建由现有循环负责清理；停止后台任务，避免两处同时删除同一批视图。
      this.stop_collect_drain();
      let candidate: ProofreadingQueryAdapterViewCandidate | null = null;
      let published = false;
      try {
        this.queue_collectable_views(active.adapter);
        candidate = active.adapter.begin_list_view(adapter_query);
        // 搜索与显式排序只输入 1,024 行，同步回收也必须使用小预算，不能带入自然序大批删除。
        const collect_budget =
          candidate.batch_size >= VIEW_BUILD_COLLECT_ROWS
            ? VIEW_BUILD_COLLECT_ROWS
            : VIEW_COLLECT_ROWS;
        while (true) {
          this.assert_view_job_current(controller, active);
          if (this.collectable_views.size > 0 && this.is_disk_pressure_high()) {
            this.collect_queued_views(collect_budget, collect_budget);
          }
          if (candidate.is_complete()) break;
          const scanned = candidate.append_batch(candidate.batch_size);
          if (scanned === 0) break;
          // 包括完成候选的最后一个非空批次：发布前先让出，排队请求才能撤销旧候选。
          await yield_to_event_loop();
        }
        this.assert_view_job_current(controller, active);
        const window = candidate.publish();
        published = true;
        // 发布后旧活动视图已退役；常规磁盘水位交给后台排水，高水位时立即同步回压回收。
        this.queue_collectable_views(active.adapter);
        if (this.collectable_views.size > 0 && this.is_disk_pressure_high()) {
          this.collect_queued_views(collect_budget, collect_budget);
        }
        // 发布后立即检查会话磁盘上限；超限关闭并让上层标记查询缓存不可用。
        this.enforce_disk_limit("read_list_view");
        return create_result(window);
      } finally {
        // 已发布的视图不能再撤销；失败候选仍需回收，cancel 只清指针不删成员。
        if (!published && candidate !== null) {
          try {
            candidate.cancel();
          } catch {
            // 候选可能已由适配器内部丢弃或连接已关闭，均由会话生命周期处理。
          }
          try {
            this.queue_collectable_views(active.adapter);
          } catch {
            // 关闭路径不再读取候选集合；整代删除会一并清理成员。
          }
          // 取消也可能留下未发布的成员；会话仍打开时复查磁盘，避免下一次复用掩盖超限。
          if (!this.closed) this.enforce_disk_limit("read_list_view_cancelled");
        }
        // 接管清理的构建无论成功、取消还是候选创建失败，都要把剩余队列交还后台；
        // 纯复用路径不会进入这里，因此滚动请求不承担删除或磁盘扫描。
        if (!this.closed && this.collectable_views.size > 0) this.schedule_collect_drain();
      }
    } finally {
      settle();
      if (this.view_job === job) this.view_job = null;
    }
  }

  public read_warning_page(query: ProofreadingWarningQuery): ProofreadingWarningPage {
    return this.run("read_warning_page", () => {
      this.defer_collect_drain();
      const active = this.require_active();
      const page = active.adapter.read_warning_page({
        warning_types: query.warning_types,
        ...(query.statuses === undefined ? {} : { statuses: query.statuses }),
        ...(query.file_paths === undefined ? {} : { file_paths: query.file_paths }),
        search: {
          keywords: query.keywords,
          scope: query.scope,
          is_regex: false,
          case_sensitive: false,
        },
        offset: query.offset,
        limit: query.limit,
      });
      // warning 页的命中行横跨整个工程；按投影批次读取正文，避免大页把整个正文映射
      // 同时驻留。每批的正文映射在下一批开始前失去引用。
      const items: ProofreadingClientItem[] = [];
      for (let start = 0; start < page.rows.length; start += PROJECTION_BATCH_ROWS) {
        const batch = page.rows.slice(start, start + PROJECTION_BATCH_ROWS);
        const read_text = this.create_item_text_lookup(batch.map((item) => item.item_id));
        for (const item of batch) {
          items.push(create_proofreading_client_item(item, read_text(item.item_id)));
        }
      }
      return { total_item_count: page.total_item_count, items };
    });
  }

  public read_warning_summary(): ProofreadingWarningSummary {
    return this.run("read_warning_summary", () => {
      this.defer_collect_drain();
      return this.require_active().adapter.read_warning_summary();
    });
  }

  public read_list_window(query: ProofreadingListWindowQuery): ProofreadingListWindow {
    return this.run("read_list_window", () => {
      this.defer_collect_drain();
      const active = this.require_active();
      const window = active.adapter.read_list_window(query);
      return {
        view_id: window.view_id,
        start: window.window_start,
        row_count: window.row_count,
        rows: this.assemble_window_rows(active.adapter, window.row_ids),
      };
    });
  }

  public read_row_ids_range(query: ProofreadingRowIdsRangeQuery): string[] {
    return this.run("read_row_ids_range", () => {
      this.defer_collect_drain();
      return this.require_active().adapter.read_row_ids_range(query);
    });
  }

  public resolve_row_index(query: ProofreadingRowIndexQuery): number | undefined {
    return this.run("resolve_row_index", () => {
      this.defer_collect_drain();
      return this.require_active().adapter.resolve_row_index(query);
    });
  }

  public read_items_by_row_ids(query: ProofreadingItemsByRowIdsQuery): ProofreadingClientItem[] {
    return this.run("read_items_by_row_ids", () => {
      this.defer_collect_drain();
      const active = this.require_active();
      const items: ProofreadingClientItem[] = [];
      // 批量替换可能一次请求整个视图；按批读取正文并立即投影，避免整窗正文映射驻留。
      for (let start = 0; start < query.row_ids.length; start += PROJECTION_BATCH_ROWS) {
        const batch_row_ids = query.row_ids.slice(start, start + PROJECTION_BATCH_ROWS);
        const records = active.adapter.read_items_by_row_ids(batch_row_ids);
        const read_text = this.create_item_text_lookup(records.map((record) => record.item_id));
        for (const record of records) {
          items.push(this.to_client_item(record, read_text));
        }
      }
      return items;
    });
  }

  public read_context_items(query: ProofreadingContextQuery): ProofreadingContextItem[] {
    return this.run("read_context_items", () => {
      this.defer_collect_drain();
      const records = this.require_active().adapter.read_context_records(
        query.row_id,
        CONTEXT_RADIUS,
      );
      // 最终成员一次交给窄源端口；只实现单条读取时仍逐条回退。
      const read_text = this.create_item_text_lookup(records.map((record) => record.item_id));
      return records.map((record) => {
        const text = read_text(record.item_id);
        return {
          row_id: String(record.item_id),
          row_number: record.row_number,
          src: text.src,
          dst: text.dst,
          name_src: normalize_item_name_field(text.name_src),
          name_dst: normalize_item_name_field(text.name_dst),
        };
      });
    });
  }

  public build_filter_panel(query: ProofreadingFilterPanelQuery): ProofreadingFilterPanelState {
    return this.run("build_filter_panel", () => {
      this.defer_collect_drain();
      return this.require_active().adapter.read_filter_panel(query.filters);
    });
  }

  // ---------------------------------------------------------------------------
  // 生命周期
  // ---------------------------------------------------------------------------

  public dispose_project(projectId: string): void {
    if (this.closed || (this.project_id !== "" && this.project_id !== projectId)) return;
    this.close();
    void this.remove_session_directory();
  }

  /** 存储致命错误后会话已关闭；上层据此区分候选查询失败与整代不可信。 */
  public is_available(): boolean {
    return !this.closed && this.db !== null;
  }

  /** 已关闭会话的首个存储错误；后台回收关闭时缓存仍可据此记录原始原因。 */
  public unavailable_error(): AppError | null {
    return this.fatal_error;
  }

  /** 关闭并等待会话目录删除完成，供组合根释放资源。 */
  public async dispose(): Promise<void> {
    this.close();
    await this.remove_session_directory();
  }

  /** 关闭连接并回收可写回 WAL；失败不阻止关闭，残留由下次启动回收。 */
  public close(): void {
    if (this.closed) return;
    this.closed = true;
    this.view_job?.controller.abort();
    this.view_job = null;
    this.stop_collect_drain();
    this.collectable_views.clear();
    const db = this.db;
    this.db = null;
    this.active = null;
    this.building = null;
    if (db === null) return;
    try {
      db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    } catch {
      // 关闭仍然继续；文件删除由调用方或启动残留回收处理。
    }
    try {
      db.close();
    } catch {
      // 已关闭或连接损坏都不应覆盖主错误。
    }
  }

  /** 测试与关闭路径可等待目录删除完成。 */
  public async close_and_remove(): Promise<void> {
    this.close();
    await this.remove_session_directory();
  }

  // ---------------------------------------------------------------------------
  // 内部
  // ---------------------------------------------------------------------------

  private run<T>(operation: string, body: () => T): T {
    try {
      this.assert_open();
      return body();
    } catch (cause) {
      const error = this.map_error(cause, operation);
      if (is_storage_fatal(error)) {
        this.remember_fatal_error(error);
        this.close();
        void this.remove_session_directory();
      }
      throw error;
    }
  }

  /** 异步入口复用同一错误映射；等待期间关闭的连接也按存储错误收尾。 */
  private async run_async<T>(operation: string, body: () => Promise<T>): Promise<T> {
    try {
      this.assert_open();
      return await body();
    } catch (cause) {
      const error = this.map_error(cause, operation);
      if (is_storage_fatal(error)) {
        this.remember_fatal_error(error);
        this.close();
        void this.remove_session_directory();
      }
      throw error;
    }
  }

  /** 视图构建只在会话仍持有同一活动代时继续；正常关闭或被取代均按取消退出，致命存储错误优先抛出。 */
  private assert_view_job_current(
    controller: AbortController,
    active?: AdapterState,
  ): AdapterState {
    if (this.fatal_error !== null) throw this.fatal_error;
    if (controller.signal.aborted) {
      throw new AppError("runtime.cancelled", {
        diagnostic_context: {
          reason: this.closed
            ? "proofreading_query_session_closed"
            : "proofreading_query_session_view_superseded",
        },
      });
    }
    this.assert_open();
    const current = this.require_active();
    if (active !== undefined && current !== active) {
      throw new AppError("data.revision_conflict", {
        diagnostic_context: { reason: "proofreading_query_session_generation_changed" },
      });
    }
    return current;
  }

  /** 同步写入前撤销在飞视图构建；新查询会按最新事实重建。 */
  private cancel_view_build(): void {
    this.view_job?.controller.abort();
  }

  private map_error(cause: unknown, operation: string): AppError {
    if (cause instanceof AppError && !has_sqlite_cause(cause)) return cause;
    return wrap_storage_error(cause, this.file_path ?? "", operation);
  }

  private assert_open(): void {
    if (this.closed || this.db === null) {
      if (this.fatal_error !== null) throw this.fatal_error;
      throw new AppError("runtime.internal_invariant", {
        diagnostic_context: { reason: "proofreading_query_session_closed" },
      });
    }
  }

  /** 只在首个致命错误处记录；重复关闭与清理不能覆盖原始存储原因。 */
  private remember_fatal_error(error: AppError): void {
    if (this.fatal_error === null) this.fatal_error = error;
  }

  private require_db(): DatabaseSync {
    this.assert_open();
    return this.db!;
  }

  /**
   * 全量候选在构建期关闭自动 checkpoint：分批追加若每 `1,000` 页回写一次主库，
   * 会把同一次构建的 WAL 反复搬运并叠加索引页写放大。
   */
  private begin_full_build(): void {
    this.require_db().exec("PRAGMA wal_autocheckpoint=0");
  }

  /** 被动回写不等待读者；失败不影响候选正确性，最终仍由提交后的 TRUNCATE 回收。 */
  private checkpoint_full_build(): void {
    try {
      this.require_db().exec("PRAGMA wal_checkpoint(PASSIVE)");
    } catch {
      // 分批回写只是把提交期成本前移；失败时保留 WAL，构建继续。
    }
  }

  /** 提交后恢复常规 checkpoint，并把整段构建 WAL 一次回写；候选已提交，失败不影响结果。 */
  private finish_full_build(): void {
    const db = this.require_db();
    try {
      db.exec(`PRAGMA wal_autocheckpoint=${WAL_AUTOCHECKPOINT_PAGES}`);
      db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    } catch {
      // 回写或恢复失败只影响 WAL 占用；后续写入的自动 checkpoint 会继续回收。
    }
  }

  /** 丢弃候选时只需恢复常规 checkpoint；已写入的 WAL 由后续自动 checkpoint 回收。 */
  private abort_full_build(): void {
    if (this.closed || this.db === null) return;
    try {
      this.db.exec(`PRAGMA wal_autocheckpoint=${WAL_AUTOCHECKPOINT_PAGES}`);
    } catch {
      // 连接失效时随会话关闭由 SQLite 收尾。
    }
  }

  private require_active(): AdapterState {
    this.assert_open();
    if (this.active === null) {
      throw new AppError("runtime.internal_invariant", {
        diagnostic_context: { reason: "proofreading_query_session_not_synced" },
      });
    }
    return this.active;
  }

  private require_generation(state: AdapterState): number {
    return state.adapter.read_generation().generation_key;
  }

  private to_adapter_files(files: readonly SessionFileEntry[]): ProofreadingQueryAdapterFile[] {
    return files.map((file) => ({
      file_path: file.rel_path,
      kind: file.file_type === "PDF" ? "page" : "item",
    }));
  }

  /**
   * 候选代沿用当前缓存声明的文件顺序，并补上旧代仍有行的路径。
   * 这些路径可能已从文件列表移除，但旧行仍按 reader 语义参与自然序；
   * 页面还须参与整代复制。
   */
  private build_candidate_files(previous: AdapterState | null): ProofreadingQueryAdapterFile[] {
    const files = this.to_adapter_files(this.read_files());
    const declared = new Set(files.map((file) => file.file_path));
    if (previous === null) return files;
    for (const count of previous.adapter.read_file_counts()) {
      if (declared.has(count.file_path)) continue;
      declared.add(count.file_path);
      files.push({
        file_path: count.file_path,
        kind: count.kind_rank === 1 ? "page" : "item",
      });
    }
    return files;
  }

  private update_text_identity(): void {
    const active = this.active;
    if (active === null) return;
    active.adapter.update_text_identity({
      projectId: this.project_id,
      revisions: { ...this.revisions },
    });
  }

  private require_item_text(item_id: number): ProofreadingItemText {
    const text = this.text_source.readItemText(item_id, {
      projectId: this.project_id,
      revisions: { ...this.revisions },
    });
    if (text === null) {
      throw new AppError("runtime.internal_invariant", {
        diagnostic_context: { reason: "proofreading_item_text_missing", item_id },
      });
    }
    return text;
  }

  private require_batch_text(
    texts: ReadonlyMap<number, ProofreadingItemText>,
    item_id: number,
  ): ProofreadingItemText {
    const text = texts.get(item_id);
    if (text === undefined) {
      throw new AppError("runtime.internal_invariant", {
        diagnostic_context: { reason: "proofreading_item_text_missing", item_id },
      });
    }
    return text;
  }

  /**
   * 一次窗口包含连续或跳窗后的多个条目，正文源支持批量读取时按调用方批次取回；
   * 逐条路径仍保留给只实现单条读取的会话端口。
   */
  private create_item_text_lookup(
    item_ids: readonly number[],
  ): (item_id: number) => ProofreadingItemText {
    const texts =
      item_ids.length === 0
        ? undefined
        : this.text_source.readItemTexts?.(item_ids, {
            projectId: this.project_id,
            revisions: { ...this.revisions },
          });
    if (texts === undefined) return (item_id) => this.require_item_text(item_id);
    return (item_id) => this.require_batch_text(texts, item_id);
  }

  private to_client_item(
    record: ProofreadingEvaluatedRecord,
    read_text: (item_id: number) => ProofreadingItemText,
  ): ProofreadingClientItem {
    return create_proofreading_client_item(record, read_text(record.item_id));
  }

  private assemble_window_rows(
    adapter: ProofreadingQueryAdapter,
    row_ids: readonly string[],
  ): ProofreadingRow[] {
    const rows: ProofreadingRow[] = [];
    // 窗口可能远大于一次正文读取的合理驻留量；逐批读取、投影并释放本批映射。
    for (let start = 0; start < row_ids.length; start += PROJECTION_BATCH_ROWS) {
      const batch_row_ids = row_ids.slice(start, start + PROJECTION_BATCH_ROWS);
      const item_ids = batch_row_ids.filter((row_id) => !row_id.startsWith("page:"));
      const records = adapter.read_items_by_row_ids(item_ids);
      const read_text = this.create_item_text_lookup(records.map((record) => record.item_id));
      const record_by_row_id = new Map(records.map((record) => [String(record.item_id), record]));
      for (const row_id of batch_row_ids) {
        const record = record_by_row_id.get(row_id);
        if (record !== undefined) {
          rows.push(...build_proofreading_visible_items([this.to_client_item(record, read_text)]));
          continue;
        }
        const page = this.page_status_by_id.get(row_id);
        if (page !== undefined) rows.push({ kind: "page", row_id, page });
      }
    }
    return rows;
  }

  private rebuild_page_projection(documents: PDFDocumentRecord[]): void {
    const status_by_id = new Map<string, ProofreadingPageSummary>();
    const text_by_key = new Map<string, string>();
    for (const { file_path, document } of documents) {
      for (const page of document.pages) {
        const row_id = build_proofreading_page_row_id(file_path, page.page);
        status_by_id.set(row_id, {
          file_path,
          page: page.page,
          status: proofreading_page_status(page.translation),
        });
        const text = page.translation?.kind === "translate" ? page.translation.markdown : null;
        if (text !== null) text_by_key.set(row_id, text);
      }
    }
    this.page_status_by_id = status_by_id;
    this.page_text_by_key = text_by_key;
  }

  private build_sync_state(): ProofreadingSyncState {
    const files = this.read_file_list();
    return {
      projectId: this.project_id,
      sourceLanguage: this.source_language,
      targetLanguage: this.target_language,
      revisions: { ...this.revisions },
      defaultFilters: structuredClone(this.default_filters),
      files,
    };
  }

  private read_file_list(): ProofreadingFile[] {
    const active = this.require_active();
    const counts = active.adapter.read_file_counts();
    const page_counts = new Map<string, number>();
    const item_counts = new Map<string, Map<string | null, number>>();
    for (const count of counts) {
      if (count.kind_rank === 1) {
        page_counts.set(count.file_path, count.count);
        continue;
      }
      let internal = item_counts.get(count.file_path);
      if (internal === undefined) item_counts.set(count.file_path, (internal = new Map()));
      internal.set(count.internal_file_path, count.count);
    }

    return this.file_entries.flatMap((file): ProofreadingFile[] => {
      if (file.file_type === "PDF") {
        return [
          {
            file_path: file.rel_path,
            internal_file_path: null,
            kind: "page",
            count: page_counts.get(file.rel_path) ?? 0,
          },
        ];
      }
      const internal = item_counts.get(file.rel_path);
      if (internal === undefined) {
        return [
          {
            file_path: file.rel_path,
            internal_file_path: null,
            kind: "item",
            count: 0,
          },
        ];
      }
      return [...internal].map(([internal_file_path, count]) => ({
        file_path: file.rel_path,
        internal_file_path,
        kind: "item" as const,
        count,
      }));
    });
  }

  /** 把当前代所有可回收视图加入队列；重复扫描不会重复排队。 */
  private queue_collectable_views(adapter: ProofreadingQueryAdapter): void {
    for (const view_id of adapter.read_collectable_view_ids()) {
      if (!this.collectable_views.has(view_id)) {
        this.collectable_views.set(view_id, { adapter, view_id });
      }
    }
  }

  /** 每次最多回收给定总行数；单个视图按 `batch_rows` 分批删除，把清理摊到构建与其他同步入口。 */
  private collect_queued_views(budget_rows: number, batch_rows = VIEW_COLLECT_ROWS): void {
    let remaining = budget_rows;
    for (const [view_id, entry] of this.collectable_views) {
      if (remaining <= 0) return;
      const collected = entry.adapter.collect_view(view_id, Math.min(batch_rows, remaining));
      remaining -= collected.deleted_members;
      if (collected.view_removed || collected.deleted_members === 0) {
        this.collectable_views.delete(view_id);
      }
    }
  }

  /** 整代删除已带走成员时丢弃队列引用，避免继续持有旧适配器。 */
  private drop_collectable_views(adapter: ProofreadingQueryAdapter): void {
    for (const [view_id, entry] of this.collectable_views) {
      if (entry.adapter === adapter) this.collectable_views.delete(view_id);
    }
  }

  /**
   * 退役或取消结算后安排后台回收：首次启动等待短暂空闲（避免连续切换筛选时抢占下一次交互请求），
   * 进入排水后每轮最多 `VIEW_DRAIN_COLLECT_ROWS` 行并通过 `setImmediate` 批间让出，
   * 让没有后续列表请求的会话也能排空退役视图与被丢弃候选。
   */
  private schedule_collect_drain(immediate = false): void {
    if (
      this.collect_drain_timer !== null ||
      this.collect_drain_immediate !== null ||
      this.closed ||
      this.collectable_views.size === 0
    ) {
      return;
    }
    if (immediate) {
      this.collect_drain_immediate = setImmediate(() => {
        this.collect_drain_immediate = null;
        this.drain_collectable_views();
      });
      return;
    }
    this.collect_drain_timer = setTimeout(() => {
      this.collect_drain_timer = null;
      this.drain_collectable_views();
    }, VIEW_DRAIN_IDLE_DELAY_MS);
  }

  /** 回收也可能增长 WAL；每轮删除后复查磁盘，超限沿用会话关闭流程。 */
  private drain_collectable_views(): void {
    if (this.closed || this.collectable_views.size === 0) return;
    try {
      this.run("collect_cancelled_views", () => {
        this.collect_queued_views(VIEW_DRAIN_COLLECT_ROWS, VIEW_DRAIN_COLLECT_ROWS);
        this.enforce_disk_limit("collect_cancelled_views");
      });
    } catch {
      // 致命存储错误已由 `run()` 关闭会话；其余错误保留队列，等待下一次同步入口继续。
      return;
    }
    if (this.collectable_views.size > 0) this.schedule_collect_drain(true);
  }

  /** 会话磁盘占用达到上限 75% 时触发同步回压回收，防止连续切换大视图触顶。 */
  private is_disk_pressure_high(): boolean {
    if (this.directory === null) return false;
    return (
      this.read_disk_bytes() >= Math.floor(this.disk_limit_bytes * VIEW_COLLECT_HIGH_WATER_RATIO)
    );
  }

  /**
   * 活跃同步读期间延后后台回收：当磁盘水位尚未触及 75% 高水位时重置空闲计时器，
   * 避免 `setImmediate` 排水循环穿插在连续窗口读或分页成员哈希请求之间抢占 SQLite。
   */
  private defer_collect_drain(): void {
    if (this.closed || this.collectable_views.size === 0) return;
    if (this.collect_drain_immediate === null && this.collect_drain_timer === null) return;
    if (this.is_disk_pressure_high()) return;
    this.stop_collect_drain();
    this.schedule_collect_drain(false);
  }

  /** 新构建接管清理时停止已排队的后台批次。 */
  private stop_collect_drain(): void {
    if (this.collect_drain_timer !== null) {
      clearTimeout(this.collect_drain_timer);
      this.collect_drain_timer = null;
    }
    if (this.collect_drain_immediate !== null) {
      clearImmediate(this.collect_drain_immediate);
      this.collect_drain_immediate = null;
    }
  }

  // ---------------------------------------------------------------------------
  // 磁盘上限
  // ---------------------------------------------------------------------------

  private enforce_disk_limit(operation: string): void {
    if (this.directory === null) return;
    const observed = this.read_disk_bytes();
    if (observed <= this.disk_limit_bytes) return;
    try {
      this.require_db().exec("PRAGMA wal_checkpoint(TRUNCATE)");
    } catch {
      // 超限主因已观测；checkpoint 只是回收机会。
    }
    const rechecked = this.read_disk_bytes();
    if (rechecked <= this.disk_limit_bytes) return;
    const error = new AppError("file.io_failed", {
      diagnostic_context: {
        reason: "proofreading_query_session_disk_limit",
        operation,
        observed_bytes: rechecked,
        limit_bytes: this.disk_limit_bytes,
      },
    });
    this.remember_fatal_error(error);
    this.close();
    void this.remove_session_directory();
    throw error;
  }

  private read_disk_bytes(): number {
    if (this.directory === null) return 0;
    let total = 0;
    for (const suffix of ["", ...WAL_SUFFIXES]) {
      const target = path.join(this.directory, `${CACHE_FILE_NAME}${suffix}`);
      total += this.read_optional_file_bytes(target);
    }
    return total + this.directory_bytes(this.temp_directory!);
  }

  private directory_bytes(directory: string): number {
    let entries: ReturnType<NativeFs["read_dirents"]>;
    try {
      entries = this.native_fs.read_dirents(directory);
    } catch (cause) {
      // 临时目录可能与并发关闭或清理竞态消失，忽略 ENOENT 按 0 字节计。
      if (is_missing_path_error(cause)) return 0;
      throw cause;
    }
    let total = 0;
    for (const entry of entries) {
      const target = path.join(directory, entry.name);
      if (entry.isDirectory()) total += this.directory_bytes(target);
      else if (entry.isFile()) total += this.read_optional_file_bytes(target);
    }
    return total;
  }

  private read_optional_file_bytes(target: string): number {
    try {
      return this.native_fs.stat(target).size;
    } catch (cause) {
      // WAL 副文件与 Windows SQLite temp/etilqs_* 临时文件可在枚举与 stat 之间被回收，
      // 仅忽略 ENOENT 并按 0 字节计，其余存储错误继续向上传播。
      if (is_missing_path_error(cause)) return 0;
      throw cause;
    }
  }

  private async remove_session_directory(): Promise<void> {
    if (this.directory === null) return;
    await this.native_fs
      .remove_async(this.directory, { recursive: true, force: true })
      .catch(() => undefined);
  }
}

/**
 * 启动时回收已退出进程留下的会话目录。目录名绑定进程身份；存活进程的目录
 * 属于其他实例，不能跨进程删除。无法确认或删除的项保留，不影响新会话独占目录。
 */
export async function recover_proofreading_query_session_residue(
  root_dir: string,
  native_fs: NativeFs,
): Promise<void> {
  if (!native_fs.exists(root_dir)) return;
  for (const name of native_fs.read_dir_names(root_dir)) {
    const match = /^session-(\d+)-[a-f0-9]+$/.exec(name);
    if (match === null) continue;
    const pid = Number(match[1]);
    if (!Number.isSafeInteger(pid) || pid <= 0 || pid === process.pid || is_process_alive(pid)) {
      continue;
    }
    await native_fs
      .remove_async(path.join(root_dir, name), { recursive: true, force: true })
      .catch(() => undefined);
  }
}

function is_missing_path_error(cause: unknown): boolean {
  return cause instanceof Error && (cause as NodeJS.ErrnoException).code === "ENOENT";
}

function is_process_alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (cause) {
    // EPERM 说明进程存在但无权限发信号；其他错误按已退出处理。
    return (cause as NodeJS.ErrnoException).code === "EPERM";
  }
}

function configure_session_database(db: DatabaseSync, temp_directory: string | null): void {
  // 页大小必须在建表前确定；页缓存取 48 MiB 预算以覆盖大工程热索引页。
  db.exec(`PRAGMA page_size=${PAGE_SIZE}`);
  db.exec(`PRAGMA cache_size=${-PAGE_CACHE_BYTES / 1024}`);
  if (temp_directory !== null) {
    db.exec(`PRAGMA temp_store_directory='${temp_directory.replace(/'/g, "''")}'`);
  }
  db.exec("PRAGMA journal_mode=WAL");
  // 会话缓存是进程独占、关闭即删且启动清扫的派生临时库，不承担跨重启持久职责；
  // 关闭 fsync 避免 Windows NTFS 在每次 1,000 页 WAL 自动 checkpoint 时阻塞主线程 200-300 ms。
  db.exec("PRAGMA synchronous=OFF");
  db.exec(`PRAGMA busy_timeout=${BUSY_TIMEOUT_MS}`);
  db.exec(`PRAGMA wal_autocheckpoint=${WAL_AUTOCHECKPOINT_PAGES}`);
  db.exec(`PRAGMA journal_size_limit=${WAL_SIZE_LIMIT_BYTES}`);
}

function close_database(db: DatabaseSync | null): void {
  if (db === null) return;
  try {
    db.close();
  } catch {
    // 初始化失败时保留原始异常。
  }
}

function read_sqlite_primary_code(error: unknown): number | null {
  let current: unknown = error;
  for (let depth = 0; depth < 5; depth += 1) {
    if (current instanceof Error && "errcode" in current) {
      const code = (current as { errcode?: unknown }).errcode;
      if (typeof code === "number") return code & SQLITE_PRIMARY_CODE_MASK;
    }
    current = current instanceof Error ? (current as { cause?: unknown }).cause : undefined;
    if (current === undefined) return null;
  }
  return null;
}

function has_sqlite_cause(error: AppError): boolean {
  let current: unknown = error.cause;
  for (let depth = 0; depth < 5 && current instanceof Error; depth += 1) {
    if ("errcode" in current) return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

/**
 * 存储边界统一包装：IO/满/权限 → `file.io_failed`；损坏 → `file.invalid_structure`；
 * 锁竞争 → `database.busy`；其余沿用 `database_error` 的分类。
 */
function wrap_storage_error(cause: unknown, file_path: string, operation: string): AppError {
  const primary = read_sqlite_primary_code(cause);
  const io_codes = [SQLITE_IOERR, SQLITE_FULL, SQLITE_CANTOPEN, SQLITE_READONLY, SQLITE_PERM];
  const corruption_codes = [SQLITE_NOTADB, SQLITE_CORRUPT];
  const busy_codes = [SQLITE_BUSY, SQLITE_LOCKED];
  const code =
    primary !== null && io_codes.includes(primary)
      ? "file.io_failed"
      : primary !== null && corruption_codes.includes(primary)
        ? "file.invalid_structure"
        : primary !== null && busy_codes.includes(primary)
          ? "database.busy"
          : null;
  if (code !== null) {
    return new AppError(code, {
      cause,
      diagnostic_context: {
        operation,
        project: file_path,
        sqlite_code: primary,
      },
    });
  }
  if (is_app_error(cause)) return cause;
  return database_error(cause, file_path, operation);
}

function is_storage_fatal(error: AppError): boolean {
  return (
    error.code === "file.io_failed" ||
    error.code === "file.invalid_structure" ||
    error.code === "database.busy"
  );
}
