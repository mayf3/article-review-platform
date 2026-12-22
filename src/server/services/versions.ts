import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { db } from "../db";
import type { Article } from "../types";
import { resolveProjectPath } from "./markdown";

/**
 * 版本系统（content_versions）
 *
 * 这是系统中关于"内容版本"的单一事实来源。archive/*.md 文件只是版本内容
 * 在磁盘上的载体；每条 content_versions 记录对应一个不可覆盖的版本文件。
 *
 * 关系模型：
 *   version.parent_version_id  — 这个新版本基于哪个旧版本（初版为 null）
 *   version.source_review_id   — 这个新版本回应了哪次审稿（非回应修改为 null）
 *   review.reviewed_version_id — 这份审稿审查的是哪个具体版本
 *
 * draft.md 始终是当前工作副本；正式创建版本时把当时 draft.md 的内容快照成
 * 一个不可覆盖的 archive 文件，并写入一条 content_versions 记录。
 */

export interface ContentVersionRow {
  id: number;
  article_id: number;
  parent_version_id: number | null;
  source_review_id: number | null;
  created_by: string;
  created_at: string;
  change_summary: string | null;
  content_digest: string;
  file_name: string;
}

export interface ContentVersion extends ContentVersionRow {
  is_current: boolean;
}

const CREATED_BY_DEFAULT = "agent";

/** 计算内容的稳定摘要（sha256，hex）。只依赖真实文件内容。 */
export function computeDigest(content: string): string {
  return crypto.createHash("sha256").update(content, "utf8").digest("hex");
}

/** 版本文件命名：<slug-safe prefix>-v<id>.md，与历史 draft_vN.md 习惯一致且唯一。 */
export function versionFileName(articleId: number, versionId: number): string {
  return `v${versionId}.md`;
}

export function versionFilePath(article: Article, fileName: string): string {
  const safeName = path.basename(fileName);
  return path.join(resolveProjectPath(article), "archive", safeName);
}

/** 读取一个版本在磁盘上的真实内容。文件必须存在。 */
export function readVersionFile(article: Article, fileName: string): string {
  const filePath = versionFilePath(article, fileName);
  if (!fs.existsSync(filePath)) {
    throw new Error(`版本文件不存在: ${fileName}`);
  }
  return fs.readFileSync(filePath, "utf8");
}

export function getCurrentVersionId(articleId: number): number | null {
  const row = db
    .prepare(
      "SELECT id FROM content_versions WHERE article_id = ? ORDER BY id DESC LIMIT 1"
    )
    .get(articleId) as { id: number } | undefined;
  return row?.id ?? null;
}

export function getVersionRow(versionId: number): ContentVersionRow | null {
  const row = db
    .prepare("SELECT * FROM content_versions WHERE id = ?")
    .get(versionId) as ContentVersionRow | undefined;
  return row ?? null;
}

export function getVersionRowForArticle(
  articleId: number,
  versionId: number
): ContentVersionRow | null {
  const row = db
    .prepare("SELECT * FROM content_versions WHERE id = ? AND article_id = ?")
    .get(versionId, articleId) as ContentVersionRow | undefined;
  return row ?? null;
}

export function listVersionRows(articleId: number): ContentVersionRow[] {
  return db
    .prepare(
      "SELECT * FROM content_versions WHERE article_id = ? ORDER BY id DESC"
    )
    .all(articleId) as ContentVersionRow[];
}

function withCurrentFlag(rows: ContentVersionRow[], currentId: number | null): ContentVersion[] {
  return rows.map((row) => ({ ...row, is_current: row.id === currentId }));
}

export function listVersions(articleId: number): ContentVersion[] {
  const rows = listVersionRows(articleId);
  return withCurrentFlag(rows, getCurrentVersionId(articleId));
}

export interface CreateVersionInput {
  articleId: number;
  content: string;
  parentVersionId?: number | null;
  sourceReviewId?: number | null;
  changeSummary?: string | null;
  createdBy?: string;
}

export interface CreateVersionResult {
  version: ContentVersion;
  fileName: string;
}

/**
 * 校验创建版本时传入的关系。验证失败抛出 Error，调用方必须在写库/写文件前捕获，
 * 以保证不会产生数据库半成品或孤立版本文件。
 *
 * 规则：
 *  - parentVersionId 必须属于同一文章；
 *  - sourceReviewId 必须属于同一文章；
 *  - sourceReviewId 审查的版本必须与 parentVersionId 一致（同时传入时）；
 *  - parentVersionId 为空（初版）时 sourceReviewId 必须也为空。
 */
export function validateVersionRelations(input: {
  articleId: number;
  parentVersionId?: number | null;
  sourceReviewId?: number | null;
}): void {
  const { articleId, parentVersionId, sourceReviewId } = input;

  if (parentVersionId == null && sourceReviewId != null) {
    throw new Error("初版（无 parent_version_id）不能携带 source_review_id");
  }

  if (parentVersionId != null) {
    const parent = getVersionRowForArticle(articleId, parentVersionId);
    if (!parent) {
      throw new Error(`parent_version_id ${parentVersionId} 不属于文章 ${articleId} 或不存在`);
    }
  }

  if (sourceReviewId != null) {
    const review = db
      .prepare("SELECT article_id, reviewed_version_id FROM reviews WHERE id = ?")
      .get(sourceReviewId) as
      | { article_id: number; reviewed_version_id: number | null }
      | undefined;
    if (!review) {
      throw new Error(`source_review_id ${sourceReviewId} 不存在`);
    }
    if (review.article_id !== articleId) {
      throw new Error(`source_review_id ${sourceReviewId} 不属于文章 ${articleId}`);
    }
    if (review.reviewed_version_id == null) {
      throw new Error(`source_review_id ${sourceReviewId} 未绑定具体版本`);
    }
    if (parentVersionId != null && review.reviewed_version_id !== parentVersionId) {
      throw new Error(
        `source_review_id ${sourceReviewId} 审查的是版本 ${review.reviewed_version_id}，与 parent_version_id ${parentVersionId} 不一致`
      );
    }
  }
}

/**
 * 正式创建一个不可覆盖的版本。
 *
 * 顺序：先校验 → 写文件 → 写库。若写库失败，回滚已写文件，保证不留孤立版本文件。
 * 永不覆盖已有文件（文件名由自增 id 决定，天然唯一）。
 */
export function createVersion(input: CreateVersionInput): CreateVersionResult {
  const { articleId, content } = input;
  const parentVersionId = input.parentVersionId ?? null;
  const sourceReviewId = input.sourceReviewId ?? null;
  const changeSummary = input.changeSummary ?? null;
  const createdBy = input.createdBy ?? CREATED_BY_DEFAULT;

  // 校验在一切写入之前完成
  validateVersionRelations({ articleId, parentVersionId, sourceReviewId });

  const digest = computeDigest(content);

  // 先拿占位 id 决定文件名，再写文件，最后用该 id 写库。
  const insertRow = db
    .prepare(
      `INSERT INTO content_versions
        (article_id, parent_version_id, source_review_id, created_by, change_summary, content_digest, file_name)
       VALUES (@article_id, @parent_version_id, @source_review_id, @created_by, @change_summary, @content_digest, @file_name)`
    );

  const article = db
    .prepare("SELECT * FROM articles WHERE id = ?")
    .get(articleId) as Article | undefined;
  if (!article) {
    throw new Error(`文章 ${articleId} 不存在`);
  }

  const archiveDir = path.join(resolveProjectPath(article), "archive");
  fs.mkdirSync(archiveDir, { recursive: true });

  // 用事务保证 DB 一致；文件在事务内写入，失败时删除以避免孤立文件。
  const run = db.transaction(() => {
    // 先插入一条带临时文件名的记录以获得自增 id
    const placeholder = insertRow.run({
      article_id: articleId,
      parent_version_id: parentVersionId,
      source_review_id: sourceReviewId,
      created_by: createdBy,
      change_summary: changeSummary,
      content_digest: digest,
      file_name: "__pending__"
    });
    const versionId = Number(placeholder.lastInsertRowid);
    const fileName = versionFileName(articleId, versionId);
    const filePath = path.join(archiveDir, fileName);

    let fileWritten = false;
    try {
      // 永不覆盖：若同名文件已存在视为异常（自增 id 下不应发生）
      if (fs.existsSync(filePath)) {
        throw new Error(`版本文件已存在，拒绝覆盖: ${fileName}`);
      }
      fs.writeFileSync(filePath, content, "utf8");
      fileWritten = true;

      db.prepare("UPDATE content_versions SET file_name = ? WHERE id = ?").run(
        fileName,
        versionId
      );
      return versionId;
    } catch (err) {
      if (fileWritten) {
        try {
          fs.unlinkSync(filePath);
        } catch {
          /* best effort */
        }
      }
      throw err;
    }
  });

  const versionId = run();
  const row = getVersionRow(versionId)!;
  return {
    version: { ...row, is_current: true },
    fileName: row.file_name
  };
}
