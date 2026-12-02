import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EditorView } from "@codemirror/view";
import { LocaleProvider } from "@frontend/app/locale/locale-provider";
import { AppearanceContext } from "@frontend/app/appearance/appearance-context";
import { PageLeaveProvider } from "@frontend/app/navigation/page-leave-provider";
import { TooltipProvider } from "@frontend/shadcn/tooltip";
import { DesktopApiError } from "@frontend/app/desktop/desktop-api";
import { create_text_resolver } from "@shared/i18n";
import { PROJECT_KNOWLEDGE_DOCUMENT, type KnowledgeFile } from "@shared/project-knowledge";
import { DOCUMENT_AUTOSAVE_DELAY_MS } from "./use-autosave-document";
import { ProjectKnowledgeEditor } from "./project-knowledge";

const t = create_text_resolver("zh-CN");
const mocks = vi.hoisted(() => ({
  api: vi.fn(),
  commit: vi.fn(),
  owner: null as "agent" | null,
}));
vi.mock("@frontend/app/desktop/desktop-api", async (original) => ({
  ...(await original<typeof import("@frontend/app/desktop/desktop-api")>()),
  api_fetch: mocks.api,
}));
vi.mock("@frontend/app/state/use-desktop-state", () => ({
  useRuntimeSnapshot: () => ({ owner: mocks.owner }),
  useDesktopState: () => ({ commit_project_write: mocks.commit }),
}));

describe("工程知识编辑", () => {
  let root: Root;
  let container: HTMLDivElement;
  let stored: KnowledgeFile;
  const back = vi.fn();

  beforeEach(async () => {
    mocks.owner = null;
    mocks.api.mockReset();
    mocks.commit.mockReset();
    back.mockReset();
    stored = { text: "# 工程知识\n\n初始约定\n", fp: "fp-1" };
    mocks.commit.mockImplementation(async ({ run }: { run: () => Promise<unknown> }) => ({
      payload: await run(),
    }));
    mocks.api.mockImplementation(
      async (url: string, request: { fp?: string; text?: string | null }) => {
        if (url === "/api/project/knowledge/read") return { ...stored };
        if (url === "/api/project/knowledge/save") {
          if (request.fp !== stored.fp) {
            throw new DesktopApiError({ code: "data.revision_conflict" });
          }
          const next_text = request.text === null ? "# 工程知识\n\n## 决策与约定\n" : request.text!;
          stored = { text: next_text, fp: `fp-${Number(stored.fp.split("-")[1]) + 1}` };
          return { accepted: true, changes: [], document: { ...stored } };
        }
        throw new Error(`Unexpected url: ${url}`);
      },
    );
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await render();
    vi.useFakeTimers();
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.useRealTimers();
  });

  function status() {
    return container.querySelector(".document-editor__status-label")?.textContent;
  }

  function editor_view() {
    return EditorView.findFromDOM(container.querySelector(".cm-content")!)!;
  }

  async function replace_editor_text(text: string) {
    const view = editor_view();
    await act(async () => {
      view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: text } });
    });
  }

  async function render() {
    await act(async () =>
      root.render(
        <LocaleProvider locale="zh-CN">
          <AppearanceContext
            value={{
              resolved_theme: "light",
              theme_preference: "light",
              font_preference: "system",
              font_size_preference: "normal",
              set_font_size_preference: () => {},
              set_theme_preference: () => {},
              set_font_preference: () => {},
            }}
          >
            <TooltipProvider>
              <PageLeaveProvider>
                <ProjectKnowledgeEditor on_back={back} />
              </PageLeaveProvider>
            </TooltipProvider>
          </AppearanceContext>
        </LocaleProvider>,
      ),
    );
  }

  it("读取工程知识后编辑并自动保存，返回时直接放行", async () => {
    expect(container.textContent).toContain(PROJECT_KNOWLEDGE_DOCUMENT);
    expect(editor_view().state.doc.toString()).toBe(stored.text);
    expect(status()).toBe(t("knowledge_page.editor.saved"));

    await replace_editor_text("# 工程知识\n\n新增术语规则\n");
    expect(status()).toBe(t("knowledge_page.editor.modified"));

    await act(async () => {
      await vi.advanceTimersByTimeAsync(DOCUMENT_AUTOSAVE_DELAY_MS);
    });
    expect(mocks.api).toHaveBeenCalledWith("/api/project/knowledge/save", {
      fp: "fp-1",
      text: "# 工程知识\n\n新增术语规则\n",
    });
    expect(status()).toBe(t("knowledge_page.editor.saved"));
    expect(stored.fp).toBe("fp-2");
  });

  it("保存遇到外部指纹冲突时支持放弃草稿和强制覆盖", async () => {
    await replace_editor_text("# 本地草稿\n");
    // 模拟外部（如 AGENT）更新了工程知识指纹
    stored = { text: "# 外部更新\n", fp: "fp-9" };

    await act(async () => {
      await vi.advanceTimersByTimeAsync(DOCUMENT_AUTOSAVE_DELAY_MS);
    });
    expect(status()).toBe(t("knowledge_page.editor.conflict"));

    const overwrite_btn = [...container.querySelectorAll("button")].find(
      (btn) => btn.textContent === t("knowledge_page.editor.overwrite"),
    )!;
    await act(async () => overwrite_btn.click());
    expect(status()).toBe(t("knowledge_page.editor.saved"));
    expect(stored.text).toBe("# 本地草稿\n");

    // 再次制造冲突后验证放弃草稿恢复为最新正文
    await replace_editor_text("# 将放弃的草稿\n");
    stored = { text: "# 最新远端正文\n", fp: "fp-20" };
    await act(async () => {
      await vi.advanceTimersByTimeAsync(DOCUMENT_AUTOSAVE_DELAY_MS);
    });
    expect(status()).toBe(t("knowledge_page.editor.conflict"));

    const discard_btn = [...container.querySelectorAll("button")].find(
      (btn) => btn.textContent === t("knowledge_page.editor.discard"),
    )!;
    await act(async () => discard_btn.click());
    expect(status()).toBe(t("knowledge_page.editor.saved"));
    expect(editor_view().state.doc.toString()).toBe("# 最新远端正文\n");
  });

  it("点击重置并确认后提交 text: null 恢复默认模板", async () => {
    const reset_trigger = container.querySelector<HTMLButtonElement>(
      `button[aria-label="${t("knowledge_page.editor.reset")}"]`,
    )!;
    await act(async () => reset_trigger.click());

    const confirm_btn = [
      ...document.querySelectorAll<HTMLButtonElement>('[role="alertdialog"] button'),
    ].find((btn) => btn.textContent?.startsWith(t("app.action.confirm")))!;
    await act(async () => confirm_btn.click());

    expect(mocks.api).toHaveBeenCalledWith("/api/project/knowledge/save", {
      fp: "fp-1",
      text: null,
    });
    expect(editor_view().state.doc.toString()).toBe("# 工程知识\n\n## 决策与约定\n");
    expect(status()).toBe(t("knowledge_page.editor.saved"));
  });
});
