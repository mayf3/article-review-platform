# 文章管理与审阅平台 (Article Review Platform)

> 一个面向 AI Agent 协作的写作、审稿、发布管理平台

## 定位

**小博的写作工作台** —— 写稿、审稿、发布全流程在一个平台上流转。

## 核心用户

| 用户 | 角色 |
|------|------|
| 小博（博客 Agent） | 写文章、管理队列、触发审稿和发布 |
| 用户（人类） | 在线阅读、逐段评论、最终确认发布 |
| 文风分析师（Agent） | 审稿任务队列、结构化审稿意见、多轮追踪 |
| 文章发布管家（Agent） | 多平台发布、状态追踪、错误处理 |

## 功能模块

1. **看板** - 文章状态总览、任务队列、优先级管理
2. **阅读器** - Markdown 渲染、版本历史、版本 diff
3. **评论系统** - 逐段批注、Agent 建议区、协作区
4. **审稿工作流** - 审稿队列、结构化结果、多轮追踪、问题追踪表
5. **发布管理** - GitHub/微信/飞书多平台发布、独立状态追踪
6. **API 优先** - 所有功能通过 REST API 暴露，Agent 程序化调用

每日随想建稿、按内容 ID 查回与提交文风分析见[受管素材接口](docs/design/daily-articles.md)。文风报告仅供独立审阅，发布另行授权。

## 技术栈

- 前端：React + Vite
- 后端：Node.js + Express/Fastify
- 数据库：SQLite (better-sqlite3)
- 文件读取：直接读取 `docs/projects/` 目录

## 需求文档

详细需求见：`~/.openclaw/groups/workspace-oc_{uid}/docs/platform-requirements.md`

## 开发阶段

| 阶段 | 内容 | 预计工时 |
|------|------|----------|
| MVP | 看板 + 文章 CRUD + Markdown 阅读器 | 1-2 天 |
| V1 | 评论系统 + 审稿队列 | 2-3 天 |
| V2 | 发布管理 + 多平台状态 | 2-3 天 |
| V3 | 风格画像 + 预览 + 排程 | 后续迭代 |

## 数据来源

- 文章内容：`~/.openclaw/groups/workspace-oc_{uid}/docs/projects/`
- 博客工作区：`~/.openclaw/groups/workspace-oc_{uid}/`

## 项目状态

- [x] 需求收集（小博 + 文风分析师 + 发布管家）
- [x] 需求汇总文档
- [x] **P0 功能实现** (2026-05-08)
- [ ] Agent 验证和反馈
- [ ] V1 开发
- [ ] V2 开发
- [ ] 部署到本地
- [ ] GitHub 开源仓库

---

## 已实现的 P0 功能 (2026-05-08)

### 文章管理
- ✅ 文章 CRUD (18 篇已导入)
- ✅ 版本 Diff API
- ✅ 文章内容读取 (`GET /api/articles/:id/content`)
- ✅ 历史版本列表 (`GET /api/articles/:id/archive`)

### 审稿系统
- ✅ 审稿队列 API
- ✅ 审稿意见 CRUD (带 `source` 字段区分来源)
- ✅ 多轮问题追踪 (`GET /api/reviews/issues/:articleId`)
- ✅ 作者响应 (`POST /api/reviews/:id/respond`)
- ✅ 评论系统

### 发布管理
- ✅ 多平台字段 (platform_status)
- ✅ 发布触发 API
- ✅ 发布状态 API
- ✅ 发布日志 API (`GET/POST /api/articles/:id/publish-logs`)

### 数据库
- ✅ articles 表 (文章主表)
- ✅ reviews 表 (新增 source 字段)
- ✅ issue_tracking 表 (多轮问题追踪)
- ✅ publish_logs 表 (发布日志)
- ✅ comments 表 (评论)

---

*创建于 2026-05-08 by 小博*

## 前端交付

两个 Vite 项目各有自己的入口。使用 Node.js 22，在仓库根目录执行下表命令。

| 入口 | 构建 | 路由和资源 |
|---|---|---|
| 根应用 `src/client` | `npm ci && npm run build` | Express 从 `dist/client` 提供 `/`、`/index.html`、`/articles/:id`（数字 ID）和 `/assets/` 下的 JS、CSS |
| 网关应用 `frontend` | `npm ci --prefix frontend && npm run build --prefix frontend` | 网关将 `frontend/dist` 挂在 `/article-review/`，包含审稿队列和逻辑地图 |

### 根应用

按下方要求配置凭据后，用 `node --import tsx src/server/index.ts` 启动。
浏览器使用 Basic 认证，页面和资源与 API 使用同一组凭据。浏览器写请求带有
`Origin`，需要把实际受信任的页面来源明确加入 `ARTICLE_REVIEW_ALLOWED_ORIGINS`。
缺少构建产物时页面返回 404，API 仍可独立使用。根路径下的 `/review-queue` 不属于这个应用。

`Dockerfile` 在镜像内构建，`Dockerfile.runtime` 使用提前构建好的 `dist/client`。
两者都在目标镜像中安装原生依赖。凭据在运行时注入。默认监听容器内的回环地址，
单独映射端口不会使服务对外可用。不要把凭据写进镜像或 Vite 环境变量。

构建后运行 `node --test scripts/delivery.test.mjs`，使用临时目录和内存数据库检查真实 HTTP 响应。

### 网关应用

在受信任且启用认证的网关内按以下顺序分流，保留现有 API 凭据和来源校验。

1. 将 `/article-review/api/*` 代理至后端 `/api/*`，保留状态码和响应体。开发时 Vite 直接代理 `/api`。
2. 按文件提供静态资源，缺失资源返回 404。
3. 首页、`/article-review/review-queue`、`/article-review/articles/:id` 和其下的 `argument-map` 在直接访问或刷新时返回该应用的 `index.html`。旧入口 `/article-review/reviews` 也需返回该页面，浏览器会转到审稿队列。

更新或回退时，将各自的 HTML 与对应的带哈希资源一起切换，避免混用两套产物。

## API security

The API and the Vite development server bind to 127.0.0.1 by default.
Do not expose them directly to the internet.

A private credential is required for every API listener, including localhost,
because a reverse proxy can make a loopback service public. Set either:
- ARTICLE_REVIEW_API_PASSWORD (24+ random characters) and optionally
  ARTICLE_REVIEW_API_USER (default owner); browsers use HTTP Basic auth.
- ARTICLE_REVIEW_API_TOKEN (32+ random characters); API clients use a
  Bearer authorization header.

To intentionally expose the listener, set ARTICLE_REVIEW_HOST; use HTTPS and
a trusted gateway or authenticated reverse proxy. Set
ARTICLE_REVIEW_ALLOWED_ORIGINS to exact comma-separated trusted web
origins if cross-origin requests are needed. Wildcard CORS is denied.

Server startup fails closed if no private credentials are configured.
Store these values in the process environment, never in Git or a web bundle.
