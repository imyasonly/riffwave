import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(__dirname, "..");
const tauriConfPath = path.join(desktopRoot, "src-tauri", "tauri.conf.json");

function parseArgs(argv) {
  const opts = {
    version: null,
    bundleDir: path.join(desktopRoot, "target", "release", "bundle"),
    outDir: path.join(desktopRoot, "target", "release", "release-out"),
    notesFile: null,
    notesZhFile: null,
    notes: null,
    notesZh: null,
    channel: "stable",
    cdnBase: "https://riffwave.top/releases",
    githubRepo: "imyasonly/riffwave",
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`Missing value for ${arg}`);
      return argv[++i];
    };
    if (arg === "--version") opts.version = next();
    else if (arg === "--bundle-dir") opts.bundleDir = path.resolve(next());
    else if (arg === "--out-dir") opts.outDir = path.resolve(next());
    else if (arg === "--notes-file") opts.notesFile = path.resolve(next());
    else if (arg === "--notes-zh-file") opts.notesZhFile = path.resolve(next());
    else if (arg === "--notes") opts.notes = next();
    else if (arg === "--notes-zh") opts.notesZh = next();
    else if (arg === "--channel") opts.channel = next();
    else if (arg === "--cdn-base") opts.cdnBase = next().replace(/\/+$/, "");
    else if (arg === "--github-repo") opts.githubRepo = next();
    else throw new Error(`Unknown flag: ${arg}`);
  }
  return opts;
}

function sha256File(filePath) {
  const hash = crypto.createHash("sha256");
  const fd = fs.openSync(filePath, "r");
  const buf = Buffer.allocUnsafe(1024 * 1024);
  try {
    let bytesRead = 0;
    while ((bytesRead = fs.readSync(fd, buf, 0, buf.length, null)) > 0) {
      hash.update(buf.subarray(0, bytesRead));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest("hex");
}

function findFiles(dir, predicate) {
  if (!fs.existsSync(dir)) return [];
  const results = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...findFiles(full, predicate));
    } else if (entry.isFile() && predicate(entry.name)) {
      results.push(full);
    }
  }
  return results;
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const tauriConf = JSON.parse(fs.readFileSync(tauriConfPath, "utf8"));
  const version = (opts.version || tauriConf.version || "0.2.0").replace(/^v/i, "");
  const tagName = `v${version}`;

  const defaultNotesEn =
    `RiffWave ${tagName} — Open-source release under GPL-3.0-or-later.\n` +
    `- Optimized Windows NSIS & WiX MSI installers (multi-language zh-CN/EN/zh-TW, branded artwork, folder context menu & fixed mainBinaryName).\n` +
    `- Added Safe Rust in-app auto-updater with dual sources (riffwave.top CDN + GitHub Releases fallback) and SHA-256 verification.\n` +
    `- Includes all 7 Safe Rust crates: core-harness, core-git, core-code (custom RiffDiffView), core-http, core-ops (+MCP), core-db (+MCP), and core-bridge.`;

  const defaultNotesZh =
    `RiffWave ${tagName} — 正式以 GPL-3.0-or-later 协议开源发布！\n` +
    `- 全面优化 Windows NSIS 与 WiX MSI 安装器（简中/英/繁中自动识别、品牌化安装视觉、资源管理器文件夹右键菜单、修复 mainBinaryName 关联问题）。\n` +
    `- 新增 100% Safe Rust 应用内检查更新与升级功能（riffwave.top 高速清单 + GitHub Releases 回退 + 流式 SHA-256 校验）。\n` +
    `- 完整集成七大 Safe Rust 内核：core-harness、core-git、core-code（自研 RiffDiffView）、core-http、core-ops（含 MCP）、core-db（含 MCP）、core-bridge。`;

  const notes = opts.notesFile
    ? fs.readFileSync(opts.notesFile, "utf8").trim()
    : opts.notes ?? defaultNotesEn;
  const notesZh = opts.notesZhFile
    ? fs.readFileSync(opts.notesZhFile, "utf8").trim()
    : opts.notesZh ?? defaultNotesZh;

  const matchVersion = (list) => {
    const exact = list.filter((file) => path.basename(file).includes(version));
    return exact.length > 0 ? exact : list;
  };

  const nsisFiles = matchVersion(
    findFiles(path.join(opts.bundleDir, "nsis"), (name) => /-setup\.exe$/i.test(name))
  );
  const msiFiles = matchVersion(
    findFiles(path.join(opts.bundleDir, "msi"), (name) => /\.msi$/i.test(name))
  );
  const dmgFiles = matchVersion(
    findFiles(path.join(opts.bundleDir, "dmg"), (name) => /\.dmg$/i.test(name))
  );
  const appImageFiles = matchVersion(
    findFiles(path.join(opts.bundleDir, "appimage"), (name) => /\.AppImage$/i.test(name))
  );

  const candidates = [
    ...nsisFiles.map((file) => ({
      key: /arm64|aarch64/i.test(path.basename(file))
        ? "windows-aarch64-nsis"
        : "windows-x86_64-nsis",
      file,
    })),
    ...msiFiles.map((file) => ({
      key: /arm64|aarch64/i.test(path.basename(file))
        ? "windows-aarch64-msi"
        : "windows-x86_64-msi",
      file,
    })),
    ...dmgFiles.map((file) => ({
      key: /aarch64|arm64/i.test(path.basename(file))
        ? "darwin-aarch64"
        : "darwin-x86_64",
      file,
    })),
    ...appImageFiles.map((file) => ({
      key: /aarch64|arm64/i.test(path.basename(file))
        ? "linux-aarch64-appimage"
        : "linux-x86_64-appimage",
      file,
    })),
  ];

  if (candidates.length === 0) {
    throw new Error(`No installer bundles found under ${opts.bundleDir}`);
  }

  fs.mkdirSync(opts.outDir, { recursive: true });

  const platforms = {};
  const checksumLines = [];

  for (const { key, file } of candidates) {
    const filename = path.basename(file);
    const size = fs.statSync(file).size;
    const sha256 = sha256File(file);
    const cdnUrl = `${opts.cdnBase}/${tagName}/${encodeURIComponent(filename)}`;
    const mirrorUrl = `https://github.com/${opts.githubRepo}/releases/download/${tagName}/${encodeURIComponent(filename)}`;

    platforms[key] = {
      url: cdnUrl,
      mirrorUrl,
      filename,
      size,
      sha256,
    };
    checksumLines.push(`${sha256}  ${filename}`);
    console.log(`[release-manifest] ${key}: ${filename} (${(size / 1024 / 1024).toFixed(2)} MB) sha256=${sha256.slice(0, 12)}...`);
  }

  const manifest = {
    version,
    tagName,
    pubDate: new Date().toISOString(),
    channel: opts.channel,
    notes,
    notesZh,
    releaseUrl: `https://github.com/${opts.githubRepo}/releases/tag/${tagName}`,
    downloadPageUrl: "https://riffwave.top/#download",
    platforms,
  };

  const manifestPath = path.join(opts.outDir, "latest.json");
  const sumsPath = path.join(opts.outDir, "SHA256SUMS.txt");
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n", "utf8");
  fs.writeFileSync(sumsPath, checksumLines.join("\n") + "\n", "utf8");

  console.log(`[release-manifest] OK — wrote ${manifestPath} and ${sumsPath}`);
}

main();
