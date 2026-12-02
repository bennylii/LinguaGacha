import { push_error_toast, push_toast } from "@frontend/app/feedback/desktop-toast";
import { TranslationGenerationProvider } from "@frontend/app/session/translation-generation/translation-generation-provider";
import { PageLeaveProvider } from "@frontend/app/navigation/page-leave-provider";
import { usePageLeave } from "@frontend/app/navigation/page-leave-context";
import { AppContentState } from "@frontend/widgets/app-content-state";
import {
  type JSX,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";

import { DEFAULT_ROUTE_ID, NAVIGATION_GROUPS } from "@frontend/app/navigation/schema";
import { AppearanceProvider } from "@frontend/app/appearance/appearance-provider";
import { useAppearance } from "@frontend/app/appearance/appearance-context";
import { SCREEN_REGISTRY } from "@frontend/app/navigation/screen-registry";
import { AppNavigationProvider } from "@frontend/app/navigation/navigation-provider";
import { DesktopStateProvider } from "@frontend/app/state/desktop-state-provider";
import { ProjectSessionUiStateProvider } from "@frontend/app/session/project-session-ui-state-provider";
import { AgentChatProvider } from "@frontend/app/session/agent/agent-chat-provider";
import { ProjectTranslationStatsProvider } from "@frontend/app/session/project-translation-stats-provider";
import { BatchTranslationSessionProvider } from "@frontend/app/session/batch-translation/batch-translation-session-provider";
import { QualityRuleStatisticsProvider } from "@frontend/app/session/quality-rule-statistics-provider";
import {
  api_fetch,
  check_github_release_update,
  open_external_url,
  type GithubReleaseUpdate,
} from "@frontend/app/desktop/desktop-api";
import {
  summarize_project_state_for_diagnostics,
  summarize_task_snapshot_for_diagnostics,
} from "@frontend/app/state/desktop-diagnostics";
import { update_renderer_diagnostics_context } from "@frontend/app/diagnostics/renderer-error-reporter";
import { RENDERER_QUIT_TIMEOUT_MS } from "@shared/shutdown-timing";
import { with_timeout } from "@shared/utils/timeout";
import {
  useDesktopState,
  useBatchTranslationSnapshot,
  useRuntimeSnapshot,
} from "@frontend/app/state/use-desktop-state";
import { DesktopProgressToast } from "@frontend/app/feedback/desktop-progress-toast";
import { AgentCompletionAttention } from "@frontend/app/feedback/agent-completion-attention";
import "@frontend/app/shell/app-shell.css";
import type { AgentInputRequest, RouteId } from "@frontend/app/navigation/types";
import { LocaleProvider } from "@frontend/app/locale/locale-provider";
import { useI18n } from "@frontend/app/locale/locale-context";
import { SidebarInset, SidebarProvider } from "@frontend/shadcn/sidebar";
import { Toaster } from "@frontend/shadcn/sonner";
import { TooltipProvider } from "@frontend/shadcn/tooltip";
import { UpdateDialog } from "@frontend/app/shell/update-dialog";
import { AppSidebar } from "@frontend/app/shell/app-sidebar";
import { AppTitlebar } from "@frontend/app/shell/app-titlebar";
import { ProjectSwitcher } from "@frontend/app/shell/project-switcher";
import { ProjectRenameDialog } from "@frontend/features/project-rename/project-rename-dialog";
import { useProjectRename } from "@frontend/features/project-rename/use-project-rename";
import { format_project_settings_aligned_toast } from "@frontend/app/feedback/project-settings-alignment-feedback";
import { open_project_in_current_window } from "@frontend/app/project/open-project";
import { useTemporaryProjectActions } from "@frontend/app/project/temporary-project";
import { AppConfirmDialog } from "@frontend/widgets/app-alert-dialog";
import { LogWindowPage } from "@frontend/pages/log-window-page/page";
import {
  read_update_release,
  resolve_create_project_action,
  resolve_disabled_route_ids,
  resolve_project_route_after_snapshot,
  resolve_route_selection,
  resolve_selectable_route,
  should_create_temporary_project_for_route,
  type UpdateDialogState,
} from "@frontend/app/app-shell-state";
import type { DesktopUpdateDownloadProgress, DesktopUpdateDownloadResult } from "@gui/bridge-types";
import {
  normalize_app_language,
  resolve_app_language_from_locale_tag,
  resolve_app_locale,
  type AppLanguage,
} from "@domain/app-language";

// SIDEBAR STORAGE KEY 是持久化或快捷键契约，集中保存避免调用点散落魔术字符串。
const SIDEBAR_STORAGE_KEY = "lg-sidebar-collapsed";
const LOG_WINDOW_APP_LANGUAGE_STORAGE_KEY = "lg-log-window-app-language"; // 日志窗口不启动主运行态，首屏语言用独立缓存兜底
const GITHUB_REPOSITORY_URL = "https://github.com/neavo/LinguaGacha";

/** 导航只开放注册表中实际存在的页面。 */
function has_registered_screen(route_id: RouteId): boolean {
  return SCREEN_REGISTRY[route_id] !== undefined;
}

/** 从窗口本地偏好恢复侧栏折叠状态。 */
function read_sidebar_state(): boolean {
  const stored_sidebar_state = window.localStorage.getItem(SIDEBAR_STORAGE_KEY);

  if (stored_sidebar_state === "true") {
    return true;
  } else {
    return false;
  }
}

/** 根据宿主窗口角色选择 renderer 组合根。 */
function is_log_window_mode(): boolean {
  return new URLSearchParams(window.location.search).get("window") === "logs";
}

type LogWindowSettingsPayload = {
  settings?: {
    app_language?: unknown;
  };
};

/** 编排主窗口导航、关闭与工作区挂载。 */
function AppContent(): JSX.Element {
  const { prepare_page_leave } = usePageLeave();
  const {
    initial_state_status,
    load_initial_state,
    pending_target_route,
    is_app_language_updating,
    project_snapshot,
    project_session_status,
    settings_snapshot,
    set_pending_target_route,
    set_project_session_status,
    refresh_project_snapshot,
    refresh_settings,
    refresh_batch_translation,
    update_app_language,
  } = useDesktopState();

  const { t } = useI18n();
  const runtime_snapshot = useRuntimeSnapshot();
  const shell_info = window.desktopApp.shell;
  const [selected_route, set_selected_route] = useState<RouteId>(DEFAULT_ROUTE_ID);
  // 请求与实际导航共同提交，工程选择期间保留，离开目标流程时清除。
  const [agent_input_request, set_agent_input_request] = useState<AgentInputRequest | null>(null);
  const [expanded_items, set_expanded_items] = useState<Set<RouteId>>(() => new Set());
  const [is_sidebar_collapsed, set_is_sidebar_collapsed] = useState<boolean>(() =>
    read_sidebar_state(),
  );
  const app_version = window.desktopApp.appVersion;
  const [update_dialog_state, set_update_dialog_state] = useState<UpdateDialogState>({
    phase: "idle",
  });
  const [close_confirm_open, set_close_confirm_open] = useState<boolean>(false);
  const [close_confirm_submitting, set_close_confirm_submitting] = useState<boolean>(false);
  const previous_project_loaded_ref = useRef<boolean>(project_snapshot.loaded);
  const previous_project_path_ref = useRef<string>(project_snapshot.path);
  const previous_project_session_status_ref = useRef(project_session_status);
  const log_badge_project_path_ref = useRef<string | null>(null);
  // 新窗口启动是进程级副作用，重复点击只会产生空窗口，因此在宿主返回前阻止再次提交。
  const is_opening_project_home_window_ref = useRef(false);
  const is_creating_temporary_project_ref = useRef(false);
  const { create_temporary_project } = useTemporaryProjectActions();
  const is_runtime_busy_now = runtime_snapshot.owner !== null;
  const project_rename = useProjectRename({
    before_rename_current: prepare_page_leave,
    is_current_busy: is_runtime_busy_now,
    keep_route: () => {
      if (selected_route !== DEFAULT_ROUTE_ID) {
        set_pending_target_route(selected_route);
      }
    },
  });
  const [log_badge_visible, set_log_badge_visible] = useState<boolean>(false);
  const active_screen = SCREEN_REGISTRY[selected_route] ?? SCREEN_REGISTRY[DEFAULT_ROUTE_ID]!;
  const ScreenComponent = active_screen.component;
  const app_title = t("app.metadata.app_name");
  const update_release = read_update_release(update_dialog_state);
  const update_release_url = update_release?.release_url ?? null;
  useEffect(() => {
    window.localStorage.setItem(SIDEBAR_STORAGE_KEY, String(is_sidebar_collapsed));
  }, [is_sidebar_collapsed]);

  useEffect(() => {
    let is_disposed = false;

    void check_github_release_update(app_version).then((release_update) => {
      if (!is_disposed && release_update !== null) {
        set_update_dialog_state({
          phase: "confirming",
          release: release_update,
        });
      }
    });

    return () => {
      is_disposed = true;
    };
  }, [app_version]);

  useEffect(() => {
    document.title = app_title;
  }, [app_title]);

  useEffect(() => {
    return window.desktopApp.onWindowCloseRequest(() => {
      set_close_confirm_open(true);
    });
  }, []);

  useEffect(() => {
    if (initial_state_status !== "ready") {
      return;
    }

    const was_loaded = previous_project_loaded_ref.current;
    const previous_project_path = previous_project_path_ref.current;
    const previous_project_session_status = previous_project_session_status_ref.current;
    previous_project_loaded_ref.current = project_snapshot.loaded;
    previous_project_path_ref.current = project_snapshot.path;
    previous_project_session_status_ref.current = project_session_status;

    const next_route = resolve_project_route_after_snapshot({
      previous_project_loaded: was_loaded,
      previous_project_path,
      previous_project_session_status,
      project_loaded: project_snapshot.loaded,
      project_path: project_snapshot.path,
      project_session_status,
      pending_target_route,
    });
    if (next_route !== null) {
      set_selected_route(next_route.selected_route);
      set_pending_target_route(next_route.pending_target_route);
      if (next_route.selected_route !== "agent" && next_route.pending_target_route !== "agent") {
        set_agent_input_request(null);
      }
    }
  }, [
    initial_state_status,
    pending_target_route,
    project_snapshot.loaded,
    project_snapshot.path,
    project_session_status,
    selected_route,
    set_pending_target_route,
  ]);

  const disabled_route_ids = useMemo<ReadonlySet<RouteId>>(() => {
    return resolve_disabled_route_ids({
      project_loaded: project_snapshot.loaded,
      project_session_status,
    });
  }, [project_snapshot.loaded, project_session_status]);
  const visible_navigation_groups = useMemo(() => {
    return NAVIGATION_GROUPS.filter((group) => {
      return group.items.some((item) => {
        if ((item.children?.length ?? 0) > 0) {
          return item.children?.some((child) => has_registered_screen(child.id)) ?? false;
        }

        return has_registered_screen(item.id);
      });
    }).map((group) => {
      return {
        ...group,
        items: group.items
          .filter((item) => {
            if ((item.children?.length ?? 0) > 0) {
              return item.children?.some((child) => has_registered_screen(child.id)) ?? false;
            }

            return has_registered_screen(item.id);
          })
          .map((item) => {
            if (item.children === undefined || item.children.length === 0) {
              return item;
            }

            return {
              ...item,
              children: item.children.filter((child) => {
                return has_registered_screen(child.id);
              }),
            };
          }),
      };
    });
  }, []);

  /** 离页保存成功后共同提交路由和输入请求，保存失败时保留当前页面。 */
  function handle_select_route(route_id: RouteId, request?: AgentInputRequest): void {
    if (route_id === selected_route) {
      set_agent_input_request(request ?? null);
      return;
    }
    void (async () => {
      if (!(await prepare_page_leave())) return;
      if (
        should_create_temporary_project_for_route({
          route_id,
          project_loaded: project_snapshot.loaded,
          project_session_status,
          runtime_owner: runtime_snapshot.owner,
        })
      ) {
        if (is_creating_temporary_project_ref.current) return;
        is_creating_temporary_project_ref.current = true;
        try {
          set_agent_input_request(request ?? null);
          await create_temporary_project({ target_route: resolve_selectable_route(route_id) });
        } catch (error: unknown) {
          set_agent_input_request(null);
          push_error_toast(t("app.feedback.create_failed"), error);
        } finally {
          is_creating_temporary_project_ref.current = false;
        }
        return;
      }
      const next_route = resolve_route_selection({
        route_id,
        project_loaded: project_snapshot.loaded,
        project_session_status,
        pending_target_route,
      });
      set_pending_target_route(next_route.pending_target_route);
      set_selected_route(next_route.selected_route);
      set_agent_input_request(request ?? null);
    })().catch((error: unknown) => {
      push_error_toast(t("app.feedback.update_failed"), error);
    });
  }

  useEffect(() => {
    if (!project_snapshot.loaded) {
      log_badge_project_path_ref.current = null;
      set_log_badge_visible(false);
      return;
    }

    const project_path = project_snapshot.path.trim();
    if (project_path === "" || project_session_status !== "ready") {
      return;
    }

    if (log_badge_project_path_ref.current === project_path) {
      return;
    }

    log_badge_project_path_ref.current = project_path;
    set_log_badge_visible(true);
  }, [project_snapshot.loaded, project_snapshot.path, project_session_status]);

  /** 切换导航分组，并在侧栏折叠时先展开侧栏。 */
  function handle_toggle_group(route_id: RouteId): void {
    if (is_sidebar_collapsed) {
      set_is_sidebar_collapsed(false);
      set_expanded_items((previous_items) => {
        const next_items = new Set(previous_items);
        next_items.add(route_id);
        return next_items;
      });
    } else {
      set_expanded_items((previous_items) => {
        const next_items = new Set(previous_items);

        if (next_items.has(route_id)) {
          next_items.delete(route_id);
        } else {
          next_items.add(route_id);
        }

        return next_items;
      });
    }
  }

  /** 通过宿主打开日志窗口并消费当前项目的日志提示。 */
  function handle_open_logs(): void {
    set_log_badge_visible(false);
    void window.desktopApp.openLogWindow().catch((error: unknown) => {
      push_error_toast(t("app.feedback.update_failed"), error);
    });
  }

  /** 将语言选择提交给共享设置入口。 */
  function handle_select_app_language(language: AppLanguage): void {
    void update_app_language(language).catch((error: unknown) => {
      push_error_toast(t("app.feedback.update_failed"), error);
    });
  }

  /**
   * 关闭更新弹窗时保留已发现版本，便于用户稍后从侧栏重新打开。
   */
  function close_update_dialog(): void {
    set_update_dialog_state((current_state) => {
      if (current_state.phase === "confirming") {
        return {
          phase: "available",
          release: current_state.release,
          zip_path: null,
        };
      }
      if (current_state.phase === "ready_to_restart") {
        return {
          phase: "available",
          release: current_state.release,
          zip_path: current_state.zip_path,
        };
      }

      return current_state;
    });
  }

  /**
   * 从侧栏状态入口重新打开更新弹窗，已下载完成时直接进入重启确认。
   */
  function reopen_update_dialog(): void {
    set_update_dialog_state((current_state) => {
      if (current_state.phase !== "available") {
        return current_state;
      }
      if (current_state.zip_path !== null) {
        return {
          phase: "ready_to_restart",
          release: current_state.release,
          zip_path: current_state.zip_path,
        };
      }

      return {
        phase: "confirming",
        release: current_state.release,
      };
    });
  }

  /**
   * 只在下载阶段接收进度，避免迟到 IPC 事件覆盖其它状态。
   */
  function handle_update_download_progress(progress: DesktopUpdateDownloadProgress): void {
    set_update_dialog_state((current_state) => {
      if (current_state.phase !== "downloading") {
        return current_state;
      }

      return {
        ...current_state,
        progress_percent: progress.progress_percent,
      };
    });
  }

  /**
   * 编排更新下载与重启确认，离页保存成功后才交给宿主收尾。
   */
  async function handle_confirm_update_dialog(): Promise<void> {
    if (update_dialog_state.phase === "confirming") {
      const release = update_dialog_state.release;
      set_update_dialog_state({
        phase: "downloading",
        release,
        progress_percent: 0,
      });
      try {
        const result = await window.desktopApp.downloadUpdate(
          {
            latest_version: release.latest_version,
            release_url: release.release_url,
            windows_zip_urls: release.windows_zip_urls,
          },
          handle_update_download_progress,
        );
        handle_update_download_result(release, result);
      } catch (error) {
        set_update_dialog_state({
          phase: "confirming",
          release,
        });
        push_error_toast(t("app.feedback.update_failed"), error);
      }
      return;
    }

    if (update_dialog_state.phase !== "ready_to_restart") {
      return;
    }

    const release = update_dialog_state.release;
    const zip_path = update_dialog_state.zip_path;
    set_update_dialog_state({
      phase: "launching",
      release,
      zip_path,
    });
    try {
      if (!(await prepare_page_leave())) {
        set_update_dialog_state({ phase: "ready_to_restart", release, zip_path });
        return;
      }
      await window.desktopApp.launchUpdate({
        latest_version: release.latest_version,
        zip_path,
      });
    } catch (error) {
      set_update_dialog_state({
        phase: "ready_to_restart",
        release,
        zip_path,
      });
      push_error_toast(t("app.feedback.update_failed"), error);
    }
  }

  /**
   * 把 main 返回的下载结果转换为 renderer 弹窗状态或发布页回退。
   */
  function handle_update_download_result(
    release: GithubReleaseUpdate,
    result: DesktopUpdateDownloadResult,
  ): void {
    if (result.status === "fallback_to_release_page") {
      set_update_dialog_state({
        phase: "available",
        release,
        zip_path: null,
      });
      void open_external_url(result.release_url).catch((error: unknown) => {
        push_error_toast(t("app.feedback.update_failed"), error);
      });
      return;
    }

    set_update_dialog_state({
      phase: "ready_to_restart",
      release,
      zip_path: result.zip_path,
    });
  }

  /** 侧栏入口根据版本状态打开更新流程或项目主页。 */
  function handle_profile_action(): void {
    if (update_release !== null) {
      reopen_update_dialog();
      return;
    }

    void open_external_url(GITHUB_REPOSITORY_URL).catch((error: unknown) => {
      push_error_toast(t("app.feedback.update_failed"), error);
    });
  }

  /** 确认退出先收束当前编辑，再调用宿主关闭。 */
  async function handle_confirm_window_close(): Promise<void> {
    set_close_confirm_submitting(true);
    let saved: boolean;
    try {
      // 页面保存动作由页面自己拥有，可能等待远端或文件写入不返回。
      // 超时只结束这次确认：界面回到可重试状态，不会带着未保存的页面直接退出。
      saved = await with_timeout("page_leave", prepare_page_leave(), RENDERER_QUIT_TIMEOUT_MS);
    } catch (error) {
      set_close_confirm_submitting(false);
      set_close_confirm_open(false);
      push_error_toast(t("app.feedback.save_failed"), error);
      return;
    }
    if (!saved) {
      set_close_confirm_submitting(false);
      set_close_confirm_open(false);
      return;
    }
    try {
      await window.desktopApp.quitApp();
    } catch (error) {
      // 宿主受理退出后窗口会随收尾关闭；请求失败必须复位，避免停在转圈状态。
      set_close_confirm_submitting(false);
      set_close_confirm_open(false);
      push_error_toast(t("app.feedback.operation_failed"), error);
    }
  }

  /**
   * 顶栏切换工程复用打开工程的设置对齐链路，随后由 DesktopState 监听快照变化完成会话加载。
   */
  async function handle_switch_project(project_path: string): Promise<void> {
    const alignment = await open_project_in_current_window({ path: project_path });
    set_project_session_status("warming");
    await refresh_project_snapshot();
    const file_name = project_path.split(/[\\/]+/u).at(-1) ?? project_path;
    await api_fetch("/api/settings/recent-projects/add", {
      path: project_path,
      name: file_name.replace(/\.[^.]+$/u, ""),
    });
    await Promise.all([refresh_settings(), refresh_batch_translation()]);
    if (alignment !== undefined) {
      push_toast(
        "info",
        format_project_settings_aligned_toast({
          settings: alignment.settings ?? {},
          changed_fields: alignment.changed ?? {},
          t,
        }),
      );
    }
  }

  /**
   * 顶栏新建工程：空窗口复用当前窗口进入工程主页；
   * 已加载工程或运行占用非空闲时改开新窗口，避免当前工程被替换、Agent 被中断或新建写入撞上运行租约。
   */
  function handle_create_project(): void {
    if (is_opening_project_home_window_ref.current) return;
    if (
      resolve_create_project_action({
        project_loaded: project_snapshot.loaded,
        runtime_owner: runtime_snapshot.owner,
      }) === "navigate"
    ) {
      handle_select_route("project-home");
      return;
    }
    is_opening_project_home_window_ref.current = true;
    void api_fetch("/api/app/instances/new-project", {})
      .catch((error: unknown) => {
        push_error_toast(t("app.project_switcher.create_failed"), error);
      })
      .finally(() => {
        is_opening_project_home_window_ref.current = false;
      });
  }

  return (
    <>
      <RendererDiagnosticsSync
        route={selected_route}
        project_loaded={project_snapshot.loaded}
        project_path={project_snapshot.path}
        project_session_status={project_session_status}
      />
      <SidebarProvider
        open={!is_sidebar_collapsed}
        onOpenChange={(is_open) => {
          set_is_sidebar_collapsed(!is_open); // 统一由应用根持有折叠态，这样标题栏按钮和 sidebar 语义状态始终一致
        }}
        style={
          {
            "--sidebar-width": "256px",
            "--sidebar-width-icon": "72px",
          } as CSSProperties
        }
      >
        <main
          className="app-shell"
          style={
            {
              "--titlebar-height": `${shell_info.titleBarHeight}px`,
              "--titlebar-safe-area-start": `${shell_info.titleBarSafeAreaStart}px`,
              "--titlebar-safe-area-end": `${shell_info.titleBarSafeAreaEnd}px`,
            } as CSSProperties
          }
        >
          <AppTitlebar
            title={app_title}
            actions={
              <ProjectSwitcher
                current_project_path={project_snapshot.loaded ? project_snapshot.path : ""}
                current_project_temporary={project_snapshot.loaded && project_snapshot.temporary}
                current_project_busy={is_runtime_busy_now}
                recent_projects={settings_snapshot.recent_projects}
                on_open_in_current_window={handle_switch_project}
                on_create_project={handle_create_project}
                on_rename_project={project_rename.request_rename}
              />
            }
          />
          <section className="shell-body">
            <AppSidebar
              groups={visible_navigation_groups}
              selected_route={selected_route}
              expanded_items={expanded_items}
              disabled_route_ids={disabled_route_ids}
              app_language={settings_snapshot.app_language}
              is_language_updating={is_app_language_updating}
              show_log_badge={log_badge_visible}
              profile_label_key={
                update_release_url === null ? "app.profile.status" : "app.profile.update_available"
              }
              profile_tooltip_key={
                update_release_url === null
                  ? "app.profile.status_tooltip"
                  : "app.profile.update_available_tooltip"
              }
              is_profile_update_available={update_release_url !== null}
              on_select_route={handle_select_route}
              on_toggle_group={handle_toggle_group}
              on_open_logs={handle_open_logs}
              on_select_app_language={handle_select_app_language}
              on_profile_action={handle_profile_action}
            />

            <SidebarInset
              className="workspace-frame"
              data-layout={active_screen.workspace_layout}
              aria-label={t(active_screen.title_key)}
            >
              {initial_state_status === "ready" ? (
                <AppNavigationProvider
                  selected_route={selected_route}
                  navigate_to_route={handle_select_route}
                  agent_input_request={agent_input_request}
                  clear_agent_input_request={() => set_agent_input_request(null)}
                >
                  <AgentChatProvider>
                    <AgentCompletionAttention />
                    <ProjectSessionUiStateProvider>
                      <TranslationGenerationProvider>
                        <ProjectTranslationStatsProvider>
                          <BatchTranslationSessionProvider>
                            <QualityRuleStatisticsProvider>
                              <ScreenComponent is_sidebar_collapsed={is_sidebar_collapsed} />
                            </QualityRuleStatisticsProvider>
                          </BatchTranslationSessionProvider>
                        </ProjectTranslationStatsProvider>
                      </TranslationGenerationProvider>
                    </ProjectSessionUiStateProvider>
                  </AgentChatProvider>
                </AppNavigationProvider>
              ) : initial_state_status === "error" ? (
                <AppContentState
                  status="error"

                  on_retry={() => {
                    void load_initial_state();
                  }}
                />
              ) : (
                <AppContentState status="loading" />
              )}
            </SidebarInset>
          </section>
        </main>
      </SidebarProvider>

      <UpdateDialog
        state={update_dialog_state}
        onConfirm={handle_confirm_update_dialog}
        onClose={close_update_dialog}
      />

      <AppConfirmDialog
        open={close_confirm_open}
        description={t("app.close_confirm.description")}
        submitting={close_confirm_submitting}
        onConfirm={handle_confirm_window_close}
        onClose={() => {
          set_close_confirm_open(false);
        }}
      />

      {project_rename.target !== null && (
        <ProjectRenameDialog
          key={project_rename.target.path}
          name={project_rename.target.name}
          temporary={project_rename.target_temporary}
          submitting={project_rename.submitting}
          confirm_disabled={project_rename.confirm_disabled}
          on_close={project_rename.close_rename}
          on_submit={project_rename.submit_rename}
        />
      )}
    </>
  );
}

/** 高频 task 诊断订阅隔离在无 UI 子节点，避免任务进度刷新整棵应用壳。 */
function RendererDiagnosticsSync(props: {
  route: RouteId;
  project_loaded: boolean;
  project_path: string;
  project_session_status: "idle" | "warming" | "ready";
}): null {
  const task_snapshot = useBatchTranslationSnapshot();
  const { route, project_loaded, project_path, project_session_status } = props;
  useEffect(() => {
    update_renderer_diagnostics_context({
      route,
      project: summarize_project_state_for_diagnostics({
        loaded: project_loaded,
        path: project_path,
        sessionStatus: project_session_status,
      }),
      task: summarize_task_snapshot_for_diagnostics(task_snapshot),
    });
  }, [project_loaded, project_path, project_session_status, route, task_snapshot]);
  return null;
}

/** 日志窗口首帧使用本地语言偏好，随后读取后端设置。 */
function read_initial_log_window_app_language(): AppLanguage {
  const stored_language = window.localStorage.getItem(LOG_WINDOW_APP_LANGUAGE_STORAGE_KEY);
  return stored_language === null
    ? resolve_app_language_from_locale_tag(window.navigator.language)
    : normalize_app_language(stored_language);
}

/** 将已解析的窗口主题交给必须位于 AppearanceProvider 内部的视觉消费者。 */
function WindowVisualContent({ children }: { children: ReactNode }): JSX.Element {
  const { resolved_theme } = useAppearance();

  return (
    <TooltipProvider delay={120}>
      {children}
      <Toaster theme={resolved_theme} />
    </TooltipProvider>
  );
}

/** 为各窗口提供共同的外观和反馈宿主。 */
function WindowVisualProviders({ children }: { children: ReactNode }): JSX.Element {
  // 多窗口共享的视觉壳层只承载外观、tooltip 和提示，不读取项目或任务运行态
  return (
    <AppearanceProvider>
      <WindowVisualContent>{children}</WindowVisualContent>
    </AppearanceProvider>
  );
}

/** 主窗口语言消费权威设置快照。 */
function MainWindowLocaleProvider({ children }: { children: ReactNode }): JSX.Element {
  const { settings_snapshot } = useDesktopState();

  // 主窗口语言仍跟随 DesktopStateProvider 的 settings 快照，避免页面各自读取设置
  return (
    <LocaleProvider locale={resolve_app_locale(settings_snapshot.app_language)}>
      {children}
    </LocaleProvider>
  );
}

/** 装配持有项目与任务运行态的主窗口。 */
function MainWindowApp(): JSX.Element {
  // 只有主窗口拥有项目、任务、设置和主事件流运行态
  return (
    <DesktopStateProvider>
      <MainWindowLocaleProvider>
        <WindowVisualProviders>
          <PageLeaveProvider>
            <AppContent />
          </PageLeaveProvider>
          <DesktopProgressToast />
        </WindowVisualProviders>
      </MainWindowLocaleProvider>
    </DesktopStateProvider>
  );
}

/** 日志窗口独立读取语言和日志流。 */
function LogWindowApp(): JSX.Element {
  const [app_language, set_app_language] = useState<AppLanguage>(() =>
    read_initial_log_window_app_language(),
  );

  useEffect(() => {
    let is_disposed = false;

    // 日志窗口只轻量读取一次设置语言，不订阅 project/task 主事件流
    void api_fetch<LogWindowSettingsPayload>("/api/settings/app", {})
      .then((payload) => {
        if (is_disposed) {
          return;
        }
        const next_app_language = normalize_app_language(payload.settings?.app_language);
        window.localStorage.setItem(LOG_WINDOW_APP_LANGUAGE_STORAGE_KEY, next_app_language);
        set_app_language(next_app_language);
      })
      .catch(() => undefined); // 设置读取失败时保留首屏兜底语言，日志流本身不受影响

    return () => {
      is_disposed = true;
    };
  }, []);

  return (
    <LocaleProvider locale={resolve_app_locale(app_language)}>
      <WindowVisualProviders>
        <LogWindowPage />
      </WindowVisualProviders>
    </LocaleProvider>
  );
}

/** 按宿主角色挂载对应窗口。 */
function App(): JSX.Element {
  if (is_log_window_mode()) {
    return <LogWindowApp />;
  }

  return <MainWindowApp />;
}

export default App;
