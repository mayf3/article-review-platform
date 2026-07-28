import { describe, it, expect, beforeAll, beforeEach, afterAll } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type Database from "better-sqlite3";

/**
 * 版本—审稿—修改版本 可追溯闭环测试。
 *
 * 覆盖任务验收点 1-12：
 *  1. 现有稿件可生成初始版本
 *  2. 审稿可绑定初始版本
 *  3. 被打回后可创建新版本
 *  4. 新版本正确关联 parent version 和 source review
 *  5. 两个版本能读到不同内容
 *  6. 旧版本文件未被覆盖
 *  7. digest 与实际文件内容一致
 *  8. 不能引用其他文章的 parent version
 *  9. 不能引用其他文章的 source review
 * 10. source review 审查的版本与 parent 不一致时拒绝
 * 11. 失败时不产生数据库半成品或孤立文件
 * 12. 现有文章/评论/版本读取/审稿主要功能不回归
 *
 * 采用真实文件系统（临时目录）+ 真实 initDb，验证端到端一致性。
 * 通过先设置 DB_PATH / ARTICLES_PATH 再动态 import，隔离真实工作区。
 */

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "arp-vr-"));
const dbPath = path.join(tmpRoot, "test.db");
const articlesPath = path.join(tmpRoot, "projects");

let db: Database.Database;
let initDb: () => void;
let createVersion: typeof import("../services/versions").createVersion;
let computeDigest: typeof import("../services/versions").computeDigest;
let validateVersionRelations: typeof import("../services/versions").validateVersionRelations;
let listVersions: typeof import("../services/versions").listVersions;
let readVersionFile: typeof import("../services/versions").readVersionFile;
let getVersionRow: typeof import("../services/versions").getVersionRow;

// 动态导入：在环境变量设置完成后才加载 db.ts 模块（其顶部会读取 env）
async function loadModules() {
  const dbModule = await import("../db");
  db = (dbModule as any).db;
  initDb = (dbModule as any).initDb;
  const versionsModule = await import("../services/versions");
  createVersion = versionsModule.createVersion;
  computeDigest = versionsModule.computeDigest;
  validateVersionRelations = versionsModule.validateVersionRelations;
  listVersions = versionsModule.listVersions;
  readVersionFile = versionsModule.readVersionFile;
  getVersionRow = versionsModule.getVersionRow;
}

const ARTICLE_A_TITLE = "闭环测试文章A";
const ARTICLE_A_SLUG = "version-flow-a";
const ARTICLE_B_TITLE = "闭环测试文章B";
const ARTICLE_B_SLUG = "version-flow-b";

function createArticle(title: string, slug: string, draft: string): number {
  const projectDir = path.join(articlesPath, slug);
  fs.mkdirSync(path.join(projectDir, "archive"), { recursive: true });
  fs.writeFileSync(path.join(projectDir, "draft.md"), draft, "utf8");
  const result = db
    .prepare(
      `INSERT INTO articles (title, slug, status, project_path, source, target_platforms, platform_status)
       VALUES (?, ?, 'draft', ?, 'test', '[]', '{}')`
    )
    .run(title, slug, projectDir);
  return Number(result.lastInsertRowid);
}

function getArticle(id: number): any {
  return db.prepare("SELECT * FROM articles WHERE id = ?").get(id);
}

function insertReview(articleId: number, reviewedVersionId: number | null): number {
  const result = db
    .prepare(
      `INSERT INTO reviews (article_id, round, score, verdict, issues, style_violations, reviewer, source, reviewed_version_id)
       VALUES (?, 1, 5, 'major-fix', '[]', '[]', 'style-analyst', 'test', ?)`
    )
    .run(articleId, reviewedVersionId);
  return Number(result.lastInsertRowid);
}

describe("版本—审稿—修改版本 可追溯闭环", () => {
  let articleA: number;
  let articleB: number;

  beforeAll(async () => {
    process.env.DB_PATH = dbPath;
    process.env.ARTICLES_PATH = articlesPath;
    fs.mkdirSync(articlesPath, { recursive: true });
    await loadModules();
    initDb();
  });

  afterAll(() => {
    try {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  });

  beforeEach(() => {
    // 每个用例前清空数据，保证隔离
    db.prepare("DELETE FROM content_versions").run();
    db.prepare("DELETE FROM reviews").run();
    db.prepare("DELETE FROM articles").run();
    articleA = createArticle(ARTICLE_A_TITLE, ARTICLE_A_SLUG, "# A v1\n\n初版内容。");
    articleB = createArticle(ARTICLE_B_TITLE, ARTICLE_B_SLUG, "# B v1\n\n文章B初版。");
  });

  // 验收点 1：现有稿件可生成初始版本（parent=null, source=null）
  it("1. 现有稿件可从 draft.md 生成初始版本", () => {
    const result = createVersion({ articleId: articleA, content: "# A v1\n\n初版内容。" });
    expect(result.version.parent_version_id).toBeNull();
    expect(result.version.source_review_id).toBeNull();
    expect(result.version.is_current).toBe(true);
    expect(result.fileName).toBe(`v${result.version.id}.md`);
  });

  // 验收点 2：审稿可绑定初始版本
  it("2. 审稿可绑定初始版本", () => {
    const v1 = createVersion({ articleId: articleA, content: "# A v1\n\n初版内容。" }).version;
    const reviewId = insertReview(articleA, v1.id);
    const review = db.prepare("SELECT * FROM reviews WHERE id = ?").get(reviewId) as any;
    expect(review.reviewed_version_id).toBe(v1.id);
  });

  // 验收点 3 + 4 + 5：审稿打回 → 创建新版本，关联 parent + source review，内容不同
  it("3-5. 审稿打回后可创建新版本并正确关联，且两版本内容不同", () => {
    const v1 = createVersion({ articleId: articleA, content: "# A v1\n\n初版内容。" }).version;
    const reviewId = insertReview(articleA, v1.id);
    const v2 = createVersion({
      articleId: articleA,
      content: "# A v2\n\n修改后的内容。",
      parentVersionId: v1.id,
      sourceReviewId: reviewId,
      changeSummary: "回应审稿修改"
    }).version;

    expect(v2.parent_version_id).toBe(v1.id);
    expect(v2.source_review_id).toBe(reviewId);

    const art = getArticle(articleA);
    const c1 = readVersionFile(art, listVersions(articleA).find((v) => v.id === v1.id)!.file_name);
    const c2 = readVersionFile(art, listVersions(articleA).find((v) => v.id === v2.id)!.file_name);
    expect(c1).toContain("初版内容");
    expect(c2).toContain("修改后的内容");
    expect(c1).not.toBe(c2);
  });

  // 验收点 6：旧版本文件未被覆盖
  it("6. 创建新版本后旧版本文件内容未被覆盖", () => {
    const v1 = createVersion({ articleId: articleA, content: "# A v1\n\n初版内容。" }).version;
    const oldFileName = v1.file_name;
    const oldContent = readVersionFile(getArticle(articleA), oldFileName);

    insertReview(articleA, v1.id);
    createVersion({
      articleId: articleA,
      content: "# A v2\n\n全新内容。",
      parentVersionId: v1.id,
      sourceReviewId: insertReview(articleA, v1.id)
    });

    const stillOldContent = readVersionFile(getArticle(articleA), oldFileName);
    expect(stillOldContent).toBe(oldContent);
    expect(stillOldContent).toContain("初版内容");
  });

  // 验收点 7：digest 与实际文件内容一致
  it("7. content_digest 等于实际文件内容的 sha256", () => {
    const content = "# A v1\n\n初版内容。";
    const result = createVersion({ articleId: articleA, content });
    const fileContent = readVersionFile(getArticle(articleA), result.fileName);
    expect(result.version.content_digest).toBe(computeDigest(fileContent));
    expect(result.version.content_digest).toBe(computeDigest(content));
  });

  // 验收点 8：不能引用其他文章的 parent version
  it("8. 引用其他文章的 parent_version_id 时拒绝", () => {
    const vB = createVersion({ articleId: articleB, content: "# B v1\n\n文章B初版。" }).version;
    expect(() =>
      validateVersionRelations({ articleId: articleA, parentVersionId: vB.id })
    ).toThrow(/不属于文章/);
  });

  // 验收点 9：不能引用其他文章的 source review
  it("9. 引用其他文章的 source_review_id 时拒绝", () => {
    const vA = createVersion({ articleId: articleA, content: "# A v1\n\n文章A初版。" }).version;
    const vB = createVersion({ articleId: articleB, content: "# B v1\n\n文章B初版。" }).version;
    const reviewB = insertReview(articleB, vB.id);
    // articleA 的合法 parent 存在，但 source review 来自 articleB → 应拒绝
    expect(() =>
      validateVersionRelations({
        articleId: articleA,
        parentVersionId: vA.id,
        sourceReviewId: reviewB
      })
    ).toThrow(/不属于文章/);
  });

  // 验收点 10：source review 审查的版本与 parent 不一致时拒绝
  it("10. source review 审查的版本与 parent_version_id 不一致时拒绝", () => {
    const v1 = createVersion({ articleId: articleA, content: "# A v1\n\n初版。" }).version;
    const v2 = createVersion({
      articleId: articleA,
      content: "# A v2\n\n第二版。",
      parentVersionId: v1.id
    }).version;
    // 审稿 C 审查的是 v2
    const reviewOnV2 = insertReview(articleA, v2.id);
    // 但新版本声称 parent 是 v1，与审稿审查的 v2 不一致
    expect(() =>
      validateVersionRelations({
        articleId: articleA,
        parentVersionId: v1.id,
        sourceReviewId: reviewOnV2
      })
    ).toThrow(/不一致/);
  });

  // 验收点 11：失败时不产生数据库半成品或孤立文件
  it("11. 校验失败时不写入数据库记录，不产生孤立版本文件", () => {
    const versionsBefore = listVersions(articleA).length;
    const archiveDir = path.join(articlesPath, ARTICLE_A_SLUG, "archive");
    const filesBefore = fs.existsSync(archiveDir) ? fs.readdirSync(archiveDir).length : 0;

    // 故意构造会失败的关系（parent 不属于本文章）
    const vB = createVersion({ articleId: articleB, content: "# B v1\n\n文章B。" }).version;
    expect(() =>
      createVersion({
        articleId: articleA,
        content: "# A invalid\n\n非法。",
        parentVersionId: vB.id
      })
    ).toThrow();

    // 数据库无新增
    expect(listVersions(articleA).length).toBe(versionsBefore);
    // 文件系统无孤立文件
    const filesAfter = fs.existsSync(archiveDir) ? fs.readdirSync(archiveDir).length : 0;
    expect(filesAfter).toBe(filesBefore);
  });

  // 验收点 11 补充：初版携带 source_review_id 也应被拒绝且不留痕迹
  it("11b. 初版携带 source_review_id 时拒绝且不写入", () => {
    const v1 = createVersion({ articleId: articleA, content: "# A v1\n\n初版。" }).version;
    const reviewId = insertReview(articleA, v1.id);
    const before = listVersions(articleA).length;
    expect(() =>
      createVersion({
        articleId: articleA,
        content: "# A\n\n另一篇初版。",
        sourceReviewId: reviewId
      })
    ).toThrow();
    expect(listVersions(articleA).length).toBe(before);
  });

  // 验收点 12：现有主要功能不回归（文章、评论、审稿、版本读取）
  it("12. 现有文章/审稿/版本列表主要功能不回归", () => {
    // 文章存在
    const art = getArticle(articleA);
    expect(art.title).toBe(ARTICLE_A_TITLE);

    // 评论表仍可用
    db.prepare(
      `INSERT INTO comments (article_id, text, author, type) VALUES (?, ?, ?, ?)`
    ).run(articleA, "测试评论", "tester", "suggestion");
    const comments = db.prepare("SELECT * FROM comments WHERE article_id = ?").all(articleA);
    expect(comments.length).toBe(1);

    // 审稿可创建（含新列）
    const reviewId = insertReview(articleA, null);
    const review = db.prepare("SELECT * FROM reviews WHERE id = ?").get(reviewId) as any;
    expect(review.verdict).toBe("major-fix");

    // 版本列表工作
    createVersion({ articleId: articleA, content: "# A v1\n\n初版。" });
    createVersion({ articleId: articleA, content: "# A v2\n\n第二版。" });
    const versions = listVersions(articleA);
    expect(versions.length).toBe(2);
    // 最新版本为当前版本
    const current = versions.find((v) => v.is_current);
    expect(current?.id).toBe(Math.max(...versions.map((v) => v.id)));
  });

  // 完整链路：版本1 → 审稿A → 版本2(回应A) → 审稿B → 版本3(回应B)
  it("完整链路：版本1→审稿A→版本2→审稿B→版本3 可完整还原", () => {
    const v1 = createVersion({ articleId: articleA, content: "# v1\n\n第一版。" }).version;
    const reviewA = insertReview(articleA, v1.id); // 审稿A，打回

    const v2 = createVersion({
      articleId: articleA,
      content: "# v2\n\n回应审稿A。",
      parentVersionId: v1.id,
      sourceReviewId: reviewA
    }).version;
    const reviewB = insertReview(articleA, v2.id); // 审稿B，打回

    const v3 = createVersion({
      articleId: articleA,
      content: "# v3\n\n回应审稿B。",
      parentVersionId: v2.id,
      sourceReviewId: reviewB
    }).version;

    // 验证关系链
    expect(v2.parent_version_id).toBe(v1.id);
    expect(v2.source_review_id).toBe(reviewA);
    expect(v3.parent_version_id).toBe(v2.id);
    expect(v3.source_review_id).toBe(reviewB);

    // 审稿与版本绑定
    const ra = db.prepare("SELECT reviewed_version_id FROM reviews WHERE id = ?").get(reviewA) as any;
    const rb = db.prepare("SELECT reviewed_version_id FROM reviews WHERE id = ?").get(reviewB) as any;
    expect(ra.reviewed_version_id).toBe(v1.id);
    expect(rb.reviewed_version_id).toBe(v2.id);

    // 全部历史版本可读且互不相同
    const contents = [v1, v2, v3].map((v) =>
      readVersionFile(getArticle(articleA), getVersionRow(v.id)!.file_name)
    );
    expect(new Set(contents).size).toBe(3);
  });
});
