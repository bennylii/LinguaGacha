import { act, useEffect, type JSX } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { LocaleProvider } from "@frontend/app/locale/locale-provider";
import type { ProjectSnapshot } from "@frontend/app/state/desktop-state-context";
import {
  useProjectRename,
  type UseProjectRenameOptions,
  type UseProjectRenameResult,
} from "./use-project-rename";

const { api_fetch_mock, push_error_toast_mock, desktop_state_mock } = vi.hoisted(() => ({
  api_fetch_mock: vi.fn(),
  push_error_toast_mock: vi.fn(),
  desktop_state_mock: {
    project_snapshot: {
      path: "E:/projects/current.lg",
      loaded: true,
      temporary: false,
      languages: null,
    } as ProjectSnapshot,
    settings_snapshot: {
      project_save_mode: "FIXED" as "SOURCE" | "FIXED" | "MANUAL",
      project_fixed_path: "E:/saved",
    },
    apply_settings_snapshot: vi.fn(),
    apply_project_snapshot: vi.fn(),
    refresh_project_snapshot: vi.fn(),
    refresh_settings: vi.fn(),
  },
}));

vi.mock("@frontend/app/desktop/desktop-api", () => ({
  api_fetch: api_fetch_mock,
}));

vi.mock("@frontend/app/feedback/desktop-toast", () => ({
  push_error_toast: push_error_toast_mock,
}));

vi.mock("@frontend/app/state/use-desktop-state", () => ({
  useDesktopState: () => desktop_state_mock,
}));

function RenameProbe(props: {
  options?: UseProjectRenameOptions;
  on_change: (value: UseProjectRenameResult) => void;
}): JSX.Element | null {
  const value = useProjectRename(props.options);
  useEffect(() => {
    props.on_change(value);
  }, [props, value]);
  return null;
}

describe("useProjectRename", () => {
  let host: HTMLDivElement;
  let root: Root;
  let latest: UseProjectRenameResult | null = null;

  beforeEach(() => {
    latest = null;
    api_fetch_mock.mockReset();
    push_error_toast_mock.mockReset();
    desktop_state_mock.project_snapshot = {
      path: "E:/projects/current.lg",
      loaded: true,
      temporary: false,
      languages: null,
    };
    desktop_state_mock.apply_settings_snapshot.mockReset();
    desktop_state_mock.apply_project_snapshot.mockReset();
    desktop_state_mock.refresh_project_snapshot.mockReset();
    desktop_state_mock.refresh_settings.mockReset();
    host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
  });

  async function render_hook(options: UseProjectRenameOptions = {}): Promise<void> {
    await act(async () => {
      root.render(
        <LocaleProvider locale="zh-CN">
          <RenameProbe
            options={options}
            on_change={(value) => {
              latest = value;
            }}
          />
        </LocaleProvider>,
      );
    });
  }

  it("重命名当前工程前执行离页保存，成功后保留路由并直接应用工程与设置快照", async () => {
    const events: string[] = [];
    const before_rename_current = vi.fn(async () => {
      events.push("leave");
      return true;
    });
    const keep_route = vi.fn(() => {
      events.push("keep_route");
    });
    desktop_state_mock.apply_project_snapshot.mockImplementation(() => {
      events.push("apply_project");
    });
    api_fetch_mock.mockResolvedValue({
      settings: { recent_projects: [{ path: "E:/projects/next.lg", name: "next" }] },
      project: { path: "E:/projects/next.lg", loaded: true, languages: null },
    });

    await render_hook({ before_rename_current, keep_route, is_current_busy: false });
    await act(async () => {
      latest?.request_rename({ path: "E:/projects/current.lg", name: "current" });
    });
    expect(latest?.confirm_disabled).toBe(false);

    await act(async () => {
      await latest?.submit_rename("next");
    });

    expect(before_rename_current).toHaveBeenCalledOnce();
    expect(api_fetch_mock).toHaveBeenCalledWith("/api/session/project/rename", {
      path: "E:/projects/current.lg",
      new_name: "next",
    });
    expect(desktop_state_mock.apply_settings_snapshot).toHaveBeenCalledOnce();
    expect(events).toEqual(["leave", "keep_route", "apply_project"]);
    expect(latest?.target).toBeNull();
  });

  it("离页保存取消时中断提交并保留改名弹窗", async () => {
    const before_rename_current = vi.fn(async () => false);
    await render_hook({ before_rename_current, is_current_busy: false });
    await act(async () => {
      latest?.request_rename({ path: "E:/projects/current.lg", name: "current" });
    });

    await act(async () => {
      await latest?.submit_rename("next");
    });

    expect(api_fetch_mock).not.toHaveBeenCalled();
    expect(latest?.target).toEqual({ path: "E:/projects/current.lg", name: "current" });
  });

  it("当前工程繁忙时禁用确认，但未打开最近工程仍可提交", async () => {
    api_fetch_mock.mockResolvedValue({ settings: { recent_projects: [] } });
    await render_hook({ is_current_busy: true });

    await act(async () => {
      latest?.request_rename({ path: "E:/projects/current.lg", name: "current" });
    });
    expect(latest?.confirm_disabled).toBe(true);
    await act(async () => {
      await latest?.submit_rename("blocked");
    });
    expect(api_fetch_mock).not.toHaveBeenCalled();

    await act(async () => {
      latest?.request_rename({ path: "E:/projects/closed.lg", name: "closed" });
    });
    expect(latest?.confirm_disabled).toBe(false);
    await act(async () => {
      await latest?.submit_rename("closed-2");
    });
    expect(api_fetch_mock).toHaveBeenCalledWith("/api/session/project/rename", {
      path: "E:/projects/closed.lg",
      new_name: "closed-2",
    });
  });

  it("当前工程改名失败后补读后端快照，会话已卸载时关闭弹窗，会话仍在时保留弹窗", async () => {
    api_fetch_mock.mockRejectedValueOnce(new Error("already exists"));
    desktop_state_mock.refresh_project_snapshot.mockResolvedValueOnce({
      path: "E:/projects/current.lg",
      loaded: true,
      languages: null,
    });
    desktop_state_mock.refresh_settings.mockResolvedValue({});

    await render_hook({});
    await act(async () => {
      latest?.request_rename({ path: "E:/projects/current.lg", name: "current" });
    });
    await act(async () => {
      await latest?.submit_rename("dup");
    });
    expect(push_error_toast_mock).toHaveBeenCalledOnce();
    expect(latest?.target).toEqual({ path: "E:/projects/current.lg", name: "current" });

    // 第二次模拟重挂失败导致后端清空会话：弹窗应随真实状态关闭。
    api_fetch_mock.mockRejectedValueOnce(new Error("committed_sync_failed"));
    desktop_state_mock.refresh_project_snapshot.mockResolvedValueOnce({
      path: "",
      loaded: false,
      languages: null,
    });
    await act(async () => {
      await latest?.submit_rename("broken");
    });
    expect(latest?.target).toBeNull();
  });

  it("针对当前工程打开的改名弹窗在会话切换后自动关闭", async () => {
    await render_hook({});
    await act(async () => {
      latest?.request_rename({ path: "E:/projects/current.lg", name: "current" });
    });
    expect(latest?.target).not.toBeNull();

    desktop_state_mock.project_snapshot = {
      path: "E:/projects/other.lg",
      loaded: true,
      temporary: false,
      languages: null,
    };
    await render_hook({});
    expect(latest?.target).toBeNull();
  });

  it("重命名当前未命名临时工程时改走 save-temporary 且冲突策略为 fail", async () => {
    const keep_route = vi.fn();
    desktop_state_mock.project_snapshot = {
      path: "E:/userdata/temp/instance-1/uuid.lg",
      loaded: true,
      temporary: true,
      languages: null,
    };
    desktop_state_mock.settings_snapshot = {
      project_save_mode: "FIXED",
      project_fixed_path: "E:/saved",
    };
    api_fetch_mock.mockResolvedValueOnce({
      settings: { recent_projects: [{ path: "E:/saved/my_story.lg", name: "my_story" }] },
      project: { path: "E:/saved/my_story.lg", loaded: true, temporary: false },
    });

    await render_hook({ keep_route });
    await act(async () => {
      latest?.request_rename({ path: "E:/userdata/temp/instance-1/uuid.lg", name: "" });
    });
    expect(latest?.target_temporary).toBe(true);

    await act(async () => {
      await latest?.submit_rename("my_story");
    });

    expect(api_fetch_mock).toHaveBeenCalledExactlyOnceWith("/api/session/project/save-temporary", {
      path: "E:/saved/my_story.lg",
      conflict_mode: "fail",
    });
    expect(keep_route).toHaveBeenCalledOnce();
    expect(desktop_state_mock.apply_project_snapshot).toHaveBeenCalledOnce();
    expect(latest?.target).toBeNull();
  });
});
