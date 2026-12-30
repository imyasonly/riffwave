import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "./index.css";
import { App } from "./App";
import { StartupSplash } from "./components/layout/StartupSplash";
import { DEFAULT_APP_ICON, isValidAppIconId, type AppIconId } from "./lib/app-icons";
import { resolveAppLanguage, type AppLanguage } from "./lib/i18n-core";

function readSplashPrefs(): { appIcon: AppIconId; language: AppLanguage } {
  try {
    const raw = localStorage.getItem("rw.preferences.v1");
    if (!raw) return { appIcon: DEFAULT_APP_ICON, language: resolveAppLanguage("system") };
    const parsed = JSON.parse(raw) as { appIcon?: unknown; language?: unknown };
    return {
      appIcon: isValidAppIconId(parsed.appIcon) ? parsed.appIcon : DEFAULT_APP_ICON,
      language: resolveAppLanguage(typeof parsed.language === "string" ? parsed.language : "system"),
    };
  } catch {
    return { appIcon: DEFAULT_APP_ICON, language: resolveAppLanguage("system") };
  }
}

const isSplashWindow =
  typeof window !== "undefined" &&
  new URLSearchParams(window.location.search).get("splash") === "1";

const root = createRoot(document.getElementById("root")!);

if (isSplashWindow) {
  const { appIcon, language } = readSplashPrefs();
  root.render(
    <StartupSplash mode="window" targetIconId={appIcon} language={language} />
  );
} else {
  root.render(
    <StrictMode>
      <App />
    </StrictMode>
  );
}
