# @huakirax/omp-perplexity-read

个人自用 OMP 扩展，代码由 AI 参与编写，不承诺维护。

把 OMP `read` 工具里的**公开网页**交给 MCPHub 的 `webfetch` 服务器（工具 `fetch`，内嵌 Perplexity Context → Firecrawl → Bright Data 回退链），返回清洗后的 Markdown、最终 URL、实际 Provider 和抓取时间。本地文件、内部 URI、PDF、图片、`:raw` 继续走原生 `read`。

## 安装

```sh
omp plugin install @huakirax/omp-perplexity-read
```

## 配置

- 默认连接 `http://127.0.0.1:3300`（MCPHub）；可用 `OMP_MCPHUB_URL` 覆盖。
- Bearer token 默认从 `/opt/mcphub/client-token` 读取；可用 `OMP_MCPHUB_TOKEN_FILE` 或 `OMP_MCPHUB_TOKEN` 覆盖。
- 不需要单独配置 Perplexity API Key；由 MCPHub 的 `webfetch` 服务器负责上游 keys 和回退。改完要开新会话才生效。

- 单次抓取超时默认 12 秒；可用 `OMP_WEBFETCH_TIMEOUT_MS` 覆盖（毫秒）。改完要开新会话才生效。

## 行为

| 输入 | 走哪里 |
| --- | --- |
| `read https://example.com` | MCPHub `webfetch`，返回实际 Provider 的 Markdown |
| `read https://example.com:20-40`、`:-30`、`:100+20` | 复用 2 分钟内已抓取的页面，不再请求 MCPHub |
| `read https://example.com` + `live: true` | 向 MCPHub `fetch` 传 `live: true`，强制实时抓取 |
| 本地路径、`skill://`、`mcp://`、PDF/图片、`:raw` | 原生 `read` |
| URL 带用户信息、签名参数，或 `fetch.enabled: false` | 原生 `read` |

输出上限 1000 行 / 200 KiB，超出时末尾提示下一页的 `path:N-` 选择器。单次抓取超时默认 12 秒。

## 并发与回退

- 一次读取中用 `;` 分隔最多 10 个公开网页 URL，插件并行调用 MCPHub `fetch`；每个网页分别报告结果或错误。
- Perplexity Context → Firecrawl → Bright Data 的回退、重试与响应清洗由 MCPHub 的 `webfetch` 服务器处理，插件只解析 `URL` / `Provider` / `Fetched` 头和 Markdown 正文。
- 同一批要等最慢的页面抓完才一起返回。
- MCPHub 的 `webfetch.options.timeout` 应不小于插件超时；否则 MCPHub 会先中断请求。

## 已知限制

- 混合本地路径、特殊 URL 或超过 10 个路径时，整体交给原生 `read`。
- 缓存命中时复用 2 分钟内的页面，正文可能不是最新的；需要最新内容就传 `live: true`。
- 依赖本机 MCPHub 运行且其中存在 `webfetch` 服务器；MCPHub 不可用时读取网页会报错。

## 许可

MIT
