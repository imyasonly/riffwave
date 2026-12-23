import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve(process.cwd(), "src", "components");

function walk(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (entry.name.endsWith(".tsx")) out.push(full);
  }
  return out;
}

let count = 0;
let touched = 0;
for (const file of walk(ROOT)) {
  const src = fs.readFileSync(file, "utf8");
  const hits = src.match(/--text-faint/g);
  if (!hits) continue;
  count += hits.length;
  touched++;
  fs.writeFileSync(file, src.replaceAll("--text-faint", "--text-muted"), "utf8");
}
console.log(`Replaced --text-faint -> --text-muted: ${count} occurrences across ${touched} files.`);
