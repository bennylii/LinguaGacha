import { useCallback } from "react";

import type { ProjectLanguageSettings } from "@domain/project-settings";
import { api_fetch } from "@frontend/app/desktop/desktop-api";
import { extract_file_name, extract_parent_dir } from "@frontend/app/desktop/path";
import { DEFAULT_ROUTE_ID } from "@frontend/app/navigation/schema";
import type { RouteId } from "@frontend/app/navigation/types";
import { read_project_language_preference } from "@frontend/app/project/project-language-preference";
import type {
  ProjectSnapshot,
  ProjectSnapshotPayload,
  SettingsSnapshot,
  SettingsSnapshotPayload,
} from "@frontend/app/state/desktop-state-context";
import { useDesktopState } from "@frontend/app/state/use-desktop-state";
import { PROJECT_FILE_EXTENSION } from "@shared/project/project-file";
import { is_portable_file_name } from "@shared/utils/file-name";
import { format_local_timestamp } from "@shared/utils/format-local-timestamp";

export type TemporaryProjectConflictMode = "suffix" | "fail";

export type ResolveTemporaryProjectSavePathOptions = Readonly<{
  settings_snapshot: SettingsSnapshot;
  refresh_settings: () => Promise<SettingsSnapshot>;
  anchor_paths?: readonly string[] | undefined;
  custom_name?: string | undefined;
}>;

export type PromoteTemporaryProjectOptions = Readonly<{
  anchor_paths?: readonly string[] | undefined;
  custom_name?: string | undefined;
  conflict_mode?: TemporaryProjectConflictMode | undefined;
  keep_route?: RouteId | undefined;
}>;

export type CreateTemporaryProjectOptions = Readonly<{
  target_route?: RouteId | undefined;
  languages?: ProjectLanguageSettings | undefined;
}>;

type SaveTemporaryProjectResponse = SettingsSnapshotPayload & ProjectSnapshotPayload;

/** 拼接路径片段并沿用输入目录的分隔符风格。 */
function join_path(directory_path: string, file_name: string): string {
  if (directory_path === "") {
    return file_name;
  }
  const path_separator = directory_path.includes("\\") ? "\\" : "/";
  const normalized_directory = directory_path.replace(/[\\/]+$/u, "");
  return `${normalized_directory}${path_separator}${file_name}`;
}

/** 确保输出路径以 `.lg` 结尾。 */
function ensure_project_extension(target_path: string): string {
  return target_path.toLowerCase().endsWith(PROJECT_FILE_EXTENSION)
    ? target_path
    : `${target_path}${PROJECT_FILE_EXTENSION}`;
}

/** 从显式名称、素材锚点或本地时间戳推导默认 `.lg` 文件名。 */
export function build_temporary_project_default_file_name(args: {
  custom_name?: string | undefined;
  anchor_path?: string | undefined;
  now?: Date | undefined;
}): string {
  const custom_name = args.custom_name?.trim() ?? "";
  if (custom_name !== "") {
    return ensure_project_extension(custom_name);
  }

  const anchor_path = args.anchor_path?.trim() ?? "";
  if (anchor_path !== "") {
    const file_name = extract_file_name(anchor_path);
    const has_extension = file_name.lastIndexOf(".") > 0;
    const base_name = (has_extension ? file_name.replace(/\.[^.]+$/u, "") : file_name).trim();
    if (base_name !== "" && is_portable_file_name(base_name)) {
      return `${base_name}${PROJECT_FILE_EXTENSION}`;
    }
  }

  const timestamp = format_local_timestamp((args.now ?? new Date()).toISOString()) ?? "project";
  return `lg_project_${timestamp.replace(/[-:]/gu, "").replace(" ", "_")}${PROJECT_FILE_EXTENSION}`;
}

/**
 * 按当前保存模式解析未命名临时工程的正式 `.lg` 目标路径；用户取消路径选择时返回 null。
 */
export async function resolve_temporary_project_save_path(
  options: ResolveTemporaryProjectSavePathOptions,
): Promise<string | null> {
  const first_anchor = options.anchor_paths?.find((item) => item.trim() !== "");
  const default_file_name = build_temporary_project_default_file_name({
    custom_name: options.custom_name,
    anchor_path: first_anchor,
  });
  const save_mode = options.settings_snapshot.project_save_mode;

  if (save_mode === "SOURCE" && first_anchor !== undefined) {
    const parent_dir = extract_parent_dir(first_anchor);
    if (parent_dir !== "") {
      return join_path(parent_dir, default_file_name);
    }
  }

  if (save_mode === "MANUAL" || save_mode === "SOURCE") {
    const result = await window.desktopApp.pickProjectSavePath(default_file_name);
    const selected_path = result.paths[0] ?? null;
    if (result.canceled || selected_path === null || selected_path.trim() === "") {
      return null;
    }
    return ensure_project_extension(selected_path.trim());
  }

  let fixed_directory = options.settings_snapshot.project_fixed_path.trim();
  if (fixed_directory === "") {
    const result = await window.desktopApp.pickDirectory();
    const selected_path = result.paths[0] ?? null;
    if (result.canceled || selected_path === null || selected_path.trim() === "") {
      return null;
    }
    fixed_directory = selected_path.trim();
    await api_fetch<SettingsSnapshotPayload>("/api/settings/update", {
      project_fixed_path: fixed_directory,
    });
    await options.refresh_settings();
  }

  return join_path(fixed_directory, default_file_name);
}

/** 统一编排空白临时工程创建与按需转正，保证路由与快照状态同步提交。 */
export function useTemporaryProjectActions() {
  const {
    settings_snapshot,
    apply_settings_snapshot,
    apply_project_snapshot,
    refresh_settings,
    refresh_batch_translation,
    set_pending_target_route,
  } = useDesktopState();

  const create_temporary_project = useCallback(
    async (options: CreateTemporaryProjectOptions = {}): Promise<ProjectSnapshot> => {
      const payload = await api_fetch<ProjectSnapshotPayload>(
        "/api/session/project/create-temporary",
        {
          languages: options.languages ?? read_project_language_preference(),
        },
      );
      if (options.target_route !== undefined && options.target_route !== DEFAULT_ROUTE_ID) {
        set_pending_target_route(options.target_route);
      }
      const next_snapshot = apply_project_snapshot(payload);
      await refresh_batch_translation();
      return next_snapshot;
    },
    [apply_project_snapshot, refresh_batch_translation, set_pending_target_route],
  );

  const promote_temporary_project = useCallback(
    async (options: PromoteTemporaryProjectOptions = {}): Promise<ProjectSnapshot | null> => {
      const target_path = await resolve_temporary_project_save_path({
        settings_snapshot,
        refresh_settings,
        anchor_paths: options.anchor_paths,
        custom_name: options.custom_name,
      });
      if (target_path === null) {
        return null;
      }

      const response = await api_fetch<SaveTemporaryProjectResponse>(
        "/api/session/project/save-temporary",
        {
          path: target_path,
          conflict_mode: options.conflict_mode ?? "suffix",
        },
      );
      apply_settings_snapshot(response);
      if (options.keep_route !== undefined && options.keep_route !== DEFAULT_ROUTE_ID) {
        set_pending_target_route(options.keep_route);
      }
      return apply_project_snapshot(response);
    },
    [
      apply_project_snapshot,
      apply_settings_snapshot,
      refresh_settings,
      set_pending_target_route,
      settings_snapshot,
    ],
  );

  return {
    create_temporary_project,
    promote_temporary_project,
  };
}
