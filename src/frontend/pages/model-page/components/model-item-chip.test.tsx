import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { create_model_snapshot } from "@frontend/pages/model-page/model-test-fixture";
import { LocaleProvider } from "@frontend/app/locale/locale-provider";
import { TooltipProvider } from "@frontend/shadcn/tooltip";
import {
  apply_antigravity_auth_snapshot,
  reset_model_auth_for_tests,
} from "@frontend/app/state/model-auth-store";
import { ModelItemChip } from "./model-item-chip";

const { use_sortable_mock } = vi.hoisted(() => ({
  use_sortable_mock: vi.fn(),
}));

vi.mock("@dnd-kit/react/sortable", async (import_original) => {
  const mock_module = {
    ...(await import_original<typeof import("@dnd-kit/react/sortable")>()),
    useSortable: use_sortable_mock,
  };
  return { ...mock_module, default: mock_module };
});

vi.mock("@frontend/widgets/app-dropdown-menu", () => ({
  AppDropdownMenu: (props: { children: ReactNode }) => <div>{props.children}</div>,
  AppDropdownMenuTrigger: (props: { children?: ReactNode; render?: ReactNode }) => (
    <>{props.render ?? props.children}</>
  ),
}));

describe("ModelItemChip", () => {
  let container: HTMLDivElement | null = null;
  let root: Root | null = null;

  beforeEach(() => {
    use_sortable_mock.mockReset();
    use_sortable_mock.mockReturnValue({
      isDragSource: false,
      ref: vi.fn(),
      handleRef: vi.fn(),
    });
  });

  afterEach(async () => {
    if (root !== null) {
      await act(async () => root?.unmount());
    }
    container?.remove();
    container = null;
    root = null;
    reset_model_auth_for_tests();
  });

  it("禁用拖拽时保留可用的配置入口", async () => {
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(
        <LocaleProvider locale="zh-CN">
          <TooltipProvider>
            <ModelItemChip
              index={0}
              model={create_model_snapshot({ name: "翻译模型" })}
              drag_disabled={true}
              menu={<button type="button">配置动作</button>}
            />
          </TooltipProvider>
        </LocaleProvider>,
      );
    });

    const drag_label = "禁止拖拽";
    const drag_button = container.querySelector<HTMLButtonElement>(
      `button[aria-label="${drag_label}"]`,
    );
    const model_button = [...container.querySelectorAll("button")].find(
      (button) => button.textContent?.trim() === "翻译模型",
    );

    expect(drag_button?.disabled).toBe(true);
    expect(model_button?.disabled).toBe(false);
  });

  it("Antigravity 置顶模型隐藏拖拽手柄并展示连接状态图标", async () => {
    apply_antigravity_auth_snapshot({
      instance_id: "chip-acp",
      revision: 1,
      status: "disconnected",
    });
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(
        <LocaleProvider locale="zh-CN">
          <TooltipProvider>
            <ModelItemChip
              index={0}
              model={create_model_snapshot({
                id: "preset-antigravity",
                name: "Antigravity",
                api_format: "AntigravityACP",
              })}
              drag_disabled={false}
              menu={<button type="button">配置动作</button>}
            />
          </TooltipProvider>
        </LocaleProvider>,
      );
    });

    expect(container.querySelector(".model-page__drag-handle")).toBeNull();
    expect(container.querySelector(".model-page__item-chip")?.getAttribute("data-pinned")).toBe(
      "true",
    );
    expect(
      container.querySelector(".model-page__oauth-icon")?.getAttribute("data-auth-state"),
    ).toBe("disconnected");

    await act(async () => {
      apply_antigravity_auth_snapshot({
        instance_id: "chip-acp",
        revision: 2,
        status: "connected",
      });
    });
    expect(
      container.querySelector(".model-page__oauth-icon")?.getAttribute("data-auth-state"),
    ).toBe("connected");
  });
});
