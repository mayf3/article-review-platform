import fs from "node:fs";
import path from "node:path";
import { Router } from "express";
import { db, getArticleById, getArticleRows, getRuntimeArticlesPath } from "../db";
import { ensureArticleProject, readDraftMarkdown } from "../services/markdown";
import {
  computeDigest,
  createVersion,
  getCurrentVersionId,
  getVersionRow,
  getVersionRowForArticle,
  listVersions,
  readVersionFile,
  validateVersionRelations
} from "../services/versions";
import {
  ARTICLE_STATUSES,
  ArticleStatus,
  ArticleRow,
  COMPLEXITIES,
  Complexity,
  CONTENT_TYPES,
  ContentType,
  PRIORITIES,
  Priority,
  PLATFORMS,
  isValidPlatform,
  mapArticle
} from "../types";
import { isValidTransition } from "../services/status-transitions";
import { handoffArticleToPublish } from "../services/publishBridge";

export const articlesRouter = Router();

function normalizePlatforms(input: unknown): string[] {
  if (Array.isArray(input)) {
    return input.map(String).map((item) => item.trim()).filter((p) => p && isValidPlatform(p));
  }
  if (typeof input === "string") {
    return input
      .split(",")
      .map((item) => item.trim())
      .filter((p) => p && isValidPlatform(p));
  }
  return [];
}

function normalizePriority(input: unknown): Priority {
  return PRIORITIES.includes(input as Priority) ? (input as Priority) : "medium";
}

function normalizeStatus(input: unknown): ArticleStatus {
  return ARTICLE_STATUSES.includes(input as ArticleStatus) ? (input as ArticleStatus) : "draft";
}

function normalizeComplexity(input: unknown): Complexity | null {
  if (input == null || input === "") return null;
  return COMPLEXITIES.includes(input as Complexity) ? (input as Complexity) : null;
}

function normalizeContentType(input: unknown): ContentType | null {
  if (input == null || input === "") return null;
  return CONTENT_TYPES.includes(input as ContentType) ? (input as ContentType) : null;
}

function defaultPlatformStatus(platforms: string[]) {
  return Object.fromEntries(platforms.map((platform) => [platform, "pending"]));
}

function slugFromTitle(title: string) {
  return title
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fa5]+/gi, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
}

/**
 * GET /api/articles
 * Query: status, priority, platform, q, sort, order, page, pageSize
 * 支持分页、排序和筛选的文章列表
 */
articlesRouter.get("/", (req, res) => {
  const status = String(req.query.status ?? "");
  const priority = String(req.query.priority ?? "");
  const platform = String(req.query.platform ?? "");
  const complexity = String(req.query.complexity ?? "");
  const contentType = String(req.query.content_type ?? "");
  const workflowInstanceId = String(req.query.workflow_instance_id ?? "").trim();
  const sourceThoughtDate = String(req.query.source_thought_date ?? "").trim();
  const q = String(req.query.q ?? "").trim().toLowerCase();

  // 分页参数
  const page = Math.max(1, Number(req.query.page) || 1);
  const pageSize = Math.min(100, Math.max(1, Number(req.query.pageSize) || 50));

  // 排序参数
  const allowedSortFields = ["updated_at", "created_at", "title", "priority", "review_round", "published_at"];
  const sortField = allowedSortFields.includes(String(req.query.sort)) ? String(req.query.sort) : "updated_at";
  const sortOrder = String(req.query.order).toLowerCase() === "asc" ? "ASC" : "DESC";

  let articles = getArticleRows().map(mapArticle);
  if (ARTICLE_STATUSES.includes(status as ArticleStatus)) {
    articles = articles.filter((article) => article.status === status);
  }
  if (PRIORITIES.includes(priority as never)) {
    articles = articles.filter((article) => article.priority === priority);
  }
  if (COMPLEXITIES.includes(complexity as Complexity)) {
    articles = articles.filter((article) => article.complexity === complexity);
  }
  if (CONTENT_TYPES.includes(contentType as ContentType)) {
    articles = articles.filter((article) => article.content_type === contentType);
  }
  if (workflowInstanceId) {
    articles = articles.filter((article) => article.workflow_instance_id === workflowInstanceId);
  }
  if (sourceThoughtDate) {
    articles = articles.filter((article) => article.source_thought_date === sourceThoughtDate);
  }
  if (platform) {
    articles = articles.filter((article) => article.target_platforms.includes(platform));
  }
  if (q) {
    articles = articles.filter(
      (article) =>
        article.title.toLowerCase().includes(q) ||
        article.slug.toLowerCase().includes(q) ||
        (article.core_claim ?? "").toLowerCase().includes(q)
    );
  }

  // 排序
  articles.sort((a, b) => {
    const aVal = a[sortField as keyof typeof a] ?? "";
    const bVal = b[sortField as keyof typeof b] ?? "";
    const cmp = String(aVal).localeCompare(String(bVal));
    return sortOrder === "ASC" ? cmp : -cmp;
  });

  // 分页
  const total = articles.length;
  const totalPages = Math.ceil(total / pageSize);
  const offset = (page - 1) * pageSize;
  const pagedArticles = articles.slice(offset, offset + pageSize);

  res.json({
    articles: pagedArticles,
    pagination: {
      page,
      pageSize,
      total,
      totalPages
    }
  });
});

/**
 * POST /api/articles
 * Body: title, slug?, status?, priority?, target_platforms?, project_path?
 * Creates article metadata in SQLite and ensures docs/projects/{slug}/draft.md exists.
 */
articlesRouter.post("/", (req, res) => {
  const title = String(req.body.title ?? "").trim();
  // 如果外部显式传入 slug，优先使用；否则从 title 自动生成
  const rawSlug = req.body.slug != null ? String(req.body.slug).trim() : "";
  const slug = rawSlug || slugFromTitle(title);
  if (!title || !slug) {
    res.status(400).json({ error: "title 和 slug 为必填项" });
    return;
  }

  const targetPlatforms = normalizePlatforms(req.body.target_platforms);
  const projectPath =
    typeof req.body.project_path === "string" && req.body.project_path.trim()
      ? req.body.project_path.trim()
      : path.join(getRuntimeArticlesPath(), slug);

  ensureArticleProject({ title, slug }, projectPath);

  try {
    const result = db
      .prepare(
        `
        INSERT INTO articles (
          title, slug, status, review_round, project_path, priority, complexity, content_type, source,
          target_platforms, platform_status, feishu_url, github_url, wechat_draft_url,
          workflow_instance_id, workflow_node_id, workflow_status, source_thought_date,
          target_audience, core_claim, estimated_words
        )
        VALUES (
          @title, @slug, @status, @review_round, @project_path, @priority, @complexity, @content_type, @source,
          @target_platforms, @platform_status, @feishu_url, @github_url, @wechat_draft_url,
          @workflow_instance_id, @workflow_node_id, @workflow_status, @source_thought_date,
          @target_audience, @core_claim, @estimated_words
        )
      `
      )
      .run({
        title,
        slug,
        status: normalizeStatus(req.body.status),
        review_round: Number(req.body.review_round ?? 0),
        project_path: projectPath,
        priority: normalizePriority(req.body.priority),
        complexity: normalizeComplexity(req.body.complexity),
        content_type: normalizeContentType(req.body.content_type),
        source: String(req.body.source ?? "user-request"),
        target_platforms: JSON.stringify(targetPlatforms),
        platform_status: JSON.stringify(defaultPlatformStatus(targetPlatforms)),
        feishu_url: req.body.feishu_url ?? null,
        github_url: req.body.github_url ?? null,
        wechat_draft_url: req.body.wechat_draft_url ?? null,
        workflow_instance_id: req.body.workflow_instance_id ?? null,
        workflow_node_id: req.body.workflow_node_id ?? null,
        workflow_status: req.body.workflow_status ?? null,
        source_thought_date: req.body.source_thought_date ?? null,
        target_audience: req.body.target_audience ?? null,
        core_claim: req.body.core_claim ?? null,
        estimated_words: req.body.estimated_words ? Number(req.body.estimated_words) : null
      });

    const article = getArticleById(Number(result.lastInsertRowid));
    res.status(201).json({ article });
  } catch (error) {
    const message = error instanceof Error ? error.message : "创建文章失败";
    if (message.includes("UNIQUE")) {
      res.status(409).json({ error: "slug 已存在" });
      return;
    }
    res.status(500).json({ error: message });
  }
});

// ============================================================
// 内容版本（content_versions）—— 版本—审稿—修改版本 可追溯闭环
// draft.md 始终是当前工作副本；正式创建版本时生成不可覆盖的 archive 快照。
// 这些路由必须在 GET /:id 之前注册，以免被通配路径吞掉。
// ============================================================

/**
 * GET /api/articles/:id/versions
 * 列出一篇内容的全部版本（最新在前），标注当前正式版本。
 */
articlesRouter.get("/:id/versions", (req, res) => {
  const article = getArticleById(Number(req.params.id));
  if (!article) {
    res.status(404).json({ error: "文章不存在" });
    return;
  }
  res.json({ versions: listVersions(article.id) });
});

/**
 * GET /api/articles/:id/versions/current
 * 读取当前正式版本（即该文章最新的一条 content_versions 记录）。
 */
articlesRouter.get("/:id/versions/current", (req, res) => {
  const article = getArticleById(Number(req.params.id));
  if (!article) {
    res.status(404).json({ error: "文章不存在" });
    return;
  }
  const currentId = getCurrentVersionId(article.id);
  if (currentId == null) {
    res.status(404).json({ error: "该文章尚无正式版本" });
    return;
  }
  const version = getVersionRowForArticle(article.id, currentId);
  if (!version) {
    res.status(404).json({ error: "当前版本不存在" });
    return;
  }
  let markdown = "";
  try {
    markdown = readVersionFile(article, version.file_name);
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : "读取版本内容失败" });
    return;
  }
  res.json({ version: { ...version, is_current: true }, markdown });
});

/**
 * GET /api/articles/:id/versions/:versionId
 * 读取指定版本（含磁盘上的真实内容）。
 */
articlesRouter.get("/:id/versions/:versionId", (req, res) => {
  const article = getArticleById(Number(req.params.id));
  if (!article) {
    res.status(404).json({ error: "文章不存在" });
    return;
  }
  const versionId = Number(req.params.versionId);
  const version = getVersionRowForArticle(article.id, versionId);
  if (!version) {
    res.status(404).json({ error: "版本不存在或不属于该文章" });
    return;
  }
  let markdown = "";
  try {
    markdown = readVersionFile(article, version.file_name);
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : "读取版本内容失败" });
    return;
  }
  res.json({ version: { ...version, is_current: version.id === getCurrentVersionId(article.id) }, markdown });
});

/**
 * POST /api/articles/:id/versions
 * 创建新版本：把当前 draft.md（或传入 content）快照为一个不可覆盖版本。
 *
 * Body（均可选，除 articleId）:
 *   content          — 指定版本内容；缺省时使用当前 draft.md 内容
 *   parent_version_id    — 新版本基于哪个旧版本（初版为空）
 *   source_review_id     — 新版本回应哪次审稿（非回应修改为空）
 *   change_summary       — 本次修改说明
 *   created_by           — 创建者标识
 *
 * 校验失败时不写库、不写文件，返回 422。
 */
articlesRouter.post("/:id/versions", (req, res) => {
  const article = getArticleById(Number(req.params.id));
  if (!article) {
    res.status(404).json({ error: "文章不存在" });
    return;
  }

  // content 缺省取当前 draft.md 工作副本
  const content =
    typeof req.body.content === "string"
      ? req.body.content
      : readDraftMarkdown(article).content;

  const parentVersionId =
    req.body.parent_version_id == null ? null : Number(req.body.parent_version_id);
  const sourceReviewId =
    req.body.source_review_id == null ? null : Number(req.body.source_review_id);

  try {
    validateVersionRelations({
      articleId: article.id,
      parentVersionId,
      sourceReviewId
    });
  } catch (err) {
    res.status(422).json({ error: err instanceof Error ? err.message : "版本关系校验失败" });
    return;
  }

  try {
    const result = createVersion({
      articleId: article.id,
      content,
      parentVersionId,
      sourceReviewId,
      changeSummary: req.body.change_summary ?? null,
      createdBy: req.body.created_by
    });
    res.status(201).json({ version: result.version });
  } catch (err) {
    res.status(422).json({ error: err instanceof Error ? err.message : "创建版本失败" });
  }
});

/**
 * GET /api/articles/:id/archive
 * 兼容并升级旧的版本列表接口：优先返回 content_versions 表中的版本记录；
 * 当文章尚无任何版本记录时，回退列出 archive/ 目录里的历史 .md 文件（只读兼容），
 * 避免与旧前端断链。最终只此一套版本事实。
 */
articlesRouter.get("/:id/archive", (req, res) => {
  const article = getArticleById(Number(req.params.id));
  if (!article) {
    res.status(404).json({ error: "文章不存在" });
    return;
  }

  const tracked = listVersions(article.id);
  if (tracked.length > 0) {
    res.json({ versions: tracked });
    return;
  }

  // 回退：尚未进入版本表的旧 archive 文件，只读兼容
  if (!article.project_path) {
    res.json({ versions: [] });
    return;
  }
  const archiveDir = path.join(article.project_path, "archive");
  if (!fs.existsSync(archiveDir)) {
    res.json({ versions: [] });
    return;
  }
  const legacy = fs
    .readdirSync(archiveDir)
    .filter((f) => f.endsWith(".md"))
    .sort()
    .map((f) => ({ filename: f, path: path.join(archiveDir, f) }));
  res.json({ versions: legacy });
});

/**
 * GET /api/articles/:id
 * Returns one article metadata record by numeric id.
 */
articlesRouter.get("/:id", (req, res) => {
  const article = getArticleById(Number(req.params.id));
  if (!article) {
    res.status(404).json({ error: "文章不存在" });
    return;
  }
  res.json({ article });
});

/**
 * PUT /api/articles/:id
 * Body: any editable article metadata fields.
 * Updates status, links, target platforms, and editorial metadata.
 */
articlesRouter.put("/:id", (req, res) => {
  const article = getArticleById(Number(req.params.id));
  if (!article) {
    res.status(404).json({ error: "文章不存在" });
    return;
  }

  const fields: Record<string, unknown> = {};
  const stringFields = [
    "title",
    "slug",
    "project_path",
    "source",
    "feishu_url",
    "github_url",
    "wechat_draft_url",
    "workflow_instance_id",
    "workflow_node_id",
    "workflow_status",
    "source_thought_date",
    "target_audience",
    "core_claim"
  ];
  for (const field of stringFields) {
    if (field in req.body) fields[field] = req.body[field] ?? null;
  }
  if ("status" in req.body) {
    const newStatus = normalizeStatus(req.body.status);
    if (!isValidTransition(article.status, newStatus)) {
      res.status(422).json({
        error: `非法状态流转：${article.status} → ${newStatus}。允许的流转路径：draft → in_review → approved → publishing → published`,
        currentStatus: article.status,
        requestedStatus: newStatus
      });
      return;
    }
    fields.status = newStatus;
  }
  if ("priority" in req.body) fields.priority = normalizePriority(req.body.priority);
  if ("complexity" in req.body) fields.complexity = normalizeComplexity(req.body.complexity);
  if ("content_type" in req.body) fields.content_type = normalizeContentType(req.body.content_type);
  if ("review_round" in req.body) fields.review_round = Number(req.body.review_round);

  // 当状态改为 published 且尚未有 published_at 时自动填充
  if (req.body.status === "published" && !article.published_at) {
    fields.published_at = new Date().toISOString().replace("T", " ").replace(/\.\d+Z$/, "");
  }
  if ("estimated_words" in req.body) {
    fields.estimated_words = req.body.estimated_words ? Number(req.body.estimated_words) : null;
  }
  if ("target_platforms" in req.body) {
    const platforms = normalizePlatforms(req.body.target_platforms);
    fields.target_platforms = JSON.stringify(platforms);
    if (!("platform_status" in req.body)) {
      fields.platform_status = JSON.stringify({
        ...defaultPlatformStatus(platforms),
        ...article.platform_status
      });
    }
  }
  if ("platform_status" in req.body) {
    fields.platform_status = JSON.stringify(req.body.platform_status ?? {});
  }

  if (Object.keys(fields).length === 0) {
    res.json({ article });
    return;
  }

  const assignments = Object.keys(fields).map((field) => `${field} = @${field}`);
  db.prepare(
    `UPDATE articles SET ${assignments.join(", ")}, updated_at = CURRENT_TIMESTAMP WHERE id = @id`
  ).run({ ...fields, id: article.id });

  res.json({ article: getArticleById(article.id) });
});

/**
 * DELETE /api/articles/:id
 * Deletes article metadata, comments, and reviews from SQLite. Draft files are left on disk.
 */
articlesRouter.delete("/:id", (req, res) => {
  const result = db.prepare("DELETE FROM articles WHERE id = ?").run(Number(req.params.id));
  if (result.changes === 0) {
    res.status(404).json({ error: "文章不存在" });
    return;
  }
  res.status(204).send();
});

/**
 * GET /api/articles/:id/content
 * Returns the raw markdown content of the article's draft.md.
 */
articlesRouter.get("/:id/content", (req, res) => {
  const article = getArticleById(Number(req.params.id));
  if (!article) {
    res.status(404).json({ error: "文章不存在" });
    return;
  }

  const projectPath = article.project_path;
  if (!projectPath) {
    res.status(404).json({ error: "文章没有关联的项目目录" });
    return;
  }

  const draftPath = path.join(projectPath, "draft.md");
  if (!fs.existsSync(draftPath)) {
    res.status(404).json({ error: "草稿文件不存在", path: draftPath });
    return;
  }

  try {
    const content = fs.readFileSync(draftPath, "utf8");
    res.json({
      articleId: article.id,
      title: article.title,
      content,
      path: draftPath,
      wordCount: content.length
    });
  } catch (err) {
    res.status(500).json({ error: "读取草稿失败", detail: String(err) });
  }
});

/**
 * POST /api/articles/:id/publish
 * Marks the article as published and simulates per-platform publish completion for MVP.
 */
articlesRouter.post("/:id/publish", (req, res) => {
  const article = getArticleById(Number(req.params.id));
  if (!article) {
    res.status(404).json({ error: "文章不存在" });
    return;
  }

  const targets = article.target_platforms.length ? article.target_platforms : ["github"];
  const platformStatus = Object.fromEntries(targets.map((platform) => [platform, "published"]));

  db.prepare(
    `
    UPDATE articles
    SET status = 'published',
        platform_status = @platform_status,
        published_at = CURRENT_TIMESTAMP,
        updated_at = CURRENT_TIMESTAMP
    WHERE id = @id
  `
  ).run({
    id: article.id,
    platform_status: JSON.stringify(platformStatus)
  });

  res.json({
    article: getArticleById(article.id),
    publishStatus: platformStatus
  });
});

/**
 * POST /api/articles/:id/publish/:platform
 * 逐平台发布：将单个平台标记为 publishing → published
 */
articlesRouter.post("/:id/publish/:platform", (req, res) => {
  const article = getArticleById(Number(req.params.id));
  if (!article) {
    res.status(404).json({ error: "文章不存在" });
    return;
  }

  const platform = String(req.params.platform);
  if (!article.target_platforms.includes(platform)) {
    res.status(400).json({ error: `平台 ${platform} 不在该文章的目标平台列表中` });
    return;
  }

  const currentStatus = article.platform_status[platform] ?? "pending";
  if (currentStatus === "published") {
    res.status(400).json({ error: `平台 ${platform} 已发布` });
    return;
  }

  // 更新单个平台状态为 published
  const newPlatformStatus = { ...article.platform_status, [platform]: "published" };

  // 检查是否所有平台都已 published
  const allPublished = article.target_platforms.every(
    (p) => newPlatformStatus[p] === "published"
  );

  // 如果有任一平台正在发布，状态为 publishing；全部完成则为 published
  const anyPublishing = article.target_platforms.some(
    (p) => newPlatformStatus[p] === "publishing" || newPlatformStatus[p] === "published"
  );
  const newArticleStatus = allPublished ? "published" : anyPublishing ? "publishing" : article.status;

  db.prepare(
    `
    UPDATE articles
    SET status = @status,
        platform_status = @platform_status,
        published_at = COALESCE(published_at, CURRENT_TIMESTAMP),
        updated_at = CURRENT_TIMESTAMP
    WHERE id = @id
  `
  ).run({
    id: article.id,
    status: newArticleStatus,
    platform_status: JSON.stringify(newPlatformStatus)
  });

  res.json({
    article: getArticleById(article.id),
    platform,
    platformStatus: newPlatformStatus[platform]
  });
});

/**
 * GET /api/articles/:id/publish-status
 * Returns article-level and per-platform publication state.
 */
articlesRouter.get("/:id/publish-status", (req, res) => {
  const article = getArticleById(Number(req.params.id));
  if (!article) {
    res.status(404).json({ error: "文章不存在" });
    return;
  }
  res.json({
    articleId: article.id,
    status: article.status,
    platformStatus: article.platform_status,
    publishedAt: article.published_at
  });
});

/**
 * GET /api/articles/:id/publish-logs
 * Returns publish logs for an article.
 */
articlesRouter.get("/:id/publish-logs", (req, res) => {
  const article = getArticleById(Number(req.params.id));
  if (!article) {
    res.status(404).json({ error: "文章不存在" });
    return;
  }

  const platform = req.query.platform ? String(req.query.platform) : null;
  const logs = platform
    ? db.prepare("SELECT * FROM publish_logs WHERE article_id = ? AND platform = ? ORDER BY created_at DESC").all(article.id, platform)
    : db.prepare("SELECT * FROM publish_logs WHERE article_id = ? ORDER BY created_at DESC").all(article.id);

  res.json({ articleId: article.id, logs });
});

/**
 * POST /api/articles/:id/publish-logs
 * Create a publish log entry and return the complete log object.
 */
articlesRouter.post("/:id/publish-logs", (req, res) => {
  const article = getArticleById(Number(req.params.id));
  if (!article) {
    res.status(404).json({ error: "文章不存在" });
    return;
  }

  const { platform, stage, status, error_code, message, details } = req.body;
  if (!platform || !stage) {
    res.status(400).json({ error: "platform 和 stage 为必填项" });
    return;
  }

  const result = db.prepare(`
    INSERT INTO publish_logs (article_id, platform, stage, status, error_code, message, details)
    VALUES (@article_id, @platform, @stage, @status, @error_code, @message, @details)
  `).run({
    article_id: article.id,
    platform: String(platform),
    stage: String(stage),
    status: String(status ?? "pending"),
    error_code: error_code ? String(error_code) : null,
    message: message ? String(message) : null,
    details: details ? JSON.stringify(details) : null
  });

  // 返回完整的 log 对象
  const log = db.prepare("SELECT * FROM publish_logs WHERE id = ?").get(Number(result.lastInsertRowid));
  res.status(201).json({ log });
});

/**
 * PUT /api/articles/:id/publish-logs/:logId
 * 更新 publish log 条目
 */
articlesRouter.put("/:id/publish-logs/:logId", (req, res) => {
  const article = getArticleById(Number(req.params.id));
  if (!article) {
    res.status(404).json({ error: "文章不存在" });
    return;
  }

  const logId = Number(req.params.logId);
  const existing = db.prepare("SELECT * FROM publish_logs WHERE id = ? AND article_id = ?").get(logId, article.id) as
    | Record<string, unknown>
    | undefined;
  if (!existing) {
    res.status(404).json({ error: "发布日志不存在" });
    return;
  }

  const fields: Record<string, unknown> = {};
  const allowedFields = ["stage", "status", "error_code", "message", "retry_count"];
  for (const field of allowedFields) {
    if (field in req.body) fields[field] = req.body[field];
  }
  if ("details" in req.body) fields.details = JSON.stringify(req.body.details);

  if (Object.keys(fields).length === 0) {
    res.json({ log: existing });
    return;
  }

  const assignments = Object.keys(fields).map((field) => `${field} = @${field}`);
  db.prepare(
    `UPDATE publish_logs SET ${assignments.join(", ")}, updated_at = CURRENT_TIMESTAMP WHERE id = @id`
  ).run({ ...fields, id: logId });

  const log = db.prepare("SELECT * FROM publish_logs WHERE id = ?").get(logId);
  res.json({ log });
});

/**
 * DELETE /api/articles/:id/publish-logs/:logId
 * 删除 publish log 条目
 */
articlesRouter.delete("/:id/publish-logs/:logId", (req, res) => {
  const article = getArticleById(Number(req.params.id));
  if (!article) {
    res.status(404).json({ error: "文章不存在" });
    return;
  }

  const logId = Number(req.params.logId);
  const result = db.prepare("DELETE FROM publish_logs WHERE id = ? AND article_id = ?").run(logId, article.id);
  if (result.changes === 0) {
    res.status(404).json({ error: "发布日志不存在" });
    return;
  }
  res.status(204).send();
});

/**
 * POST /api/articles/:id/handoff-publish
 * Packages article with UAE v1 envelope via shared workbench-bridge and sends to publish (18770).
 */
articlesRouter.post("/:id/handoff-publish", async (req, res) => {
  const article = getArticleById(Number(req.params.id));
  if (!article) {
    res.status(404).json({ error: "文章不存在" });
    return;
  }
  let markdown = typeof req.body?.markdown === "string" ? req.body.markdown : "";
  if (!markdown.trim()) {
    try {
      markdown = readDraftMarkdown(article).content;
    } catch {
      markdown = "";
    }
  }
  if (!markdown.trim()) {
    res.status(422).json({ error: "文章正文为空，无法生成发布包" });
    return;
  }
  try {
    const result = await handoffArticleToPublish({
      article,
      markdown,
      targetPlatforms: Array.isArray(req.body?.target_platforms) ? req.body.target_platforms : undefined,
      workflowInstanceId: typeof req.body?.workflow_instance_id === "string" ? req.body.workflow_instance_id : undefined,
      rootSourceId: typeof req.body?.root_source_id === "string" ? req.body.root_source_id : undefined,
    });
    res.status(result.ok ? 200 : 502).json(result);
  } catch (err) {
    res.status(502).json({ error: "投递到发布台(18770)失败", detail: String(err) });
  }
});
