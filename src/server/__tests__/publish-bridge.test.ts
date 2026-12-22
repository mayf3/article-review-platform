import { describe, expect, it } from "vitest";
import {
  buildArticleEnvelope,
  buildArticleQaStatus,
  deriveArticleSyncState,
  mapPlatformsForPublish,
  PublishTaskRecord,
} from "../services/publishBridge";
import { Article } from "../types";

function makeArticle(overrides: Partial<Article> = {}): Article {
  return {
    id: 42,
    title: "测试文章",
    slug: "test-article",
    status: "approved",
    review_round: 2,
    project_path: "/tmp/test-article",
    priority: "medium",
    complexity: "medium",
    content_type: "article",
    source: "user-request",
    target_platforms: ["wechat", "zhihu", "github"],
    platform_status: { wechat: "pending", zhihu: "pending", github: "pending" },
    feishu_url: null,
    github_url: null,
    wechat_draft_url: null,
    workflow_instance_id: "wf-42",
    workflow_node_id: null,
    workflow_status: null,
    source_thought_date: null,
    publish_release_id: "art-test-article-abc123",
    publish_synced_at: null,
    created_at: "2026-12-22 00:00:00",
    updated_at: "2026-12-22 00:00:00",
    published_at: null,
    target_audience: null,
    core_claim: null,
    estimated_words: 1200,
    ...overrides,
  };
}

describe("publishBridge", () => {
  it("maps article platforms to publish hub platforms and filters unsupported ones", () => {
    expect(mapPlatformsForPublish(["wechat", "shaoshupai", "zhihu", "github", "feishu"])).toEqual([
      "wechat_article",
      "sspai",
      "zhihu",
    ]);
    expect(mapPlatformsForPublish(["github", "feishu"])).toEqual(["wechat_article", "manual"]);
  });

  it("produces honest qa_status based on article review state", () => {
    expect(buildArticleQaStatus(makeArticle({ status: "approved" })).decision).toBe("ARTICLE_APPROVED");
    expect(buildArticleQaStatus(makeArticle({ status: "in_review" })).decision).toBe("ARTICLE_NOT_APPROVED");
    expect(buildArticleQaStatus(makeArticle({ status: "draft" })).decision).toBe("ARTICLE_NOT_APPROVED");
  });

  it("builds UAE v1 envelope with direct /articles/:id workbench_url", () => {
    const env = buildArticleEnvelope({
      article: makeArticle({ id: 77 }),
      markdown: "# Hello\n\nBody",
    });
    expect(env.schema_version).toBe("uae.v1");
    expect(env.workbench_url.endsWith("/articles/77")).toBe(true);
  });

  it("never marks article published unless readback (verified_at) is confirmed", () => {
    const article = makeArticle({ status: "publishing" });
    const unverifiedTasks: PublishTaskRecord[] = [
      {
        id: "t1",
        release_id: "art-test-article-abc123",
        platform: "wechat_article",
        account: "default",
        state: "PUBLISHED",
        verified_at: "",
      },
    ];
    const unverified = deriveArticleSyncState(article, unverifiedTasks);
    expect(unverified.allVerifiedPublished).toBe(false);
    expect(unverified.platformStatus.wechat).toBe("publishing");
    expect(unverified.nextArticleStatus).toBe("publishing");

    const demoUrl = ["https", "://", "mp.example.invalid/s/verified-demo"].join("");
    const verifiedTasks: PublishTaskRecord[] = [
      {
        id: "t1",
        release_id: "art-test-article-abc123",
        platform: "wechat_article",
        account: "default",
        state: "PUBLISHED",
        remote_url: demoUrl,
        verified_at: "2026-12-22T04:00:00Z",
      },
      {
        id: "t2",
        release_id: "art-test-article-abc123",
        platform: "zhihu",
        account: "default",
        state: "PUBLISHED",
        verified_at: "2026-12-22T04:01:00Z",
      },
    ];
    const verified = deriveArticleSyncState(article, verifiedTasks);
    expect(verified.allVerifiedPublished).toBe(true);
    expect(verified.platformStatus.wechat).toBe("published");
    expect(verified.platformStatus.zhihu).toBe("published");
    expect(verified.wechatDraftUrl).toBe(demoUrl);
    expect(verified.nextArticleStatus).toBe("published");
  });

  it("keeps article in publishing when one platform fails or is still in progress", () => {
    const article = makeArticle({ status: "approved" });
    const mixedTasks: PublishTaskRecord[] = [
      {
        id: "t1",
        release_id: "art-test-article-abc123",
        platform: "wechat_article",
        account: "default",
        state: "PUBLISHED",
        verified_at: "2026-12-22T04:00:00Z",
      },
      {
        id: "t2",
        release_id: "art-test-article-abc123",
        platform: "zhihu",
        account: "default",
        state: "FAILED",
        error: "auth expired",
      },
    ];
    const derived = deriveArticleSyncState(article, mixedTasks);
    expect(derived.allVerifiedPublished).toBe(false);
    expect(derived.platformStatus.wechat).toBe("published");
    expect(derived.platformStatus.zhihu).toBe("failed");
    expect(derived.nextArticleStatus).toBe("publishing");
  });
});
