// Only the brand-mark fixture uses static SVG assets (sun and moon). Control icons
// come from nsh-design. Check the two fixtures and their license against Lucide.
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ICONS_DIR = join(dirname(fileURLToPath(import.meta.url)), "../nsh-app/assets/icons");
const LUCIDE_DIR = dirname(createRequire(import.meta.url).resolve("lucide-static/package.json"));

/** Each vendored file with the bytes lucide-static has for it. */
export function iconCopies() {
  const names = readdirSync(ICONS_DIR).filter((name) => name.endsWith(".svg"));
  return [
    { file: "LICENSE", source: join(LUCIDE_DIR, "LICENSE") },
    ...names.map((name) => ({ file: name, source: join(LUCIDE_DIR, "icons", name) })),
  ].map(({ file, source }) => ({
    file,
    vendored: readFileSync(join(ICONS_DIR, file), "utf8"),
    upstream: readFileSync(source, "utf8"),
  }));
}

if (import.meta.main) {
  const stale = iconCopies().filter((copy) => copy.vendored !== copy.upstream);
  if (process.argv.includes("--check")) {
    if (stale.length > 0) {
      console.error(`icons differ from lucide-static: ${stale.map((copy) => copy.file).join(", ")}; run bun run icons:sync`);
      process.exit(1);
    }
  } else {
    for (const copy of stale) writeFileSync(join(ICONS_DIR, copy.file), copy.upstream);
    console.log(`${stale.length} icon file(s) refreshed`);
  }
}
