import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { Article } from "../types";

const PUBLISH_BASE = process.env.PUBLISH_BASE_URL || "http://127.0.0.1:18770";
const PUBLISH_TOKEN_FILE =
  process.env.PUBLISH_TOKEN_FILE || "/Users/yanfenma/workspace/project/publish/var/api-token";

export interface ArticleHandoffInput {
  article: Article;
  markdown: string;
  targetPlatforms?: string[];
  workflowInstanceId?: string;
  rootSourceId?: string;
}

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map(canonicalJson).join(",") + "]";
  const keys = Object.keys(value as Record<string, unknown>).sort();
  return (
    "{" +
    keys
      .map((k) => JSON.stringify(k) + ":" + canonicalJson((value as Record<string, unknown>)[k]))
      .join(",") +
    "}"
  );
}

export function buildArticleEnvelope(input: ArticleHandoffInput) {
  const { article, markdown } = input;
  const payload = {
    article_id: String(article.id),
    slug: article.slug,
    markdown_sha256: crypto.createHash("sha256").update(markdown, "utf8").digest("hex"),
  };
  const sha256 = crypto.createHash("sha256").update(canonicalJson(payload), "utf8").digest("hex");
  return {
    schema_version: "uae.v1",
    artifact_id: `art_article_${article.id}`,
    kind: "article",
    lineage: {
      root_source_id: input.rootSourceId || article.source_thought_date || `article_${article.id}`,
      parent_artifact_id: null,
      workflow_instance_id: input.workflowInstanceId || article.workflow_instance_id || "",
      node_visit_id: article.workflow_node_id || "",
    },
    workbench_url: `http://127.0.0.1:17231/?article=${article.id}`,
    sha256,
    created_at: new Date().toISOString(),
    source_workbench: "article-review-platform",
  };
}

function readPublishToken(): string {
  try {
    if (fs.existsSync(PUBLISH_TOKEN_FILE)) {
      return fs.readFileSync(PUBLISH_TOKEN_FILE, "utf8").trim();
    }
  } catch {
    // ignore
  }
  return "";
}

export async function handoffArticleToPublish(input: ArticleHandoffInput) {
  const envelope = buildArticleEnvelope(input);
  const token = readPublishToken();
  const payload = {
    title: input.article.title,
    markdown: input.markdown,
    slug: input.article.slug,
    article_id: String(input.article.id),
    workflow_instance_id: input.workflowInstanceId || input.article.workflow_instance_id || "",
    source_workbench: "article-review-platform",
    target_platforms: input.targetPlatforms?.length
      ? input.targetPlatforms
      : input.article.target_platforms.length
        ? input.article.target_platforms
        : ["wechat_article", "manual"],
    envelope,
  };

  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json",
  };
  if (token) headers.Authorization = `Bearer ${token}`;

  const resp = await fetch(`${PUBLISH_BASE.replace(/\/$/, "")}/api/releases/build-article`, {
    method: "POST",
    headers,
    body: JSON.stringify(payload),
  });
  const body = await resp.json().catch(() => ({}));
  return { ok: resp.ok, status: resp.status, envelope, publishResponse: body };
}
