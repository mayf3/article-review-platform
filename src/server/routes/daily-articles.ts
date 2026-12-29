import { Router, type ErrorRequestHandler, type RequestHandler } from "express";
import { db } from "../db";
import { apiSecurity, type SecurityConfig } from "../security";
import {
  claimDailyArticle, lookupDailyArticle, lookupStyleByDraft, MaterialError,
  readPinnedVersion, readStyleAnalysis, submitStyleAnalysis
} from "../services/dailyArticles";
import { dailyThoughtsRouter } from "./daily-thoughts";

function canonicalId(value: string): number {
  if (!/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(Number(value))) {
    throw new MaterialError(400, "编号非法");
  }
  return Number(value);
}

// Register before generic article and review routes. In particular, never
// silently treat an invalid contentId request as an ordinary article create.
export function dailyArticleRoutes(config: SecurityConfig) {
  const router = Router();
  const authenticate = apiSecurity({ ...config, allowUnauthenticatedLoopback: false });
  const privateRead: RequestHandler = (_req, res, next) => {
    res.set("Cache-Control", "private, no-store");
    next();
  };
  router.use("/daily-thoughts", authenticate, dailyThoughtsRouter);

  router.use("/articles/:id", (req, res, next) => {
    // The existing unpinned versions and archive routes read the same bytes.
    if (config.allowUnauthenticatedLoopback &&
        db.prepare("SELECT 1 FROM daily_article_sources WHERE article_id = ?").get(Number(req.params.id))) {
      return authenticate(req, res, next);
    }
    next();
  });

  router.get("/articles", (req, res, next) => {
    if ("content_id" in req.query) throw new MaterialError(400, "请使用 contentId");
    if (!("contentId" in req.query)) return next("route");
    authenticate(req, res, next);
  }, privateRead, (req, res) => {
    const match = lookupDailyArticle(req.query.contentId);
    res.json({ articles: match ? [match.article] : [], match });
  });

  router.post("/articles", (req, res, next) => {
    if (req.body && Object.hasOwn(req.body, "contentId")) return authenticate(req, res, next);
    if (req.body && ["kind", "sha256", "content_id"].some(key => Object.hasOwn(req.body, key))) {
      throw new MaterialError(400, "随想建稿需要 contentId");
    }
    if (typeof req.body?.source_thought_date === "string" &&
        db.prepare("SELECT 1 FROM daily_article_sources WHERE content_id = ?").get(req.body.source_thought_date)) {
      throw new MaterialError(409, "该随想已有受管稿件");
    }
    next("route");
  }, (req, res) => {
    const result = claimDailyArticle(req.body);
    res.status(result.created ? 201 : 200).json(result.body);
  });

  router.get("/articles/:id/versions/:versionId", (req, res, next) => {
    if (!("sha256" in req.query)) return next("route");
    authenticate(req, res, next);
  }, privateRead, (req, res) => {
    res.json(readPinnedVersion(canonicalId(req.params.id), canonicalId(req.params.versionId), req.query.sha256));
  });
  router.post("/articles/:id/style-analysis", authenticate, (req, res) => {
    const result = submitStyleAnalysis(canonicalId(req.params.id), req.body);
    res.status(result.created ? 201 : 200).json(result.body);
  });
  router.get("/articles/:id/versions/:versionId/style-analysis", authenticate, privateRead, (req, res) => {
    res.json(lookupStyleByDraft(canonicalId(req.params.id), canonicalId(req.params.versionId), req.query.sha256));
  });
  router.get("/articles/:id/style-analysis/:reviewId", authenticate, privateRead, (req, res) => {
    res.json(readStyleAnalysis(canonicalId(req.params.id), canonicalId(req.params.reviewId), req.query.sha256));
  });

  // Preserve the binding across legacy metadata edits, deletes and approval APIs.
  router.all("/articles/:id", (req, _res, next) => {
    if (req.method !== "PUT" && req.method !== "DELETE") return next();
    const id = Number(req.params.id);
    const locked = db.prepare("SELECT 1 FROM daily_article_sources WHERE article_id = ?").get(id);
    const protectedFields = ["contentId", "slug", "source", "source_thought_date", "project_path", "workflow_instance_id"];
    if (locked && (req.method === "DELETE" || protectedFields.some(k => Object.hasOwn(req.body ?? {}, k)))) {
      throw new MaterialError(409, "受管稿件绑定不可更改");
    }
    if (typeof req.body?.source_thought_date === "string" &&
        db.prepare("SELECT 1 FROM daily_article_sources WHERE content_id = ?").get(req.body.source_thought_date)) {
      throw new MaterialError(409, "该随想已有受管稿件");
    }
    next();
  });
  router.post(["/reviews/:id/submit", "/reviews/:id/respond"], (req, _res, next) => {
    if (db.prepare("SELECT 1 FROM review_style_reports WHERE review_id = ?").get(Number(req.params.id))) {
      throw new MaterialError(409, "文风分析只读，不能用作审批");
    }
    next();
  });

  const onError: ErrorRequestHandler = (error, _req, res, _next) => {
    if (error instanceof MaterialError) res.status(error.status).json({ error: error.message });
    else res.status(503).json({ error: "无法核实素材，请按原键查回" });
  };
  router.use(onError);
  return router;
}
