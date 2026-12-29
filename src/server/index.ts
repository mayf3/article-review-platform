import { fileURLToPath } from "node:url";
import express from "express";
import { apiSecurity, isLoopbackHost, resolveSecurityConfig } from "./security";
import { initDb } from "./db";
import { articlesRouter } from "./routes/articles";
import { articleCommentsRouter, commentsRouter } from "./routes/comments";
import { dailyArticleRoutes } from "./routes/daily-articles";
import { filesRouter } from "./routes/files";
import { reviewsRouter } from "./routes/reviews";
import { settingsRouter } from "./routes/settings";
import { ttsRouter } from "./routes/tts";

const app = express();
const port = Number(process.env.PORT ?? 3000);
const security = resolveSecurityConfig(process.env);

initDb();

app.use(express.json({ limit: "2mb" }));
app.use("/api", apiSecurity(security));

app.get("/api/health", (_req, res) => {
  res.json({ ok: true, serverPort: port });
});

app.use("/api/settings", settingsRouter);
app.use("/api/tts", ttsRouter);
app.use("/api", dailyArticleRoutes(security));
app.use("/api/reviews", reviewsRouter);
app.use("/api/comments", commentsRouter);
app.use("/api/articles/:articleId/comments", articleCommentsRouter);
app.use("/api/articles", filesRouter);
app.use("/api/articles", articlesRouter);

// The gateway client has its own base path. Only serve routes owned by src/client.
const clientRoot = fileURLToPath(new URL("../../dist/client/", import.meta.url));
// Module scripts and styles can send Origin even for a local, same-origin GET.
// Keep these origins separate from the API allowlist.
const clientOrigins = new Set(security.allowedOrigins);
if (isLoopbackHost(security.host)) {
  clientOrigins.add(`http://localhost:${port}`);
  clientOrigins.add(`http://${security.host === "::1" ? "[::1]" : security.host}:${port}`);
}
const protectClient = apiSecurity({ ...security, allowedOrigins: clientOrigins });
const clientPages = ["/", "/index.html", "/articles/:id(\\d+)"];
const clientAssets = /^\/assets\/[\w-]+\.(?:js|css)$/i;
app.get([...clientPages, clientAssets], protectClient, (req, res, next) => {
  const file = clientAssets.test(req.path) ? req.path.slice(1) : "index.html";
  res.set("Cache-Control", "private, no-cache");
  res.sendFile(file, { root: clientRoot }, (error) => {
    if (!error || res.headersSent) return;
    const status = "status" in error && typeof error.status === "number" ? error.status : 500;
    if (status === 404) return next();
    res.sendStatus(status);
  });
});

app.use((req, res) => {
  res.status(404).json({ error: `未找到接口: ${req.method} ${req.path}` });
});

app.use((error: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  const message = error instanceof Error ? error.message : "服务器内部错误";
  res.status(500).json({ error: message });
});

const server = app.listen(port, security.host, () => {
  const address = server.address();
  const boundPort = address && typeof address === "object" ? address.port : port;
  console.log(`Article review API running at http://localhost:${boundPort}`);
});
