import { GAME_ENGINES } from "../file/shared/game/engines";
import { is_game_file_type } from "../../shared/project-source-formats";
import type { PDFDocumentRecord } from "../../shared/pdf";
import type { ComputeWorkerClient } from "../worker/compute-worker-client";
import type { CacheReadPort } from "./cache-types";
import * as AppErrors from "../../shared/error";
import { type ProjectItemPublicRecord, normalize_item_name_field } from "../../domain/item";
import { read_json_record } from "../../domain/json";
import type {
  ProofreadingContextQuery,
  ProofreadingFilterPanelQuery,
  ProofreadingItemsByRowIdsQuery,
  ProofreadingListViewQuery,
  ProofreadingListWindowQuery,
  ProofreadingRowIdsRangeQuery,
  ProofreadingRowIndexQuery,
  ProofreadingSyncHeader,
  ProofreadingSyncState,
  ProofreadingWarningQuery,
  ProofreadingWarningPage,
} from "../../shared/proofreading/proofreading-reader";
import type { ProofreadingQueryPort } from "../../shared/proofreading/proofreading-query-port";
import type {
  ProofreadingClientItem,
  ProofreadingContextItem,
  ProofreadingFilterPanelState,
  ProofreadingListView,
  ProofreadingItemRecord,
  ProofreadingWarningSummary,
} from "../../shared/proofreading/proofreading-types";
import type { ProofreadingListWindow } from "../../shared/proofreading/proofreading-reader";
import type { ProjectDataSectionRevisions } from "../../shared/project-event";
import type { ProjectCommittedChange } from "../project/project-committed-change";
import {
  normalize_text_processing_config,
  type TextProcessingConfig,
} from "../../shared/text/text-processing";

const PROOFREADING_BATCH_BUDGET = Object.freeze({ max_items: 20_000, max_bytes: 16 * 1024 * 1024 });

type ProofreadingCacheKey = {
  projectPath: string;
  sessionEpoch: number;
  revisions: {
    items: number;
    quality: number;
    proofreading: number;
  };
  processingConfig: TextProcessingConfig;
};

// 热查询只传递轻量身份，完整同步输入在身份未命中后再构造。
type ProofreadingCacheIdentity = {
  key: ProofreadingCacheKey;
  keyString: string;
  sectionRevisions: ProjectDataSectionRevisions;
};

export type ProofreadingCacheResult<TData> = {
  projectPath: string;
  sectionRevisions: ProjectDataSectionRevisions;
  data: TData;
};

/** 校对查询共用当前工程缓存，质量评估按会话、依赖修订和文本处理配置同步。 */
export class ProofreadingCache {
  private readonly cache: CacheReadPort; // 完整条目与质量同步输入共用当前工程事实。
  private readonly worker_client: ComputeWorkerClient; // 质量评估在 worker 中执行
  private readonly fixed_query_port: ProofreadingQueryPort | null; // 测试注入的内存 reader 只作行为对照。
  private readonly create_query_port: (() => Promise<ProofreadingQueryPort>) | null; // 生产适配器按需创建独占 SQLite 会话。
  private query_port: ProofreadingQueryPort | null = null; // 工厂已发布的生产查询运行态。
  private query_port_creation: Promise<ProofreadingQueryPort> | null = null; // 并发查询共用同一次会话创建。
  private query_port_epoch = 0; // 清理或故障切换后拒绝迟到的会话创建结果。
  private query_port_close: Promise<void> = Promise.resolve(); // dispose 等待目录删除，不阻塞同步清理路径。
  private unavailable_key: string | null = null; // 自动重建失败后按身份停止重试，直到身份变化。
  private unavailable_error: AppErrors.AppError | null = null; // 保留首次不可用原因供后续查询直接报告。
  private rebuild_attempted_key: string | null = null; // 每个身份只允许一次自动重建尝试。
  private readonly read_pages: (projectPath: string) => Promise<PDFDocumentRecord[]>; // 只在页面身份未命中时补读数据库事实。
  private session_key: string | null = null; // 工程或缓存世代变化同时撤销三个同步范围。
  private files_revision: number | null = null; // null 表示文件索引需要同步。
  private pages_revision: number | null = null; // 页面正文只随独立修订补读。
  private synced_key: ProofreadingCacheKey | null = null; // 已同步文本评估的身份，文件和页面独立推进。
  private synced_state: ProofreadingSyncState | null = null; // 最近一次成功同步的公开摘要
  private sync_job: {
    key: ProofreadingCacheKey;
    keyString: string;
    controller: AbortController;
    promise: Promise<ProofreadingSyncState>;
  } | null = null;
  private sync_settled: Promise<void> = Promise.resolve(); // 失效作业也必须先释放游标、builder 与 worker 上下文。

  /**
   * 条目与页面事实由注入的只读入口提供；查询运行态要么是测试内存 reader，
   * 要么由工厂创建带独占磁盘会话的生产端口，不能同时存在两条生产路径。
   */
  public constructor(options: {
    cache: CacheReadPort;
    workerClient: ComputeWorkerClient;
    queryPort?: ProofreadingQueryPort;
    createQueryPort?: () => Promise<ProofreadingQueryPort>;
    readPages: (projectPath: string) => Promise<PDFDocumentRecord[]>;
  }) {
    if ((options.queryPort === undefined) === (options.createQueryPort === undefined)) {
      throw new AppErrors.AppError("runtime.internal_invariant", {
        diagnostic_context: { reason: "proofreading_query_port_source_invalid" },
      });
    }
    this.cache = options.cache;
    this.worker_client = options.workerClient;
    this.fixed_query_port = options.queryPort ?? null;
    this.create_query_port = options.createQueryPort ?? null;
    this.read_pages = options.readPages;
  }

  /**
   * 确保当前项目语言身份完成全量同步并返回当前 revision。
   */
  public async sync(): Promise<ProofreadingCacheResult<ProofreadingSyncState>> {
    const identity = this.build_identity();
    const syncState = await this.ensure_synced(identity);
    return this.with_identity(identity, syncState, syncState.revisions);
  }

  /**
   * 基于当前运行态创建筛选、搜索和排序后的列表视图。
   */
  public async list(
    query: ProofreadingListViewQuery,
  ): Promise<ProofreadingCacheResult<ProofreadingListView>> {
    return this.query_current((port) => port.read_list_view(query));
  }

  /** 查询当前评估运行态中的真实 warning，不改变 GUI 视图。 */
  public async warnings(
    query: ProofreadingWarningQuery,
  ): Promise<ProofreadingCacheResult<ProofreadingWarningPage>> {
    return this.query_current((port) => port.read_warning_page(query));
  }

  /** 读取当前评估运行态中的 warning 类型计数。 */
  public async warningSummary(): Promise<ProofreadingCacheResult<ProofreadingWarningSummary>> {
    return this.query_current((port) => port.read_warning_summary());
  }

  /**
   * 读取既有列表视图的一段渲染窗口。
   */
  public async window(
    query: ProofreadingListWindowQuery,
  ): Promise<ProofreadingCacheResult<ProofreadingListWindow>> {
    return this.query_current((port) => port.read_list_window(query));
  }

  /**
   * 读取视图窗口对应的稳定 row id。
   */
  public async rowIdsRange(
    query: ProofreadingRowIdsRangeQuery,
  ): Promise<ProofreadingCacheResult<string[]>> {
    return this.query_current((port) => port.read_row_ids_range(query));
  }

  /**
   * 将 row id 反查为当前视图索引。
   */
  public async rowIndex(
    query: ProofreadingRowIndexQuery,
  ): Promise<ProofreadingCacheResult<number | null>> {
    return this.query_current((port) => port.resolve_row_index(query) ?? null);
  }

  /** 按行身份读取统一运行态，内部路径与列表、筛选保持一致。 */
  public async itemsByRowIds(
    query: ProofreadingItemsByRowIdsQuery,
  ): Promise<ProofreadingCacheResult<ProofreadingClientItem[]>> {
    return this.query_current((port) => port.read_items_by_row_ids(query));
  }

  /** 完整条目按需回读数据库，查看数据无需同步质量评估。 */
  public async rawItem(item_id: number): Promise<ProofreadingCacheResult<ProjectItemPublicRecord>> {
    const before = this.cache.snapshot();
    const item = await this.cache.items.readItem(item_id);
    const after = this.cache.snapshot(); // 条目读取可能跨提交，身份和条目修订在读取后复核。
    if (
      before.projectPath !== after.projectPath ||
      before.epoch !== after.epoch ||
      Number(before.sectionRevisions.items ?? 0) !== Number(after.sectionRevisions.items ?? 0)
    ) {
      throw new AppErrors.AppError("request.validation_failed", {
        diagnostic_context: { reason: "stale_proofreading_item", item_id },
      });
    }
    if (item === null) {
      throw new AppErrors.AppError("request.validation_failed", {
        diagnostic_context: { reason: "proofreading_item_not_found", item_id },
      });
    }
    return {
      projectPath: after.projectPath,
      sectionRevisions: after.sectionRevisions,
      data: item, // 数据库读取已产生独立记录，不再与任何缓存共享嵌套引用。
    };
  }

  /**
   * 读取目标条目在同文件自然顺序中的上下文，不改变当前列表视图。
   */
  public async context(
    query: ProofreadingContextQuery,
  ): Promise<ProofreadingCacheResult<ProofreadingContextItem[]>> {
    return this.query_current((port) => port.read_context_items(query));
  }

  /**
   * 基于当前运行态生成筛选面板计数。
   */
  public async filterPanel(
    query: ProofreadingFilterPanelQuery,
  ): Promise<ProofreadingCacheResult<ProofreadingFilterPanelState>> {
    return this.query_current((port) => port.build_filter_panel(query));
  }

  /**
   * 按指定项目清理评估运行态，缺省时清理当前身份。
   */
  public clearProject(projectPath?: string): void {
    const current_path = this.synced_state?.projectId ?? this.sync_job?.key.projectPath;
    if (projectPath !== undefined && current_path !== undefined && current_path !== projectPath)
      return;
    this.cancel_sync();
    if (this.fixed_query_port !== null && current_path !== undefined) {
      this.fixed_query_port.dispose_project(current_path);
    }
    this.drop_query_port(current_path ?? "");
    this.session_key = null;
    this.files_revision = null;
    this.pages_revision = null;
    this.synced_key = null;
    this.synced_state = null;
    this.unavailable_key = null;
    this.unavailable_error = null;
    this.rebuild_attempted_key = null;
  }

  /** 组合根关闭时停止同步并等待生产会话目录删除完成。 */
  public async dispose(): Promise<void> {
    await this.settle_project_sync();
    const current_path = this.synced_state?.projectId;
    if (this.fixed_query_port !== null && current_path !== undefined) {
      this.fixed_query_port.dispose_project(current_path);
    }
    this.drop_query_port(current_path ?? "");
    await this.query_port_close;
    this.session_key = null;
    this.files_revision = null;
    this.pages_revision = null;
    this.synced_key = null;
    this.synced_state = null;
    this.unavailable_key = null;
    this.unavailable_error = null;
    this.rebuild_attempted_key = null;
  }

  /** 停止派发当前同步的源库读取，等在途批次释放连接和游标。 */
  public async settle_project_sync(): Promise<void> {
    this.cancel_sync();
    await this.sync_settled;
  }

  /** 文本依赖变化只撤销评估身份，独立的文件和页面事实可继续复用。 */
  private invalidate_evaluation(): void {
    this.synced_key = null;
    this.cancel_sync();
  }

  private cancel_sync(): void {
    this.sync_job?.controller.abort();
    this.sync_job = null;
  }

  /**
   * 并发查询共用同一次生产会话创建；清理后迟到的会话立即关闭，避免残留目录。
   */
  private async ensure_query_port(): Promise<ProofreadingQueryPort> {
    if (this.fixed_query_port !== null) return this.fixed_query_port;
    if (this.query_port !== null && this.query_port.is_available?.() !== false) {
      return this.query_port;
    }
    if (this.query_port !== null) {
      this.drop_query_port(this.synced_state?.projectId ?? "");
    }
    if (this.query_port_creation !== null) return this.query_port_creation;
    const create = this.create_query_port;
    if (create === null) {
      throw new AppErrors.AppError("runtime.internal_invariant", {
        diagnostic_context: { reason: "proofreading_query_port_source_missing" },
      });
    }
    const epoch = this.query_port_epoch;
    const creation = create().then(async (port) => {
      if (this.query_port_epoch !== epoch) {
        await port.dispose?.();
        throw new AppErrors.AppError("request.validation_failed", {
          diagnostic_context: { reason: "stale_proofreading_query_session" },
        });
      }
      this.query_port = port;
      return port;
    });
    this.query_port_creation = creation;
    try {
      return await creation;
    } finally {
      if (this.query_port_creation === creation) this.query_port_creation = null;
    }
  }

  private require_query_port(): ProofreadingQueryPort {
    const port = this.fixed_query_port ?? this.query_port;
    if (port === null) {
      throw new AppErrors.AppError("runtime.internal_invariant", {
        diagnostic_context: { reason: "proofreading_query_port_missing" },
      });
    }
    return port;
  }

  /**
   * 查询等待期间工程可能被清理；此时返回过期响应比暴露内部端口缺失更符合既有契约。
   */
  private require_query_port_for_read(): ProofreadingQueryPort {
    const port = this.fixed_query_port ?? this.query_port;
    if (port === null) {
      throw new AppErrors.AppError("request.validation_failed", {
        diagnostic_context: { reason: "stale_proofreading_sync" },
      });
    }
    return port;
  }

  /** 丢弃工厂端口及其会话目录；测试注入的 reader 不随生产故障回收。 */
  private drop_query_port(projectId: string): void {
    this.query_port_epoch += 1;
    const port = this.query_port;
    this.query_port = null;
    this.query_port_creation = null;
    if (port === null) return;
    try {
      port.dispose_project(projectId);
    } catch {
      // 关闭失败不能覆盖触发回收的原始错误；残留目录由下次启动回收。
    }
    const close = Promise.resolve(port.dispose?.()).catch(() => undefined);
    this.query_port_close = Promise.all([this.query_port_close, close]).then(() => undefined);
  }

  /**
   * 只有会话自身不可用或首个会话创建失败才撤销整代运行态；查询候选失败
   * 不改变活动缓存。每个身份只允许一次自动重建，再失败则保留原错误直到身份变化。
   */
  private handle_port_failure(keyString: string, cause: unknown): void {
    if (this.create_query_port === null) return;
    const port = this.query_port;
    const unavailable =
      port !== null ? port.is_available?.() === false : is_cache_storage_error(cause);
    if (!unavailable) return;
    const error = AppErrors.is_app_error(cause)
      ? cause
      : new AppErrors.AppError("runtime.internal_invariant", {
          cause,
          diagnostic_context: { reason: "proofreading_query_cache_failed" },
        });
    if (this.rebuild_attempted_key === keyString) {
      this.unavailable_key = keyString;
      this.unavailable_error = error;
    } else {
      this.rebuild_attempted_key = keyString;
    }
    this.drop_query_port(this.synced_state?.projectId ?? "");
    this.synced_key = null;
    this.synced_state = null;
    this.files_revision = null;
    this.pages_revision = null;
  }

  /**
   * 消费提交事实，规范行更新评估，结构或规则变化撤销评估身份。
   */
  public applyChange(
    change: Pick<
      ProjectCommittedChange,
      "projectPath" | "items" | "updatedSections" | "sectionRevisions"
    >,
  ): void {
    if (change.items?.mode !== "delta") {
      if (change.items?.mode === "full") this.files_revision = null;
      if (
        change.items?.mode === "full" ||
        change.updatedSections.includes("quality") ||
        change.updatedSections.includes("project")
      ) {
        this.invalidate_evaluation();
      }
      return;
    }

    const item_change = change.items;
    const current_key = this.synced_key;
    if (current_key === null || this.synced_state === null) {
      this.cancel_sync();
      return;
    }
    if (current_key.projectPath !== change.projectPath) {
      return;
    }
    const next_revisions = this.to_proofreading_revisions(change.sectionRevisions, current_key);
    if (this.should_clear_delta_identity(current_key, next_revisions)) {
      this.invalidate_evaluation();
      return;
    }

    try {
      const port = this.require_query_port();
      const sync_state = port.apply_item_delta({
        projectId: change.projectPath,
        revisions: { ...next_revisions, files: this.synced_state.revisions.files },
        upsertItems: item_change.records.map((item) => this.to_runtime_item(item)),
      });
      this.synced_state = sync_state;
      this.synced_key = { ...current_key, revisions: next_revisions };
    } catch (cause) {
      // 增量应用失败只丢弃派生运行态，下次查询会从权威缓存快照完整重建。
      this.handle_port_failure(JSON.stringify(current_key), cause);
      this.invalidate_evaluation();
    }
  }

  /**
   * 查询前确保当前项目身份已完成同步。
   */
  private async query_current<TData>(
    read: (port: ProofreadingQueryPort) => TData | Promise<TData>,
  ): Promise<ProofreadingCacheResult<TData>> {
    const identity = this.build_identity();
    const sync_state = await this.ensure_synced(identity);
    // 等待期间源事实可能前进；查询只组装与已发布评估同一修订的正文。
    this.assert_query_identity(identity, sync_state);
    const port = this.require_query_port_for_read();
    try {
      const data = await read(port);
      // 异步读取期间工程、修订或生产端口可能已变化；迟到结果不能标记为当前身份。
      const latest = this.synced_state;
      if (
        latest === null ||
        JSON.stringify(this.synced_key) !== identity.keyString ||
        (this.create_query_port !== null && this.query_port !== port)
      ) {
        throw new AppErrors.AppError("request.validation_failed", {
          diagnostic_context: { reason: "stale_proofreading_sync" },
        });
      }
      this.assert_query_identity(identity, latest);
      return this.with_identity(identity, data, latest.revisions);
    } catch (cause) {
      this.handle_port_failure(identity.keyString, cause);
      throw cause;
    }
  }

  /** 轻量复核查询身份，避免为每次热查询重建完整文件上下文。 */
  private assert_query_identity(
    identity: ProofreadingCacheIdentity,
    sync_state: ProofreadingSyncState,
  ): void {
    const snapshot = this.cache.snapshot();
    const revisions = this.cache.readSectionRevisions();
    const languages = this.cache.languages.readBlock();
    if (
      snapshot.projectPath !== identity.key.projectPath ||
      snapshot.epoch !== identity.key.sessionEpoch ||
      Number(revisions.items ?? 0) !== sync_state.revisions.items ||
      Number(revisions.quality ?? 0) !== sync_state.revisions.quality ||
      Number(revisions.proofreading ?? 0) !== sync_state.revisions.proofreading ||
      Number(revisions.files ?? 0) !== sync_state.revisions.files ||
      languages.source_language !== identity.key.processingConfig.source_language ||
      languages.target_language !== identity.key.processingConfig.target_language
    ) {
      throw new AppErrors.AppError("request.validation_failed", {
        diagnostic_context: { reason: "stale_proofreading_sync" },
      });
    }
  }

  /**
   * 同一身份复用进行中的 `Promise`。新身份经 worker 和查询端口重建。
   */
  private async ensure_synced(identity: ProofreadingCacheIdentity): Promise<ProofreadingSyncState> {
    if (this.unavailable_key === identity.keyString) {
      throw this.unavailable_error!;
    }
    const session_key = JSON.stringify([identity.key.projectPath, identity.key.sessionEpoch]);
    if (this.session_key !== session_key) {
      this.clearProject();
      this.session_key = session_key;
    }
    if (this.synced_key !== null && JSON.stringify(this.synced_key) === identity.keyString) {
      if (this.synced_state !== null) {
        try {
          return await this.sync_content();
        } catch (cause) {
          // 热查询复用既有运行态，但文件/页面同步失败同样需要按端口故障处理。
          this.handle_port_failure(identity.keyString, cause);
          throw cause;
        }
      }
    }
    if (this.sync_job?.keyString === identity.keyString) return this.sync_job.promise;
    this.cancel_sync();
    const controller = new AbortController();
    const previous = this.sync_settled;
    const promise = previous.then(() => this.build_full(identity, controller.signal));
    const job = { key: identity.key, keyString: identity.keyString, controller, promise };
    this.sync_job = job;
    // 结算屏障只负责资源顺序；业务错误仍由原始 Promise 交给查询拥有者。
    this.sync_settled = promise.then(
      () => undefined,
      () => undefined,
    );
    try {
      const state = await promise;
      this.unavailable_key = null;
      this.unavailable_error = null;
      return state;
    } catch (cause) {
      this.handle_port_failure(identity.keyString, cause);
      throw cause;
    } finally {
      if (this.sync_job === job) this.sync_job = null;
    }
  }

  private assert_sync_current(identity: ProofreadingCacheIdentity, signal: AbortSignal): void {
    const current = this.cache.snapshot();
    if (
      signal.aborted ||
      current.projectPath !== identity.key.projectPath ||
      current.epoch !== identity.key.sessionEpoch ||
      this.build_identity().keyString !== identity.keyString
    ) {
      throw new AppErrors.AppError("request.validation_failed", {
        diagnostic_context: { reason: "stale_proofreading_sync" },
      });
    }
  }

  private async build_full(
    identity: ProofreadingCacheIdentity,
    signal: AbortSignal,
  ): Promise<ProofreadingSyncState> {
    this.assert_sync_current(identity, signal);
    const port = await this.ensure_query_port();
    this.assert_sync_current(identity, signal);
    const header = this.build_sync_header(identity);
    const builder = port.begin_evaluated_full(header);
    let cursor: AsyncIterableIterator<ProofreadingItemRecord[]> | null = null;
    try {
      cursor = this.cache.items.readBatches(PROOFREADING_BATCH_BUDGET, (item) =>
        this.to_runtime_item(item),
      );
      await this.worker_client.runProofreading({
        header,
        batches: this.read_sync_batches(identity, signal, cursor),
        signal,
        accept: (items, result) => {
          this.assert_sync_current(identity, signal);
          builder.append(items, result);
        },
      });
      this.assert_sync_current(identity, signal);
      this.synced_state = builder.commit();
      this.synced_key = identity.key;
      return await this.sync_content();
    } finally {
      await cursor?.return?.();
      builder.dispose();
    }
  }

  private async *read_sync_batches(
    identity: ProofreadingCacheIdentity,
    signal: AbortSignal,
    cursor: AsyncIterableIterator<ProofreadingItemRecord[]>,
  ): AsyncIterableIterator<ProofreadingItemRecord[]> {
    try {
      while (true) {
        this.assert_sync_current(identity, signal);
        const next = await cursor.next();
        if (next.done) return;
        yield next.value;
      }
    } finally {
      await cursor.return?.();
    }
  }

  /** 文件与页面独立同步，文本评估完成后读取最新排列，避免迟到结果恢复旧顺序。 */
  private async sync_content(): Promise<ProofreadingSyncState> {
    const port = this.require_query_port();
    const revisions = this.cache.readSectionRevisions();
    const files_revision = Number(revisions.files ?? 0);
    const pages_revision = Number(revisions.pdf ?? 0);
    if (this.files_revision !== files_revision) {
      this.synced_state = port.sync_files(this.cache.files.readFileEntries(), files_revision);
      this.files_revision = files_revision;
    }
    if (this.pages_revision !== pages_revision) {
      const before = this.cache.snapshot();
      const key = this.synced_key;
      const pages = await this.read_pages(before.projectPath);
      const after = this.cache.snapshot();
      // 数据库排队期间工程或修订可能变化，迟到页面不能写回旧索引。
      if (
        key !== this.synced_key ||
        before.epoch !== after.epoch ||
        before.projectPath !== after.projectPath ||
        Number(after.sectionRevisions.pdf ?? 0) !== pages_revision ||
        Number(after.sectionRevisions.files ?? 0) !== files_revision
      ) {
        throw new AppErrors.AppError("request.validation_failed", {
          diagnostic_context: { reason: "stale_proofreading_sync" },
        });
      }
      this.synced_state = port.sync_pages(pages, pages_revision);
      this.pages_revision = pages_revision;
    }
    return this.synced_state!;
  }

  /** 用会话身份、依赖修订和文本处理配置构造同步身份。 */
  private build_identity(): ProofreadingCacheIdentity {
    const sectionRevisions = this.cache.readSectionRevisions();
    const snapshot = this.cache.snapshot();
    if (snapshot.projectPath === "") {
      throw new AppErrors.AppError("project.not_loaded");
    }
    const languages = this.cache.languages.readBlock();
    const processingConfig: TextProcessingConfig = {
      ...normalize_text_processing_config({
        source_language: languages.source_language,
        target_language: languages.target_language,
      }),
      // 排列变化不重评估文本，但实际参与判定的格式上下文变化必须撤销旧构建。
      file_contexts: Object.fromEntries(
        this.cache.files
          .readFileEntries()
          .toSorted((a, b) => (a.rel_path < b.rel_path ? -1 : a.rel_path > b.rel_path ? 1 : 0))
          .map((file) => [
            file.rel_path,
            { file_type: file.file_type, game_engine: file.game_engine },
          ]),
      ),
    };
    const revisions = {
      items: Number(sectionRevisions.items ?? 0),
      quality: Number(sectionRevisions.quality ?? 0),
      proofreading: Number(sectionRevisions.proofreading ?? 0),
    };
    const key: ProofreadingCacheKey = {
      projectPath: snapshot.projectPath,
      sessionEpoch: snapshot.epoch,
      revisions,
      processingConfig,
    };
    return {
      key,
      keyString: JSON.stringify(key),
      sectionRevisions,
    };
  }

  /** 作业头只包含固定身份与规则；正文从批次游标读取，热查询也不生成全量输入。 */
  private build_sync_header(identity: ProofreadingCacheIdentity): ProofreadingSyncHeader {
    return {
      projectId: identity.key.projectPath,
      revisions: { ...identity.key.revisions, files: Number(identity.sectionRevisions.files ?? 0) },
      total_item_count: this.cache.snapshot().itemCount,
      quality: structuredClone(this.cache.quality.readBlock()),
      processingConfig: structuredClone(identity.key.processingConfig),
    };
  }

  /**
   * 响应绑定实际同步快照的修订号，避免等待期间的新修订给旧结果背书。
   */
  private with_identity<TData>(
    identity: {
      key: ProofreadingCacheKey;
      sectionRevisions: ProjectDataSectionRevisions;
    },
    data: TData,
    revisions: ProofreadingSyncState["revisions"],
  ): ProofreadingCacheResult<TData> {
    if (
      this.session_key !== JSON.stringify([identity.key.projectPath, identity.key.sessionEpoch])
    ) {
      throw new AppErrors.AppError("request.validation_failed", {
        diagnostic_context: { reason: "stale_proofreading_sync" },
      });
    }
    return {
      projectPath: identity.key.projectPath,
      sectionRevisions: { ...identity.sectionRevisions, ...revisions },
      data,
    };
  }

  /**
   * 将基础 item 缓存收窄为校对列表需要的稳定字段。
   */
  private to_runtime_item(item: Readonly<ProjectItemPublicRecord>): ProofreadingItemRecord {
    return {
      item_id: item.item_id,
      file_path: item.file_path,
      internal_file_path: this.read_internal_file_path(item),
      row_number: item.row_number,
      src: item.src,
      dst: item.dst,
      name_src: normalize_item_name_field(item["name_src"]),
      name_dst: normalize_item_name_field(item["name_dst"]),
      status: item.status,
      file_type: item.file_type,
    };
  }

  /** 格式定位信息只在校对入口解释，普通格式与缺少定位的内容归入无内部路径分组。 */
  private read_internal_file_path(item: Readonly<ProjectItemPublicRecord>): string | null {
    if (is_game_file_type(item.file_type))
      return GAME_ENGINES[item.file_type].read_metadata(item.extra_field).internal_file_path;
    const extra = read_json_record(item["extra_field"]);
    const value =
      item["file_type"] === "TRANS"
        ? read_json_record(extra["trans_ref"])["file_key"]
        : item["file_type"] === "EPUB"
          ? read_json_record(extra["epub"])["doc_path"]
          : null;
    return typeof value === "string" && value !== "" ? value : null;
  }

  /**
   * 质量或倒退 revision 变化需要丢弃当前增量身份。
   */
  private should_clear_delta_identity(
    current_key: ProofreadingCacheKey,
    next_revisions: ProofreadingCacheKey["revisions"],
  ): boolean {
    return (
      next_revisions.quality !== current_key.revisions.quality ||
      next_revisions.items < current_key.revisions.items ||
      next_revisions.proofreading < current_key.revisions.proofreading
    );
  }

  /**
   * 将全局 section revision 收窄成校对运行态关心的三个分区。
   */
  private to_proofreading_revisions(
    sectionRevisions: ProjectDataSectionRevisions,
    current_key: ProofreadingCacheKey,
  ): ProofreadingCacheKey["revisions"] {
    return {
      items: this.read_number(sectionRevisions.items, current_key.revisions.items),
      quality: this.read_number(sectionRevisions.quality, current_key.revisions.quality),
      proofreading: this.read_number(
        sectionRevisions.proofreading,
        current_key.revisions.proofreading,
      ),
    };
  }

  /**
   * revision、行号和计数统一收窄为非负整数。
   */
  private read_number(value: unknown, fallback: number): number {
    const parsed = Number(value ?? fallback);
    return Number.isFinite(parsed) ? Math.max(0, Math.trunc(parsed)) : fallback;
  }
}

/** 首个会话创建没有端口可检查时，用公开错误码判断是否属于存储不可用。 */
function is_cache_storage_error(cause: unknown): boolean {
  return (
    AppErrors.is_app_error(cause) &&
    (cause.code === "file.io_failed" ||
      cause.code === "file.invalid_structure" ||
      cause.code === "database.busy")
  );
}
