# article-review-platform 产品边界定义

> ⚠️ **本文档已过时（DEPRECATED）。**
> 产品边界已升级为"内容生产平台（Content Production Platform）"，覆盖图文 + 播客 + 视频，
> 不再排除播客/视频。请以 [`docs/design/content-production-platform-v1.md`](docs/design/content-production-platform-v1.md) 为准。
> 下方原文保留作为历史记录。

---

> 日期：2026-06-07 | 状态：已过时（见上方说明）

## 定位
文章写作 + 审阅 + 发布管理平台。面向内容运营。

## 做什么
- 文章写作（Markdown 编辑）
- 文章审阅（批注、评论、修订建议）
- 文章发布管理（发布流程、版本控制）
- 文章逻辑地图（Argument Map 工具）

## 不做什么
- ❌ 音频/播客内容（→ podcast-transcript-viewer）
- ❌ 知识库管理（→ llm-wiki）

## 与其他平台的边界
| 平台 | 关系 |
|------|------|
| podcast-transcript-viewer | 文章管文字内容，播客管音频内容，互不重叠 |
| llm-wiki | 文章是创作内容，wiki 是知识存储 |

## 需求归属关键词
文章、审阅、写作、发布、批注、稿件
