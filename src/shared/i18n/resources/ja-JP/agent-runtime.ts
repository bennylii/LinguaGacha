import type { zh_cn_agent_runtime } from "../zh-CN/agent-runtime";
import type { LocaleMessageSchema } from "../../types";
export const ja_jp_agent_runtime = {
  message: {
    continue: "続ける",
  },
  proofreading: {
    confirm: "このセッションで、一覧の項目に限り校正を自動で続けますか？",
    decline: "有効にしない",
    enable: "これらの項目を確認して有効にする",
    coverage:
      "校正状況：{covered}/{total} 件（未解決 {unresolved} 件）。レポートの提出状況とは異なります。",
    stopped:
      "校正の自動継続を停止しました：{reason}。校正状況：{covered}/{total} 件（未解決 {unresolved} 件）。",
    reason: {
      declined: "未確認またはキャンセル済み",
      drift: "項目が変更されたか、確認できませんでした",
      receipt: "書き込みの確認または同期に失敗しました",
      write_blocked: "書き込みが承認されなかったか、検証に失敗しました",
      no_progress: "このラウンドで新たに確定した項目はありません",
    },
  },
} satisfies LocaleMessageSchema<typeof zh_cn_agent_runtime>;
