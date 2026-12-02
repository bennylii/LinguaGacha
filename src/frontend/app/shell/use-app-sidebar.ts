import { useEffect, useState } from "react";

import type { RouteId } from "@frontend/app/navigation/types";

const SIDEBAR_STORAGE_KEY = "lg-sidebar-collapsed";
const SIDEBAR_EXPAND_QUERY = "(min-width: 1440px)";

type AppSidebarState = {
  route: RouteId; // 已同步路由折叠策略的页面。
  prefers_collapsed: boolean; // 未保存偏好或手动收起为 true，随宽度断点自动切换；手动展开为 false，跨会话保留。
  width_collapsed: boolean; // 宽度规则或本次手动收起决定的基础折叠态。
  route_auto_collapsed: boolean; // 进入 Agent 页时临时折叠，离开页面或手动操作后清除。
};

/** 读取跨会话侧栏折叠偏好；未保存或存储不可用时默认交由宽度规则自动切换。 */
function read_prefers_collapsed(): boolean {
  try {
    return window.localStorage.getItem(SIDEBAR_STORAGE_KEY) !== "false";
  } catch {
    // 窗口偏好丢失可接受，存储不可用时回退自动折叠策略。
    return true;
  }
}

/** 仅记录用户手动切换的侧栏偏好，不把自动折叠覆盖进持久化配置。 */
function write_prefers_collapsed(prefers_collapsed: boolean): void {
  try {
    window.localStorage.setItem(SIDEBAR_STORAGE_KEY, String(prefers_collapsed));
  } catch {
    // 窗口偏好写入失败不影响当前内存态切换。
  }
}

/** 管理侧栏折叠策略：宽窄窗口与 Agent 路由按需自动折叠，手动选择优先并跨会话保留。 */
export function useAppSidebar(selected_route: RouteId): {
  is_sidebar_collapsed: boolean;
  on_open_change: (open: boolean) => void;
} {
  const [width_query] = useState(() => window.matchMedia(SIDEBAR_EXPAND_QUERY));
  const [sidebar, set_sidebar] = useState<AppSidebarState>(() => {
    const prefers_collapsed = read_prefers_collapsed();
    return {
      route: selected_route,
      prefers_collapsed,
      width_collapsed: prefers_collapsed && !width_query.matches,
      route_auto_collapsed: selected_route === "agent",
    };
  });

  // 路由切换时在提交子树前重置 Agent 临时折叠态，避免先按旧布局渲染再闪动。
  if (sidebar.route !== selected_route) {
    set_sidebar({
      ...sidebar,
      route: selected_route,
      route_auto_collapsed: selected_route === "agent",
    });
  }

  useEffect(() => {
    // 仅跨断点时重新判断，让同一宽度区间内的手动选择持续生效。
    function on_width_change(): void {
      const is_wide = width_query.matches;
      set_sidebar((current) =>
        current.prefers_collapsed ? { ...current, width_collapsed: !is_wide } : current,
      );
    }
    width_query.addEventListener("change", on_width_change);
    return () => width_query.removeEventListener("change", on_width_change);
  }, [width_query]);

  /** 手动选择立即接管布局，并作为跨会话偏好持久化。 */
  function on_open_change(open: boolean): void {
    const prefers_collapsed = !open;
    write_prefers_collapsed(prefers_collapsed);
    set_sidebar((current) => ({
      ...current,
      prefers_collapsed,
      width_collapsed: prefers_collapsed,
      route_auto_collapsed: false,
    }));
  }

  return {
    is_sidebar_collapsed: sidebar.width_collapsed || sidebar.route_auto_collapsed,
    on_open_change,
  };
}
