import { en, type Dictionary, type TranslationKey } from "./locales/en";

export const localeNames = {
  en: "English",
  "zh-CN": "简体中文",
  hi: "हिन्दी",
  es: "Español",
  fr: "Français",
  ar: "العربية",
  bn: "বাংলা",
  pt: "Português",
  ru: "Русский",
  ur: "اردو",
} as const;

export type Locale = keyof typeof localeNames;
export type I18nKey = TranslationKey;

export const supportedLocales = Object.keys(localeNames) as Locale[];

const loaders: Record<Exclude<Locale, "en">, () => Promise<Dictionary>> = {
  "zh-CN": () => import("./locales/zhCn").then(({ zhCn }) => zhCn),
  hi: () => import("./locales/hi").then(({ hi }) => hi),
  es: () => import("./locales/es").then(({ es }) => es),
  fr: () => import("./locales/fr").then(({ fr }) => fr),
  ar: () => import("./locales/ar").then(({ ar }) => ar),
  bn: () => import("./locales/bn").then(({ bn }) => bn),
  pt: () => import("./locales/pt").then(({ pt }) => pt),
  ru: () => import("./locales/ru").then(({ ru }) => ru),
  ur: () => import("./locales/ur").then(({ ur }) => ur),
};

const dictionaries: Partial<Record<Locale, Dictionary>> = { en };

export function isSupportedLocale(input: string): input is Locale {
  return supportedLocales.some((locale) => locale === input);
}

export async function loadLocale(locale: Locale): Promise<void> {
  if (locale !== "en" && !dictionaries[locale]) {
    dictionaries[locale] = await loaders[locale]();
  }
}

export function t(locale: Locale, key: TranslationKey, params?: Record<string, string | number>): string {
  const raw = dictionaries[locale]?.[key] ?? en[key] ?? key;
  if (!params) {
    return raw;
  }

  return raw.replace(/\{([a-zA-Z0-9_]+)\}/g, (_match, token: string) => {
    const value = params[token];
    return value === undefined ? `{${token}}` : String(value);
  });
}
