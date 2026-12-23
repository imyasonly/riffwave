#!/usr/bin/env python3
"""Generate RiffWave desktop icon presets (SVG + anti-aliased PNG + Windows ICO)."""

from pathlib import Path
from PIL import Image, ImageDraw

ROOT = Path(__file__).resolve().parent.parent
PUBLIC_DIR = ROOT / "public"
ICONS_DIR = PUBLIC_DIR / "icons"
TAURI_ICONS_DIR = ROOT / "src-tauri" / "icons"

ICONS_DIR.mkdir(parents=True, exist_ok=True)
TAURI_ICONS_DIR.mkdir(parents=True, exist_ok=True)

# 6 curated presets; default is "blonde" (warm honey-blonde hair yellow).
PRESETS = [
    {
        "id": "blonde",
        "name": "蜜金黄",
        "bg_top": "#FCE8A6",
        "bg_mid": "#F4D06F",
        "bg_bot": "#E4AF46",
        "rim": (255, 250, 224, 120),
        "border": (176, 124, 34, 65),
        "mark": "#261D13",
        "mark_accent": "#3B2D1E",
        "highlight": "#FFF6D6",
    },
    {
        "id": "obsidian",
        "name": "曜石黑",
        "bg_top": "#2B303A",
        "bg_mid": "#1B1F27",
        "bg_bot": "#0F1218",
        "rim": (255, 255, 255, 36),
        "border": (255, 255, 255, 28),
        "mark": "#F6D479",
        "mark_accent": "#FCE8A6",
        "highlight": "#FFE8A8",
    },
    {
        "id": "cream",
        "name": "奶霜白",
        "bg_top": "#FFFDF7",
        "bg_mid": "#F6EFE0",
        "bg_bot": "#E9DEC4",
        "rim": (255, 255, 255, 190),
        "border": (160, 142, 108, 65),
        "mark": "#241F1A",
        "mark_accent": "#3A3128",
        "highlight": "#D49B2A",
    },
    {
        "id": "sakura",
        "name": "莓果粉",
        "bg_top": "#FBD6D3",
        "bg_mid": "#F0B1AD",
        "bg_bot": "#DF8E8A",
        "rim": (255, 240, 240, 130),
        "border": (168, 78, 74, 65),
        "mark": "#32171A",
        "mark_accent": "#4A2227",
        "highlight": "#FFE5E3",
    },
    {
        "id": "sage",
        "name": "鼠尾草",
        "bg_top": "#D8ECDD",
        "bg_mid": "#B4D4BC",
        "bg_bot": "#88B496",
        "rim": (235, 250, 238, 120),
        "border": (66, 114, 82, 65),
        "mark": "#15261B",
        "mark_accent": "#223C2B",
        "highlight": "#E6F7EA",
    },
    {
        "id": "cobalt",
        "name": "晴空蓝",
        "bg_top": "#D2E5FC",
        "bg_mid": "#9EC4F3",
        "bg_bot": "#6B9FE2",
        "rim": (235, 246, 255, 130),
        "border": (44, 86, 146, 65),
        "mark": "#112036",
        "mark_accent": "#1D3456",
        "highlight": "#E6F1FF",
    },
]

# Sculpted 5-bar harmonic "RiffWave" capsule layout in 512x512 coordinates.
# (center_x, top_y, bottom_y, width)
WAVE_BARS = [
    (132, 224, 308, 40),   # intro note
    (194, 140, 340, 42),   # first crest
    (256, 194, 368, 42),   # rhythmic dip
    (318, 122, 334, 42),   # high riff peak
    (380, 208, 308, 40),   # release note
]


def hex_to_rgb(h: str) -> tuple[int, int, int]:
    h = h.lstrip("#")
    return int(h[0:2], 16), int(h[2:4], 16), int(h[4:6], 16)


def lerp_rgb(c1: tuple[int, int, int], c2: tuple[int, int, int], t: float) -> tuple[int, int, int]:
    return (
        int(round(c1[0] + (c2[0] - c1[0]) * t)),
        int(round(c1[1] + (c2[1] - c1[1]) * t)),
        int(round(c1[2] + (c2[2] - c1[2]) * t)),
    )


def make_gradient_bg(size: int, top_hex: str, mid_hex: str, bot_hex: str) -> Image.Image:
    c_top = hex_to_rgb(top_hex)
    c_mid = hex_to_rgb(mid_hex)
    c_bot = hex_to_rgb(bot_hex)
    img = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    px = img.load()
    denom = max(1, (size - 1) * 2)
    for y in range(size):
        for x in range(size):
            # Diagonal gradient top-left (0) -> bottom-right (1)
            t = (x * 0.45 + y * 1.55) / (size * 2 - 2)
            t = max(0.0, min(1.0, t))
            if t < 0.5:
                rgb = lerp_rgb(c_top, c_mid, t * 2.0)
            else:
                rgb = lerp_rgb(c_mid, c_bot, (t - 0.5) * 2.0)
            px[x, y] = (*rgb, 255)
    return img


def render_preset_master(preset: dict, size: int = 1024) -> Image.Image:
    """Render a crisp 1024x1024 RGBA icon using 2x supersampling (2048 -> 1024)."""
    ss = size * 2
    scale = ss / 512.0

    # Squircle tile bounds
    pad = int(round(16 * scale))
    radius = int(round(112 * scale))
    box = (pad, pad, ss - pad, ss - pad)

    # Diagonal gradient fill masked to rounded rect
    grad = make_gradient_bg(ss, preset["bg_top"], preset["bg_mid"], preset["bg_bot"])
    mask = Image.new("L", (ss, ss), 0)
    mask_draw = ImageDraw.Draw(mask)
    mask_draw.rounded_rectangle(box, radius=radius, fill=255)

    canvas = Image.new("RGBA", (ss, ss), (0, 0, 0, 0))
    canvas.paste(grad, (0, 0), mask)

    # Subtle inner rim highlight + crisp outer hairline border (modern matte-satin finish)
    border_layer = Image.new("RGBA", (ss, ss), (0, 0, 0, 0))
    bd = ImageDraw.Draw(border_layer)
    inset = int(round(5 * scale))
    bd.rounded_rectangle(
        (box[0] + inset, box[1] + inset, box[2] - inset, box[3] - inset),
        radius=max(1, radius - inset),
        outline=(preset["rim"][0], preset["rim"][1], preset["rim"][2], int(preset["rim"][3] * 0.75)),
        width=max(1, int(round(2.5 * scale))),
    )
    bd.rounded_rectangle(
        box,
        radius=radius,
        outline=preset["border"],
        width=max(1, int(round(2.5 * scale))),
    )
    canvas = Image.alpha_composite(canvas, border_layer)

    # Sculpted 5-bar RiffWave mark
    mark_layer = Image.new("RGBA", (ss, ss), (0, 0, 0, 0))
    md = ImageDraw.Draw(mark_layer)
    mark_rgb = hex_to_rgb(preset["mark"])
    accent_rgb = hex_to_rgb(preset["mark_accent"])

    for idx, (cx, y1, y2, w) in enumerate(WAVE_BARS):
        left = int(round((cx - w / 2) * scale))
        right = int(round((cx + w / 2) * scale))
        top = int(round(y1 * scale))
        bottom = int(round(y2 * scale))
        r = int(round((w / 2) * scale))
        # Subtle tonal shift across bars for craft depth
        color = (*mark_rgb, 255) if idx % 2 == 1 else (*accent_rgb, 245)
        md.rounded_rectangle((left, top, right, bottom), radius=r, fill=color)

    canvas = Image.alpha_composite(canvas, mark_layer)
    return canvas.resize((size, size), Image.Resampling.LANCZOS)


def render_svg(preset: dict) -> str:
    pid = preset["id"]
    bars_svg = []
    for idx, (cx, y1, y2, w) in enumerate(WAVE_BARS):
        x = cx - w / 2
        h = y2 - y1
        r = w / 2
        fill = preset["mark"] if idx % 2 == 1 else preset["mark_accent"]
        opacity = "" if idx % 2 == 1 else ' fill-opacity="0.95"'
        bars_svg.append(
            f'  <rect x="{x:g}" y="{y1:g}" width="{w:g}" height="{h:g}" rx="{r:g}" fill="{fill}"{opacity} />'
        )
    bars_block = "\n".join(bars_svg)
    rim_alpha = "0.08" if pid == "obsidian" else "0.22"
    border_hex = "#FFFFFF" if pid == "obsidian" else "#000000"
    border_alpha = "0.12" if pid == "obsidian" else "0.14"

    return f"""<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512" fill="none">
  <defs>
    <linearGradient id="rw-bg-{pid}" x1="72" y1="24" x2="440" y2="488" gradientUnits="userSpaceOnUse">
      <stop offset="0%" stop-color="{preset['bg_top']}" />
      <stop offset="50%" stop-color="{preset['bg_mid']}" />
      <stop offset="100%" stop-color="{preset['bg_bot']}" />
    </linearGradient>
    <radialGradient id="rw-sheen-{pid}" cx="50%" cy="10%" r="72%">
      <stop offset="0%" stop-color="#FFFFFF" stop-opacity="{rim_alpha}" />
      <stop offset="100%" stop-color="#FFFFFF" stop-opacity="0" />
    </radialGradient>
    <clipPath id="rw-clip-{pid}">
      <rect x="16" y="16" width="480" height="480" rx="112" />
    </clipPath>
  </defs>
  <rect x="16" y="16" width="480" height="480" rx="112" fill="url(#rw-bg-{pid})" />
  <rect x="16" y="16" width="480" height="480" rx="112" fill="url(#rw-sheen-{pid})" clip-path="url(#rw-clip-{pid})" />
  <rect x="17.5" y="17.5" width="477" height="477" rx="110.5" stroke="{border_hex}" stroke-opacity="{border_alpha}" stroke-width="3" />
{bars_block}
</svg>
"""


def main() -> None:
    for preset in PRESETS:
        pid = preset["id"]
        svg = render_svg(preset)
        (ICONS_DIR / f"{pid}.svg").write_text(svg, encoding="utf-8")

        master = render_preset_master(preset, size=512)
        master.resize((128, 128), Image.Resampling.LANCZOS).save(ICONS_DIR / f"{pid}.png")

        if pid == "blonde":
            # Replace default brand & Tauri bundle icons
            (PUBLIC_DIR / "riffwave.svg").write_text(svg, encoding="utf-8")
            master.resize((256, 256), Image.Resampling.LANCZOS).save(
                PUBLIC_DIR / "riffwave-icon.png"
            )
            master.resize((32, 32), Image.Resampling.LANCZOS).save(
                TAURI_ICONS_DIR / "32x32.png"
            )
            master.resize((128, 128), Image.Resampling.LANCZOS).save(
                TAURI_ICONS_DIR / "128x128.png"
            )
            master.resize((256, 256), Image.Resampling.LANCZOS).save(
                TAURI_ICONS_DIR / "128x128@2x.png"
            )
            master.save(TAURI_ICONS_DIR / "icon.png")
            master.save(
                TAURI_ICONS_DIR / "icon.ico",
                format="ICO",
                sizes=[(16, 16), (24, 24), (32, 32), (48, 48), (64, 64), (128, 128), (256, 256)],
            )
        print(f"Generated icon preset: {pid} ({preset['name']})")


if __name__ == "__main__":
    main()
