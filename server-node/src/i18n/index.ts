/**
 *
 * Two independent channels exist in the original implementation gateway and both are reproduced: the
 * message catalog below (text the backend translates itself — client errors,
 * emails, notifications) and server log lines, which go through
 * `common/log-text`. The web console's messages are deliberately NOT translated
 * here; the frontend does that from English source text (see `message.ts`).
 */

import en from './locales/en.json';
import zhCN from './locales/zh-CN.json';
import zhTW from './locales/zh-TW.json';
import { formatGoValue } from '../relaykit/kit/go-format';

export const LANG_ZH_CN = 'zh-CN';
export const LANG_ZH_TW = 'zh-TW';
export const LANG_EN = 'en';
/** Fallback to English if the language is not supported. */
export const DEFAULT_LANG = LANG_EN;

type Catalog = Record<string, string>;

/**
 * The bundle's default language is Chinese, so a key missing from the requested
 * catalog resolves in that order. All three shipped catalogs hold the same 89
 * keys, which makes this chain unreachable — it exists so an incomplete
 * translation cannot crash a request.
 */
const catalogs: Record<string, Catalog> = {
  [LANG_EN]: en as Catalog,
  [LANG_ZH_CN]: zhCN as Catalog,
  [LANG_ZH_TW]: zhTW as Catalog,
};

let defaultLanguage = '';

/** The value of `DEFAULT_LANGUAGE`, used when a reader states no language. */
export function setDefaultLanguage(language: string): void {
  defaultLanguage = language;
}

export function getDefaultLanguage(): string {
  return defaultLanguage;
}

export function supportedLanguages(): string[] {
  return [LANG_ZH_CN, LANG_ZH_TW, LANG_EN];
}

export function isSupported(lang: string): boolean {
  return supportedLanguages().includes(normalizeLang(lang));
}

/**
 * Normalize a language code to a supported one. The web console saves its own
 * codes `zhCN` and `zhTW`, and maps zh-HK, zh-MO and zh-Hant to Traditional
 * Chinese.
 */
export function normalizeLang(lang: string): string {
  const code = (lang ?? '').trim().replace(/_/g, '-').toLowerCase();
  if (
    code === 'zhtw' ||
    code.startsWith('zh-tw') ||
    code.startsWith('zh-hk') ||
    code.startsWith('zh-mo') ||
    code.startsWith('zh-hant')
  ) {
    return LANG_ZH_TW;
  }
  if (code.startsWith('zh')) return LANG_ZH_CN;
  if (code.startsWith('en')) return LANG_EN;
  return DEFAULT_LANG;
}

/**
 * The first language of an Accept-Language header, or '' when the header is
 * absent or states no preference ('*').
 */
export function parseAcceptLanguage(header: string | undefined): string {
  const first = ((header ?? '').split(',')[0] ?? '').split(';')[0].trim();
  if (first === '' || first === '*') return '';
  return normalizeLang(first);
}

/**
 * Render a go-i18n template. Placeholders are `{{.Name}}` and print with the original implementation's
 * `fmt.Sprint` semantics; an absent name prints `<no value>`, as.
 */
function renderTemplate(template: string, data?: Record<string, unknown>): string {
  if (!data) return template;
  return template.replace(/\{\{\s*\.([A-Za-z0-9_]+)\s*\}\}/g, (_all, name: string) =>
    Object.prototype.hasOwnProperty.call(data, name) ? formatGoValue(data[name]) : '<no value>',
  );
}

/**
 * Translate `key` for `lang`. An empty language means the reader stated none and
 * gets `DEFAULT_LANGUAGE`. A missing key returns the key itself, exactly as the
 * The original implementation localizer's error path does.
 */
export function translate(
  lang: string,
  key: string,
  params?: Record<string, unknown>,
): string {
  const requested = normalizeLang(lang === '' ? defaultLanguage : lang);
  for (const candidate of [requested, LANG_ZH_CN]) {
    const template = catalogs[candidate]?.[key];
    if (template !== undefined) return renderTemplate(template, params);
  }
  return key;
}

/** What a request stated about language, gathered in the order the original implementation checks them. */
export interface LangContext {
  /** `ContextKeyUserSetting` was loaded, with or without a language. */
  userSettingLoaded: boolean;
  userSettingLanguage?: string;
  userId?: number;
  /** `ContextKeyLanguage`, set by the I18n middleware from Accept-Language. */
  language?: string;
  acceptLanguage?: string;
}

let userLangLoader: ((userId: number) => string) | null = null;

/** Set by the user layer to avoid a circular import, as in the original implementation gateway. */
export function setUserLangLoader(loader: (userId: number) => string): void {
  userLangLoader = loader;
}

/**
 * The language the reader of a request stated, or '' when there is none.
 * Priority: loaded user settings → lazy user language → middleware language →
 * Accept-Language.
 *
 * Loaded settings without a language mean the user saved none; loading the user
 * again would cost a cache or database read on every relay request.
 */
export function statedLang(c: LangContext | null): string {
  if (!c) return '';

  // normalizeLang always lands on a supported code, so the original implementation's IsSupported guard
  // cannot reject anything it.
  if (c.userSettingLoaded) {
    if (c.userSettingLanguage) return normalizeLang(c.userSettingLanguage);
  } else if (userLangLoader && c.userId !== undefined && c.userId > 0) {
    const lang = userLangLoader(c.userId);
    if (lang !== '') return normalizeLang(lang);
  }

  if (c.language) return normalizeLang(c.language);
  return parseAcceptLanguage(c.acceptLanguage);
}

/** Translate in the language the reader of this request stated. */
export function t(c: LangContext | null, key: string, params?: Record<string, unknown>): string {
  return translate(statedLang(c), key, params);
}
