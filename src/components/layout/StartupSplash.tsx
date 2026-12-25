import { useCallback, useEffect, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { getAppIconPreset, isValidAppIconId, type AppIconId } from "@/lib/app-icons";
import { trLang, type AppLanguage } from "@/lib/i18n";
import { isTauriRuntime, riffwaveApi } from "@/lib/riffwave-api";

export const SPLASH_W = 780;
export const SPLASH_H = 460;

const HERO_CX = SPLASH_W / 2;
const HERO_CY = 192;
const HERO_SIZE = 148;
const STAGE_END_T = 3.4;

const ALL_ICONS: AppIconId[] = ["blonde", "cream", "sage", "sakura", "cobalt", "obsidian"];

const ICON_GLOW_RGB: Record<AppIconId, string> = {
  blonde: "243, 208, 107",
  cream: "242, 232, 208",
  sage: "152, 208, 168",
  sakura: "238, 166, 174",
  cobalt: "126, 178, 245",
  obsidian: "212, 180, 104",
};

interface StringSpec {
  label: string;
  width: number;
  freq: number;
  amp: number;
  tokens: Array<[string, string]>;
}

// Standard guitar tuning (low E -> high e) with rock-and-roll dev easter eggs!
const STRINGS: StringSpec[] = [
  {
    label: "E",
    width: 3.0,
    freq: 30,
    amp: 8.5,
    tokens: [
      ["import", "rgb(198,120,255)"],
      [" { amp, overdrive } ", "rgb(232,234,238)"],
      ["from", "rgb(198,120,255)"],
      [' "riffwave"', "rgb(243,208,107)"],
    ],
  },
  {
    label: "A",
    width: 2.5,
    freq: 35,
    amp: 7.8,
    tokens: [
      ["const", "rgb(198,120,255)"],
      [" stage = amp.", "rgb(232,234,238)"],
      ["crank", "rgb(110,185,255)"],
      ["(", "rgb(232,234,238)"],
      ["11", "rgb(255,155,95)"],
      [") ", "rgb(232,234,238)"],
      ["// 音量直接拧爆到 11", "rgb(132,142,158)"],
    ],
  },
  {
    label: "D",
    width: 2.1,
    freq: 40,
    amp: 7.0,
    tokens: [
      ["const", "rgb(198,120,255)"],
      [" riff = ", "rgb(232,234,238)"],
      ["await", "rgb(198,120,255)"],
      [" agent.", "rgb(232,234,238)"],
      ["tune", "rgb(110,185,255)"],
      ["(", "rgb(232,234,238)"],
      ['"E A D G B e"', "rgb(243,208,107)"],
      [")", "rgb(232,234,238)"],
    ],
  },
  {
    label: "G",
    width: 1.7,
    freq: 46,
    amp: 6.3,
    tokens: [
      ["riff.", "rgb(232,234,238)"],
      ["on", "rgb(110,185,255)"],
      ["(", "rgb(232,234,238)"],
      ['"solo"', "rgb(243,208,107)"],
      [", () => crowd.", "rgb(232,234,238)"],
      ["scream", "rgb(110,185,255)"],
      ["())", "rgb(232,234,238)"],
    ],
  },
  {
    label: "B",
    width: 1.4,
    freq: 52,
    amp: 5.6,
    tokens: [
      ["while", "rgb(198,120,255)"],
      [" (encore) riff.", "rgb(232,234,238)"],
      ["play", "rgb(110,185,255)"],
      ["() ", "rgb(232,234,238)"],
      ["// 只要喊安可就不散场", "rgb(132,142,158)"],
    ],
  },
  {
    label: "e",
    width: 1.15,
    freq: 60,
    amp: 5.0,
    tokens: [
      ["export default", "rgb(198,120,255)"],
      [" riff ", "rgb(232,234,238)"],
      ["// 把声音开到最大发版", "rgb(132,142,158)"],
    ],
  },
];

function clamp(x: number, a = 0, b = 1): number {
  return Math.max(a, Math.min(b, x));
}
function seg(t: number, a: number, b: number): number {
  return clamp((t - a) / (b - a));
}
function easeOut(x: number): number {
  return 1 - (1 - x) ** 3;
}
function easeInOut(x: number): number {
  return x * x * (3 - 2 * x);
}
function easeIn(x: number): number {
  return x * x;
}
function lerp(a: number, b: number, x: number): number {
  return a + (b - a) * x;
}

function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new window.Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error(`Failed to load ${src}`));
    img.src = src;
  });
}

function drawRoundedRectPath(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number
) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

/**
 * Draw a razor-sharp vector guitar pick with RiffWave's signature wave cutout
 * directly with Bezier curves — mathematically crisp at every DPI.
 */
function drawVectorPick(
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  size: number,
  angleDeg: number,
  alpha: number,
  blackBlend: number
) {
  if (alpha <= 0.005) return;
  const r = Math.round(lerp(243, 24, blackBlend));
  const g = Math.round(lerp(208, 20, blackBlend));
  const b = Math.round(lerp(107, 16, blackBlend));
  const scale = size / 100;

  ctx.save();
  ctx.globalAlpha = alpha;
  ctx.translate(cx, cy);
  if (angleDeg !== 0) {
    ctx.rotate((angleDeg * Math.PI) / 180);
  }
  ctx.scale(scale, scale);

  // Subtle depth shadow
  if (blackBlend < 0.7) {
    ctx.shadowColor = `rgba(0, 0, 0, ${(1 - blackBlend) * 0.45})`;
    ctx.shadowBlur = 14;
    ctx.shadowOffsetY = 6;
  }

  ctx.fillStyle = `rgb(${r},${g},${b})`;

  // Upper wave half of the rounded triangular pick
  ctx.beginPath();
  ctx.moveTo(-42, 4);
  ctx.bezierCurveTo(-48, -14, -28, -32, 8, -39);
  ctx.bezierCurveTo(32, -44, 46, -34, 42, -12);
  ctx.bezierCurveTo(39, -3, 31, 4, 21, 5);
  ctx.bezierCurveTo(4, 7, -6, -12, -23, -8);
  ctx.bezierCurveTo(-32, -6, -38, -1, -42, 4);
  ctx.closePath();
  ctx.fill();

  // Lower wave half of the pick
  ctx.beginPath();
  ctx.moveTo(-38, 12);
  ctx.bezierCurveTo(-30, 5, -18, 0, -6, 6);
  ctx.bezierCurveTo(6, 12, 18, 19, 36, 10);
  ctx.bezierCurveTo(28, 28, 12, 42, -4, 44);
  ctx.bezierCurveTo(-20, 45, -34, 30, -38, 12);
  ctx.closePath();
  ctx.fill();

  ctx.restore();
}

function drawSprite(
  ctx: CanvasRenderingContext2D,
  img: HTMLImageElement,
  cx: number,
  cy: number,
  size: number,
  alpha = 1
) {
  if (alpha <= 0) return;
  ctx.save();
  ctx.globalAlpha = alpha;
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(img, cx - size / 2, cy - size / 2, size, size);
  ctx.restore();
}

interface StartupSplashProps {
  mode: "window" | "preview";
  targetIconId: AppIconId;
  language?: AppLanguage;
  cinematic?: boolean;
  onFlyingChange?: (flying: boolean) => void;
  onDone?: () => void;
}

interface FlyGeometry {
  startLeft: number;
  startTop: number;
  startSize: number;
  dx: number;
  dy: number;
  endScale: number;
}

export function StartupSplash({
  mode,
  targetIconId,
  language = "zh-CN",
  cinematic = false,
  onFlyingChange,
  onDone,
}: StartupSplashProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const cardRef = useRef<HTMLDivElement>(null);
  const finishedRef = useRef(false);
  const phaseRef = useRef<"playing" | "flying" | "done">("playing");
  const rafRef = useRef<number | null>(null);
  const doneTimerRef = useRef<number | null>(null);

  const [phase, setPhase] = useState<"playing" | "flying">("playing");
  const [flyGeom, setFlyGeom] = useState<FlyGeometry | null>(null);
  const [flyStarted, setFlyStarted] = useState(false);

  const targetPreset = getAppIconPreset(targetIconId);
  const prefersReducedMotion =
    typeof window !== "undefined" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  const cleanupTimers = useCallback(() => {
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    if (doneTimerRef.current !== null) {
      window.clearTimeout(doneTimerRef.current);
      doneTimerRef.current = null;
    }
  }, []);

  const finishWindowMode = useCallback(
    (skipHandoff: boolean) => {
      if (finishedRef.current) return;
      finishedRef.current = true;
      phaseRef.current = "done";
      cleanupTimers();
      void riffwaveApi.finishSplash({
        localCenterX: HERO_CX,
        localCenterY: HERO_CY,
        size: HERO_SIZE,
        skipHandoff,
      });
      onDone?.();
    },
    [cleanupTimers, onDone]
  );

  const finishPreviewMode = useCallback(
    (skipInstant: boolean) => {
      if (finishedRef.current) return;
      if (skipInstant || prefersReducedMotion) {
        finishedRef.current = true;
        phaseRef.current = "done";
        cleanupTimers();
        onFlyingChange?.(false);
        onDone?.();
        return;
      }
      if (phaseRef.current !== "playing") return;
      phaseRef.current = "flying";
      if (rafRef.current !== null) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }

      const cardRect = cardRef.current?.getBoundingClientRect();
      const logoEl = document.querySelector<HTMLElement>('[data-rw-brand-logo="true"]');
      const logoRect = logoEl?.getBoundingClientRect();

      if (!cardRect || !logoRect || logoRect.width === 0) {
        setPhase("flying");
        doneTimerRef.current = window.setTimeout(() => {
          finishedRef.current = true;
          onFlyingChange?.(false);
          onDone?.();
        }, 320);
        return;
      }

      const heroScreenCx = cardRect.left + HERO_CX * (cardRect.width / SPLASH_W);
      const heroScreenCy = cardRect.top + HERO_CY * (cardRect.height / SPLASH_H);
      const heroScreenSize = HERO_SIZE * (cardRect.width / SPLASH_W);
      const targetCx = logoRect.left + logoRect.width / 2;
      const targetCy = logoRect.top + logoRect.height / 2;

      onFlyingChange?.(true);
      setFlyGeom({
        startLeft: heroScreenCx - heroScreenSize / 2,
        startTop: heroScreenCy - heroScreenSize / 2,
        startSize: heroScreenSize,
        dx: targetCx - heroScreenCx,
        dy: targetCy - heroScreenCy,
        endScale: logoRect.width / heroScreenSize,
      });
      setPhase("flying");

      requestAnimationFrame(() => {
        requestAnimationFrame(() => {
          setFlyStarted(true);
        });
      });

      doneTimerRef.current = window.setTimeout(() => {
        finishedRef.current = true;
        onFlyingChange?.(false);
        onDone?.();
      }, 580);
    },
    [cleanupTimers, onDone, onFlyingChange, prefersReducedMotion]
  );

  const handleSkip = useCallback(() => {
    if (mode === "window") finishWindowMode(true);
    else finishPreviewMode(true);
  }, [finishPreviewMode, finishWindowMode, mode]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" || e.key === " " || e.key === "Enter") {
        e.preventDefault();
        handleSkip();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [handleSkip]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    let cancelled = false;
    const flashOrder = ALL_ICONS.filter((id) => id !== targetIconId);

    // Force at least 2x supersampling for ultra-crisp text, strings, and vector pick!
    const dpr = Math.min(Math.max(window.devicePixelRatio || 1, 2), 3);
    canvas.width = Math.round(SPLASH_W * dpr);
    canvas.height = Math.round(SPLASH_H * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    // Cinematic (hidden About-icon easter egg) plays unhurried full-length pacing
    const flashStep = cinematic ? 0.42 : 0.2;
    const flashStart = 1.56;
    const flashEnd = flashStart + flashOrder.length * flashStep;
    const wordStart = cinematic ? flashEnd - 0.16 : 2.32;
    const waveStart = wordStart + (cinematic ? 0.46 : 0.36);
    const waveGrowEnd = waveStart + (cinematic ? 0.62 : 0.44);
    const stageEndT = cinematic ? waveGrowEnd + 0.72 : STAGE_END_T;
    const introTimeScale = cinematic ? 0.58 : 1.0;

    const drawStage = (
      elapsedSec: number,
      loadedIcons: Partial<Record<AppIconId, HTMLImageElement>>,
      reduced = false
    ) => {
      // Base stage background
      ctx.fillStyle = "#0e0f14";
      ctx.fillRect(0, 0, SPLASH_W, SPLASH_H);

      // Slow down intro phase cleanly in cinematic mode while keeping theme flash step crisp
      const tIntro = elapsedSec < 1.56 / introTimeScale
        ? elapsedSec * introTimeScale
        : 1.56 + (elapsedSec - 1.56 / introTimeScale);
      const t = cinematic ? tIntro : elapsedSec;

      // Compute active theme glow color for ambient stage light
      let glowRgb = ICON_GLOW_RGB[targetIconId];
      let glowAlpha = 0.24;
      if (!reduced && t >= flashStart && t < flashEnd) {
        const idx = Math.min(Math.floor((t - flashStart) / flashStep), flashOrder.length - 1);
        const curFlashId = flashOrder[idx] ?? targetIconId;
        glowRgb = ICON_GLOW_RGB[curFlashId];
        glowAlpha = 0.3;
      }

      const rad = ctx.createRadialGradient(HERO_CX, SPLASH_H * 0.45, 0, HERO_CX, SPLASH_H * 0.45, 410);
      rad.addColorStop(0, `rgba(${glowRgb}, ${glowAlpha})`);
      rad.addColorStop(0.55, `rgba(${glowRgb}, ${glowAlpha * 0.28})`);
      rad.addColorStop(1, "rgba(14, 15, 20, 0)");
      ctx.fillStyle = rad;
      ctx.fillRect(0, 0, SPLASH_W, SPLASH_H);

      if (reduced) {
        const a = easeOut(seg(t, 0, 0.35));
        const finalImg = loadedIcons[targetIconId] ?? loadedIcons.blonde;
        if (finalImg) {
          drawSprite(ctx, finalImg, HERO_CX, HERO_CY, HERO_SIZE, a);
        }
        ctx.save();
        ctx.globalAlpha = a;
        ctx.fillStyle = "rgb(245, 242, 235)";
        ctx.font = '700 42px "Inter", "Plus Jakarta Sans", "Segoe UI", sans-serif';
        ctx.textAlign = "center";
        ctx.textBaseline = "top";
        ctx.fillText("riffwave", HERO_CX, 294);
        ctx.restore();
        return;
      }

      // 1. Mini Editor Chrome (traffic lights + main.riff + VOL 11 easter egg)
      const chromeAlpha = 1 - seg(t, 1.32, 1.66);
      if (chromeAlpha > 0) {
        const dots: Array<[number, string]> = [
          [24, "255, 95, 86"],
          [44, "255, 189, 46"],
          [64, "39, 201, 63"],
        ];
        for (const [cx, rgb] of dots) {
          ctx.beginPath();
          ctx.arc(cx, 22, 5.5, 0, Math.PI * 2);
          ctx.fillStyle = `rgba(${rgb}, ${0.86 * chromeAlpha})`;
          ctx.fill();
        }

        // Subtle tab pill: main.riff
        ctx.save();
        ctx.globalAlpha = chromeAlpha * 0.8;
        ctx.font = '500 11.5px "JetBrains Mono", "Cascadia Code", Consolas, monospace';
        ctx.textAlign = "left";
        ctx.textBaseline = "middle";
        ctx.fillStyle = "rgb(184, 190, 204)";
        ctx.fillText("main.riff", 88, 22);

        // Subtle rock telemetry easter egg on right
        ctx.textAlign = "right";
        ctx.fillStyle = "rgba(243, 208, 107, 0.72)";
        ctx.fillText("128 BPM · 4/4 · VOL 11", SPLASH_W - 22, 22);
        ctx.restore();

        ctx.beginPath();
        ctx.moveTo(0, 44);
        ctx.lineTo(SPLASH_W, 44);
        ctx.strokeStyle = `rgba(90, 98, 114, ${0.42 * chromeAlpha})`;
        ctx.lineWidth = 1;
        ctx.stroke();
      }

      // 2. Subtle fretboard inlay dots behind strings
      const fretAlpha = seg(t, 0.05, 0.4) * (1 - seg(t, 1.24, 1.56));
      if (fretAlpha > 0) {
        ctx.fillStyle = `rgba(238, 228, 202, ${0.055 * fretAlpha})`;
        for (const fx of [260, 405, 550]) {
          ctx.beginPath();
          ctx.arc(fx, 212, 5.5, 0, Math.PI * 2);
          ctx.fill();
        }
        // 12th-fret double dot
        for (const fy of [154, 270]) {
          ctx.beginPath();
          ctx.arc(690, fy, 5, 0, Math.PI * 2);
          ctx.fill();
        }
      }

      // 3. Pick path: diagonal strum across E-A-D-G-B-e, then arc to center icon
      let pickX = 165;
      let pickY = 74;
      let pickAngle = -28;
      let pickSize = 152;
      let pickAlpha = 0;
      let pickBlackBlend = 0;

      if (t < 1.08) {
        const p = easeIn(seg(t, 0.36, 1.08));
        pickX = lerp(165, 620, p);
        pickY = lerp(74, 360, p);
        pickAngle = lerp(-28, 20, p);
        pickSize = 152;
        pickAlpha = seg(t, 0.28, 0.42);
        pickBlackBlend = 0;
      } else {
        const p = easeInOut(seg(t, 1.08, 1.5));
        pickX = lerp(620, HERO_CX, p);
        pickY = lerp(360, HERO_CY, p) - Math.sin(p * Math.PI) * 58;
        pickAngle = lerp(20, 0, p);
        pickSize = lerp(152, 118, p);
        pickAlpha = 1 - seg(t, 1.42, 1.58);
        pickBlackBlend = seg(t, 1.24, 1.48);
      }

      // 4. Six strings labeled E A D G B e with rock-and-roll code lines
      ctx.textBaseline = "top";
      ctx.textAlign = "left";
      for (let i = 0; i < STRINGS.length; i++) {
        const spec = STRINGS[i];
        const y0 = 92 + i * 48;
        const crossT = 0.46 + i * 0.095;
        const dt = t - crossT;
        const vib = dt > 0 ? spec.amp * Math.exp(-dt * 3.1) * Math.sin(dt * spec.freq) : 0;
        const lit = seg(t, crossT, crossT + 0.14);
        const alpha =
          seg(t, 0.04 + i * 0.045, 0.3 + i * 0.045) * (1 - seg(t, 1.24, 1.56));
        if (alpha <= 0) continue;

        // Guitar string line (graduated bass -> treble thickness)
        ctx.beginPath();
        for (let x = 64; x <= SPLASH_W - 64; x += 6) {
          const env = Math.sin((Math.PI * (x - 64)) / (SPLASH_W - 128));
          const sy = y0 + 28 + vib * env;
          if (x === 64) ctx.moveTo(x, sy);
          else ctx.lineTo(x, sy);
        }
        ctx.strokeStyle = `rgba(238, 228, 202, ${alpha * lerp(0.28, 0.84, lit)})`;
        ctx.lineWidth = spec.width;
        ctx.stroke();

        // Standard tuning note label (E A D G B e) lights up gold when strummed!
        ctx.font = '600 16px "JetBrains Mono", "Cascadia Code", Consolas, monospace';
        const lr = Math.round(lerp(116, 243, lit));
        const lg = Math.round(lerp(126, 208, lit));
        const lb = Math.round(lerp(142, 107, lit));
        ctx.fillStyle = `rgba(${lr}, ${lg}, ${lb}, ${alpha})`;
        ctx.fillText(spec.label, 96, y0 + 2 + vib);

        // Code line tokens dim until strummed (with crisp CJK fallback for Chinese rock comments)
        ctx.font =
          '400 16.5px "JetBrains Mono", "Cascadia Code", Consolas, "Microsoft YaHei", "PingFang SC", sans-serif';
        const dim = lerp(0.4, 1.0, lit);
        let tx = 132;
        for (const [text, rgbStr] of spec.tokens) {
          const parts = rgbStr.match(/\d+/g);
          if (parts && parts.length === 3) {
            const cr = Math.round(Number(parts[0]) * dim);
            const cg = Math.round(Number(parts[1]) * dim);
            const cb = Math.round(Number(parts[2]) * dim);
            ctx.fillStyle = `rgba(${cr}, ${cg}, ${cb}, ${alpha})`;
          } else {
            ctx.fillStyle = `rgba(232, 234, 238, ${alpha * dim})`;
          }
          ctx.fillText(text, tx, y0 + 1 + vib);
          tx += ctx.measureText(text).width;
        }
      }

      // 5. Icon tile lands, flashes 5 theme colors at a comfortable 200ms beat, settles on user's icon
      const tileP = easeOut(seg(t, 1.28, 1.56));
      if (tileP > 0) {
        let size = lerp(108, HERO_SIZE, tileP);
        let iconId: AppIconId = targetIconId;

        if (t < flashStart) {
          iconId = targetIconId;
        } else if (t < flashEnd) {
          const segIdx = Math.min(Math.floor((t - flashStart) / flashStep), flashOrder.length - 1);
          const localP = ((t - flashStart) % flashStep) / flashStep;
          iconId = flashOrder[segIdx] ?? targetIconId;
          size *= lerp(1.045, 1.0, easeOut(localP));
        } else {
          iconId = targetIconId;
          size *= lerp(1.065, 1.0, easeOut(seg(t, flashEnd, flashEnd + 0.26)));
        }

        // Soft ambient drop shadow
        ctx.save();
        ctx.shadowColor = `rgba(0, 0, 0, ${0.52 * tileP})`;
        ctx.shadowBlur = 24;
        ctx.shadowOffsetY = 11;
        drawRoundedRectPath(
          ctx,
          HERO_CX - size / 2 + 5,
          HERO_CY - size / 2 + 5,
          size - 10,
          size - 10,
          size * 0.22
        );
        ctx.fillStyle = `rgba(0, 0, 0, ${0.38 * tileP})`;
        ctx.fill();
        ctx.restore();

        const iconImg = loadedIcons[iconId] ?? loadedIcons.blonde;
        if (iconImg) {
          drawSprite(ctx, iconImg, HERO_CX, HERO_CY, size, tileP);
        }
      }

      // 6. Crisp vector pick with motion trail during diagonal strum
      if (pickAlpha > 0) {
        if (t > 0.4 && t < 1.08) {
          for (let k = 1; k <= 3; k++) {
            drawVectorPick(
              ctx,
              pickX - k * 18,
              pickY - k * 11,
              pickSize,
              pickAngle,
              (pickAlpha * 0.12) / k,
              0
            );
          }
        }
        drawVectorPick(ctx, pickX, pickY, pickSize, pickAngle, pickAlpha, pickBlackBlend);
      }

      // 7. Wordmark "riffwave" rises letter by letter + expanding golden waveform
      const word = "riffwave";
      ctx.font = '700 42px "Inter", "Plus Jakarta Sans", "Segoe UI", sans-serif';
      ctx.textAlign = "left";
      ctx.textBaseline = "top";
      const widths = Array.from(word).map((c) => ctx.measureText(c).width);
      const totalW = widths.reduce((sum, w) => sum + w, 0) + 3.5 * (word.length - 1);
      let wx = HERO_CX - totalW / 2;

      for (let i = 0; i < word.length; i++) {
        const p = easeOut(seg(t, wordStart + i * (cinematic ? 0.08 : 0.055), wordStart + 0.4 + i * (cinematic ? 0.08 : 0.055)));
        if (p > 0) {
          ctx.fillStyle = `rgba(245, 242, 235, ${p})`;
          ctx.fillText(word[i], wx, 294 + (1 - p) * 14);
        }
        wx += widths[i] + 3.5;
      }

      const wp = easeOut(seg(t, waveStart, waveGrowEnd));
      if (wp > 0) {
        ctx.beginPath();
        const half = Math.floor(172 * wp);
        let first = true;
        for (let dx = -half; dx <= half; dx += 2) {
          const env = 1 - Math.abs(dx) / 172;
          const wy = 362 + 6.5 * env * Math.sin(dx / 10 - (t - waveStart) * 6.5);
          if (first) {
            ctx.moveTo(HERO_CX + dx, wy);
            first = false;
          } else {
            ctx.lineTo(HERO_CX + dx, wy);
          }
        }
        ctx.strokeStyle = "rgba(243, 208, 107, 0.9)";
        ctx.lineWidth = 2.4;
        ctx.lineCap = "round";
        ctx.stroke();
      }
    };

    const run = async () => {
      const loadedIcons: Partial<Record<AppIconId, HTMLImageElement>> = {};
      const results = await Promise.allSettled(
        ALL_ICONS.map(async (id) => ({ id, img: await loadImage(getAppIconPreset(id).png) }))
      );
      if (cancelled) return;
      for (const r of results) {
        if (r.status === "fulfilled") loadedIcons[r.value.id] = r.value.img;
      }

      // Draw Frame 0 BEFORE revealing the standalone splash window -> ZERO white/black flash!
      drawStage(0, loadedIcons, prefersReducedMotion);
      if (mode === "window") {
        await riffwaveApi.notifySplashReady().catch(() => undefined);
      }

      const startTime = performance.now();
      const tick = (now: number) => {
        if (cancelled || phaseRef.current !== "playing") return;
        const elapsed = (now - startTime) / 1000;

        if (prefersReducedMotion) {
          drawStage(elapsed, loadedIcons, true);
          if (elapsed >= 0.85) {
            if (mode === "window") finishWindowMode(true);
            else finishPreviewMode(true);
            return;
          }
          rafRef.current = requestAnimationFrame(tick);
          return;
        }

        if (elapsed >= stageEndT + (cinematic ? 1.56 / introTimeScale - 1.56 : 0)) {
          drawStage(stageEndT + (cinematic ? 1.56 / introTimeScale - 1.56 : 0), loadedIcons, false);
          if (mode === "window") finishWindowMode(false);
          else finishPreviewMode(false);
          return;
        }
        drawStage(elapsed, loadedIcons, false);
        rafRef.current = requestAnimationFrame(tick);
      };
      rafRef.current = requestAnimationFrame(tick);
    };

    void run();
    return () => {
      cancelled = true;
      cleanupTimers();
    };
  }, [cinematic, cleanupTimers, finishPreviewMode, finishWindowMode, mode, prefersReducedMotion, targetIconId]);

  if (mode === "window") {
    return (
      <div
        className="w-screen h-screen overflow-hidden relative select-none"
        style={{ backgroundColor: "#0e0f14" }}
        onClick={handleSkip}
        role="presentation"
      >
        <canvas ref={canvasRef} className="w-full h-full block" />
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            handleSkip();
          }}
          className="fixed bottom-3.5 right-4 px-2.5 py-1 rounded-full text-[11px] font-medium border cursor-pointer transition-opacity hover:opacity-100 opacity-65"
          style={{
            backgroundColor: "rgba(24, 26, 33, 0.72)",
            borderColor: "rgba(255, 255, 255, 0.14)",
            color: "rgba(245, 242, 235, 0.9)",
          }}
        >
          {trLang(language, "跳过 (Esc)", "Skip (Esc)")}
        </button>
      </div>
    );
  }

  return (
    <div
      className="fixed inset-0 z-[9999] flex items-center justify-center select-none"
      style={{
        pointerEvents: phase === "flying" ? "none" : "auto",
      }}
      onClick={handleSkip}
      role="presentation"
    >
      {/* Subtle blurred scrim behind compact floating splash card */}
      <div
        className="absolute inset-0"
        style={{
          backgroundColor: "rgba(7, 8, 12, 0.52)",
          backdropFilter: "blur(8px)",
          opacity: phase === "flying" ? 0 : 1,
          transition: "opacity 360ms cubic-bezier(0.22, 1, 0.36, 1)",
        }}
      />

      {/* Compact 780x460 floating splash window card */}
      <div
        ref={cardRef}
        className="relative overflow-hidden rounded-[16px] border"
        style={{
          width: `min(${SPLASH_W}px, calc(100vw - 32px))`,
          aspectRatio: `${SPLASH_W} / ${SPLASH_H}`,
          backgroundColor: "#0e0f14",
          borderColor: "rgba(255, 255, 255, 0.11)",
          boxShadow: "0 30px 90px rgba(0, 0, 0, 0.65)",
          opacity: phase === "flying" ? 0 : 1,
          transform: phase === "flying" ? "scale(0.96)" : "scale(1)",
          transition:
            "opacity 320ms cubic-bezier(0.22, 1, 0.36, 1), transform 320ms cubic-bezier(0.22, 1, 0.36, 1)",
        }}
      >
        <canvas ref={canvasRef} className="w-full h-full block" />
        {phase === "playing" && (
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              handleSkip();
            }}
            className="absolute bottom-3.5 right-4 px-2.5 py-1 rounded-full text-[11px] font-medium border cursor-pointer transition-opacity hover:opacity-100 opacity-70"
            style={{
              backgroundColor: "rgba(24, 26, 33, 0.76)",
              borderColor: "rgba(255, 255, 255, 0.15)",
              color: "rgba(245, 242, 235, 0.92)",
            }}
          >
            {trLang(language, "跳过 (Esc)", "Skip (Esc)")}
          </button>
        )}
      </div>

      {phase === "flying" && flyGeom && (
        <img
          src={targetPreset.png}
          alt="RiffWave"
          style={{
            position: "fixed",
            left: flyGeom.startLeft,
            top: flyGeom.startTop,
            width: flyGeom.startSize,
            height: flyGeom.startSize,
            transformOrigin: "center center",
            transform: flyStarted
              ? `translate3d(${flyGeom.dx}px, ${flyGeom.dy}px, 0) scale(${flyGeom.endScale})`
              : "translate3d(0, 0, 0) scale(1)",
            transition: "transform 560ms cubic-bezier(0.22, 1, 0.36, 1)",
            willChange: "transform",
            pointerEvents: "none",
          }}
        />
      )}
    </div>
  );
}

interface SplashHandoffEvent {
  startCenterX: number;
  startCenterY: number;
  startSize: number;
  iconId: string;
  skipHandoff: boolean;
}

/**
 * Mounted inside the main window: catches the exact splash icon coordinates
 * when the standalone splash window hands off, then flies it cleanly into the
 * TopHeader logo (`[data-rw-brand-logo="true"]`).
 */
export function SplashIconHandoff({
  onFlyingChange,
}: {
  onFlyingChange: (flying: boolean) => void;
}) {
  const [fly, setFly] = useState<{
    iconId: AppIconId;
    geom: FlyGeometry;
    started: boolean;
  } | null>(null);
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    if (!isTauriRuntime()) return;
    let mounted = true;
    let unlisten: (() => void) | null = null;

    void listen<SplashHandoffEvent>("riffwave:splash-handoff", (ev) => {
      if (!mounted) return;
      const p = ev.payload;
      if (!p || p.skipHandoff) {
        onFlyingChange(false);
        return;
      }

      const iconId: AppIconId = isValidAppIconId(p.iconId) ? p.iconId : "blonde";
      const logoEl = document.querySelector<HTMLElement>('[data-rw-brand-logo="true"]');
      const rect = logoEl?.getBoundingClientRect();
      if (!rect || rect.width === 0 || rect.height === 0) {
        onFlyingChange(false);
        return;
      }

      const startSize = Math.max(40, p.startSize || HERO_SIZE);
      const targetCx = rect.left + rect.width / 2;
      const targetCy = rect.top + rect.height / 2;

      onFlyingChange(true);
      setFly({
        iconId,
        geom: {
          startLeft: p.startCenterX - startSize / 2,
          startTop: p.startCenterY - startSize / 2,
          startSize,
          dx: targetCx - p.startCenterX,
          dy: targetCy - p.startCenterY,
          endScale: rect.width / startSize,
        },
        started: false,
      });

      requestAnimationFrame(() => {
        requestAnimationFrame(() => {
          if (mounted) {
            setFly((cur) => (cur ? { ...cur, started: true } : null));
          }
        });
      });

      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
      timerRef.current = window.setTimeout(() => {
        if (mounted) {
          setFly(null);
          onFlyingChange(false);
        }
      }, 610);
    }).then((fn) => {
      if (mounted) unlisten = fn;
      else fn();
    });

    return () => {
      mounted = false;
      unlisten?.();
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    };
  }, [onFlyingChange]);

  if (!fly) return null;
  const preset = getAppIconPreset(fly.iconId);

  return (
    <img
      src={preset.png}
      alt="RiffWave"
      style={{
        position: "fixed",
        zIndex: 9999,
        left: fly.geom.startLeft,
        top: fly.geom.startTop,
        width: fly.geom.startSize,
        height: fly.geom.startSize,
        transformOrigin: "center center",
        transform: fly.started
          ? `translate3d(${fly.geom.dx}px, ${fly.geom.dy}px, 0) scale(${fly.geom.endScale})`
          : "translate3d(0, 0, 0) scale(1)",
        transition: "transform 580ms cubic-bezier(0.22, 1, 0.36, 1)",
        willChange: "transform",
        pointerEvents: "none",
      }}
    />
  );
}
