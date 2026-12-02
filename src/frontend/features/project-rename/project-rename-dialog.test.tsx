import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { LocaleProvider } from "@frontend/app/locale/locale-provider";
import { create_text_resolver } from "@shared/i18n";
import { ProjectRenameDialog } from "./project-rename-dialog";

const toast = vi.hoisted(() => vi.fn());
vi.mock("@frontend/app/feedback/desktop-toast", () => ({ push_toast: toast }));

const t = create_text_resolver("zh-CN");

describe("ProjectRenameDialog", () => {
  let host: HTMLDivElement;
  let root: Root;
  const on_submit = vi.fn(async () => undefined);
  const on_close = vi.fn();

  beforeEach(() => {
    on_submit.mockReset();
    on_close.mockReset();
    toast.mockReset();
    host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
  });

  async function render_dialog(
    name: string,
    options: { confirm_disabled?: boolean; temporary?: boolean } = {},
  ): Promise<void> {
    await act(async () => {
      root.render(
        <LocaleProvider locale="zh-CN">
          <ProjectRenameDialog
            name={name}
            temporary={options.temporary}
            submitting={false}
            confirm_disabled={options.confirm_disabled}
            on_close={on_close}
            on_submit={on_submit}
          />
        </LocaleProvider>,
      );
    });
  }

  async function submit_name(value: string): Promise<void> {
    const input = document.querySelector("input");
    if (input === null) throw new Error("缺少改名输入框。");
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const confirm = [...document.querySelectorAll("button")].find((button) =>
      button.textContent?.startsWith(t("app.action.confirm")),
    );
    if (confirm === undefined) throw new Error("缺少确认按钮。");
    await act(async () => {
      confirm.click();
    });
  }

  it("编辑工程主干时剥离 .lg 扩展名并在确认时裁剪首尾空白提交", async () => {
    await render_dialog("demo.lg");
    expect(document.querySelector("input")?.value).toBe("demo");
    await submit_name("  新工程 01  ");
    expect(on_submit).toHaveBeenCalledExactlyOnceWith("新工程 01");
    expect(on_close).not.toHaveBeenCalled();
  });

  it("名称未变更时直接关闭且不触发提交", async () => {
    await render_dialog("demo");
    await submit_name(" demo ");
    expect(on_close).toHaveBeenCalledOnce();
    expect(on_submit).not.toHaveBeenCalled();
    expect(toast).not.toHaveBeenCalled();
  });

  it.each(["", "a/b", "bad?", "CON", "tail."])(
    "拒绝非法跨平台文件名 %j 并提示警告",
    async (bad) => {
      await render_dialog("demo");
      await submit_name(bad);
      expect(toast).toHaveBeenCalledWith("warning", t("app.feedback.invalid_file_name"));
      expect(on_submit).not.toHaveBeenCalled();
      expect(on_close).not.toHaveBeenCalled();
    },
  );

  it("confirm_disabled 为真时禁用确认按钮且不提交", async () => {
    await render_dialog("demo", { confirm_disabled: true });
    const confirm = [...document.querySelectorAll("button")].find((button) =>
      button.textContent?.startsWith(t("app.action.confirm")),
    );
    expect(confirm?.disabled).toBe(true);
    await submit_name("renamed");
    expect(on_submit).not.toHaveBeenCalled();
    expect(on_close).not.toHaveBeenCalled();
  });

  it("未命名临时工程改名默认空输入，空白确认提示非法而不静默关闭", async () => {
    await render_dialog("uuid.lg", { temporary: true });
    expect(document.querySelector("input")?.value).toBe("");
    await submit_name("   ");
    expect(toast).toHaveBeenCalledWith("warning", t("app.feedback.invalid_file_name"));
    expect(on_submit).not.toHaveBeenCalled();
    expect(on_close).not.toHaveBeenCalled();

    toast.mockReset();
    await submit_name("正式工程");
    expect(on_submit).toHaveBeenCalledExactlyOnceWith("正式工程");
  });
});
