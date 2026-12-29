import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(__dirname, "..");
const iconPath = path.join(desktopRoot, "public", "icons", "blonde.png");
const outDir = path.join(desktopRoot, "src-tauri", "installer");

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function paethPredictor(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

function decodePng(buf) {
  if (!buf.subarray(0, 8).equals(PNG_SIGNATURE)) {
    throw new Error("Input icon is not a valid PNG file.");
  }

  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  const idatChunks = [];

  while (offset + 8 <= buf.length) {
    const length = buf.readUInt32BE(offset);
    const type = buf.subarray(offset + 4, offset + 8).toString("ascii");
    const data = buf.subarray(offset + 8, offset + 8 + length);
    offset += 12 + length;

    if (type === "IHDR") {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
      interlace = data[12];
    } else if (type === "IDAT") {
      idatChunks.push(data);
    } else if (type === "IEND") {
      break;
    }
  }

  if (bitDepth !== 8 || interlace !== 0 || (colorType !== 2 && colorType !== 6)) {
    throw new Error(
      `Unsupported PNG format: bitDepth=${bitDepth}, colorType=${colorType}, interlace=${interlace}`
    );
  }

  const bpp = colorType === 6 ? 4 : 3;
  const stride = width * bpp;
  const raw = zlib.inflateSync(Buffer.concat(idatChunks));
  const rgba = new Uint8Array(width * height * 4);
  const prevRow = new Uint8Array(stride);
  const curRow = new Uint8Array(stride);

  for (let y = 0; y < height; y++) {
    const rowStart = y * (stride + 1);
    const filter = raw[rowStart];
    for (let x = 0; x < stride; x++) {
      const val = raw[rowStart + 1 + x];
      const left = x >= bpp ? curRow[x - bpp] : 0;
      const up = prevRow[x];
      const upLeft = x >= bpp ? prevRow[x - bpp] : 0;
      let recon = val;
      if (filter === 1) recon = (val + left) & 0xff;
      else if (filter === 2) recon = (val + up) & 0xff;
      else if (filter === 3) recon = (val + Math.floor((left + up) / 2)) & 0xff;
      else if (filter === 4) recon = (val + paethPredictor(left, up, upLeft)) & 0xff;
      else if (filter !== 0) throw new Error(`Unsupported PNG filter type ${filter}`);
      curRow[x] = recon;
    }

    for (let x = 0; x < width; x++) {
      const s = x * bpp;
      const d = (y * width + x) * 4;
      rgba[d] = curRow[s];
      rgba[d + 1] = curRow[s + 1];
      rgba[d + 2] = curRow[s + 2];
      rgba[d + 3] = bpp === 4 ? curRow[s + 3] : 255;
    }

    prevRow.set(curRow);
  }

  return { width, height, data: rgba };
}

function createCanvas(width, height) {
  return { width, height, data: new Uint8Array(width * height * 4) };
}

function clamp(v, lo = 0, hi = 255) {
  return v < lo ? lo : v > hi ? hi : v;
}

function lerp(a, b, t) {
  return a + (b - a) * t;
}

function blendPixel(canvas, x, y, r, g, b, a) {
  if (x < 0 || y < 0 || x >= canvas.width || y >= canvas.height || a <= 0) return;
  const idx = (y * canvas.width + x) * 4;
  const alpha = Math.min(1, Math.max(0, a));
  const inv = 1 - alpha;
  canvas.data[idx] = Math.round(canvas.data[idx] * inv + r * alpha);
  canvas.data[idx + 1] = Math.round(canvas.data[idx + 1] * inv + g * alpha);
  canvas.data[idx + 2] = Math.round(canvas.data[idx + 2] * inv + b * alpha);
  canvas.data[idx + 3] = 255;
}

function setPixel(canvas, x, y, r, g, b) {
  if (x < 0 || y < 0 || x >= canvas.width || y >= canvas.height) return;
  const idx = (y * canvas.width + x) * 4;
  canvas.data[idx] = clamp(Math.round(r));
  canvas.data[idx + 1] = clamp(Math.round(g));
  canvas.data[idx + 2] = clamp(Math.round(b));
  canvas.data[idx + 3] = 255;
}

function sampleBilinear(src, u, v) {
  const sx = Math.max(0, Math.min(src.width - 1, u * (src.width - 1)));
  const sy = Math.max(0, Math.min(src.height - 1, v * (src.height - 1)));
  const x0 = Math.floor(sx);
  const y0 = Math.floor(sy);
  const x1 = Math.min(src.width - 1, x0 + 1);
  const y1 = Math.min(src.height - 1, y0 + 1);
  const fx = sx - x0;
  const fy = sy - y0;

  const p = (x, y) => {
    const i = (y * src.width + x) * 4;
    return [src.data[i], src.data[i + 1], src.data[i + 2], src.data[i + 3]];
  };
  const c00 = p(x0, y0);
  const c10 = p(x1, y0);
  const c01 = p(x0, y1);
  const c11 = p(x1, y1);

  const w00 = (1 - fx) * (1 - fy);
  const w10 = fx * (1 - fy);
  const w01 = (1 - fx) * fy;
  const w11 = fx * fy;

  return [
    c00[0] * w00 + c10[0] * w10 + c01[0] * w01 + c11[0] * w11,
    c00[1] * w00 + c10[1] * w10 + c01[1] * w01 + c11[1] * w11,
    c00[2] * w00 + c10[2] * w10 + c01[2] * w01 + c11[2] * w11,
    c00[3] * w00 + c10[3] * w10 + c01[3] * w01 + c11[3] * w11,
  ];
}

function drawImageSupersampled(canvas, src, destX, destY, destW, destH) {
  // 2x2 box supersampling for crisp downscaling of 256px logo to 40-88px targets
  for (let y = 0; y < destH; y++) {
    for (let x = 0; x < destW; x++) {
      let ar = 0;
      let ag = 0;
      let ab = 0;
      let aa = 0;
      const samples = 4;
      for (const oy of [0.25, 0.75]) {
        for (const ox of [0.25, 0.75]) {
          const u = (x + ox) / destW;
          const v = (y + oy) / destH;
          const [r, g, b, a] = sampleBilinear(src, u, v);
          const normA = a / 255;
          ar += r * normA;
          ag += g * normA;
          ab += b * normA;
          aa += normA;
        }
      }
      if (aa > 0.001) {
        const finalA = aa / samples;
        blendPixel(canvas, destX + x, destY + y, ar / aa, ag / aa, ab / aa, finalA);
      }
    }
  }
}

function drawDarkPanel(canvas, panelWidth, panelHeight, icon) {
  const cx = panelWidth * 0.5;
  const cy = panelHeight * 0.42;

  for (let y = 0; y < panelHeight; y++) {
    const ty = y / Math.max(1, panelHeight - 1);
    for (let x = 0; x < panelWidth; x++) {
      const tx = x / Math.max(1, panelWidth - 1);
      // Obsidian dark gradient (#0B0C0E -> #161820)
      let r = lerp(11, 22, ty * 0.85 + tx * 0.15);
      let g = lerp(12, 24, ty * 0.85 + tx * 0.15);
      let b = lerp(14, 32, ty * 0.85 + tx * 0.15);

      // Subtle warm Blonde golden ambient glow behind the emblem
      const dx = (x - cx) / 76;
      const dy = (y - cy) / 76;
      const dist = Math.sqrt(dx * dx + dy * dy);
      const glow = Math.max(0, 1 - dist);
      const glowSq = glow * glow;
      r += 238 * glowSq * 0.19;
      g += 192 * glowSq * 0.16;
      b += 92 * glowSq * 0.09;

      // Very subtle secondary copper rim near bottom
      const dy2 = (y - panelHeight) / 62;
      const bGlow = Math.max(0, 1 - Math.abs(dy2));
      r += 229 * bGlow * bGlow * 0.09;
      g += 107 * bGlow * bGlow * 0.05;
      b += 36 * bGlow * bGlow * 0.02;

      setPixel(canvas, x, y, r, g, b);
    }
  }

  // Minimal horizontal rhythm wave accents below the emblem
  const waveY = Math.round(panelHeight * 0.68);
  const barWidths = [34, 52, 74, 52, 34];
  barWidths.forEach((bw, idx) => {
    const y = waveY + idx * 7;
    const xStart = Math.round((panelWidth - bw) / 2);
    const alpha = idx === 2 ? 0.36 : idx === 1 || idx === 3 ? 0.2 : 0.11;
    for (let x = xStart; x < xStart + bw; x++) {
      const edge = Math.min(x - xStart, xStart + bw - 1 - x);
      const fade = Math.min(1, (edge + 1) / 8);
      blendPixel(canvas, x, y, 238, 196, 104, alpha * fade);
      blendPixel(canvas, x, y + 1, 238, 196, 104, alpha * fade * 0.55);
    }
  });

  // Subtle vertical hairline on right border of dark sidebar
  for (let y = 0; y < panelHeight; y++) {
    blendPixel(canvas, panelWidth - 1, y, 238, 196, 104, 0.22);
  }

  // Bottom warm hairline accent
  for (let x = 0; x < panelWidth; x++) {
    const edge = 1 - Math.abs((x / panelWidth) * 2 - 1);
    const alpha = 0.22 + 0.55 * edge * edge;
    blendPixel(canvas, x, panelHeight - 2, 229, 168, 72, alpha * 0.8);
    blendPixel(canvas, x, panelHeight - 1, 229, 107, 36, alpha);
  }

  // Centered crisp Blonde pick-wave emblem (88x88)
  const iconSize = 88;
  const ix = Math.round((panelWidth - iconSize) / 2);
  const iy = Math.round(panelHeight * 0.42 - iconSize / 2);
  drawImageSupersampled(canvas, icon, ix, iy, iconSize, iconSize);
}

function drawHeaderBanner(width, height, iconSize, rightPad, icon) {
  const canvas = createCanvas(width, height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      setPixel(canvas, x, y, 255, 255, 255);
    }
  }

  // Subtle warm amber left edge accent strip (2px)
  for (let y = 8; y < height - 8; y++) {
    const t = (y - 8) / Math.max(1, height - 16);
    const r = lerp(244, 229, t);
    const g = lerp(208, 130, t);
    const b = lerp(111, 52, t);
    setPixel(canvas, 0, y, r, g, b);
    setPixel(canvas, 1, y, r, g, b);
  }

  // Subtle bottom hairline rule fading out toward the right icon
  for (let x = 0; x < width; x++) {
    const fade = 1 - Math.max(0, (x - width * 0.72) / (width * 0.28));
    blendPixel(canvas, x, height - 2, 229, 170, 74, 0.35 * fade);
    blendPixel(canvas, x, height - 1, 226, 228, 232, 0.9);
  }

  // Right-aligned crisp Blonde pick-wave emblem
  const ix = width - iconSize - rightPad;
  const iy = Math.round((height - iconSize) / 2);
  drawImageSupersampled(canvas, icon, ix, iy, iconSize, iconSize);

  return canvas;
}

function encodeBmp24(canvas) {
  const { width, height, data } = canvas;
  const rowSize = Math.ceil((width * 3) / 4) * 4;
  const pixelArraySize = rowSize * height;
  const headerSize = 54;
  const fileSize = headerSize + pixelArraySize;
  const out = Buffer.alloc(fileSize);

  // BITMAPFILEHEADER (14 bytes)
  out.write("BM", 0, "ascii");
  out.writeUInt32LE(fileSize, 2);
  out.writeUInt32LE(0, 6);
  out.writeUInt32LE(headerSize, 10);

  // BITMAPINFOHEADER (40 bytes)
  out.writeUInt32LE(40, 14);
  out.writeInt32LE(width, 18);
  out.writeInt32LE(height, 22); // Positive height = bottom-up DIB
  out.writeUInt16LE(1, 26); // Planes
  out.writeUInt16LE(24, 28); // Bits per pixel (24-bit)
  out.writeUInt32LE(0, 30); // Compression: BI_RGB (uncompressed)
  out.writeUInt32LE(pixelArraySize, 34);
  out.writeInt32LE(2835, 38); // ~72 DPI X
  out.writeInt32LE(2835, 42); // ~72 DPI Y
  out.writeUInt32LE(0, 46);
  out.writeUInt32LE(0, 50);

  for (let y = 0; y < height; y++) {
    const srcY = height - 1 - y; // bottom-up
    const dstRow = headerSize + y * rowSize;
    for (let x = 0; x < width; x++) {
      const s = (srcY * width + x) * 4;
      const d = dstRow + x * 3;
      out[d] = data[s + 2]; // B
      out[d + 1] = data[s + 1]; // G
      out[d + 2] = data[s]; // R
    }
  }

  return out;
}

function verifyBmp(buf, expectedWidth, expectedHeight, label) {
  const sig = buf.subarray(0, 2).toString("ascii");
  const w = buf.readInt32LE(18);
  const h = buf.readInt32LE(22);
  const bpp = buf.readUInt16LE(28);
  const compression = buf.readUInt32LE(30);
  if (sig !== "BM" || w !== expectedWidth || h !== expectedHeight || bpp !== 24 || compression !== 0) {
    throw new Error(
      `Invalid BMP ${label}: sig=${sig}, ${w}x${h}, bpp=${bpp}, compression=${compression}`
    );
  }
}

function main() {
  fs.mkdirSync(outDir, { recursive: true });
  const icon = decodePng(fs.readFileSync(iconPath));

  // 1. nsis-sidebar.bmp (164 x 314)
  const nsisSidebar = createCanvas(164, 314);
  drawDarkPanel(nsisSidebar, 164, 314, icon);
  const nsisSidebarBuf = encodeBmp24(nsisSidebar);
  verifyBmp(nsisSidebarBuf, 164, 314, "nsis-sidebar.bmp");
  fs.writeFileSync(path.join(outDir, "nsis-sidebar.bmp"), nsisSidebarBuf);

  // 2. nsis-header.bmp (150 x 57)
  const nsisHeader = drawHeaderBanner(150, 57, 40, 12, icon);
  const nsisHeaderBuf = encodeBmp24(nsisHeader);
  verifyBmp(nsisHeaderBuf, 150, 57, "nsis-header.bmp");
  fs.writeFileSync(path.join(outDir, "nsis-header.bmp"), nsisHeaderBuf);

  // 3. wix-banner.bmp (493 x 58)
  const wixBanner = drawHeaderBanner(493, 58, 42, 16, icon);
  const wixBannerBuf = encodeBmp24(wixBanner);
  verifyBmp(wixBannerBuf, 493, 58, "wix-banner.bmp");
  fs.writeFileSync(path.join(outDir, "wix-banner.bmp"), wixBannerBuf);

  // 4. wix-dialog.bmp (493 x 312) — left 164px dark panel + right 329px crisp white canvas
  const wixDialog = createCanvas(493, 312);
  for (let y = 0; y < 312; y++) {
    for (let x = 0; x < 493; x++) {
      setPixel(wixDialog, x, y, 255, 255, 255);
    }
  }
  const leftPanel = createCanvas(164, 312);
  drawDarkPanel(leftPanel, 164, 312, icon);
  for (let y = 0; y < 312; y++) {
    for (let x = 0; x < 164; x++) {
      const s = (y * 164 + x) * 4;
      setPixel(wixDialog, x, y, leftPanel.data[s], leftPanel.data[s + 1], leftPanel.data[s + 2]);
    }
  }
  const wixDialogBuf = encodeBmp24(wixDialog);
  verifyBmp(wixDialogBuf, 493, 312, "wix-dialog.bmp");
  fs.writeFileSync(path.join(outDir, "wix-dialog.bmp"), wixDialogBuf);

  console.log(
    `[generate-installer-assets] OK — generated 4 BMP assets in ${path.relative(desktopRoot, outDir)}:`
  );
  for (const [name, buf] of [
    ["nsis-sidebar.bmp", nsisSidebarBuf],
    ["nsis-header.bmp", nsisHeaderBuf],
    ["wix-banner.bmp", wixBannerBuf],
    ["wix-dialog.bmp", wixDialogBuf],
  ]) {
    console.log(`  - ${name} (${buf.length} bytes)`);
  }
}

main();
