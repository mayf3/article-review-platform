import fs from "node:fs";
import path from "node:path";
import { readManagedText } from "./managedFiles";

export const DEFAULT_DAILY_THOUGHTS_DIR = path.join(process.cwd(), "data", "daily-thoughts");

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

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
  if (typeof date !== "string" || !DATE_RE.test(date)) return false;
  const day = new Date(date + "T00:00:00Z");
  return Number.isFinite(day.valueOf()) && day.toISOString().slice(0, 10) === date;
}

export function readDailyThoughtByDate(
  date: string,
  baseDir = getDailyThoughtsDir()
): DailyThoughtDetail | null {
  if (!isValidThoughtDate(date)) return null;
  if (!sourceAvailable(baseDir)) throw new Error("随想目录不可用");
  const raw = readManagedText(baseDir, "raw", date + ".md");
  const distilled = readManagedText(baseDir, "distilled", date + ".md");
  return raw === null && distilled === null ? null : { date, baseDir, raw, distilled };
}

export function sourceAvailable(baseDir: string) {
  if (!fs.existsSync(baseDir) || !fs.statSync(baseDir).isDirectory()) return false;
  const present = ["raw", "distilled"].map(kind => path.join(baseDir, kind)).filter(dir => fs.existsSync(dir));
  return present.length > 0 && present.every(dir => fs.lstatSync(dir).isDirectory());
}
