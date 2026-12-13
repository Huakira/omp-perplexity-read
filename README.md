# @huakirax/omp-perplexity-read

个人自用 OMP 扩展，代码由 AI 参与编写，不承诺维护。

把 OMP `read` 工具里的**公开网页**交给 [Perplexity Context API](https://docs.perplexity.ai/api-reference/context-post)，返回清洗后的 Markdown、最终 URL 和抓取时间。本地文件、内部 URI、PDF、图片、`:raw` 继续走原生 `read`。

## 安装

```sh
omp plugin install @huakirax/omp-perplexity-read
```

## 配置

需要 Perplexity API Key。放进 `~/.omp/agent/.env`：

```sh
PERPLEXITY_API_KEY=pplx-...
```

没有 Key 时扩展不注册任何工具，`read` 完全是原生行为。改完要开新会话才生效。

## 行为

| 输入 | 走哪里 |
| --- | --- |
| `read https://example.com` | Perplexity Context API，Markdown |
| `read https://example.com:20-40`、`:-30`、`:100+20` | 复用 2 分钟内已抓取的页面，不再请求 API |
| `read https://example.com` + `live: true` | 带 `max_age_seconds: 0`，强制实时抓取 |
| 本地路径、`skill://`、`mcp://`、PDF/图片、`:raw` | 原生 `read` |
| URL 带用户信息、签名参数，或 `fetch.enabled: false` | 原生 `read` |

输出上限 1000 行 / 200 KiB，超出时末尾提示下一页的 `path:N-` 选择器。API 请求超时为 120 秒，客户端超时为 130 秒；响应大小上限为 16 MiB。

## 请求合并与限流

- 50 毫秒内到达的网页读取（例如模型并行发出的多个 `read`）合并成一个请求，每批最多 10 个 URL，同一 URL 只抓一次；`live` 与非 `live` 分开。取消其中一个读取不影响同批其他读取。
- 返回 429 时按 `Retry-After` 等待（没有就等 1 秒）加随机延迟后重试，最多 5 次；`Retry-After` 超过 30 秒直接报错。
- 同一批要等最慢的页面抓完才一起返回。

## 已知限制

- 用 `;` 分隔最多 10 个公开网页 URL，可一次交给 Perplexity 抓取。混合本地路径、特殊 URL 或超过 10 个路径时，整体交给原生 `read`。每个网页分别报告结果或错误。
- 缓存命中时 `metadata.origin` 是 `cached`，正文可能不是最新的；需要最新内容就传 `live: true`。

## 许可

MIT
