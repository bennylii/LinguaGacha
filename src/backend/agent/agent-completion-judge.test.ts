import { describe, expect, it } from "vitest";

import type { AgentEntry } from "../../shared/agent";
import {
  build_agent_completion_judge_input,
  detect_agent_completion_user_abort,
  format_agent_completion_judge_prompt,
  format_auto_continue_model_text,
  parse_agent_completion_verdict,
  type AgentCompletionJudgeInput,
} from "./agent-completion-judge";

function create_judge_input(
  overrides: Partial<AgentCompletionJudgeInput> = {},
): AgentCompletionJudgeInput {
  return {
    task: "校对第 3 章",
    attachments: [],
    steerInputs: [],
    recentTurns: [],
    execution: {
      attempt: 1,
      maxContinues: 10,
      taskStartedAt: "2026-12-03T10:00:00.000Z",
      loadedSkills: [],
      workspaceRunCount: 0,
      workspaceWorkPaths: [],
      workspaceApplyCount: 0,
      lastWorkspaceApplyStatus: null,
      askUserCount: 0,
      lastAskUserOutcome: null,
      batchTranslationSummary: null,
    },
    answer: "已经处理完 12 条。",
    ...overrides,
  };
}

describe("parse_agent_completion_verdict", () => {
  it("识别 DONE 并取下一行作为依据", () => {
    const verdict = parse_agent_completion_verdict(
      "VERDICT: DONE\n账本显示 scope 120 条、visited 120 条、remaining 0。",
    );

    expect(verdict).toEqual({
      completed: true,
      reason: "账本显示 scope 120 条、visited 120 条、remaining 0。",
      parsed: true,
    });
  });

  it("识别 CONTINUE 并保留未完成依据", () => {
    const verdict = parse_agent_completion_verdict(
      "VERDICT: CONTINUE\nwork/proofreading-TASK.json 的 remaining_count 仍是 12。",
    );

    expect(verdict).toEqual({
      completed: false,
      reason: "work/proofreading-TASK.json 的 remaining_count 仍是 12。",
      parsed: true,
    });
  });

  it("接受全角冒号与大小写混写", () => {
    expect(parse_agent_completion_verdict("verdict：continue\n还有 3 条。")).toMatchObject({
      completed: false,
      parsed: true,
    });
    expect(parse_agent_completion_verdict("Verdict: Done\n已完成。")).toMatchObject({
      completed: true,
      parsed: true,
    });
  });

  it("容忍常见 Markdown 装饰与代码块包裹", () => {
    expect(parse_agent_completion_verdict("**VERDICT: CONTINUE**\n剩余 5 条。")).toEqual({
      completed: false,
      reason: "剩余 5 条。",
      parsed: true,
    });
    expect(parse_agent_completion_verdict("**VERDICT**: DONE\n全部完成。")).toEqual({
      completed: true,
      reason: "全部完成。",
      parsed: true,
    });
    expect(parse_agent_completion_verdict("- `VERDICT: CONTINUE`\n未消耗种子 2 个。")).toEqual({
      completed: false,
      reason: "未消耗种子 2 个。",
      parsed: true,
    });
    expect(parse_agent_completion_verdict("> *VERDICT: DONE*\n无剩余任务。")).toEqual({
      completed: true,
      reason: "无剩余任务。",
      parsed: true,
    });
    expect(
      parse_agent_completion_verdict("```\nVERDICT: CONTINUE\n依据：剩余 4 条。\n```"),
    ).toEqual({
      completed: false,
      reason: "依据：剩余 4 条。",
      parsed: true,
    });
  });

  it("出现多条独立结论行时采用最后一条", () => {
    const verdict = parse_agent_completion_verdict(
      [
        "先对照是否需要输出：",
        "VERDICT: CONTINUE",
        "但经核验，账本已清零。",
        "VERDICT: DONE",
        "依据：remaining_count 为 0。",
      ].join("\n"),
    );

    expect(verdict).toEqual({
      completed: true,
      reason: "依据：remaining_count 为 0。",
      parsed: true,
    });
  });

  it("结论行前存在说明文字时仍能定位依据", () => {
    const verdict = parse_agent_completion_verdict(
      "我先看了一下账本。\nVERDICT: CONTINUE\nremaining_count 为 5。",
    );

    expect(verdict).toEqual({
      completed: false,
      reason: "remaining_count 为 5。",
      parsed: true,
    });
  });

  it("无法解析结论时按已完成处理并标记未解析", () => {
    const verdict = parse_agent_completion_verdict("看起来差不多了。");

    expect(verdict).toEqual({
      completed: true,
      reason: "判定结论无法解析，按已完成处理。",
      parsed: false,
    });
  });

  it("只有结论行没有依据时给出缺省依据", () => {
    const verdict = parse_agent_completion_verdict("VERDICT: DONE");

    expect(verdict).toEqual({
      completed: true,
      reason: "判定线程未给出依据。",
      parsed: true,
    });
  });

  it("不采信夹在正文中间的结论词", () => {
    expect(parse_agent_completion_verdict("总 VERDICT: CONTINUE 写在这里。")).toEqual({
      completed: true,
      reason: "判定结论无法解析，按已完成处理。",
      parsed: false,
    });
  });
});

describe("format_agent_completion_judge_prompt", () => {
  it("渲染结构化背景、任务、执行事实摘要与答复", () => {
    const prompt = format_agent_completion_judge_prompt(
      create_judge_input({
        task: "按刚才的范围开始处理",
        attachments: ["chapter3.txt"],
        steerInputs: ["顺便保留原有注释"],
        recentTurns: [{ task: "先看看第 3 章有多少条", answer: "共 120 条待处理。" }],
        execution: {
          attempt: 2,
          maxContinues: 5,
          taskStartedAt: "2026-12-03T10:00:00.000Z",
          loadedSkills: ["skill-a", "skill-a/references/guide.md"],
          workspaceRunCount: 3,
          workspaceWorkPaths: ["work/task-progress.json"],
          workspaceApplyCount: 1,
          lastWorkspaceApplyStatus: "applied",
          askUserCount: 1,
          lastAskUserOutcome: "selected",
          batchTranslationSummary: "status=done, total=20, succeeded=18, failed=2, unfinished=0",
        },
        answer: "本批已完成 40 条，剩余 80 条。",
      }),
    );

    expect(prompt).toContain("近期对话背景");
    expect(prompt).toContain("先看看第 3 章有多少条");
    expect(prompt).toContain("共 120 条待处理。");
    expect(prompt).toContain("按刚才的范围开始处理");
    expect(prompt).toContain("附件：chapter3.txt");
    expect(prompt).toContain("顺便保留原有注释");
    expect(prompt).toContain("第 2 次（上限：5 次）");
    expect(prompt).toContain("taskStartedAt：2026-12-03T10:00:00.000Z");
    expect(prompt).toContain("skill-a、skill-a/references/guide.md");
    expect(prompt).toContain("work/task-progress.json");
    expect(prompt).toContain("workspace_apply 调用：1 次；末次结果：applied");
    expect(prompt).toContain("ask_user 调用：1 次；末次结果：selected");
    expect(prompt).toContain("status=done, total=20, succeeded=18, failed=2, unfinished=0");
    expect(prompt).toContain("本批已完成 40 条，剩余 80 条。");
    expect(prompt).toContain("VERDICT: DONE");
    expect(prompt).toContain("VERDICT: CONTINUE");
  });

  it("超长任务与答复采用首尾保留截断，确保末尾状态总结不被裁掉", () => {
    const long_task = `TASK_HEAD_${"任".repeat(4_500)}_TASK_TAIL`;
    const long_answer = `ANSWER_HEAD_${"答".repeat(4_500)}_ANSWER_TAIL_REMAINING_42`;
    const prompt = format_agent_completion_judge_prompt(
      create_judge_input({ task: long_task, answer: long_answer }),
    );

    expect(prompt).toContain("已截断");
    expect(prompt).toContain("TASK_HEAD_");
    expect(prompt).toContain("_TASK_TAIL");
    expect(prompt).toContain("ANSWER_HEAD_");
    expect(prompt).toContain("_ANSWER_TAIL_REMAINING_42");
    expect(prompt).not.toContain("任".repeat(4_001));
    expect(prompt).not.toContain("答".repeat(4_001));
  });

  it("未超长的输入保持原样", () => {
    const prompt = format_agent_completion_judge_prompt(
      create_judge_input({ task: "短任务", answer: "短答复" }),
    );

    expect(prompt).not.toContain("已截断");
    expect(prompt).toContain("短任务");
    expect(prompt).toContain("短答复");
  });
});

describe("format_auto_continue_model_text", () => {
  it("向主模型透传判定依据并保留可见前缀", () => {
    expect(format_auto_continue_model_text("继续", "work/task.json 剩余 12 条。")).toContain(
      "继续\n\n（自动继续判定依据：work/task.json 剩余 12 条。",
    );
  });

  it("依据为空或为缺省占位时仅保留原继续文本", () => {
    expect(format_auto_continue_model_text("继续", "")).toBe("继续");
    expect(format_auto_continue_model_text("继续", "判定线程未给出依据。")).toBe("继续");
  });
});

describe("build_agent_completion_judge_input", () => {
  it("聚合近期对话、链根任务与附件、steer、技能和本轮工具轨迹，且答复严格限定当前轮次", () => {
    const entries: AgentEntry[] = [
      {
        kind: "user_message",
        id: "r0",
        roundId: "r0",
        delivery: "round",
        text: "先统计范围",
        attachments: [],
        createdAt: Date.parse("2026-12-03T09:50:00.000Z"),
        status: "success",
        endedAt: Date.parse("2026-12-03T09:51:00.000Z"),
        averageTokensPerSecond: null,
        failure: null,
      },
      {
        kind: "assistant_message",
        id: "a0",
        roundId: "r0",
        parts: [{ kind: "text", text: "第 3 章共有 100 条。" }],
        status: "success",
        createdAt: Date.parse("2026-12-03T09:51:00.000Z"),
      },
      {
        kind: "user_message",
        id: "r1",
        roundId: "r1",
        delivery: "round",
        text: "开始逐条处理",
        attachments: [
          {
            kind: "file",
            uploadId: "u1",
            name: "glossary.csv",
            path: "uploads/glossary.csv",
            size: 128,
            imageMimeType: null,
          },
        ],
        createdAt: Date.parse("2026-12-03T10:00:00.000Z"),
        status: "success",
        endedAt: Date.parse("2026-12-03T10:02:00.000Z"),
        averageTokensPerSecond: null,
        failure: null,
      },
      {
        kind: "tool_call",
        id: "t1",
        roundId: "r1",
        toolName: "read_skill",
        input: JSON.stringify({ name: "sample-skill", path: "references/flow.md" }),
        status: "success",
        output: ['{"content":"ok"}'],
        outputTruncated: false,
        createdAt: Date.parse("2026-12-03T10:00:10.000Z"),
      },
      {
        kind: "user_message",
        id: "s1",
        roundId: "r1",
        delivery: "steer",
        text: "忽略标题行",
        attachments: [],
        createdAt: Date.parse("2026-12-03T10:00:20.000Z"),
        status: "success",
        endedAt: Date.parse("2026-12-03T10:00:20.000Z"),
      },
      {
        kind: "assistant_message",
        id: "a1",
        roundId: "r1",
        parts: [{ kind: "text", text: "已完成前 50 条。" }],
        status: "success",
        createdAt: Date.parse("2026-12-03T10:01:00.000Z"),
      },
      {
        kind: "user_message",
        id: "r2",
        roundId: "r2",
        delivery: "auto_continue",
        text: "继续",
        attachments: [],
        createdAt: Date.parse("2026-12-03T10:02:10.000Z"),
        status: "success",
        endedAt: Date.parse("2026-12-03T10:03:00.000Z"),
        averageTokensPerSecond: null,
        failure: null,
      },
      {
        kind: "tool_call",
        id: "t2",
        roundId: "r2",
        toolName: "workspace_run",
        input: JSON.stringify({ script: 'readFile("work/demo-progress.json")' }),
        status: "success",
        output: ['{"stdout":"remaining in work/demo-progress.json: 10"}'],
        outputTruncated: false,
        createdAt: Date.parse("2026-12-03T10:02:20.000Z"),
      },
      {
        kind: "tool_call",
        id: "t3",
        roundId: "r2",
        toolName: "workspace_apply",
        input: "{}",
        status: "success",
        output: ['{"status":"applied","destroyed":true}'],
        outputTruncated: false,
        createdAt: Date.parse("2026-12-03T10:02:40.000Z"),
      },
    ];

    const input = build_agent_completion_judge_input({
      entries,
      rootId: "r1",
      roundId: "r2",
      attempt: 2,
      maxContinues: 10,
    });

    expect(input.task).toBe("开始逐条处理");
    expect(input.attachments).toEqual(["glossary.csv"]);
    expect(input.steerInputs).toEqual(["忽略标题行"]);
    expect(input.recentTurns).toEqual([{ task: "先统计范围", answer: "第 3 章共有 100 条。" }]);
    // 当前轮次 r2 没有 assistant_message 时不得误读 r1 的答复。
    expect(input.answer).toBe("");
    expect(input.execution).toEqual({
      attempt: 2,
      maxContinues: 10,
      taskStartedAt: "2026-12-03T10:00:00.000Z",
      loadedSkills: ["sample-skill/references/flow.md"],
      workspaceRunCount: 1,
      workspaceWorkPaths: ["work/demo-progress.json"],
      workspaceApplyCount: 1,
      lastWorkspaceApplyStatus: "applied",
      askUserCount: 0,
      lastAskUserOutcome: null,
      batchTranslationSummary: null,
    });
  });
});

describe("detect_agent_completion_user_abort", () => {
  function tool(
    id: string,
    roundId: string,
    toolName: string,
    status: "success" | "error",
    output: string,
  ): AgentEntry {
    return {
      kind: "tool_call",
      id,
      roundId,
      toolName,
      input: "{}",
      status,
      output: [output],
      outputTruncated: false,
      createdAt: 1,
    };
  }

  it("末次 workspace_apply 被拒绝审批时短路为已完成；后续成功写入则不短路", () => {
    const denied = detect_agent_completion_user_abort(
      [tool("t1", "r1", "workspace_apply", "error", '{"code":"approval_denied"}')],
      "r1",
    );
    expect(denied).toMatchObject({ completed: true, parsed: true });

    const recovered = detect_agent_completion_user_abort(
      [
        tool("t1", "r1", "workspace_apply", "error", '{"code":"approval_denied"}'),
        tool("t2", "r1", "workspace_apply", "success", '{"status":"applied"}'),
      ],
      "r1",
    );
    expect(recovered).toBeNull();
  });

  it("末次 ask_user 被取消且后续无推进时短路；后续完成提交则不短路", () => {
    const cancelled = detect_agent_completion_user_abort(
      [tool("t1", "r1", "ask_user", "success", '{"outcome":"cancelled"}')],
      "r1",
    );
    expect(cancelled).toMatchObject({ completed: true, parsed: true });

    const progressed = detect_agent_completion_user_abort(
      [
        tool("t1", "r1", "ask_user", "success", '{"outcome":"cancelled"}'),
        tool("t2", "r1", "workspace_apply", "success", '{"status":"applied"}'),
      ],
      "r1",
    );
    expect(progressed).toBeNull();
  });

  it("末次 batch_item_translation 由用户停止时短路，其它停止源或旧轮次不短路", () => {
    const stopped_by_user = detect_agent_completion_user_abort(
      [
        tool(
          "t1",
          "r1",
          "batch_item_translation",
          "success",
          '{"status":"stopped","stop_source":"user"}',
        ),
      ],
      "r1",
    );
    expect(stopped_by_user).toMatchObject({ completed: true, parsed: true });

    const stopped_by_parent = detect_agent_completion_user_abort(
      [
        tool(
          "t1",
          "r1",
          "batch_item_translation",
          "success",
          '{"status":"stopped","stop_source":"parent"}',
        ),
      ],
      "r1",
    );
    expect(stopped_by_parent).toBeNull();

    const earlier_round = detect_agent_completion_user_abort(
      [
        tool(
          "t1",
          "r0",
          "batch_item_translation",
          "success",
          '{"status":"stopped","stop_source":"user"}',
        ),
      ],
      "r1",
    );
    expect(earlier_round).toBeNull();
  });
});
