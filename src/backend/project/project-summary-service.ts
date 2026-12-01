import type { ProjectFileRecord } from "./project-file-records";
import {
  build_project_translation_stats_from_counts,
  calculate_completion_percent,
  create_project_translation_status_counts,
  merge_project_translation_status_counts,
  type ProjectTranslationStatusCounts,
} from "../../shared/project-translation-stats";
import type { ProjectDatabase } from "../database/database-operations";
import type { PDFSummary } from "../../shared/pdf";
import type {
  WorkbenchFileEntry,
  WorkbenchFileProgress,
  WorkbenchQueryResponse,
} from "../../shared/workbench/workbench-query";
import type { ProjectTranslationStatsResponse } from "../../shared/project-translation-stats";
import { build_section_revisions_from_meta, type ProjectDataSection } from "./project-data-reader";
import * as AppErrors from "../../shared/error";
import {
  ProjectStatusCountsCache,
  type ProjectStatusCountsRead,
  type ProjectStatusCountsReader,
} from "./project-status-counts-cache";

import type { ProjectSessionState } from "./project-session-state";

// 状态计数和文件快照分属两个连接；持续写入时最多读取三次，避免工作台请求无限追新修订。
const MAX_STATUS_COUNTS_READS = 3;
const MAX_WORKBENCH_SNAPSHOT_ATTEMPTS = 3;

/**
 * 后端查询服务从已提交数据库事实读取轻量统计，并返回页面级快照。
 */
export class ProjectSummaryService {
  private readonly status_counts: ProjectStatusCountsCache;
  private readonly unsubscribe_session: () => void;

  /**
   * session_state 提供工程身份，database 提供资产顺序、PDF 摘要与修订，
   * status_counts 在独立只读连接中聚合条目状态并按 revision 复用。
   * 会话换代时缓存取消未派发扫描并等待已派发扫描释放文件句柄。
   */
  public constructor(
    private readonly session_state: ProjectSessionState,
    private readonly database: ProjectDatabase,
    status_counts_reader: ProjectStatusCountsReader,
  ) {
    this.status_counts = new ProjectStatusCountsCache(status_counts_reader);
    this.unsubscribe_session = session_state.subscribe_change(
      async (change) => await this.status_counts.handle_session_change(change),
    );
  }

  /**
   * 组合根释放时移除会话订阅；已派发扫描仍由会话换代路径等待关闭连接。
   */
  public async dispose(): Promise<void> {
    this.unsubscribe_session();
    await this.status_counts.release();
  }

  /** 生命周期清空公开会话前，先取消未派发统计并释放已派发的工程读连接。 */
  public async release_project_resources(): Promise<void> {
    await this.status_counts.release();
  }

  /**
   * 工程打开：数据库读取与状态计数来自不同连接；最终返回前再次核对会话世代。
   */
  public async read(): Promise<WorkbenchQueryResponse> {
    const session = this.session_state.require_loaded_project_session();
    const assert_current_session = this.create_session_guard(
      "workbench_snapshot",
      session.projectPath,
      session.sessionRevision,
    );
    try {
      const { snapshot, status_counts } = await this.read_matching_snapshot(
        session.projectPath,
        session.sessionRevision,
      );
      assert_current_session();
      return {
        projectPath: session.projectPath,
        sectionRevisions: snapshot.section_revisions,
        snapshot: {
          entries: this.build_file_entries(snapshot.files, status_counts, snapshot.pdf),
        },
      };
    } catch (cause) {
      // 换代后旧读取的成功或失败都不能代表当前会话；统一按取消结束。
      assert_current_session();
      throw cause;
    }
  }

  /** 工程身份随统计返回，供工程切换期间的迟到响应识别。 */
  public async read_translation_stats(): Promise<ProjectTranslationStatsResponse> {
    const session = this.session_state.require_loaded_project_session();
    const assert_current_session = this.create_session_guard(
      "translation_stats",
      session.projectPath,
      session.sessionRevision,
    );
    try {
      assert_current_session();
      const section_revisions = await this.database.read(session.projectPath, (reader) =>
        build_section_revisions_from_meta(reader.get_all_meta(session.projectPath)),
      );
      assert_current_session();
      const status_counts = await this.read_status_counts(
        session.projectPath,
        session.sessionRevision,
        section_revisions.items,
        assert_current_session,
      );
      assert_current_session();
      const totals = create_project_translation_status_counts();
      // 空路径桶也参与汇总，工程统计与工作台逐文件口径保持分离。
      for (const counts of status_counts.counts.values()) {
        merge_project_translation_status_counts(totals, counts);
      }
      assert_current_session();
      return {
        projectPath: session.projectPath,
        stats: build_project_translation_stats_from_counts(totals),
      };
    } catch (cause) {
      assert_current_session();
      throw cause;
    }
  }

  /**
   * 文件、PDF 与修订来自同一数据库批次；独立连接的状态计数必须报告同一 `items`
   * revision 才能拼接。计数更新事务恰好落在两次读取之间时，重读整份快照而不是
   * 只改写响应标签，避免同一条目在新旧文件进度中重复或遗漏。
   * 会话换代后旧请求立即结束，不再派发状态计数读取。
   */
  private async read_matching_snapshot(
    project_path: string,
    session_revision: number,
  ): Promise<{
    snapshot: {
      files: readonly ProjectFileRecord[];
      pdf: Record<string, PDFSummary>;
      section_revisions: Record<ProjectDataSection, number>;
    };
    status_counts: ReadonlyMap<string, ProjectTranslationStatusCounts>;
  }> {
    const assert_current_session = this.create_session_guard(
      "workbench_snapshot",
      project_path,
      session_revision,
    );
    for (let attempt = 1; attempt <= MAX_WORKBENCH_SNAPSHOT_ATTEMPTS; attempt += 1) {
      assert_current_session();
      const snapshot = await this.database.read(project_path, (reader) => {
        const files = reader
          .get_all_asset_records(project_path)
          .map((asset): ProjectFileRecord => ({
            rel_path: asset.path,
            file_type: asset.file_type,
            sort_index: asset.sort_order,
          }));
        return {
          files,
          pdf: reader.read_pdf_summaries(project_path),
          section_revisions: build_section_revisions_from_meta(reader.get_all_meta(project_path)),
        };
      });
      assert_current_session();
      const status_counts = await this.read_status_counts(
        project_path,
        session_revision,
        snapshot.section_revisions.items,
        assert_current_session,
      );
      assert_current_session();
      if (status_counts.revision === snapshot.section_revisions.items) {
        return { snapshot, status_counts: status_counts.counts };
      }
    }
    throw new AppErrors.AppError("data.revision_conflict", {
      diagnostic_context: {
        operation: "workbench_snapshot",
        reason: "items_revision_unstable",
        attempts: MAX_WORKBENCH_SNAPSHOT_ATTEMPTS,
      },
    });
  }

  /**
   * 状态计数最多读取 `MAX_STATUS_COUNTS_READS` 次；每次等待返回后都让调用方
   * 复核会话，旧世代请求在派发下一次 worker 读取前结束。
   */
  private async read_status_counts(
    project_path: string,
    session_revision: number,
    minimum_revision: number,
    assert_current_session: () => void,
  ): Promise<ProjectStatusCountsRead> {
    for (let attempt = 1; ; attempt += 1) {
      assert_current_session();
      const read = await this.status_counts.read(project_path, session_revision, minimum_revision);
      assert_current_session();
      if (read.revision >= minimum_revision) return read;
      if (attempt >= MAX_STATUS_COUNTS_READS) {
        throw new AppErrors.AppError("data.revision_conflict", {
          diagnostic_context: {
            operation: "status_counts_snapshot",
            reason: "items_revision_unstable",
            minimum_revision,
            revision: read.revision,
            attempts: attempt,
          },
        });
      }
    }
  }

  /** 捕获工程路径与会话世代；等待或派发前后调用，换代后统一按取消结束。 */
  private create_session_guard(
    operation: string,
    project_path: string,
    session_revision: number,
  ): () => void {
    return () => {
      if (!this.session_state.can_read_current_session(project_path, session_revision)) {
        throw new AppErrors.AppError("runtime.cancelled", {
          diagnostic_context: {
            operation,
            reason: "project_session_changed",
          },
        });
      }
    };
  }

  /**
   * 按文件路径聚合列表与进度，顺序由数据库资产顺序拥有。
   */
  private build_file_entries(
    files: readonly ProjectFileRecord[],
    status_counts: ReadonlyMap<string, ProjectTranslationStatusCounts>,
    pdf_summaries: Record<string, PDFSummary>,
  ): WorkbenchFileEntry[] {
    return files.map((file_entry) =>
      this.build_project_file_entry(
        file_entry,
        status_counts.get(file_entry.rel_path),
        pdf_summaries,
      ),
    );
  }

  /**
   * PDF 摘要按原页计数，核对标记独立于翻译完成率。
   */
  private build_project_file_entry(
    file_entry: ProjectFileRecord,
    status_counts: ProjectTranslationStatusCounts | undefined,
    pdf_summaries: Record<string, PDFSummary>,
  ): WorkbenchFileEntry {
    let progress: WorkbenchFileProgress;
    if (file_entry.file_type === "PDF") {
      // ProjectDataReader 以页面摘要的键标记 PDF 文件，数据库写入同步更新。
      const pdf = pdf_summaries[file_entry.rel_path]!;
      const skipped_count = pdf.kept_pages + pdf.omitted_pages; // 两种处置均完成处理，导出时仍区分保留与省略。
      progress = {
        unit: "page",
        total_count: pdf.pages,
        completed_count: pdf.translated_pages,
        skipped_count,
        failed_count: null,
        pending_count: pdf.pages - pdf.translated_pages - skipped_count,
        completion_percent: calculate_completion_percent(
          pdf.pages,
          pdf.translated_pages,
          skipped_count,
        ),
      };
    } else {
      const { total_items, ...stats } = build_project_translation_stats_from_counts(
        status_counts ?? create_project_translation_status_counts(),
      );
      progress = { unit: "line", total_count: total_items, ...stats };
    }
    return {
      rel_path: file_entry.rel_path,
      file_type: file_entry.file_type,
      sort_index: file_entry.sort_index,
      progress,
    };
  }
}
