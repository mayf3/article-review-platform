import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "daily-articles-"));
const thoughts = path.join(tmp, "thoughts");
const articles = path.join(tmp, "projects");
const database = path.join(tmp, "test.db");
const token = randomBytes(32).toString("hex");
const processes = new Set<ChildProcess>();
let origin: string, other: string;
const raw = "\uFEFF# 合成素材\r\n第二行。\n";
const digest = (value: string) => createHash("sha256").update(value).digest("hex");

async function start(allowLoopback = false) {
  const child = spawn(process.execPath, [
    "--import", createRequire(import.meta.url).resolve("tsx"), fileURLToPath(new URL("../index.ts", import.meta.url))
  ], {
    cwd: tmp,
    env: {
      PATH: process.env.PATH, PORT: "0", DB_PATH: database, ARTICLES_PATH: articles,
      ARTICLE_REVIEW_ALLOW_UNAUTHENTICATED_LOOPBACK: allowLoopback ? "1" : "0",
      DAILY_THOUGHTS_DIR: thoughts, ARTICLE_REVIEW_HOST: "127.0.0.1", ARTICLE_REVIEW_API_TOKEN: token
    },
    stdio: ["ignore", "pipe", "pipe"]
  });
  processes.add(child);
  child.once("exit", () => processes.delete(child));
  return new Promise<string>((resolve, reject) => {
    let output = "";
    child.stderr.on("data", chunk => { output += chunk; });
    child.once("exit", () => reject(new Error(output)));
    child.once("error", reject);
    child.stdout.on("data", chunk => {
      const port = String(chunk).match(/localhost:(\d+)/)?.[1];
      if (port) resolve("http://127.0.0.1:" + port);
    });
  });
}

async function stop() {
  await Promise.all([...processes].map(async child => {
    const closed = once(child, "close");
    child.kill();
    await closed;
  }));
}

async function call(route: string, body?: unknown, base = origin, auth = true, method = body ? "POST" : "GET") {
  const response = await fetch(base + route, {
    method, headers: { "Content-Type": "application/json", ...(auth && { Authorization: "Bearer " + token }) },
    body: JSON.stringify(body)
  });
  return { status: response.status, data: await response.json() };
}

function sample(contentId: string) {
  fs.writeFileSync(path.join(thoughts, "raw", contentId + ".md"), raw);
  fs.writeFileSync(path.join(thoughts, "distilled", contentId + ".md"), "提炼版");
  return { title: "合成稿", contentId, kind: "raw", sha256: digest(raw), workflow_instance_id: "synthetic" };
}

beforeAll(async () => {
  fs.mkdirSync(path.join(thoughts, "raw"), { recursive: true });
  fs.mkdirSync(path.join(thoughts, "distilled"));
  origin = await start();
  other = await start();
}, 20000);

afterAll(async () => {
  await stop();
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe("managed article materials over HTTP with two independent SQLite writers", () => {
  it("validates dates, exact bytes and authorization without exposing the local path", async () => {
    const input = sample("2040-02-29");
    const url = "/api/daily-thoughts/" + input.contentId;
    const result = await call(url);
    expect(result.status).toBe(200);
    expect(result.data.thought).toEqual({ date: input.contentId, raw, distilled: "提炼版" });
    expect(result.data.materials).toContainEqual({ kind: "raw", sha256: digest(raw) });
    expect(JSON.stringify(result.data)).not.toContain(tmp);
    expect((await call(url, undefined, origin, false)).status).toBe(401);
    expect((await call("/api/articles", input, origin, false)).status).toBe(401);
    for (const id of ["2041-02-29", "daily-thought-2040-02-29", "..%2Ffake"]) {
      expect((await call("/api/daily-thoughts/" + id)).status).toBe(400);
    }
    expect((await call("/api/daily-thoughts/2040-03-10")).status).toBe(404);
    expect((await call("/api/articles", { ...input, contentId: undefined })).status).toBe(400);
    expect((await call("/api/articles", { ...input, sha256: digest("other") })).status).toBe(409);
    expect((await call("/api/articles?contentId=" + input.contentId)).data.articles).toEqual([]);
  });

  it("distinguishes a missing source mount from an empty day", async () => {
    fs.renameSync(thoughts, thoughts + ".offline");
    try {
      expect((await call("/api/daily-thoughts")).status).toBe(503);
      expect((await call("/api/daily-thoughts/2040-03-10")).status).toBe(503);
    } finally {
      fs.renameSync(thoughts + ".offline", thoughts);
    }
  });

  it("fails closed on symlinks, invalid UTF-8 and a symlinked source directory", async () => {
    const id = "2040-03-01";
    const file = path.join(thoughts, "raw", id + ".md");
    const url = "/api/daily-thoughts/" + id;
    fs.symlinkSync(database, file);
    const result = await call(url);
    expect(result.status).toBe(503);
    expect(JSON.stringify(result.data)).not.toContain(tmp);
    fs.unlinkSync(file);
    fs.writeFileSync(file, Buffer.from([255]));
    expect((await call(url)).status).toBe(503);
    const dir = path.dirname(file);
    fs.renameSync(dir, dir + ".old");
    fs.symlinkSync(dir + ".old", dir);
    try {
      expect((await call(url)).status).toBe(503);
    } finally {
      fs.unlinkSync(dir);
      fs.renameSync(dir + ".old", dir);
    }
  });

  it("claims once across processes and recovers the same snapshot after restart and source drift", async () => {
    const input = sample("2040-03-02");
    const pair = await Promise.all([origin, other].map(base => call("/api/articles", input, base)));
    expect(pair.map(x => x.status).sort()).toEqual([200, 201]);
    const receipt = pair[0].data;
    expect(pair[1].data).toEqual(receipt);
    expect(receipt.submission.materialRefs).toEqual([receipt.source.ref]);
    expect(receipt.submission.materialSummary).toBeTruthy();
    expect(JSON.stringify(receipt)).not.toContain("合成素材");
    expect((await call(receipt.source.ref)).data.markdown).toBe(raw);
    expect((await call(receipt.source.ref.replace(input.sha256, digest("other")))).status).toBe(409);
    fs.writeFileSync(path.join(thoughts, "raw", input.contentId + ".md"), "新素材");
    await stop();
    origin = await start();
    other = await start();
    expect((await call("/api/articles?contentId=" + input.contentId)).data.match).toEqual(receipt);
    expect((await call("/api/articles", input)).data).toEqual(receipt);
    for (const change of [{ title: "另稿" }, { workflow_instance_id: "new" }, { sha256: digest("新素材") },
      { kind: "distilled", sha256: digest("提炼版") }]) {
      expect((await call("/api/articles", { ...input, ...change })).status).toBe(409);
    }
    const article = "/api/articles/" + receipt.article.id;
    expect((await call(article, { source_thought_date: null }, origin, true, "PUT")).status).toBe(409);
    expect((await call(article, undefined, origin, true, "DELETE")).status).toBe(409);
    expect((await call("/api/articles", { title: "旧入口", source_thought_date: input.contentId })).status).toBe(409);
    const db = new Database(database, { readonly: true });
    try {
      expect(db.prepare("SELECT COUNT(*) FROM content_versions WHERE article_id = ?").pluck().get(receipt.article.id)).toBe(1);
      expect(db.pragma("foreign_key_check")).toEqual([]);
    } finally {
      db.close();
    }
  }, 20000);

  it("pins advisory reports to one version, with no approval or stale review", async () => {
    const input = sample("2040-03-03");
    const { article, source } = (await call("/api/articles", input)).data;
    const base = "/api/articles/" + article.id;
    const endpoint = base + "/style-analysis";
    const report = { contentId: input.contentId, versionId: source.versionId, sha256: source.sha256, analysis: "减少并列短句。" };
    expect((await call(endpoint, report, origin, false)).status).toBe(401);
    expect((await call(endpoint, { ...report, verdict: "ready" })).status).toBe(400);
    expect((await call(endpoint, { ...report, contentId: "2040-03-02" })).status).toBe(404);
    expect((await call(endpoint, { ...report, sha256: digest("changed") })).status).toBe(409);
    const pair = await Promise.all([origin, other].map(address => call(endpoint, report, address)));
    expect(pair.map(x => x.status).sort()).toEqual([200, 201]);
    const receipt = pair[0].data;
    expect(pair[1].data).toEqual(receipt);
    expect(receipt.submission.materialRefs).toEqual([source.ref, receipt.report.ref]);
    expect(receipt.report.sha256).toBe(digest(report.analysis));
    expect(JSON.stringify(receipt)).not.toContain(report.analysis);
    expect((await call(receipt.report.ref)).data.analysis).toBe(report.analysis);
    expect((await call(endpoint, { ...report, analysis: "换内容" })).status).toBe(409);
    expect((await call(`/api/reviews/${receipt.report.reviewId}/submit`, { verdict: "ready" })).status).toBe(409);
    expect((await call(base)).data.article.status).toBe("draft");
    const legacyWriter = new Database(database);
    try {
      expect(() => legacyWriter.prepare("UPDATE reviews SET verdict = 'ready' WHERE id = ?")
        .run(receipt.report.reviewId)).toThrow("STYLE_REPORT_READ_ONLY");
    } finally {
      legacyWriter.close();
    }
    const next = await call(base + "/versions", { parent_version_id: source.versionId, content: "新稿" });
    expect(next.status).toBe(201);
    expect((await call(endpoint, report)).status).toBe(409);
    expect((await call(receipt.report.ref)).data.isCurrent).toBe(false);
    const originalKey = base + "/versions/" + source.versionId + "/style-analysis?sha256=";
    expect((await call(originalKey + source.sha256)).data.report).toEqual(receipt.report);
    expect((await call(originalKey + digest("unknown"))).status).toBe(409);
    const changed = { ...report, versionId: next.data.version.id, sha256: digest("新稿") };
    expect((await call(endpoint, changed)).status).toBe(201);
    fs.writeFileSync(path.join(articles, ".daily", "daily-" + input.contentId, "archive", next.data.version.file_name), "被替换");
    expect((await call(endpoint, changed)).status).toBe(409);
  });

  it("protects managed articles even with the optional anonymous development listener", async () => {
    const dev = await start(true);
    const input = sample("2040-03-05");
    expect((await call("/api/articles", input, dev, false)).status).toBe(401);
    const { article, source } = (await call("/api/articles", input, dev)).data;
    expect((await call(source.ref, undefined, dev, false)).status).toBe(401);
    expect((await call("/api/articles/" + article.id + "/versions/current", undefined, dev, false)).status).toBe(401);
    expect((await call("/api/articles/" + article.id + "/versions", { content: "other" }, dev, false)).status).toBe(401);
    const db = new Database(database);
    try {
      expect(() => db.prepare("INSERT INTO articles(title, slug, source_thought_date) VALUES ('legacy', 'race', ?)")
        .run(input.contentId)).toThrow("DAILY_ARTICLE_BOUND");
      expect(() => db.prepare("UPDATE articles SET source_thought_date = NULL WHERE id = ?")
        .run(article.id)).toThrow("DAILY_ARTICLE_BOUND");
    } finally {
      db.close();
    }
  });

  it("refuses to overwrite an orphaned directory or treat an aborted transaction as a claim", async () => {
    const input = sample("2040-03-06");
    const db = new Database(database);
    try {
      db.exec(`CREATE TRIGGER simulate_abort BEFORE INSERT ON daily_article_sources
        BEGIN SELECT RAISE(ABORT, 'synthetic failure'); END`);
      expect((await call("/api/articles", input)).status).toBe(503);
      db.exec("DROP TRIGGER simulate_abort");
      expect(db.prepare("SELECT COUNT(*) FROM articles WHERE source_thought_date = ?").pluck().get(input.contentId)).toBe(0);
      const folder = path.join(articles, ".daily", "daily-" + input.contentId, "archive");
      const [file] = fs.readdirSync(folder);
      expect((await call("/api/articles?contentId=" + input.contentId)).status).toBe(409);
      expect((await call("/api/articles", input)).status).toBe(409);
      expect(fs.readFileSync(path.join(folder, file), "utf8")).toBe(raw);
    } finally {
      db.close();
    }
  });

  it("does not claim a historical row by date, change its metadata, or create a duplicate", async () => {
    const input = sample("2040-03-04");
    const legacy = await call("/api/articles", { title: "legacy", source_thought_date: input.contentId });
    expect(legacy.status).toBe(201);
    expect((await call("/api/articles?contentId=" + input.contentId)).status).toBe(409);
    expect((await call("/api/articles", input)).status).toBe(409);
    expect((await call("/api/articles/" + legacy.data.article.id)).data.article.title).toBe("legacy");
    expect(fs.existsSync(path.join(articles, ".daily", "daily-" + input.contentId))).toBe(false);
  });
});
