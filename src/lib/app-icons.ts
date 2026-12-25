import type { ApplyAppIconResult } from "@/types/riffwave";
import { isTauriRuntime, riffwaveApi } from "./riffwave-api";

export type AppIconId = "blonde" | "obsidian" | "cream" | "sakura" | "sage" | "cobalt";

export interface AppIconPreset {
  id: AppIconId;
  name: string;
  desc: string;
  png: string;
  svg: string;
  swatch: string;
  isDefault?: boolean;
}

export const DEFAULT_APP_ICON: AppIconId = "blonde";

export const APP_ICON_PRESETS: AppIconPreset[] = [
  {
    id: "blonde",
    name: "浅金奶黄",
    desc: "漂发淡奶黄 · 默认",
    png: "/icons/blonde.png",
    svg: "/icons/blonde.png",
    swatch: "#F6E59A",
    isDefault: true,
  },
  {
    id: "obsidian",
    name: "曜石黑",
    desc: "深邃石墨配金波",
    png: "/icons/obsidian.png",
    svg: "/icons/obsidian.png",
    swatch: "#1B1F27",
  },
  {
    id: "cream",
    name: "奶霜白",
    desc: "柔和奶茶米白底",
    png: "/icons/cream.png",
    svg: "/icons/cream.png",
    swatch: "#F6EFE0",
  },
  {
    id: "sakura",
    name: "莓果粉",
    desc: "低饱和温柔粉棕",
    png: "/icons/sakura.png",
    svg: "/icons/sakura.png",
    swatch: "#F0B1AD",
  },
  {
    id: "sage",
    name: "鼠尾草",
    desc: "清透灰绿植感色",
    png: "/icons/sage.png",
    svg: "/icons/sage.png",
    swatch: "#B4D4BC",
  },
  {
    id: "cobalt",
    name: "晴空蓝",
    desc: "清爽雾蓝牛仔调",
    png: "/icons/cobalt.png",
    svg: "/icons/cobalt.png",
    swatch: "#9EC4F3",
  },
];

export function isValidAppIconId(value: unknown): value is AppIconId {
  return APP_ICON_PRESETS.some((item) => item.id === value);
}

export function getAppIconPreset(id?: AppIconId | string): AppIconPreset {
  return APP_ICON_PRESETS.find((item) => item.id === id) ?? APP_ICON_PRESETS[0];
}

function updateDocumentFavicon(iconUrl: string): void {
  if (typeof document === "undefined") return;
  let link = document.querySelector<HTMLLinkElement>('link[rel="icon"]');
  if (!link) {
    link = document.createElement("link");
    link.rel = "icon";
    document.head.appendChild(link);
  }
  link.type = iconUrl.endsWith(".svg") ? "image/svg+xml" : "image/png";
  link.href = iconUrl;
}

let lastAppliedNativeIcon: AppIconId | null = null;
let inflightPromise: Promise<ApplyAppIconResult | null> | null = null;
let inflightIconId: AppIconId | null = null;

/**
 * Apply the chosen app icon to the webview favicon and (when running inside
 * Tauri desktop) synchronize all native windows, taskbar, system tray,
 * Windows desktop/taskbar shortcuts (`.lnk`), and Open With registry entries.
 */
export async function applyAppIcon(
  iconId: AppIconId,
  opts?: { force?: boolean }
): Promise<ApplyAppIconResult | null> {
  const preset = getAppIconPreset(iconId);
  updateDocumentFavicon(preset.svg);

  if (!isTauriRuntime()) return null;
  if (!opts?.force && lastAppliedNativeIcon === preset.id) return null;
  if (!opts?.force && inflightPromise && inflightIconId === preset.id) {
    return inflightPromise;
  }

  inflightIconId = preset.id;
  const promise = riffwaveApi
    .applyAppIcon(preset.id)
    .then((result) => {
      if (result) lastAppliedNativeIcon = preset.id;
      return result;
    })
    .catch(() => null)
    .finally(() => {
      if (inflightIconId === preset.id) {
        inflightPromise = null;
        inflightIconId = null;
      }
    });
  inflightPromise = promise;
  return promise;
}
