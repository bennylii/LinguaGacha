import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  PROJECT_LANGUAGE_PREFERENCE_STORAGE_KEY,
  save_project_language_preference,
} from "@frontend/app/project/project-language-preference";
import {
  build_temporary_project_default_file_name,
  resolve_temporary_project_save_path,
  useTemporaryProjectActions,
} from "@frontend/app/project/temporary-project";
import type { ProjectSnapshot, SettingsSnapshot } from "@frontend/app/state/desktop-state-context";
import { create_desktop_bridge_api_mock } from "../../../test/desktop-bridge-mock";

const { api_fetch_mock, desktop_state_mock } = vi.hoisted(() => ({
  api_fetch_mock: vi.fn(),
  desktop_state_mock: {
    settings_snapshot: {
      project_save_mode: "SOURCE",
      project_fixed_path: "",
    } as SettingsSnapshot,
    apply_settings_snapshot: vi.fn(),
    apply_project_snapshot: vi.fn((payload: { project: ProjectSnapshot }) => payload.project),
    refresh_settings: vi.fn(async () => ({}) as SettingsSnapshot),
    refresh_batch_translation: vi.fn(async () => undefined),
    set_pending_target_route: vi.fn(),
  },
}));

vi.mock("@frontend/app/desktop/desktop-api", () => ({
  api_fetch: api_fetch_mock,
}));
vi.mock("@frontend/app/state/use-desktop-state", () => ({
  useDesktopState: () => desktop_state_mock,
}));

/** 构造解析保存路径所需的最小设置快照。 */
function create_settings(overrides: Partial<SettingsSnapshot> = {}): SettingsSnapshot {
  return {
    project_save_mode: "SOURCE",
    project_fixed_path: "",
    ...overrides,
  } as SettingsSnapshot;
}

describe("temporary-project 保存路径解析", () => {
  beforeEach(() => {
    api_fetch_mock.mockReset();
    Object.defineProperty(window, "desktopApp", {
      configurable: true,
      writable: true,
      value: create_desktop_bridge_api_mock({
        methods: {
          pickProjectSavePath: vi.fn(async () => ({ canceled: true, paths: [] })),
          pickDirectory: vi.fn(async () => ({ canceled: true, paths: [] })),
        },
      }),
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("按显式名称、素材锚点和本地时间戳推导默认工程文件名", () => {
    expect(build_temporary_project_default_file_name({ custom_name: "新工程" })).toBe("新工程.lg");
    expect(build_temporary_project_default_file_name({ custom_name: "demo.lg" })).toBe("demo.lg");
    expect(
      build_temporary_project_default_file_name({ anchor_path: "E:\\games\\story\\chapter01.txt" }),
    ).toBe("chapter01.lg");
    expect(
      build_temporary_project_default_file_name({
        anchor_path: "E:/bad/CON.txt",
        now: new Date(2026, 3, 20, 9, 8, 7),
      }),
    ).toBe("lg_project_20260420_090807.lg");
  });

  it("SOURCE 模式有素材锚点时落盘到素材父目录，无锚点时回退另存为对话框", async () => {
    const refresh_settings = vi.fn(async () => create_settings());
    const from_anchor = await resolve_temporary_project_save_path({
      settings_snapshot: create_settings({ project_save_mode: "SOURCE" }),
      refresh_settings,
      anchor_paths: ["E:\\source\\novel\\ch1.txt"],
    });
    expect(from_anchor).toBe("E:\\source\\novel\\ch1.lg");
    expect(window.desktopApp.pickProjectSavePath).not.toHaveBeenCalled();

    vi.mocked(window.desktopApp.pickProjectSavePath).mockResolvedValueOnce({
      canceled: false,
      paths: ["E:/manual/picked"],
    });
    const fallback_picked = await resolve_temporary_project_save_path({
      settings_snapshot: create_settings({ project_save_mode: "SOURCE" }),
      refresh_settings,
      custom_name: "custom",
    });
    expect(window.desktopApp.pickProjectSavePath).toHaveBeenCalledWith("custom.lg");
    expect(fallback_picked).toBe("E:/manual/picked.lg");
  });

  it("MANUAL 模式用户取消路径选择时返回 null", async () => {
    const refresh_settings = vi.fn(async () => create_settings());
    vi.mocked(window.desktopApp.pickProjectSavePath).mockResolvedValueOnce({
      canceled: true,
      paths: [],
    });

    const canceled = await resolve_temporary_project_save_path({
      settings_snapshot: create_settings({ project_save_mode: "MANUAL" }),
      refresh_settings,
      custom_name: "demo",
    });
    expect(canceled).toBeNull();
  });

  it("FIXED 模式优先使用已配置目录，未配置时选择目录并写回设置", async () => {
    const refresh_settings = vi.fn(async () =>
      create_settings({ project_save_mode: "FIXED", project_fixed_path: "E:/fixed" }),
    );
    const direct = await resolve_temporary_project_save_path({
      settings_snapshot: create_settings({
        project_save_mode: "FIXED",
        project_fixed_path: "E:/existing",
      }),
      refresh_settings,
      custom_name: "alpha",
    });
    expect(direct).toBe("E:/existing/alpha.lg");
    expect(window.desktopApp.pickDirectory).not.toHaveBeenCalled();

    vi.mocked(window.desktopApp.pickDirectory).mockResolvedValueOnce({
      canceled: false,
      paths: ["E:/fixed"],
    });
    api_fetch_mock.mockResolvedValueOnce({ settings: { project_fixed_path: "E:/fixed" } });

    const picked = await resolve_temporary_project_save_path({
      settings_snapshot: create_settings({ project_save_mode: "FIXED", project_fixed_path: "" }),
      refresh_settings,
      custom_name: "beta",
    });
    expect(api_fetch_mock).toHaveBeenCalledWith("/api/settings/update", {
      project_fixed_path: "E:/fixed",
    });
    expect(refresh_settings).toHaveBeenCalledOnce();
    expect(picked).toBe("E:/fixed/beta.lg");
  });
});

describe("useTemporaryProjectActions 语言偏好透传", () => {
  let container: HTMLDivElement | null = null;
  let root: Root | null = null;
  let actions: ReturnType<typeof useTemporaryProjectActions> | null = null;

  /** 挂载轻量探针以调用 Hook 返回的临时工程动作。 */
  function Probe(): null {
    actions = useTemporaryProjectActions();
    return null;
  }

  beforeEach(async () => {
    api_fetch_mock.mockReset();
    desktop_state_mock.apply_project_snapshot.mockClear();
    desktop_state_mock.refresh_batch_translation.mockClear();
    desktop_state_mock.set_pending_target_route.mockClear();
    window.localStorage.removeItem(PROJECT_LANGUAGE_PREFERENCE_STORAGE_KEY);
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => {
      root?.render(createElement(Probe));
    });
  });

  afterEach(async () => {
    await act(async () => {
      root?.unmount();
    });
    container?.remove();
    container = null;
    root = null;
    actions = null;
    window.localStorage.removeItem(PROJECT_LANGUAGE_PREFERENCE_STORAGE_KEY);
    vi.restoreAllMocks();
  });

  it("未显式指定语言时沿用已保存的本机偏好，显式传入时覆盖默认偏好", async () => {
    save_project_language_preference({ source_language: "EN", target_language: "JA" });
    const created_project = {
      loaded: true,
      temporary: true,
      path: "D:/temp/untitled.lg",
      languages: { source_language: "EN", target_language: "JA" },
    } as ProjectSnapshot;
    api_fetch_mock.mockResolvedValue({ project: created_project });

    await act(async () => {
      await actions!.create_temporary_project({ target_route: "agent" });
    });
    expect(api_fetch_mock).toHaveBeenNthCalledWith(1, "/api/session/project/create-temporary", {
      languages: { source_language: "EN", target_language: "JA" },
    });
    expect(desktop_state_mock.set_pending_target_route).toHaveBeenCalledWith("agent");
    expect(desktop_state_mock.apply_project_snapshot).toHaveBeenCalledWith({
      project: created_project,
    });
    expect(desktop_state_mock.refresh_batch_translation).toHaveBeenCalledOnce();

    await act(async () => {
      await actions!.create_temporary_project({
        languages: { source_language: "KO", target_language: "ZH" },
      });
    });
    expect(api_fetch_mock).toHaveBeenNthCalledWith(2, "/api/session/project/create-temporary", {
      languages: { source_language: "KO", target_language: "ZH" },
    });
  });
});
