import "monaco-editor/nls/lang/zh-cn";
import { resolveAppLanguage, type AppLanguage } from "@/lib/i18n-core";

const nlsGlobal = globalThis as typeof globalThis & {
  _VSCODE_NLS_MESSAGES?: Array<string | null>;
  _VSCODE_NLS_LANGUAGE?: string;
};

const rawMessages = nlsGlobal._VSCODE_NLS_MESSAGES;
const zhCnMessages: Array<string | null> | null = Array.isArray(rawMessages)
  ? [...rawMessages]
  : null;

// Complete & polish Monaco 0.58.0 diff unchanged-region strings when slot fingerprint matches
if (zhCnMessages && zhCnMessages[140] === "折叠未更改的区域") {
  zhCnMessages[140] = "折叠未改动区域";
  zhCnMessages[141] = "已隐藏 {0} 行";
  zhCnMessages[142] = "单击或拖动以向上展开更多行";
  zhCnMessages[143] = "展开全部未改动区域";
  zhCnMessages[144] = "单击或拖动以向下展开更多行";
  zhCnMessages[145] = "折叠未改动行";
  zhCnMessages[146] = "展开 {0} 行隐藏代码";
  zhCnMessages[147] = "已隐藏 {0} 行";
  zhCnMessages[148] = "双击展开全部";
  zhCnMessages[149] = "折叠未改动行";
  zhCnMessages[150] = "转到 {0}";
}

function readInitialLanguage(): AppLanguage {
  try {
    const raw = localStorage.getItem("rw.preferences.v1");
    if (!raw) return resolveAppLanguage("system");
    const parsed = JSON.parse(raw) as { language?: unknown };
    return resolveAppLanguage(typeof parsed.language === "string" ? parsed.language : "system");
  } catch {
    return resolveAppLanguage("system");
  }
}

export function syncMonacoLanguage(lang: AppLanguage): void {
  if (lang === "en") {
    nlsGlobal._VSCODE_NLS_MESSAGES = undefined;
    nlsGlobal._VSCODE_NLS_LANGUAGE = undefined;
  } else {
    if (zhCnMessages) {
      nlsGlobal._VSCODE_NLS_MESSAGES = zhCnMessages;
    }
    nlsGlobal._VSCODE_NLS_LANGUAGE = "zh-cn";
  }
}

// Synchronously initialize before monaco-editor evaluates its top-level localize() calls
syncMonacoLanguage(readInitialLanguage());
