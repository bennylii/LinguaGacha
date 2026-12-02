import { expect, it, vi } from "vitest";
import { uploaded_file } from "../../../../test/agent-upload-fixture";
import { AgentInputDraft } from "./agent-input-draft";
const upload = vi.hoisted(() => vi.fn());
vi.mock("@frontend/app/desktop/desktop-api", () => ({ api_upload: upload }));

it("组件退订后上传继续，正文和混排顺序保留", async () => {
  const pending = Promise.withResolvers<ReturnType<typeof uploaded_file>>();
  upload.mockReturnValueOnce(pending.promise);
  const draft = new AgentInputDraft();
  const unsubscribe = draft.subscribe(vi.fn());
  draft.append([new File(["text"], "notes.txt")]);
  draft.write({
    text: "正在输入",
    attachments: [
      ...draft.read().attachments,
      { kind: "response_annotation", selectedText: "引用", comment: "" },
    ],
  });
  unsubscribe();
  pending.resolve(uploaded_file("notes", null));
  await vi.waitFor(() =>
    expect(draft.read()).toEqual({
      text: "正在输入",
      attachments: [
        uploaded_file("notes", null),
        { kind: "response_annotation", selectedText: "引用", comment: "" },
      ],
    }),
  );
});

it("失败项原位重试，移除或清空后迟到结果不会回填", async () => {
  upload.mockRejectedValueOnce(new Error("offline"));
  const draft = new AgentInputDraft();
  draft.append([new File([], "empty.bin")]);
  await vi.waitFor(() => expect(draft.read().attachments[0]).toMatchObject({ status: "failed" }));
  const item = draft.read().attachments[0]!;
  if (item.kind !== "upload") throw new Error("missing upload");
  const pending = Promise.withResolvers<ReturnType<typeof uploaded_file>>();
  upload.mockReturnValueOnce(pending.promise);
  draft.retry(item.id);
  await Promise.resolve();
  const signal = upload.mock.calls.at(-1)![2] as AbortSignal;
  draft.clear();
  expect(signal.aborted).toBe(true);
  pending.resolve(uploaded_file("late"));
  await Promise.resolve();
  await Promise.resolve();
  expect(draft.read().attachments).toEqual([]);
});

it("记录已上传附件的本机路径锚点，并随复制、删除和清空同步维护", async () => {
  const original_desktop_app = window.desktopApp;
  Object.defineProperty(window, "desktopApp", {
    configurable: true,
    writable: true,
    value: {
      getPathForFile: (file: File) => `E:/source/${file.name}`,
    },
  });
  try {
    const attachment = uploaded_file("chapter1", null);
    upload.mockResolvedValueOnce(attachment);
    const draft = new AgentInputDraft();
    draft.append([new File(["hello"], "chapter1.txt")]);
    await vi.waitFor(() => expect(draft.read().attachments).toEqual([attachment]));
    expect(draft.read_source_path(attachment.uploadId)).toBe("E:/source/chapter1.txt");

    const copied = new AgentInputDraft();
    draft.copy_to(copied);
    expect(copied.read_source_path(attachment.uploadId)).toBe("E:/source/chapter1.txt");

    draft.write({ text: "", attachments: [] });
    expect(draft.read_source_path(attachment.uploadId)).toBeNull();
    copied.clear();
    expect(copied.read_source_path(attachment.uploadId)).toBeNull();
  } finally {
    Object.defineProperty(window, "desktopApp", {
      configurable: true,
      writable: true,
      value: original_desktop_app,
    });
  }
});
