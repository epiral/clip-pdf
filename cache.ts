import { mkdirSync, existsSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";

const CACHE_DIR =
  process.env.PINIX_DATA_DIR
    ? join(process.env.PINIX_DATA_DIR, "cache")
    : join(process.env.HOME ?? "/tmp", ".cache", "clip-pdf");

function ensureCacheDir() {
  if (!existsSync(CACHE_DIR)) mkdirSync(CACHE_DIR, { recursive: true });
}

function urlHash(url: string): string {
  return createHash("sha256").update(url).digest("hex").slice(0, 16);
}

export interface CachedAnalysis {
  url: string;
  fetchedAt: string;
  pageCount: number;
  imagePages: number[];
  texts: string[];
}

export function getCachedPDF(url: string): Uint8Array | null {
  const path = join(CACHE_DIR, `${urlHash(url)}.pdf`);
  try {
    return new Uint8Array(require("fs").readFileSync(path));
  } catch {
    return null;
  }
}

export function getCachedAnalysis(url: string): CachedAnalysis | null {
  const path = join(CACHE_DIR, `${urlHash(url)}.analysis.json`);
  try {
    return JSON.parse(require("fs").readFileSync(path, "utf-8"));
  } catch {
    return null;
  }
}

export function setCachedPDF(url: string, buffer: Uint8Array) {
  ensureCacheDir();
  require("fs").writeFileSync(join(CACHE_DIR, `${urlHash(url)}.pdf`), buffer);
}

export function setCachedAnalysis(url: string, analysis: CachedAnalysis) {
  ensureCacheDir();
  require("fs").writeFileSync(
    join(CACHE_DIR, `${urlHash(url)}.analysis.json`),
    JSON.stringify(analysis),
  );
}
