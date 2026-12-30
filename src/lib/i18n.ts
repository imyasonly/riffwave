import { useCallback } from "react";
import { useWorkbench } from "@/context/WorkbenchContext";
import type { AppIconId } from "@/lib/app-icons";
import {
  DEFAULT_LANGUAGE,
  DEFAULT_LANGUAGE_PREFERENCE,
  detectSystemLanguage,
  getActiveLanguage,
  isValidAppLanguage,
  isValidLanguagePreference,
  resolveAppLanguage,
  setActiveLanguage,
  t,
  trLang,
  type AppLanguage,
  type LanguagePreference,
  type ResolvedAppLanguage,
} from "@/lib/i18n-core";
import type { ThemePresetId } from "@/types/riffwave";

export {
  DEFAULT_LANGUAGE,
  DEFAULT_LANGUAGE_PREFERENCE,
  detectSystemLanguage,
  getActiveLanguage,
  isValidAppLanguage,
  isValidLanguagePreference,
  resolveAppLanguage,
  setActiveLanguage,
  t,
  trLang,
  type AppLanguage,
  type LanguagePreference,
  type ResolvedAppLanguage,
};

export function useI18n() {
  const { preferences, resolvedLanguage } = useWorkbench();
  const preference: LanguagePreference = preferences.language ?? DEFAULT_LANGUAGE_PREFERENCE;
  const lang: ResolvedAppLanguage = resolvedLanguage ?? resolveAppLanguage(preference);
  const isEn = lang === "en";
  const tr = useCallback((zh: string, en: string) => (isEn ? en : zh), [isEn]);
  return { lang, preference, isEn, tr };
}

export function getThemePresetCopy(
  id: ThemePresetId,
  lang: AppLanguage
): { name: string; subtitle: string } {
  const en = lang === "en";
  switch (id) {
    case "obsidian":
      return {
        name: en ? "Obsidian Graphite" : "玄曜石墨",
        subtitle: en ? "Linear × Zed · Restrained dark" : "Linear × Zed · 深灰克制",
      };
    case "paper":
      return {
        name: en ? "Warm Paper" : "暖纸编辑",
        subtitle: en ? "Claude × Cursor · Soft daylight" : "Claude × Cursor · 温润纸感",
      };
    case "porcelain":
      return {
        name: en ? "Crisp Porcelain" : "精密白瓷",
        subtitle: en ? "Vercel Geist · Pure monochrome" : "Vercel Geist · 极净黑白",
      };
    case "terminal":
      return {
        name: en ? "Tactical Terminal" : "战术终端",
        subtitle: en ? "Warp × Resend · Zinc & emerald" : "Warp × Resend · 锌黑绿灯",
      };
  }
}

export function getAppIconCopy(
  id: AppIconId,
  lang: AppLanguage
): { name: string; desc: string } {
  const en = lang === "en";
  switch (id) {
    case "blonde":
      return {
        name: en ? "Blonde" : "浅金奶黄",
        desc: en ? "Warm butter yellow · Default" : "漂发淡奶黄 · 默认",
      };
    case "obsidian":
      return {
        name: en ? "Obsidian" : "曜石黑",
        desc: en ? "Deep graphite with gold wave" : "深邃石墨配金波",
      };
    case "cream":
      return {
        name: en ? "Cream" : "奶霜白",
        desc: en ? "Soft latte ivory tint" : "柔和奶茶米白底",
      };
    case "sakura":
      return {
        name: en ? "Sakura" : "莓果粉",
        desc: en ? "Muted dusty rose pink" : "低饱和温柔粉棕",
      };
    case "sage":
      return {
        name: en ? "Sage" : "鼠尾草",
        desc: en ? "Crisp muted botanical green" : "清透灰绿植感色",
      };
    case "cobalt":
      return {
        name: en ? "Cobalt" : "晴空蓝",
        desc: en ? "Fresh misty denim blue" : "清爽雾蓝牛仔调",
      };
  }
}
