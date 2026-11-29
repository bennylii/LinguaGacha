import { zh_cn_agent_runtime } from "../zh-CN/agent-runtime";
import type { LocaleMessageSchema } from "../../types";

export const de_de_agent_runtime = {
  message: {
    continue: "Fortfahren",
  },
  proofreading: {
    confirm:
      "Das Korrekturlesen in dieser Sitzung nur für die aufgeführten Einträge automatisch fortsetzen?",
    decline: "Nicht aktivieren",
    enable: "Diese Einträge bestätigen und aktivieren",
    coverage:
      "Prüfumfang: {covered}/{total}, davon {unresolved} ungeklärt. Der Bericht ist damit nicht automatisch fertig.",
    stopped:
      "Automatische Fortsetzung gestoppt: {reason}. Prüfumfang: {covered}/{total}, davon {unresolved} ungeklärt.",
    reason: {
      declined: "nicht bestätigt oder abgebrochen",
      drift: "Einträge wurden geändert oder konnten nicht geprüft werden",
      receipt: "Schreibbestätigung oder Synchronisierung fehlgeschlagen",
      write_blocked: "Schreibvorgang nicht genehmigt oder Prüfung fehlgeschlagen",
      no_progress: "in dieser Runde keine weiteren Einträge abgeschlossen",
    },
  },
} satisfies LocaleMessageSchema<typeof zh_cn_agent_runtime>;
