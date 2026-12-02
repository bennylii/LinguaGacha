import { act, useEffect, type PropsWithChildren, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RENDERER_QUIT_TIMEOUT_MS } from "@shared/shutdown-timing";
import type { RouteId } from "./navigation/types";
import { usePageLeave } from "./navigation/page-leave-context";
import App from "./index";

const mocks = vi.hoisted(() => {
  const default_desktop_state = () => ({
    initial_state_status: "loading" as "loading" | "ready" | "error",
    load_initial_state: vi.fn(async () => undefined),
    pending_target_route: null as RouteId | null,
    is_app_language_updating: false,
    project_snapshot: {
      loaded: false,
      temporary: false,
      path: "",
      languages: null,
    },
    project_session_status: "idle" as "idle" | "warming" | "ready",
    settings_snapshot: {
      app_language: "ZH",
      recent_projects: [] as Array<{ path: string; name: string }>,
      project_save_mode: "FIXED",
      project_fixed_path: "D:/Projects",
    },
    set_pending_target_route: vi.fn<(route: RouteId | null) => void>(),
    set_project_session_status: vi.fn(),
    apply_settings_snapshot: vi.fn(),
    apply_project_snapshot: vi.fn(),
    refresh_project_snapshot: vi.fn(async () => ({
      loaded: false,
      temporary: false,
      path: "",
      languages: null,
    })),
    refresh_settings: vi.fn(async () => ({
      app_language: "ZH",
      recent_projects: [],
      project_save_mode: "FIXED",
      project_fixed_path: "D:/Projects",
    })),
    refresh_batch_translation: vi.fn(async () => undefined),
    update_app_language: vi.fn(async () => undefined),
  });
  return {
    save: vi.fn<() => Promise<boolean>>(),
    api_fetch: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
    check_github_release_update: vi.fn<() => Promise<unknown>>(async () => ({
      latest_version: "1.2.4",
      release_url: "https://example.com/release",
      release_notes: "",
      windows_zip_urls: {},
    })),
    create_temporary_project: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
    push_error_toast: vi.fn(),
    enable_shell_probes: false,
    runtime_owner: null as "batch_translation" | "agent" | "model_test" | "remote_workspace" | null,
    desktop_state: default_desktop_state(),
    reset_desktop_state: () => {
      const next = default_desktop_state();
      Object.assign(mocks.desktop_state, next);
      mocks.runtime_owner = null;
      mocks.enable_shell_probes = false;
      mocks.check_github_release_update.mockImplementation(async () => ({
        latest_version: "1.2.4",
        release_url: "https://example.com/release",
        release_notes: "",
        windows_zip_urls: {},
      }));
    },
  };
});

// 隔离启动网络和项目加载，保留真实更新状态、语言及页面保存流程。
vi.mock("./desktop/desktop-api", () => ({
  api_fetch: (...args: unknown[]) => mocks.api_fetch(...args),
  check_github_release_update: () => mocks.check_github_release_update(),
}));
vi.mock("./feedback/desktop-toast", async (import_original) => {
  const actual = await import_original<typeof import("./feedback/desktop-toast")>();
  return {
    ...actual,
    push_error_toast: (...args: unknown[]) => mocks.push_error_toast(...args),
    push_toast: vi.fn(),
  };
});
vi.mock("./project/temporary-project", async (import_original) => {
  const actual = await import_original<typeof import("./project/temporary-project")>();
  return {
    ...actual,
    useTemporaryProjectActions: () => ({
      create_temporary_project: mocks.create_temporary_project,
      promote_temporary_project: vi.fn(),
    }),
  };
});
vi.mock("./state/desktop-state-provider", () => ({
  DesktopStateProvider: ({ children }: PropsWithChildren) => children,
}));
vi.mock("./state/use-desktop-state", () => ({
  useDesktopState: () => mocks.desktop_state,
  useBatchTranslationSnapshot: () => ({ progress: {} }),
  useRuntimeSnapshot: () => ({ revision: 0, owner: mocks.runtime_owner }),
}));
vi.mock("./navigation/screen-registry", () => {
  const render_screen = ({ is_sidebar_collapsed }: { is_sidebar_collapsed: boolean }) =>
    mocks.enable_shell_probes ? (
      <div data-testid="screen-probe" data-sidebar-collapsed={String(is_sidebar_collapsed)} />
    ) : null;
  return {
    SCREEN_REGISTRY: {
      "project-home": { component: render_screen, title_key: "app.metadata.app_name" },
      agent: { component: render_screen, title_key: "app.metadata.app_name" },
      workbench: { component: render_screen, title_key: "app.metadata.app_name" },
      proofreading: { component: render_screen, title_key: "app.metadata.app_name" },
    },
  };
});
vi.mock("./session/agent/agent-chat-provider", () => ({
  AgentChatProvider: ({ children }: PropsWithChildren) => children,
}));
vi.mock("./feedback/agent-completion-attention", () => ({
  AgentCompletionAttention: () => null,
}));
vi.mock("./session/project-session-ui-state-provider", () => ({
  ProjectSessionUiStateProvider: ({ children }: PropsWithChildren) => children,
}));
vi.mock("./session/translation-generation/translation-generation-provider", () => ({
  TranslationGenerationProvider: ({ children }: PropsWithChildren) => children,
}));
vi.mock("./session/project-translation-stats-provider", () => ({
  ProjectTranslationStatsProvider: ({ children }: PropsWithChildren) => children,
}));
vi.mock("./session/batch-translation/batch-translation-session-provider", () => ({
  BatchTranslationSessionProvider: ({ children }: PropsWithChildren) => children,
}));
vi.mock("./session/quality-rule-statistics-provider", () => ({
  QualityRuleStatisticsProvider: ({ children }: PropsWithChildren) => children,
}));
vi.mock("./appearance/appearance-provider", () => ({
  AppearanceProvider: ({ children }: PropsWithChildren) => children,
}));
vi.mock("./appearance/appearance-context", () => ({
  useAppearance: () => ({ resolved_theme: "light" }),
}));
vi.mock("./shell/app-sidebar", () => ({
  AppSidebar: ({
    selected_route,
    expanded_items,
    on_select_route,
    on_toggle_group,
  }: {
    selected_route: RouteId;
    expanded_items: ReadonlySet<RouteId>;
    on_select_route: (route_id: RouteId) => void;
    on_toggle_group: (route_id: RouteId) => void;
  }) =>
    mocks.enable_shell_probes ? (
      <div
        data-testid="sidebar-probe"
        data-selected-route={selected_route}
        data-expanded-items={[...expanded_items].join(",")}
      >
        <button data-testid="nav-agent" onClick={() => on_select_route("agent")}>
          agent
        </button>
        <button data-testid="nav-workbench" onClick={() => on_select_route("workbench")}>
          workbench
        </button>
        <button data-testid="nav-proofreading" onClick={() => on_select_route("proofreading")}>
          proofreading
        </button>
        <button data-testid="toggle-group" onClick={() => on_toggle_group("text-replacement")}>
          toggle-group
        </button>
      </div>
    ) : null,
}));
vi.mock("./shell/app-titlebar", () => ({
  AppTitlebar: ({ actions }: { actions?: ReactNode }) =>
    mocks.enable_shell_probes ? <div data-testid="titlebar-probe">{actions}</div> : null,
}));
vi.mock("./shell/project-switcher", () => ({
  ProjectSwitcher: ({
    current_project_path,
    current_project_temporary,
    on_rename_project,
  }: {
    current_project_path: string;
    current_project_temporary: boolean;
    on_rename_project: (target: { path: string; name: string }) => void;
  }) => (
    <div
      data-testid="switcher-probe"
      data-path={current_project_path}
      data-temporary={String(current_project_temporary)}
    >
      <button
        data-testid="switcher-rename"
        onClick={() => on_rename_project({ path: current_project_path, name: "" })}
      >
        rename
      </button>
    </div>
  ),
}));
vi.mock("@frontend/features/project-rename/project-rename-dialog", () => ({
  ProjectRenameDialog: ({
    temporary,
    on_submit,
  }: {
    temporary?: boolean;
    on_submit: (new_name: string) => Promise<void>;
  }) => (
    <div data-testid="rename-dialog-probe" data-temporary={String(Boolean(temporary))}>
      <button data-testid="rename-submit" onClick={() => void on_submit("saved_from_shell")}>
        submit
      </button>
    </div>
  ),
}));
vi.mock("@frontend/shadcn/sidebar", () => ({
  SidebarProvider: ({ open, children }: PropsWithChildren<{ open?: boolean }>) =>
    mocks.enable_shell_probes ? (
      <div data-testid="sidebar-provider-probe" data-open={String(Boolean(open))}>
        {children}
      </div>
    ) : (
      children
    ),
  SidebarInset: ({ children }: PropsWithChildren) => children,
}));
vi.mock("@frontend/widgets/app-content-state", () => ({
  /** 页面夹具注册真实离页保存动作。 */
  AppContentState: function SavingPage() {
    const { register_before_leave } = usePageLeave();
    useEffect(() => register_before_leave(mocks.save), [register_before_leave]);
    return null;
  },
}));
vi.mock("@frontend/widgets/app-alert-dialog", () => ({
  /** 保留用户确认操作，省去与更新时序无关的弹窗动画。 */
  AppActionDialog: ({
    open,
    submitting,
    primaryAction,
  }: {
    open: boolean;
    submitting: boolean;
    primaryAction: { onSelect: () => Promise<void> };
  }) =>
    open ? (
      <button disabled={submitting} onClick={() => void primaryAction.onSelect()}>
        确认
      </button>
    ) : null,
  /** 退出确认暴露同一按钮，供测试驱动页面保存动作。 */
  AppConfirmDialog: ({
    open,
    submitting,
    onConfirm,
  }: {
    open: boolean;
    submitting: boolean;
    onConfirm: () => Promise<void>;
  }) =>
    open ? (
      <button data-testid="quit-confirm" disabled={submitting} onClick={() => void onConfirm()}>
        退出
      </button>
    ) : null,
}));

// 保存时序直接决定更新是否会丢失当前页面草稿。
describe("应用更新入口", () => {
  it("等待页面保存，失败后可以重试，保存成功才调用更新宿主", async () => {
    const saved = Promise.withResolvers<boolean>();
    mocks.save.mockReturnValueOnce(saved.promise).mockResolvedValueOnce(true);
    const launch = vi.fn(async () => ({ status: "launched" }));
    const descriptor = Object.getOwnPropertyDescriptor(window, "desktopApp");
    Object.defineProperty(window, "desktopApp", {
      configurable: true,
      value: {
        appVersion: "1.2.3",
        shell: {},
        onWindowCloseRequest: () => () => {},
        reportRendererDiagnostics: () => {},
        downloadUpdate: async () => ({ status: "downloaded", zip_path: "update.zip" }),
        launchUpdate: launch,
      },
    });
    const container = document.createElement("div");
    const root = createRoot(container);
    try {
      await act(async () => root.render(<App />));
      // 第一次确认完成下载，第二次确认进入页面保存。
      await act(async () => container.querySelector("button")!.click());
      await act(async () => container.querySelector("button")!.click());
      expect(mocks.save).toHaveBeenCalledOnce();
      expect(launch).not.toHaveBeenCalled();
      await act(async () => saved.resolve(false));
      expect(launch).not.toHaveBeenCalled();
      await act(async () => container.querySelector("button")!.click());
      expect(launch).toHaveBeenCalledExactlyOnceWith({
        latest_version: "1.2.4",
        zip_path: "update.zip",
      });
    } finally {
      await act(async () => root.unmount());
      if (descriptor) Object.defineProperty(window, "desktopApp", descriptor);
      else Reflect.deleteProperty(window, "desktopApp");
    }
  });
});

// 退出确认的页面保存必须自己收敛：挂起时有限等待后复位，成功时才请求宿主退出。
describe("退出确认入口", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
    mocks.save.mockReset();
  });

  /** 用真实关闭请求回调驱动确认弹窗，并保留宿主 mock 供断言。 */
  async function render_app(): Promise<{
    container: HTMLDivElement;
    quit_app: ReturnType<typeof vi.fn>;
    request_close: () => void;
    unmount: () => Promise<void>;
  }> {
    const close_listeners = new Set<() => void>();
    const quit_app = vi.fn(async () => {});
    const descriptor = Object.getOwnPropertyDescriptor(window, "desktopApp");
    Object.defineProperty(window, "desktopApp", {
      configurable: true,
      value: {
        appVersion: "1.2.3",
        shell: {},
        onWindowCloseRequest: (listener: () => void) => {
          close_listeners.add(listener);
          return () => close_listeners.delete(listener);
        },
        quitApp: quit_app,
        reportRendererDiagnostics: () => {},
        downloadUpdate: async () => ({ status: "downloaded", zip_path: "update.zip" }),
        launchUpdate: async () => ({ status: "launched" }),
      },
    });
    const container = document.createElement("div");
    const root = createRoot(container);
    await act(async () => root.render(<App />));
    return {
      container,
      quit_app,
      request_close: () => {
        for (const listener of close_listeners) listener();
      },
      unmount: async () => {
        await act(async () => root.unmount());
        if (descriptor) Object.defineProperty(window, "desktopApp", descriptor);
        else Reflect.deleteProperty(window, "desktopApp");
      },
    };
  }

  it("页面保存挂起时有限等待后复位确认，不请求宿主退出", async () => {
    const pending_save = Promise.withResolvers<boolean>();
    mocks.save.mockReturnValueOnce(pending_save.promise).mockResolvedValueOnce(true);
    const { container, quit_app, request_close, unmount } = await render_app();
    try {
      await act(async () => request_close());
      const confirm = container.querySelector<HTMLButtonElement>("[data-testid='quit-confirm']")!;
      expect(confirm.disabled).toBe(false);
      await act(async () => confirm.click());
      expect(confirm.disabled).toBe(true);
      await act(async () => vi.advanceTimersByTimeAsync(RENDERER_QUIT_TIMEOUT_MS));
      expect(quit_app).not.toHaveBeenCalled();
      // 超时只结束这次确认：弹窗复位，迟到的保存结算不会再次触发退出。
      expect(container.querySelector("[data-testid='quit-confirm']")).toBeNull();
      await act(async () => pending_save.resolve(true));
      expect(quit_app).not.toHaveBeenCalled();
      // 保存结算后重新发起关闭，可再次保存并真正退出。
      await act(async () => request_close());
      await act(async () =>
        container.querySelector<HTMLButtonElement>("[data-testid='quit-confirm']")!.click(),
      );
      expect(quit_app).toHaveBeenCalledOnce();
    } finally {
      await unmount();
    }
  });

  it("页面保存成功后请求宿主退出", async () => {
    mocks.save.mockResolvedValue(true);
    const { container, quit_app, request_close, unmount } = await render_app();
    try {
      await act(async () => request_close());
      await act(async () =>
        container.querySelector<HTMLButtonElement>("[data-testid='quit-confirm']")!.click(),
      );
      expect(mocks.save).toHaveBeenCalledOnce();
      expect(quit_app).toHaveBeenCalledOnce();
    } finally {
      await unmount();
    }
  });
});

// 空窗进入 Agent/工作台须自动建临时工程并防重入，临时工程改名须透传 temporary 与 keep_route。
describe("空窗导航与临时工程改名接线", () => {
  beforeEach(() => {
    mocks.reset_desktop_state();
    mocks.enable_shell_probes = true;
    mocks.check_github_release_update.mockResolvedValue(null);
    mocks.save.mockResolvedValue(true);
    mocks.api_fetch.mockReset();
    mocks.create_temporary_project.mockReset();
    mocks.push_error_toast.mockReset();
  });

  afterEach(() => {
    mocks.reset_desktop_state();
    window.localStorage.removeItem("lg-sidebar-collapsed");
    vi.restoreAllMocks();
  });

  /** 挂载主窗口壳层并返回可操作容器与卸载回调。 */
  async function mount_shell(): Promise<{
    container: HTMLDivElement;
    unmount: () => Promise<void>;
  }> {
    const descriptor = Object.getOwnPropertyDescriptor(window, "desktopApp");
    Object.defineProperty(window, "desktopApp", {
      configurable: true,
      value: {
        appVersion: "1.2.3",
        shell: {},
        onWindowCloseRequest: () => () => {},
        reportRendererDiagnostics: () => {},
        downloadUpdate: async () => ({ status: "downloaded", zip_path: "update.zip" }),
        launchUpdate: async () => ({ status: "launched" }),
      },
    });
    const container = document.createElement("div");
    const root = createRoot(container);
    await act(async () => root.render(<App />));
    return {
      container,
      unmount: async () => {
        await act(async () => root.unmount());
        if (descriptor) Object.defineProperty(window, "desktopApp", descriptor);
        else Reflect.deleteProperty(window, "desktopApp");
      },
    };
  }

  it("空窗点击 agent 自动创建临时工程并防重入，失败后恢复可重试，proofreading 仍走延迟路由", async () => {
    mocks.desktop_state.initial_state_status = "ready";
    const first_create = Promise.withResolvers<unknown>();
    mocks.create_temporary_project
      .mockReturnValueOnce(first_create.promise)
      .mockResolvedValueOnce({ loaded: true, temporary: true, path: "D:/temp/untitled.lg" });

    const { container, unmount } = await mount_shell();
    try {
      // 点击 agent 触发临时工程创建；未返回前再次点击 workbench 被防重入屏蔽。
      await act(async () => {
        container.querySelector<HTMLButtonElement>("[data-testid='nav-agent']")!.click();
        container.querySelector<HTMLButtonElement>("[data-testid='nav-workbench']")!.click();
      });
      expect(mocks.create_temporary_project).toHaveBeenCalledTimes(1);
      expect(mocks.create_temporary_project).toHaveBeenCalledWith({ target_route: "agent" });

      // 创建失败后上报错误提示并复位互斥锁，允许再次点击 workbench 重试。
      await act(async () => {
        first_create.reject(new Error("temp_create_failed"));
        await Promise.resolve();
      });
      expect(mocks.push_error_toast).toHaveBeenCalledTimes(1);

      await act(async () => {
        container.querySelector<HTMLButtonElement>("[data-testid='nav-workbench']")!.click();
      });
      expect(mocks.create_temporary_project).toHaveBeenCalledTimes(2);
      expect(mocks.create_temporary_project).toHaveBeenLastCalledWith({
        target_route: "workbench",
      });

      // proofreading 不属于自动创建临时工程的目标页，保持延迟路由回退到工程主页。
      await act(async () => {
        container.querySelector<HTMLButtonElement>("[data-testid='nav-proofreading']")!.click();
      });
      expect(mocks.create_temporary_project).toHaveBeenCalledTimes(2);
      expect(mocks.desktop_state.set_pending_target_route).toHaveBeenCalledWith("proofreading");
    } finally {
      await unmount();
    }
  });

  it("已打开未命名临时工程时顶栏改名透传 temporary，提交转正后保留当前路由", async () => {
    mocks.desktop_state.initial_state_status = "ready";
    mocks.desktop_state.project_session_status = "ready";
    mocks.desktop_state.project_snapshot = {
      loaded: true,
      temporary: true,
      path: "D:/temp/instance-1/untitled.lg",
      languages: null,
    };
    mocks.api_fetch.mockResolvedValueOnce({
      settings: { app_language: "ZH", recent_projects: [] },
      project: {
        loaded: true,
        temporary: false,
        path: "D:/Projects/saved_from_shell.lg",
      },
    });

    const { container, unmount } = await mount_shell();
    try {
      // 先切到 agent 页，模拟用户在临时工程 Agent 会话中点击顶栏改名。
      await act(async () => {
        container.querySelector<HTMLButtonElement>("[data-testid='nav-agent']")!.click();
      });
      expect(
        container
          .querySelector("[data-testid='sidebar-probe']")
          ?.getAttribute("data-selected-route"),
      ).toBe("agent");

      const switcher = container.querySelector("[data-testid='switcher-probe']")!;
      expect(switcher.getAttribute("data-temporary")).toBe("true");
      expect(switcher.getAttribute("data-path")).toBe("D:/temp/instance-1/untitled.lg");

      await act(async () => {
        container.querySelector<HTMLButtonElement>("[data-testid='switcher-rename']")!.click();
      });
      const dialog = container.querySelector("[data-testid='rename-dialog-probe']")!;
      expect(dialog.getAttribute("data-temporary")).toBe("true");

      await act(async () => {
        container.querySelector<HTMLButtonElement>("[data-testid='rename-submit']")!.click();
      });
      expect(mocks.api_fetch).toHaveBeenCalledWith("/api/session/project/save-temporary", {
        path: "D:/Projects/saved_from_shell.lg",
        conflict_mode: "fail",
      });
      expect(mocks.desktop_state.set_pending_target_route).toHaveBeenCalledWith("agent");
      expect(mocks.desktop_state.apply_project_snapshot).toHaveBeenCalledWith(
        expect.objectContaining({
          project: expect.objectContaining({
            loaded: true,
            temporary: false,
            path: "D:/Projects/saved_from_shell.lg",
          }),
        }),
      );
    } finally {
      await unmount();
    }
  });

  it("宽屏切入 Agent 临时折叠侧栏并同步页面，折叠态点击导航分组会展开并记住手动偏好", async () => {
    window.localStorage.removeItem("lg-sidebar-collapsed");
    const wide_query = Object.assign(new EventTarget(), {
      media: "(min-width: 1440px)",
      matches: true,
    }) as MediaQueryList;
    vi.spyOn(window, "matchMedia").mockImplementation(() => wide_query);

    mocks.desktop_state.initial_state_status = "ready";
    mocks.desktop_state.project_session_status = "ready";
    mocks.desktop_state.project_snapshot = {
      loaded: true,
      temporary: false,
      path: "D:/Projects/demo.lg",
      languages: null,
    };

    const { container, unmount } = await mount_shell();
    try {
      const read_open = () =>
        container
          .querySelector("[data-testid='sidebar-provider-probe']")
          ?.getAttribute("data-open");
      const read_collapsed = () =>
        container
          .querySelector("[data-testid='screen-probe']")
          ?.getAttribute("data-sidebar-collapsed");

      expect(read_open()).toBe("true");
      expect(read_collapsed()).toBe("false");
      expect(window.localStorage.getItem("lg-sidebar-collapsed")).toBeNull();

      await act(async () => {
        container.querySelector<HTMLButtonElement>("[data-testid='nav-agent']")!.click();
      });
      expect(read_open()).toBe("false");
      expect(read_collapsed()).toBe("true");
      expect(window.localStorage.getItem("lg-sidebar-collapsed")).toBeNull();

      await act(async () => {
        container.querySelector<HTMLButtonElement>("[data-testid='nav-workbench']")!.click();
      });
      expect(read_open()).toBe("true");
      expect(read_collapsed()).toBe("false");
      expect(window.localStorage.getItem("lg-sidebar-collapsed")).toBeNull();

      // 切回 Agent 处于临时折叠态时点击导航分组，应同时展开侧栏、展开分组并记录手动展开偏好。
      await act(async () => {
        container.querySelector<HTMLButtonElement>("[data-testid='nav-agent']")!.click();
      });
      expect(read_open()).toBe("false");

      await act(async () => {
        container.querySelector<HTMLButtonElement>("[data-testid='toggle-group']")!.click();
      });
      expect(read_open()).toBe("true");
      expect(read_collapsed()).toBe("false");
      expect(
        container
          .querySelector("[data-testid='sidebar-probe']")
          ?.getAttribute("data-expanded-items"),
      ).toBe("text-replacement");
      expect(window.localStorage.getItem("lg-sidebar-collapsed")).toBe("false");
    } finally {
      await unmount();
    }
  });
});
