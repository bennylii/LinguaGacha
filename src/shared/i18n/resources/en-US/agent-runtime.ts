import { zh_cn_agent_runtime } from "../zh-CN/agent-runtime";
import type { LocaleMessageSchema } from "../../types";

export const en_us_agent_runtime = {
  message: {
    continue: "Continue",
  },
  proofreading: {
    confirm:
      "Enable automatic proofreading continuation for only the listed items in this session?",
    decline: "Do not enable",
    enable: "Confirm these items and enable",
    coverage:
      "Proofreading coverage: {covered}/{total}, including {unresolved} unresolved. Coverage does not mean the report was delivered.",
    stopped:
      "Proofreading continuation stopped: {reason}. Coverage: {covered}/{total}, including {unresolved} unresolved.",
    reason: {
      declined: "not confirmed or canceled",
      drift: "items changed or could not be verified",
      receipt: "write receipt or synchronization failed",
      write_blocked: "write was not approved or did not pass validation",
      no_progress: "no additional items were settled this round",
    },
  },
} satisfies LocaleMessageSchema<typeof zh_cn_agent_runtime>;
