import { Router } from "express";
import { getArticleById } from "../db";
import { createLineDiff } from "../services/diff";
import {
  listArchiveVersions,
  parseMarkdownParagraphs,
  readDraftMarkdown,
  readVersionMarkdown
} from "../services/markdown";

export const filesRouter = Router();

/**
 * GET /api/articles/:id/draft
 * Reads the article's draft.md from the configured projects directory and returns raw Markdown plus parsed paragraphs.
 */
filesRouter.get("/:id/draft", (req, res) => {
  const article = getArticleById(Number(req.params.id));
  if (!article) {
    res.status(404).json({ error: "文章不存在" });
    return;
  }

  const draft = readDraftMarkdown(article);
  res.json({
    articleId: article.id,
    path: draft.path,
    markdown: draft.content,
    paragraphs: parseMarkdownParagraphs(draft.content)
  });
});

/**
 * GET /api/articles/:id/archives
 * Lists archived Markdown versions from docs/projects/{slug}/archive.
 */
filesRouter.get("/:id/archives", (req, res) => {
  const article = getArticleById(Number(req.params.id));
  if (!article) {
    res.status(404).json({ error: "文章不存在" });
    return;
  }
  res.json({ versions: listArchiveVersions(article) });
});

/**
 * GET /api/articles/:id/archives/:fileName
 * 读取一个 archive 文件的内容（按文件名，如 draft_v1.md）。
 *
 * 这是旧的"按文件名读 archive"能力的兼容入口，已从 /:id/versions/:version 迁移至此，
 * 以便把 GET /:id/versions/:versionId 收敛为由版本服务处理的正式版本读取入口。
 * 读取正式版本（含版本记录与关系）请使用 GET /:id/versions/:versionId。
 */
filesRouter.get("/:id/archives/:fileName", (req, res) => {
  const article = getArticleById(Number(req.params.id));
  if (!article) {
    res.status(404).json({ error: "文章不存在" });
    return;
  }

  const fileName = String(req.params.fileName ?? "draft");
  try {
    res.json({
      articleId: article.id,
      fileName,
      markdown: readVersionMarkdown(article, fileName)
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "读取版本失败";
    res.status(404).json({ error: message });
  }
});

/**
 * GET /api/articles/:id/diff?from=<version>&to=<version>
 * Returns a line-level diff between draft.md and/or any archived Markdown version.
 */
filesRouter.get("/:id/diff", (req, res) => {
  const article = getArticleById(Number(req.params.id));
  if (!article) {
    res.status(404).json({ error: "文章不存在" });
    return;
  }

  const from = String(req.query.from ?? "draft");
  const to = String(req.query.to ?? "draft");
  try {
    const fromContent = readVersionMarkdown(article, from);
    const toContent = readVersionMarkdown(article, to);
    res.json({
      from,
      to,
      diff: createLineDiff(fromContent, toContent)
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "读取版本失败";
    res.status(404).json({ error: message });
  }
});
