export type ResolvedAppLanguage = "zh-CN" | "en";
export type AppLanguage = ResolvedAppLanguage;
export type LanguagePreference = "system" | ResolvedAppLanguage;

export const DEFAULT_LANGUAGE_PREFERENCE: LanguagePreference = "system";

export function isValidAppLanguage(value: unknown): value is AppLanguage {
  return value === "zh-CN" || value === "en";
}

export function isValidLanguagePreference(value: unknown): value is LanguagePreference {
  return value === "system" || value === "zh-CN" || value === "en";
}

/**
 * Detects whether the OS / browser prefers Simplified Chinese or English.
 * Falls back to Simplified Chinese when no locale API is available (e.g. Node tests).
 */
export function detectSystemLanguage(locales?: readonly string[] | string | null): ResolvedAppLanguage {
  const candidates: string[] = [];
  if (typeof locales === "string") {
    candidates.push(locales);
  } else if (Array.isArray(locales)) {
    for (const item of locales) {
      if (typeof item === "string" && item.trim()) candidates.push(item);
    }
  } else if (typeof navigator !== "undefined") {
    if (Array.isArray(navigator.languages)) {
      for (const item of navigator.languages) {
        if (typeof item === "string" && item.trim()) candidates.push(item);
      }
    }
    if (typeof navigator.language === "string" && navigator.language.trim()) {
      candidates.push(navigator.language);
    }
  }

  if (candidates.length === 0) {
    try {
      const intlLocale = Intl.DateTimeFormat().resolvedOptions().locale;
      if (intlLocale) candidates.push(intlLocale);
    } catch {
      // ignore
    }
  }

  for (const raw of candidates) {
    const norm = raw.trim().toLowerCase();
    if (!norm) continue;
    if (norm === "zh" || norm.startsWith("zh-") || norm.startsWith("zh_")) {
      return "zh-CN";
    }
    return "en";
  }

  return "zh-CN";
}

export function resolveAppLanguage(
  pref?: LanguagePreference | string | null,
  systemLocales?: readonly string[] | string | null
): ResolvedAppLanguage {
  if (pref === "en") return "en";
  if (pref === "zh-CN") return "zh-CN";
  return detectSystemLanguage(systemLocales);
}

export const DEFAULT_LANGUAGE: ResolvedAppLanguage = detectSystemLanguage();

function readStoredLanguage(): ResolvedAppLanguage {
  if (typeof localStorage === "undefined") return detectSystemLanguage();
  try {
    const raw = localStorage.getItem("rw.preferences.v1");
    if (!raw) return detectSystemLanguage();
    const parsed = JSON.parse(raw) as { language?: unknown };
    return resolveAppLanguage(isValidLanguagePreference(parsed.language) ? parsed.language : "system");
  } catch {
    return detectSystemLanguage();
  }
}

let activeLanguage: ResolvedAppLanguage = readStoredLanguage();

export function setActiveLanguage(lang: ResolvedAppLanguage): void {
  activeLanguage = lang;
}

export function getActiveLanguage(): ResolvedAppLanguage {
  return activeLanguage;
}

export function trLang(lang: ResolvedAppLanguage, zh: string, en: string): string {
  return lang === "en" ? en : zh;
}

/**
 * Synchronous translator for non-React modules, callbacks, and utilities.
 * Reflects the currently active resolved language (following system by default).
 */
export function t(zh: string, en: string): string {
  return activeLanguage === "en" ? en : zh;
}
