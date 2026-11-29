import type { zh_cn_agent_runtime } from "../zh-CN/agent-runtime";
import type { LocaleMessageSchema } from "../../types";
export const ko_kr_agent_runtime = {
  message: {
    continue: "계속",
  },
  proofreading: {
    confirm: "이 세션에서 목록에 있는 항목에 한해 교정을 자동으로 계속할까요?",
    decline: "사용하지 않음",
    enable: "이 항목을 확인하고 사용",
    coverage:
      "교정 진행: {covered}/{total}개(미해결 {unresolved}개). 보고서 전달 여부와는 별개입니다.",
    stopped:
      "교정 자동 계속 중지: {reason}. 교정 진행: {covered}/{total}개(미해결 {unresolved}개).",
    reason: {
      declined: "확인하지 않았거나 취소됨",
      drift: "항목이 변경되었거나 확인할 수 없음",
      receipt: "쓰기 확인 또는 동기화 실패",
      write_blocked: "쓰기가 승인되지 않았거나 검증에 실패함",
      no_progress: "이번 라운드에서 새로 확정된 항목 없음",
    },
  },
} satisfies LocaleMessageSchema<typeof zh_cn_agent_runtime>;
