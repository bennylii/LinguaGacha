import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@dnd-kit/react/sortable", () => ({
  useSortable: () => ({ ref: vi.fn(), handleRef: vi.fn(), isDragSource: false }),
}));
vi.mock("@frontend/app/locale/locale-context", () => ({
  useI18n: () => ({
    t: (key: string) => key,
  }),
}));
vi.mock("@frontend/shadcn/tooltip", () => ({
  Tooltip: (props: { children?: ReactNode; render?: ReactNode }) => (
    <>{props.render ?? props.children}</>
  ),
  TooltipTrigger: (props: { children?: ReactNode; render?: ReactNode }) => (
    <>{props.render ?? props.children}</>
  ),
  TooltipContent: (props: { children?: ReactNode; render?: ReactNode }) => (
    <>{props.render ?? props.children}</>
  ),
  TooltipTarget: (props: { children: ReactNode }) => <span>{props.children}</span>,
}));

import { AgentInputQueue } from "./agent-input-queue";

describe("AgentInputQueue", () => {
  let container: HTMLDivElement | null = null;
  let root: Root | null = null;

  afterEach(async () => {
    if (root !== null) await act(async () => root?.unmount());
    container?.remove();
    root = null;
    container = null;
  });

  it("转发暂停、继续、编辑、删除与立即发送", async () => {
    const on_pause = vi.fn();
    const on_resume = vi.fn();
    const on_edit = vi.fn();
    const on_delete = vi.fn();
    const on_reorder = vi.fn(async () => {});
    const on_send_now = vi.fn();
    const first = {
      id: "queue-1",
      text: "检查第一章",
      attachments: [],
      status: "queued" as const,
      createdAt: 1,
    };
    const second = {
      id: "queue-2",
      text: "检查第二章",
      attachments: [],
      status: "queued" as const,
      createdAt: 2,
    };
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () =>
      root?.render(
        <AgentInputQueue
          queue={{ paused: false, canSendNow: true, items: [first, second] }}
          disabled={false}
          on_pause={on_pause}
          on_resume={on_resume}
          on_edit={on_edit}
          on_delete={on_delete}
          on_reorder={on_reorder}
          on_send_now={on_send_now}
        />,
      ),
    );

    const pause_button = container.querySelector<HTMLButtonElement>(".agent-input-queue__toggle");
    expect(pause_button?.textContent).toBe("agent_page.queue.pause");
    expect(container.querySelector(".agent-input-queue__title")?.textContent).toBe(
      "agent_page.queue.title",
    );
    await act(async () => pause_button?.click());
    expect(on_pause).toHaveBeenCalledOnce();

    await act(async () =>
      root?.render(
        <AgentInputQueue
          queue={{ paused: true, canSendNow: true, items: [first, second] }}
          disabled={false}
          on_pause={on_pause}
          on_resume={on_resume}
          on_edit={on_edit}
          on_delete={on_delete}
          on_reorder={on_reorder}
          on_send_now={on_send_now}
        />,
      ),
    );

    const resume_button = container.querySelector<HTMLButtonElement>(".agent-input-queue__toggle");
    expect(container.querySelector(".agent-input-queue")?.getAttribute("data-paused")).toBe("true");
    expect(container.querySelector(".agent-input-queue__title")?.textContent).toBe(
      "agent_page.queue.paused_title",
    );
    expect(resume_button?.textContent).toBe("agent_page.queue.resume");
    await act(async () => resume_button?.click());
    expect(on_resume).toHaveBeenCalledOnce();

    const buttons = [...container.querySelectorAll<HTMLButtonElement>("button")];
    await act(async () =>
      buttons
        .find((button) => button.getAttribute("aria-label") === "agent_page.queue.send_now")
        ?.click(),
    );
    await act(async () =>
      buttons
        .find((button) => button.getAttribute("aria-label") === "agent_page.action.edit")
        ?.click(),
    );
    await act(async () =>
      buttons
        .find((button) => button.getAttribute("aria-label") === "agent_page.queue.delete")
        ?.click(),
    );

    expect(on_send_now).toHaveBeenCalledWith("queue-1");
    expect(on_edit).toHaveBeenCalledWith(first);
    expect(on_delete).toHaveBeenCalledWith("queue-1");
  });

  it("sending 项把主操作切为 busy 并禁用全部操作与队列暂停键", async () => {
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () =>
      root?.render(
        <AgentInputQueue
          queue={{
            paused: false,
            canSendNow: false,
            items: [
              { id: "queue-1", text: "插队", attachments: [], status: "sending", createdAt: 1 },
            ],
          }}
          disabled={false}
          on_pause={vi.fn()}
          on_resume={vi.fn()}
          on_edit={vi.fn()}
          on_delete={vi.fn()}
          on_reorder={vi.fn()}
          on_send_now={vi.fn()}
        />,
      ),
    );

    const send_action = container.querySelector<HTMLButtonElement>('button[aria-busy="true"]');
    expect(send_action?.disabled).toBe(true);
    expect(container.querySelector<HTMLButtonElement>(".agent-input-queue__toggle")?.disabled).toBe(
      true,
    );
    expect(
      [...container.querySelectorAll<HTMLButtonElement>(".agent-input-queue__item button")].every(
        (button) => button.disabled,
      ),
    ).toBe(true);
  });
});
