export const zh_cn_agent_runtime = {
  message: {
    continue: "继续",
  },
  proofreading: {
    confirm: "仅对下列条目启用本次会话的校对自动继续？",
    decline: "不启用",
    enable: "确认这些条目并启用",
    coverage: "校对覆盖：{covered}/{total}，其中 {unresolved} 条未决。覆盖不代表报告已交付。",
    stopped: "校对续跑已停止：{reason}。覆盖：{covered}/{total}，其中 {unresolved} 条未决。",
    reason: {
      declined: "未获确认或已取消",
      drift: "条目已变化或无法核对",
      receipt: "写入回执或同步异常",
      write_blocked: "写入未获批准或未通过检查",
      no_progress: "本轮没有新增已结算条目",
    },
  },
} as const;
