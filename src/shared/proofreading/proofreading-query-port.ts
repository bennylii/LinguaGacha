import type { AppError } from "../error";
import type { PDFDocumentRecord } from "../pdf";
import type {
  ProofreadingContextQuery,
  ProofreadingDeltaInput,
  ProofreadingEvaluatedSlice,
  ProofreadingFilterPanelQuery,
  ProofreadingItemsByRowIdsQuery,
  ProofreadingListViewQuery,
  ProofreadingListWindow,
  ProofreadingListWindowQuery,
  ProofreadingRowIdsRangeQuery,
  ProofreadingRowIndexQuery,
  ProofreadingSyncHeader,
  ProofreadingSyncState,
  ProofreadingWarningPage,
  ProofreadingWarningQuery,
} from "./proofreading-reader";
import type {
  ProofreadingClientItem,
  ProofreadingContextItem,
  ProofreadingFilterPanelState,
  ProofreadingItemRecord,
  ProofreadingListView,
  ProofreadingWarningSummary,
} from "./proofreading-types";

/**
 * 全量评估候选的发布句柄。`commit` 成功前候选不进入查询出口，
 * `dispose` 只丢弃本候选，不影响仍可服务的活动代。
 */
export type ProofreadingQueryBuilder = {
  append(items: readonly ProofreadingItemRecord[], slice: ProofreadingEvaluatedSlice): void;
  commit(): ProofreadingSyncState;
  dispose(): void;
};

/**
 * `ProofreadingCache` 与校对查询运行态之间的唯一端口。
 *
 * 生产实现由 SQLite 会话拥有磁盘与视图生命周期；返回的同步状态、列表窗口和
 * 条目形状必须与共享 reader 完全一致，测试用 reader 只作为行为对照。
 */
export type ProofreadingQueryPort = {
  begin_evaluated_full(input: ProofreadingSyncHeader): ProofreadingQueryBuilder;
  sync_files(
    files: readonly { rel_path: string; file_type: string }[],
    revision: number,
  ): ProofreadingSyncState;
  sync_pages(documents: PDFDocumentRecord[], revision: number): ProofreadingSyncState;
  apply_item_delta(input: ProofreadingDeltaInput): ProofreadingSyncState;
  read_list_view(
    query: ProofreadingListViewQuery,
  ): ProofreadingListView | Promise<ProofreadingListView>;
  read_warning_page(query: ProofreadingWarningQuery): ProofreadingWarningPage;
  read_warning_summary(): ProofreadingWarningSummary;
  read_list_window(query: ProofreadingListWindowQuery): ProofreadingListWindow;
  read_row_ids_range(query: ProofreadingRowIdsRangeQuery): string[];
  resolve_row_index(query: ProofreadingRowIndexQuery): number | undefined;
  read_items_by_row_ids(query: ProofreadingItemsByRowIdsQuery): ProofreadingClientItem[];
  read_context_items(query: ProofreadingContextQuery): ProofreadingContextItem[];
  build_filter_panel(query: ProofreadingFilterPanelQuery): ProofreadingFilterPanelState;
  dispose_project(projectId: string): void;
  /** 生产会话在存储致命错误后返回 false；测试用 reader 不实现时视为始终可用。 */
  is_available?(): boolean;
  /** 已关闭会话保留的首个存储错误；缓存据此区分后台回收关闭与候选自身失败。 */
  unavailable_error?(): AppError | null;
  /** 释放会话自有磁盘资源；测试用 reader 不实现时无需收尾。 */
  dispose?(): Promise<void>;
};
