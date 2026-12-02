import { useCallback, useEffect, useRef, useState } from "react";

import { api_fetch } from "@frontend/app/desktop/desktop-api";
import { push_error_toast } from "@frontend/app/feedback/desktop-toast";
import { useI18n } from "@frontend/app/locale/locale-context";
import { resolve_temporary_project_save_path } from "@frontend/app/project/temporary-project";
import type {
  ProjectSnapshotPayload,
  SettingsSnapshotPayload,
} from "@frontend/app/state/desktop-state-context";
import { useDesktopState } from "@frontend/app/state/use-desktop-state";

export type ProjectRenameTarget = {
  path: string;
  name: string;
};

export type UseProjectRenameOptions = {
  /** 重命名当前已打开工程前先完成离页保存等确认；返回 false 时取消提交。 */
  before_rename_current?: () => Promise<boolean>;
  /** 当前工程存在运行占用时禁用提交，避免弹窗打开期间状态变化后误提交。 */
  is_current_busy?: boolean;
  /** 当前工程改名应用新路径前保留当前路由，避免会话重挂跳回默认页。 */
  keep_route?: () => void;
};

export type UseProjectRenameResult = {
  target: ProjectRenameTarget | null;
  target_temporary: boolean;
  submitting: boolean;
  confirm_disabled: boolean;
  request_rename: (target: ProjectRenameTarget) => void;
  close_rename: () => void;
  submit_rename: (new_name: string) => Promise<void>;
};

type RenameProjectResponse = SettingsSnapshotPayload & ProjectSnapshotPayload;

/** 统一管理工程改名弹窗状态、提交互斥、当前工程重载与失败恢复。 */
export function useProjectRename(options: UseProjectRenameOptions = {}): UseProjectRenameResult {
  const { t } = useI18n();
  const {
    project_snapshot,
    settings_snapshot,
    apply_settings_snapshot,
    apply_project_snapshot,
    refresh_project_snapshot,
    refresh_settings,
  } = useDesktopState();
  const [target, set_target] = useState<ProjectRenameTarget | null>(null);
  const [submitting, set_submitting] = useState(false);
  const running_ref = useRef(false);
  const opened_as_current_ref = useRef(false);
  const before_rename_current_ref = useRef(options.before_rename_current);
  before_rename_current_ref.current = options.before_rename_current;
  const keep_route_ref = useRef(options.keep_route);
  keep_route_ref.current = options.keep_route;

  const is_target_current =
    target !== null && project_snapshot.loaded && target.path === project_snapshot.path;
  const target_temporary = is_target_current && project_snapshot.temporary;
  const confirm_disabled = is_target_current && options.is_current_busy === true;

  // 针对当前工程打开的改名弹窗，在会话切换或卸载后自动关闭，避免继续提交旧路径。
  useEffect(() => {
    if (target === null || running_ref.current || !opened_as_current_ref.current) return;
    if (!project_snapshot.loaded || project_snapshot.path !== target.path) {
      opened_as_current_ref.current = false;
      set_target(null);
    }
  }, [project_snapshot.loaded, project_snapshot.path, target]);

  const request_rename = useCallback(
    (next_target: ProjectRenameTarget): void => {
      if (running_ref.current) return;
      opened_as_current_ref.current =
        project_snapshot.loaded && next_target.path === project_snapshot.path;
      set_target(next_target);
    },
    [project_snapshot.loaded, project_snapshot.path],
  );

  const close_rename = useCallback((): void => {
    if (running_ref.current) return;
    opened_as_current_ref.current = false;
    set_target(null);
  }, []);

  const submit_rename = useCallback(
    async (new_name: string): Promise<void> => {
      if (target === null || running_ref.current) return;
      const renaming_current = project_snapshot.loaded && target.path === project_snapshot.path;
      if (renaming_current && options.is_current_busy === true) return;
      const promoting_temporary = renaming_current && project_snapshot.temporary;

      running_ref.current = true;
      set_submitting(true);
      try {
        if (renaming_current && before_rename_current_ref.current !== undefined) {
          const can_continue = await before_rename_current_ref.current();
          if (!can_continue) return;
        }
        let response: RenameProjectResponse;
        if (promoting_temporary) {
          const target_path = await resolve_temporary_project_save_path({
            settings_snapshot,
            refresh_settings,
            custom_name: new_name,
          });
          if (target_path === null) return;
          response = await api_fetch<RenameProjectResponse>("/api/session/project/save-temporary", {
            path: target_path,
            conflict_mode: "fail",
          });
        } else {
          response = await api_fetch<RenameProjectResponse>("/api/session/project/rename", {
            path: target.path,
            new_name,
          });
        }
        apply_settings_snapshot(response);
        if (response.project !== undefined) {
          const next_path = typeof response.project.path === "string" ? response.project.path : "";
          if (next_path !== "" && next_path !== project_snapshot.path) {
            keep_route_ref.current?.();
          }
          apply_project_snapshot(response);
        }
        opened_as_current_ref.current = false;
        set_target(null);
      } catch (error) {
        push_error_toast(t("app.feedback.rename_failed"), error);
        if (renaming_current) {
          // 文件落盘后重挂失败时后端会卸载当前会话，主动补读确保前端与磁盘事实对齐。
          const [snapshot_result] = await Promise.allSettled([
            refresh_project_snapshot(),
            refresh_settings(),
          ]);
          if (
            snapshot_result.status === "fulfilled" &&
            (!snapshot_result.value.loaded || snapshot_result.value.path !== target.path)
          ) {
            opened_as_current_ref.current = false;
            set_target(null);
          }
        }
      } finally {
        running_ref.current = false;
        set_submitting(false);
      }
    },
    [
      apply_project_snapshot,
      apply_settings_snapshot,
      options.is_current_busy,
      project_snapshot.loaded,
      project_snapshot.path,
      project_snapshot.temporary,
      refresh_project_snapshot,
      refresh_settings,
      settings_snapshot,
      t,
      target,
    ],
  );

  return {
    target,
    target_temporary,
    submitting,
    confirm_disabled,
    request_rename,
    close_rename,
    submit_rename,
  };
}
