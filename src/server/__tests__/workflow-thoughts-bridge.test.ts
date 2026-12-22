import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  isValidThoughtDate,
  listDailyThoughts,
  readDailyThoughtByDate
} from "../routes/daily-thoughts";
import { mapArticle } from "../types";
import type { ArticleRow } from "../types";

describe("闭环 A: daily-thoughts 只读素材服务", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "daily-thoughts-test-"));
    fs.mkdirSync(path.join(tmpDir, "raw"), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, "distilled"), { recursive: true });
    fs.writeFileSync(
      path.join(tmpDir, "raw", "2026-12-18.md"),
      "# 2026-12-18 随想\n\n每个工作流都应该有自己的独立工作台。\n",
      "utf8"
    );
    fs.writeFileSync(
      path.join(tmpDir, "distilled", "2026-12-18.md"),
      "# 提炼\n\n独立工作台 + 统一注册中心 + CTO 提单闭环。\n",
      "utf8"
    );
    fs.writeFileSync(
      path.join(tmpDir, "raw", "2026-12-15.md"),
      "只有原始记录的随想内容。\n",
      "utf8"
    );
    fs.writeFileSync(path.join(tmpDir, "raw", "notes.md"), "非日期文件应被忽略", "utf8");
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("listDailyThoughts 按日期倒序返回合法日期并忽略非日期文件", () => {
    const list = listDailyThoughts(tmpDir, 10);
    expect(list.map((t) => t.date)).toEqual(["2026-12-18", "2026-12-15"]);
    expect(list[0].hasRaw).toBe(true);
    expect(list[0].hasDistilled).toBe(true);
    expect(list[0].preview).toContain("独立工作台");
    expect(list[1].hasRaw).toBe(true);
    expect(list[1].hasDistilled).toBe(false);
  });

  it("readDailyThoughtByDate 返回 raw 与 distilled 全文，并拒绝路径穿越", () => {
    const detail = readDailyThoughtByDate("2026-12-18", tmpDir);
    expect(detail).not.toBeNull();
    expect(detail?.raw).toContain("每个工作流都应该有自己的独立工作台");
    expect(detail?.distilled).toContain("CTO 提单闭环");

    expect(isValidThoughtDate("../etc/passwd")).toBe(false);
    expect(readDailyThoughtByDate("../etc/passwd", tmpDir)).toBeNull();
    expect(readDailyThoughtByDate("2026-12-01", tmpDir)).toBeNull();
  });
});

describe("闭环 A: ArticleRow 工作流与随想溯源字段映射", () => {
  it("mapArticle 正确保留 workflow_instance_id / workflow_node_id / workflow_status / source_thought_date", () => {
    const row: ArticleRow = {
      id: 42,
      title: "独立工作台架构",
      slug: "independent-workbenches",
      status: "draft",
      review_round: 0,
      project_path: null,
      priority: "high",
      complexity: "medium",
      content_type: "article",
      source: "daily-thoughts",
      target_platforms: '["wechat","github"]',
      platform_status: '{"wechat":"pending","github":"pending"}',
      feishu_url: null,
      github_url: null,
      wechat_draft_url: null,
      workflow_instance_id: "wf-inst-001",
      workflow_node_id: "outline_review",
      workflow_status: "ACTIVE",
      source_thought_date: "2026-12-18",
      created_at: "2026-12-20 10:00:00",
      updated_at: "2026-12-20 10:00:00",
      published_at: null,
      target_audience: null,
      core_claim: null,
      estimated_words: 1500
    };

    const article = mapArticle(row);
    expect(article.workflow_instance_id).toBe("wf-inst-001");
    expect(article.workflow_node_id).toBe("outline_review");
    expect(article.workflow_status).toBe("ACTIVE");
    expect(article.source_thought_date).toBe("2026-12-18");
  });
});
