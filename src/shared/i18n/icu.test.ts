import { describe, expect, it } from "vitest";
import { createTranslator, extractPlaceholders, formatIcu, formatRelativeCount, t, validateIcuPattern } from "./index";

describe("ICU formatting", () => {
  it("interpolates values and handles apostrophes and quoted syntax", () => {
    const pattern = "{name}''s session isn't ready. Use '{name}' to show a literal. {count}/{active} #1";
    expect(formatIcu(pattern, "en", { name: "Ada", count: 0, active: false }))
      .toBe("Ada's session isn't ready. Use {name} to show a literal. 0/false #1");
    expect(formatIcu("'{one}''{two}'", "en")).toBe("{one}'{two}");
  });

  it("prefers exact matches and selects cardinal categories for the locale", () => {
    const pattern = "{count, plural, =0 {No sessions} one {# session} other {# sessions}}";
    expect(formatIcu(pattern, "en", { count: 0 })).toBe("No sessions");
    expect(formatIcu(pattern, "en", { count: 1 })).toBe("1 session");
    expect(formatIcu(pattern, "en", { count: 2000 })).toBe("2,000 sessions");
    expect(formatIcu(pattern, "zh-CN", { count: 1 })).toBe("1 sessions");
    expect(formatIcu(pattern, "invalid_locale", { count: 1 })).toBe("1 session");
    expect(formatIcu("{count, plural, =-1.5 {exact #} other {other}}", "en", { count: -1.5 }))
      .toBe("exact -1.5");
  });

  it("inherits the plural count through nested selects and restores it after nested plurals", () => {
    const pattern = "{total, plural, other {{mode, select, full {# for {name}, {new, plural, other {# new}} ('#')} other {#}} of #}}";
    const params = { total: 1234, new: 3, name: "Ada", mode: "full" };
    expect(formatIcu(pattern, "de-DE", params)).toBe("1.234 for Ada, 3 new (#) of 1.234");
    expect(formatIcu(pattern, "de-DE", { ...params, mode: "unknown" })).toBe("1.234 of 1.234");
  });

  it("preserves unresolved arguments and ignores inherited values", () => {
    const plural = "{count, plural, other {# files}}";
    const pattern = `Hi {name}, {missing}. ${plural}`;
    expect(formatIcu(pattern, "en", { name: "Ada", count: NaN })).toBe(`Hi Ada, {missing}. ${plural}`);
    expect(formatIcu(pattern, "en", { name: "Ada" })).toBe(`Hi Ada, {missing}. ${plural}`);
    expect(formatIcu("{name}/{constructor}", "en", Object.create({ name: "Ada" })))
      .toBe("{name}/{constructor}");
  });
});

describe("ICU validation", () => {
  it("collects unique variables from every branch and excludes quoted literals", () => {
    const pattern = "'{literal}' {mode, select, full {{owner}} other {{count, plural, one {{file}} other {{owner} # files}}}}";
    expect(validateIcuPattern(pattern)).toBeNull();
    expect(extractPlaceholders(pattern)).toEqual(new Set(["mode", "owner", "count", "file"]));
    extractPlaceholders(pattern).clear();
    expect(extractPlaceholders(pattern).size).toBe(4);
  });

  it.each([
    ["Hello {name", /Expected.*offset/u],
    ["Hello }", /Unexpected.*offset/u],
    ["{name, number}", /Unsupported argument type.*offset/u],
    ["{count, plural, one {# file}}", /Missing "other" branch.*offset/u],
    ["{count, plural, =0 {none} =-0 {zero} other {#}}", /Duplicate plural selector.*offset/u],
    ["{count, plural, uno {single} other {#}}", /Invalid plural selector.*offset/u],
    ["{mode, select, full {Full}", /Unclosed select argument.*offset/u],
    ["'{name}", /Unclosed quoted literal.*offset/u],
  ])("reports malformed syntax in %s and preserves it at runtime", (pattern, error) => {
    expect(validateIcuPattern(pattern)).toMatch(error);
    expect(() => extractPlaceholders(pattern)).toThrow(error);
    expect(formatIcu(pattern, "en", { count: 1, name: "Ada" })).toBe(pattern);
  });

  it("bounds recursion for deeply nested input", () => {
    const pattern = "{mode, select, other {".repeat(200) + "text" + "}}".repeat(200);
    expect(validateIcuPattern(pattern)).toMatch(/Message nesting exceeds/u);
    expect(formatIcu(pattern, "en")).toBe(pattern);
  });
});

describe("shared message catalog", () => {
  it("translates catalog messages and bound translators preserve the language", () => {
    const zh = createTranslator("zh-CN");
    expect(t("en", "app.name")).toBe("ELO");
    expect(t("en", "counts.sessions", { count: 0 })).toBe("No sessions");
    expect(zh("app.save")).toBe("保存");
    expect(zh("counts.sessions", { count: 1 })).toBe("1 个会话");
    expect(zh("mobile.pairing.access.summary", { mode: "read-only" })).toBe("只读权限");
    expect(t("en", "contract.missing", { path: "/work" })).toBe("No elo.yaml found at /work.");
  });

  it("formats relative counts in each supported unit", () => {
    expect(formatRelativeCount("en", 0, "minutes")).toBe("Just now");
    expect(formatRelativeCount("en", 1, "hours")).toBe("1 hour ago");
    expect(formatRelativeCount("en", 7, "days")).toBe("7 days ago");
    expect(formatRelativeCount("zh-CN", 2, "minutes")).toBe("2 分钟前");
  });
});
