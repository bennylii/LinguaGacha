import type { JsonRecord } from "../../domain/json";
import {
  project_agent_workspace_item,
  type AgentWorkspaceIntentBatch,
} from "../project/agent-workspace-write";
import type { ProjectItemPlannedChange } from "../../shared/project/project-item-write-planner";
import { AgentToolError } from "./tool-definition";

export const AGENT_PROOFREADING_SCOPE_LIMIT = 5; // 所有安全整数 ID 都能完整放进已有的确认卡片。
const MAX_ATTEMPTS = 2;
const INELIGIBLE = new Set(["EXCLUDED", "DUPLICATED", "RULE_SKIPPED", "LANGUAGE_SKIPPED"]);
export type ProofreadingVerdict = "keep" | "change" | "unresolved";
export type ProofreadingStop = "declined" | "drift" | "receipt" | "write_blocked" | "no_progress";

type Member = {
  fp: string;
  attempts: number;
  verdict: ProofreadingVerdict | null;
  receipt: boolean;
  exhausted: boolean;
};

/** 只保存小范围指纹和已核对进度，不保存正文，不从工作区文件复原。 */
export class AgentProofreadingProgress {
  private readonly members = new Map<number, Member>();
  private issued: number | null = null;
  private reportedCoverage = 0;
  private stopReason: ProofreadingStop | null = null;

  public constructor(public readonly ids: readonly number[]) {
    if (
      ids.length === 0 ||
      ids.length > AGENT_PROOFREADING_SCOPE_LIMIT ||
      new Set(ids).size !== ids.length ||
      ids.some((id) => !Number.isSafeInteger(id) || id <= 0)
    )
      throw new AgentToolError({ code: "proofreading_scope_invalid" });
    this.ids = Object.freeze([...ids]);
  }

  public freeze(rows: readonly JsonRecord[]): void {
    const facts = read_facts(rows);
    const members = this.ids.map((id) => {
      const row = facts.get(id);
      if (
        row === undefined ||
        !row.src ||
        (!row.dst && !row.name_dst) ||
        INELIGIBLE.has(String(row.status))
      )
        throw new AgentToolError({ code: "proofreading_scope_invalid", item_id: id });
      return [
        id,
        { fp: String(row.fp), attempts: 0, verdict: null, receipt: false, exhausted: false },
      ] as const;
    });
    for (const [id, member] of members) this.members.set(id, member);
  }

  public stop(reason: ProofreadingStop): void {
    this.stopReason ??= reason;
  }

  public verify(rows: readonly JsonRecord[]): void {
    const facts = read_facts(rows);
    for (const [id, member] of this.members) {
      if (facts.get(id)?.fp !== member.fp) {
        this.stop("drift");
        return;
      }
    }
  }

  public summary() {
    const members = [...this.members.values()];
    const covered = members.filter((member) => member.verdict !== null).length;
    return {
      scope_count: this.ids.length,
      covered_count: covered,
      remaining_count: this.ids.length - covered,
      remaining_item_ids: this.ids.filter((id) => this.members.get(id)?.verdict == null),
      unresolved_count: members.filter((member) => member.verdict === "unresolved").length,
      unresolved_item_ids: this.ids.filter((id) => this.members.get(id)?.verdict === "unresolved"),
      confirmed_write_count: members.filter((member) => member.receipt).length,
      stop_reason: this.stopReason,
    };
  }

  public next(): JsonRecord {
    if (this.stopReason !== null) return { status: "stopped", ...this.summary() };
    const pending = this.issued ?? this.ids.find((id) => this.members.get(id)!.verdict === null);
    if (pending === undefined) return { status: "covered", ...this.summary() };
    this.issued = pending;
    const member = this.members.get(pending)!;
    // 先交还已写入回执，不能再次写同一条；重发真正待审的条目才递增尝试。
    const status = member.receipt
      ? "confirm_change"
      : member.attempts >= MAX_ATTEMPTS
        ? "exhausted"
        : "unit";
    if (status === "unit") member.attempts++;
    if (status === "exhausted") member.exhausted = true;
    return { status, item_id: pending, attempt: member.attempts, ...this.summary() };
  }

  public record(id: number, verdict: ProofreadingVerdict): JsonRecord {
    const member = this.members.get(id);
    if (this.stopReason !== null || member === undefined)
      throw new AgentToolError({ code: "proofreading_progress_unavailable" });
    if (member.verdict === verdict) return this.summary(); // 重复结算幂等。
    if (
      this.issued !== id ||
      member.verdict !== null ||
      member.receipt !== (verdict === "change") ||
      (member.exhausted && verdict !== "unresolved")
    )
      throw new AgentToolError({ code: "proofreading_verdict_not_confirmed", item_id: id });
    member.verdict = verdict;
    this.issued = null;
    return this.summary();
  }

  public check_write(batch: AgentWorkspaceIntentBatch): void {
    const member = this.issued === null ? undefined : this.members.get(this.issued);
    if (
      this.stopReason !== null ||
      member === undefined ||
      member.receipt ||
      member.exhausted ||
      batch.items.length !== 1 ||
      batch.items[0]!.item_id !== this.issued ||
      batch.items[0]!.fp !== member.fp ||
      !Object.keys(batch.items[0]!.update).every((key) => key === "dst" || key === "name_dst") ||
      batch.pages.length ||
      batch.prompts.length ||
      Object.values(batch.quality).some(
        (value) => value.creates.length || value.updates.length || value.deletes.length,
      )
    )
      throw new AgentToolError({ code: "proofreading_write_outside_unit" });
  }

  /** 事务回执包含被动重复组变化，只接受当前明确目标的译文字段变化。 */
  public commit(changes: readonly ProjectItemPlannedChange[]): void {
    const change = changes.find((row) => row.item_id === this.issued);
    if (change === undefined || !("dst" in change.patch || "name_dst" in change.patch)) return;
    const member = this.members.get(change.item_id)!;
    member.fp = String(project_agent_workspace_item(change.next).fp);
    member.receipt = true;
  }

  public after_round(): boolean {
    const { covered_count, remaining_count } = this.summary();
    if (this.stopReason !== null || remaining_count === 0) return false;
    if (covered_count <= this.reportedCoverage) {
      this.stop("no_progress");
      return false;
    }
    this.reportedCoverage = covered_count;
    return true;
  }
}

function read_facts(rows: readonly JsonRecord[]): Map<number, JsonRecord> {
  return new Map(
    rows.map((row) => {
      const fact = project_agent_workspace_item(row);
      return [Number(fact.item_id), fact];
    }),
  );
}
