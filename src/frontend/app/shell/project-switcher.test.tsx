import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { LocaleProvider } from "@frontend/app/locale/locale-provider";
import { ProjectSwitcher } from "@frontend/app/shell/project-switcher";

const { api_fetch_mock, push_toast_mock } = vi.hoisted(() => {
  return {
    api_fetch_mock: vi.fn(),
    push_toast_mock: vi.fn(),
  };
});

vi.mock("@frontend/app/desktop/desktop-api", async () => {
  const actual = await vi.importActual<typeof import("@frontend/app/desktop/desktop-api")>(
    "@frontend/app/desktop/desktop-api",
  );
  return {
    ...actual,
    api_fetch: api_fetch_mock,
  };
});

vi.mock("@frontend/app/feedback/desktop-toast", () => ({
  push_error_toast: push_toast_mock,
}));

const OTHER_INSTANCE = {
  pid: 777,
  api_base_url: "http://127.0.0.1:4568",
  app_version: "1.0.0",
  project_path: "E:/projects/running.lg",
  started_at: "2026-10-21T00:00:00.000Z",
  heartbeat_at: "2026-10-21T00:00:10.000Z",
  current: false,
};

describe("ProjectSwitcher", () => {
  let container: HTMLDivElement | null = null;
  let root: Root | null = null;

  beforeEach(() => {
    api_fetch_mock.mockImplementation(async (path: string) => {
      if (path === "/api/app/instances") return { instances: [OTHER_INSTANCE] };
      return {};
    });
  });

  afterEach(async () => {
    if (root !== null) {
      await act(async () => {
        root?.unmount();
      });
    }
    container?.remove();
    container = null;
    root = null;
    api_fetch_mock.mockReset();
    push_toast_mock.mockReset();
  });

  async function mount_switcher(args: {
    current_project_path: string;
    current_project_temporary?: boolean;
    current_project_busy?: boolean;
    recent_projects: Array<{ path: string; name: string }>;
    on_open_in_current_window: (project_path: string) => Promise<void>;
    on_create_project?: () => void;
    on_rename_project?: (project: { path: string; name: string }) => void;
  }): Promise<void> {
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => {
      root?.render(
        <LocaleProvider locale="zh-CN">
          <ProjectSwitcher
            current_project_path={args.current_project_path}
            current_project_temporary={args.current_project_temporary}
            current_project_busy={args.current_project_busy}
            recent_projects={args.recent_projects}
            on_open_in_current_window={args.on_open_in_current_window}
            on_create_project={args.on_create_project ?? vi.fn()}
            on_rename_project={args.on_rename_project}
          />
        </LocaleProvider>,
      );
    });
  }

  /** 打开菜单后等待实例清单与 portal 内容落稳。 */
  async function open_menu(): Promise<void> {
    const trigger = container?.querySelector<HTMLButtonElement>(".topbar__project-trigger");
    if (trigger === null || trigger === undefined) throw new Error("缺少工程切换按钮。");
    await act(async () => {
      trigger.click();
      await Promise.resolve();
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }

  function find_menu_item(text: string): HTMLElement {
    const item = Array.from(
      document.querySelectorAll<HTMLElement>('[data-slot="dropdown-menu-item"]'),
    ).find((element) => element.textContent?.includes(text) ?? false);
    if (item === undefined) throw new Error(`未找到菜单项：${text}`);
    return item;
  }

  it("从菜单进入新建工程，不触发工程窗口操作", async () => {
    const on_open_in_current_window = vi.fn(async () => {});
    const on_create_project = vi.fn();
    await mount_switcher({
      current_project_path: "E:/projects/demo.lg",
      recent_projects: [],
      on_open_in_current_window,
      on_create_project,
    });

    await open_menu();
    await act(async () => {
      find_menu_item("新建工程").click();
    });

    expect(on_create_project).toHaveBeenCalledOnce();
    expect(on_open_in_current_window).not.toHaveBeenCalled();
    expect(api_fetch_mock).not.toHaveBeenCalledWith("/api/app/instances/open", expect.anything());
    expect(api_fetch_mock).not.toHaveBeenCalledWith("/api/app/instances/focus", expect.anything());
  });

  it("展示当前工程并聚焦其他运行窗口", async () => {
    await mount_switcher({
      current_project_path: "E:/projects/demo.lg",
      recent_projects: [],
      on_open_in_current_window: vi.fn(async () => {}),
    });

    expect(container?.textContent).toContain("demo");

    await open_menu();

    expect(api_fetch_mock).toHaveBeenCalledWith("/api/app/instances", {});
    expect(document.body.textContent).toContain("running");

    await act(async () => {
      find_menu_item("running").click();
    });

    expect(api_fetch_mock).toHaveBeenCalledWith("/api/app/instances/focus", { pid: 777 });
  });

  it("最近工程可在当前窗口或新窗口打开", async () => {
    const on_open_in_current_window = vi.fn(async () => {});
    await mount_switcher({
      current_project_path: "",
      recent_projects: [{ path: "E:/projects/other.lg", name: "other" }],
      on_open_in_current_window,
    });

    await open_menu();
    const submenu_trigger = Array.from(
      document.querySelectorAll<HTMLElement>('[data-slot="dropdown-menu-sub-trigger"]'),
    ).find((element) => element.textContent?.includes("other") ?? false);
    if (submenu_trigger === undefined) throw new Error("未找到最近工程子菜单。");

    await act(async () => {
      submenu_trigger.click();
      await Promise.resolve();
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    await act(async () => {
      find_menu_item("在当前窗口打开").click();
    });
    expect(on_open_in_current_window).toHaveBeenCalledWith("E:/projects/other.lg");

    await open_menu();
    const reopened_trigger = Array.from(
      document.querySelectorAll<HTMLElement>('[data-slot="dropdown-menu-sub-trigger"]'),
    ).find((element) => element.textContent?.includes("other") ?? false);
    if (reopened_trigger === undefined) throw new Error("未找到最近工程子菜单。");
    await act(async () => {
      reopened_trigger.click();
      await Promise.resolve();
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await act(async () => {
      find_menu_item("在新窗口打开").click();
    });

    expect(api_fetch_mock).toHaveBeenCalledWith("/api/app/instances/open", {
      path: "E:/projects/other.lg",
    });
  });

  it("当前工程同时保留在最近工程列表，刚添加的工程不会因处于打开状态而消失", async () => {
    const on_open_in_current_window = vi.fn(async () => {});
    await mount_switcher({
      current_project_path: "E:/projects/remote.lg",
      recent_projects: [{ path: "E:/projects/remote.lg", name: "remote" }],
      on_open_in_current_window,
    });

    await open_menu();

    const recent_trigger = Array.from(
      document.querySelectorAll<HTMLElement>('[data-slot="dropdown-menu-sub-trigger"]'),
    ).find((element) => element.textContent?.includes("E:/projects/remote.lg") ?? false);
    if (recent_trigger === undefined) throw new Error("最近工程列表缺少当前工程。");

    await act(async () => {
      recent_trigger.click();
      await Promise.resolve();
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await act(async () => {
      find_menu_item("在当前窗口打开").click();
    });

    expect(on_open_in_current_window).toHaveBeenCalledWith("E:/projects/remote.lg");
  });

  it("空闲当前工程与未打开最近工程均可发起改名，繁忙时仅禁用当前工程改名", async () => {
    const on_rename_project = vi.fn();
    await mount_switcher({
      current_project_path: "E:/projects/current.lg",
      current_project_busy: false,
      recent_projects: [
        { path: "E:/projects/current.lg", name: "current" },
        { path: "E:/projects/closed.lg", name: "closed" },
      ],
      on_open_in_current_window: vi.fn(async () => {}),
      on_rename_project,
    });

    await open_menu();
    await act(async () => {
      find_menu_item("修改工程名称").click();
    });
    expect(on_rename_project).toHaveBeenCalledExactlyOnceWith({
      path: "E:/projects/current.lg",
      name: "current",
    });

    on_rename_project.mockReset();
    await open_menu();
    const closed_trigger = Array.from(
      document.querySelectorAll<HTMLElement>('[data-slot="dropdown-menu-sub-trigger"]'),
    ).find((element) => element.textContent?.includes("closed") ?? false);
    if (closed_trigger === undefined) throw new Error("未找到未打开最近工程子菜单。");

    await act(async () => {
      closed_trigger.click();
      await Promise.resolve();
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    const submenu_rename = Array.from(
      document.querySelectorAll<HTMLElement>(
        '[data-slot="dropdown-menu-sub-content"] [data-slot="dropdown-menu-item"]',
      ),
    ).find((element) => element.textContent?.includes("修改工程名称") ?? false);
    if (submenu_rename === undefined) throw new Error("未找到最近工程子菜单改名项。");
    await act(async () => {
      submenu_rename.click();
    });

    expect(on_rename_project).toHaveBeenCalledExactlyOnceWith({
      path: "E:/projects/closed.lg",
      name: "closed",
    });

    // 繁忙状态下重新挂载：当前工程改名项禁用。
    on_rename_project.mockReset();
    await act(async () => {
      root?.render(
        <LocaleProvider locale="zh-CN">
          <ProjectSwitcher
            current_project_path="E:/projects/current.lg"
            current_project_busy={true}
            recent_projects={[
              { path: "E:/projects/current.lg", name: "current" },
              { path: "E:/projects/closed.lg", name: "closed" },
            ]}
            on_open_in_current_window={vi.fn(async () => {})}
            on_create_project={vi.fn()}
            on_rename_project={on_rename_project}
          />
        </LocaleProvider>,
      );
    });
    await open_menu();
    const busy_current_rename = find_menu_item("修改工程名称");
    expect(busy_current_rename.getAttribute("aria-disabled")).toBe("true");
  });

  it("未转正临时工程展示未命名并隐藏内部临时路径，改名时传空主干", async () => {
    const on_rename_project = vi.fn();
    const temp_path = "E:/userdata/temp/instance-123/uuid.lg";
    await mount_switcher({
      current_project_path: temp_path,
      current_project_temporary: true,
      recent_projects: [],
      on_open_in_current_window: vi.fn(async () => {}),
      on_rename_project,
    });

    const trigger = container?.querySelector<HTMLButtonElement>(".topbar__project-trigger");
    expect(trigger?.textContent).toContain("未命名");
    expect(trigger?.getAttribute("title")).toBe("");
    expect(trigger?.textContent).not.toContain("uuid");

    await open_menu();
    expect(document.body.textContent).not.toContain(temp_path);

    await act(async () => {
      find_menu_item("修改工程名称").click();
    });
    expect(on_rename_project).toHaveBeenCalledExactlyOnceWith({
      path: temp_path,
      name: "",
    });
  });
});
