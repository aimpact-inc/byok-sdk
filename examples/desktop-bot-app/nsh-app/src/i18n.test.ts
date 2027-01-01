import { addTranslations } from "nsh/i18n";
import { expect, test } from "nsh/test";
import type { RoleLocale } from "../../src/host/conversation/catalog.ts";
import { APP_LOCALES, languageOptions, lookup, productToolsetText, t, tCount } from "./i18n.ts";
import en from "../locales/en.json";
import hans from "../locales/zh-Hans.json";
import hant from "../locales/zh-Hant.json";
import brandEn from "../brand/locales/en.json";
import brandHans from "../brand/locales/zh-Hans.json";
import brandHant from "../brand/locales/zh-Hant.json";
import gallery from "./features/gallery/translations.json";

type LocaleDict = Readonly<Record<string, string>>;
type LocaleSet = Readonly<Record<RoleLocale, LocaleDict>>;

const argumentsIn = (text: string) => [...text.matchAll(/%\{([^}]+)\}/g)].map((match) => match[1]).sort();

const UPSTREAM: LocaleSet = {
  en,
  "zh-Hans": hans,
  "zh-Hant": hant,
};

const BRAND_OVERLAY: LocaleSet = {
  en: brandEn as LocaleDict,
  "zh-Hans": brandHans as LocaleDict,
  "zh-Hant": brandHant as LocaleDict,
};

/**
 * Checks a brand locale overlay against the upstream dictionaries (#2986):
 * - every overlay value is non-empty
 * - an overlay key that exists upstream keeps the upstream interpolation arguments
 * - a brand-only key exists in the brand `en` overlay (English is the fallback) and keeps the same arguments across overlay locales
 * - `.one`/`.other` plural pairs stay complete in the overlay and merged dictionaries
 */
function overlayErrors(upstream: LocaleSet, overlay: LocaleSet): string[] {
  const errors: string[] = [];
  for (const locale of APP_LOCALES) {
    const dict = overlay[locale];
    for (const [key, value] of Object.entries(dict)) {
      if (typeof value !== "string" || value.trim().length === 0) {
        errors.push(`${locale}.${key}: empty translation`);
        continue;
      }
      if (Object.hasOwn(upstream.en, key)) {
        const expected = argumentsIn(upstream.en[key]!);
        const actual = argumentsIn(value);
        if (JSON.stringify(actual) !== JSON.stringify(expected)) {
          errors.push(`${locale}.${key}: arguments ${JSON.stringify(actual)} !== upstream ${JSON.stringify(expected)}`);
        }
      } else if (!Object.hasOwn(overlay.en, key)) {
        errors.push(`${locale}.${key}: brand-only key missing from brand en overlay`);
      } else {
        const expected = argumentsIn(overlay.en[key]!);
        const actual = argumentsIn(value);
        if (JSON.stringify(actual) !== JSON.stringify(expected)) {
          errors.push(`${locale}.${key}: arguments ${JSON.stringify(actual)} !== brand en ${JSON.stringify(expected)}`);
        }
      }

      if (key.endsWith(".one")) {
        const pair = `${key.slice(0, -".one".length)}.other`;
        if (!Object.hasOwn(dict, pair)) errors.push(`${locale}.${key}: missing ${pair}`);
      } else if (key.endsWith(".other")) {
        const oneKey = `${key.slice(0, -".other".length)}.one`;
        if ((Object.hasOwn(upstream.en, oneKey) || Object.hasOwn(overlay.en, oneKey)) && !Object.hasOwn(dict, oneKey)) {
          errors.push(`${locale}.${key}: missing ${oneKey}`);
        }
      }
    }

    const merged: LocaleDict = { ...upstream[locale], ...dict };
    for (const key of Object.keys(merged)) {
      if (key.endsWith(".one")) {
        const pair = `${key.slice(0, -".one".length)}.other`;
        if (!Object.hasOwn(merged, pair)) errors.push(`${locale}.${key}: merged dictionary missing ${pair}`);
      }
    }
  }
  return errors;
}

test("each translation has the English dictionary's keys and interpolation arguments", () => {
  const english: LocaleDict = { ...en, ...gallery.en };
  const chinese: LocaleDict[] = [
    { ...hans, ...gallery["zh-Hans"] },
    { ...hant, ...gallery["zh-Hant"] },
  ];
  for (const locale of chinese) {
    expect(Object.keys(locale).sort()).toEqual(Object.keys(english).sort());
    for (const [key, value] of Object.entries(locale)) {
      expect(value.trim().length > 0).toBe(true);
      expect(argumentsIn(value)).toEqual(argumentsIn(english[key]!));
    }
  }
});

test("a missing translation uses English and an unknown key stays visible in development", () => {
  addTranslations({ en: { "test.englishOnly": "English text" } });
  expect(lookup("test.englishOnly", { locale: "zh-Hans" })).toBe("English text");
  expect(t("test.unknown")).toBe("en.test.unknown");
});

test("product toolset labels use the locale dictionary with Host wording for untranslated products", () => {
  addTranslations({ en: { "productToolset.test-row.label": "Branded label" } });
  expect(productToolsetText("test-row", "label", "Original")).toBe("Branded label");
  expect(productToolsetText("test-row", "description", "From the Host")).toBe("From the Host");
  expect(productToolsetText("test-absent", "description", "")).toBe("");
});

test("tCount picks the one or the other form, and every locale carries both (#2698)", () => {
  expect(tCount("menu.approvalsNeeded", 1)).toBe("1 approval needed");
  expect(tCount("menu.approvalsNeeded", 3)).toBe("3 approvals needed");
  for (const dictionary of [en, hans, hant] as LocaleDict[]) {
    const ones = Object.keys(dictionary).filter((key) => key.endsWith(".one"));
    expect(ones.length > 0).toBe(true);
    for (const key of ones) expect(Object.hasOwn(dictionary, `${key.slice(0, -".one".length)}.other`)).toBe(true);
  }
});

test("brand locale overlay validates keys, arguments, and plural pairs, and overrides picker names and strings (#2986)", () => {
  expect(overlayErrors(UPSTREAM, BRAND_OVERLAY)).toEqual([]);

  // Picker names come from `language.name` in the configured dictionaries (upstream merged with brand/locales/).
  const configured = (locale: RoleLocale, key: string): string =>
    BRAND_OVERLAY[locale][key] ?? UPSTREAM[locale][key] ?? BRAND_OVERLAY.en[key] ?? UPSTREAM.en[key]!;
  const configuredOptions = languageOptions();
  expect(configuredOptions.map((item) => [item.value, item.title])).toEqual([
    ["system", configured("en", "language.system")],
    ...APP_LOCALES.map((locale) => [locale, configured(locale, "language.name")]),
  ]);

  // Valid brand overlay: overrides a zh-Hant string + picker name, and adds a brand-only key + plural pair.
  const validOverlay: LocaleSet = {
    en: {
      "brand.greeting": "Welcome to %{brand}",
      "brand.items.one": "%{count} item",
      "brand.items.other": "%{count} items",
    },
    "zh-Hans": {
      "brand.greeting": "欢迎使用 %{brand}",
    },
    "zh-Hant": {
      "language.name": "繁體中文（香港）",
      "common.save": "儲存變更",
      "brand.greeting": "歡迎使用 %{brand}",
      "brand.items.one": "%{count} 個項目",
      "brand.items.other": "%{count} 個項目",
    },
  };
  expect(overlayErrors(UPSTREAM, validOverlay)).toEqual([]);

  // Rejecting cases: mismatched upstream args, brand-only key missing from en, mismatched brand-only args, broken plural pair.
  const badUpstreamArgs: LocaleSet = {
    en: {},
    "zh-Hans": {},
    "zh-Hant": { "app.title": "%{product} — %{wrongArg}" },
  };
  expect(overlayErrors(UPSTREAM, badUpstreamArgs).some((msg) => msg.includes("zh-Hant.app.title"))).toBe(true);

  const missingBrandEn: LocaleSet = {
    en: {},
    "zh-Hans": {},
    "zh-Hant": { "brand.onlyHant": "只有繁體" },
  };
  expect(overlayErrors(UPSTREAM, missingBrandEn).some((msg) => msg.includes("brand-only key missing from brand en"))).toBe(true);

  const badBrandArgs: LocaleSet = {
    en: { "brand.welcome": "Hi %{name}" },
    "zh-Hans": { "brand.welcome": "你好 %{user}" },
    "zh-Hant": {},
  };
  expect(overlayErrors(UPSTREAM, badBrandArgs).some((msg) => msg.includes("zh-Hans.brand.welcome"))).toBe(true);

  const incompletePlural: LocaleSet = {
    en: { "brand.alerts.one": "%{count} alert" },
    "zh-Hans": {},
    "zh-Hant": {},
  };
  expect(overlayErrors(UPSTREAM, incompletePlural).some((msg) => msg.includes("missing brand.alerts.other"))).toBe(true);

  // Brain merge: brand overlay overrides upstream strings and picker names, and brand-only keys fall back to en.
  const brainHantName =
    configured("zh-Hant", "language.name") === "繁體中文（香港）" ? "繁體中文（澳門）" : "繁體中文（香港）";
  const brainSaveLabel = configured("zh-Hant", "common.save") === "儲存變更" ? "儲存設定" : "儲存變更";
  try {
    addTranslations({
      ...validOverlay,
      "zh-Hant": {
        ...validOverlay["zh-Hant"],
        "language.name": brainHantName,
        "common.save": brainSaveLabel,
      },
    });
    expect(lookup("common.save", { locale: "zh-Hant" })).toBe(brainSaveLabel);
    expect(lookup("brand.greeting", { locale: "zh-Hant", brand: "AiphaBee" })).toBe("歡迎使用 AiphaBee");
    expect(lookup("brand.items.other", { locale: "zh-Hans", count: "3" })).toBe("3 items");
    expect(languageOptions().find((item) => item.value === "zh-Hant")?.title).toBe(brainHantName);
  } finally {
    addTranslations({
      "zh-Hant": {
        "language.name": configured("zh-Hant", "language.name"),
        "common.save": configured("zh-Hant", "common.save"),
      },
    });
  }
});
