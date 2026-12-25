import { useEffect, useRef } from "react";

export type VanishEffectId =
  | "shatter"
  | "dev_rm_rf"
  | "dev_compile"
  | "ai_tokenize"
  | "rock_pick_strum"
  | "rock_amp_blast";

export type SummonEffectId =
  | "reassemble"
  | "dev_checkout"
  | "dev_hot_reload"
  | "ai_materialize"
  | "rock_power_chord"
  | "rock_amp_poweron";

export type ModuleFxEffectId = VanishEffectId | SummonEffectId;

const ALL_EFFECTS: readonly VanishEffectId[] = [
  "shatter",
  "dev_rm_rf",
  "dev_compile",
  "ai_tokenize",
  "rock_pick_strum",
  "rock_amp_blast",
] as const;

const ALL_SUMMON_EFFECTS: readonly SummonEffectId[] = [
  "reassemble",
  "dev_checkout",
  "dev_hot_reload",
  "ai_materialize",
  "rock_power_chord",
  "rock_amp_poweron",
] as const;

let lastPickedEffect: VanishEffectId | null = null;
let lastPickedSummonEffect: SummonEffectId | null = null;

/**
 * Picks a vanish animation completely at random with no user preference.
 * Avoids repeating entries in `exclude` and the immediately preceding burst.
 */
export function pickRandomVanishEffect(
  exclude?: readonly VanishEffectId[]
): VanishEffectId {
  const blocked = new Set<VanishEffectId>(exclude ?? []);
  if (lastPickedEffect && blocked.size < ALL_EFFECTS.length - 1) {
    blocked.add(lastPickedEffect);
  }
  const candidates = ALL_EFFECTS.filter((id) => !blocked.has(id));
  const pool = candidates.length > 0 ? candidates : ALL_EFFECTS;
  const chosen = pool[Math.floor(Math.random() * pool.length)];
  lastPickedEffect = chosen;
  return chosen;
}

/**
 * Picks a summon (enable) animation completely at random with no user preference.
 * Avoids repeating entries in `exclude` and the immediately preceding summon.
 */
export function pickRandomSummonEffect(
  exclude?: readonly SummonEffectId[]
): SummonEffectId {
  const blocked = new Set<SummonEffectId>(exclude ?? []);
  if (lastPickedSummonEffect && blocked.size < ALL_SUMMON_EFFECTS.length - 1) {
    blocked.add(lastPickedSummonEffect);
  }
  const candidates = ALL_SUMMON_EFFECTS.filter((id) => !blocked.has(id));
  const pool = candidates.length > 0 ? candidates : ALL_SUMMON_EFFECTS;
  const chosen = pool[Math.floor(Math.random() * pool.length)];
  lastPickedSummonEffect = chosen;
  return chosen;
}

export interface VanishBurstRequest {
  key: string;
  kind?: "vanish" | "summon";
  effectId: ModuleFxEffectId;
  rect: { left: number; top: number; width: number; height: number };
  shortLabel: string;
}

interface ThemePalette {
  isDark: boolean;
  accent: string;
  elevated: string;
  border: string;
  text: string;
  muted: string;
  cyan: string;
  violet: string;
  ok: string;
  warn: string;
  synKw: string;
  synFn: string;
  synStr: string;
  synNum: string;
}

function readThemePalette(): ThemePalette {
  const root = document.documentElement;
  const style = getComputedStyle(root);
  const pick = (name: string, fallback: string) =>
    style.getPropertyValue(name).trim() || fallback;
  const isDark = root.getAttribute("data-theme") !== "light";
  return {
    isDark,
    accent: pick("--accent-primary", "#e56b24"),
    elevated: pick("--bg-elevated", isDark ? "#17191e" : "#faf9f5"),
    border: pick("--border-strong", isDark ? "rgba(255,255,255,0.22)" : "rgba(30,29,26,0.25)"),
    text: pick("--text-primary", isDark ? "#f1f2f4" : "#1e1d1a"),
    muted: pick("--text-muted", isDark ? "#727885" : "#76736a"),
    cyan: pick("--accent-cyan", isDark ? "#58a6ff" : "#2a6ea6"),
    violet: pick("--accent-violet", isDark ? "#9e8cfc" : "#6b53a6"),
    ok: pick("--status-ok", isDark ? "#34c77b" : "#247854"),
    warn: pick("--status-warn", isDark ? "#e5a534" : "#b67218"),
    synKw: pick("--syn-kw", isDark ? "#c792ea" : "#8b3e82"),
    synFn: pick("--syn-fn", isDark ? "#79b8ff" : "#235d96"),
    synStr: pick("--syn-str", isDark ? "#85d49e" : "#2a734f"),
    synNum: pick("--syn-num", isDark ? "#f5a97f" : "#b85226"),
  };
}

const clamp = (x: number, min = 0, max = 1) => Math.max(min, Math.min(max, x));
const rand = (min: number, max: number) => min + Math.random() * (max - min);
const easeOutCubic = (x: number) => 1 - (1 - x) ** 3;
const easeOutQuart = (x: number) => 1 - (1 - x) ** 4;

interface Shard {
  pts: Array<[number, number]>;
  ox: number;
  oy: number;
  vx: number;
  vy: number;
  rot: number;
  vRot: number;
  scale: number;
  alpha: number;
  tint: string;
  highlight: boolean;
}

interface GlyphParticle {
  text: string;
  x: number;
  y: number;
  vx: number;
  vy: number;
  size: number;
  color: string;
  delay: number;
  life: number;
  rot: number;
  vRot: number;
}

interface GlitchBar {
  yOff: number;
  h: number;
  shift: number;
  speed: number;
  color: string;
  delay: number;
}

interface CompileBlock {
  x: number;
  y: number;
  w: number;
  h: number;
  vx: number;
  vy: number;
  delay: number;
  color: string;
  rot: number;
  vRot: number;
  isTrace: boolean;
  traceLen: number;
  traceAngle: number;
}

interface TokenPill {
  label: string;
  x0: number;
  y0: number;
  x: number;
  y: number;
  vx: number;
  vy: number;
  r: number;
  color: string;
  isOrb: boolean;
  delay: number;
  linkTo: number;
}

interface SparkParticle {
  x: number;
  y: number;
  vx: number;
  vy: number;
  size: number;
  color: string;
  life: number;
  gravity: number;
}

interface EqBar {
  xOff: number;
  w: number;
  baseH: number;
  peakH: number;
  freq: number;
  phase: number;
  color: string;
}

interface ActiveBurst {
  key: string;
  kind: "vanish" | "summon";
  effectId: ModuleFxEffectId;
  rect: { left: number; top: number; width: number; height: number };
  cx: number;
  cy: number;
  palette: ThemePalette;
  elapsed: number;
  duration: number;
  shards: Shard[];
  glyphs: GlyphParticle[];
  bars: GlitchBar[];
  blocks: CompileBlock[];
  tokens: TokenPill[];
  sparks: SparkParticle[];
  eqBars: EqBar[];
  strings: Array<{ yOff: number; width: number; freq: number; amp: number; delay: number; color: string }>;
  fractures: Array<Array<[number, number]>>;
}

function buildActiveBurst(req: VanishBurstRequest): ActiveBurst {
  const palette = readThemePalette();
  const { rect, effectId } = req;
  const kind = req.kind ?? "vanish";
  const cx = rect.left + rect.width / 2;
  const cy = rect.top + rect.height / 2;

  const burst: ActiveBurst = {
    key: req.key,
    kind,
    effectId,
    rect,
    cx,
    cy,
    palette,
    elapsed: 0,
    duration: 720,
    shards: [],
    glyphs: [],
    bars: [],
    blocks: [],
    tokens: [],
    sparks: [],
    eqBars: [],
    strings: [],
    fractures: [],
  };

  if (effectId === "shatter") {
    burst.duration = 720;
    const cols = 4;
    const rows = 4;
    const jitterPts: Array<Array<[number, number]>> = [];
    for (let r = 0; r <= rows; r++) {
      const row: Array<[number, number]> = [];
      for (let c = 0; c <= cols; c++) {
        const edgeX = c === 0 || c === cols;
        const edgeY = r === 0 || r === rows;
        const x = (c / cols - 0.5) * rect.width + (edgeX ? 0 : rand(-4.5, 4.5));
        const y = (r / rows - 0.5) * rect.height + (edgeY ? 0 : rand(-4.5, 4.5));
        row.push([x, y]);
      }
      jitterPts.push(row);
    }
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        const p00 = jitterPts[r][c];
        const p10 = jitterPts[r][c + 1];
        const p11 = jitterPts[r + 1][c + 1];
        const p01 = jitterPts[r + 1][c];
        const tris: Array<Array<[number, number]>> =
          (r + c) % 2 === 0 ? [[p00, p10, p11], [p00, p11, p01]] : [[p00, p10, p01], [p10, p11, p01]];
        for (const tri of tris) {
          if (burst.shards.length >= 20 && Math.random() > 0.35) continue;
          const mx = (tri[0][0] + tri[1][0] + tri[2][0]) / 3;
          const my = (tri[0][1] + tri[1][1] + tri[2][1]) / 3;
          const local: Array<[number, number]> = tri.map(([px, py]) => [px - mx, py - my]);
          const radialX = mx / (rect.width * 0.5);
          const radialY = my / (rect.height * 0.5);
          const highlight = Math.random() > 0.62;
          burst.shards.push({
            pts: local,
            ox: cx + mx,
            oy: cy + my,
            vx: radialX * rand(80, 170) + rand(55, 165),
            vy: radialY * rand(60, 130) - rand(55, 150),
            rot: 0,
            vRot: rand(-8, 8),
            scale: rand(0.92, 1.06),
            alpha: 1,
            tint: highlight ? palette.accent : palette.elevated,
            highlight,
          });
        }
      }
    }
    // 5 crisp crack rays radiating from center
    for (let i = 0; i < 6; i++) {
      const baseAngle = (i / 6) * Math.PI * 2 + rand(-0.22, 0.22);
      const pts: Array<[number, number]> = [[cx, cy]];
      let px = cx;
      let py = cy;
      for (let s = 1; s <= 3; s++) {
        const len = s * rand(9, 13);
        const a = baseAngle + rand(-0.28, 0.28);
        px += Math.cos(a) * len;
        py += Math.sin(a) * len;
        pts.push([px, py]);
      }
      burst.fractures.push(pts);
    }
    for (let i = 0; i < 16; i++) {
      burst.sparks.push({
        x: cx + rand(-rect.width * 0.4, rect.width * 0.4),
        y: cy + rand(-rect.height * 0.4, rect.height * 0.4),
        vx: rand(60, 260),
        vy: rand(-160, 90),
        size: rand(1.4, 2.8),
        color: i % 3 === 0 ? palette.accent : palette.text,
        life: rand(0.45, 0.72),
        gravity: 340,
      });
    }
  } else if (effectId === "dev_rm_rf") {
    burst.duration = 700;
    const barColors = [palette.cyan, palette.accent, palette.text, palette.synKw, palette.synStr, palette.warn];
    for (let i = 0; i < 6; i++) {
      burst.bars.push({
        yOff: (i / 6 - 0.5) * rect.height + 2,
        h: Math.max(4, rect.height / 6 - 1.5),
        shift: rand(10, 28) * (i % 2 === 0 ? 1 : 0.65),
        speed: rand(140, 290),
        color: barColors[i % barColors.length],
        delay: i * 18,
      });
    }
    const tokens = ["rm -rf", "SIGKILL", "0x00", "EOF", "</>", "null", "^C", "∅", "EXIT 0", "drop()", "unset", "del"];
    const tColors = [palette.synKw, palette.synFn, palette.synStr, palette.synNum, palette.accent, palette.cyan];
    for (let i = 0; i < 14; i++) {
      burst.glyphs.push({
        text: tokens[i % tokens.length],
        x: cx + rand(-rect.width * 0.35, rect.width * 0.35),
        y: cy + rand(-rect.height * 0.42, rect.height * 0.42),
        vx: rand(80, 230),
        vy: rand(-75, 65),
        size: rand(9.5, 11.5),
        color: tColors[i % tColors.length],
        delay: rand(0, 90),
        life: rand(0.48, 0.68),
        rot: rand(-0.14, 0.14),
        vRot: rand(-0.5, 0.5),
      });
    }
  } else if (effectId === "dev_compile") {
    burst.duration = 740;
    const cols = 6;
    const rows = 6;
    const cw = rect.width / cols;
    const ch = rect.height / rows;
    const bColors = [palette.accent, palette.cyan, palette.ok, palette.synKw, palette.text];
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        const wave = ((cols - 1 - c) + r) / (cols + rows - 2);
        const isTrace = Math.random() > 0.72;
        const traceAngle = Math.floor(rand(0, 4)) * (Math.PI / 4) - Math.PI / 4;
        burst.blocks.push({
          x: rect.left + c * cw + cw / 2,
          y: rect.top + r * ch + ch / 2,
          w: cw - 1.2,
          h: ch - 1.2,
          vx: rand(70, 210) + wave * 45,
          vy: rand(-110, 80) - (1 - wave) * 35,
          delay: wave * 170 + rand(0, 24),
          color: bColors[(r * 3 + c) % bColors.length],
          rot: 0,
          vRot: rand(-3.5, 3.5),
          isTrace,
          traceLen: rand(14, 34),
          traceAngle,
        });
      }
    }
    const micro = ["0", "1", "λ", "{}", "->", "0x"];
    for (let i = 0; i < 12; i++) {
      burst.glyphs.push({
        text: micro[i % micro.length],
        x: cx + rand(-rect.width * 0.35, rect.width * 0.35),
        y: cy + rand(-rect.height * 0.38, rect.height * 0.38),
        vx: rand(95, 220),
        vy: rand(-95, 55),
        size: rand(9, 11),
        color: i % 2 === 0 ? palette.ok : palette.cyan,
        delay: rand(20, 140),
        life: rand(0.45, 0.7),
        rot: 0,
        vRot: rand(-0.6, 0.6),
      });
    }
  } else if (effectId === "ai_tokenize") {
    burst.duration = 760;
    const labels = ["[EOS]", "⟨tok⟩", "0.94", "attn", "vec", "embed", "cls", "kv∅", "eos", "pad"];
    const pColors = [palette.violet, palette.cyan, palette.accent, palette.ok];
    for (let i = 0; i < 14; i++) {
      const x0 = cx + rand(-rect.width * 0.4, rect.width * 0.4);
      const y0 = cy + rand(-rect.height * 0.42, rect.height * 0.42);
      const isOrb = i % 2 === 1;
      burst.tokens.push({
        label: labels[i % labels.length],
        x0,
        y0,
        x: x0,
        y: y0,
        vx: rand(55, 195),
        vy: rand(-150, -35),
        r: isOrb ? rand(2.8, 5.2) : 0,
        color: pColors[i % pColors.length],
        isOrb,
        delay: rand(0, 110),
        linkTo: i > 0 && Math.random() > 0.38 ? Math.floor(Math.random() * i) : -1,
      });
    }
    for (let i = 0; i < 10; i++) {
      burst.sparks.push({
        x: cx + rand(-14, 14),
        y: cy + rand(-18, 18),
        vx: rand(40, 175),
        vy: rand(-130, -25),
        size: rand(1.5, 2.8),
        color: i % 2 === 0 ? palette.violet : palette.cyan,
        life: rand(0.5, 0.76),
        gravity: -40,
      });
    }
  } else if (effectId === "rock_pick_strum") {
    burst.duration = 740;
    const sColors = [palette.warn, palette.accent, palette.text, palette.cyan];
    for (let i = 0; i < 4; i++) {
      burst.strings.push({
        yOff: (i / 3 - 0.5) * (rect.height * 0.64),
        width: 2.6 - i * 0.42,
        freq: 36 + i * 9,
        amp: 7.5 - i * 1.1,
        delay: i * 32,
        color: sColors[i % sColors.length],
      });
    }
    const notes = ["♪", "♫", "⚡", "E", "A", "D"];
    for (let i = 0; i < 9; i++) {
      burst.glyphs.push({
        text: notes[i % notes.length],
        x: cx + rand(-8, 16),
        y: cy + rand(-rect.height * 0.32, rect.height * 0.32),
        vx: rand(85, 240),
        vy: rand(-145, 35),
        size: rand(11, 14),
        color: i % 2 === 0 ? palette.warn : palette.accent,
        delay: 40 + i * 24,
        life: rand(0.45, 0.68),
        rot: rand(-0.35, 0.35),
        vRot: rand(-2.2, 2.2),
      });
    }
    for (let i = 0; i < 18; i++) {
      burst.sparks.push({
        x: cx + rand(-12, 16),
        y: cy + rand(-rect.height * 0.35, rect.height * 0.35),
        vx: rand(95, 290),
        vy: rand(-165, 110),
        size: rand(1.6, 3.2),
        color: i % 3 === 0 ? palette.warn : palette.accent,
        life: rand(0.38, 0.68),
        gravity: 280,
      });
    }
  } else if (effectId === "rock_amp_blast") {
    // rock_amp_blast
    burst.duration = 720;
    for (let i = 0; i < 7; i++) {
      const ratio = i / 6;
      const color =
        i >= 5 ? palette.accent : i >= 3 ? palette.warn : palette.ok;
      burst.eqBars.push({
        xOff: (ratio - 0.5) * (rect.width * 0.88),
        w: 3.5,
        baseH: rand(8, 16),
        peakH: rand(26, 46),
        freq: rand(20, 34),
        phase: rand(0, Math.PI * 2),
        color,
      });
    }
    for (let i = 0; i < 20; i++) {
      const angle = rand(-Math.PI * 0.75, Math.PI * 0.45);
      const spd = rand(95, 260);
      burst.sparks.push({
        x: cx + rand(-10, 14),
        y: cy + rand(-14, 14),
        vx: Math.abs(Math.cos(angle)) * spd + 35,
        vy: Math.sin(angle) * spd - 35,
        size: rand(1.8, 3.6),
        color: i % 2 === 0 ? palette.accent : palette.warn,
        life: rand(0.4, 0.7),
        gravity: 240,
      });
    }
  } else if (effectId === "reassemble") {
    burst.duration = 720;
    const cols = 4;
    const rows = 4;
    const jitterPts: Array<Array<[number, number]>> = [];
    for (let r = 0; r <= rows; r++) {
      const row: Array<[number, number]> = [];
      for (let c = 0; c <= cols; c++) {
        const edgeX = c === 0 || c === cols;
        const edgeY = r === 0 || r === rows;
        const x = (c / cols - 0.5) * rect.width + (edgeX ? 0 : rand(-4.5, 4.5));
        const y = (r / rows - 0.5) * rect.height + (edgeY ? 0 : rand(-4.5, 4.5));
        row.push([x, y]);
      }
      jitterPts.push(row);
    }
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        const p00 = jitterPts[r][c];
        const p10 = jitterPts[r][c + 1];
        const p11 = jitterPts[r + 1][c + 1];
        const p01 = jitterPts[r + 1][c];
        const tris: Array<Array<[number, number]>> =
          (r + c) % 2 === 0 ? [[p00, p10, p11], [p00, p11, p01]] : [[p00, p10, p01], [p10, p11, p01]];
        for (const tri of tris) {
          if (burst.shards.length >= 18 && Math.random() > 0.35) continue;
          const mx = (tri[0][0] + tri[1][0] + tri[2][0]) / 3;
          const my = (tri[0][1] + tri[1][1] + tri[2][1]) / 3;
          const local: Array<[number, number]> = tri.map(([px, py]) => [px - mx, py - my]);
          const radialX = mx / (rect.width * 0.5);
          const radialY = my / (rect.height * 0.5);
          const highlight = Math.random() > 0.58;
          // Store initial displaced offset in vx/vy, initial spin in vRot
          burst.shards.push({
            pts: local,
            ox: cx + mx,
            oy: cy + my,
            vx: radialX * rand(38, 92) + rand(28, 118),
            vy: radialY * rand(35, 86) + rand(-68, 52),
            rot: 0,
            vRot: rand(-2.8, 2.8),
            scale: rand(0.82, 1.15),
            alpha: 1,
            tint: highlight ? palette.accent : palette.elevated,
            highlight,
          });
        }
      }
    }
    for (let i = 0; i < 14; i++) {
      burst.sparks.push({
        x: cx + rand(-rect.width * 0.45, rect.width * 0.45),
        y: cy + rand(-rect.height * 0.45, rect.height * 0.45),
        vx: rand(20, 140),
        vy: rand(-95, 75),
        size: rand(1.2, 2.5),
        color: i % 2 === 0 ? palette.accent : palette.text,
        life: rand(0.32, 0.55),
        gravity: 90,
      });
    }
  } else if (effectId === "dev_checkout") {
    burst.duration = 700;
    const barColors = [palette.ok, palette.cyan, palette.accent, palette.synStr, palette.synFn, palette.synKw];
    for (let i = 0; i < 6; i++) {
      burst.bars.push({
        yOff: (i / 6 - 0.5) * rect.height + 2,
        h: Math.max(4, rect.height / 6 - 1.5),
        shift: rand(52, 130),
        speed: 0,
        color: barColors[i % barColors.length],
        delay: i * 28,
      });
    }
    const tokens = ["import", "mount()", "0x01", "READY", "git +", "OK", "export", "load", "init", "bind()"];
    const tColors = [palette.ok, palette.synFn, palette.synStr, palette.synKw, palette.cyan, palette.accent];
    for (let i = 0; i < 14; i++) {
      burst.glyphs.push({
        text: tokens[i % tokens.length],
        x: cx + rand(-rect.width * 0.35, rect.width * 0.35),
        y: cy + rand(-rect.height * 0.42, rect.height * 0.42),
        vx: rand(75, 165),
        vy: rand(-48, 48),
        size: rand(9, 11),
        color: tColors[i % tColors.length],
        delay: rand(0, 140),
        life: rand(0.4, 0.56),
        rot: rand(-0.08, 0.08),
        vRot: 0,
      });
    }
  } else if (effectId === "dev_hot_reload") {
    burst.duration = 740;
    const cols = 6;
    const rows = 6;
    const cw = rect.width / cols;
    const ch = rect.height / rows;
    const bColors = [palette.ok, palette.cyan, palette.accent, palette.synKw, palette.text];
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        // Wave travels from bottom-left to top-right
        const wave = (c + (rows - 1 - r)) / (cols + rows - 2);
        const isTrace = Math.random() > 0.68;
        const traceAngle = Math.floor(rand(0, 4)) * (Math.PI / 4) - Math.PI / 4;
        burst.blocks.push({
          x: rect.left + c * cw + cw / 2,
          y: rect.top + r * ch + ch / 2,
          w: cw - 1.2,
          h: ch - 1.2,
          // vx/vy store starting offset outside the tile that converges to 0
          vx: rand(26, 95) + (1 - wave) * 24,
          vy: rand(-52, 52),
          delay: wave * 180 + rand(0, 22),
          color: bColors[(r * 3 + c) % bColors.length],
          rot: 0,
          vRot: rand(-2.4, 2.4),
          isTrace,
          traceLen: rand(16, 36),
          traceAngle,
        });
      }
    }
    const micro = ["0", "1", "λ", "{}", "->", "0x"];
    for (let i = 0; i < 12; i++) {
      burst.glyphs.push({
        text: micro[i % micro.length],
        x: cx + rand(-rect.width * 0.35, rect.width * 0.35),
        y: cy + rand(-rect.height * 0.4, rect.height * 0.4),
        vx: rand(48, 128),
        vy: rand(-56, 56),
        size: rand(9, 11),
        color: i % 2 === 0 ? palette.ok : palette.cyan,
        delay: rand(0, 160),
        life: rand(0.4, 0.56),
        rot: 0,
        vRot: 0,
      });
    }
  } else if (effectId === "ai_materialize") {
    burst.duration = 760;
    const labels = ["[BOS]", "⟨gen⟩", "attn", "0.99", "vec", "embed", "kv+", "tok", "logits", "sum"];
    const pColors = [palette.violet, palette.cyan, palette.accent, palette.ok];
    for (let i = 0; i < 14; i++) {
      const targetX = cx + rand(-rect.width * 0.38, rect.width * 0.38);
      const targetY = cy + rand(-rect.height * 0.42, rect.height * 0.42);
      const isOrb = i % 2 === 1;
      burst.tokens.push({
        label: labels[i % labels.length],
        // x0/y0 store final target inside tile; vx/vy store starting offset
        x0: targetX,
        y0: targetY,
        x: targetX,
        y: targetY,
        vx: rand(42, 132),
        vy: rand(-88, 72),
        r: isOrb ? rand(2.6, 4.8) : 0,
        color: pColors[i % pColors.length],
        isOrb,
        delay: rand(0, 120),
        linkTo: i > 0 && Math.random() > 0.35 ? Math.floor(Math.random() * i) : -1,
      });
    }
    for (let i = 0; i < 12; i++) {
      burst.sparks.push({
        x: cx + rand(-16, 16),
        y: cy + rand(-18, 18),
        vx: rand(24, 115),
        vy: rand(-95, -18),
        size: rand(1.4, 2.6),
        color: i % 2 === 0 ? palette.violet : palette.cyan,
        life: rand(0.4, 0.62),
        gravity: -35,
      });
    }
  } else if (effectId === "rock_power_chord") {
    burst.duration = 740;
    const sColors = [palette.warn, palette.accent, palette.text, palette.cyan];
    for (let i = 0; i < 4; i++) {
      burst.strings.push({
        yOff: (i / 3 - 0.5) * (rect.height * 0.64),
        width: 2.6 - i * 0.42,
        freq: 38 + i * 9,
        amp: 7.2 - i * 1.0,
        delay: (3 - i) * 30,
        color: sColors[i % sColors.length],
      });
    }
    const notes = ["♪", "♫", "⚡", "G", "D", "e"];
    for (let i = 0; i < 9; i++) {
      burst.glyphs.push({
        text: notes[i % notes.length],
        x: cx + rand(-8, 16),
        y: cy + rand(-rect.height * 0.32, rect.height * 0.32),
        vx: rand(70, 200),
        vy: rand(-140, 25),
        size: rand(11, 14),
        color: i % 2 === 0 ? palette.warn : palette.accent,
        delay: 60 + i * 24,
        life: rand(0.44, 0.66),
        rot: rand(-0.3, 0.3),
        vRot: rand(-2, 2),
      });
    }
    for (let i = 0; i < 16; i++) {
      burst.sparks.push({
        x: cx + rand(-10, 14),
        y: cy + rand(-rect.height * 0.32, rect.height * 0.32),
        vx: rand(80, 250),
        vy: rand(-160, 85),
        size: rand(1.6, 3.0),
        color: i % 3 === 0 ? palette.warn : palette.accent,
        life: rand(0.38, 0.66),
        gravity: 240,
      });
    }
  } else {
    // rock_amp_poweron
    burst.duration = 720;
    for (let i = 0; i < 7; i++) {
      const ratio = i / 6;
      const color =
        i >= 5 ? palette.accent : i >= 3 ? palette.warn : palette.ok;
      burst.eqBars.push({
        xOff: (ratio - 0.5) * (rect.width * 0.88),
        w: 3.5,
        baseH: rand(10, 18),
        peakH: rand(26, 44),
        freq: rand(18, 28),
        phase: rand(0, Math.PI * 2),
        color,
      });
    }
    for (let i = 0; i < 16; i++) {
      const angle = rand(-Math.PI * 0.72, Math.PI * 0.42);
      const spd = rand(65, 195);
      burst.sparks.push({
        x: cx + rand(-10, 12),
        y: cy + rand(-12, 12),
        vx: Math.abs(Math.cos(angle)) * spd + 24,
        vy: Math.sin(angle) * spd - 28,
        size: rand(1.6, 3.2),
        color: i % 2 === 0 ? palette.ok : palette.warn,
        life: rand(0.4, 0.65),
        gravity: 200,
      });
    }
  }

  return burst;
}

/** Draw RiffWave's signature vector guitar pick (echoes StartupSplash.tsx). */
function drawVectorPick(
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  size: number,
  angleDeg: number,
  alpha: number,
  color: string
) {
  if (alpha <= 0.01) return;
  const scale = size / 100;
  ctx.save();
  ctx.globalAlpha = alpha;
  ctx.translate(cx, cy);
  ctx.rotate((angleDeg * Math.PI) / 180);
  ctx.scale(scale, scale);
  ctx.fillStyle = color;

  ctx.beginPath();
  ctx.moveTo(-42, 4);
  ctx.bezierCurveTo(-48, -14, -28, -32, 8, -39);
  ctx.bezierCurveTo(32, -44, 46, -34, 42, -12);
  ctx.bezierCurveTo(39, -3, 31, 4, 21, 5);
  ctx.bezierCurveTo(4, 7, -6, -12, -23, -8);
  ctx.bezierCurveTo(-32, -6, -38, -1, -42, 4);
  ctx.closePath();
  ctx.fill();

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

function drawBurstFrame(ctx: CanvasRenderingContext2D, b: ActiveBurst) {
  const t = clamp(b.elapsed / b.duration);
  const tSec = b.elapsed / 1000;
  const { palette, rect, cx, cy } = b;

  if (b.effectId === "shatter") {
    // 0–130ms glowing fracture web
    if (b.elapsed < 160) {
      const fAlpha = (1 - clamp(b.elapsed / 160)) * 0.9;
      ctx.save();
      ctx.globalAlpha = fAlpha;
      ctx.strokeStyle = palette.accent;
      ctx.lineWidth = 1.4;
      for (const ray of b.fractures) {
        ctx.beginPath();
        ray.forEach(([px, py], idx) => (idx === 0 ? ctx.moveTo(px, py) : ctx.lineTo(px, py)));
        ctx.stroke();
      }
      ctx.restore();
    }

    // Polygon glass shards with rotation & gravity
    const moveT = Math.max(0, (b.elapsed - 40) / 1000);
    const fade = 1 - clamp((t - 0.35) / 0.65);
    for (const sh of b.shards) {
      const px = sh.ox + sh.vx * moveT;
      const py = sh.oy + sh.vy * moveT + 0.5 * 430 * moveT * moveT;
      const rot = sh.rot + sh.vRot * moveT;
      ctx.save();
      ctx.globalAlpha = clamp(fade * sh.alpha);
      ctx.translate(px, py);
      ctx.rotate(rot);
      ctx.scale(sh.scale, sh.scale);
      ctx.beginPath();
      sh.pts.forEach(([x, y], idx) => (idx === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y)));
      ctx.closePath();
      ctx.fillStyle = sh.tint;
      ctx.fill();
      ctx.lineWidth = 0.9;
      ctx.strokeStyle = sh.highlight ? palette.text : palette.border;
      ctx.stroke();
      ctx.restore();
    }
    drawSparks(ctx, b.sparks, tSec);
  } else if (b.effectId === "dev_rm_rf") {
    // Horizontal glitch scanline slices tearing rightward
    for (const bar of b.bars) {
      const local = clamp((b.elapsed - bar.delay) / (b.duration - bar.delay));
      if (local <= 0) continue;
      const eased = easeOutCubic(local);
      const x = rect.left + bar.shift * eased + (local * local) * bar.speed * 0.45;
      const y = cy + bar.yOff;
      const w = rect.width * (1 - local * 0.72);
      ctx.save();
      ctx.globalAlpha = (1 - local) * 0.75;
      ctx.fillStyle = bar.color;
      ctx.fillRect(x, y - bar.h / 2, Math.max(2, w), bar.h * (1 - local * 0.35));
      ctx.restore();
    }
    drawGlyphs(ctx, b.glyphs, b.elapsed);
  } else if (b.effectId === "dev_compile") {
    // Wave-peeling micro bytecode blocks + orthogonal PCB traces
    for (const blk of b.blocks) {
      const localMs = b.elapsed - blk.delay;
      if (localMs < 0) continue;
      const local = clamp(localMs / (b.duration - blk.delay));
      const ls = localMs / 1000;
      const x = blk.x + blk.vx * ls;
      const y = blk.y + blk.vy * ls;
      const s = 1 - local * 0.65;
      ctx.save();
      ctx.globalAlpha = (1 - easeOutCubic(local)) * 0.92;
      if (blk.isTrace && local < 0.7) {
        ctx.strokeStyle = blk.color;
        ctx.lineWidth = 1.2;
        ctx.beginPath();
        ctx.moveTo(blk.x, blk.y);
        ctx.lineTo(
          blk.x + Math.cos(blk.traceAngle) * blk.traceLen * Math.min(1, local * 2.2),
          blk.y + Math.sin(blk.traceAngle) * blk.traceLen * Math.min(1, local * 2.2)
        );
        ctx.stroke();
      }
      ctx.translate(x, y);
      ctx.rotate(blk.vRot * ls);
      ctx.scale(s, s);
      ctx.fillStyle = blk.color;
      ctx.fillRect(-blk.w / 2, -blk.h / 2, blk.w, blk.h);
      ctx.restore();
    }
    drawGlyphs(ctx, b.glyphs, b.elapsed);
  } else if (b.effectId === "ai_tokenize") {
    // Diagonal gradient attention scan beam
    if (b.elapsed < 340) {
      const p = easeOutCubic(clamp(b.elapsed / 340));
      const bx = rect.left - 18 + (rect.width + 52) * p;
      ctx.save();
      ctx.globalAlpha = (1 - p) * 0.85;
      const grad = ctx.createLinearGradient(bx - 16, rect.top, bx + 16, rect.top + rect.height);
      grad.addColorStop(0, "transparent");
      grad.addColorStop(0.5, palette.violet);
      grad.addColorStop(1, "transparent");
      ctx.fillStyle = grad;
      ctx.translate(bx, cy);
      ctx.rotate(0.28);
      ctx.fillRect(-14, -rect.height, 28, rect.height * 2);
      ctx.restore();
    }

    // Update token positions
    for (const tk of b.tokens) {
      const localMs = Math.max(0, b.elapsed - tk.delay);
      const ls = localMs / 1000;
      tk.x = tk.x0 + tk.vx * easeOutCubic(clamp(localMs / b.duration)) * 0.82;
      tk.y = tk.y0 + tk.vy * ls;
    }

    // Faint Bezier attention filaments linking nearby tokens
    const linkAlpha = clamp(1 - t * 1.4) * 0.36;
    if (linkAlpha > 0.02) {
      ctx.save();
      ctx.globalAlpha = linkAlpha;
      ctx.lineWidth = 1;
      for (const tk of b.tokens) {
        if (tk.linkTo < 0) continue;
        const other = b.tokens[tk.linkTo];
        if (!other) continue;
        ctx.strokeStyle = tk.color;
        ctx.beginPath();
        ctx.moveTo(tk.x, tk.y);
        ctx.quadraticCurveTo(
          (tk.x + other.x) * 0.5 + 14,
          (tk.y + other.y) * 0.5 - 12,
          other.x,
          other.y
        );
        ctx.stroke();
      }
      ctx.restore();
    }

    // Draw floating token pills and latent orbs
    ctx.font = `600 9.5px "JetBrains Mono", Consolas, monospace`;
    ctx.textBaseline = "middle";
    for (const tk of b.tokens) {
      const localMs = b.elapsed - tk.delay;
      if (localMs < 0) continue;
      const local = clamp(localMs / (b.duration - tk.delay));
      const alpha = (1 - local * local) * (local < 0.12 ? local / 0.12 : 1);
      ctx.save();
      ctx.globalAlpha = clamp(alpha);
      if (tk.isOrb) {
        ctx.fillStyle = tk.color;
        ctx.beginPath();
        ctx.arc(tk.x, tk.y, tk.r * (1 - local * 0.35), 0, Math.PI * 2);
        ctx.fill();
      } else {
        const w = ctx.measureText(tk.label).width + 10;
        const h = 15;
        ctx.fillStyle = palette.elevated;
        ctx.strokeStyle = tk.color;
        ctx.lineWidth = 1;
        roundRect(ctx, tk.x - w / 2, tk.y - h / 2, w, h, 4);
        ctx.fill();
        ctx.stroke();
        ctx.fillStyle = tk.color;
        ctx.textAlign = "center";
        ctx.fillText(tk.label, tk.x, tk.y + 0.5);
      }
      ctx.restore();
    }
    drawSparks(ctx, b.sparks, tSec);
  } else if (b.effectId === "rock_pick_strum") {
    // 4 vibrating guitar strings extending out to the right edge of the burst
    const strLen = 148;
    for (const st of b.strings) {
      const localMs = Math.max(0, b.elapsed - st.delay);
      const ls = localMs / 1000;
      const decay = Math.exp(-4.6 * ls);
      const vib = Math.sin(st.freq * ls) * st.amp * decay;
      const alpha = clamp(1 - t * 1.15) * (localMs > 0 ? 1 : 0.35);
      const sx = rect.left - 2;
      const ex = rect.left + strLen * easeOutCubic(clamp(b.elapsed / 260));
      const sy = cy + st.yOff;
      ctx.save();
      ctx.globalAlpha = alpha;
      ctx.strokeStyle = st.color;
      ctx.lineWidth = st.width * Math.max(0.4, 1 - t * 0.65);
      ctx.beginPath();
      ctx.moveTo(sx, sy);
      ctx.quadraticCurveTo((sx + ex) * 0.45, sy + vib * 1.4, ex, sy);
      ctx.stroke();
      ctx.restore();
    }

    // Slashing RiffWave vector guitar pick + luminous arc
    if (b.elapsed < 380) {
      const p = easeOutQuart(clamp(b.elapsed / 320));
      const px = cx - 22 + p * 82;
      const py = cy - 36 + p * 74;
      const pAlpha = b.elapsed < 220 ? 1 : 1 - clamp((b.elapsed - 220) / 160);
      ctx.save();
      ctx.globalAlpha = pAlpha * 0.45;
      ctx.strokeStyle = palette.warn;
      ctx.lineWidth = 3;
      ctx.beginPath();
      ctx.moveTo(cx - 32, cy - 42);
      ctx.quadraticCurveTo(cx + 10, cy - 6, px, py);
      ctx.stroke();
      ctx.restore();
      drawVectorPick(ctx, px, py, 26, 22 + p * 45, pAlpha, palette.warn);
    }

    drawGlyphs(ctx, b.glyphs, b.elapsed);
    drawSparks(ctx, b.sparks, tSec);
  } else if (b.effectId === "rock_amp_blast") {
    // rock_amp_blast: 2 waveform-modulated shockwave rings + 7 redline EQ bars
    for (let ringIdx = 0; ringIdx < 2; ringIdx++) {
      const rDelay = ringIdx * 100;
      const localMs = b.elapsed - rDelay;
      if (localMs < 0) continue;
      const p = easeOutCubic(clamp(localMs / (b.duration - rDelay)));
      const baseR = 14 + p * (ringIdx === 0 ? 105 : 78);
      ctx.save();
      ctx.globalAlpha = (1 - p) * (ringIdx === 0 ? 0.78 : 0.52);
      ctx.strokeStyle = ringIdx === 0 ? palette.accent : palette.warn;
      ctx.lineWidth = Math.max(0.8, (1 - p) * 3.2);
      ctx.beginPath();
      const segs = 36;
      for (let i = 0; i <= segs; i++) {
        const ang = (i / segs) * Math.PI * 2;
        const ripple = Math.sin(ang * 8 + tSec * 22) * (3.5 * (1 - p));
        const r = baseR + ripple;
        const px = cx + Math.cos(ang) * r;
        const py = cy + Math.sin(ang) * r;
        if (i === 0) ctx.moveTo(px, py);
        else ctx.lineTo(px, py);
      }
      ctx.closePath();
      ctx.stroke();
      ctx.restore();
    }

    // 7 LED equalizer bars spiking & lifting upward
    for (const eq of b.eqBars) {
      const spike = Math.abs(Math.sin(tSec * eq.freq + eq.phase));
      const h = eq.baseH + (eq.peakH - eq.baseH) * spike * (1 - t * 0.55);
      const lift = easeOutCubic(t) * 38;
      const alpha = 1 - clamp((t - 0.18) / 0.82);
      ctx.save();
      ctx.globalAlpha = alpha * 0.92;
      ctx.fillStyle = eq.color;
      roundRect(ctx, cx + eq.xOff - eq.w / 2, cy + 16 - h - lift, eq.w, h, 2);
      ctx.fill();
      ctx.restore();
    }

    drawSparks(ctx, b.sparks, tSec);
  } else if (b.effectId === "reassemble") {
    // Shards converge inward and snap shut around t = 0.58
    const snap = easeOutQuart(clamp(t / 0.6));
    const rem = 1 - snap;
    const shardFade = t < 0.58 ? clamp(t / 0.12) : 1 - clamp((t - 0.58) / 0.24);
    for (const sh of b.shards) {
      const arcLift = Math.sin(snap * Math.PI) * 8 * (sh.highlight ? -1 : 1);
      const px = sh.ox + sh.vx * rem;
      const py = sh.oy + sh.vy * rem + arcLift;
      const rot = sh.vRot * rem;
      ctx.save();
      ctx.globalAlpha = clamp(shardFade * 0.95);
      ctx.translate(px, py);
      ctx.rotate(rot);
      ctx.scale(0.85 + 0.15 * snap, 0.85 + 0.15 * snap);
      ctx.beginPath();
      sh.pts.forEach(([x, y], idx) => (idx === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y)));
      ctx.closePath();
      ctx.fillStyle = sh.tint;
      ctx.fill();
      ctx.lineWidth = 0.9;
      ctx.strokeStyle = sh.highlight ? palette.accent : palette.border;
      ctx.stroke();
      ctx.restore();
    }
    // Luminous border lock-in flash
    if (t >= 0.48) {
      const fp = clamp((t - 0.48) / 0.48);
      drawLockPulse(ctx, rect, palette.accent, (1 - fp) * 0.85, fp * 6);
      drawSparks(ctx, b.sparks, Math.max(0, (t - 0.48) * (b.duration / 1000)));
    }
  } else if (b.effectId === "dev_checkout") {
    // Horizontal scanline bars rush inward from right and lock onto tile
    for (const bar of b.bars) {
      const local = clamp((b.elapsed - bar.delay) / 360);
      if (local <= 0) continue;
      const p = easeOutQuart(local);
      const x = rect.left + bar.shift * (1 - p);
      const y = cy + bar.yOff;
      const barFade = local < 0.78 ? clamp(local / 0.2) : 1 - clamp((local - 0.78) / 0.22);
      ctx.save();
      ctx.globalAlpha = barFade * 0.72;
      ctx.fillStyle = bar.color;
      ctx.fillRect(x, y - bar.h / 2, rect.width * (0.4 + 0.6 * p), bar.h);
      ctx.restore();
    }
    // Monospace tokens stream inward from the right
    drawInboundGlyphs(ctx, b.glyphs, b.elapsed);
    if (t >= 0.56) {
      const fp = clamp((t - 0.56) / 0.44);
      drawLockPulse(ctx, rect, palette.ok, (1 - fp) * 0.85, fp * 5);
    }
  } else if (b.effectId === "dev_hot_reload") {
    // Wave-assembling bytecode blocks + orthogonal PCB traces converging inward
    for (const blk of b.blocks) {
      const localMs = b.elapsed - blk.delay;
      if (localMs < 0) continue;
      const local = clamp(localMs / 400);
      const p = easeOutQuart(local);
      const rem = 1 - p;
      const x = blk.x + blk.vx * rem;
      const y = blk.y + blk.vy * rem;
      const s = 0.65 + 0.35 * p;
      const alpha = local < 0.74 ? clamp(local / 0.18) : 1 - clamp((local - 0.74) / 0.26);
      ctx.save();
      ctx.globalAlpha = alpha * 0.92;
      if (blk.isTrace && local < 0.75) {
        ctx.strokeStyle = blk.color;
        ctx.lineWidth = 1.15;
        ctx.beginPath();
        ctx.moveTo(blk.x + Math.cos(blk.traceAngle) * blk.traceLen * rem, blk.y + Math.sin(blk.traceAngle) * blk.traceLen * rem);
        ctx.lineTo(blk.x, blk.y);
        ctx.stroke();
      }
      ctx.translate(x, y);
      ctx.rotate(blk.vRot * rem);
      ctx.scale(s, s);
      ctx.fillStyle = blk.color;
      ctx.fillRect(-blk.w / 2, -blk.h / 2, blk.w, blk.h);
      ctx.restore();
    }
    drawInboundGlyphs(ctx, b.glyphs, b.elapsed);
    if (t >= 0.6) {
      const fp = clamp((t - 0.6) / 0.4);
      drawLockPulse(ctx, rect, palette.cyan, (1 - fp) * 0.8, fp * 5);
    }
  } else if (b.effectId === "ai_materialize") {
    // Update inbound token positions converging to x0/y0 inside the tile
    for (const tk of b.tokens) {
      const localMs = Math.max(0, b.elapsed - tk.delay);
      const p = easeOutQuart(clamp(localMs / 430));
      const rem = 1 - p;
      tk.x = tk.x0 + tk.vx * rem;
      tk.y = tk.y0 + tk.vy * rem;
    }

    // Bezier attention filaments pull tokens together
    const linkAlpha = (t < 0.6 ? clamp(t / 0.2) : 1 - clamp((t - 0.6) / 0.3)) * 0.42;
    if (linkAlpha > 0.02) {
      ctx.save();
      ctx.globalAlpha = linkAlpha;
      ctx.lineWidth = 1;
      for (const tk of b.tokens) {
        if (tk.linkTo < 0) continue;
        const other = b.tokens[tk.linkTo];
        if (!other) continue;
        ctx.strokeStyle = tk.color;
        ctx.beginPath();
        ctx.moveTo(tk.x, tk.y);
        ctx.quadraticCurveTo((tk.x + other.x) * 0.5 + 12, (tk.y + other.y) * 0.5 - 10, other.x, other.y);
        ctx.stroke();
      }
      ctx.restore();
    }

    ctx.font = `600 9.5px "JetBrains Mono", Consolas, monospace`;
    ctx.textBaseline = "middle";
    for (const tk of b.tokens) {
      const localMs = b.elapsed - tk.delay;
      if (localMs < 0) continue;
      const local = clamp(localMs / 480);
      const alpha = local < 0.18 ? local / 0.18 : local > 0.72 ? 1 - (local - 0.72) / 0.28 : 1;
      ctx.save();
      ctx.globalAlpha = clamp(alpha);
      if (tk.isOrb) {
        ctx.fillStyle = tk.color;
        ctx.beginPath();
        ctx.arc(tk.x, tk.y, tk.r * (0.65 + 0.35 * easeOutCubic(local)), 0, Math.PI * 2);
        ctx.fill();
      } else {
        const w = ctx.measureText(tk.label).width + 10;
        const h = 15;
        ctx.fillStyle = palette.elevated;
        ctx.strokeStyle = tk.color;
        ctx.lineWidth = 1;
        roundRect(ctx, tk.x - w / 2, tk.y - h / 2, w, h, 4);
        ctx.fill();
        ctx.stroke();
        ctx.fillStyle = tk.color;
        ctx.textAlign = "center";
        ctx.fillText(tk.label, tk.x, tk.y + 0.5);
      }
      ctx.restore();
    }

    // Diagonal decode scan sweep locking the icon in
    if (b.elapsed >= 220 && b.elapsed <= 640) {
      const sp = easeOutCubic(clamp((b.elapsed - 220) / 420));
      const bx = rect.left - 14 + (rect.width + 44) * sp;
      ctx.save();
      ctx.globalAlpha = (1 - sp) * 0.85;
      const grad = ctx.createLinearGradient(bx - 16, rect.top, bx + 16, rect.top + rect.height);
      grad.addColorStop(0, "transparent");
      grad.addColorStop(0.5, palette.violet);
      grad.addColorStop(1, "transparent");
      ctx.fillStyle = grad;
      ctx.translate(bx, cy);
      ctx.rotate(-0.26);
      ctx.fillRect(-13, -rect.height, 26, rect.height * 2);
      ctx.restore();
    }
    if (t >= 0.58) {
      const fp = clamp((t - 0.58) / 0.42);
      drawLockPulse(ctx, rect, palette.violet, (1 - fp) * 0.8, fp * 5);
    }
    drawSparks(ctx, b.sparks, tSec);
  } else if (b.effectId === "rock_power_chord") {
    // 4 taut horizontal guitar strings struck with a rising upstroke
    const strLen = 140;
    for (const st of b.strings) {
      const localMs = Math.max(0, b.elapsed - st.delay);
      const ls = localMs / 1000;
      const decay = Math.exp(-4.4 * ls);
      const vib = Math.sin(st.freq * ls) * st.amp * decay;
      const alpha = clamp(1 - t * 1.1) * (localMs > 0 ? 1 : 0.45);
      const sx = rect.left - 2;
      const ex = rect.left + strLen * easeOutCubic(clamp(b.elapsed / 240));
      const sy = cy + st.yOff;
      ctx.save();
      ctx.globalAlpha = alpha;
      ctx.strokeStyle = st.color;
      ctx.lineWidth = st.width * Math.max(0.45, 1 - t * 0.55);
      ctx.beginPath();
      ctx.moveTo(sx, sy);
      ctx.quadraticCurveTo((sx + ex) * 0.45, sy + vib * 1.4, ex, sy);
      ctx.stroke();
      ctx.restore();
    }
    // Rising upstroke vector guitar pick
    if (b.elapsed < 380) {
      const p = easeOutQuart(clamp(b.elapsed / 320));
      const px = cx - 22 + p * 80;
      const py = cy + 36 - p * 74;
      const pAlpha = b.elapsed < 220 ? 1 : 1 - clamp((b.elapsed - 220) / 160);
      ctx.save();
      ctx.globalAlpha = pAlpha * 0.45;
      ctx.strokeStyle = palette.warn;
      ctx.lineWidth = 3;
      ctx.beginPath();
      ctx.moveTo(cx - 30, cy + 40);
      ctx.quadraticCurveTo(cx + 10, cy + 4, px, py);
      ctx.stroke();
      ctx.restore();
      drawVectorPick(ctx, px, py, 26, -24 - p * 42, pAlpha, palette.warn);
    }
    drawGlyphs(ctx, b.glyphs, b.elapsed);
    drawSparks(ctx, b.sparks, tSec);
  } else {
    // rock_amp_poweron: inward contracting sonic ring -> soft rebound + rising EQ bars
    if (t < 0.55) {
      const p = easeOutCubic(clamp(t / 0.55));
      const baseR = 88 * (1 - p) + 18;
      ctx.save();
      ctx.globalAlpha = clamp(p * 1.2) * 0.72;
      ctx.strokeStyle = palette.ok;
      ctx.lineWidth = 1.6 + p * 1.8;
      ctx.beginPath();
      const segs = 36;
      for (let i = 0; i <= segs; i++) {
        const ang = (i / segs) * Math.PI * 2;
        const ripple = Math.sin(ang * 7 - tSec * 20) * (3 * (1 - p));
        const r = baseR + ripple;
        const px = cx + Math.cos(ang) * r;
        const py = cy + Math.sin(ang) * r;
        if (i === 0) ctx.moveTo(px, py);
        else ctx.lineTo(px, py);
      }
      ctx.closePath();
      ctx.stroke();
      ctx.restore();
    } else {
      const p = easeOutCubic(clamp((t - 0.55) / 0.45));
      const baseR = 20 + p * 68;
      ctx.save();
      ctx.globalAlpha = (1 - p) * 0.68;
      ctx.strokeStyle = palette.accent;
      ctx.lineWidth = Math.max(0.8, (1 - p) * 2.8);
      ctx.beginPath();
      ctx.arc(cx, cy, baseR, 0, Math.PI * 2);
      ctx.stroke();
      ctx.restore();
    }

    for (const eq of b.eqBars) {
      const rise = easeOutCubic(clamp(t / 0.55));
      const pulse = Math.abs(Math.sin(tSec * eq.freq + eq.phase));
      const h = (eq.baseH + (eq.peakH - eq.baseH) * pulse) * rise * (t > 0.6 ? 1 - (t - 0.6) / 0.4 : 1);
      const alpha = t < 0.6 ? 0.9 : 0.9 * (1 - (t - 0.6) / 0.4);
      ctx.save();
      ctx.globalAlpha = clamp(alpha);
      ctx.fillStyle = eq.color;
      roundRect(ctx, cx + eq.xOff - eq.w / 2, cy + 20 - h, eq.w, Math.max(1, h), 2);
      ctx.fill();
      ctx.restore();
    }

    if (t >= 0.48) {
      drawSparks(ctx, b.sparks, Math.max(0, (t - 0.48) * (b.duration / 1000)));
    }
  }
}

function drawLockPulse(
  ctx: CanvasRenderingContext2D,
  rect: { left: number; top: number; width: number; height: number },
  color: string,
  alpha: number,
  expand: number
) {
  if (alpha <= 0.01) return;
  ctx.save();
  ctx.globalAlpha = alpha;
  ctx.strokeStyle = color;
  ctx.lineWidth = 1.6;
  roundRect(
    ctx,
    rect.left - expand,
    rect.top - expand,
    rect.width + expand * 2,
    rect.height + expand * 2,
    8 + expand * 0.4
  );
  ctx.stroke();
  ctx.restore();
}

function drawInboundGlyphs(
  ctx: CanvasRenderingContext2D,
  glyphs: GlyphParticle[],
  elapsedMs: number
) {
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  for (const g of glyphs) {
    const localMs = elapsedMs - g.delay;
    if (localMs < 0) continue;
    const local = clamp(localMs / (g.life * 1000));
    if (local >= 1) continue;
    const p = easeOutQuart(local);
    const rem = 1 - p;
    const x = g.x + g.vx * rem;
    const y = g.y + g.vy * rem;
    const alpha = local < 0.2 ? local / 0.2 : local > 0.7 ? 1 - (local - 0.7) / 0.3 : 1;
    ctx.save();
    ctx.globalAlpha = clamp(alpha);
    ctx.translate(x, y);
    ctx.rotate(g.rot * rem);
    ctx.font = `600 ${g.size}px "JetBrains Mono", Consolas, monospace`;
    ctx.fillStyle = g.color;
    ctx.fillText(g.text, 0, 0);
    ctx.restore();
  }
}

function drawSparks(ctx: CanvasRenderingContext2D, sparks: SparkParticle[], tSec: number) {
  for (const sp of sparks) {
    const local = clamp(tSec / sp.life);
    if (local >= 1) continue;
    const x = sp.x + sp.vx * tSec;
    const y = sp.y + sp.vy * tSec + 0.5 * sp.gravity * tSec * tSec;
    ctx.save();
    ctx.globalAlpha = 1 - local;
    ctx.fillStyle = sp.color;
    ctx.beginPath();
    ctx.arc(x, y, sp.size * (1 - local * 0.5), 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }
}

function drawGlyphs(ctx: CanvasRenderingContext2D, glyphs: GlyphParticle[], elapsedMs: number) {
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  for (const g of glyphs) {
    const localMs = elapsedMs - g.delay;
    if (localMs < 0) continue;
    const ls = localMs / 1000;
    const local = clamp(ls / g.life);
    if (local >= 1) continue;
    const x = g.x + g.vx * ls;
    const y = g.y + g.vy * ls;
    ctx.save();
    ctx.globalAlpha = 1 - local * local;
    ctx.translate(x, y);
    ctx.rotate(g.rot + g.vRot * ls);
    ctx.font = `600 ${g.size}px "JetBrains Mono", Consolas, monospace`;
    ctx.fillStyle = g.color;
    ctx.fillText(g.text, 0, 0);
    ctx.restore();
  }
}

function roundRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number
) {
  const rad = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + rad, y);
  ctx.arcTo(x + w, y, x + w, y + h, rad);
  ctx.arcTo(x + w, y + h, x, y + h, rad);
  ctx.arcTo(x, y + h, x, y, rad);
  ctx.arcTo(x, y, x + w, y, rad);
  ctx.closePath();
}

interface ModuleVanishFxProps {
  bursts: readonly VanishBurstRequest[];
  onBurstDone: (key: string) => void;
}

export function ModuleVanishFx({ bursts, onBurstDone }: ModuleVanishFxProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const activeRef = useRef<Map<string, ActiveBurst>>(new Map());
  const rafRef = useRef<number | null>(null);
  const lastTsRef = useRef<number>(0);
  const onBurstDoneRef = useRef(onBurstDone);
  onBurstDoneRef.current = onBurstDone;

  // Register newly queued bursts without interrupting running ones
  useEffect(() => {
    if (typeof window === "undefined") return;
    const reduced = window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches;

    for (const req of bursts) {
      if (activeRef.current.has(req.key)) continue;
      if (reduced) {
        onBurstDoneRef.current(req.key);
        continue;
      }
      activeRef.current.set(req.key, buildActiveBurst(req));
    }

    if (activeRef.current.size === 0 || rafRef.current !== null) return;

    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const syncSize = () => {
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const w = window.innerWidth;
      const h = window.innerHeight;
      if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
        canvas.width = Math.round(w * dpr);
        canvas.height = Math.round(h * dpr);
        canvas.style.width = `${w}px`;
        canvas.style.height = `${h}px`;
      }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    };

    syncSize();
    lastTsRef.current = performance.now();

    const tick = (now: number) => {
      const dt = Math.min(40, Math.max(0, now - lastTsRef.current));
      lastTsRef.current = now;
      syncSize();
      ctx.clearRect(0, 0, window.innerWidth, window.innerHeight);

      const finished: string[] = [];
      for (const [key, b] of activeRef.current.entries()) {
        b.elapsed += dt;
        if (b.elapsed >= b.duration) {
          finished.push(key);
        } else {
          drawBurstFrame(ctx, b);
        }
      }

      for (const key of finished) {
        activeRef.current.delete(key);
        onBurstDoneRef.current(key);
      }

      if (activeRef.current.size > 0) {
        rafRef.current = requestAnimationFrame(tick);
      } else {
        rafRef.current = null;
        ctx.clearRect(0, 0, window.innerWidth, window.innerHeight);
      }
    };

    rafRef.current = requestAnimationFrame(tick);
  }, [bursts]);

  useEffect(() => {
    return () => {
      if (rafRef.current !== null) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
      activeRef.current.clear();
    };
  }, []);

  if (bursts.length === 0) return null;

  return (
    <canvas
      ref={canvasRef}
      aria-hidden="true"
      className="fixed inset-0 pointer-events-none z-[70]"
    />
  );
}
