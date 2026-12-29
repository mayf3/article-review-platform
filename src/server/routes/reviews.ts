import { Router } from "express";
import { db, getArticleById, getArticleRows, getReviewById } from "../db";
import { ArticleRow, ReviewIssue, ReviewRow, mapArticle, mapReview } from "../types";
import { getVersionRow } from "../services/versions";

export const reviewsRouter = Router();

/**
 * Review 与版本的关联。
 * reviewed_version_id 指向 content_versions.id，表示这份审稿审查的是哪个具体版本。
 * 旧审稿该字段为 null，继续兼容，不强制迁移。
 */
interface ReviewRowWithVersion extends ReviewRow {
  reviewed_version_id?: number | null;
}

/** 在 mapReview 结果上补回 reviewed_version_id（types.ts 的 Review 不含此列，保持兼容）。 */
function mapReviewWithVersion(row: ReviewRowWithVersion) {
  return { ...mapReview(row), reviewed_version_id: row.reviewed_version_id ?? null };
}

/** 校验 reviewed_version_id 属于该文章且存在。返回 422 错误信息或 null。 */
function validateReviewedVersion(
  articleId: number,
  reviewedVersionId: number | null | undefined
): string | null {
  if (reviewedVersionId == null) return null;
  const version = getVersionRow(Number(reviewedVersionId));
  if (!version) {
    return `版本 ${reviewedVersionId} 不存在`;
  }
  if (version.article_id !== articleId) {
    return `版本 ${reviewedVersionId} 不属于文章 ${articleId}`;
  }
  return null;
}

const verdicts = ["ready", "minor-fix", "major-fix"];

function normalizeIssues(input: unknown): ReviewIssue[] {
  if (!Array.isArray(input)) return [];
  return input.map((issue) => ({
    location: String(issue?.location ?? ""),
    description: String(issue?.description ?? ""),
    suggestion: String(issue?.suggestion ?? ""),
    severity: ["low", "medium", "high"].includes(issue?.severity) ? issue.severity : "medium",
    status: ["new", "unresolved", "resolved", "wontfix", "in-progress"].includes(issue?.status)
      ? issue.status
      : "new"
  }));
}

function reviewSummary(row: ReviewRow | undefined) {
  if (!row) return "暂无上一轮审稿摘要";
  const review = mapReview(row);
  const unresolved = review.issues.filter((issue) => issue.status !== "resolved").length;
  const verdict = review.verdict ?? "未提交";
  const score = review.score === null ? "未评分" : `${review.score} 分`;
  return `第 ${review.round} 轮：${score}，结论 ${verdict}，未解决问题 ${unresolved} 条`;
}

reviewsRouter.get("/queue", (_req, res) => {
  const articles = getArticleRows()
    .map(mapArticle)
    .filter((article) => article.status === "in_review");

  const tasks = articles.map((article) => {
    const latest = db
      .prepare(`SELECT * FROM reviews WHERE article_id = ?
        AND NOT EXISTS (SELECT 1 FROM review_style_reports WHERE review_id = reviews.id)
        ORDER BY round DESC, id DESC LIMIT 1`)
      .get(article.id) as ReviewRow | undefined;
    const previous = db
      .prepare(
        "SELECT * FROM reviews WHERE article_id = ? AND score IS NOT NULL ORDER BY round DESC, id DESC LIMIT 1"
      )
      .get(article.id) as ReviewRow | undefined;

    return {
      article,
      review: latest ? mapReview(latest) : null,
      round: latest?.round ?? Math.max(article.review_round + 1, 1),
      previous_review_summary: reviewSummary(previous)
    };
  });

  res.json({ tasks });
});

reviewsRouter.get("/", (req, res) => {
  const articleId = req.query.article_id ? Number(req.query.article_id) : null;
  const rows = db
    .prepare(
      articleId
        ? "SELECT * FROM reviews WHERE article_id = ? ORDER BY created_at DESC, id DESC"
        : "SELECT * FROM reviews ORDER BY created_at DESC, id DESC"
    )
    .all(articleId ?? undefined) as ReviewRowWithVersion[];

  const reviews = rows.map((row) => ({
    ...mapReviewWithVersion(row),
    article: getArticleById(row.article_id)
  }));

  res.json({ reviews });
});

/**
 * GET /api/reviews/by-version/:versionId
 * 查询针对某个具体内容版本的全部审稿。
 * 必须注册在 GET /:id 之前，避免被通配参数吞掉。
 */
reviewsRouter.get("/by-version/:versionId", (req, res) => {
  const versionId = Number(req.params.versionId);
  const version = getVersionRow(versionId);
  if (!version) {
    res.status(404).json({ error: "版本不存在" });
    return;
  }
  const rows = db
    .prepare(
      "SELECT * FROM reviews WHERE reviewed_version_id = ? ORDER BY created_at DESC, id DESC"
    )
    .all(versionId) as ReviewRowWithVersion[];
  const reviews = rows.map((row) => ({
    ...mapReviewWithVersion(row),
    article: getArticleById(row.article_id)
  }));
  res.json({ versionId, reviews });
});

reviewsRouter.post("/", (req, res) => {
  const articleId = Number(req.body.article_id);
  const article = getArticleById(articleId);
  if (!article) {
    res.status(404).json({ error: "文章不存在" });
    return;
  }

  const reviewedVersionId =
    req.body.reviewed_version_id == null ? null : Number(req.body.reviewed_version_id);

  // 新审稿若绑定版本，该版本必须已存在且属于本文章
  const versionError = validateReviewedVersion(articleId, reviewedVersionId);
  if (versionError) {
    res.status(422).json({ error: versionError });
    return;
  }

  const round = Number(req.body.round ?? Math.max(article.review_round + 1, 1));
  const source = String(req.body.source ?? req.body.reviewer ?? "style-analyst");
  const result = db
    .prepare(
      `
      INSERT INTO reviews (article_id, round, score, verdict, issues, style_violations, reviewer, source, reviewed_version_id)
      VALUES (@article_id, @round, @score, @verdict, @issues, @style_violations, @reviewer, @source, @reviewed_version_id)
    `
    )
    .run({
      article_id: articleId,
      round,
      score: req.body.score ? Number(req.body.score) : null,
      verdict: req.body.verdict ?? null,
      issues: JSON.stringify(normalizeIssues(req.body.issues)),
      style_violations: JSON.stringify(req.body.style_violations ?? []),
      reviewer: String(req.body.reviewer ?? "style-analyst"),
      source,
      reviewed_version_id: reviewedVersionId
    });

  db.prepare(
    "UPDATE articles SET status = 'in_review', review_round = @round, updated_at = CURRENT_TIMESTAMP WHERE id = @article_id"
  ).run({ article_id: articleId, round });

  const review = db
    .prepare("SELECT * FROM reviews WHERE id = ?")
    .get(Number(result.lastInsertRowid)) as ReviewRowWithVersion;
  res.status(201).json({
    review: mapReviewWithVersion(review),
    article: getArticleById(articleId)
  });
});

reviewsRouter.post("/:id/submit", (req, res) => {
  const review = getReviewById(Number(req.params.id));
  if (!review) {
    res.status(404).json({ error: "审稿任务不存在" });
    return;
  }

  const score = Math.max(1, Math.min(10, Number(req.body.score ?? review.score ?? 1)));
  const verdict = verdicts.includes(req.body.verdict) ? req.body.verdict : "minor-fix";
  const issues = "issues" in req.body ? normalizeIssues(req.body.issues) : review.issues;
  const styleViolations =
    "style_violations" in req.body ? req.body.style_violations ?? [] : review.style_violations;

  db.prepare(
    `
    UPDATE reviews
    SET score = @score,
        verdict = @verdict,
        issues = @issues,
        style_violations = @style_violations
    WHERE id = @id
  `
  ).run({
    id: review.id,
    score,
    verdict,
    issues: JSON.stringify(issues),
    style_violations: JSON.stringify(styleViolations)
  });

  const nextStatus = verdict === "ready" ? "approved" : "in_review";
  db.prepare(
    `
    UPDATE articles
    SET status = @status,
        review_round = MAX(review_round, @round),
        updated_at = CURRENT_TIMESTAMP
    WHERE id = @article_id
  `
  ).run({
    status: nextStatus,
    round: review.round,
    article_id: review.article_id
  });

  res.json({
    review: getReviewById(review.id),
    article: getArticleById(review.article_id)
  });
});

reviewsRouter.get("/:id", (req, res) => {
  const reviewId = Number(req.params.id);
  const review = getReviewById(reviewId);
  if (!review) {
    res.status(404).json({ error: "审稿任务不存在" });
    return;
  }
  // 补回 reviewed_version_id（getReviewById 经 mapReview，未含新列）
  const row = db
    .prepare("SELECT reviewed_version_id FROM reviews WHERE id = ?")
    .get(reviewId) as { reviewed_version_id: number | null } | undefined;
  res.json({
    review: { ...review, reviewed_version_id: row?.reviewed_version_id ?? null },
    article: getArticleById(review.article_id)
  });
});

/**
 * GET /api/reviews/issues/:articleId
 * Returns cross-round issue tracking for an article.
 * Groups issues by location, tracks status changes across rounds.
 */
reviewsRouter.get("/issues/:articleId", (req, res) => {
  const articleId = Number(req.params.articleId);
  const article = getArticleById(articleId);
  if (!article) {
    res.status(404).json({ error: "文章不存在" });
    return;
  }

  // Get all reviews for this article
  const reviews = db
    .prepare("SELECT * FROM reviews WHERE article_id = ? ORDER BY round ASC, id ASC")
    .all(articleId) as ReviewRow[];

  // Build issue tracking across rounds
  const issueMap = new Map<string, {
    location: string;
    description: string;
    rounds: Array<{
      round: number;
      status: string;
      severity: string;
      suggestion: string;
      source: string;
    }>;
    currentStatus: string;
  }>();

  for (const review of reviews) {
    const mapped = mapReview(review);
    const source = (review as any).source ?? mapped.reviewer ?? "style-analyst";
    for (let i = 0; i < mapped.issues.length; i++) {
      const issue = mapped.issues[i];
      const key = `${issue.location}::${issue.description.slice(0, 60)}`;
      if (!issueMap.has(key)) {
        issueMap.set(key, {
          location: issue.location,
          description: issue.description,
          rounds: [],
          currentStatus: issue.status
        });
      }
      const entry = issueMap.get(key)!;
      entry.rounds.push({
        round: mapped.round,
        status: issue.status,
        severity: issue.severity,
        suggestion: issue.suggestion,
        source
      });
      // Latest round status wins
      entry.currentStatus = issue.status;
    }
  }

  const trackedIssues = Array.from(issueMap.values());
  const summary = {
    total: trackedIssues.length,
    resolved: trackedIssues.filter((i) => i.currentStatus === "resolved").length,
    wontfix: trackedIssues.filter((i) => i.currentStatus === "wontfix").length,
    inProgress: trackedIssues.filter((i) => i.currentStatus === "in-progress").length,
    unresolved: trackedIssues.filter((i) => i.currentStatus === "unresolved").length,
    new: trackedIssues.filter((i) => i.currentStatus === "new").length
  };

  res.json({ articleId, summary, issues: trackedIssues });
});

/**
 * POST /api/reviews/:id/respond
 * Allows the author (小博) to respond to review issues: accept/reject/partial.
 */
reviewsRouter.post("/:id/respond", (req, res) => {
  const review = getReviewById(Number(req.params.id));
  if (!review) {
    res.status(404).json({ error: "审稿任务不存在" });
    return;
  }

  const responses = req.body.responses; // Array of { issue_index, action, reason }
  if (!Array.isArray(responses)) {
    res.status(400).json({ error: "responses 必须是数组" });
    return;
  }

  const currentIssues = review.issues;
  const updatedIssues = currentIssues.map((issue, idx) => {
    const response = responses.find((r: any) => r.issue_index === idx);
    if (response) {
      // Accept both "reason" and "comment" field names
      const reason = response.reason ?? response.comment ?? "";
      const action = response.action; // "accepted" | "rejected" | "partial"

      // Sync issue status based on author action
      let newStatus = issue.status;
      if (action === "accepted") {
        newStatus = "resolved";
      } else if (action === "rejected") {
        newStatus = "wontfix";
      } else if (action === "partial") {
        newStatus = "in-progress";
      }

      return {
        ...issue,
        status: newStatus,
        author_response: {
          action,
          reason
        }
      };
    }
    return issue;
  });

  db.prepare("UPDATE reviews SET issues = @issues WHERE id = @id").run({
    id: review.id,
    issues: JSON.stringify(updatedIssues)
  });

  res.json({
    review: getReviewById(review.id),
    respondedCount: responses.length
  });
});
