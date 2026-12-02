import type { zh_cn_laboratory_page } from "../zh-CN/laboratory-page";
import type { LocaleMessageSchema } from "../../types";
export const ja_jp_laboratory_page = {
  title: "実験室",
  fields: {
    prompt_enhancement_enable: {
      title: "プロンプト強化",
      description:
        "思考の連鎖を模擬し、AI が指示に従う能力を高めます" +
        "\n" +
        "オフにすると Token 消費がわずかに減りますが、AI のタスク遂行能力が大きく低下します。既定で有効です",
    },
    mtool_optimizer_enable: {
      title: "MTool オプティマイザー",
      description:
        "MTool のテキスト翻訳で、<emphasis>翻訳時間と Token 消費を最大 40% 削減できます</emphasis>。既定で有効です",
    },
  },
} satisfies LocaleMessageSchema<typeof zh_cn_laboratory_page>;
