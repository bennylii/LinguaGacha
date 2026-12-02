import type { JsonValue } from "@earendil-works/chord/json";
import { fauxAssistantMessage, fauxText, fauxToolCall, type Message } from "@earendil-works/pi-ai";
import type {
  ConversationId,
  LiveState,
  Seq,
  TaskId,
  TaskRecord,
  EntryId,
  EntryRecord,
  SubmissionId,
  SubmissionRecord,
} from "@earendil-works/pi-durable";
import { expect, it } from "vitest";
import { AgentChatDoc, AGENT_INPUT_ENTRY_KIND, read_agent_input } from "./agent-chat-data";
import { AgentChatView, slim_entry_record } from "./agent-chat-view";

/** 读取记录里首个工具结果文本块，供瘦化断言使用。 */
function tool_result_text(record: EntryRecord | undefined): string {
  const message = record?.model?.find((item) => item.role === "toolResult");
  if (message === undefined || message.role !== "toolResult") throw new Error("no tool result");
  const part = message.content.find((item) => item.type === "text");
  return part?.type === "text" ? part.text : "";
}

it("瘦化记录裁短工具正文并保留输入结构，提交订阅也只存瘦化值", () => {
  const conversationId = 1 as ConversationId;
  const state = AgentChatDoc.definition.initial(null);
  const input: EntryRecord = {
    id: 1 as EntryId,
    conversationId,
    kind: AGENT_INPUT_ENTRY_KIND,
    data: {
      roundId: "round-1",
      message: { text: "任务", attachments: [] },
      delivery: "round",
    },
  };
  const result: EntryRecord = {
    id: 2 as EntryId,
    conversationId,
    kind: "test",
    model: [
      {
        role: "toolResult",
        toolCallId: "call",
        toolName: "query",
        content: [{ type: "text", text: "x".repeat(3000) }],
        isError: false,
        timestamp: 3,
      },
    ],
  };
  const slim = slim_entry_record(result);
  const text = tool_result_text(slim);
  expect(Buffer.byteLength(text, "utf8")).toBeLessThan(3000);
  expect(Buffer.byteLength(text, "utf8")).toBeGreaterThan(2048); // 多留一个码点供投影识别截断
  // 输入结构未受影响，计数/分叉/修订仍可只读结构字段。
  expect(read_agent_input(slim_entry_record(input), undefined, state)).toMatchObject({
    roundId: "round-1",
    delivery: "round",
  });

  const view = new AgentChatView();
  view.observe({
    seq: 1 as Seq,
    changes: [
      { type: "entry", value: input },
      { type: "entry", value: result },
    ],
  });
  expect(Buffer.byteLength(tool_result_text(view.records.get(2)), "utf8")).toBeLessThan(3000);
});

it("压缩起始时间可随独立文档提交补入，任务终态与恢复沿用同一时间", () => {
  const conversationId = 1 as ConversationId;
  const state = AgentChatDoc.definition.initial(null);
  const task = {
    ...compaction_task({}),
    state: { status: "running", checkpoint: null },
  } satisfies TaskRecord<JsonValue, JsonValue, JsonValue>;
  const view = new AgentChatView();
  view.observe({ seq: 1 as Seq, changes: [{ type: "task", value: task }] });
  view.refresh(conversationId, state);
  expect(view.entries).toEqual([]);
  const timed = { ...state, compactionStartedAt: { 2: 100_000 } };
  view.refresh(conversationId, timed);
  expect(view.entries[0]?.createdAt).toBe(100_000);
  const completed = {
    ...task,
    state: { status: "terminal", outcome: { status: "completed", result: { entryId: 3 } } },
  } satisfies TaskRecord<JsonValue, JsonValue, JsonValue>;
  view.observe({ seq: 2 as Seq, changes: [{ type: "task", value: completed }] });
  view.refresh(conversationId, timed);
  expect(view.entries[0]).toMatchObject({ status: "success", createdAt: 100_000 });
  const restored = new AgentChatView();
  restored.compactions.set(completed.id, completed);
  restored.refresh(conversationId, timed);
  expect(restored.entries).toEqual(view.entries);
});

it("已提交历史按用户、助手、工具和后续回答投影，隐藏继续输入不新增条目", () => {
  const state = AgentChatDoc.definition.initial(null);
  state.inputs = {
    input: {
      roundId: "round",
      message: { text: "查询", attachments: [] },
      delivery: "round",
    },
    hidden: {
      roundId: "round",
      message: { text: "继续", attachments: [] },
      delivery: "hidden",
    },
  };
  state.rounds.round = {
    status: "success",
    checkpoint: 0 as EntryId,
    endedAt: 10,
    averageTokensPerSecond: null,
    failure: null,
  };
  const conversationId = 1 as ConversationId;
  const messages: Message[] = [
    { role: "user", content: "查询", timestamp: 1 },
    fauxAssistantMessage(
      [
        fauxText("准备查询"),
        fauxToolCall("query", { value: 1 }, { id: "call" }),
        fauxToolCall("query", { value: 2 }, { id: "legacy-call" }),
      ],
      { stopReason: "toolUse", timestamp: 2 },
    ),
    {
      role: "toolResult",
      toolCallId: "legacy-call",
      toolName: "query",
      content: [{ type: "text", text: "旧回执" }],
      isError: false,
      timestamp: 4,
    },
    {
      role: "toolResult",
      toolCallId: "call",
      toolName: "query",
      content: [{ type: "text", text: "结果" }],
      isError: false,
      timestamp: 9,
      durationMs: 2,
    },
    { role: "user", content: "继续", timestamp: 10 },
    fauxAssistantMessage("完成"),
  ];
  const records: EntryRecord[] = messages.map((message, index) => ({
    id: (index + 1) as EntryId,
    conversationId,
    kind: "test",
    model: [message],
  }));
  const view = new AgentChatView();
  for (const record of records.slice(0, 2)) view.records.set(record.id, record);
  for (const [id, requestId, entry] of [
    [1, "input", 1],
    [2, "hidden", 5],
  ] as const) {
    view.submissions.set(id, {
      id: id as SubmissionId,
      conversationId,
      requestId,
      type: "input",
      status: "done",
      entry: entry as EntryId,
      answer: 6 as EntryId,
    });
  }
  view.refresh(conversationId, state);
  expect(view.entries.map((entry) => entry.kind)).toEqual(["user_message", "assistant_message"]);
  view.take_change();
  view.observe({ seq: 1 as Seq, changes: [{ type: "entry", value: records[2]! }] });
  view.refresh(conversationId, state);
  expect(view.take_change().replace).toBe(false);
  view.observe({
    seq: 2 as Seq,
    changes: records.slice(3).map((value) => ({ type: "entry", value })),
  });
  view.refresh(conversationId, state);
  expect(view.entries).toMatchObject([
    { kind: "user_message", id: "round", text: "查询", status: "success", endedAt: 10 },
    { kind: "assistant_message", parts: [{ kind: "text", text: "准备查询" }], status: "success" },
    {
      kind: "tool_call",
      toolName: "query",
      input: '{"value":1}',
      output: ["结果"],
      status: "success",
      createdAt: 7,
    },
    {
      kind: "tool_call",
      toolName: "query",
      input: '{"value":2}',
      output: ["旧回执"],
      status: "success",
      createdAt: 4,
    },
    { kind: "assistant_message", parts: [{ kind: "text", text: "完成" }], status: "success" },
  ]);
  expect(view.take_change().replace).toBe(true); // 排在前面的调用后结算，前端需要按序重排。
  const restored = new AgentChatView();
  for (const record of view.branch_records()) restored.records.set(record.id, record);
  for (const submission of view.submissions.values())
    restored.submissions.set(submission.id, submission);
  restored.refresh(conversationId, state);
  expect(restored.entries).toEqual(view.entries);
});

it("工具仅在任务启动后显示运行态，且仅对所属分支可见", () => {
  const mainConversation = 1 as ConversationId;
  const branchConversation = 2 as ConversationId;
  const state = AgentChatDoc.definition.initial(null);
  state.rounds.round = {
    status: "running",
    checkpoint: 0 as EntryId,
    endedAt: null,
    averageTokensPerSecond: null,
    failure: null,
  };
  const userRecord: EntryRecord = {
    id: 1 as EntryId,
    conversationId: mainConversation,
    kind: AGENT_INPUT_ENTRY_KIND,
    data: {
      roundId: "round",
      message: { text: "执行", attachments: [] },
      delivery: "round",
    },
    model: [{ role: "user", content: "执行", timestamp: 1 }],
  };
  const callRecord: EntryRecord = {
    id: 2 as EntryId,
    conversationId: mainConversation,
    kind: "pi.assistant",
    model: [
      fauxAssistantMessage([fauxToolCall("query", { value: 1 }, { id: "call-1" })], {
        stopReason: "toolUse",
        timestamp: 10,
      }),
    ],
  };
  const resultRecord: EntryRecord = {
    id: 3 as EntryId,
    conversationId: mainConversation,
    kind: "pi.tool",
    model: [
      {
        role: "toolResult",
        toolCallId: "call-1",
        toolName: "query",
        content: [{ type: "text", text: "完成" }],
        isError: false,
        timestamp: 20,
        durationMs: 6,
      },
    ],
  };
  const pendingTask = {
    id: 4 as TaskId<JsonValue>,
    conversationId: mainConversation,
    kind: "pi.tool",
    version: 4,
    input: { kind: "model", assistant: callRecord.id, callId: "call-1" },
    background: false,
    abortRequested: false,
    state: { status: "pending", checkpoint: { phase: "call" } },
  } satisfies TaskRecord<JsonValue, JsonValue, JsonValue>;
  const view = new AgentChatView();
  view.conversations.set(mainConversation, { id: mainConversation });
  view.conversations.set(branchConversation, {
    id: branchConversation,
    parent: { conversationId: mainConversation, at: userRecord.id },
  });
  expect(
    view.observe({
      seq: 1 as Seq,
      changes: [
        { type: "entry", value: userRecord },
        { type: "entry", value: callRecord },
        { type: "task", value: pendingTask },
      ],
    }),
  ).toEqual([]);
  view.refresh(mainConversation, state);
  expect(view.entries).toHaveLength(1);
  const runningTask = {
    ...pendingTask,
    startedAt: 14,
    state: { status: "running", checkpoint: { phase: "call" } },
  } satisfies TaskRecord<JsonValue, JsonValue, JsonValue>;
  expect(view.observe({ seq: 2 as Seq, changes: [{ type: "task", value: runningTask }] })).toEqual([
    { assistant: callRecord.id, callId: "call-1", startedAt: 14 },
  ]);
  view.refresh(branchConversation, state);
  expect(view.entries).toHaveLength(1);
  view.refresh(mainConversation, state);
  expect(view.entries[1]).toMatchObject({
    kind: "tool_call",
    status: "running",
    createdAt: 14,
  });
  view.observe({
    seq: 3 as Seq,
    changes: [
      { type: "entry", value: resultRecord },
      {
        type: "task",
        value: {
          ...runningTask,
          state: { status: "terminal", outcome: { status: "completed", result: null } },
        },
      },
    ],
  });
  view.refresh(mainConversation, state);
  expect(view.entries[1]).toMatchObject({
    kind: "tool_call",
    status: "success",
    output: ["完成"],
    createdAt: 14,
  });
});

it.each([
  ["aborted", "stopped"],
  ["error", "error"],
] as const)(
  "终态为 %s 的助手消息忽略未完成的工具调用块，保留已有正文",
  (stopReason, expectedStatus) => {
    const conversationId = 1 as ConversationId;
    const state = AgentChatDoc.definition.initial(null);
    state.rounds.round = {
      status: expectedStatus,
      checkpoint: 0 as EntryId,
      endedAt: 10,
      averageTokensPerSecond: null,
      failure: null,
    };
    const records: EntryRecord[] = [
      {
        id: 1 as EntryId,
        conversationId,
        kind: AGENT_INPUT_ENTRY_KIND,
        data: {
          roundId: "round",
          message: { text: "查询", attachments: [] },
          delivery: "round",
        },
        model: [{ role: "user", content: "查询", timestamp: 1 }],
      },
      {
        id: 2 as EntryId,
        conversationId,
        kind: "test",
        model: [
          fauxAssistantMessage(
            [fauxText("准备查询"), fauxToolCall("query", { partial: true }, { id: "call" })],
            { stopReason },
          ),
        ],
      },
    ];
    const view = new AgentChatView();
    for (const record of records) view.records.set(record.id, record);
    view.refresh(conversationId, state);
    expect(view.entries).toMatchObject([
      { kind: "user_message", id: "round", status: expectedStatus },
      {
        kind: "assistant_message",
        parts: [{ kind: "text", text: "准备查询" }],
        status: expectedStatus,
      },
    ]);
    expect(view.entries.some((entry) => entry.kind === "tool_call")).toBe(false);
  },
);

it("失败轮次把原因摘要投影到公开的用户消息", () => {
  const conversationId = 1 as ConversationId;
  const state = AgentChatDoc.definition.initial(null);
  state.rounds.round = {
    status: "error",
    checkpoint: 0 as EntryId,
    endedAt: 10,
    averageTokensPerSecond: null,
    failure: { status: 400, detail: "Upstream request failed: [security_audit_fail]" },
  };
  const view = new AgentChatView();
  view.records.set(1, {
    id: 1 as EntryId,
    conversationId,
    kind: AGENT_INPUT_ENTRY_KIND,
    data: {
      roundId: "round",
      message: { text: "问题", attachments: [] },
      delivery: "round",
    },
  });
  view.refresh(conversationId, state);
  expect(view.entries).toMatchObject([
    {
      kind: "user_message",
      id: "round",
      text: "问题",
      status: "error",
      failure: { status: 400, detail: "Upstream request failed: [security_audit_fail]" },
    },
  ]);
});

it("流式变化只返回当前条目，终帧与提交变化顺序不影响恢复结果", () => {
  const conversationId = 1 as ConversationId;
  const taskId = 5000 as TaskId;
  const state = AgentChatDoc.definition.initial(null);
  state.inputs.input = {
    roundId: "round",
    message: { text: "问题", attachments: [] },
    delivery: "round",
  };
  state.rounds.round = {
    status: "running",
    checkpoint: 0 as EntryId,
    endedAt: null,
    averageTokensPerSecond: null,
    failure: null,
  };
  const view = new AgentChatView();
  view.conversations.set(conversationId, { id: conversationId });
  view.submissions.set(1, {
    id: 1 as SubmissionId,
    conversationId,
    requestId: "input",
    type: "input",
    status: "placed",
    entry: 1 as EntryId,
  });
  view.records.set(1, {
    id: 1 as EntryId,
    conversationId,
    kind: "pi.user",
    model: [{ role: "user", content: "问题", timestamp: 1 }],
  });
  view.records.set(2, {
    id: 2 as EntryId,
    conversationId,
    kind: "pi.assistant",
    model: [fauxAssistantMessage("历史", { timestamp: 2 })],
  });
  view.refresh(conversationId, state);
  view.take_change();
  const oldEntry = view.entries[1];
  const partial = fauxAssistantMessage("开头", { timestamp: 2000 });
  const live: LiveState = {
    run: { taskId, turns: 0, inputs: [1 as SubmissionId] },
    generation: {
      attempt: 0,
      message: partial as NonNullable<NonNullable<LiveState["generation"]>["message"]>,
    },
  };
  view.update_live(live);
  view.refresh(conversationId, state);
  expect(view.take_change()).toMatchObject({
    replace: false,
    entries: [{ id: "assistant:5000", status: "running" }],
  });
  view.update_live(live);
  view.refresh(conversationId, state);
  expect(view.take_change().entries).toEqual([]);
  const failed: EntryRecord = {
    id: 5001 as EntryId,
    conversationId,
    byTaskId: taskId,
    kind: "pi.assistant",
    model: [fauxAssistantMessage("中间失败", { timestamp: 2000, stopReason: "error" })],
  };
  view.update_live({});
  view.observe({
    seq: 2 as Seq,
    changes: [{ type: "entry", value: failed }],
  });
  view.refresh(conversationId, state);
  view.take_change();
  const retry: LiveState = {
    ...live,
    generation: {
      attempt: 1,
      message: { ...live.generation!.message!, content: [{ type: "text", text: "重试正文" }] },
    },
  };
  view.update_live(retry);
  view.refresh(conversationId, state);
  expect(view.take_change().entries).toMatchObject([
    { id: "assistant:5000", status: "running", parts: [{ text: "重试正文" }] },
  ]);
  view.update_live(live);
  view.refresh(conversationId, state, "stopping");
  expect(view.take_change().entries).toEqual([]);
  const completed: EntryRecord = {
    id: 5002 as EntryId,
    conversationId,
    byTaskId: taskId,
    kind: "pi.assistant",
    model: [fauxAssistantMessage("完整回答", { timestamp: 2000 })],
  };
  view.update_live({});
  view.observe({ seq: 4 as Seq, changes: [{ type: "entry", value: completed }] });
  view.refresh(conversationId, state, "stopping");
  expect(view.take_change()).toMatchObject({
    replace: false,
    entries: [{ id: "assistant:5000", status: "success", parts: [{ text: "完整回答" }] }],
  });
  expect(view.entries[1]).toBe(oldEntry);
  const restored = new AgentChatView();
  for (const record of view.branch_records()) restored.records.set(record.id, record);
  for (const submission of view.submissions.values())
    restored.submissions.set(submission.id, submission);
  restored.refresh(conversationId, state);
  expect(restored.entries).toEqual(view.entries);
});

/** 压缩投影使用原生任务身份，状态来自各测试指定的 SDK 事实。 */
function compaction_task(result: JsonValue) {
  return {
    id: 2 as TaskId<JsonValue>,
    conversationId: 1 as ConversationId,
    kind: "pi.compaction",
    version: 1,
    input: { reason: "manual" },
    background: false,
    abortRequested: false,
    state: { status: "terminal", outcome: { status: "completed", result } },
  } satisfies TaskRecord<JsonValue, JsonValue, JsonValue>;
}

it("摘要回执更新已结束任务的时间线，恢复得到相同结果", () => {
  const task = compaction_task({ submissionId: 3 });
  const queued: SubmissionRecord = {
    id: 3 as SubmissionId,
    conversationId: task.conversationId,
    type: "write",
    status: "queued",
  };
  const state = { ...AgentChatDoc.definition.initial(null), compactionStartedAt: { 2: 1000 } };
  const view = new AgentChatView();
  view.observe({
    seq: 1 as Seq,
    changes: [
      { type: "task", value: task },
      { type: "submission", value: queued },
    ],
  });
  view.refresh(task.conversationId, state);
  expect(view.entries[0]?.status).toBe("running");
  const done: SubmissionRecord = { ...queued, status: "done", entry: 4 as EntryId };
  view.observe({ seq: 2 as Seq, changes: [{ type: "submission", value: done }] });
  view.refresh(task.conversationId, state);
  expect(view.entries[0]?.status).toBe("success");
  const restored = new AgentChatView();
  restored.submissions.set(done.id, done);
  restored.compactions.set(task.id, task);
  restored.refresh(task.conversationId, state);
  expect(restored.entries).toEqual(view.entries);
});

it("空结果始终隐藏压缩块，恢复也不公开空操作", () => {
  const task = compaction_task({});
  const state = { ...AgentChatDoc.definition.initial(null), compactionStartedAt: { 2: 1000 } };
  const view = new AgentChatView();
  view.observe({ seq: 1 as Seq, changes: [{ type: "task", value: task }] });
  view.refresh(task.conversationId, state);
  expect(view.entries).toEqual([]);
  expect(view.take_change().entries).toEqual([]);
  const restored = new AgentChatView();
  restored.compactions.set(task.id, task);
  restored.refresh(task.conversationId, state);
  expect(restored.entries).toEqual([]);
});

it("摘要阶段取消保留起点，选择阶段取消隐藏，失败保留诊断条目", () => {
  const task = {
    ...compaction_task({}),
    state: { status: "terminal", outcome: { status: "aborted" } },
  } satisfies TaskRecord<JsonValue, JsonValue, JsonValue>;
  const state = AgentChatDoc.definition.initial(null);
  const view = new AgentChatView();
  view.compactions.set(task.id, task);
  view.refresh(task.conversationId, state);
  expect(view.entries).toEqual([]);
  view.refresh(task.conversationId, { ...state, compactionStartedAt: { 2: 1000 } });
  expect(view.entries[0]).toMatchObject({ status: "stopped", createdAt: 1000 });
  const failed = {
    ...task,
    state: {
      status: "terminal",
      outcome: { status: "failed", error: { message: "model unavailable" } },
    },
  } satisfies TaskRecord<JsonValue, JsonValue, JsonValue>;
  const failed_view = new AgentChatView();
  failed_view.compactions.set(failed.id, failed);
  failed_view.refresh(failed.conversationId, state);
  expect(failed_view.entries[0]).toMatchObject({ status: "error", createdAt: null });
});

it("timeline_window 按内容条目分页并额外附带轮次头", () => {
  const { view } = timeline_fixture([
    { id: "round-1", content: 3 },
    { id: "round-2", content: 3 },
    { id: "round-3", content: 2 },
  ]);

  const window = view.timeline_window(null, 4);

  // 4 条内容条目落在第 2、3 轮，轮次头额外附带且不占页预算。
  expect(window.entries.map((entry) => entry.id)).toEqual([
    "assistant:entry:7",
    "assistant:entry:8",
    "assistant:entry:10",
    "assistant:entry:11",
  ]);
  expect(window.headers.map((entry) => entry.id)).toEqual(["round-2", "round-3"]);
  expect(window.rounds).toEqual([
    { id: "round-2", hasEarlier: true },
    { id: "round-3", hasEarlier: false },
  ]);
  expect(window).toMatchObject({ hasEarlier: true, nextCursor: "assistant:entry:7" });
});

it("timeline_window 用游标继续向前读取并收敛到最早一页", () => {
  const { view } = timeline_fixture([
    { id: "round-1", content: 3 },
    { id: "round-2", content: 3 },
    { id: "round-3", content: 2 },
  ]);

  const middle = view.timeline_window("assistant:entry:7", 4);
  expect(middle.entries.map((entry) => entry.id)).toEqual([
    "assistant:entry:2",
    "assistant:entry:3",
    "assistant:entry:4",
    "assistant:entry:6",
  ]);
  expect(middle.headers.map((entry) => entry.id)).toEqual(["round-1", "round-2"]);
  expect(middle.rounds).toEqual([
    { id: "round-1", hasEarlier: false },
    { id: "round-2", hasEarlier: false },
  ]);
  expect(middle).toMatchObject({ hasEarlier: true, nextCursor: "assistant:entry:2" });

  const first = view.timeline_window(middle.nextCursor, 4);
  expect(first.entries).toEqual([]);
  expect(first.headers.map((entry) => entry.id)).toEqual(["round-1"]);
  expect(first.rounds).toEqual([{ id: "round-1", hasEarlier: false }]);
  expect(first).toMatchObject({ hasEarlier: false, nextCursor: null });
});

it("timeline_window 允许轮次头加加载更早的部分轮次", () => {
  const { view } = timeline_fixture([
    { id: "round-1", content: 3 },
    { id: "round-2", content: 3 },
    { id: "round-3", content: 2 },
  ]);

  const window = view.timeline_window(null, 1);

  expect(window.entries.map((entry) => entry.id)).toEqual(["assistant:entry:11"]);
  expect(window.headers.map((entry) => entry.id)).toEqual(["round-3"]);
  expect(window.rounds).toEqual([{ id: "round-3", hasEarlier: true }]);
  expect(window).toMatchObject({ hasEarlier: true, nextCursor: "assistant:entry:11" });
});

it("压缩条目按任务身份归属历史轮次，不被最新轮次覆盖", () => {
  const { view } = timeline_fixture([
    { id: "round-1", content: 2, compaction: true },
    { id: "round-2", content: 2 },
  ]);

  const compaction = view.entries.find((entry) => entry.kind === "context_compaction");
  expect(compaction?.roundId).toBe("round-1");
});

it("历史页按压缩条目真实轮次分页，不把最新轮次标记为更早", () => {
  const { view } = timeline_fixture([
    { id: "round-1", content: 1, compaction: true },
    { id: "round-2", content: 1 },
    { id: "round-3", content: 1 },
  ]);

  const latest = view.timeline_window(null, 1);
  expect(latest.rounds).toEqual([{ id: "round-3", hasEarlier: false }]);

  const middle = view.timeline_window(latest.nextCursor, 1);
  const earliest = view.timeline_window(middle.nextCursor, 1);
  // 含历史压缩的页面只带自己的轮次头，不会把最新轮次头带回来。
  expect(earliest.entries.map((entry) => entry.id)).toEqual(["compaction:3"]);
  expect(earliest.rounds).toEqual([
    { id: "round-1", hasEarlier: true },
    { id: "round-2", hasEarlier: false },
  ]);
});

it("压缩任务晚于后续轮次完成时仍归属创建时的轮次", () => {
  const conversationId = 1 as ConversationId;
  const state = AgentChatDoc.definition.initial(null);
  state.rounds["round-1"] = {
    status: "success",
    checkpoint: 0 as EntryId,
    endedAt: 10,
    averageTokensPerSecond: null,
    failure: null,
  };
  state.rounds["round-2"] = { ...state.rounds["round-1"] };
  const input = (id: number, roundId: string): EntryRecord => ({
    id: id as EntryId,
    conversationId,
    kind: AGENT_INPUT_ENTRY_KIND,
    data: {
      roundId,
      message: { text: roundId, attachments: [] },
      delivery: "round",
    },
  });
  const answer = (id: number): EntryRecord => ({
    id: id as EntryId,
    conversationId,
    kind: "test",
    model: [fauxAssistantMessage(`answer-${id}`, { timestamp: id })],
  });
  const running = {
    id: 2 as TaskId<JsonValue>,
    conversationId,
    kind: "pi.compaction",
    version: 1,
    input: { reason: "manual" },
    background: false,
    abortRequested: false,
    state: { status: "running", checkpoint: null },
  } satisfies TaskRecord<JsonValue, JsonValue, JsonValue>;
  const view = new AgentChatView();
  view.observe({
    seq: 1 as Seq,
    changes: [
      ...([input(1, "round-1"), answer(4), input(5, "round-2"), answer(6)] as EntryRecord[]).map(
        (value) => ({ type: "entry" as const, value }),
      ),
      { type: "task", value: running },
    ],
  });
  view.refresh(conversationId, state);
  const timed = { ...state, compactionStartedAt: { 2: 1000 } };
  view.refresh(conversationId, timed);
  expect(view.entries.find((entry) => entry.kind === "context_compaction")?.roundId).toBe(
    "round-1",
  );
  const completed = {
    ...running,
    state: { status: "terminal", outcome: { status: "completed", result: { entryId: 3 } } },
  } satisfies TaskRecord<JsonValue, JsonValue, JsonValue>;
  view.observe({ seq: 2 as Seq, changes: [{ type: "task", value: completed }] });
  view.refresh(conversationId, timed);
  expect(view.entries.find((entry) => entry.kind === "context_compaction")?.roundId).toBe(
    "round-1",
  );
});

it("timeline_window 拒绝失效游标与非法页大小", () => {
  const { view } = timeline_fixture([{ id: "round-1", content: 1 }]);

  expect(() => view.timeline_window("missing", 4)).toThrow("agent_timeline_cursor_expired");
  expect(() => view.timeline_window(null, 0)).toThrow("Agent timeline page size is invalid.");
});

it("常驻记录与投影都只保留工具输出预览，完整输出按条目身份按需读回", async () => {
  const conversationId = 1 as ConversationId;
  const state = AgentChatDoc.definition.initial(null);
  state.rounds.round = {
    status: "success",
    checkpoint: 0 as EntryId,
    endedAt: 10,
    averageTokensPerSecond: null,
    failure: null,
  };
  const records: EntryRecord[] = [
    {
      id: 1 as EntryId,
      conversationId,
      kind: AGENT_INPUT_ENTRY_KIND,
      data: {
        roundId: "round",
        message: { text: "查询", attachments: [] },
        delivery: "round",
      },
    },
    {
      id: 2 as EntryId,
      conversationId,
      kind: "test",
      model: [
        fauxAssistantMessage([fauxToolCall("query", { value: 1 }, { id: "call" })], {
          stopReason: "toolUse",
          timestamp: 2,
        }),
      ],
    },
    {
      id: 3 as EntryId,
      conversationId,
      kind: "test",
      model: [
        {
          role: "toolResult",
          toolCallId: "call",
          toolName: "query",
          content: [{ type: "text", text: "x".repeat(3000) }],
          isError: false,
          timestamp: 3,
        },
      ],
    },
  ];
  const view = new AgentChatView();
  // 生产路径由 restore_records / observe 存入瘦化记录；完整正文只由 reader 提供。
  for (const record of records) view.records.set(record.id, slim_entry_record(record));
  view.set_full_record_reader(async (id) => records.find((record) => record.id === id));
  view.refresh(conversationId, state);

  const tool_id = "tool:2:call";
  const projection = view.entries.find((entry) => entry.kind === "tool_call");
  const preview = view
    .timeline_window(null, 40)
    .entries.find((entry) => entry.kind === "tool_call");

  // 常驻 rows、分页窗口与瘦化记录都不持有完整正文。
  expect(projection).toMatchObject({ output: ["x".repeat(2048)], outputTruncated: true });
  expect(preview).toMatchObject({ output: ["x".repeat(2048)], outputTruncated: true });
  expect(Buffer.byteLength(tool_result_text(view.records.get(3)), "utf8")).toBeLessThan(3000);
  // 详情弹窗按身份读回完整输出，且清除截断标记。
  await expect(view.read_full_entry(tool_id)).resolves.toMatchObject({
    output: ["x".repeat(3000)],
    outputTruncated: false,
  });
  await expect(view.read_full_entry("missing")).resolves.toBeUndefined();
});

/** 构造按记录身份排序的轮次历史，轮次头后接指定数量的助手内容。 */
function timeline_fixture(rounds: Array<{ id: string; content: number; compaction?: boolean }>): {
  view: AgentChatView;
  state: ReturnType<typeof AgentChatDoc.definition.initial>;
} {
  const conversationId = 1 as ConversationId;
  const state = AgentChatDoc.definition.initial(null);
  const records: EntryRecord[] = [];
  const tasks: TaskRecord<JsonValue, JsonValue, JsonValue>[] = [];
  let next_id = 1;
  for (const round of rounds) {
    records.push({
      id: next_id++ as EntryId,
      conversationId,
      kind: AGENT_INPUT_ENTRY_KIND,
      data: {
        roundId: round.id,
        message: { text: round.id, attachments: [] },
        delivery: "round",
      },
    });
    state.rounds[round.id] = {
      status: "success",
      checkpoint: 0 as EntryId,
      endedAt: 10,
      averageTokensPerSecond: null,
      failure: null,
    };
    for (let index = 0; index < round.content; index++) {
      const id = next_id++;
      records.push({
        id: id as EntryId,
        conversationId,
        kind: "test",
        model: [fauxAssistantMessage(`${round.id}-${index}`, { timestamp: id })],
      });
    }
    // 压缩任务与条目共用身份序列，因此能落在该轮次内容之间。
    if (round.compaction === true) {
      const id = next_id++;
      tasks.push({
        id: id as TaskId<JsonValue>,
        conversationId,
        kind: "pi.compaction",
        version: 1,
        input: { reason: "manual" },
        background: false,
        abortRequested: false,
        state: { status: "terminal", outcome: { status: "completed", result: { entryId: 3 } } },
      });
      state.compactionStartedAt[id] = id;
    }
  }
  const view = new AgentChatView();
  for (const record of records) view.records.set(record.id, record);
  for (const task of tasks) view.compactions.set(task.id, task);
  view.refresh(conversationId, state);
  return { view, state };
}
