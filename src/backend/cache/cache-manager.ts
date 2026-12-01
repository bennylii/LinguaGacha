import type { PDFSummary } from "../../shared/pdf";
import { AppError } from "../../shared/error";
import type { ProjectItemPublicRecord } from "../../domain/item";
import type { ProjectDatabase, ProjectItemWindow } from "../database/database-operations";
import { ProjectItemTextReader } from "../database/project-item-text-reader";
import type { LogManager } from "../log/log-manager";
import {
  ProjectDataReader,
  create_empty_quality_rule_block,
  type ProjectDataSnapshot,
} from "../project/project-data-reader";
import type {
  ProjectCommittedChange,
  ProjectCommittedItems,
} from "../project/project-committed-change";
import type { ComputeWorkerClient } from "../worker/compute-worker-client";
import { type QualityRuleBlock } from "../../shared/quality/quality-rule-state";
import { create_empty_project_prompts, type ProjectPrompts } from "../../domain/prompt";
import {
  DEFAULT_PROJECT_LANGUAGE_SETTINGS,
  type ProjectLanguageSettings,
} from "../../domain/project-settings";
import type {
  ProofreadingTextIdentity,
  ProofreadingTextSource,
} from "../../shared/proofreading/proofreading-types";
import type { ProjectDataSectionRevisions } from "../../shared/project-event";
import type {
  CacheFreshness,
  CacheReadPort,
  CacheSnapshot,
  ItemBatchBudget,
  ItemBatchProjection,
  ProjectItemTextReaderPort,
} from "./cache-types";
import { FileCache } from "./file-cache";
import { ProofreadingCache } from "./proofreading-cache";
import { QualityRuleStatisticsCache } from "./quality-rule-statistics-cache";
import { ProofreadingQuerySession } from "../database/proofreading-query-session";
import { default_native_fs, type NativeFs } from "../../native/native-fs";

/** 任务启动快照沿用质量统计的窗口预算，避免一次解析整个工程条目。 */
const TRANSLATION_ITEMS_WINDOW_BUDGET: ItemBatchBudget = Object.freeze({
  max_items: 20_000,
  max_bytes: 16 * 1024 * 1024,
});

/**
 * 数据块缓存只隔离顶层对象，嵌套 JSON 按不可变值使用。
 */
class ProjectDataBlockCache<T extends object> {
  private block: T; // 当前块的替换与清理由本缓存拥有。

  /** 恢复钩子由组合根提供，每次读取先确认热缓存可用。 */
  public constructor(
    private readonly before_read: () => void,
    private readonly create_empty: () => T,
  ) {
    this.block = create_empty();
  }

  /** 替换时隔离顶层引用，嵌套项目事实按不可变值共享。 */
  public replace(block: T): void {
    this.block = { ...block };
  }

  /** 工程卸载时释放该数据块。 */
  public clear(): void {
    this.block = this.create_empty();
  }

  /** 恢复完成后返回顶层副本，避免调用者修改缓存结构。 */
  public readBlock(): T {
    this.before_read();
    return { ...this.block };
  }
}

/**
 * CacheManager 是 loaded project 的 session 热读缓存组合根。
 */
export class CacheManager implements CacheReadPort {
  private readonly database: ProjectDatabase;
  private readonly native_fs: NativeFs;
  private readonly log_manager: Pick<LogManager, "warning" | "error"> | null; // 恢复失败只记录诊断。
  private project_path = ""; // 空字符串表示当前无 loaded project 缓存。
  private epoch = 0; // 每次完整热机递增，视图缓存用它隔离旧身份。
  private freshness: CacheFreshness = "empty"; // 读取前用 freshness 判断是否需要恢复。
  private section_revisions: ProjectDataSectionRevisions = {}; // 对外暴露的 section revision 快照。
  private item_count = 0; // 条目只按窗口读取，计数随完整快照和全量替换推进。
  private text_reader: ProjectItemTextReaderPort | null = null; // 校对同步正文按需打开只读连接。
  private paused_read_path: string | null = null; // 工程收尾期间禁止缓存消费者重开旧句柄。
  private readonly create_text_reader: (projectPath: string) => ProjectItemTextReaderPort;
  public readonly items: CacheReadPort["items"];
  public readonly files = new FileCache(() => this.recover_if_needed());
  public readonly pdf = new ProjectDataBlockCache<Record<string, PDFSummary>>(
    () => this.recover_if_needed(),
    () => ({}),
  );
  public readonly quality = new ProjectDataBlockCache<QualityRuleBlock>(
    () => this.recover_if_needed(),
    create_empty_quality_rule_block,
  );
  public readonly prompts = new ProjectDataBlockCache<ProjectPrompts>(
    () => this.recover_if_needed(),
    create_empty_project_prompts,
  );
  public readonly languages = new ProjectDataBlockCache<ProjectLanguageSettings>(
    () => this.recover_if_needed(),
    () => DEFAULT_PROJECT_LANGUAGE_SETTINGS,
  );

  public readonly proofreading: ProofreadingCache;
  public readonly qualityStatistics: QualityRuleStatisticsCache;

  /**
   * 构造所有子缓存，并把可恢复读取钩子下发给轻量 block 缓存。
   */
  public constructor(options: {
    database: ProjectDatabase;
    logManager: Pick<LogManager, "warning" | "error"> | null;
    workerClient: ComputeWorkerClient;
    queryCacheRootDir?: () => string | null; // 生产组合根提供会话根；测试缺省使用内存会话。
    nativeFs?: NativeFs;
    createTextReader?: (projectPath: string) => ProjectItemTextReaderPort; // 测试注入内存正文源。
  }) {
    this.database = options.database;
    this.log_manager = options.logManager;
    const native_fs = options.nativeFs ?? default_native_fs;
    this.native_fs = native_fs;
    this.create_text_reader =
      options.createTextReader ??
      ((projectPath) => new ProjectItemTextReader(projectPath, { nativeFs: native_fs }));
    this.items = {
      readItem: (itemId) => this.read_item(itemId),
      readBatches: (budget, project) =>
        this.read_item_batches(this.project_path, this.epoch, budget, project),
    };
    const text_source: ProofreadingTextSource = {
      // 正文只在窗口、搜索、排序和上下文组装时读取；评估修订前进后拒绝混用旧评估。
      readItemText: (item_id, identity) => {
        this.assert_text_identity(identity, item_id);
        return this.require_text_reader().readItemText(item_id);
      },
      // warning 页命中行稀疏，按 id 批量读取，语义与单条读取一致。
      readItemTexts: (item_ids, identity) => {
        this.assert_text_identity(identity, item_ids[0] ?? 0);
        return this.require_text_reader().readItemTexts(item_ids);
      },
      // 字面量搜索在原始 JSON 层安全预过滤，避免对确定不命中的行做完整 JSON 解析。
      readItemTextsForLiteralSearch: (item_ids, prefilter, identity) => {
        this.assert_text_identity(identity, item_ids[0] ?? 0);
        const reader = this.require_text_reader();
        if (typeof reader.readItemTextsForLiteralSearch === "function") {
          return reader.readItemTextsForLiteralSearch(item_ids, prefilter);
        }
        const candidates = reader.readItemTexts(item_ids);
        let missing_item_id: number | null = null;
        for (const item_id of item_ids) {
          if (!candidates.has(item_id)) {
            missing_item_id = item_id;
            break;
          }
        }
        return { candidates, missing_item_id };
      },
    };
    this.proofreading = new ProofreadingCache({
      cache: this,
      workerClient: options.workerClient,
      createQueryPort: () =>
        ProofreadingQuerySession.create({
          root_dir: options.queryCacheRootDir?.() ?? null,
          native_fs,
          text_source,
          read_files: () => this.files.readFileEntries(),
        }),
      readPages: async (projectPath) => {
        this.assert_project_reads_active(projectPath);
        return await this.database.read_pdf_documents(projectPath);
      },
    });
    this.qualityStatistics = new QualityRuleStatisticsCache({
      cache: this,
      workerClient: options.workerClient,
    });
  }

  /**
   * 为当前项目执行完整热机，后续 query 可走内存读取。
   */
  public async warmProject(project_path: string): Promise<void> {
    await this.rebuild_full_project_cache(project_path.trim());
  }

  /** 仅安装已提交快照，生命周期准备失败时不得调用。 */
  public installProject(project_path: string, snapshot: ProjectDataSnapshot): void {
    const normalized_path = project_path.trim();
    this.close_text_reader();
    this.paused_read_path = null;
    this.project_path = normalized_path;
    this.epoch += 1;
    this.freshness = "recoverable_error"; // 安装中断后，下次读取必须重建全部基础事实。
    this.item_count = snapshot.item_count;
    this.text_reader = this.create_text_reader(normalized_path);
    this.files.replace(snapshot.files);
    this.pdf.replace(snapshot.pdf);
    this.quality.replace(snapshot.quality);
    this.prompts.replace(snapshot.prompts);
    this.languages.replace(snapshot.languages);
    this.qualityStatistics.clear();
    this.proofreading.clearProject();
    this.section_revisions = { ...snapshot.section_revisions };
    this.freshness = "fresh";
  }

  /**
   * 只清理当前项目，避免迟到卸载事件清除新工程缓存。
   */
  public clearProject(project_path?: string): void {
    const previous_project_path = this.project_path;
    if (
      project_path !== undefined &&
      previous_project_path !== "" &&
      !this.is_same_project_path(previous_project_path, project_path)
    ) {
      return;
    }
    this.close_text_reader();
    this.paused_read_path = null;
    this.project_path = "";
    this.epoch += 1;
    this.freshness = "empty";
    this.item_count = 0;
    this.files.clear();
    this.pdf.clear();
    this.quality.clear();
    this.prompts.clear();
    this.languages.clear();
    this.qualityStatistics.clear();
    this.proofreading.clearProject(
      project_path === undefined ? undefined : previous_project_path || project_path.trim(),
    );
    this.section_revisions = {};
  }

  /** 保留公开缓存事实，暂停旧工程的分批读取并撤下长寿命正文句柄。 */
  public async pauseProjectReads(project_path: string): Promise<() => void> {
    if (!this.is_same_project_path(this.project_path, project_path)) return () => {};
    const target_path = this.project_path;
    this.paused_read_path = target_path;
    const resume = () => {
      if (
        this.paused_read_path !== null &&
        this.is_same_project_path(this.paused_read_path, target_path)
      ) {
        this.paused_read_path = null;
      }
    };
    try {
      await this.proofreading.settle_project_sync();
      this.close_text_reader();
      return resume;
    } catch (error) {
      resume();
      throw error;
    }
  }

  /**
   * 组合根关闭时释放校对查询会话和正文只读连接；数据库与 worker 由外层负责。
   */
  public async dispose(): Promise<void> {
    this.paused_read_path = this.project_path;
    try {
      await this.proofreading.dispose();
    } finally {
      this.close_text_reader();
    }
  }

  /**
   * 将提交结果应用到缓存，失败时等待数据库重建后报告原始错误。
   */
  public async applyCommittedChange(committed: ProjectCommittedChange): Promise<void> {
    if (!this.is_same_project_path(committed.projectPath, this.project_path)) return;
    try {
      if (committed.items !== undefined) this.apply_committed_items(committed.items);
      if (committed.files !== undefined) this.files.replace(committed.files);
      if (committed.pdf !== undefined) this.pdf.replace(committed.pdf);
      if (committed.quality !== undefined) this.quality.replace(committed.quality);
      if (committed.prompts !== undefined) this.prompts.replace(committed.prompts);
      if (committed.languages !== undefined) this.languages.replace(committed.languages);
      // 基础事实、修订与视图失效同步切换，读取不会跨越两次提交。
      this.section_revisions = { ...committed.sectionRevisions };
      this.proofreading.applyChange(committed);
      this.qualityStatistics.applyChange(committed);
    } catch (cause) {
      this.mark_recoverable_error(committed);
      try {
        await this.rebuild_full_project_cache(committed.projectPath);
      } catch (recovery) {
        throw new AggregateError([cause, recovery], "Cache recovery failed.");
      }
      throw cause;
    }
  }

  /**
   * 读取当前缓存掌握的 section revision。
   */
  public readSectionRevisions(): ProjectDataSectionRevisions {
    this.recover_if_needed();
    return { ...this.section_revisions };
  }

  /**
   * 按持久 id 游标读取有界 item 窗口；修订一致性由调用方守卫。
   */
  public readItemWindow(
    after_item_id: number,
    budget: ItemBatchBudget,
  ): Promise<ProjectItemWindow> {
    if (this.project_path === "") throw new AppError("project.not_loaded");
    this.assert_project_reads_active(this.project_path);
    return this.database.read_items_window(this.project_path, after_item_id, budget);
  }

  /**
   * 任务启动时从已提交事实冻结完整条目快照；不从热缓存复制常驻条目。
   * 所有窗口在同一个数据库读取作用域内完成，避免目标与上下文混入中途提交。
   */
  public readTranslationItems(): Promise<ProjectItemPublicRecord[]> {
    this.recover_if_needed();
    if (this.project_path === "") throw new AppError("project.not_loaded");
    this.assert_project_reads_active(this.project_path);
    return this.database.read(this.project_path, (reader) =>
      new ProjectDataReader(reader).read_items_snapshot(
        this.project_path,
        TRANSLATION_ITEMS_WINDOW_BUDGET,
      ),
    );
  }

  /**
   * 单条条目按需回读数据库，不保留全量镜像。
   */
  private async read_item(item_id: number): Promise<ProjectItemPublicRecord | null> {
    this.recover_if_needed();
    const project_path = this.project_path;
    if (project_path === "") throw new AppError("project.not_loaded");
    this.assert_project_reads_active(project_path);
    const records = await this.database.read(project_path, (reader) =>
      new ProjectDataReader(reader).build_item_records_by_ids(project_path, [item_id]),
    );
    // 读取期间工程可能已切换；迟到结果不能标记为当前身份。
    if (project_path !== this.project_path) {
      throw new AppError("runtime.cancelled", {
        diagnostic_context: { reason: "stale_item_read", item_id },
      });
    }
    return records[0] ?? null;
  }

  /**
   * 每个窗口单独取得数据库读取作用域，批次之间允许提交推进；游标跨作用域时用工程身份拒绝混读。
   */
  private async *read_item_batches<T>(
    project_path: string,
    epoch: number,
    budget: ItemBatchBudget,
    project: ItemBatchProjection<T>,
  ): AsyncIterableIterator<T[]> {
    this.recover_if_needed();
    if (project_path === "") throw new AppError("project.not_loaded");
    let after_item_id = 0;
    while (true) {
      this.assert_project_reads_active(project_path);
      this.assert_batch_epoch(epoch);
      const window = await this.database.read(project_path, (reader) =>
        new ProjectDataReader(reader).read_item_window(project_path, after_item_id, budget),
      );
      this.assert_project_reads_active(project_path);
      this.assert_batch_epoch(epoch);
      if (window.items.length === 0) return;
      after_item_id = window.next_item_id;
      // 投影先于隔离复制，完整记录只在当前窗口内借读。
      yield window.items.map((item) => structuredClone(project(item)));
    }
  }

  /** 条目提交后丢弃正文分块；完整替换同时推进条目计数。 */
  private apply_committed_items(change: ProjectCommittedItems): void {
    if (change.mode === "full") this.item_count = change.itemCount;
    this.text_reader?.invalidate();
  }

  /** 正文读取必须与已发布评估同一修订，源前进后拒绝混读旧正文。 */
  private assert_text_identity(identity: ProofreadingTextIdentity, item_id: number): void {
    const revisions = this.readSectionRevisions();
    if (
      this.project_path !== identity.projectId ||
      Number(revisions.items ?? 0) !== identity.revisions.items
    ) {
      throw new AppError("request.validation_failed", {
        diagnostic_context: { reason: "stale_proofreading_text", item_id },
      });
    }
  }

  /** 构造正文读取器不打开连接；首次正文读取才建立只读句柄。 */
  private require_text_reader(): ProjectItemTextReaderPort {
    if (this.project_path === "") throw new AppError("project.not_loaded");
    this.assert_project_reads_active(this.project_path);
    if (this.text_reader === null) this.text_reader = this.create_text_reader(this.project_path);
    return this.text_reader;
  }

  private close_text_reader(): void {
    this.text_reader?.close();
    this.text_reader = null;
  }

  private assert_batch_epoch(epoch: number): void {
    if (epoch !== this.epoch) {
      throw new AppError("runtime.cancelled", {
        diagnostic_context: { reason: "stale_item_batch_cursor" },
      });
    }
  }

  private is_same_project_path(left: string, right: string): boolean {
    const normalized_left = left.trim();
    const normalized_right = right.trim();
    if (normalized_left === "" || normalized_right === "") {
      return false;
    }
    return (
      this.native_fs.to_identity_path(normalized_left) ===
      this.native_fs.to_identity_path(normalized_right)
    );
  }

  private assert_project_reads_active(project_path: string): void {
    if (
      this.paused_read_path !== null &&
      this.is_same_project_path(project_path, this.paused_read_path)
    ) {
      throw new AppError("runtime.cancelled", {
        diagnostic_context: { reason: "project_checkpoint_in_progress" },
      });
    }
  }

  /**
   * 返回项目身份、热机世代和 item 数量的轻量快照。
   */
  public snapshot(): CacheSnapshot {
    return {
      projectPath: this.project_path,
      epoch: this.epoch,
      freshness: this.freshness,
      sectionRevisions: { ...this.section_revisions },
      itemCount: this.item_count,
    };
  }

  /**
   * 从数据库重建所有基础缓存，读取完成后一次安装。
   */
  private async rebuild_full_project_cache(project_path: string): Promise<void> {
    const snapshot = await this.database.read(project_path, (reader) =>
      new ProjectDataReader(reader).read_snapshot(project_path),
    );
    this.installProject(project_path, snapshot);
  }

  /**
   * 重建失败时阻止同步读取旧事实，调用方按已提交语义重载。
   */
  private recover_if_needed(): void {
    if (this.freshness !== "recoverable_error") {
      return;
    }
    if (this.project_path === "") {
      return;
    }
    throw new AppError("data.committed_sync_failed", {
      public_details: { committed: true, action: "reload_project" },
    });
  }

  /**
   * 标记可恢复错误并记录提交来源，由写入口统一报告提交后失败。
   */
  private mark_recoverable_error(event: ProjectCommittedChange): void {
    this.freshness = "recoverable_error";
    this.log_manager?.warning("CacheManager 缓存维护失败，正在从数据库重建。", {
      source: "cache-manager",
      context: {
        sections: event.updatedSections,
        change_source: event.source,
        project_path: event.projectPath,
      },
    });
  }
}
