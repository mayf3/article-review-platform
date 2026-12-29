import fs from "node:fs";
import path from "node:path";
import { Router } from "express";
import { createHash } from "node:crypto";
import { readManagedText } from "../services/managedFiles";
import {
  getDailyThoughtsDir, isValidThoughtDate, readDailyThoughtByDate, sourceAvailable
} from "../services/dailyThoughts";
export {
  DEFAULT_DAILY_THOUGHTS_DIR, getDailyThoughtsDir, isValidThoughtDate, readDailyThoughtByDate,
  type DailyThoughtDetail
} from "../services/dailyThoughts";

export interface DailyThoughtSummary {
  contentId: string;
  date: string;
  hasRaw: boolean;
  hasDistilled: boolean;
  rawBytes: number;
  distilledBytes: number;
  updatedAt: string | null;
  preview: string;
}

function collectDatesFromSubdir(dirPath: string): Map<string, { filePath: string; size: number; mtimeMs: number }> {
  const result = new Map<string, { filePath: string; size: number; mtimeMs: number }>();
  if (!fs.existsSync(dirPath) || !fs.lstatSync(dirPath).isDirectory()) return result;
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
    const folder = path.dirname(filePath);
    const content = readManagedText(path.dirname(folder), path.basename(folder), path.basename(filePath));
    if (content == null) return "";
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
      contentId: date,
      hasRaw: Boolean(rawInfo),
      hasDistilled: Boolean(distInfo),
      rawBytes: rawInfo?.size ?? 0,
      distilledBytes: distInfo?.size ?? 0,
      updatedAt: latestMs > 0 ? new Date(latestMs).toISOString() : null,
      preview: previewSource ? readPreview(previewSource) : ""
    };
  });
}

export const dailyThoughtsRouter = Router();

/**
 * GET /api/daily-thoughts?limit=30
 * 只读列出随想素材目录（raw/ + distilled/）中的日期列表与摘要预览。
 */
dailyThoughtsRouter.get("/", (req, res) => {
  const baseDir = getDailyThoughtsDir();
  const limit = Number(req.query.limit) || 30;
  if (!sourceAvailable(baseDir)) {
    res.status(503).json({ available: false, error: "随想目录不可用，请核对 DAILY_THOUGHTS_DIR" });
    return;
  }
  const thoughts = listDailyThoughts(baseDir, limit);
  res.set("Cache-Control", "private, no-store").json({
    available: true,
    count: thoughts.length,
    thoughts
  });
});

/**
 * GET /api/daily-thoughts/:contentId
 * v11 uses the exact calendar date. Do not infer ownership from legacy prefixes.
 */
dailyThoughtsRouter.get("/:contentId", (req, res) => {
  const contentId = req.params.contentId;
  if (!isValidThoughtDate(contentId)) {
    res.status(400).json({ error: "contentId 必须是有效的 YYYY-MM-DD 日期" });
    return;
  }
  const detail = readDailyThoughtByDate(contentId);
  if (!detail) {
    res.status(404).json({ error: "未找到随想素材" });
    return;
  }
  const { date, raw, distilled } = detail;
  const materials = (["raw", "distilled"] as const).flatMap(kind => {
    const text = detail[kind];
    return text?.trim() ? [{ kind, sha256: createHash("sha256").update(text).digest("hex") }] : [];
  });
  res.set("Cache-Control", "private, no-store").json({
    contentId, materials, thought: { date, raw, distilled }
  });
});
