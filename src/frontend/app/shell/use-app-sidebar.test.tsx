import { act, StrictMode, type JSX } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { RouteId } from "@frontend/app/navigation/types";
import { useAppSidebar } from "./use-app-sidebar";

const SIDEBAR_STORAGE_KEY = "lg-sidebar-collapsed";

/** 通过 Hook 的公开状态和回调观察侧栏折叠策略。 */
function Shell({ route }: { route: RouteId }): JSX.Element {
  const { is_sidebar_collapsed, on_open_change } = useAppSidebar(route);
  return (
    <button
      aria-expanded={!is_sidebar_collapsed}
      onClick={() => on_open_change(is_sidebar_collapsed)}
    >
      切换侧栏
    </button>
  );
}

describe("应用侧栏策略", () => {
  let container: HTMLDivElement;
  let root: Root;
  let is_wide: boolean;
  let query: MediaQueryList;

  beforeEach(() => {
    is_wide = false;
    query = Object.assign(new EventTarget(), { media: "(min-width: 1440px)" }) as MediaQueryList;
    Object.defineProperty(query, "matches", { get: () => is_wide });
    vi.spyOn(window, "matchMedia").mockImplementation(() => query);
    window.localStorage.removeItem(SIDEBAR_STORAGE_KEY);
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.restoreAllMocks();
    window.localStorage.removeItem(SIDEBAR_STORAGE_KEY);
  });

  /** 模拟媒体查询只在跨断点时通知，区间内调整不发送事件。 */
  async function resize(next_is_wide: boolean): Promise<void> {
    const previous_is_wide = is_wide;
    is_wide = next_is_wide;
    await act(async () => {
      if (previous_is_wide !== is_wide) query.dispatchEvent(new Event("change"));
    });
  }

  /** 复用壳层实例，验证实际页面变化与同页重渲染。 */
  async function navigate(route: RouteId): Promise<void> {
    await act(async () =>
      root.render(
        <StrictMode>
          <Shell route={route} />
        </StrictMode>,
      ),
    );
  }

  /** 夹具始终提供一个侧栏切换按钮。 */
  function toggle_button(): HTMLButtonElement {
    return container.querySelector("button")!;
  }

  it.each([false, true])("未保存偏好时按宽区间 %s 初始化且不写入偏好", async (initial_is_wide) => {
    is_wide = initial_is_wide;
    await navigate("project-home");
    expect(toggle_button().getAttribute("aria-expanded")).toBe(String(initial_is_wide));
    expect(window.localStorage.getItem(SIDEBAR_STORAGE_KEY)).toBeNull();
  });

  it("手动展开跨会话与跨断点保留，再收起后恢复自动切换", async () => {
    await navigate("workbench");
    await act(async () => toggle_button().click());
    expect(toggle_button().getAttribute("aria-expanded")).toBe("true");
    expect(window.localStorage.getItem(SIDEBAR_STORAGE_KEY)).toBe("false");

    await resize(true);
    await resize(false);
    expect(toggle_button().getAttribute("aria-expanded")).toBe("true");

    await act(async () => root.render(null));
    await navigate("workbench");
    expect(toggle_button().getAttribute("aria-expanded")).toBe("true");

    await act(async () => toggle_button().click());
    expect(toggle_button().getAttribute("aria-expanded")).toBe("false");
    expect(window.localStorage.getItem(SIDEBAR_STORAGE_KEY)).toBe("true");

    await resize(true);
    expect(toggle_button().getAttribute("aria-expanded")).toBe("true");
    await resize(false);
    expect(toggle_button().getAttribute("aria-expanded")).toBe("false");
  });

  it("折叠偏好在启动与跨断点时自动切换，手动收起立即生效", async () => {
    window.localStorage.setItem(SIDEBAR_STORAGE_KEY, "true");
    is_wide = true;
    await navigate("workbench");
    expect(toggle_button().getAttribute("aria-expanded")).toBe("true");

    await act(async () => toggle_button().click());
    expect(toggle_button().getAttribute("aria-expanded")).toBe("false");
    await resize(true);
    expect(toggle_button().getAttribute("aria-expanded")).toBe("false");
    await resize(false);
    await resize(true);
    expect(toggle_button().getAttribute("aria-expanded")).toBe("true");
    await resize(false);
    expect(toggle_button().getAttribute("aria-expanded")).toBe("false");
    expect(window.localStorage.getItem(SIDEBAR_STORAGE_KEY)).toBe("true");
  });

  it("宽屏进入 Agent 临时折叠且不改写偏好，离开后恢复，手动展开在同页重渲染保留", async () => {
    is_wide = true;
    await navigate("workbench");
    expect(toggle_button().getAttribute("aria-expanded")).toBe("true");
    expect(window.localStorage.getItem(SIDEBAR_STORAGE_KEY)).toBeNull();

    await navigate("agent");
    expect(toggle_button().getAttribute("aria-expanded")).toBe("false");
    expect(window.localStorage.getItem(SIDEBAR_STORAGE_KEY)).toBeNull();

    await navigate("proofreading");
    expect(toggle_button().getAttribute("aria-expanded")).toBe("true");
    expect(window.localStorage.getItem(SIDEBAR_STORAGE_KEY)).toBeNull();

    await navigate("agent");
    expect(toggle_button().getAttribute("aria-expanded")).toBe("false");
    await act(async () => toggle_button().click());
    expect(toggle_button().getAttribute("aria-expanded")).toBe("true");
    expect(window.localStorage.getItem(SIDEBAR_STORAGE_KEY)).toBe("false");

    await navigate("agent");
    expect(toggle_button().getAttribute("aria-expanded")).toBe("true");

    await navigate("workbench");
    expect(toggle_button().getAttribute("aria-expanded")).toBe("true");
    await navigate("agent");
    expect(toggle_button().getAttribute("aria-expanded")).toBe("false");
    expect(window.localStorage.getItem(SIDEBAR_STORAGE_KEY)).toBe("false");
  });

  it("卸载后移除宽度监听", async () => {
    await navigate("project-home");
    const remove_listener = vi.spyOn(query, "removeEventListener");
    await act(async () => root.render(null));
    expect(remove_listener).toHaveBeenCalledExactlyOnceWith("change", expect.any(Function));
  });

  it("存储不可用时初始化与手动切换仍可正常工作", async () => {
    vi.spyOn(window, "localStorage", "get").mockImplementation(() => {
      throw new Error("storage unavailable");
    });
    is_wide = true;
    await navigate("workbench");
    expect(toggle_button().getAttribute("aria-expanded")).toBe("true");

    await act(async () => toggle_button().click());
    expect(toggle_button().getAttribute("aria-expanded")).toBe("false");
  });
});
