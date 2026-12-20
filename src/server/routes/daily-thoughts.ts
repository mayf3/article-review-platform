import fs from "node:fs";
import path from "node:path";
import { Router } from "express";

export const DEFAULT_DAILY_THOUGHTS_DIR =
  "/Users/yanfenma/.openclaw/groups/workspace-oc_f2a6606689691fd7f0a7c7078a0bf2e9/daily-thoughts";

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export interface DailyThoughtSummary {
  date: string;
  hasRaw: boolean;
  hasDistilled: boolean;
  rawBytes: number;
  distilledBytes: number;
  updatedAt: string | null;
  preview: string;
}

export interface DailyThoughtDetail {
  date: string;
  baseDir: string;
  raw: string | null;
  distilled: string | null;
}

export function getDailyThoughtsDir(): string {
  return process.env.DAILY_THOUGHTS_DIR?.trim() || DEFAULT_DAILY_THOUGHTS_DIR;
}

export function isValidThoughtDate(date: string): boolean {
  return DATE_RE.test(date);
}

function collectDatesFromSubdir(dirPath: string): Map<string, { filePath: string; size: number; mtimeMs: number }> {
  const result = new Map<string, { filePath: string; size: number; mtimeMs: number }>();
  if (!fs.existsSync(dirPath)) return result;
  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith(".md")) continue;
    const base = entry.name.slice(0, -3);
    if (!isValidThoughtDate(base)) continue;
    const filePath = path.join(dirPath, entry.name);
    const stat = fs.statSync(filePath);
    result.set(base, { filePath, size: stat.size, mtimeMs: stat.mtimeMs });
  }
  return result;
}

function readPreview(filePath: string, maxLen = 160): string {
  try {
    const content = fs.readFileSync(filePath, "utf8");
    const line = content
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find((l) => l.length > 0 && !l.startsWith("#"));
    return (line ?? content.trim()).replace(/\s+/g, " ").slice(0, maxLen);
  } catch {
    return "";
  }
}

export function listDailyThoughts(baseDir = getDailyThoughtsDir(), limit = 30): DailyThoughtSummary[] {
  const rawMap = collectDatesFromSubdir(path.join(baseDir, "raw"));
  const distilledMap = collectDatesFromSubdir(path.join(baseDir, "distilled"));
  const allDates = Array.from(new Set([...rawMap.keys(), ...distilledMap.keys()])).sort((a, b) =>
    b.localeCompare(a)
  );

  const bounded = Math.max(1, Math.min(200, limit));
  return allDates.slice(0, bounded).map((date) => {
    const rawInfo = rawMap.get(date);
    const distInfo = distilledMap.get(date);
    const latestMs = Math.max(rawInfo?.mtimeMs ?? 0, distInfo?.mtimeMs ?? 0);
    const previewSource = distInfo?.filePath ?? rawInfo?.filePath ?? "";
    return {
      date,
      hasRaw: Boolean(rawInfo),
      hasDistilled: Boolean(distInfo),
      rawBytes: rawInfo?.size ?? 0,
      distilledBytes: distInfo?.size ?? 0,
      updatedAt: latestMs > 0 ? new Date(latestMs).toISOString() : null,
      preview: previewSource ? readPreview(previewSource) : ""
    };
  });
}

export function readDailyThoughtByDate(
  date: string,
  baseDir = getDailyThoughtsDir()
): DailyThoughtDetail | null {
  if (!isValidThoughtDate(date)) return null;
  const rawPath = path.join(baseDir, "raw", `${date}.md`);
  const distPath = path.join(baseDir, "distilled", `${date}.md`);
  const hasRaw = fs.existsSync(rawPath);
  const hasDistilled = fs.existsSync(distPath);
  if (!hasRaw && !hasDistilled) return null;

  return {
    date,
    baseDir,
    raw: hasRaw ? fs.readFileSync(rawPath, "utf8") : null,
    distilled: hasDistilled ? fs.readFileSync(distPath, "utf8") : null
  };
}

export const dailyThoughtsRouter = Router();

/**
 * GET /api/daily-thoughts?limit=30
 * 只读列出随想素材目录（raw/ + distilled/）中的日期列表与摘要预览。
 */
dailyThoughtsRouter.get("/", (req, res) => {
  const baseDir = getDailyThoughtsDir();
  const limit = Number(req.query.limit) || 30;
  const exists = fs.existsSync(baseDir);
  const thoughts = exists ? listDailyThoughts(baseDir, limit) : [];
  res.json({
    baseDir,
    available: exists,
    count: thoughts.length,
    thoughts
  });
});

/**
 * GET /api/daily-thoughts/:date
 * 只读获取指定日期（YYYY-MM-DD）的 raw 与 distilled 全文。
 */
dailyThoughtsRouter.get("/:date", (req, res) => {
  const date = String(req.params.date ?? "").trim();
  if (!isValidThoughtDate(date)) {
    res.status(400).json({ error: "日期格式非法，需为 YYYY-MM-DD" });
    return;
  }
  const detail = readDailyThoughtByDate(date);
  if (!detail) {
    res.status(404).json({ error: `未找到 ${date} 的随想素材` });
    return;
  }
  res.json({ thought: detail });
});
