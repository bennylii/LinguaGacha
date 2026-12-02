import { useCallback, useRef, useState } from "react";

import { api_fetch } from "@frontend/app/desktop/desktop-api";
import { push_error_toast } from "@frontend/app/feedback/desktop-toast";
import { useI18n } from "@frontend/app/locale/locale-context";
import type { SettingsSnapshotPayload } from "@frontend/app/state/desktop-state-context";
import { useDesktopState } from "@frontend/app/state/use-desktop-state";

export type ProjectRenameTarget = {
  path: string;
  name: string;
};

export type UseProjectRenameResult = {
  target: ProjectRenameTarget | null;
  submitting: boolean;
  request_rename: (target: ProjectRenameTarget) => void;
  close_rename: () => void;
  submit_rename: (new_name: string) => Promise<void>;
};

/** 统一管理工程改名弹窗状态、提交互斥与失败保留。 */
export function useProjectRename(): UseProjectRenameResult {
  const { t } = useI18n();
  const { apply_settings_snapshot } = useDesktopState();
  const [target, set_target] = useState<ProjectRenameTarget | null>(null);
  const [submitting, set_submitting] = useState(false);
  const running_ref = useRef(false);

  const request_rename = useCallback((next_target: ProjectRenameTarget): void => {
    if (running_ref.current) return;
    set_target(next_target);
  }, []);

  const close_rename = useCallback((): void => {
    if (running_ref.current) return;
    set_target(null);
  }, []);

  const submit_rename = useCallback(
    async (new_name: string): Promise<void> => {
      if (target === null || running_ref.current) return;
      running_ref.current = true;
      set_submitting(true);
      try {
        const response = await api_fetch<SettingsSnapshotPayload>("/api/session/project/rename", {
          path: target.path,
          new_name,
        });
        apply_settings_snapshot(response);
        set_target(null);
      } catch (error) {
        push_error_toast(t("app.feedback.rename_failed"), error);
      } finally {
        running_ref.current = false;
        set_submitting(false);
      }
    },
    [apply_settings_snapshot, t, target],
  );

  return {
    target,
    submitting,
    request_rename,
    close_rename,
    submit_rename,
  };
}
