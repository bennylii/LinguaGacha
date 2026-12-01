import { describe, expect, it } from "vitest";

import {
  TARGET_LANGUAGE_CODES,
  classify_target_language_grapheme,
  has_target_language_residue_candidate,
} from "../../domain/language";
import {
  collect_foreign_residue_fragments,
  has_translation_similarity_issue,
  is_translation_text_similar,
} from "./translation-quality-rules";

const GRAPHEME_SEGMENTER = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const SHORT_ASCII_UPPERCASE_LATIN_PATTERN = /^[A-Z]{2,4}$/;

/**
 * 测试自有 oracle：绕过预扫，直接逐字素分类并按生产片段规则聚合。
 * 预扫只是跳过不可能命中残留的文本；与完整分类的任何差异都必须在这里暴露。
 */
function collect_residue_without_prescan(args: {
  text: string;
  targetLanguage: (typeof TARGET_LANGUAGE_CODES)[number];
}): string[] {
  const fragments: string[] = [];
  let current_fragment = "";
  let current_grapheme_count = 0;
  let current_has_other_residue = false;
  const flush_current_fragment = (): void => {
    const is_exempt_latin_fragment =
      !current_has_other_residue &&
      (current_grapheme_count === 1 || SHORT_ASCII_UPPERCASE_LATIN_PATTERN.test(current_fragment));
    if (current_fragment !== "" && !is_exempt_latin_fragment) fragments.push(current_fragment);
    current_fragment = "";
    current_grapheme_count = 0;
    current_has_other_residue = false;
  };

  for (const { segment } of GRAPHEME_SEGMENTER.segment(args.text)) {
    const classification = classify_target_language_grapheme(segment, args.targetLanguage);
    if (classification === "latin-residue" || classification === "other-residue") {
      current_fragment += segment;
      current_grapheme_count += 1;
      current_has_other_residue ||= classification === "other-residue";
      continue;
    }
    flush_current_fragment();
  }
  flush_current_fragment();
  return [...new Set(fragments)];
}

describe("translation-quality-rules", () => {
  it("按目标语言收集连续外文残留片段并稳定去重", () => {
    expect(
      collect_foreign_residue_fragments({
        text: "甲かな乙カナかな，OpenAI，текст，한글，かな",
        targetLanguage: "ZH",
      }),
    ).toEqual(["かな", "カナかな", "OpenAI", "текст", "한글"]);
  });

  it("保留残留字素簇中的附标并忽略通用中性内容", () => {
    expect(
      collect_foreign_residue_fragments({
        text: "か\u3099 ｶﾞ ゛ 123 👩‍💻",
        targetLanguage: "ZH",
      }),
    ).toEqual(["か\u3099", "ｶﾞ", "゛"]);
  });

  it("忽略孤立拉丁字素并报告其它书写系统残留", () => {
    expect(
      collect_foreign_residue_fragments({
        text: "按 A/X 键，é，e\u0301，Ａ；Aあ；한；β",
        targetLanguage: "ZH",
      }),
    ).toEqual(["Aあ", "한", "β"]);
  });

  it("豁免 2～4 个 ASCII 大写字母组成的片段并报告超长或其它 Latin 片段", () => {
    expect(
      collect_foreign_residue_fragments({
        text: "AB ABC ABCD ABCDE Ab OpenAI ＡＢ ÉA E\u0301A",
        targetLanguage: "ZH",
      }),
    ).toEqual(["ABCDE", "Ab", "OpenAI", "ＡＢ", "ÉA", "E\u0301A"]);
  });

  it.each([
    ["ZH", "中文"],
    ["ZH-HANT", "繁體中文"],
    ["JA", "東京へ行く"],
    ["KO", "東京에 간다"],
    ["EN", "cafe\u0301"],
    ["RU", "Русский"],
    ["AR", "الْعَرَبِيَّةُـ"],
    ["TH", "ภาษาไทย่"],
  ] as const)("%s 允许自身书写系统：%s", (targetLanguage, text) => {
    expect(collect_foreign_residue_fragments({ text, targetLanguage })).toEqual([]);
  });

  it.each([
    ["ZH", "Latin"],
    ["JA", "한글"],
    ["KO", "かな"],
    ["EN", "Кириллица"],
    ["RU", "Latin"],
    ["AR", "Latin"],
    ["TH", "Latin"],
    ["EN", "n\u0303"],
    ["EN", "a\u0331"],
  ] as const)("%s 报告其它书写系统：%s", (targetLanguage, text) => {
    expect(collect_foreign_residue_fragments({ text, targetLanguage })).toEqual([text]);
  });

  it("与目标共享 Script_Extensions 的其它书写系统附标仍报告残留", () => {
    expect(collect_foreign_residue_fragments({ text: "n\u0303", targetLanguage: "EN" })).toEqual([
      "n\u0303",
    ]);
    expect(collect_foreign_residue_fragments({ text: "a\u0331", targetLanguage: "EN" })).toEqual([
      "a\u0331",
    ]);
  });

  it("预扫命中的附标与辅助字符仍报告残留", () => {
    expect(collect_foreign_residue_fragments({ text: "\u064e", targetLanguage: "ZH" })).toEqual([
      "\u064e",
    ]);
    expect(collect_foreign_residue_fragments({ text: "ـ", targetLanguage: "ZH" })).toEqual(["ـ"]);
    expect(collect_foreign_residue_fragments({ text: "〮", targetLanguage: "EN" })).toEqual(["〮"]);
  });

  it("预扫全部目标语言时与绕过预扫的完整分类结果一致", () => {
    const texts = [
      "",
      "中文，123！",
      "繁體中文",
      "東京へ行くカーテン",
      "東京に 간다",
      "الْعَرَبِيَّةُـ",
      "ภาษาไทย่",
      "cafe\u0301",
      "Русский",
      "かな",
      "か\u3099",
      "ｶﾞ",
      "゛",
      "한글",
      "〮",
      "\u064e",
      "β",
      "א",
      "नमस्ते",
      "ＡＢ",
      "A",
      "AB ABC ABCD ABCDE",
      "Aあ",
      "👩‍💻",
      "n\u0303",
      "a\u0331",
    ];
    for (const targetLanguage of TARGET_LANGUAGE_CODES) {
      for (const text of texts) {
        const fragments = collect_residue_without_prescan({ text, targetLanguage });
        expect({
          targetLanguage,
          text,
          fragments: collect_foreign_residue_fragments({ text, targetLanguage }),
        }).toEqual({ targetLanguage, text, fragments });
        // 预扫返回 `false` 必须意味着完整分类没有任何残留；命中时可继续走完整分类。
        if (!has_target_language_residue_candidate(text, targetLanguage)) {
          expect({ targetLanguage, text, fragments }).toEqual({
            targetLanguage,
            text,
            fragments: [],
          });
        }
      }
    }
  });

  it("非空文本包含或高度重叠时判为相似，空文本或低重叠文本不相似", () => {
    expect(is_translation_text_similar("alpha", "alpha!")).toBe(true);
    expect(is_translation_text_similar("abcdefghij", "abcdefghik")).toBe(true);
    expect(is_translation_text_similar("abc", "abd")).toBe(false);
    expect(is_translation_text_similar("", "alpha")).toBe(false);
  });

  it.each([
    ["日译中无非中文文字时不报告", "東京", "東京", "JA", "ZH", false],
    ["日译中有非中文文字时报告", "東京", "東京あ", "JA", "ZH-HANT", true],
    ["日译中孤立 Latin 不构成相似证据", "東京A", "東京A", "JA", "ZH", false],
    ["韩译中无非中文文字时不报告", "韓國", "韓國", "KO", "ZH", false],
    ["韩译中四字母大写片段不构成相似证据", "韓國HTTP", "韓國HTTP", "KO", "ZH-HANT", false],
    ["韩译中有非中文文字时报告", "韓國", "韓國한", "KO", "ZH", true],
    ["非日韩译中时相似即报告", "same text", "same text", "EN", "ZH", true],
    ["日韩译非中文时相似即报告", "東京", "東京", "JA", "EN", true],
  ] as const)("%s", (_name, src, dst, sourceLanguage, targetLanguage, expected) => {
    expect(
      has_translation_similarity_issue({
        src,
        dst,
        sourceLanguage,
        targetLanguage,
        has_foreign_residue:
          collect_foreign_residue_fragments({ text: dst, targetLanguage }).length > 0,
      }),
    ).toBe(expected);
  });
});
