# 内容生产平台 · 产品设计 V1

> 状态：**生效中（V1 冻结边界）**
> 日期：2026-07-28
> 范围：本文只描述内容平台的产品边界，以及它如何配合 Workflow。
> 本文是产品设计的权威来源。任何与本文冲突的旧描述以本文为准。

---

## 0. 与旧文档的关系（先读这一节）

| 旧文档 | 状态 | 说明 |
|--------|------|------|
| `PRODUCT-BOUNDARY.md` | **已过时** | 该文档明确把播客/视频排除在本平台之外（"→ podcast-transcript-viewer"）。本 V1 已扩展为图文 + 播客 + 视频统一的内容生产平台，旧边界作废。见下方 §1。 |
| `README.md` | 描述现状 | 描述的是当前以文章为主的实现现状，不是产品设计的权威声明。产品定位已演进为"内容生产平台"，见 §1。 |
| `TASK.md` / `PROGRESS.md` | 历史记录 | 记录 MVP/P0 的实现过程与当时的数据模型，保留作为历史。其中定义的线性状态机（`draft→in_review→approved→publishing→published`）属于 Workflow 语义，不是内容平台的产品模型，见 §4、§7。 |
| `docs/PLATFORM_GUIDE.md` | API 使用指南 | 描述当前可用的 REST API。命名（`articles`、`reviews`）沿用旧称，产品模型升级后 API 名称按渐进原则暂不重命名，见 §7。 |

> 原则：**先冻结正确的产品模型，只实现当前真实需要的最小部分。** 不为迁移旧命名而改动现有可用能力。

---

## 1. 产品定位

```text
内容生产平台
Content Production Platform
```

**它是什么：** 保存和管理内容本身及其历史的平台。

**面向：** 人和 Agent。

**支持的内容形态：**

- 图文
- 播客
- 视频

**它不是：**

- 通用内容中台
- 媒体处理平台
- 在线剪辑工具
- Workflow 管理后台
- 多平台运营系统

**核心定义（边界的一句话陈述）：**

> 内容生产平台负责保存和管理内容本身及其历史；Workflow 负责运行外部工作流。Agent 根据 Workflow 中的任务，通过内容平台 API 读取和写入内容业务数据，再把业务对象 ID 返回 Workflow。

---

## 2. 四个核心产品对象（V1 冻结）

V1 只冻结以下四个对象。不增设第五个，也不在此阶段拆分。

### 2.1 ContentItem —— 一条内容项目

表示一条内容项目（一篇图文、一期播客、一期视频）。

最少字段：

```text
id
title
content_type
created_by
created_at
```

`content_type` 取值：

```text
content_type = article | image_text | podcast | video
```

可以保留产品上已经存在的元数据，例如目标读者、目标平台、简介等。

> **不要**在本阶段设计复杂的可扩展字段系统（动态 schema、字段插件、自定义属性表）。元数据保持平面、有限。

### 2.2 ContentVersion —— 一次不可覆盖的内容版本

表示内容项目在某个时点的、不可覆盖的快照版本。

最少字段：

```text
id
content_item_id
parent_version_id      # 这个新版本基于哪个旧版本
created_by
created_at
change_summary         # 这次改了什么
source_review_id       # 这次修改回应了哪次审稿（可为空）
content_digest         # 当时这份内容的摘要/指纹
内容资产引用            # 正文/图片/音频/视频/字幕/封面 等引用
```

**规则：**

- 每次初稿、重写或修改，都创建**新版本**；
- 旧版本**不得覆盖**；
- 通过 `parent_version_id` 追溯新版本基于哪个旧版本；
- 通过 `source_review_id` 追溯这次修改回应了哪次审稿；
- 通过 `content_digest` 确认当时具体是哪份内容；
- **图文、播客、视频共用同一套版本机制**。

**不同类型的版本可包含不同资产：**

```text
图文：正文、图片、封面
播客：提纲、脚本、音频、转录文本、封面
视频：脚本、视频、字幕、封面
```

> V1 只保存**文件或外部资源引用及其 digest**，不建设在线音视频编辑器。

### 2.3 Review —— 针对某具体版本的审稿记录

表示针对**某一个具体 ContentVersion** 的审稿记录。

最少字段：

```text
id
content_item_id
reviewed_version_id     # 必须绑定具体版本
reviewer
created_at
verdict                 # 审稿结论
summary                 # 审稿摘要
issues                  # 完整审稿问题
```

**规则：**

- 每份审稿**必须绑定具体版本**（`reviewed_version_id`）；
- 审稿被打回后，作者或 Agent 创建一个**新版本**；
- 新版本通过自身的 `source_review_id` 关联触发此次修改的那份审稿；
- 同一内容可以经过多轮"版本 → 审稿 → 新版本"；
- 所有历史必须可追溯；
- **不允许把旧版本的审稿意见错误地当成新版本的当前审稿意见**。

**典型版本—审稿链路示例：**

```text
版本 1
  → 审稿 A：打回

版本 2          (source_review_id = A)
  → 审稿 B：再次打回

版本 3          (source_review_id = B)
  → 审稿 C：通过
```

### 2.4 PublishResult —— 某版本在某平台的发布结果

表示某个具体 ContentVersion 在某个平台上的发布结果。

最少字段：

```text
id
content_item_id
published_version_id    # 最终发布的是哪个版本
platform                # 发布到了哪个平台
result                  # 是否成功
url                     # 对应链接
published_at
error                   # 失败时的错误信息
```

必须能够回答四个问题：

```text
最终发布的是哪个版本？   → published_version_id
发布到了哪个平台？       → platform
是否成功？               → result
对应链接是什么？         → url
```

> 多个平台可以产生多条 PublishResult。V1 **不设计**复杂的发布编排系统。

---

## 3. 与 Workflow 的配合边界

内容平台**不理解、也不复制** Workflow 内部规则。

内容平台只向 Agent 提供业务 API：

```text
读取内容项目
读取指定版本
列出历史版本
创建新版本
保存审稿记录
读取审稿记录
保存发布结果
读取发布结果
```

**典型调用关系：**

```text
Workflow
  → 给 Agent 一个任务

Agent
  → 根据任务中的业务对象 ID 调用内容平台 API
  → 读取内容项目或具体版本
  → 创建新版本、保存审稿、或保存发布结果
  → 获得新的业务对象 ID

Agent
  → 把 content_version_id、review_id 或 publish_result_id 返回 Workflow
```

**Workflow 中只引用内容平台的业务对象 ID：**

```text
content_item_id
content_version_id
review_id
publish_result_id
```

**Workflow 不保存（应由内容平台持有）：**

- 正文、图片、音频、视频、字幕；
- 完整审稿问题；
- 完整版本内容；
- 详细发布日志。

**内容平台也不自行实现或复制（应由 Workflow 持有）：**

- Workflow 状态；
- Workflow 节点；
- 当前办理人；
- 流转判断；
- Workflow 待办；
- Workflow 审计时间线。

**如需关联，内容平台可保存外部引用（仅作关联，不代表内容平台理解其语义）：**

```text
workflow_instance_id
workflow_task_id
workflow_run_id
```

---

## 4. 关于状态机的明确说明（重要）

现有代码里 `articles` 表有一个线性状态机：

```text
draft → in_review → approved → publishing → published
```

这是 **Workflow 语义**（谁在办、办到哪一步、能否流转），不是内容平台的产品模型。

按本 V1 边界：

- 内容平台**不负责**定义"提交、退回、完成"这种流转状态；
- 这类状态由 Workflow 侧维护，内容平台只通过外部引用（如 `workflow_task_id`）关联；
- 现有表里这一列属于历史实现，**不在本轮文档变更中改动代码**（见 §7）。

> 文档不设计、不评价 Workflow 的节点、状态、按钮、流转规则、待办机制或技术实现。

---

## 5. 页面与 Agent 的关系

平台是 **Agent-first**，但不等于没有页面。

- Agent 可以**完全通过 API** 工作，不要求打开页面。
- 页面主要供**人查看**和**必要时干预**。

页面需要支持人做这些事：

- 查看内容项目及其当前版本；
- 查看全部历史版本；
- 对比版本差异；
- 查看每轮审稿及其对应版本；
- 查看一次修改回应了哪次审稿（`source_review_id`）；
- 查看最终发布版本和发布结果；
- 必要时由人创建新版本或补充审稿。

> **不要**根据 Workflow 设计固定的"提交、退回、完成"按钮。页面围绕内容对象组织，不围绕流转步骤组织。

---

## 6. V1 明确不做

为避免范围蔓延，V1 明确**不做**以下事项：

- 不做通用 Workflow 设计；
- 不修改 Workflow；
- 不做 Workflow 管理页面；
- 不做素材中台；
- 不做在线音频剪辑；
- 不做在线视频剪辑；
- 不做媒体转码平台；
- 不做内容类型插件系统；
- 不做复杂父子内容树；
- 不做多平台账号管理；
- 不做自动发布编排；
- 不为图文、播客、视频各建设一套独立系统（三者共用同一套版本与审稿机制）；
- 不提前重构所有现有 `article` 命名；
- 不迁移全部历史数据；
- 不扩展移动端。

---

## 7. 渐进兼容原则（与现有实现的关系）

现有平台已经在使用 `Article` 概念、`articles` 表名和 Markdown 文件。本节说明新旧如何共存。

**原则：**

> 先冻结正确的产品模型，只实现当前真实需要的最小部分。不能为了未来扩展提前进行大规模重构。

**具体约定：**

- 产品层统一采用"**内容项目**"（ContentItem）概念；底层表名 `articles`、代码命名 `Article` 在本轮**不强制重命名**。
- 现有图文能力继续工作，不因本设计文档而中断。
- 第一条**真实**的播客或视频内容进入平台时，再补充通用内容资产引用能力（音频/视频/字幕/封面 的统一存储与 digest）。在此之前，不为不存在的需求提前建表。
- 现有版本以文件系统 `archive/` 目录形式存在；产品模型升级为 ContentVersion 对象后，文件式版本与新对象按需逐步衔接，不做一次性全量迁移。

**与现有对象的大致对照（仅说明，不要求立即对齐代码）：**

| 本 V1 对象 | 现有实现对应 | 差距说明 |
|------------|--------------|----------|
| ContentItem | `articles` 表 | 名称沿用；`content_type` 已支持 `article`/`podcast`，待补 `image_text`/`video`。 |
| ContentVersion | 文件系统 `archive/` 目录 + draft.md | 现状无独立版本对象，缺 `parent_version_id`/`source_review_id`/`content_digest`，按需补。 |
| Review | `reviews` 表（绑 `article_id` + `round`） | 缺 `reviewed_version_id` 与 `source_review_id` 反向关联，按需补。 |
| PublishResult | `articles.platform_status` + `publish_logs` | 现状是流水日志，缺 `published_version_id`/`result`/`url` 聚合结果，按需补。 |

> 上表的"按需补"指：当真实场景出现时再补对应字段/对象，不在本设计文档落地时改动代码。

---

## 8. 开放产品问题

以下问题本 V1 **不闭合**，留待后续按真实需求决定：

- `content_type` 的 `article` 与 `image_text` 在产品上的区分边界（图文是否需要区分纯文字与图文混排）；
- 播客/视频资产的存储方式（本地文件引用 vs 外部对象存储引用）在第一条真实数据进入时再定；
- 现有 `articles` 表内嵌的线性状态机，何时从内容平台迁移到 Workflow 侧（属代码演进，不在本文档范围）。
