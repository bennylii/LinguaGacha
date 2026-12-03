import { act, type JSX } from "react";
import { createRoot } from "react-dom/client";
import { expect, it } from "vitest";
import {
  apply_antigravity_auth_snapshot,
  apply_model_auth_snapshot,
  reset_model_auth_for_tests,
  useAntigravityAuthSnapshot,
  useModelAuthSnapshot,
} from "./model-auth-store";

it("账户快照拒绝迟到修订，支持补读和新后端实例", async () => {
  const container = document.createElement("div");
  const root = createRoot(container);
  /** 从公开订阅观察最终状态，验证 HTTP 与 SSE 共用的修订边界。 */
  function Probe(): JSX.Element {
    const snapshot = useModelAuthSnapshot();
    return <span>{snapshot?.connected ? "connected" : "disconnected"}</span>;
  }
  try {
    await act(async () => root.render(<Probe />));
    const snapshot = { instance_id: "current", revision: 2, login: null, connected: true };
    await act(async () => {
      apply_model_auth_snapshot(snapshot);
    });
    await act(async () => {
      expect(apply_model_auth_snapshot({ ...snapshot, revision: 1, connected: false })).toBe(false);
    });
    expect(container.textContent).toBe("connected");
    // CLI 可以更新文件，同一后端补读时 revision 相同也应接收最新连接事实。
    await act(async () => {
      apply_model_auth_snapshot({ ...snapshot, connected: false });
    });
    expect(container.textContent).toBe("disconnected");
    await act(async () => {
      apply_model_auth_snapshot({ instance_id: "next", revision: 0, login: null, connected: true });
    });
    expect(container.textContent).toBe("connected");
  } finally {
    await act(async () => root.unmount());
    reset_model_auth_for_tests();
  }
});

it("Antigravity 快照按修订单调更新并支持按需订阅", async () => {
  const container = document.createElement("div");
  const root = createRoot(container);
  let renders = 0;
  function Probe(props: { enabled: boolean }): JSX.Element {
    renders += 1;
    const snapshot = useAntigravityAuthSnapshot(props.enabled);
    return <span>{snapshot?.status ?? "none"}</span>;
  }
  try {
    await act(async () => root.render(<Probe enabled={false} />));
    const initial_renders = renders;
    await act(async () => {
      expect(
        apply_antigravity_auth_snapshot({
          instance_id: "acp-1",
          revision: 1,
          status: "disconnected",
        }),
      ).toBe(true);
    });
    expect(container.textContent).toBe("none");
    expect(renders).toBe(initial_renders);

    await act(async () => root.render(<Probe enabled={true} />));
    expect(container.textContent).toBe("disconnected");

    await act(async () => {
      expect(
        apply_antigravity_auth_snapshot({
          instance_id: "acp-1",
          revision: 1,
          status: "connected",
        }),
      ).toBe(false);
      expect(
        apply_antigravity_auth_snapshot({
          instance_id: "acp-1",
          revision: 0,
          status: "connected",
        }),
      ).toBe(false);
    });
    expect(container.textContent).toBe("disconnected");

    await act(async () => {
      expect(
        apply_antigravity_auth_snapshot({
          instance_id: "acp-1",
          revision: 2,
          status: "connected",
        }),
      ).toBe(true);
    });
    expect(container.textContent).toBe("connected");
  } finally {
    await act(async () => root.unmount());
    reset_model_auth_for_tests();
  }
});
