import type { JSX } from "react";
import { build_translation_task_summary_display } from "@frontend/features/batch-translation/batch-translation-display";
import { BrushCleaning, FileInput, FilePlus2, SquarePower, Trash2 } from "lucide-react";

import { useActionShortcut } from "@frontend/widgets/interactions/use-action-shortcut";
import type { BatchTranslationTask } from "@frontend/app/session/batch-translation/use-batch-translation-task";
import { useI18n } from "@frontend/app/locale/locale-context";

import type { ProjectTranslationStats } from "@shared/project-translation-stats";
import { WorkbenchTranslationMenu } from "@frontend/pages/workbench-page/components/workbench-translation-menu";
import { BatchTranslationSummary } from "@frontend/features/batch-translation/batch-translation-summary";
import { useModelSelection } from "@frontend/features/model-selection/use-model-selection";
import { Spinner } from "@frontend/shadcn/spinner";
import { Tooltip, TooltipContent, TooltipTarget, TooltipTrigger } from "@frontend/shadcn/tooltip";
import { AppButton } from "@frontend/widgets/app-button";
import {
  CommandBar,
  CommandBarGroup,
  CommandBarSeparator,
} from "@frontend/widgets/command-bar/command-bar";
import { get_shortcut_aria_keys } from "@frontend/widgets/interactions/keyboard-shortcuts";
import { ShortcutKbd } from "@frontend/widgets/interactions/shortcut-kbd";

type WorkbenchCommandBarProps = {
  batch_translation_task: BatchTranslationTask;
  translation_stats: ProjectTranslationStats | null;
  can_edit_files: boolean;
  can_delete_selected_files: boolean;
  can_generate_translation: boolean;
  can_close_project: boolean;
  on_add_file: () => void;
  on_delete_selected: () => void;
  on_generate_translation: () => void;
  on_close_project: () => void;
};

/** 组合文件操作与批量翻译入口，任务状态和动作由会话层提供。 */
export function WorkbenchCommandBar(props: WorkbenchCommandBarProps): JSX.Element {
  const { t } = useI18n();
  const model_selection = useModelSelection();
  const { batch_translation_task } = props;
  const { translation_task_metrics, task_confirm_state, translation_action_blocked } =
    batch_translation_task;
  const reset_submitting =
    task_confirm_state?.kind === "reset-all" && task_confirm_state.submitting;
  const reset_failed_submitting =
    task_confirm_state?.kind === "reset-failed" && task_confirm_state.submitting;
  const summary = build_translation_task_summary_display(translation_task_metrics, t);

  useActionShortcut({
    action: "create",
    enabled: props.can_edit_files,
    on_trigger: props.on_add_file,
  });
  useActionShortcut({
    action: "delete",
    enabled: props.can_delete_selected_files,
    on_trigger: props.on_delete_selected,
  });

  return (
    <CommandBar
      className="workbench-page__task-command-bar"
      actions={
        <>
          <CommandBarGroup>
            <WorkbenchTranslationMenu
              active={translation_task_metrics.active}
              workbench_stats={props.translation_stats}
              disabled={translation_action_blocked}
              reset_failed_submitting={reset_failed_submitting}
              model_selection={model_selection}
              on_start_or_continue={batch_translation_task.request_start_or_continue_translation}
              on_request_reset_failed={() =>
                batch_translation_task.request_task_action_confirmation("reset-failed")
              }
            />
          </CommandBarGroup>
          <CommandBarSeparator />
          <Tooltip>
            <TooltipTrigger
              render={
                <TooltipTarget>
                  <AppButton
                    variant="ghost"
                    size="toolbar"
                    disabled={translation_task_metrics.active || translation_action_blocked}
                    onClick={() =>
                      batch_translation_task.request_task_action_confirmation("reset-all")
                    }
                  >
                    {reset_submitting ? (
                      <Spinner data-icon="inline-start" />
                    ) : (
                      <BrushCleaning data-icon="inline-start" />
                    )}
                    {t("app.action.reset")}
                  </AppButton>
                </TooltipTarget>
              }
            />
            <TooltipContent>{t("workbench_page.action.reset_all_tooltip")}</TooltipContent>
          </Tooltip>
          <CommandBarSeparator />
          <AppButton
            variant="ghost"
            size="toolbar"
            disabled={!props.can_edit_files}
            aria-keyshortcuts={get_shortcut_aria_keys("create")}
            onClick={props.on_add_file}
          >
            <FilePlus2 data-icon="inline-start" />
            {t("workbench_page.action.add_file")}
            <ShortcutKbd action="create" />
          </AppButton>
          <AppButton
            variant="ghost"
            size="toolbar"
            disabled={!props.can_delete_selected_files}
            aria-keyshortcuts={get_shortcut_aria_keys("delete")}
            onClick={props.on_delete_selected}
          >
            <Trash2 data-icon="inline-start" />
            {t("app.action.delete")}
            <ShortcutKbd action="delete" />
          </AppButton>
          <CommandBarSeparator />
          <AppButton
            variant="ghost"
            size="toolbar"
            disabled={!props.can_generate_translation}
            onClick={props.on_generate_translation}
          >
            <FileInput data-icon="inline-start" />
            {t("app.translation_generation.action")}
          </AppButton>
          <CommandBarSeparator />
          <AppButton
            variant="ghost"
            size="toolbar"
            disabled={!props.can_close_project}
            onClick={props.on_close_project}
          >
            <SquarePower data-icon="inline-start" />
            {t("workbench_page.action.close_project")}
          </AppButton>
        </>
      }
      hint={
        <BatchTranslationSummary
          variant="capsule"
          open_tooltip_on_start={true}
          display={summary}
          completion_percent={props.translation_stats?.completion_percent ?? null}
          on_open={batch_translation_task.open_translation_detail_sheet}
        />
      }
    />
  );
}
