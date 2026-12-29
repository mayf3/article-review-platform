import fs from "node:fs";
import path from "node:path";
import { db, getArticleById, getRuntimeArticlesPath } from "../db";
import { isValidThoughtDate, readDailyThoughtByDate } from "./dailyThoughts";
import { readManagedText } from "./managedFiles";
import { ensureArticleProject } from "./markdown";
import { computeDigest, createVersion, getCurrentVersionId, getVersionRowForArticle } from "./versions";

export class MaterialError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

interface Binding {
  content_id: string;
  article_id: number;
  version_id: number;
  kind: "raw" | "distilled";
  request_sha256: string;
}

interface Report {
  review_id: number;
  version_id: number;
  analysis: string;
  sha256: string;
}

function requireId(value: unknown): asserts value is string {
  if (typeof value !== "string" || !isValidThoughtDate(value)) {
    throw new MaterialError(400, "需要明确的每日随想 contentId");
  }
}

function validateKeys(value: unknown, keys: string[]): asserts value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      Object.keys(value).some(k => !keys.includes(k))) {
    throw new MaterialError(400, "含不支持的字段");
  }
}

function isDigest(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
}

function findBinding(contentId: string): Binding | undefined {
  const binding = db.prepare("SELECT * FROM daily_article_sources WHERE content_id = ?")
    .get(contentId) as Binding | undefined;
  // Old rows contain a date but no exact source binding. Do not adopt or duplicate them.
  if (db.prepare("SELECT 1 FROM articles WHERE source_thought_date = ? AND id != ?")
    .get(contentId, binding?.article_id ?? -1)) {
    throw new MaterialError(409, "存在待核对的旧稿，不能认领或重建");
  }
  return binding;
}

// Keep incomplete writes outside the legacy seed scanner (which imports
// first-level directories containing draft.md on every startup).
function managedRoot() {
  const root = path.join(getRuntimeArticlesPath(), ".daily");
  if (fs.existsSync(root) && !fs.lstatSync(root).isDirectory()) {
    throw new MaterialError(409, "工作目录不可用");
  }
  return root;
}

function checkedVersion(articleId: number, versionId: number, expected?: string) {
  const version = getVersionRowForArticle(articleId, versionId);
  const article = getArticleById(articleId);
  if (!article || !version) throw new MaterialError(404, "未找到对应版本");
  const binding = db.prepare("SELECT content_id FROM daily_article_sources WHERE article_id = ?")
    .get(articleId) as Pick<Binding, "content_id"> | undefined;
  if (!binding || article.slug !== "daily-" + binding.content_id) {
    throw new MaterialError(409, "非受管稿件");
  }
  const project = path.join(managedRoot(), article.slug);
  if (article.project_path !== project || !fs.lstatSync(project).isDirectory() ||
      version.file_name !== `v${versionId}.md` || (expected && version.content_digest !== expected)) {
    throw new MaterialError(409, "稿件版本或摘要不符");
  }
  const markdown = readManagedText(project, "archive", version.file_name);
  if (markdown == null || computeDigest(markdown) !== version.content_digest) {
    throw new MaterialError(409, "原稿文件不可核实");
  }
  const sha256 = version.content_digest;
  const ref = `/api/articles/${articleId}/versions/${versionId}?sha256=${sha256}`;
  return { version, markdown, pointer: { articleId, versionId, sha256, ref } };
}

export function readPinnedVersion(articleId: number, versionId: number, sha256: unknown) {
  if (!isDigest(sha256)) throw new MaterialError(400, "需要有效的 SHA-256");
  const { version, markdown } = checkedVersion(articleId, versionId, sha256);
  return { version: { ...version, is_current: getCurrentVersionId(articleId) === versionId }, markdown };
}

function receipt(binding: Binding) {
  const { content_id: contentId, article_id: id, kind } = binding;
  const { pointer } = checkedVersion(id, binding.version_id);
  return {
    article: { id, contentId }, source: { ...pointer, kind },
    submission: { materialRefs: [pointer.ref], materialSummary: `随想 ${contentId} · ${kind} · v${pointer.versionId}` }
  };
}

export function lookupDailyArticle(contentId: unknown) {
  requireId(contentId);
  return db.transaction(() => {
    const binding = findBinding(contentId);
    if (binding) return receipt(binding);
    assertUnclaimed("daily-" + contentId);
    return null;
  })();
}

function assertUnclaimed(slug: string) {
  const project = path.join(managedRoot(), slug);
  if (fs.existsSync(project) || db.prepare("SELECT 1 FROM articles WHERE slug = ?").get(slug)) {
    throw new MaterialError(409, "工作目录或稿件已存在，须先核对");
  }
  return project;
}

export function claimDailyArticle(input: unknown) {
  validateKeys(input, ["contentId", "title", "kind", "sha256", "workflow_instance_id"]);
  const { contentId, title, kind, sha256, workflow_instance_id: instance } = input;
  requireId(contentId);
  if (typeof title !== "string" || !title.trim() || title.length > 512 ||
      (kind !== "raw" && kind !== "distilled") || !isDigest(sha256) ||
      (instance !== undefined && (typeof instance !== "string" || !instance.trim() || instance.length > 128))) {
    throw new MaterialError(400, "请提供标题、明确的素材类型和摘要");
  }
  const fingerprint = computeDigest(JSON.stringify([contentId, title, kind, sha256, instance ?? null]));
  return db.transaction(() => {
    const existing = findBinding(contentId);
    if (existing) {
      if (existing.request_sha256 !== fingerprint) {
        throw new MaterialError(409, "contentId 已绑定其他输入，请按原键查回");
      }
      return { created: false, body: receipt(existing) };
    }

    const text = readDailyThoughtByDate(contentId)?.[kind];
    if (!text?.trim()) throw new MaterialError(404, "所选素材缺失或为空");
    if (computeDigest(text) !== sha256) throw new MaterialError(409, "素材已变化，请重新读取");
    const slug = `daily-${contentId}`;
    const project = assertUnclaimed(slug);
    const row = db.prepare(`
      INSERT INTO articles(title, slug, project_path, source, source_thought_date, workflow_instance_id)
      VALUES (?, ?, ?, 'daily-thoughts', ?, ?)
    `).run(title, slug, project, contentId, instance ?? null);
    const articleId = Number(row.lastInsertRowid);

    // An interrupted filesystem write is not a receipt. Never overwrite or
    // recursively remove a pre-existing directory, even on retry.
    fs.mkdirSync(managedRoot(), { recursive: true, mode: 0o700 });
    fs.mkdirSync(project, { mode: 0o700 });
    const { version } = createVersion({ articleId, content: text, createdBy: "daily-thoughts" });
    ensureArticleProject({ title, slug }, project);
    const binding: Binding = { content_id: contentId, article_id: articleId, kind,
      version_id: version.id, request_sha256: fingerprint };
    db.prepare(`
      INSERT INTO daily_article_sources(content_id, article_id, kind, version_id, request_sha256)
      VALUES (@content_id, @article_id, @kind, @version_id, @request_sha256)
    `).run(binding);
    return { created: true, body: receipt(binding) };
  }).immediate();
}

function reportReceipt(articleId: number, report: Report) {
  const { pointer: draft } = checkedVersion(articleId, report.version_id);
  if (computeDigest(report.analysis) !== report.sha256) throw new MaterialError(409, "报告摘要不符");
  const reviewId = report.review_id;
  const ref = `/api/articles/${articleId}/style-analysis/${reviewId}?sha256=${report.sha256}`;
  return {
    draft,
    report: { articleId, versionId: report.version_id, reviewId, sha256: report.sha256, ref },
    submission: { materialRefs: [draft.ref, ref], materialSummary: `稿件 ${articleId} · v${report.version_id} · 文风报告 ${reviewId}` }
  };
}

// A style report is an advisory attachment to a versioned Review. It never
// advances a workflow, approves an article or attests to the caller's identity.
export function submitStyleAnalysis(articleId: number, input: unknown) {
  validateKeys(input, ["contentId", "versionId", "sha256", "analysis"]);
  const { contentId, versionId, sha256, analysis } = input;
  requireId(contentId);
  if (!isDigest(sha256) || typeof versionId !== "number" || !Number.isSafeInteger(versionId) || versionId < 1 ||
      typeof analysis !== "string" || !analysis.trim() || Buffer.byteLength(analysis) > 256 * 1024) {
    throw new MaterialError(400, "需要原稿版本、摘要及有效的文风分析");
  }
  return db.transaction(() => {
    const binding = findBinding(contentId);
    if (!binding || binding.article_id !== articleId) throw new MaterialError(404, "原稿不匹配");
    if (getCurrentVersionId(articleId) !== versionId) throw new MaterialError(409, "稿件已换版");
    checkedVersion(articleId, versionId, sha256);
    const existing = db.prepare("SELECT * FROM review_style_reports WHERE version_id = ?")
      .get(versionId) as Report | undefined;
    if (existing) {
      if (existing.analysis !== analysis) throw new MaterialError(409, "该版本已有另一份文风分析");
      return { created: false, body: reportReceipt(articleId, existing) };
    }
    const row = db.prepare(`
      INSERT INTO reviews(article_id, reviewed_version_id, round, verdict, reviewer, source)
      VALUES (?, ?, 0, 'advisory', 'unverified', 'writing-style-analyst')
    `).run(articleId, versionId);
    const report = { review_id: Number(row.lastInsertRowid), version_id: versionId,
      analysis, sha256: computeDigest(analysis) };
    db.prepare(`
      INSERT INTO review_style_reports(review_id, version_id, analysis, sha256)
      VALUES (@review_id, @version_id, @analysis, @sha256)
    `).run(report);
    return { created: true, body: reportReceipt(articleId, report) };
  }).immediate();
}

// Reconcile an unknown POST result with the original article, version and
// digest, even after a new article version supersedes the reviewed one.
export function lookupStyleByDraft(articleId: number, versionId: number, sha256: unknown) {
  if (!isDigest(sha256)) throw new MaterialError(400, "需要原稿 SHA-256");
  checkedVersion(articleId, versionId, sha256);
  const report = db.prepare("SELECT review_id, sha256 FROM review_style_reports WHERE version_id = ?")
    .get(versionId) as Pick<Report, "review_id" | "sha256"> | undefined;
  if (!report) throw new MaterialError(404, "未找到对应报告");
  return readStyleAnalysis(articleId, report.review_id, report.sha256);
}

export function readStyleAnalysis(articleId: number, reviewId: number, sha256: unknown) {
  if (!isDigest(sha256)) throw new MaterialError(400, "需要有效的 SHA-256");
  const report = db.prepare(`
    SELECT s.* FROM review_style_reports s JOIN reviews r ON r.id = s.review_id
      AND r.reviewed_version_id = s.version_id WHERE r.article_id = ? AND s.review_id = ?
  `).get(articleId, reviewId) as Report | undefined;
  if (!report) throw new MaterialError(404, "未找到对应报告");
  if (report.sha256 !== sha256) throw new MaterialError(409, "报告摘要不符");
  const { draft, report: pointer } = reportReceipt(articleId, report);
  return { draft, report: pointer, analysis: report.analysis, isCurrent: getCurrentVersionId(articleId) === report.version_id };
}
