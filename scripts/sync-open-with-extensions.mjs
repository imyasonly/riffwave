import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(__dirname, "..");
const srcTauriDir = path.join(desktopRoot, "src-tauri");

const manifestPath = path.join(srcTauriDir, "open-with-extensions.json");
const nsisPath = path.join(srcTauriDir, "nsis-hooks.nsh");
const macosConfPath = path.join(srcTauriDir, "tauri.macos.conf.json");

const REG_START = "; BEGIN GENERATED OPEN_WITH_REG_EXTS";
const REG_END = "; END GENERATED OPEN_WITH_REG_EXTS";
const UNREG_START = "; BEGIN GENERATED OPEN_WITH_UNREG_EXTS";
const UNREG_END = "; END GENERATED OPEN_WITH_UNREG_EXTS";

const checkOnly = process.argv.includes("--check");

function fail(msg) {
  console.error(`[sync-open-with-extensions] ${msg}`);
  process.exit(1);
}

function loadManifest() {
  const raw = fs.readFileSync(manifestPath, "utf8");
  const parsed = JSON.parse(raw);
  if (!Array.isArray(parsed.editor) || parsed.editor.length === 0) {
    fail("manifest.editor must be a non-empty array.");
  }
  if (!Array.isArray(parsed.viewer) || parsed.viewer.length === 0) {
    fail("manifest.viewer must be a non-empty array.");
  }

  const seen = new Set();
  const validateList = (list, name) => {
    for (const ext of list) {
      if (typeof ext !== "string" || !/^[a-z0-9]+$/.test(ext)) {
        fail(`Invalid extension "${String(ext)}" in ${name}; use lowercase alphanumeric without leading dot.`);
      }
      if (seen.has(ext)) {
        fail(`Duplicate extension "${ext}" found in open-with-extensions.json.`);
      }
      seen.add(ext);
    }
  };

  validateList(parsed.editor, "editor");
  validateList(parsed.viewer, "viewer");
  return parsed;
}

function replaceBlock(content, startMarker, endMarker, bodyLines, eol) {
  const startIdx = content.indexOf(startMarker);
  const endIdx = content.indexOf(endMarker);
  if (startIdx < 0 || endIdx < 0 || endIdx < startIdx) {
    fail(`Missing marker pair "${startMarker}" .. "${endMarker}" in nsis-hooks.nsh.`);
  }
  const before = content.slice(0, startIdx + startMarker.length);
  const after = content.slice(endIdx);
  const body = bodyLines.join(eol);
  return `${before}${eol}${body}${eol}  ${after}`;
}

function buildNsisContent(existing, manifest) {
  const eol = existing.includes("\r\n") ? "\r\n" : "\n";
  const allExts = [...manifest.editor, ...manifest.viewer];
  const regLines = allExts.map((ext) => `  !insertmacro _RIFFWAVE_REG_OPENWITH_EXT ".${ext}"`);
  const unregLines = allExts.map((ext) => `  !insertmacro _RIFFWAVE_UNREG_OPENWITH_EXT ".${ext}"`);

  let next = replaceBlock(existing, REG_START, REG_END, regLines, eol);
  next = replaceBlock(next, UNREG_START, UNREG_END, unregLines, eol);
  return next;
}

function buildMacosConfContent(existing, manifest) {
  const eol = existing.includes("\r\n") ? "\r\n" : "\n";
  const parsed = JSON.parse(existing);
  parsed.bundle = parsed.bundle ?? {};
  parsed.bundle.fileAssociations = [
    {
      ext: manifest.editor,
      name: "RiffWave Text & Code Document",
      role: "Editor",
    },
    {
      ext: manifest.viewer,
      name: "RiffWave Previewable File",
      role: "Viewer",
    },
  ];
  const formatted = JSON.stringify(parsed, null, 2) + "\n";
  return eol === "\r\n" ? formatted.replace(/\n/g, "\r\n") : formatted;
}

const manifest = loadManifest();
const currentNsis = fs.readFileSync(nsisPath, "utf8");
const nextNsis = buildNsisContent(currentNsis, manifest);

const currentMacos = fs.readFileSync(macosConfPath, "utf8");
const nextMacos = buildMacosConfContent(currentMacos, manifest);

const nsisChanged = currentNsis !== nextNsis;
const macosChanged = currentMacos !== nextMacos;

if (checkOnly) {
  const stale = [];
  if (nsisChanged) stale.push("src-tauri/nsis-hooks.nsh");
  if (macosChanged) stale.push("src-tauri/tauri.macos.conf.json");
  if (stale.length > 0) {
    fail(
      `Out of sync: ${stale.join(", ")}. Run \`pnpm sync:extensions\` to regenerate from src-tauri/open-with-extensions.json.`
    );
  }
  console.log(
    `[sync-open-with-extensions] OK — ${manifest.editor.length + manifest.viewer.length} extensions in sync.`
  );
  process.exit(0);
}

if (nsisChanged) {
  fs.writeFileSync(nsisPath, nextNsis, "utf8");
}
if (macosChanged) {
  fs.writeFileSync(macosConfPath, nextMacos, "utf8");
}

console.log(
  `[sync-open-with-extensions] Synced ${manifest.editor.length + manifest.viewer.length} extensions (${
    nsisChanged ? "updated nsis-hooks.nsh" : "nsis-hooks.nsh unchanged"
  }, ${macosChanged ? "updated tauri.macos.conf.json" : "tauri.macos.conf.json unchanged"}).`
);
