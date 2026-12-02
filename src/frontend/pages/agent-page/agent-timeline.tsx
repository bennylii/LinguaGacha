import { push_error_toast } from "@frontend/app/feedback/desktop-toast";
import {
  useAgentChatActions,
  useAgentChatId,
  useAgentEntry,
  useAgentRound,
  useAgentTimeline,
  useAgentTimelineStatus,
} from "@frontend/app/session/agent/agent-chat-context";
import { find_agent_mention_ranges } from "./agent-mention";
import {
  type JSX,
  memo,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { Check, CircleAlert, Copy, GitFork, Pencil } from "lucide-react";

import type {
  AgentEntry,
  AgentRunFailure,
  AgentSkillSnapshot,
  AgentEntryStatus,
  AgentAssistantMessagePart,
  AgentResponseAnnotationAttachment,
  AgentAutoResumeSnapshot,
  AgentAutoContinueSnapshot,
} from "@shared/agent";
import { useI18n } from "@frontend/app/locale/locale-context";
import { AppButton } from "@frontend/widgets/app-button";
import { type AgentReferenceRange } from "@shared/agent-reference";
import { AgentMarkdown } from "./agent-markdown";
import { AgentMessageAttachments } from "./agent-message-attachments";
import {
  AGENT_STATUS_LABEL_KEYS,
  useAgentElapsed,
} from "@frontend/pages/agent-page/agent-entry-status";
import { AgentStatusMark } from "@frontend/pages/agent-page/agent-status-mark";
import { useAgentFollowLatest } from "./agent-scroll";
import { AgentToolDetailDialog } from "./agent-tool-detail-dialog";
import { AgentResponseAnnotationSelection } from "./agent-response-annotation-selection";
import { AgentRoundFooter } from "./agent-round-footer";
import { AgentContextCompactionEntry, AgentToolEntryButton } from "./agent-process-entry";

type Translate = ReturnType<typeof useI18n>["t"];
type UserEntry = Extract<AgentEntry, { kind: "user_message" }>;
type AssistantEntry = Extract<AgentEntry, { kind: "assistant_message" }>;
const AGENT_THINKING_AUTO_COLLAPSE_DELAY_MS = 3_000; // 给用户留出确认终态的短暂视觉窗口

/** 页面提供交互与展示设置，时间线事实由各层独立订阅。 */
type AgentTimelineProps = {
  active?: boolean;
  skills: readonly AgentSkillSnapshot[];
  compact_available: boolean;
  on_compact: () => void;

  follow_reset_revision: number;
  on_continue: (() => void) | undefined;
  auto_resume: AgentAutoResumeSnapshot | null;
  on_cancel_auto_resume: () => void;
  auto_continue: AgentAutoContinueSnapshot | null;
  on_edit: (entry: UserEntry | AssistantEntry) => void;
  render_entry_editor?: ((entry: UserEntry | AssistantEntry) => ReactNode | null) | undefined;
  on_add_annotation: (annotation: AgentResponseAnnotationAttachment) => void;
  on_fork?: ((roundId: string) => void) | undefined;
  fork_disabled?: boolean | undefined;
  revision_disabled: boolean;
  continue_disabled: boolean;
  annotation_disabled: boolean;
};

/** 时间线订阅已加载窗口，仅在本地保存工具详情选择。 */
export function AgentTimeline(props: AgentTimelineProps): JSX.Element {
  const { t } = useI18n();
  const [selected_tool_id, set_selected_tool_id] = useState<string | null>(null);
  const { roundIds, latestCompactionId, hasEarlier, roundHasEarlier } = useAgentTimeline();
  const timeline_status = useAgentTimelineStatus();
  const actions = useAgentChatActions();
  const chat_id = useAgentChatId();
  const selected = useAgentEntry(selected_tool_id);
  const selected_tool = selected?.kind === "tool_call" ? selected : null;

  // 换会话后关闭旧详情，避免把上一段对话的工具身份带到新历史。
  useEffect(() => {
    if (props.active === false) set_selected_tool_id(null);
  }, [props.active]);
  useEffect(() => {
    set_selected_tool_id(null);
  }, [chat_id]);

  const load_earlier = (): void => {
    void actions.loadEarlier();
  };
  const retry_load_earlier = (): void => {
    void actions.retryLoadEarlier();
  };

  return (
    <>
      <AgentResponseAnnotationSelection
        disabled={props.annotation_disabled}
        on_add={props.on_add_annotation}
      >
        {hasEarlier ? (
          <div className="agent-page__timeline-earlier">
            {timeline_status.loading ? (
              <span role="status">{t("agent_page.timeline.loading")}</span>
            ) : timeline_status.error === "failed" ? (
              <AppButton type="button" size="xs" variant="ghost" onClick={retry_load_earlier}>
                {t("agent_page.timeline.retry")}
              </AppButton>
            ) : (
              <AppButton type="button" size="xs" variant="ghost" onClick={load_earlier}>
                {t("agent_page.timeline.show_earlier")}
              </AppButton>
            )}
          </div>
        ) : null}
        {timeline_status.error === "cursor_expired" ? (
          <div className="agent-page__timeline-earlier" role="status">
            {t("agent_page.timeline.cursor_expired")}
          </div>
        ) : null}
        {roundIds.map((roundId, index) => (
          <AgentRound
            key={roundId}
            roundId={roundId}
            skills={props.skills}
            compact_available={props.compact_available}
            on_compact={props.on_compact}
            latest_compaction_id={latestCompactionId}
            has_earlier_in_round={roundHasEarlier.get(roundId) ?? false}
            load_earlier_disabled={timeline_status.loading}
            on_load_earlier={load_earlier}

            follow_reset_revision={props.follow_reset_revision}
            t={t}
            is_latest_round={index === roundIds.length - 1}
            on_continue={props.on_continue}
            auto_resume={props.auto_resume}
            on_cancel_auto_resume={props.on_cancel_auto_resume}
            auto_continue={props.auto_continue}
            on_fork={props.on_fork}
            fork_disabled={props.fork_disabled}
            on_edit={props.on_edit}
            render_entry_editor={props.render_entry_editor}
            revision_disabled={props.revision_disabled}
            continue_disabled={props.continue_disabled}
            on_open_tool={set_selected_tool_id}
          />
        ))}
      </AgentResponseAnnotationSelection>
      {selected_tool === null ? null : (
        <AgentToolDetailDialog entry={selected_tool} on_close={() => set_selected_tool_id(null)} />
      )}
    </>
  );
}

type AgentRoundProps = {
  skills: readonly AgentSkillSnapshot[];
  compact_available: boolean;
  on_compact: () => void;
  latest_compaction_id: string | null;
  roundId: string;
  has_earlier_in_round: boolean;
  load_earlier_disabled: boolean;
  on_load_earlier: () => void;

  follow_reset_revision: number;
  t: Translate;
  is_latest_round: boolean;
  on_continue: (() => void) | undefined;
  auto_resume: AgentAutoResumeSnapshot | null;
  on_cancel_auto_resume: () => void;
  auto_continue: AgentAutoContinueSnapshot | null;
  on_edit: (entry: UserEntry | AssistantEntry) => void;
  render_entry_editor?: ((entry: UserEntry | AssistantEntry) => ReactNode | null) | undefined;
  on_fork?: ((roundId: string) => void) | undefined;
  fork_disabled?: boolean | undefined;
  revision_disabled: boolean;
  continue_disabled: boolean;
  on_open_tool: (id: string) => void;
};

/** 单个轮次统一渲染用户消息、公开条目、恢复入口与最终状态。 */
const AgentRound = memo(function AgentRound(props: AgentRoundProps): ReactNode {
  const user = useAgentEntry(props.roundId);
  const { entryIds, latestAssistantId } = useAgentRound(props.roundId);
  if (
    user?.kind !== "user_message" ||
    (user.delivery !== "round" && user.delivery !== "auto_continue")
  )
    return null;
  const mention_ranges = find_agent_mention_ranges(user.text, props.skills);
  const mention_only =
    mention_ranges.length === 1 &&
    mention_ranges[0]?.from === 0 &&
    mention_ranges[0]?.to === user.text.length;
  const ended = user.status !== "running";
  // 任意已结束轮次可编辑起始输入，助手修订与失败继续只属于最新轮次。
  const latest_ended = props.is_latest_round && ended;
  const continue_action =
    props.is_latest_round && user.status === "error" ? props.on_continue : undefined;
  const auto_resume = props.auto_resume?.roundId === user.id ? props.auto_resume : null;
  const auto_continue = props.auto_continue?.roundId === user.id ? props.auto_continue : null;
  const user_editor = props.render_entry_editor?.(user) ?? null;
  return (
    <>
      <AgentMessageFrame
        role="user"
        round_id={props.roundId}
        round_header
        actions={
          ended && user_editor === null ? (
            <AgentMessageActions
              entry={user}
              t={props.t}
              disabled={props.revision_disabled}
              on_edit={props.on_edit}
            />
          ) : null
        }
      >
        {user_editor ?? (
          <article
            className="agent-message agent-message--user"
            data-mention-only={mention_only || undefined}
          >
            {user.attachments.length > 0 ? (
              <AgentMessageAttachments mode="sent" attachments={user.attachments} />
            ) : null}
            {user.text === "" ? null : (
              <p className="agent-message__user-text">
                {render_agent_mention_text(user.text, mention_ranges)}
              </p>
            )}
          </article>
        )}
      </AgentMessageFrame>
      {props.has_earlier_in_round ? (
        <div className="agent-page__timeline-earlier agent-page__timeline-earlier--in-round">
          <AppButton
            type="button"
            size="xs"
            variant="ghost"
            disabled={props.load_earlier_disabled}
            onClick={props.on_load_earlier}
          >
            {props.t("agent_page.timeline.show_earlier_in_round")}
          </AppButton>
        </div>
      ) : null}
      {entryIds.map((id) => (
        <AgentRoundItem
          key={id}
          {...props}
          entryId={id}
          latestAssistantId={latestAssistantId}
          on_fork={user.status === "running" ? undefined : props.on_fork}
          revisionAvailable={latest_ended}
        />
      ))}
      {continue_action !== undefined ? (
        <AgentContinueEntry
          label={props.t("app.feedback.model_request_failed")}
          detail={read_run_failure_detail(user.failure)}
          action_label={props.t("agent_page.action.continue")}
          disabled={props.continue_disabled}
          on_continue={continue_action}
        />
      ) : null}
      {auto_resume !== null ? (
        <AgentAutoResumeEntry
          auto_resume={auto_resume}
          disabled={props.continue_disabled}
          on_cancel={props.on_cancel_auto_resume}
          t={props.t}
        />
      ) : null}
      {auto_continue !== null ? (
        <AgentAutoContinueEntry auto_continue={auto_continue} t={props.t} />
      ) : null}
      <AgentRoundFooter user={user} />
    </>
  );
});

/** 每行直接订阅条目，正文增量不会触发轮次容器重新遍历。 */
const AgentRoundItem = memo(function AgentRoundItem(
  props: AgentRoundProps & {
    entryId: string;
    latestAssistantId: string | undefined;
    revisionAvailable: boolean;
  },
): ReactNode {
  const entry = useAgentEntry(props.entryId);
  if (entry === undefined) return null;
  if (entry.kind === "user_message") {
    const ranges = find_agent_mention_ranges(entry.text, props.skills);
    return (
      <AgentMessageFrame key={entry.id} role="user" actions={null}>
        <article className="agent-message agent-message--user">
          {entry.attachments.length > 0 ? (
            <AgentMessageAttachments mode="sent" attachments={entry.attachments} />
          ) : null}
          {entry.text === "" ? null : (
            <p className="agent-message__user-text">
              {render_agent_mention_text(entry.text, ranges)}
            </p>
          )}
        </article>
      </AgentMessageFrame>
    );
  }
  const view = (
    <AgentEntryView
      key={entry.id}
      entry={entry}
      t={props.t}
      follow_reset_revision={props.follow_reset_revision}
      on_open_tool={props.on_open_tool}
      compact_available={props.compact_available}
      on_compact={props.on_compact}
      latest_compaction={entry.id === props.latest_compaction_id}
    />
  );
  if (entry.kind !== "assistant_message") return view;
  const editable =
    props.revisionAvailable &&
    entry.id === props.latestAssistantId &&
    entry.parts.some((part) => part.kind === "text" && part.text.trim() !== "");
  const forkable =
    entry.id === props.latestAssistantId &&
    entry.status !== "running" &&
    props.on_fork !== undefined &&
    entry.parts.some((part) => part.kind === "text" && part.text.trim() !== "");
  const entry_editor = editable ? (props.render_entry_editor?.(entry) ?? null) : null;
  return (
    <AgentMessageFrame
      key={entry.id}
      role="assistant"
      actions={
        (editable || forkable) && entry_editor === null ? (
          <AgentMessageActions
            entry={entry}
            t={props.t}
            disabled={props.revision_disabled}
            on_edit={editable ? props.on_edit : undefined}
            on_fork={forkable ? () => props.on_fork?.(props.roundId) : undefined}
            fork_disabled={props.fork_disabled}
          />
        ) : null
      }
    >
      {entry_editor ?? view}
    </AgentMessageFrame>
  );
});

/** 消息容器统一拥有角色对齐与操作归属，工具和轮次状态不进入该结构。 */
function AgentMessageFrame(props: {
  role: "user" | "assistant";
  round_id?: string | undefined;
  actions: ReactNode;
  children: ReactNode;
  round_header?: boolean; // 轮次头位于前插点之上，阅读锚点需要跳过它
}): JSX.Element {
  return (
    <div
      className={`agent-message-frame agent-message-frame--${props.role}`}
      data-agent-round-id={props.round_id}
      data-round-header={props.round_header === true ? "true" : undefined}
    >
      {props.children}
      {props.actions}
    </div>
  );
}

/** 复制与修改共用当前消息操作区。复制不改变会话状态。 */
function AgentMessageActions(props: {
  on_fork?: (() => void) | undefined;
  fork_disabled?: boolean | undefined;
  entry: UserEntry | AssistantEntry;
  t: Translate;
  disabled: boolean;
  on_edit?: ((entry: UserEntry | AssistantEntry) => void) | undefined;
}): JSX.Element {
  const copy_text = get_agent_copy_text(props.entry);
  const can_copy = copy_text.trim() !== "";

  const [copy_state, set_copy_state] = useState<"idle" | "copied">("idle");

  useEffect(() => {
    if (copy_state === "idle") return;
    const timeout_id = window.setTimeout(() => set_copy_state("idle"), 1_500);
    return () => window.clearTimeout(timeout_id);
  }, [copy_state]);

  /** 复制结果通过当前按钮反馈，宿主失败使用统一提示。 */
  const copy = (): void => {
    if (typeof navigator === "undefined" || navigator.clipboard === undefined) {
      push_error_toast(props.t("app.feedback.copy_failed"), "Clipboard access is unavailable.");
      return;
    }
    void navigator.clipboard.writeText(copy_text).then(
      () => set_copy_state("copied"),
      (error: unknown) => push_error_toast(props.t("app.feedback.copy_failed"), error),
    );
  };
  const copy_label_key =
    copy_state === "copied" ? "agent_page.action.copied" : "agent_page.action.copy";
  const CopyIcon = copy_state === "copied" ? Check : Copy;
  return (
    <div className="agent-message-actions">
      {can_copy ? (
        <AppButton
          type="button"
          size="xs"
          variant="ghost"
          className="text-muted-foreground"
          onClick={copy}
        >
          <CopyIcon aria-hidden="true" />
          <span aria-live="polite">{props.t(copy_label_key)}</span>
        </AppButton>
      ) : null}
      {props.on_edit === undefined ? null : (
        <AppButton
          type="button"
          size="xs"
          variant="ghost"
          className="text-muted-foreground"
          disabled={props.disabled}
          onClick={() => props.on_edit?.(props.entry)}
        >
          <Pencil aria-hidden="true" />
          <span>{props.t("agent_page.action.edit")}</span>
        </AppButton>
      )}
      {props.on_fork === undefined ? null : (
        <AppButton
          type="button"
          size="xs"
          variant="ghost"
          className="text-muted-foreground"
          disabled={props.fork_disabled}
          onClick={props.on_fork}
        >
          <GitFork aria-hidden="true" />
          <span>{props.t("agent_page.action.fork")}</span>
        </AppButton>
      )}
    </div>
  );
}

/** 复制只取用户正文或助手可见 text part，排除思考内容与附件。 */
function get_agent_copy_text(entry: UserEntry | AssistantEntry): string {
  if (entry.kind === "user_message") return entry.text;
  return entry.parts
    .filter(
      (part): part is Extract<AgentAssistantMessagePart, { kind: "text" }> => part.kind === "text",
    )
    .map((part) => part.text)
    .join("\n\n");
}

/** 供应商答复带状态码，没拿到响应时只保留原始说明。 */
function read_run_failure_detail(failure: AgentRunFailure | null): string | undefined {
  if (failure === null) return undefined;
  const parts =
    failure.status === null ? [failure.detail] : [`HTTP ${failure.status}`, failure.detail];
  const detail = parts.filter((part) => part !== "").join(" · ");
  return detail === "" ? undefined : detail;
}

/** 失败轮次共用的继续入口，具体步骤由后端权威状态决定。 */
function AgentContinueEntry(props: {
  label: string;
  detail: string | undefined;
  action_label: string;
  disabled: boolean;
  on_continue: () => void;
}): JSX.Element {
  return (
    <button
      type="button"
      className="agent-continue-entry"
      disabled={props.disabled}
      onClick={props.on_continue}
    >
      <CircleAlert aria-hidden="true" />
      <span>{props.label}</span>
      <span className="agent-continue-entry__action">{props.action_label}</span>
      {props.detail === undefined ? null : (
        <span className="agent-continue-entry__detail">{props.detail}</span>
      )}
    </button>
  );
}

/**
 * 自动重试状态行：等待阶段展示倒计时并允许取消，
 * 续跑阶段只展示「当前未完成」的持续状态，倒计时与取消入口随之消失。
 */
function AgentAutoResumeEntry(props: {
  auto_resume: AgentAutoResumeSnapshot;
  disabled: boolean;
  on_cancel: () => void;
  t: Translate;
}): JSX.Element {
  const retry_at = props.auto_resume.retryAt;
  const [remaining, set_remaining] = useState(() =>
    retry_at === null ? 0 : read_auto_resume_seconds(retry_at),
  );
  useEffect(() => {
    if (retry_at === null) return;
    set_remaining(read_auto_resume_seconds(retry_at));
    const timer = window.setInterval(() => {
      set_remaining(read_auto_resume_seconds(retry_at));
    }, 1_000);
    return () => window.clearInterval(timer);
  }, [retry_at]);
  const attempt = props.auto_resume.attempt.toString();
  if (props.auto_resume.phase === "continuing") {
    return (
      <div className="agent-auto-resume-entry" role="status">
        <span className="agent-auto-resume-entry__label">
          {props.t("agent_page.auto_resume.continuing", { attempt })}
        </span>
      </div>
    );
  }
  const label =
    props.auto_resume.maxAttempts === null
      ? props.t("agent_page.auto_resume.waiting", {
          attempt,
          seconds: remaining.toString(),
        })
      : props.t("agent_page.auto_resume.waiting_limited", {
          attempt,
          max_attempts: props.auto_resume.maxAttempts.toString(),
          seconds: remaining.toString(),
        });
  return (
    <div className="agent-auto-resume-entry" role="status">
      <span className="agent-auto-resume-entry__label">{label}</span>
      <AppButton
        type="button"
        size="xs"
        variant="ghost"
        className="text-muted-foreground"
        disabled={props.disabled}
        onClick={props.on_cancel}
      >
        <span>{props.t("agent_page.auto_resume.cancel")}</span>
      </AppButton>
    </div>
  );
}

/** 剩余秒数按本地时钟向上取整，等待结束后归零。 */
function read_auto_resume_seconds(retry_at: number): number {
  return Math.max(0, Math.ceil((retry_at - Date.now()) / 1_000));
}

/** 完成度判定与自动继续的进度行；判定失败时不发布状态，界面不会出现残留。 */
function AgentAutoContinueEntry(props: {
  auto_continue: AgentAutoContinueSnapshot;
  t: Translate;
}): JSX.Element {
  const label =
    props.auto_continue.phase === "judging"
      ? props.t("agent_page.auto_continue.judging")
      : props.t("agent_page.auto_continue.continuing", {
          attempt: props.auto_continue.attempt.toString(),
        });
  return (
    <div className="agent-auto-continue-entry" role="status">
      <span className="agent-auto-continue-entry__label">{label}</span>
    </div>
  );
}

type AgentEntryViewProps = {
  entry: Exclude<AgentEntry, { kind: "user_message" }>;
  t: Translate;
  on_open_tool: (id: string) => void;
  compact_available: boolean;
  on_compact: () => void;
  latest_compaction: boolean;
  follow_reset_revision: number;
};

/** 后端 upsert 保留未变化条目对象身份，memo 只重绘真实变化的时间线条目。 */
const AgentEntryView = memo(function AgentEntryView(props: AgentEntryViewProps): ReactNode {
  const entry = props.entry;
  if (entry.kind === "context_compaction") {
    return (
      <AgentContextCompactionEntry
        entry={entry}
        latest={props.latest_compaction}
        compact_available={props.compact_available}
        on_compact={props.on_compact}
      />
    );
  }
  if (entry.kind === "tool_call") {
    return <AgentToolEntryButton entry={entry} on_open={() => props.on_open_tool(entry.id)} />;
  }
  return render_assistant_entry(entry, props.t, props.follow_reset_revision);
});

/** 用已知非重叠范围渲染用户正文。未知 marker 与普通文本保持原样。 */
function render_agent_mention_text(
  text: string,
  ranges: readonly AgentReferenceRange[],
): ReactNode[] {
  const content: ReactNode[] = [];
  let cursor = 0;
  for (const range of ranges) {
    if (range.from > cursor) content.push(text.slice(cursor, range.from));
    content.push(
      <span className="agent-mention-token" key={`${range.from.toString()}:${range.marker}`}>
        <span>{range.marker}</span>
      </span>,
    );
    cursor = range.to;
  }
  if (cursor < text.length) content.push(text.slice(cursor));
  return content;
}

/** 按供应商顺序展示正文和思考，助手条目统一声明批注范围。 */
function render_assistant_entry(
  entry: AssistantEntry,
  t: Translate,
  follow_reset_revision: number,
): JSX.Element {
  return (
    <article
      className="agent-message agent-message--assistant"
      data-agent-annotation-message="true"
      tabIndex={-1}
      key={entry.id}
    >
      {entry.parts.map((part, part_index) => {
        const key = `${entry.id}-${part_index.toString()}`;
        if (part.kind === "thinking") {
          const block_active = part_index === entry.parts.length - 1 && entry.status === "running";
          const block_completed = !block_active;
          const display_status = block_active ? entry.status : "success";
          return (
            <AgentThinkingDetail
              key={key}
              label={t(block_active ? "agent_page.thinking_active" : "agent_page.thinking")}
              started_at={entry.createdAt}
              active={block_active}
              completed={block_completed}
              status={display_status}
              status_label={t(AGENT_STATUS_LABEL_KEYS[display_status])}
              content={part.text}
              follow_reset_revision={follow_reset_revision}
            />
          );
        }
        return <AgentMarkdown key={key} text={part.text} streaming={entry.status === "running"} />;
      })}
    </article>
  );
}

/** 思考详情独立拥有阅读位置、流式跟随与完成后的自动收缩。 */
function AgentThinkingDetail(props: {
  label: string;
  started_at: number;
  active: boolean;
  completed: boolean;
  status: AgentEntryStatus;
  status_label: string;
  content: string;
  follow_reset_revision: number;
}): JSX.Element {
  const [open, set_open] = useState(props.active);
  const toggle_ref = useRef<HTMLButtonElement | null>(null); // 自动收缩前承接焦点
  const content_ref = useRef<HTMLDivElement | null>(null); // 观察开合动画的布局变化
  const viewport_ref = useRef<HTMLDivElement | null>(null); // 思考内容独立滚动容器
  const body_ref = useRef<HTMLPreElement | null>(null); // 观察流式正文的真实高度变化
  const was_active_ref = useRef(props.active); // 识别 active -> completed 的流式转折
  const completion_seen_ref = useRef(false); // 历史完成块不启动自动收缩
  const user_toggled_ref = useRef(false); // 手动开合始终优先于自动收缩
  const id = useId(); // 为 disclosure 的 aria 关系提供稳定局部 ID
  const toggle_id = `agent-thinking-toggle-${id}`;
  const content_id = `agent-thinking-content-${id}`;
  const { following, follow_content, scroll_to_end, activate, handle_scroll } =
    useAgentFollowLatest(props.active);

  const previous_follow_reset_revision_ref = useRef(props.follow_reset_revision);

  useLayoutEffect(() => {
    if (previous_follow_reset_revision_ref.current === props.follow_reset_revision) return;
    previous_follow_reset_revision_ref.current = props.follow_reset_revision;
    if (!props.active) return;
    user_toggled_ref.current = false;
    set_open(true);
    activate(viewport_ref.current);
  }, [activate, props.active, props.follow_reset_revision]);

  useEffect(() => {
    const was_active = was_active_ref.current;
    if (was_active && !props.active && props.completed) {
      completion_seen_ref.current = true;
    }
    if (!was_active && props.active) {
      user_toggled_ref.current = false;
      set_open(true);
      activate(viewport_ref.current);
    }
    was_active_ref.current = props.active;
  }, [activate, props.active, props.completed]);

  // 只为活动且跟随中的思考观察布局和正文，历史块保持普通阅读位置。
  useLayoutEffect(() => {
    const content = content_ref.current;
    const viewport = viewport_ref.current;
    const body = body_ref.current;
    if (
      content === null ||
      viewport === null ||
      body === null ||
      !open ||
      !props.active ||
      !following
    ) {
      return;
    }
    const observer = new ResizeObserver(() => {
      follow_content(viewport);
    });
    observer.observe(content);
    observer.observe(body);
    scroll_to_end(viewport);
    follow_content(viewport);
    return () => observer.disconnect();
  }, [follow_content, following, open, props.active, scroll_to_end]);

  useEffect(() => {
    if (
      !completion_seen_ref.current ||
      !props.completed ||
      !open ||
      !following ||
      user_toggled_ref.current
    ) {
      return;
    }
    const timer = window.setTimeout(() => {
      const viewport = viewport_ref.current;
      if (viewport !== null && viewport.contains(document.activeElement)) {
        toggle_ref.current?.focus({ preventScroll: true });
      }
      set_open(false);
    }, AGENT_THINKING_AUTO_COLLAPSE_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [following, open, props.active, props.completed]);

  const duration = useAgentElapsed(props.started_at, props.active);
  return (
    <div
      data-agent-annotation-exclude="true"
      className="agent-thinking-entry"
      data-open={open || undefined}
      data-following={(following && props.active) || undefined}
    >
      <button
        ref={toggle_ref}
        id={toggle_id}
        type="button"
        className="agent-thinking-entry__toggle"
        aria-expanded={open}
        aria-controls={content_id}
        onClick={() => {
          user_toggled_ref.current = true;
          set_open((current) => !current);
        }}
      >
        <span className="agent-thinking-entry__label">
          {props.label}
          {props.active ? (
            <>
              {" · "}
              <span className="agent-thinking-entry__elapsed">{duration}</span>
            </>
          ) : null}
        </span>
        <AgentStatusMark status={props.status} label={props.status_label} />
      </button>
      <div
        ref={content_ref}
        id={content_id}
        role="region"
        aria-labelledby={toggle_id}
        aria-hidden={!open}
        className="agent-thinking-entry__content"
      >
        <div className="agent-thinking-entry__content-inner">
          <div
            ref={viewport_ref}
            className="agent-thinking-entry__viewport"
            tabIndex={open ? 0 : -1}
            onScroll={(event) => handle_scroll(event.currentTarget)}
          >
            <pre ref={body_ref}>{props.content}</pre>
          </div>
        </div>
      </div>
    </div>
  );
}
