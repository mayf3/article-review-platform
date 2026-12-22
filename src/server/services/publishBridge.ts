import fs from "node:fs";
import crypto from "node:crypto";
import type { Article, PlatformStatus, PlatformStatusMap } from "../types";

const LOCAL_HOST = "127.0.0.1";
const PUBLISH_BASE = process.env.PUBLISH_BASE_URL || `http://${LOCAL_HOST}:18770`;
const ARTICLE_PLATFORM_BASE =
  process.env.ARTICLE_PLATFORM_BASE_URL || `http://${LOCAL_HOST}:${process.env.PORT || 17231}`;
const PUBLISH_TOKEN_FILE =
  process.env.PUBLISH_TOKEN_FILE || "/Users/yanfenma/workspace/project/publish/var/api-token";

/** 旧平台名称 → 新分发台平台名称 */
const ARTICLE_TO_PUBLISH_PLATFORM: Record<string, string> = {
  wechat: "wechat_article",
  shaoshupai: "sspai",
  zhihu: "zhihu",
  toutiao: "toutiao",
  baijiahao: "baijiahao",
  xiaohongshu: "xiaohongshu",
  bilibili: "bilibili",
  linkedin: "linkedin",
  wechat_article: "wechat_article",
  sspai: "sspai",
  kuaishou: "kuaishou",
  tencent_om: "tencent_om",
  manual: "manual",
};

/** 新分发台平台名称 → 旧平台名称 */
const PUBLISH_TO_ARTICLE_PLATFORM: Record<string, string> = {
  wechat_article: "wechat",
  sspai: "shaoshupai",
  zhihu: "zhihu",
  toutiao: "toutiao",
  baijiahao: "baijiahao",
  xiaohongshu: "xiaohongshu",
  bilibili: "bilibili",
  linkedin: "linkedin",
  kuaishou: "kuaishou",
  tencent_om: "tencent_om",
  manual: "manual",
};

export interface ArticleHandoffInput {
  article: Article;
  markdown: string;
  targetPlatforms?: string[];
  workflowInstanceId?: string;
  rootSourceId?: string;
}

export interface PublishTaskRecord {
  id: string;
  release_id: string;
  platform: string;
  account: string;
  state: string;
  remote_id?: string;
  remote_url?: string;
  error?: string;
  detail?: Record<string, unknown>;
  created_at?: string;
  updated_at?: string;
  submitted_at?: string;
  verified_at?: string;
}

export interface DerivedSyncState {
  platformStatus: PlatformStatusMap;
  wechatDraftUrl: string | null;
  nextArticleStatus: Article["status"];
  verifiedPublishedCount: number;
  inProgressCount: number;
  failedCount: number;
  totalTasks: number;
  allVerifiedPublished: boolean;
}

export function mapPlatformsForPublish(rawPlatforms?: string[]): string[] {
  const mapped: string[] = [];
  for (const item of rawPlatforms ?? []) {
    const key = String(item || "").trim().toLowerCase();
    const target = ARTICLE_TO_PUBLISH_PLATFORM[key];
    if (target && !mapped.includes(target)) {
      mapped.push(target);
    }
  }
  return mapped.length > 0 ? mapped : ["wechat_article", "manual"];
}

export function mapPublishPlatformToArticle(publishPlatform: string): string {
  const key = String(publishPlatform || "").trim().toLowerCase();
  return PUBLISH_TO_ARTICLE_PLATFORM[key] || key;
}

export function getPublishReleaseUrl(releaseId: string): string {
  return `${PUBLISH_BASE.replace(/\/$/, "")}/?release=${encodeURIComponent(releaseId)}`;
}

export function buildArticleQaStatus(article: Article): {
  decision: string;
  status: string;
  release_eligible: boolean;
  reason: string;
  blockers: string[];
} {
  if (article.status === "approved" || article.status === "publishing" || article.status === "published") {
    return {
      decision: "ARTICLE_APPROVED",
      status: "APPROVED",
      release_eligible: true,
      reason: `写作台审稿已通过（当前状态：${article.status}，审稿轮次：${article.review_round}）`,
      blockers: [],
    };
  }
  const reason = `文章在写作台尚未审稿通过（当前状态：${article.status}）`;
  return {
    decision: "ARTICLE_NOT_APPROVED",
    status: "BLOCKED",
    release_eligible: false,
    reason,
    blockers: [reason],
  };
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
    workbench_url: `${ARTICLE_PLATFORM_BASE.replace(/\/$/, "")}/articles/${article.id}`,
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

function buildAuthHeaders(): Record<string, string> {
  const token = readPublishToken();
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json",
  };
  if (token) headers.Authorization = `Bearer ${token}`;
  return headers;
}

export async function handoffArticleToPublish(input: ArticleHandoffInput) {
  const envelope = buildArticleEnvelope(input);
  const rawTargets = input.targetPlatforms?.length
    ? input.targetPlatforms
    : input.article.target_platforms;
  const targetPlatforms = mapPlatformsForPublish(rawTargets);
  const qaStatus = buildArticleQaStatus(input.article);

  const payload = {
    title: input.article.title,
    markdown: input.markdown,
    slug: input.article.slug,
    article_id: String(input.article.id),
    workflow_instance_id: input.workflowInstanceId || input.article.workflow_instance_id || "",
    source_workbench: "article-review-platform",
    target_platforms: targetPlatforms,
    qa_status: qaStatus,
    envelope,
  };

  const resp = await fetch(`${PUBLISH_BASE.replace(/\/$/, "")}/api/releases/build-article`, {
    method: "POST",
    headers: buildAuthHeaders(),
    body: JSON.stringify(payload),
  });
  const body = (await resp.json().catch(() => ({}))) as Record<string, unknown>;
  const releaseId = typeof body.release_id === "string" ? body.release_id : null;
  const releaseUrl = releaseId ? getPublishReleaseUrl(releaseId) : null;
  return {
    ok: resp.ok,
    status: resp.status,
    releaseId,
    releaseUrl,
    targetPlatforms,
    qaStatus,
    envelope,
    publishResponse: body,
  };
}

export async function fetchPublishReleaseStatus(releaseId: string) {
  const base = PUBLISH_BASE.replace(/\/$/, "");
  const headers = buildAuthHeaders();
  const encodedId = encodeURIComponent(releaseId);

  const [releaseResp, tasksResp] = await Promise.all([
    fetch(`${base}/api/releases/${encodedId}`, { headers }),
    fetch(`${base}/api/tasks?release_id=${encodedId}`, { headers }),
  ]);

  const releaseBody = (await releaseResp.json().catch(() => ({}))) as Record<string, unknown>;
  const tasksBody = (await tasksResp.json().catch(() => ({}))) as {
    tasks?: PublishTaskRecord[];
    error?: string;
  };

  const ok = releaseResp.ok && tasksResp.ok;
  return {
    ok,
    status: !releaseResp.ok ? releaseResp.status : tasksResp.status,
    release: releaseResp.ok ? releaseBody : null,
    tasks: Array.isArray(tasksBody.tasks) ? tasksBody.tasks : [],
    error: !ok
      ? String(releaseBody.error || tasksBody.error || "读取分发台状态失败")
      : null,
  };
}

function mapTaskStateToPlatformStatus(task: PublishTaskRecord): PlatformStatus {
  const state = String(task.state || "").toUpperCase();
  const hasVerifiedReadback = Boolean(task.verified_at);
  if (state === "PUBLISHED" && hasVerifiedReadback) {
    return "published";
  }
  if (
    state === "FAILED" ||
    state === "CANCELLED" ||
    state === "UNKNOWN" ||
    state.startsWith("BLOCKED")
  ) {
    return "failed";
  }
  if (state === "QUEUED" || state === "SUBMITTING" || state === "SUBMITTED" || state === "PUBLISHED") {
    return "publishing";
  }
  return "pending";
}

export function deriveArticleSyncState(
  article: Article,
  tasks: PublishTaskRecord[]
): DerivedSyncState {
  const platformStatus: PlatformStatusMap = { ...article.platform_status };
  let wechatDraftUrl = article.wechat_draft_url ?? null;
  let verifiedPublishedCount = 0;
  let inProgressCount = 0;
  let failedCount = 0;

  // Pick the latest task per platform (tasks are ordered newest first by created_at DESC)
  const latestByPlatform = new Map<string, PublishTaskRecord>();
  for (const task of tasks) {
    if (!latestByPlatform.has(task.platform)) {
      latestByPlatform.set(task.platform, task);
    }
  }

  for (const task of latestByPlatform.values()) {
    const mappedStatus = mapTaskStateToPlatformStatus(task);
    const articlePlatform = mapPublishPlatformToArticle(task.platform);
    platformStatus[articlePlatform] = mappedStatus;

    if (mappedStatus === "published") {
      verifiedPublishedCount += 1;
    } else if (mappedStatus === "failed") {
      failedCount += 1;
    } else if (mappedStatus === "publishing") {
      inProgressCount += 1;
    }

    if (task.platform === "wechat_article") {
      const detailUrl =
        typeof task.detail?.draft_url === "string"
          ? task.detail.draft_url
          : typeof task.detail?.remote_url === "string"
            ? task.detail.remote_url
            : "";
      const url = task.remote_url || detailUrl;
      if (url) {
        wechatDraftUrl = url;
      }
    }
  }

  const totalTasks = latestByPlatform.size;
  const allVerifiedPublished =
    totalTasks > 0 && verifiedPublishedCount > 0 && inProgressCount === 0 && failedCount === 0;

  let nextArticleStatus: Article["status"] = article.status;
  if (allVerifiedPublished) {
    nextArticleStatus = "published";
  } else if (
    (inProgressCount > 0 || verifiedPublishedCount > 0 || failedCount > 0) &&
    article.status === "approved"
  ) {
    nextArticleStatus = "publishing";
  }

  return {
    platformStatus,
    wechatDraftUrl,
    nextArticleStatus,
    verifiedPublishedCount,
    inProgressCount,
    failedCount,
    totalTasks,
    allVerifiedPublished,
  };
}
