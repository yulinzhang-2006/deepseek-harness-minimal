# deepseek-harness-minimal

一个最小可运行的「联网搜索 Agent」：OpenAI 兼容模型通过 Function Calling 自己决定是否检索、搜什么、读哪个网页；
多后端检索聚合 + 实时热榜 + 网页正文抓取；提供命令行聊天（TUI）与 headless 协议两个入口。

## 功能

- **web_search**：多后端聚合检索
  - DeepSeek 官方 Agent 检索 API（`/v1/tools/search`，含 authority / rerank_score，有 key 时自动启用）
  - Bing、360 网页、360 资讯、百度百科、360 百科
  - 去重 → 相关性过滤 → 来源质量打分 → 每站限 2 条 → 取前 10
- **hot_search**：微博 / 抖音 / 头条 / B站 / 百度 实时热榜
- **read_url**：抓网页正文（定位正文容器、去导航、UTF-8/GBK/GB18030 自动解码）
- **附件**：Markdown 图片/文件解析，文本类直接进上下文
- **入口**：`src/core/index.ts`（TUI）、`src/core/index.headless.ts`（`--baseurl/--key/prompt` + `<hb_result>` JSON + trace JSONL）
- 模型请求经 `HTTP(S)_PROXY`（undici ProxyAgent + 临时 CA），网页抓取直连；`reasoning_content` 兜底

## 运行

```bash
npm install
cp .env.example .env      # 填 DEEPSEEK_API_KEY，可选 DEEPSEEK_SEARCH_KEY
npx tsx src/core/index.ts

调试融合时可 HB_DEBUG_SEARCH=1 npx tsx src/core/index.ts，日志形如：
[search] 查询词 | deepseek(8) bing(10) 360(0) 360news(2) baike(1) baike360(0)

环境变量
变量	说明
DEEPSEEK_BASE_URL / DEEPSEEK_API_KEY / DSH_MODEL	对话模型（OpenAI 兼容）
DEEPSEEK_SEARCH_KEY / DEEPSEEK_SEARCH_URL	DeepSeek 官方检索 API（可选）
HB_ENGINES / HB_VARIANTS	启用的后端 / 0=关闭查询变体
HB_MAX_ROUNDS / HB_BUDGET_MS	最大工具轮数 / 单题时间预算
HB_DEBUG_SEARCH	1=打印各后端命中数

目录
src/core/
├── index.ts / index.headless.ts
├── agent-loop/loop.ts
├── agent/tools.ts
├── llm/deepseek.ts
├── session/{history,trace,attachments}.ts
├── preset/index.ts
└── ui/{hamster,spin}.ts