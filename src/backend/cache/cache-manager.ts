import type { PDFSummary } from "../../shared/pdf";
import { AppError } from "../../shared/error";
import { normalize_item_name_field, type ProjectItemPublicRecord } from "../../domain/item";
import type { ProjectDatabase, ProjectItemWindow } from "../database/database-operations";
import type { LogManager } from "../log/log-manager";
import {
  ProjectDataReader,
  create_empty_quality_rule_block,
  type ProjectDataSnapshot,
} from "../project/project-data-reader";
import type { ProjectCommittedChange } from "../project/project-committed-change";
import type { ComputeWorkerClient } from "../worker/compute-worker-client";
import { type QualityRuleBlock } from "../../shared/quality/quality-rule-state";
import { create_empty_project_prompts, type ProjectPrompts } from "../../domain/prompt";
import {
  DEFAULT_PROJECT_LANGUAGE_SETTINGS,
  type ProjectLanguageSettings,
} from "../../domain/project-settings";
import type { ProofreadingTextSource } from "../../shared/proofreading/proofreading-types";
import type { ProjectDataSectionRevisions } from "../../shared/project-event";
import type { CacheFreshness, CacheReadPort, CacheSnapshot, ItemBatchBudget } from "./cache-types";
import { FileCache } from "./file-cache";
import { ItemCache } from "./item-cache";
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
  private readonly log_manager: Pick<LogManager, "warning" | "error"> | null; // 恢复失败只记录诊断。
  private project_path = ""; // 空字符串表示当前无 loaded project 缓存。
  private epoch = 0; // 每次完整热机递增，视图缓存用它隔离旧身份。
  private freshness: CacheFreshness = "empty"; // 读取前用 freshness 判断是否需要恢复。
  private section_revisions: ProjectDataSectionRevisions = {}; // 对外暴露的 section revision 快照。
  public readonly items = new ItemCache(() => this.recover_if_needed());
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
  }) {
    this.database = options.database;
    this.log_manager = options.logManager;
    const native_fs = options.nativeFs ?? default_native_fs;
    const text_source: ProofreadingTextSource = {
      // 正文只在窗口、搜索、排序和上下文组装时读取；评估修订前进后拒绝混用旧评估。
      readItemText: (item_id, identity) => {
        const revisions = this.readSectionRevisions();
        if (
          this.project_path !== identity.projectId ||
          Number(revisions.items ?? 0) !== identity.revisions.items
        ) {
          throw new AppError("request.validation_failed", {
            diagnostic_context: { reason: "stale_proofreading_text", item_id },
          });
        }
        const item = this.items.readItem(item_id);
        if (item === null) return null;
        return {
          src: item.src,
          dst: item.dst,
          name_src: normalize_item_name_field(item.name_src),
          name_dst: normalize_item_name_field(item.name_dst),
        };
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
      readPages: (projectPath) => this.database.read_pdf_documents(projectPath),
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
    await this.rebuild_full_project_cache(project_path);
  }

  /** 仅安装已提交快照，生命周期准备失败时不得调用。 */
  public installProject(project_path: string, snapshot: ProjectDataSnapshot): void {
    this.project_path = project_path;
    this.epoch += 1;
    this.freshness = "recoverable_error"; // 安装中断后，下次读取必须重建全部基础事实。
    this.items.replace(snapshot.items);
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
    if (
      project_path !== undefined &&
      this.project_path !== "" &&
      this.project_path !== project_path
    ) {
      return;
    }
    this.project_path = "";
    this.epoch += 1;
    this.freshness = "empty";
    this.items.clear();
    this.files.clear();
    this.pdf.clear();
    this.quality.clear();
    this.prompts.clear();
    this.languages.clear();
    this.qualityStatistics.clear();
    this.proofreading.clearProject(project_path);
    this.section_revisions = {};
  }

  /**
   * 组合根关闭时释放校对查询会话；数据库与 worker 由外层负责。
   */
  public async dispose(): Promise<void> {
    await this.proofreading.dispose();
  }

  /**
   * 将提交结果应用到缓存，失败时等待数据库重建后报告原始错误。
   */
  public async applyCommittedChange(committed: ProjectCommittedChange): Promise<void> {
    if (committed.projectPath !== this.project_path) return;
    try {
      if (committed.items !== undefined) this.items.applyChange(committed.items);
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

  /** 缓存范围携带修订，事务只在相同版本下采用候选 ID。 */
  public readItemWriteScope(
    project_path: string,
    ids: readonly number[],
  ): { ids: number[]; revision: number } | null {
    this.recover_if_needed();
    if (project_path !== this.project_path || this.freshness !== "fresh") return null;
    return { ids: this.items.readWriteScope(ids), revision: this.section_revisions.items ?? 0 };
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
    return this.database.read_items_window(this.project_path, after_item_id, budget);
  }

  /**
   * 任务启动时从已提交事实冻结完整条目快照；不读取常驻 ItemCache。
   * 所有窗口在同一个数据库读取作用域内完成，避免目标与上下文混入中途提交。
   */
  public readTranslationItems(): Promise<ProjectItemPublicRecord[]> {
    this.recover_if_needed();
    if (this.project_path === "") throw new AppError("project.not_loaded");
    return this.database.read(this.project_path, (reader) =>
      new ProjectDataReader(reader).read_items_snapshot(
        this.project_path,
        TRANSLATION_ITEMS_WINDOW_BUDGET,
      ),
    );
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
      itemCount: this.items.size(),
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
