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
import { build_section_revisions_from_meta } from "./project-data-reader";

import type { ProjectSessionState } from "./project-session-state";

/**
 * 后端查询服务从已提交数据库事实读取轻量统计，并返回页面级快照。
 */
export class ProjectSummaryService {
  /**
   * session_state 提供工程身份，database 提供资产顺序、状态计数、PDF 摘要与修订。
   */
  public constructor(
    private readonly session_state: ProjectSessionState,
    private readonly database: ProjectDatabase,
  ) {}

  /**
   * 工作台快照一次读取资产顺序、PDF 摘要、条目状态计数和修订。
   */
  public async read(): Promise<WorkbenchQueryResponse> {
    const session = this.session_state.require_loaded_project_session();
    const project_path = session.projectPath;
    this.session_state.assert_can_read_current_session(
      project_path,
      session.sessionRevision,
      "project_summary_read",
    );
    // 资产、PDF、状态计数和修订必须来自同一数据库批次，避免提交窗口内拼出新旧事实。
    const snapshot = await this.database.read(project_path, (reader) => {
      const files = reader.get_all_asset_records(project_path).map((asset): ProjectFileRecord => ({
        rel_path: asset.path,
        file_type: asset.file_type,
        sort_index: asset.sort_order,
      }));
      return {
        files,
        pdf: reader.read_pdf_summaries(project_path),
        status_counts: reader.read_item_status_counts(project_path),
        section_revisions: build_section_revisions_from_meta(reader.get_all_meta(project_path)),
      };
    });
    this.session_state.assert_can_read_current_session(
      project_path,
      session.sessionRevision,
      "project_summary_read",
    );
    return {
      projectPath: project_path,
      sectionRevisions: snapshot.section_revisions,
      snapshot: {
        entries: this.build_file_entries(snapshot.files, snapshot.status_counts, snapshot.pdf),
      },
    };
  }

  /** 工程身份随统计返回，供工程切换期间的迟到响应识别。 */
  public async read_translation_stats(): Promise<ProjectTranslationStatsResponse> {
    const session = this.session_state.require_loaded_project_session();
    const projectPath = session.projectPath;
    this.session_state.assert_can_read_current_session(
      projectPath,
      session.sessionRevision,
      "project_translation_stats",
    );
    const status_counts = await this.database.read(projectPath, (reader) =>
      reader.read_item_status_counts(projectPath),
    );
    this.session_state.assert_can_read_current_session(
      projectPath,
      session.sessionRevision,
      "project_translation_stats",
    );
    const totals = create_project_translation_status_counts();
    // 空路径桶也参与汇总，工程统计与工作台逐文件口径保持分离。
    for (const counts of status_counts.values()) {
      merge_project_translation_status_counts(totals, counts);
    }
    return {
      projectPath,
      stats: build_project_translation_stats_from_counts(totals),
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
