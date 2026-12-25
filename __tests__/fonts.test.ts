import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync } from "fs";
import path from "path";

// next/font/google downloads from Google during `next build`, which made CI
// fail at random. Fonts live in app/fonts and load through next/font/local.
const ROOT = path.resolve(__dirname, "..");
const SKIP = new Set(["node_modules", "generated", "__tests__"]);
const GOOGLE_FONT_IMPORT =
  /(?:from|import|require)\s*\(?\s*["']@?next\/font\/google/;

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (entry.name.startsWith(".") || SKIP.has(entry.name)) return [];
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(full);
    return /\.[cm]?[jt]sx?$/.test(entry.name) ? [full] : [];
  });
}

describe("fonts", () => {
  it("no source file imports next/font/google", () => {
    const files = sourceFiles(ROOT);
    expect(files).toContain(path.join(ROOT, "app", "layout.tsx"));

    const offenders = files
      .filter((file) => GOOGLE_FONT_IMPORT.test(readFileSync(file, "utf8")))
      .map((file) => path.relative(ROOT, file));
    expect(offenders).toEqual([]);
  });
});
