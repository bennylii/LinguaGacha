import { describe, expect, it } from "vitest";
import {
  ALL_LANGUAGE_CODE,
  TARGET_LANGUAGE_CODES,
  classify_target_language_grapheme,
  has_cjk_language_character,
  has_language_body_character,
  has_language_character,
  has_target_language_residue_candidate,
  is_cjk_language_code,
  normalize_language_code,
  normalize_source_language_code,
  normalize_target_language_code,
} from "./language";

describe("语言规则", () => {
  it("归一化合法语言代码并拒绝未知格式", () => {
    expect(normalize_language_code("fr")).toBe("FR");
    expect(normalize_language_code(" zh-hant ")).toBe("ZH-HANT");
    expect(normalize_language_code("ZH_HANT")).toBeNull();
    expect(normalize_language_code("unknown")).toBeNull();
    expect(normalize_source_language_code("ZH-HANT")).toBeNull();
    expect(normalize_target_language_code("ALL")).toBeNull();
  });

  it("归一化后识别 CJK 语言分组", () => {
    expect(is_cjk_language_code("ja")).toBe(true);
    expect(is_cjk_language_code("zh-hant")).toBe(true);
    expect(is_cjk_language_code("EN")).toBe(false);
    expect(is_cjk_language_code("unknown")).toBe(false);
  });

  it.each([
    ["ZH", "你"],
    ["EN", "A"],
    ["JA", "あ"],
    ["KO", "한"],
    ["RU", "Ж"],
    ["AR", "ع"],
    ["TH", "ก"],
  ] as const)("%s 识别代表正文 %s", (language_code, sample_text) => {
    expect(has_language_character(sample_text, language_code)).toBe(true);
  });

  it.each([
    ["ZH", ["𰀀", "﨎"], []],
    ["RU", ["Ёжик"], ["Ⰰ"]],
    ["AR", ["ࡰ"], ["\u064e", "٣"]],
    ["TH", ["ภาษาไทย"], ["\u0e48", "๕"]],
    ["FR", ["e\u0301"], ["\u0301", "×÷"]],
    ["JA", ["カーテン"], ["ーーー"]],
  ] as const)(
    "%s 按 Unicode Script 区分正文与附着标记或符号",
    (language_code, accepted, rejected) => {
      for (const text of accepted) {
        expect(has_language_character(text, language_code)).toBe(true);
      }
      for (const text of rejected) {
        expect(has_language_character(text, language_code)).toBe(false);
      }
    },
  );

  it("语言预过滤按任意正文字符命中，ALL 则关闭过滤", () => {
    expect(has_language_character("a你", "ZH")).toBe(true);
    expect(has_language_character("abc", "ZH")).toBe(false);
    expect(has_language_character("", "ZH")).toBe(false);
    expect(has_language_character("", ALL_LANGUAGE_CODE)).toBe(true);
  });

  it("通用正文判断排除书写附属字符并接受未登记文字", () => {
    expect(has_language_body_character("・･ー")).toBe(false);
    expect(has_language_body_character("β")).toBe(true);
  });

  it("按完整字素簇区分目标文字、残留和中性内容", () => {
    expect(classify_target_language_grapheme("か\u3099", "JA")).toBe("allowed");
    expect(classify_target_language_grapheme("か\u3099", "ZH")).toBe("other-residue");
    expect(classify_target_language_grapheme("َ", "AR")).toBe("allowed");
    expect(classify_target_language_grapheme("่", "ZH")).toBe("other-residue");
    expect(classify_target_language_grapheme("〮", "KO")).toBe("allowed");
    expect(classify_target_language_grapheme("〮", "EN")).toBe("other-residue");
    expect(classify_target_language_grapheme("A", "ZH")).toBe("latin-residue");
    expect(classify_target_language_grapheme("e\u0301", "ZH")).toBe("latin-residue");
    expect(classify_target_language_grapheme("́", "EN")).toBe("neutral");
    expect(classify_target_language_grapheme("👩‍💻", "ZH")).toBe("neutral");
  });

  it("将未登记的其它语言文字识别为残留", () => {
    expect(classify_target_language_grapheme("β", "ZH")).toBe("other-residue");
    expect(classify_target_language_grapheme("א", "EN")).toBe("other-residue");
  });

  it.each([
    ["ZH", "中文，123！"],
    ["ZH-HANT", "繁體中文"],
    ["JA", "東京へ行くカーテンか\u3099゛"],
    ["KO", "東京에 간다〮"],
    ["EN", "cafe\u0301"],
    ["RU", "Русский"],
    ["AR", "الْعَرَبِيَّةُـ"],
    ["TH", "ภาษาไทย่"],
  ] as const)("%s 的预排放行自身书写系统与中性内容", (language_code, text) => {
    expect(has_target_language_residue_candidate(text, language_code)).toBe(false);
  });

  it.each([
    ["ZH", "かな"],
    ["ZH", "ー"],
    ["ZH", "\u064e"],
    ["ZH", "〮"],
    ["ZH", "β"],
    ["ZH", "Ａ"],
    ["JA", "한글"],
    ["KO", "かな"],
    ["EN", "Кириллица"],
    ["RU", "Latin"],
    ["AR", "Latin"],
    ["TH", "Latin"],
    ["EN", "n\u0303"],
    ["EN", "a\u0331"],
  ] as const)("%s 的预扫不跳过可能的残留：%s", (language_code, text) => {
    expect(has_target_language_residue_candidate(text, language_code)).toBe(true);
  });

  it("预扫保留与目标共享 Script_Extensions 的其它书写系统附标", () => {
    expect(classify_target_language_grapheme("n\u0303", "EN")).toBe("other-residue");
    expect(classify_target_language_grapheme("a\u0331", "EN")).toBe("other-residue");
    expect(has_target_language_residue_candidate("n\u0303", "EN")).toBe(true);
    expect(has_target_language_residue_candidate("a\u0331", "EN")).toBe(true);
  });

  it("预扫与逐码点残留分类保持完备", () => {
    const texts = [
      "中文，123！",
      "かな",
      "か\u3099",
      "ｶﾞ",
      "゛",
      "A",
      "e\u0301",
      "АБВ",
      "الْعَرَبِيَّةُـ",
      "\u064e",
      "〮",
      "ภาษาไทย่",
      "β",
      "א",
      "नमस्ते",
      "ＡＢ",
      "👩‍💻",
      "n\u0303",
      "a\u0331",
    ];
    for (const language_code of TARGET_LANGUAGE_CODES) {
      for (const text of texts) {
        const has_residue_code_point = [...text].some((character) => {
          const classification = classify_target_language_grapheme(character, language_code);
          return classification === "latin-residue" || classification === "other-residue";
        });
        if (has_residue_code_point) {
          expect(has_target_language_residue_candidate(text, language_code)).toBe(true);
        }
      }
    }
  });

  it("文本保护只在占位符包含 CJK 正文时命中", () => {
    expect(has_cjk_language_character("{名前}")).toBe(true);
    expect(has_cjk_language_character("{player_name}")).toBe(false);
  });
});
