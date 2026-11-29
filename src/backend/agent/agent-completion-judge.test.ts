import { describe, expect, it, vi } from "vitest";
import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  getCurrentTools,
  type FauxResponseFactory,
} from "@earendil-works/pi-ai";

import {
  format_agent_completion_judge_prompt,
  judge_agent_task_completion,
  parse_agent_completion_verdict,
} from "./agent-completion-judge";
import { AgentRuntimeLog } from "./agent-runtime-log";
import { RuntimeOperationGate } from "../runtime-operation-gate";

describe("parse_agent_completion_verdict", () => {
  it("识别 DONE 并取下一行作为依据", () => {
    const verdict = parse_agent_completion_verdict(
      "VERDICT: DONE\n账本显示 scope 120 条、visited 120 条、remaining 0。",
    );

    expect(verdict.completed).toBe(true);
    expect(verdict.reason).toBe("账本显示 scope 120 条、visited 120 条、remaining 0。");
  });

  it("识别 CONTINUE 并要求引用可见答复", () => {
    const verdict = parse_agent_completion_verdict(
      "VERDICT: CONTINUE\nwork/proofreading-TASK.json 的 remaining_count 仍是 12。",
      "本轮结束。work/proofreading-TASK.json 的 remaining_count 仍是 12。",
    );

    expect(verdict.completed).toBe(false);
    expect(verdict.reason).toBe("work/proofreading-TASK.json 的 remaining_count 仍是 12。");
  });

  it("接受全角冒号与大小写混写", () => {
    expect(
      parse_agent_completion_verdict("verdict：continue\n还有 3 条。", "还有 3 条。").completed,
    ).toBe(false);
    expect(parse_agent_completion_verdict("Verdict: Done\n已完成。").completed).toBe(true);
  });

  it("结论行与依据行之间有空行时仍可解析，多余内容仍拒绝", () => {
    expect(
      parse_agent_completion_verdict("VERDICT: CONTINUE\n\n还有 3 条。", "本轮后还有 3 条。"),
    ).toEqual({ completed: false, reason: "还有 3 条。" });
    expect(parse_agent_completion_verdict("VERDICT: DONE\r\n\r\n全部 12 条已处理完。")).toEqual({
      completed: true,
      reason: "全部 12 条已处理完。",
    });
    expect(
      parse_agent_completion_verdict("VERDICT: CONTINUE\n\n还有 3 条。\n\n附加说明", "还有 3 条。")
        .completed,
    ).toBeNull();
  });

  it.each([
    "VERDICT: CONTINUE",
    "VERDICT: CONTINUE\n还有 3 条。\nVERDICT: DONE",
    "VERDICT: CONTINUE\n还有 3 条。\nVERDICT: CONTINUE",
    "说明\nVERDICT: CONTINUE\n还有 3 条。",
    "VERDICT: CONTINUE\n尚需继续。",
    "VERDICT: CONTINUE\nVERDICT: DONE",
    "总 VERDICT: DONE 写在这里。",
    "看起来差不多了。",
    "VERDICT: DONE",
  ])("证据或格式不满足协议时不判完成也不继续：%s", (output) => {
    expect(parse_agent_completion_verdict(output, "还有 3 条。").completed).toBeNull();
  });

  it("无法判定保留原因，不冒充已完成", () => {
    expect(parse_agent_completion_verdict("VERDICT: UNKNOWN\n需要用户确认。")).toEqual({
      completed: null,
      reason: "需要用户确认。",
    });
  });
});

describe("format_agent_completion_judge_prompt", () => {
  it("任务与答复都进入判定输入", () => {
    const prompt = format_agent_completion_judge_prompt("校对第 3 章", "已经处理完 12 条。");

    expect(prompt).toContain("校对第 3 章");
    expect(prompt).toContain("已经处理完 12 条。");
    expect(prompt).toContain("VERDICT: DONE");
    expect(prompt).toContain("VERDICT: CONTINUE");
  });

  it("超长输入被截断且标注截断", () => {
    const answer = `答复开头${"答".repeat(2_500)}这是中段${"答".repeat(3_500)}还有第 53 条未校对。`;
    const prompt = format_agent_completion_judge_prompt(
      `用户目标${"任".repeat(5_000)}不得改原文`,
      answer,
    );

    expect(prompt).toContain("已截断");
    expect(prompt).not.toContain("任".repeat(4_001));
    expect(prompt).not.toContain("答".repeat(4_001));
    expect(prompt).toContain("用户目标");
    expect(prompt).toContain("不得改原文");
    expect(prompt).toContain("答复开头");
    expect(prompt).toContain("还有第 53 条未校对。");
    expect(
      parse_agent_completion_verdict("VERDICT: CONTINUE\n还有第 53 条未校对。", answer).completed,
    ).toBe(false);
    expect(
      parse_agent_completion_verdict("VERDICT: CONTINUE\n这是中段", answer).completed,
    ).toBeNull();
  });

  it("未超长的输入保持原样", () => {
    const prompt = format_agent_completion_judge_prompt("短任务", "短答复");

    expect(prompt).not.toContain("已截断");
    expect(prompt).toContain("短任务");
    expect(prompt).toContain("短答复");
  });
});

it("独立判定请求没有工具，能返回基于当前答复的结论", async () => {
  const fixture = create_judge_fixture();
  const respond: FauxResponseFactory = (context) => {
    expect(getCurrentTools(context.messages)).toEqual([]);
    return fauxAssistantMessage("VERDICT: CONTINUE\n还有 3 条未校对。");
  };
  fixture.provider.setResponses([respond]);
  await expect(judge_agent_task_completion(fixture.options)).resolves.toEqual({
    completed: false,
    reason: "还有 3 条未校对。",
  });
  expect(fixture.provider.state.callCount).toBe(1);
});

it.each(["停止", "超时"])("%s中止真实 SDK 的判定请求，并忽略迟到的继续结论", async (reason) => {
  if (reason === "超时") vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const fixture = create_judge_fixture();
  const entered = Promise.withResolvers<void>();
  const cancelled = Promise.withResolvers<void>();
  fixture.provider.setResponses([
    async (_context, options) => {
      const signal = options?.signal;
      if (signal === undefined) throw new Error("Missing model cancellation signal");
      const stopped = Promise.withResolvers<void>();
      if (signal.aborted) stopped.resolve();
      else signal.addEventListener("abort", () => stopped.resolve(), { once: true });
      entered.resolve();
      await stopped.promise;
      cancelled.resolve();
      return fauxAssistantMessage("VERDICT: CONTINUE\n还有 3 条未校对。");
    },
  ]);
  const pending = judge_agent_task_completion(fixture.options);
  try {
    await Promise.race([
      entered.promise,
      pending.then(() => {
        throw new Error("Judge did not start");
      }),
    ]);
    if (reason === "超时") {
      await vi.advanceTimersByTimeAsync(120_000);
      await expect(pending).resolves.toMatchObject({ completed: null });
      expect(fixture.controller.signal.aborted).toBe(false);
    } else {
      fixture.controller.abort();
      await expect(pending).resolves.toMatchObject({ completed: null });
    }
    await cancelled.promise;
  } finally {
    fixture.controller.abort();
    vi.useRealTimers();
  }
});

/** 模拟模型流，其余 Harness、取消和清理都走实际 SDK。 */
function create_judge_fixture() {
  const controller = new AbortController();
  const provider = fauxProvider();
  const models = createModels();
  models.setProvider(provider.provider);
  const lease = new RuntimeOperationGate().begin_runtime("agent");
  return {
    controller,
    provider,
    options: {
      models,
      model: provider.getModel(),
      thinkingLevel: "off" as const,
      lease,
      systemPrompt: "测试判定指令",
      log: new AgentRuntimeLog({ append: () => {} }, "judge-test"),
      cwd: process.cwd(),
      task: "校对指定范围",
      answer: "还有 3 条未校对。",
      signal: controller.signal,
    },
  };
}
