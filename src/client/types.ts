export type ArticleStatus = "draft" | "in_review" | "approved" | "publishing" | "published";
export type Priority = "low" | "medium" | "high";
export type ContentType = "article" | "podcast";

export interface Article {
  id: number;
  title: string;
  slug: string;
  status: ArticleStatus;
  review_round: number;
  project_path: string | null;
  priority: Priority;
  content_type: ContentType | null;
  source: string;
  target_platforms: string[];
  platform_status: Record<string, string>;
  feishu_url: string | null;
  github_url: string | null;
  wechat_draft_url: string | null;
  publish_release_id?: string | null;
  publish_synced_at?: string | null;
  created_at: string;
  updated_at: string;
  published_at: string | null;
  target_audience: string | null;
  core_claim: string | null;
  estimated_words: number | null;
}

export interface HandoffPublishResponse {
  ok: boolean;
  status: number;
  releaseId: string | null;
  releaseUrl: string | null;
  targetPlatforms: string[];
  article: Article | null;
}

export interface SyncPublishResponse {
  ok: boolean;
  releaseId: string;
  releaseUrl: string;
  article: Article | null;
  summary: {
    platformStatus: Record<string, string>;
    wechatDraftUrl: string | null;
    nextArticleStatus: ArticleStatus;
    verifiedPublishedCount: number;
    inProgressCount: number;
    failedCount: number;
    totalTasks: number;
    allVerifiedPublished: boolean;
  };
}

export interface MarkdownParagraph {
  index: number;
  lineStart: number;
  lineEnd: number;
  text: string;
}

export interface DraftResponse {
  articleId: number;
  path: string;
  markdown: string;
  paragraphs: MarkdownParagraph[];
}

export interface VersionResponse {
  articleId: number;
  version: string;
  markdown: string;
}

export interface ArchiveVersion {
  name: string;
  updatedAt: string;
  size: number;
}

export interface Comment {
  id: number;
  article_id: number;
  paragraph_index: number | null;
  line_start: number | null;
  line_end: number | null;
  text: string;
  author: string;
  type: string;
  status: string;
  reply_to: number | null;
  created_at: string;
}

export type ReviewIssueSeverity = "low" | "medium" | "high";
export type ReviewIssueStatus = "new" | "unresolved" | "resolved" | "wontfix" | "in-progress";
export type ReviewResponseAction = "accepted" | "rejected" | "partial";

export interface ReviewIssue {
  location: string;
  description: string;
  suggestion: string;
  severity: ReviewIssueSeverity;
  status: ReviewIssueStatus;
  author_response?: {
    action: ReviewResponseAction;
    reason: string;
  };
}

export interface Review {
  id: number;
  article_id: number;
  round: number;
  score: number | null;
  verdict: string | null;
  issues: ReviewIssue[];
  style_violations: unknown[];
  reviewer: string;
  source: string;
  created_at: string;
  article?: Article | null;
}

export type DiffLineType = "context" | "added" | "removed";

export interface DiffLine {
  type: DiffLineType;
  text: string;
  oldLine?: number;
  newLine?: number;
}

export interface SettingsResponse {
  defaultArticlesPath: string;
  configuredArticlesPath: string;
  runtimeArticlesPath: string;
  articlesPathEnv: string | null;
}

export const ARTICLE_STATUSES: ArticleStatus[] = [
  "draft",
  "in_review",
  "approved",
  "publishing",
  "published"
];

export const STATUS_LABELS: Record<ArticleStatus, string> = {
  draft: "草稿",
  in_review: "审稿中",
  approved: "已通过",
  publishing: "发布中",
  published: "已发布"
};

export const PRIORITY_LABELS: Record<Priority, string> = {
  high: "高",
  medium: "中",
  low: "低"
};

export const CONTENT_TYPE_LABELS: Record<ContentType, string> = {
  article: "文章",
  podcast: "播客"
};

export const CONTENT_TYPE_BADGE: Record<ContentType, string> = {
  article: "bg-blue-50 text-blue-800 border-blue-200",
  podcast: "bg-violet-50 text-violet-800 border-violet-200"
};

/**
 * 获取状态当前可流转到的下一级状态列表（前端看板下拉框用）
 * 防止直接跳过审稿阶段变为"发布中"或"已发布"
 */
export function getNextStatuses(current: ArticleStatus): ArticleStatus[] {
  const transitions: Record<ArticleStatus, ArticleStatus[]> = {
    draft: ["in_review"],
    in_review: ["approved", "draft"],
    approved: ["publishing", "in_review"],
    publishing: ["published", "approved"],
    published: []
  };
  return [current, ...(transitions[current] ?? [])];
}

export const PLATFORM_LABELS: Record<string, string> = {
  github: "GitHub",
  wechat: "微信",
  feishu: "飞书"
};
