import { type JSX, useRef, useState } from "react";

import { push_toast } from "@frontend/app/feedback/desktop-toast";
import { useI18n } from "@frontend/app/locale/locale-context";
import {
  InputGroup,
  InputGroupAddon,
  InputGroupInput,
  InputGroupText,
} from "@frontend/shadcn/input-group";
import { AppPageDialog } from "@frontend/widgets/app-page-dialog";
import { PROJECT_FILE_EXTENSION } from "@shared/project/project-file";
import { is_portable_file_name } from "@shared/utils/file-name";

export type ProjectRenameDialogProps = {
  name: string;
  temporary?: boolean | undefined;
  submitting: boolean;
  confirm_disabled?: boolean | undefined;
  on_close: () => void;
  on_submit: (new_name: string) => Promise<void>;
};

/** 工程改名只编辑主干，扩展名固定由工程格式决定。 */
export function ProjectRenameDialog(props: ProjectRenameDialogProps): JSX.Element {
  const { t } = useI18n();
  const title = t("app.project_switcher.rename");
  const input_ref = useRef<HTMLInputElement>(null);
  const original_name = props.name.toLowerCase().endsWith(PROJECT_FILE_EXTENSION)
    ? props.name.slice(0, -PROJECT_FILE_EXTENSION.length)
    : props.name;
  const [name, set_name] = useState(props.temporary === true ? "" : original_name);

  /** 原样确认直接关闭，允许保留旧工程已有的名称；未命名临时工程必须输入有效主干。 */
  function submit(): void | Promise<void> {
    if (props.confirm_disabled === true) {
      return;
    }
    const trimmed = name.trim();
    if (props.temporary !== true && (name === original_name || trimmed === original_name)) {
      props.on_close();
      return;
    }
    if (trimmed === "" || !is_portable_file_name(trimmed)) {
      push_toast("warning", t("app.feedback.invalid_file_name"));
      return;
    }
    return props.on_submit(trimmed);
  }

  return (
    <AppPageDialog
      open
      title={title}
      initialFocus={input_ref}
      size="sm"
      submitting={props.submitting}
      onClose={props.on_close}
      primaryAction={{
        label: t("app.action.confirm"),
        shortcut: "submit",
        disabled: props.confirm_disabled === true,
        onSelect: submit,
      }}
    >
      <InputGroup>
        <InputGroupInput
          aria-label={title}
          ref={input_ref}
          value={name}
          disabled={props.submitting}
          onFocus={(event) => event.currentTarget.select()}
          onChange={(event) => set_name(event.target.value)}
        />
        <InputGroupAddon align="inline-end">
          <InputGroupText>{PROJECT_FILE_EXTENSION}</InputGroupText>
        </InputGroupAddon>
      </InputGroup>
    </AppPageDialog>
  );
}
