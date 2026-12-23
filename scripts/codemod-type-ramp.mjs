import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve(process.cwd(), "src");
const SKIP_DIR = path.join(ROOT, "components", "ui");

const SIZE_MAP = new Map([
  ["9", "text-micro"],
  ["9.5", "text-micro"],
  ["10", "text-micro"],
  ["10.5", "text-caption"],
  ["11", "text-caption"],
  ["11.5", "text-footnote"],
  ["12", "text-footnote"],
  ["12.5", "text-body-sm"],
  ["13", "text-body-sm"],
  ["13.5", "text-body-sm"],
  ["14", "text-body"],
  ["14.5", "text-reading"],
  ["15", "text-title"],
  ["15.5", "text-title"],
  ["16", "text-title"],
  ["16.5", "text-title"],
  ["17", "text-title"],
  ["19", "text-display"],
  ["20", "text-display"],
  ["22", "text-display"],
  ["24", "text-display"],
]);

const TEXT_RE = /(?<![\w-])((?:[a-z0-9-]+:)*)text-\[(\d+(?:\.\d+)?)px\]/g;
const RADIUS_RE = /(?<![\w-])((?:[a-z0-9-]+:)*)rounded-\[(3|4|5)px\]/g;

function walk(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (full === SKIP_DIR || entry.name === "node_modules") continue;
      walk(full, out);
    } else if (entry.isFile() && entry.name.endsWith(".tsx")) {
      out.push(full);
    }
  }
  return out;
}

const files = walk(ROOT);
let textCount = 0;
let radiusCount = 0;
let touchedFiles = 0;
const unmapped = new Map();
const tokenCounts = new Map();

for (const file of files) {
  const original = fs.readFileSync(file, "utf8");
  let next = original.replace(TEXT_RE, (match, prefix, size) => {
    const mapped = SIZE_MAP.get(size);
    if (!mapped) {
      unmapped.set(size, (unmapped.get(size) ?? 0) + 1);
      return match;
    }
    textCount++;
    tokenCounts.set(mapped, (tokenCounts.get(mapped) ?? 0) + 1);
    return `${prefix}${mapped}`;
  });

  next = next.replace(RADIUS_RE, (_match, prefix) => {
    radiusCount++;
    return `${prefix}rounded-[var(--radius-xs)]`;
  });

  if (next !== original) {
    touchedFiles++;
    fs.writeFileSync(file, next, "utf8");
  }
}

console.log(`Scanned ${files.length} .tsx files, modified ${touchedFiles} files.`);
console.log(`Replaced text-[Npx]: ${textCount}`);
console.log(`Replaced rounded-[3|4|5px]: ${radiusCount}`);
console.log("Token breakdown:");
for (const [k, v] of [...tokenCounts.entries()].sort((a, b) => b[1] - a[1])) {
  console.log(`  ${k}: ${v}`);
}
if (unmapped.size > 0) {
  console.log("Unmapped sizes:");
  for (const [k, v] of unmapped.entries()) {
    console.log(`  ${k}px: ${v}`);
  }
}
