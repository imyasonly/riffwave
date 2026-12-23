import { Image as TauriImage } from "@tauri-apps/api/image";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { isTauriRuntime } from "./riffwave-api";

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

function updateDocumentFavicon(svgUrl: string): void {
  if (typeof document === "undefined") return;
  let link = document.querySelector<HTMLLinkElement>('link[rel="icon"]');
  if (!link) {
    link = document.createElement("link");
    link.rel = "icon";
    document.head.appendChild(link);
  }
  link.type = svgUrl.endsWith(".svg") ? "image/svg+xml" : "image/png";
  link.href = svgUrl;
}

async function rasterizeIconToRgba(
  src: string,
  size = 128
): Promise<{ rgba: Uint8Array; width: number; height: number } | null> {
  if (typeof document === "undefined") return null;
  return new Promise((resolve) => {
    const img = new window.Image();
    img.onload = () => {
      try {
        const canvas = document.createElement("canvas");
        canvas.width = size;
        canvas.height = size;
        const ctx = canvas.getContext("2d");
        if (!ctx) {
          resolve(null);
          return;
        }
        ctx.clearRect(0, 0, size, size);
        ctx.drawImage(img, 0, 0, size, size);
        const data = ctx.getImageData(0, 0, size, size).data;
        resolve({
          rgba: new Uint8Array(data.buffer.slice(0)),
          width: size,
          height: size,
        });
      } catch {
        resolve(null);
      }
    };
    img.onerror = () => resolve(null);
    img.src = src;
  });
}

let lastAppliedNativeIcon: AppIconId | null = null;

/**
 * Apply the chosen app icon to the webview favicon and (when running inside
 * Tauri desktop) dynamically update the native window/taskbar icon.
 */
export async function applyAppIcon(iconId: AppIconId): Promise<void> {
  const preset = getAppIconPreset(iconId);
  updateDocumentFavicon(preset.svg);

  if (!isTauriRuntime()) return;
  if (lastAppliedNativeIcon === preset.id) return;

  try {
    const raster = await rasterizeIconToRgba(preset.png, 128);
    if (!raster) return;
    const nativeImage = await TauriImage.new(raster.rgba, raster.width, raster.height);
    await getCurrentWindow().setIcon(nativeImage);
    lastAppliedNativeIcon = preset.id;
  } catch {
    // Gracefully ignore if window permission or icon API is unavailable in preview
  }
}
