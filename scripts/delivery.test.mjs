import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

test("built client and authenticated API share the real listener", { timeout: 15000 }, async (t) => {
  const client = new URL("../dist/client/", import.meta.url);
  const html = await readFile(new URL("index.html", client), "utf8");
  const cwd = await mkdtemp(join(tmpdir(), "review-test-"));
  const password = randomBytes(24).toString("hex");
  const token = randomBytes(32).toString("hex");
  const reservation = createServer().listen(0, "127.0.0.1");
  await once(reservation, "listening");
  const { port } = reservation.address();
  await new Promise((resolve) => reservation.close(resolve));

  // Isolate seed drafts, SQLite and cache files. Never inherit a developer's settings.
  const child = spawn(process.execPath, [
    "--import", import.meta.resolve("tsx"), fileURLToPath(new URL("../src/server/index.ts", import.meta.url))
  ], {
    cwd, stdio: ["ignore", "pipe", "inherit"],
    env: {
      PATH: process.env.PATH, PORT: String(port), DB_PATH: ":memory:", ARTICLES_PATH: join(cwd, "articles"),
      ARTICLE_REVIEW_API_PASSWORD: password, ARTICLE_REVIEW_API_TOKEN: token
    }
  });
  const exit = once(child, "exit");
  t.after(async () => {
    child.kill();
    await exit;
    await rm(cwd, { recursive: true, force: true });
  });
  await Promise.race([
    once(child.stdout, "data"),
    exit.then(() => assert.fail("Listener exited before startup"))
  ]);

  const base = `http://127.0.0.1:${port}`;
  const basic = "Basic " + Buffer.from(`owner:${password}`).toString("base64");
  const get = (path, headers = {}) => fetch(base + path, { headers: { Authorization: basic, ...headers } });

  await t.test("home, index, detail refresh and the exact Vite assets", async () => {
    for (const path of ["/", "/index.html", "/articles/1", "/articles/1?refresh=1"]) {
      const response = await get(path);
      assert.equal(response.status, 200, path);
      assert.match(response.headers.get("content-type"), /text\/html/);
      assert.equal(await response.text(), html);
    }
    const assets = [...html.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g)].map(match => match[1]);
    for (const ext of [".js", ".css"]) assert.ok(assets.some(path => path.endsWith(ext)));
    for (const path of assets) {
      const response = await get(path, { Origin: base });
      assert.equal(response.status, 200, path);
      assert.match(response.headers.get("content-type"), path.endsWith(".js") ? /javascript/ : /text\/css/);
      assert.deepEqual(Buffer.from(await response.arrayBuffer()), await readFile(new URL(path.slice(1), client)));
      assert.equal((await fetch(base + path)).status, 401);
    }
  });

  await t.test("auth, exact origins and API responses stay separate", async () => {
    for (const path of ["/", "/articles/1", "/api/health"]) {
      assert.equal((await fetch(base + path)).status, 401);
      assert.equal((await get(path, { Origin: "https://untrusted.invalid" })).status, 403);
    }
    assert.equal((await get("/api/health", { Authorization: "Bearer invalid" })).status, 401);
    assert.equal((await get("/api/health", { Origin: base })).status, 403);
    const trusted = await get("/api/health", { Origin: "http://127.0.0.1:5173" });
    assert.equal(trusted.status, 200);
    assert.equal(trusted.headers.get("access-control-allow-origin"), "http://127.0.0.1:5173");
    const health = await get("/api/health", { Authorization: "Bearer " + token });
    assert.deepEqual(await health.json(), { ok: true, serverPort: port });
    const detail = await get("/api/articles/1");
    const queue = await get("/api/reviews/queue");
    assert.equal((await detail.json()).article.id, 1);
    assert.ok(Array.isArray((await queue.json()).tasks));
  });

  await t.test("no HTML fallback for missing files, APIs, gateway routes or writes", async () => {
    for (const path of ["/assets/missing.js", "/assets/missing.css", "/api/missing", "/api/articles/999999",
      "/review-queue", "/article-review/", "/articles/1/argument-map", "/articles/file.css",
      "/.env", "/src/server/index.ts", "/data/articles.db", "/package.json"]) {
      const response = await get(path, { Accept: "text/html" });
      assert.equal(response.status, 404, path);
      assert.match(response.headers.get("content-type"), /application\/json/);
    }
    const write = await fetch(base + "/articles/1", { method: "POST", headers: { Authorization: basic } });
    assert.equal(write.status, 404);
  });
});
