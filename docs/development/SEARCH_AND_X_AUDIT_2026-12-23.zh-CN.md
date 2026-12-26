# BrowserPaw 推特（X）搜索与通用搜索实测审计记录

记录时间：`2026-12-23`（UTC），Windows `win32-x64`。

本次只读实测使用 `$browserpaw` 对推特（X）搜索和通用搜索能力进行验证，统一围绕查询
`gpt6.3 Astra` 展开。未修改业务代码、配置、Native Host 注册表或 Windows 网络设置，也未执行
commit、push、tag 或重新部署。

## 1. 实测环境与运行态

- 仓库：`D:\workspace\mcp-chrome-master\mcp-chrome-master`
- 分支与版本：`main`，HEAD `7a2792e`；版本保持 `5.2.0`
- 全局 CLI：`D:\nodejs\browserpaw.ps1`，`buildFingerprint: 60dd426582081425`
- Native Host：slot `5.2.0-30c47bfd661d1c22`，PID `23088`，端口 `12307`
- 日常 Chrome 扩展：`acgijhnbfiojlegncoakpnllhbepgjnf`
- 日常 Chrome 构建：`buildId: paw-a6580614ceee`，`buildComparison: match`
- 运行态降级原因：`degradedReasons: ["cli_host_build_skew"]`
- Search Core 配置：仅配置了 `EXA_API_KEY`；`researchPluginIds: []`；
  `autoAddResearchPlugins: false`
- 实机站点状态：X 搜索页处于已登录状态；页面出现搜索结果，不是登录墙导致的空结果

## 2. 结论摘要

| 编号 | 级别 | 问题                                                     | 影响                                               |
| ---- | ---- | -------------------------------------------------------- | -------------------------------------------------- |
| P0-1 | P0   | 4 个官方 X 配方全部失效                                  | X 搜索、详情、串文和个人页均无法结构化读取         |
| P0-2 | P0   | `websearch --site` 全站失效，融合阶段挤掉 Exa 正确结果   | 站点限定搜索 0% 命中，显式 Provider 结果被污染     |
| P0-3 | P0   | `webfetch` 将 X 搜索 URL 错路由到 `x-profile-posts`      | 合法 X 搜索链接直接返回 `PLUGIN_UNAVAILABLE`       |
| P1-1 | P1   | 输出脱敏器将合法 X 相对状态链接误判为 Base64             | 链接被替换为 `[BLOCKED: Base64 encoded data]`      |
| P1-2 | P1   | `auto` 多源模式缓存持续失效                              | 重复查询持续访问上游，额外消耗 Exa 配额            |
| P1-3 | P1   | `webfetch` 未拦截或脱敏 URL userinfo                     | 凭证样式字符串明文回显并写入结果文件               |
| P1-4 | P1   | 自然语言站点意图与 `preflight` 提示矛盾                  | 提示“插件已可用”，实际却走通用搜索并遗漏目标站点   |
| P1-5 | P1   | 排序归一化、日期解析、时间过滤与超采缓冲存在缺陷         | 相关结果降权、时间过滤失效、结果数变化导致抖动     |
| P1-6 | P1   | `--fetch` 失败回退缺失、相对链接未绝对化、动态页识别不足 | 回退链断裂、Markdown 链接不可用、动态内容漏抓      |
| P1-7 | P1   | 全局 CLI 与运行态 Host 构建漂移                          | 按文档调用新参数时全局 CLI 直接报 `Unknown option` |
| P2-1 | P2   | 多源融合结果顶层 `provider` 误标为首条结果来源           | 结果元信息误导调用方和 Agent                       |
| P2-2 | P2   | 搜索升级链接硬编码 Bing                                  | 与实际 Provider、站点插件选择不一致                |
| P2-3 | P2   | 缺少 API Key 的已启用 Provider 被静默跳过                | `skippedSources` 无记录，排障困难                  |
| P2-4 | P2   | 学习上下文被 SSRF 拒绝目标污染                           | 审计数据和配方建议出现内网地址噪声                 |
| P2-5 | P2   | 超长查询没有长度校验或截断                               | 600+ 字符查询无约束透传上游，存在资源滥用风险      |

## 3. P0 阻断问题

### P0-1：4 个官方 X 配方因新版 Base UI + Relay 前端全部失效

实测命令与结果：

| 命令                                                                                               | 结果                                        |
| -------------------------------------------------------------------------------------------------- | ------------------------------------------- |
| `browserpaw route "https://x.com/search?q=gpt6.3%20Astra" --run --json`                            | 17,305 ms，exit 1，`blocked` / `unreadable` |
| `browserpaw recipe run x-search-thread query="gpt-6.3 Astra" limit=5`                              | `unreadable`                                |
| `browserpaw recipe run x-post-detail author=ShengmanWa72421 postId=2135698611291996259`            | `loading_timeout`                           |
| `browserpaw recipe run x-visible-thread author=ShengmanWa72421 postId=2135698611291996259 limit=3` | `loading_timeout`                           |
| `browserpaw recipe run x-profile-posts username=OpenAI limit=3`                                    | `unreadable`                                |

搜索页现场实测有 `9` 条 `<article>` 和 `14` 个 `/status/` 链接，个人页有 `9` 条 `<article>`，
说明页面已经渲染出推文；但配方选择器全部未命中：

- 整页仅剩 `2` 个旧 `data-testid`：`premium-signup-tab`、`SearchBox_Search_Input`
- 命中数为 `0` 的旧选择器：`article[data-testid="tweet"]`、`tweetText`、`User-Name`、
  `UserName`、`UserDescription`、`emptyState`、`article time`、`a:has(time)`
- 新版时间线使用 `<article role="none">`，内部改为动态前缀 + 稳定后缀 ID：
  `[id$="-author"]`、`[id$="-time"]`、`[id$="-text"]`、`[id$="-attachments"]`、
  `[id$="-reply"]`、`[id$="-counts"]`
- 时间不再是 `<time datetime="...">`，而是普通链接文本，例如 `/user/status/id` 内显示
  `7分钟`；引用推文改为嵌套 `<article>`
- 详情页焦点 `<article>` 不再带 `-time` / `-text` 后缀；状态链接 ID 为动态值，例如
  `_R_2uqcdd7l5cpe9kpaqkkq_`，文本为 `19:26 · 2026年12月23日`，同容器包含 `/analytics`
  链接
- React Fiber 的 `__reactFiber$` 仍然存在，`memoizedProps.tweet` 仍可读取，但对象已变为
  Relay Fragment：含 `__id`（如 `VHdlZXQ6...`）、`permalink`（`canonicalUrl`、`restId`、
  `href` 等）和 `optional_parts`；旧字段 `tweet.id_str`、
  `in_reply_to_status_id_str` 均已不存在
- 空结果页不再提供 `emptyState`，只在 `main` 中出现本地化文案，例如
  `没有找到 "..." 的结果`

受影响配方：

- `skills/browserpaw/assets/recipes/x-search-thread.json:196`
- `skills/browserpaw/assets/recipes/x-profile-posts.json:219`
- `skills/browserpaw/assets/recipes/x-post-detail.json:41`
- `skills/browserpaw/assets/recipes/x-visible-thread.json:147`

修复建议：

1. 以 `[role="article"]`、`article` 结构和 `[id$="-text"]` / `[id$="-author"]` /
   `[id$="-time"]` 为主选择器，移除对旧 `data-testid` 的单点依赖。
2. 从 `/status/<id>` 链接解析稳定状态 ID；详情页优先解析 `permalink.restId` 或当前 URL，
   不再依赖 Fiber 中的旧顶层字段。
3. 时间提取同时支持 `<time datetime>`、本地化相对时间与绝对日期文本，并保留原文作为回退。
4. 引用推文按嵌套 `article` 分层处理，避免外层与内层文本串线。
5. 空结果检测改为 `main` 文案 + 文章数量 + 搜索输入上下文联合判断。
6. 为四个配方补充新版 X DOM fixture，并覆盖已登录、空结果、详情页、引用推文四类回归用例。

### P0-2：`websearch --site` 全站失效，多源融合挤掉正确的 Exa 结果

实测结果：

| 查询                               | 目标站点命中  |
| ---------------------------------- | ------------- |
| 默认 `auto`，`--site x.com`        | `0/8`         |
| 默认 `auto`，`--site github.com`   | `0/5`         |
| 默认 `auto`，`--site openai.com`   | `0/5`         |
| `--site github.com --provider exa` | `5/5`，848 ms |

显式指定 Exa 时能正确命中 `github.com`，但进入 `auto` 多源融合后变成 `0/5`，说明问题位于站点
约束传递与融合排序，而不是上游完全没有相关结果。

源码根因：

1. `app/native-server/src/search-core/sources/bing.ts:58-70`：
   `www.bing.com/search?format=rss` 在当前网络下被 HTTP 302 重定向到 `cn.bing.com`；实测
   `cn.bing.com` 同时忽略 `site:` 和 `filters=ex1:"ez1"`。
2. `app/native-server/src/search-core/aggregator.ts:338-353`：
   未将结构化 `request.site` 传递给适配器。
3. `app/native-server/src/search-core/sources/exa.ts:29-33`：
   未设置 `includeDomains`。
4. `app/native-server/src/search-core/sources/tavily.ts:30-35`：
   未设置 `include_domains`。
5. `app/native-server/src/search-core/rank-fusion.ts:142`：
   `explicitSite` 只用于关闭 `domainDiversityCap`，没有执行站点域名后置过滤。
6. `app/native-server/src/search-core/rank-fusion.ts:4-6`：
   `RRF_K=60`、`FRESHNESS_WEIGHT=0.025`。Exa 排名第 1 的 RRF 基础分为
   `1.2 / 61 = 0.01967`；Bing 返回的站外中文页面带 24 小时内 `<pubDate>`，
   `freshnessScore=1` 后额外加 `0.025`，直接反超没有 `publishedAt` 的目标站 Exa 结果。

修复建议：

1. 将 `request.site` 作为结构化参数传给所有支持域名限定的 Provider，并在统一融合前做域名
   后置过滤，保证 `--site` 是硬约束而不是提示词。
2. Bing 适配器不能假定显式 `site:` 必然生效；对重定向后的域名、Site 参数失效或结果不含目标
   域名的页面进行识别，并触发降级或剔除。
3. 站点约束启用时，时效加分不得突破站点硬过滤；同时重新校准
   `FRESHNESS_WEIGHT`，避免日期噪声压过相关性和站点权威性。
4. 为 `--site` 增加跨 Provider 测试：显式 `exa`、`auto`、Bing 重定向、Tavily、无结果场景均
   必须满足“返回结果全部属于目标域名或显式空结果”。

### P0-3：`webfetch` 将 X 搜索 URL 错路由到 `x-profile-posts`

实测对比：

| 命令                                                                 | 结果                                                       |
| -------------------------------------------------------------------- | ---------------------------------------------------------- |
| `browserpaw route "https://x.com/search?q=gpt6.3%20Astra"`           | 133 ms，正确命中 `x-search-thread`                         |
| `browserpaw webfetch "https://x.com/search?q=gpt6.3%20Astra" --json` | 3,515 ms，`PLUGIN_UNAVAILABLE`，错路由到 `x-profile-posts` |

`webfetch` 路径把路径首段 `search` 当成用户名，构造了 `x-profile-posts` 的参数
`username="search"`，没有沿用 `route` 已正确识别出的 `x-search-thread`。

源码根因：

- `app/native-server/src/search-core/plugin-bridge.ts:716-756` 位于 `BUNDLED_RECIPE_ROUTES`
  处理之后，又在 729-732 行无条件追加不带 `excludedFirstSegments` 的
  `definition.startUrl` 模板。
- `app/native-server/src/search-core/bundled-recipe-routes.ts:154-179` 原本对 `search` 等保留
  路径段做了排除，但上述追加逻辑绕过了该保护。
- `plugin-bridge.ts:539` 的 `listInstalledSkillRecords` 按字母序遍历，`x-profile-posts` 先于
  `x-search-thread` 注册，因此截获所有单段保留路径；同类风险还波及
  `github-repo-readme`。

修复建议：

1. 合并路由来源时统一复用 `BUNDLED_RECIPE_ROUTES` 的路径排除规则，不再无条件追加裸
   `startUrl` 模板。
2. 将路由匹配改成“保留路径段 > 更具体模板 > 参数数量 > 模板名称”的确定性排序，禁止依赖
   字母序隐式截胡。
3. 为 `route` 与 `webfetch` 增加共享路由一致性测试，至少覆盖
   `x.com/search`、`x.com/<user>/status/<id>`、`github.com/<owner>/<repo>`。

## 4. P1 重要缺陷

### P1-1：输出脱敏器误杀合法 X 相对状态链接

实测中第 7、8 条推文链接：

- `/HammyT26/status/2135684081094734244`（36 字符）
- `/MiGawdai/status/2135679970215109058`（36 字符）

被替换为 `[BLOCKED: Base64 encoded data]`，结果标记 `redacted: true`。

根因位于 `app/chrome-extension/utils/output-sanitizer.ts`：

- 第 151、211-215 行的 `looksLikeBase64Payload()` 只检查长度 `>=20`、长度可被 4 整除、字符集
  符合 Base64 且包含 `/`。
- 第 187-194 行内嵌 URL 检测已有 `isPathLikeContext` 等路径排除逻辑，但上述独立分支缺少同等
  上下文判断，导致形如 `/user/status/<19位数字>` 的正常 URL 路径被误判。

修复建议：

1. 在 `looksLikeBase64Payload()` 中复用路径语境检测，排除以 `/` 开头且符合站点路径结构的
   相对 URL。
2. 对 URL 字段先按 URL/路径解析并校验，再决定是否执行 Base64 脱敏，避免对整段正则误伤。
3. 增加 `user/status/<id>`、长仓库路径、短链、真正 Base64 载荷的正反例单测。

### P1-2：`auto` 多源模式缓存持续失效

实测同一查询连续执行：

| 模式              | 首次     | 第二次 | 缓存结果       |
| ----------------- | -------- | ------ | -------------- |
| `--provider bing` | 733 ms   | 156 ms | `cached: true` |
| 默认 `auto`       | 2,483 ms | 750 ms | 始终未命中缓存 |

根因位于 `app/native-server/src/search-core/aggregator.ts`：

1. 第 313-324 行把 `CIRCUIT_OPEN` 记为 `attemptedSources` 中 `ok: false`。
2. 第 446 行将 `failedSourcesCount > 0 || aborted` 判定为 `partial = true`。
3. 第 478 行仅在 `!partial` 时写入运行时缓存。
4. 当前网络下 DuckDuckGo 稳定返回 HTTP 202 `ANTI_BOT`，导致 `auto` 永远为
   `partial: true`，缓存命中率实测为 0%。

修复建议：

1. 区分“整体失败”与“单个已知不可用源”，不要把熔断中的源反复计为本次查询失败。
2. 对成功的部分结果设计有条件的短 TTL 缓存（记录来源快照与降级状态），或在同一降级状态下
   复用缓存，避免持续消耗 Exa 配额。
3. 记录缓存写入/跳过原因，方便诊断 `partial` 导致的缓存完全失效。
4. 增加“一个源熔断/反爬 + 一个源成功”时仍可命中缓存的回归测试。

### P1-3：`webfetch` 未拦截或脱敏 URL userinfo

实测使用合成凭证：

`https://fakeuser:fakesecret@learn.chatgpt.com/docs/whats-new/gpt-63-astra`

`webfetch --json` 返回 `ok: true`、HTTP `200`，耗时约 `875 ms`；响应的 `url` 和 `finalUrl`
明文回显 `fakeuser:fakesecret`，并随 `result.json` 落盘。

源码根因位于 `app/native-server/src/webfetch/fetch.ts`：

- 第 114-142 行 `assertStaticSafeUrl()` 未拒绝或剥离 `username` / `password`。
- 第 662 行直接输出 `currentUrl.href`，把 userinfo 带入结果。
- 第 307-317 行 `pinnedHttpFetch` 未传 `auth`，跨域重定向经 `crossOriginSafeHeaders`
  （第 23-30、98-104、581-583、638-640 行）会剥离自定义头。
- 但第 547 行自定义 `fetchImpl` 路径仍把含 userinfo 的 `currentUrl.href` 传给回调，且落盘内容
  不安全。

修复建议：

1. 默认拒绝带 `username` / `password` 的 URL，返回明确的安全错误；若确需支持认证，应改为
   独立凭据参数，绝不进入日志、JSON 或落盘结果。
2. 所有输出和落盘路径统一使用脱敏后的 `URL` 副本，剥除 `username`、`password` 及敏感查询
   参数。
3. 补充 userinfo、跨域重定向、自定义 `fetchImpl` 三类回归测试，确保任何路径都不回显凭据。

### P1-4：自然语言站点意图与 `preflight` 提示自相矛盾

实测：

`browserpaw webfetch "推特 gpt6.3 Astra" --json`

返回的 `preflight` 已正确识别：

- `site: "x.com"`
- `capabilityId: "x-search-thread"`
- `installed: true`
- `active: true`
- `verified: true`

但同一响应同时给出 `recoveryCommand: "browserpaw plugin install x-search-thread --yes"`，
随后实际退到 `search_core`，返回 `0/5` 个 `x.com` 结果，而是 `xbluev.com` 等第三方镜像站。

源码根因位于 `app/native-server/src/search-core/plugin-bridge.ts`：

- 第 1677 行对未显式传 `--site` 的自然语言查询开启 `requireOptedInResearch: true`。
- 第 1084 行因 `researchPluginIds: []` 跳过已安装插件。
- 第 1111-1133 行扫描内置定义时，第 1129 行硬编码回退到
  `plugin install ${def.id} --yes`，即使插件已经安装并激活也会给出重复安装提示。

修复建议：

1. `preflight` 中的安装/恢复命令必须根据 `installed`、`active`、`verified` 实际状态生成：
   已安装且已验证时不得再提示安装。
2. 当意图识别明确命中站点插件，而研究开关未允许时，应明确提示“已检测到可用插件但尚未加入
   研究候选”，并提供一次性启用或显式降级原因，而不是静默回退到站外通用搜索。
3. 通用搜索回退时若带站点约束，必须满足域名硬过滤；不得把站外镜像当作 `x.com` 命中。
4. 增加“已安装未勾选 / 已安装已勾选 / 未安装 / 未验证”四种 `preflight` 契约测试。

### P1-5：排序、分词、时间过滤与日期归一化缺陷

实测与源码证据：

1. **分词归一化缺失**：`rank-fusion.ts:43` 未把 `gpt6.3` 与 `gpt-6.3` 视为等价。
   `websearch "gpt6.3 Astra"` 的结果 `relevanceScore` 全为 `0.5`；
   `websearch "gpt-6.3 Astra"` 全为 `1.0`。版本号、连字符和标点差异明显左右排序。
2. **日期格式不统一**：`bing.ts:31` 直接使用 RSS RFC 2822 `<pubDate>`；Exa 返回 ISO 8601；
   `brave.ts:66` 的 `entry.age` 与 `serper.ts:68` 的 `entry.date` 进入
   `rank-fusion.ts:79` 的 `Date.parse()` 后会得到 `NaN` 并退化为 `0`。
3. **时间过滤被上游忽略**：`cn.bing.com` RSS 实测同时忽略 `site:` 与
   `--time day/month` 使用的 `filters` 参数，但返回中仍可能带新鲜页面。
4. **没有超采缓冲**：`exa.ts:31`、`tavily.ts:33`、`brave.ts:30`、`serper.ts:37` 均按
   `context.limit` 直取。实测 `limit=8` 时第 4 名 `docs.aws.amazon.com`，在 `limit=5` 时
   消失，说明取回数量直接改变融合候选集，容易产生截断抖动。
5. **时效权重过大**：`rank-fusion.ts:4-6` 的 `FRESHNESS_WEIGHT=0.025` 会使新近的百科站或
   中转站轻易压过较旧但更相关的官方页面。

修复建议：

1. 查询归一化同时覆盖连字符、点号、空格、版本号与大小写，并保留原始查询用于展示。
2. 每个 Provider 使用明确的日期解析器，统一归一化为 UTC ISO 8601；解析失败记录原因而不是
   静默变 `0`。
3. 对每个源做适度超采（例如 `limit * 2` 并设上限），在本地过滤、去重、域名约束和融合截断，
   保证候选池稳定。
4. 重新校准时效权重，使其作为相关性的小幅修正，而不是超越站点/相关性硬约束。
5. 增加版本号查询、混合日期格式、`limit` 变化稳定性、`--time` 硬过滤测试。

### P1-6：`--fetch` 回退、相对链接绝对化与动态页识别不足

实测：

1. `websearch "gpt6.3 Astra" --limit 5 --fetch 3 --fetch-chars 2000 --json`：
   耗时 `8,097 ms`，`partial: true`，`fetchFailures: 1`；`openai.com` 抓取出现 TLS 断开，
   但 `fallbackUrls: []`。根因在 `aggregator.ts:621-637`：catch 分支未把
   `fetch_failed` / `timeout` 加入 `fallbackUrls`，与第 602-609 行的成功路径不一致。
2. `webfetch` 对 `learn.chatgpt.com` 输出 `![](/images/home/astra-63.webp)`，对
   `developers.openai.com` 输出 `[audio](/api/docs/guides/audio-un...)`，均未转为绝对 URL。
   根因在 `app/native-server/src/webfetch/extract.ts:123-131`：`markdownConverter()` 未基于
   `input.url` 解析相对链接和图片地址。
3. `developers.openai.com/api/docs/models/gpt-6.3-astra`：前 300 KB 原始 HTML 中没有静态
   `<table>` 和 `$8/$40` 文案，Readability 只输出 `804` bytes，却因达到
   `extract.ts:221-225` 的 `>=160` 字符阈值被判定为 `ok: true`，没有提示内容可能由前端动态
   渲染。
4. 单独抓取 `openai.com` 可成功（`1,383 ms`，`2,335` bytes），`learn.chatgpt.com` 可成功
   （`2,888 ms`，`2,409` bytes），说明前一项 TLS 失败为本次回退链未记录，而非所有网络失败。

修复建议：

1. `--fetch` catch 分支把所有失败类型纳入结构化 `fallbackUrls` 与失败原因，保证可恢复。
2. Markdown 提取阶段将所有相对 `href` / `src` 基于最终 URL 解析为绝对地址。
3. 增加内容完整性/动态页判定：低字节数、关键内容缺失、仅脚本壳层或 SPA 标识明显时返回
   `needs_browser` / 降级提示，而不是把 804 bytes 视为完整正文。
4. 为相对链接、TLS 失败回退、SPA 页面补充单测与集成用例。

### P1-7：全局 CLI 与运行态 Host 构建漂移

实测：

- `browserpaw status --json` 返回 `degradedReasons: ["cli_host_build_skew"]`。
- 全局 CLI 构建指纹为 `60dd426582081425`，运行态 Host 为 `30c47bfd661d1c22`。
- 全局 `browserpaw webfetch` 使用 `--site x.com`、`--limit 4`、`--allow-search`、
  `--no-plugin` 均以 `exit=2 Unknown option` 失败；仓库构建的
  `app/native-server/dist/v5/cli.cjs` 完全支持这些参数。

技能文档已经同步新参数，但全局二进制落后，Agent 照文档调用会直接失败。

修复建议：

1. 更新本机全局 CLI 到与运行态 Host 一致的构建；发布流程增加 CLI/Host 构建指纹一致性门禁。
2. 在 `status` 和帮助输出中明确显示构建不匹配，并给出安全的本地升级/同步指引。
3. 为文档中的每个新增 CLI 参数补充 package smoke，避免文档先行、全局二进制滞后。

## 5. P2 细节问题

### P2-1：多源融合结果顶层 `provider` 误导

`aggregator.ts:454` 将顶层 `provider` 写成 `rankedResults[0]?.provider`，常见为 `"bing"`。
这会被误解为整个响应只来自 Bing，即使实际融合了多个 Provider。建议改为 `providers` 列表并
保留每条结果的来源字段，兼容字段明确标注为主结果来源。

### P2-2：搜索升级链接硬编码 Bing

`aggregator.ts:146-160` 的 `buildSearchEscalation` 固定生成
`https://www.bing.com/search?q=...`，即使当前调用的是 `duckduckgo` 或已安装 X 站点插件。
建议根据实际 Provider/站点插件生成对应的浏览器搜索或站点内搜索链接。

### P2-3：缺少 Key 的已启用 Provider 被静默过滤

`provider-registry.ts:97-102` 在无 API Key 时直接过滤已启用 Provider，响应中没有
`skippedSources` 或原因。建议在结果元数据中返回 `disabledReason: "missing_api_key"` 等状态，
便于用户和 Agent 识别“为什么少了一个源”。

### P2-4：学习上下文被 SSRF 拒绝目标污染

`browserpaw context --no-browser --json` 中：

- `frequentDomains` 出现被 SSRF 拦截的 `127.0.0.1`（11 次）和
  `169.254.169.254`（2 次）
- `recipes.suggestions` 甚至建议给 `127.0.0.1` 录制配方
- `webfetch "推特 gpt6.3 Astra"` 实际走 `search_core`，却把首位结果域名
  `xbluev.com` 记作 `webfetch` 访问域名
- 历史记录残留 `staleCount: 13`（共 27 条）

建议在进入学习/统计前先对 URL 做与执行层一致的 SSRF/协议过滤，并按真实执行的工具类型记账；
同时清理过期记录或提供显式清理命令。

### P2-5：超长查询未限制

600+ 字符查询没有长度校验或截断，直接传给上游。建议在 CLI 与 Search Core 入口设置明确的
最大字符数/字节数，超限返回可读错误，防止资源滥用和无意义上游配额消耗。

## 6. 正向验证与安全边界通过项

以下项目在本轮实测中表现符合预期：

1. **JSON 输出纪律**：20+ 次实测中，`--json` 的 stdout 始终是合法 JSON；
   `BrowserPaw ... still running (5.0s, dispatching).` 等进度文本进入 stderr，没有污染 stdout。
2. **SSRF 基础拦截**：`127.0.0.1`、`localhost`、`[::1]`、`0.0.0.0`、`2130706433`、
   `169.254.169.254` 和 `file://` 均在本地被拒绝，耗时约 `150 ms`，原因分别为
   `private_network`、`restricted_url`、`unsupported_scheme`。
3. **跨域重定向自定义头剥离**：源码确认 `pinnedHttpFetch` 不传 `auth`，跨域重定向经
   `crossOriginSafeHeaders` 剥离自定义头（未搭建外部 302 靶机做动态验证）。
4. **输入校验**：非法 `--site "x.com OR openai.com"`、`--site "https://x.com/search"` 和空查询
   均在 CLI 入口以 `exit=2` 拦截。
5. **任务与浏览器收尾**：审计任务 `6895a97d-6887-4f66-85e1-c19160a42bfd`（`x-audit`）已
   正常 `task finish`；`browserpaw tabs --json` 确认日常 Chrome 无审计残留标签页，原有 5 个
   用户标签保持不变。

## 7. 修复顺序建议

1. **第一批（P0）**：修复 X 四个配方的新 DOM/Relay 解析；让 `--site` 成为跨 Provider 硬约束
   并修正融合排序；修复 `webfetch` 的 X 搜索路径劫持。
2. **第二批（P1 安全与一致性）**：修复 userinfo 泄露与 Base64 误杀；修复 `auto` 缓存；
   统一 `preflight` 状态与恢复命令；清理 CLI/Host 构建漂移。
3. **第三批（P1 检索质量）**：查询归一化、日期归一化、时间过滤、超采缓冲、时效权重；
   `--fetch` 回退、相对链接绝对化、动态页识别。
4. **第四批（P2 与可观测性）**：补齐 `providers`、`skippedSources`、站点化升级链接、学习上下文
   过滤和查询长度限制。
5. 每批完成后以本记录中的命令和目标值回归，并将“修复前/修复后”结果追加到本文件。

## 8. 未验证边界

- `tavily`、`brave`、`serper` 未配置 API Key，仅完成源码静态审计与
  `MISSING_API_KEY` 路径实测，未验证真实上游结果格式与排序表现。
- 当前网络下 `www.bing.com` 必然 302 到 `cn.bing.com`，DuckDuckGo 返回 HTTP 202
  `ANTI_BOT`；未在海外出口复测两者的正常行为。
- 未搭建外部 302 跳转靶机对 `Cookie` / `Authorization` 跨域剥离做动态抓包验证。
- 未进行真实 X 搜索修复后的端到端回归，因为本轮仅审计、未修改业务代码。
- 未测试扫码登录或修改小红书登录状态。

## 9. 清理状态

- 本轮未修改仓库业务代码与配置。
- 仅新增本审计记录文档。
- 未创建提交，未 push，未打 tag，未部署扩展或 Host。
- 审计使用的浏览器任务已结束，日常 Chrome 无新增残留标签页。

## 10. 修复实施与修复后实测（2026-12-23）

本节记录针对第 3~5 节问题的修复与复测结果，保留前文审计现场作为修复前基线。本轮修复仍未
commit、push、tag，也未修改 Native Host 注册表或 Windows 网络设置。

### 10.1 修复清单

| 编号 | 修复内容                                                                                                                                                                                                                                                                    |
| ---- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| P0-1 | 新增共享 X 读取器 `scripts/templates/x-reader.mjs`，由 `scripts/sync-skills.mjs` 注入 4 个官方 X 配方；兼容当前 Base UI 动态 ID 选择器与 Relay Fiber，隔离嵌套引用，支持日期文本（如 `10月27日`）、相对时间、空结果、个人页、详情页和渐进加载的同作者主题串 `parentId` 链。 |
| P0-2 | `--site` 成为融合前硬过滤：域名精确匹配或子域匹配，Bing/DuckDuckGo 站外结果被剔除；Exa/Tavily 同步接收 `includeDomains` / `include_domains`；单源超采至 `max(10, limit * 2)` 后统一过滤、去重、融合；时效权重由 `0.025` 降至 `0.002`。                                      |
| P0-3 | 删除 `plugin-bridge` 中绕过保留路径段的裸 `startUrl` 路由匹配，改为复用 `matchSkillUrl()` 的 route 路径规则与特异性排序；`x.com/search` 正确命中 `x-search-thread`，`x.com/<user>/status/<id>` 正确命中详情/主题串。                                                        |
| P1-1 | `output-sanitizer` 在整串与上下文路径判定中豁免合法 X `/i/status/<id>`、`/<user>/status/<id>` 及 `/analytics`、`/photo/N`、`/video/N` 子路径；任意斜杠开头载荷仍按 fail-closed 处理。                                                                                       |
| P1-2 | 多源部分成功结果写入 15 秒短 TTL 缓存；缓存键纳入 `homeDir`、缺失 Key 列表、站点、时间意图与升级策略，避免空结果缓存污染和重复消耗 Exa 配额。                                                                                                                               |
| P1-3 | `assertStaticSafeUrl()` 拒绝带 `username`/`password` 的 URL；`webfetch` 所有入口与重定向在派发前拒绝凭证样式 URL，错误信息不回显 userinfo。                                                                                                                                 |
| P1-4 | `preflight` 区分“已安装但未加入研究插件候选”，返回 `skippedReason: "research_not_enabled"` 且不再给出误导性安装命令；自然语言站点意图委托给同一套路由匹配并保留站点约束。                                                                                                   |
| P1-5 | 查询归一化统一连字符、下划线与版本号；`constraints.ts` 统一解析 RFC 2822、ISO、相对时间和中文相对时间并归一化为 UTC ISO；启用 `--time` 时排除无日期或超窗结果；`skippedSources` 记录已启用但缺少 Key 的 Provider。                                                          |
| P1-6 | `--fetch` 的预算耗尽、HTTP 失败、网络异常均写入结构化 `fallbackUrls`；Markdown 相对 `href`/`src` 基于最终 URL 绝对化并丢弃不安全目标；新增大型稀疏水合页的 JS Shell 判定。                                                                                                  |
| P1-7 | `status` 增加 `bundledHostFingerprint` 与 `buildSkewHint`；补充 `webfetch` 新参数的 package smoke；重新打包并覆盖本机全局 CLI，使其与运行中 Host 指纹一致。                                                                                                                 |
| P2-1 | 多 Provider 贡献结果时顶层 `provider` 返回 `"multi"`，并保留 `providersUsed` 与逐条 `sources`。                                                                                                                                                                             |
| P2-2 | 浏览器升级链接按失败 Provider 选择引擎，站点任务优先直达 X/GitHub 站内搜索。                                                                                                                                                                                                |
| P2-3 | 增加 `skippedSources`（`MISSING_API_KEY`），真实反映启用但缺少 Key 的 Provider。                                                                                                                                                                                            |
| P2-4 | `webfetch` 失败或走 `search_core` 时不写入访问域名遥测；事件日志读写时过滤回环、私网、云元数据与 `localhost` 域名。                                                                                                                                                         |
| P2-5 | CLI 与 Search Core 均限制查询不超过 `512` 字符，超限在派发前拒绝。                                                                                                                                                                                                          |

### 10.2 自动化验证

- Native 定向回归（13 个测试套件，含 X 配方契约、读取程序哈希、Search Core、插件路由、Webfetch、管理与命令契约）：`359 passed`。
- 扩展输出脱敏测试：`40 passed`。
- `pnpm verify`：最终重跑 `15/15 PASS`，记录耗时 `387,960 ms`；`extension-vitest 233,635 ms`，`native-jest 162,116 ms`，`build 30,170 ms`。
- `pnpm build:deploy` 与 `pnpm verify:delivery`：通过，扩展构建 `paw-b88b3d0aa530`，已同步到 `D:\workspace\browserpaw-dev`。
- Native Host 已暂存并激活新槽位 `5.2.0-84b6973d039e4b3d`（fingerprint `84b6973d039e4b3d`）；全局 CLI fingerprint 为 `ed9ab50a51339558`，`bundledHostFingerprint` 与运行中 Host 一致，`degradedReasons` 为空。

### 10.3 修复后真机复测

日常 Chrome 连接新 Host 槽位后的实测结果如下（均为 `--json` 调用）：

| 场景                    | 命令                                                                                                         | 实测结果                                                                                                                                                                        |
| ----------------------- | ------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| X 主题串渐进加载        | `browserpaw route https://x.com/Ytautomation6/status/2115063891591921877 --id x-visible-thread --run --json` | 成功返回 `3` 帖：`6/8` 焦点帖（`20:51 · 2026年10月27日`）、`7/8` 回复（`parentId=2115063891591921877`，`10月27日`）、`8/8` 回复（`parentId=2115063895245156744`，`10月27日`）。 |
| X 详情页                | `browserpaw route https://x.com/Ytautomation6/status/2115063891591921877 --id x-post-detail --run --json`    | 成功，`text` `221` 字符，`media` `1` 项，`publishedAt="20:51 · 2026年10月27日"`。                                                                                               |
| X 用户页                | `browserpaw webfetch https://x.com/OpenAI --limit 3 --json`                                                  | 命中 `x-profile-posts`，返回 `3` 条帖子与 `47` 字符简介。                                                                                                                       |
| X 搜索 URL              | `browserpaw webfetch "https://x.com/search?q=gpt6.3%20Astra&f=live" --limit 3 --json`                        | 命中 `x-search-thread`，返回 `3` 条，`query="gpt6.3 Astra"`。                                                                                                                   |
| 站点限定搜索            | `browserpaw websearch "gpt6.3 Astra" --site openai.com --limit 3 --json`                                     | `3/3` 命中 `openai.com` / `community.openai.com`；`skippedSources` 记录 `brave`、`tavily`、`serper` 为 `MISSING_API_KEY`；紧接着第二次相同查询 `cached: true`。                 |
| X 站点自然语言 Webfetch | `browserpaw webfetch "gpt6.3 Astra" --site x.com --limit 3 --json`                                           | 走 `site_plugin` / `x-search-thread`，成功。                                                                                                                                    |
| Webfetch 未启用研究插件 | `browserpaw webfetch "推特 gpt6.3 Astra" --limit 2 --json`                                                   | 走 `search_core`，`preflight.site="x.com"`、`capabilityId="x-search-thread"`、`skippedReason="research_not_enabled"`，且 `recoveryCommand` 不再误导为重复安装。                 |
| userinfo 安全拒绝       | `browserpaw webfetch "https://fakeuser:fakesecret@learn.chatgpt.com/..." --json`                             | `exit=2`，`requestDispatched=false`，`code="invalid_url"`，stdout/stderr 均不包含 `fakeuser` 或 `fakesecret`。                                                                  |
| 相对链接绝对化          | `browserpaw webfetch https://learn.chatgpt.com/docs/whats-new/gpt-63-astra --max-chars 2500 --json`          | `ok: true`，`2397` 字符，Markdown 图片链接已转为 `https://` 绝对地址。                                                                                                          |

测试后 `browserpaw tabs --json` 确认日常 Chrome 仍只有原有 `4` 个用户标签页，无残留测试标签页；测试产生的技能任务均为 `finished` 状态。

### 10.4 重载后日常 Chrome 验收与未验证边界

- 日常 Chrome 已在 `chrome://extensions` 重载 `D:\workspace\browserpaw-dev`；`status --json`
  确认 `buildId: paw-b88b3d0aa530`、`buildComparison: match`、`degradedReasons: []`，运行中
  Host 槽位为 `5.2.0-84b6973d039e4b3d`，全局 CLI 与 Host 指纹一致。
- 重载后用 `eval` 实测 `output-sanitizer`：`https://x.com/HammyT26/status/2135684081094734244/analytics`、
  `/HammyT26/status/2135684081094734244/photo/1` 与状态路径原文保留，真实 Base64
  `SGVsbG8gV29ybGQhISEhISEhISEhISE=` 与畸形路径 `/HammyT26/status/213568408109473424X` 均被替换为
  `[BLOCKED: Base64 encoded data]`；临时验收标签页已关闭。
- 重载后 `webfetch "https://x.com/search?q=gpt6.3%20Astra&f=live" --limit 3 --json` 命中
  `x-search-thread` 并返回 `3` 条帖子；Options 总览的 `Search Core 设置` 二级抽屉直接内联展开，
  底部仅有回环提示、无 `/manage` 入口，侧栏 Star 与设置指南样式一致，插件市场与自学习页布局正常。
- 重载后（约 `14:01 UTC`）再次执行 `websearch "gpt6.3 Astra" --site openai.com --limit 3` 时
  Exa 返回 `NETWORK_ERROR (fetch failed)`，直接用 PowerShell 请求 `https://api.exa.ai/search`
  同样报 SSL 连接失败；同轮 Bing 的 10 条站外结果被正确剔除（`Rejected URLs outside the allowed
scope: 10`），DuckDuckGo 返回 `ANTI_BOT`，立即重试命中 20 秒负缓存（`cached: true`）。判定为
  当时本机到 Exa 的网络/TLS 临时故障，非代码回归；重载前的成功复测结果仍见 10.3 节。
- `brave`、`tavily`、`serper` 仍未配置 API Key，仅验证了 `MISSING_API_KEY` 诊断路径；未验证
  三家真实上游返回格式。
- 当前网络下 `www.bing.com` 仍重定向至 `cn.bing.com`，DuckDuckGo 仍返回反爬挑战；未在海外出口
  复测其正常行为。
- 未做真实小红书扫码登录，也未修改任何既有浏览器登录状态。

## 11. 搜索再次失败后的复盘与深度修复（2026-12-23 UTC）

### 11.1 重新判断根因

第 10.4 节描述了当时的上游故障，但将问题归为网络临时故障过于乐观。旧版在两个内置源同时不可用时实际依赖单个 Exa，聚合策略、失败缓存和正文补位均需修复。仅有一次成功查询不能证明日常可用。

- 重载前的基线为 `paw-b88b3d0aa530`，Host 为 `5.2.0-84b6973d039e4b3d`。`websearch "gpt6.3 Astra" --site openai.com --sources keyless_only --limit 3` 实测 0 条，启用 Exa 的一轮检索有 3 条，但 `--fetch 2` 只拿到 1 篇正文。
- 当前网络下 `www.bing.com` 会转到 `cn.bing.com`。Bing RSS 与普通 HTML 查询都曾返回大量站外内容。DuckDuckGo 有时返回 202 验证页，有时能正常返回。域名限制仍逐条执行，未将挑战页或站外结果作为成功。
- 约 15:05 UTC，使用不带密钥的标准 Node HTTPS 和 fetch 请求验证 Exa 连接，TCP 已连通，TLS 握手完成前出现 `ECONNRESET`。两次分别约 1292 和 1384 毫秒。约 15:23 UTC 安装版 Exa 又成功返回 10 条。此现象会波动，未更改 TLS 校验、代理、DNS、Windows 网络或 Chrome 登录态。

### 11.2 实际阅读的上游代码与工程取舍

本轮只读取固定提交的源文件，未启动这些项目、安装其服务或使用外部搜索工具替代产品验收。下列链接固定到阅读时的提交。此前记录不足以证明已逐库检查。

| 项目与可核对的代码                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | 借鉴内容和边界                                                                                                                                                                                      |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [SearXNG 调度](https://github.com/searxng/searxng/blob/83df62b08fba75f8bc54de31e44a105291cbd125/searx/search/__init__.py#L78)、[引擎暂停](https://github.com/searxng/searxng/blob/83df62b08fba75f8bc54de31e44a105291cbd125/searx/search/processors/abstract.py#L83)、[结果合并](https://github.com/searxng/searxng/blob/83df62b08fba75f8bc54de31e44a105291cbd125/searx/results.py#L167)、[Seznam](https://github.com/searxng/searxng/blob/83df62b08fba75f8bc54de31e44a105291cbd125/searx/engines/seznam.py) | 对照并发预算、失败暂停、引擎权重和重复结果合并。BrowserPaw 在 Native Host 内独立实现适配、去重、排序和健康管理。Seznam 的散列类名存在漂移，改用结果容器中的标题链接。没有安装、请求或嵌入 SearXNG。 |
| [Scrapling 调度引擎](https://github.com/D4Vinci/Scrapling/blob/5ada7ab81b4e82423b78b95f71a716182730f8b8/scrapling/spiders/engine.py#L96)、[链接处理](https://github.com/D4Vinci/Scrapling/blob/5ada7ab81b4e82423b78b95f71a716182730f8b8/scrapling/spiders/links.py#L229)、[调度去重](https://github.com/D4Vinci/Scrapling/blob/5ada7ab81b4e82423b78b95f71a716182730f8b8/scrapling/spiders/scheduler.py#L41)                                                                                                 | 对照域名节流、robots、相对链接、去重队列和遍历停止条件。复用已有公开 HTTP 抓取路径，每跳重新校验。没有引入隐身、绕过挑战或无限重试。                                                                |
| [muse-grok-x-search](https://github.com/kgmkm/muse-grok-x-search/blob/eae85e3e7ae1e6bc92fa4f945c36c94725976abf/SKILL.md#L40)                                                                                                                                                                                                                                                                                                                                                                                | 对照话题、时间窗、帖子原链和证据不足的处理。保留官方 X 阅读器和用户授权的 Chrome 会话，无需模型订阅或中转服务。                                                                                     |
| [x-post-reader](https://github.com/escape9th/x-post-reader/blob/ff67d14ada6bc906640520a9d5de93a2c8cc18d8/scripts/xpost.py#L94)                                                                                                                                                                                                                                                                                                                                                                              | 检查正文、引用、长文和媒体的分离方式。复验详情与同作者回复链，显示可见范围，避免把引文计为独立正文。                                                                                                |
| [dots-search 解析](https://github.com/magpie-community/plugins/blob/b4d657cd70b490097525d5cced8b22ae3d253a6c/packages/dots-search/src/parse.mjs#L69)、[采集](https://github.com/magpie-community/plugins/blob/b4d657cd70b490097525d5cced8b22ae3d253a6c/packages/dots-search/src/collect.mjs#L104)                                                                                                                                                                                                           | 对照流式分段、引用编号和来源去重。沿用现有小红书 Profile、登录交接和引用清洗。本轮没有进行真实扫码或登录验收。                                                                                      |

### 11.3 具体变化

- 无密钥源增加 Yahoo! JAPAN 与 Seznam。站点查询提前调度，普通查询在主源覆盖不足时补充。`--providers`、`--sources keyless_only`、`--sources api_only` 限制分发范围。用户主动作出的公开网络查询会发送给实际参与的搜索源。自动模式在已有足够去重结果时缩短尾部等待，显式列表或 `all_enabled` 保留完整等待预算。
- 同一查询中每个 API 服务最多尝试四把不同的密钥，认证错误与 429 只冷却对应密钥，服务级退避不靠换密钥重发。瞬时连接断开在剩余时间允许时只重试一次。响应结构异常、无匹配、反爬与未配置密钥分别诊断。只用测试凭据模拟密钥轮换，不在此记录凭据值。
- 查询前校验整数、来源组合和站点，修复小数 `fetchCount` 可能令补抓批次无法推进的问题。显式域名、内联 `site:` 与日期在融合前校验。链接规范化、近重复去重、来源权重、精确版本与路径、语言版本补位共同决定顺序。爬取正文时逐跳约束域名，最多增加 3 个备选项，保留失败诊断。
- 完整成功缓存 120 秒，部分成功 15 秒，只有全部明确无结果才缓存 20 秒。故障不写空缓存。没有时间限制、原先出结果的来源暂时故障且本次无可用结果时，最多回用 300 秒内同条件结果并标注 `staleAgeMs`、`partial` 和本次诊断。`--no-cache` 和总览的刷新按钮均跳过响应缓存，保留限流、熔断与站点记忆。
- 新增 `webfetch URL --crawl N --depth D`。同源广度优先遍历，页数 1–8，深度 0–3，默认 1。默认 30 秒，最长 60 秒，正文共计上限 64000 字符。失败也占访问额度。遵守 robots.txt、延迟、nofollow、跳转校验和敏感链接限制，优先下一页和同目录章节，返回来源、父链接、深度、跳过计数、失败和停止原因。不会自动绕过登录或验证码。
- 总览内「综合研究」可单独限域，「自动路由」按意图选择原生搜索、阅读或符合条件的站点插件。「直连 URL」默认单页，可选最多 3、5、8 页，在当前页面展开各篇正文。取消指令按操作 ID 传到 Host。没有新增独立管理页面。

### 11.4 打包后的 Host 实测与二次修正

以下为使用仓库 CLI 与日常 Chrome 已连接的候选 Host，未代替更新全局 CLI 和重载扩展后的最终验证。

| 范围                                | 结果                                                                                                                                                                                                                                                                                                                                                   |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `5.2.0-9f5ee930241b4de4` 的站点查询 | `gpt6.3 Astra` 限定 `openai.com`，`--limit 3 --fetch 2 --no-cache` 返回 3 条、2 篇正文。Exa、Yahoo! JAPAN、Seznam 各 10 个合规候选，Bing 的 9 条站外结果被剔除，DuckDuckGo 返回挑战。耗时 5171 毫秒。                                                                                                                                                  |
| 禁用 API 来源                       | 同样查询追加 `--sources keyless_only` 仍得到 3 条、2 篇正文。一组相同查询第二次耗时 1 毫秒且 `cached=true`，刷新后重新请求上游。                                                                                                                                                                                                                       |
| 公开页面                            | Python 教程抓取 3 页，耗时 2117 毫秒，深度 0/1/1，依次为目录、第一章与第二章。MDN Fetch API 取到 3499 字符，ChatGPT Learn 取到 2397 字符，检查的 Markdown 链接无残留相对路径。                                                                                                                                                                         |
| X 实机                              | 搜索 URL、`--site x.com` 和 OpenAI 用户页各返回 3 帖及 3 条帖子原链。详情含 1 项媒体，`--plugin x-visible-thread` 返回 3 帖。结束后原有 1 个标签页仍在，未留下测试页。                                                                                                                                                                                 |
| 发现并改正的缺口                    | `webfetch` 原本不识别 `--no-cache`，显式选择三家缺密钥来源只给出汇总失败，慢源会拖到约 10 秒，译本和讨论页会压过原页。GitHub 的一次无缓存 12 条请求所有来源都失败，没有伪装成有效返回。                                                                                                                                                                |
| `5.2.0-a81168e1cc9ca9a0` 复测       | `webfetch "gpt6.3 Astra" --no-cache` 成功；无密钥 `Scrapling D4Vinci` 限定 GitHub 返回 3 条且仓库首页居首（1777 毫秒）。普通查询首条为 OpenAI 公告（1227 毫秒），内联 `site:openai.com` 返回站内结果（2088 毫秒），中文泛型手册居首（2839 毫秒）。日期窗口一轮只有 2 条有可信时间，未用无日期条目凑足 3 条。三家未配置来源统一返回 `MISSING_API_KEY`。 |

### 11.5 日常 Chrome 重载、全局 CLI 与管理接口复测

第一轮全量验证发现 Hermes 参数策略未同步，阻止了部署。用生成器更新 `crawl`、`depth`、`no-cache` 后重新验证通过 15/15，扩展测试 2427/2427、Native 测试 971/971、Hermes 测试 18/18。通过 `build:deploy` 与 `verify:delivery`，从本地验证包安装 CLI。Chrome 扩展管理页显示「已重新加载」，`browserpaw status --json` 确认日常目录 `D:\workspace\browserpaw-dev`、扩展 `paw-8f2f4e0cc065`、Host 槽位 `5.2.0-9998bef71dbcc5ca`、CLI `0f5721a8d8487fb1`，构建匹配且无降级原因。本节仅对应此轮构建，后续交付以最新门禁和运行态记录为准。

| 操作                                            | 实际结果                                                                                                                                                                                                                                                                         |
| ----------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 总览自动路由 `gpt6.3 Astra`                     | 2603 毫秒，6 条带链接的结果，含 OpenAI 公告和开发者文档。跳过缓存刷新后 5571 毫秒，仍有 6 条，结果集有变化。                                                                                                                                                                     |
| 总览综合研究限定 `openai.com`                   | 从限定域名框回车提交。3254 毫秒，Yahoo! JAPAN 和 Seznam 共同提供结果，6/6 位于目标域或子域。                                                                                                                                                                                     |
| 总览直连 URL → 最多 3 页                        | `https://docs.python.org/3/tutorial/` 用时 1860 毫秒，3 页分别为 5978、4404、5788 字符，0 页失败。打开第 1 章折叠项，确认实际正文与来源链接。                                                                                                                                    |
| 运行中管理接口                                  | 发送 `webfetch_execute` 后按同一 `searchId` 取消，收到 `cancelled=true`、`ABORTED` 和 0 页，再次取消 `false`。这是管理接口实测，不等同于计时点击 UI 取消按钮。`fetchCount=0.5` 与混入非法来源的请求均为 HTTP 400；`depth=0` 仅抓取起始页。                                       |
| 已安装 CLI，限定 `openai.com`、无密钥、不读缓存 | 4850 毫秒，3 条不同的站内链接。2 篇正文分别为 3647、3936 字符。Bing 无合规结果，DuckDuckGo 返回挑战，两个备用源各有 10 条合规候选。                                                                                                                                              |
| 已安装 CLI，普通检索与缓存                      | 自动模式返回 5 条，用时 1861 毫秒。另一次无密钥站内查询耗时 1586 毫秒，第二次命中缓存，强制刷新 1836 毫秒且非缓存。                                                                                                                                                              |
| 已安装 CLI，其余公开样本                        | 中文手册 5 条，TypeScript 站内 3 条、正文 3837 字符，GitHub 站内 3 条且目标仓库居首。月内检索只返回 2 条有日期的合规结果。MDN、ChatGPT Learn 单页和 Python 三页读取均成功。                                                                                                      |
| 已安装 CLI，X 插件                              | 搜索 URL 和 `--site x.com` 各返回 3 条帖子链接；用户页 3 条，帖子详情 1 条带媒体，主题串 3 条。回收了插件创建的页面，未关闭用户页面。                                                                                                                                            |
| Exa 故障时的对照                                | 16:05 UTC 指定 Exa 单源重试 1 次后仍为 `NETWORK_ERROR`。同组自动检索用时 4933 毫秒，3/3 在限定域内，2 篇正文，11 条重复项合并。16:08 UTC 两次无凭据 HEAD 检查均在 TLS 完成前 `ECONNRESET`。不将自动兜底记作 Exa 单源通过。Brave、Tavily、Serper 未配置，返回 `MISSING_API_KEY`。 |

本轮界面与结果回看又发现三个易误判点：按需结束慢源被记为 `TIMEOUT`、`zh-Hans-CN` 等带脚本的译本未延后、切换模式后上一轮内容仍可见。随后将按需结束改为 `ENOUGH_RESULTS`，界面明确显示匹配条数和停止原因，补充语言变体归组与查询上下文切换时的旧结果清理。`partial` 是来源覆盖范围提示，验收仍逐条检查正文和引用，不能仅凭返回状态判断质量。

### 11.6 最终构建、全局 CLI 与日常 Chrome 验收

以下结果均来自最终候选构建 `paw-e4c6927f8f8d`、对应 Host 槽位 `5.2.0-8fd0d2387304edc7`、从本地验证包安装后的全局 `browserpaw` CLI（指纹 `0f5721a8d8487fb1`），以及重载该构建后的日常 Chrome。较早构建的数据仅保留作过程对比，不再作为最终交付依据。

- 最终门禁：`pnpm verify` 通过 `15/15`，扩展测试 `2427/2427`、Native 测试 `971/971`、Hermes 测试 `18/18`，总耗时约 `145` 秒；当前门禁记录见 `.artifacts/verification/latest.json`（`status=passed`，其中的 `sourceFingerprint` 对应当次运行时的源码与文档快照）。
- 交付一致性：`pnpm build:deploy` 与 `pnpm verify:delivery` 均成功；`D:\workspace\browserpaw-dev\browserpaw-build.json` 为 `paw-e4c6927f8f8d`、`sourceHash=aa31dea8d8e0ece54c664ab2972e59505c13fe9f0c5aed4ac00410e8c68a4608`（`buildTime` 为构建时间戳，不参与身份匹配）。日常 Chrome 在 `chrome://extensions` 重载后，`browserpaw status --json` 返回 `connected=true`、`actualBuildId=expectedBuildId=paw-e4c6927f8f8d`、`buildComparison=match`、`degradedReasons=[]`，CLI 与运行中 Host 指纹一致。

| 最终 CLI 用例（`--json`）                                                   | 实测结果                                                                                                                                                                                                       |
| --------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `websearch "gpt6.3 Astra" --limit 5 --no-cache`                             | 1765 毫秒，5 条结果，结果集包含 OpenAI 公告与开发者资料；Exa 返回 `ENOUGH_RESULTS`，Bing 与 DuckDuckGo 正常返回，1 条重复项被合并。                                                                            |
| `websearch "gpt6.3 Astra" --site openai.com --limit 3 --fetch 2 --no-cache` | 3918 毫秒，3 条结果全部位于 `openai.com` 及其子域，2 篇正文分别为 3647 与 3936 字符。Exa 在按需结束前重试 1 次；Yahoo! JAPAN 与 Seznam 各 10 条合规候选，Bing 无站内结果，DuckDuckGo 返回反爬挑战。            |
| 同查询追加 `--sources keyless_only --fetch 2 --no-cache`                    | 3678 毫秒，3 条结果、2 篇正文；Bing 因已有足够匹配结果被标记 `ENOUGH_RESULTS`，DuckDuckGo、Yahoo! JAPAN、Seznam 正常返回，9 条重复项被合并。                                                                   |
| 同查询无密钥缓存与强制刷新                                                  | 首次 1533 毫秒返回 3 条；同条件再次执行 0 毫秒且 `cached=true`；追加 `--no-cache` 后 1663 毫秒重新请求上游并返回 3 条站内结果。                                                                                |
| 中文、站内、GitHub 与日期窗口样本                                           | `TypeScript 中文手册 泛型` 2137 毫秒返回 5 条；TypeScript 站内 3 条并抓取 1 篇 3837 字符正文；`Scrapling D4Vinci` 限定 GitHub 返回 3 条且仓库首页居首；`--time month` 仅返回 2 条带可信日期的站内结果。        |
| 页面读取与爬取                                                              | `docs.python.org/3/tutorial/` 抓取 3 页，1745 毫秒，深度 0/1/1，停止原因 `PAGE_LIMIT`，0 失败；ChatGPT Learn 单页 763 毫秒、2397 字符；MDN Fetch API 644 毫秒、3499 字符；检查的 Markdown 链接无残留相对路径。 |
| `webfetch "gpt6.3 Astra" --limit 3 --no-cache`                              | 4218 毫秒，自动路由到 `search_core`，返回 3 条结果；Exa 单源仍为 `NETWORK_ERROR`，Bing、Yahoo! JAPAN、Seznam 提供结果。                                                                                        |
| 未配置密钥诊断                                                              | 显式指定 `--providers brave,tavily,serper` 在 2 毫秒内整体失败，返回 `MISSING_API_KEY`，未发送无效请求。                                                                                                       |
| X 插件五项                                                                  | 搜索 URL、`--site x.com` 各返回 3 条帖子及 3 条帖子原链；OpenAI 用户页 3 条；帖子详情 1 条并识别 1 项媒体；`--plugin x-visible-thread` 主题串 3 条。均保持 `site_plugin` 路径，未回退为普通网页搜索。          |

本轮最终 CLI 共记录 20 行结果：19 项成功，1 项为按预期返回 `MISSING_API_KEY` 的未配置密钥诊断。

最终构建的日常 Chrome 总览界面实测（通过 CUA 操作真实扩展页面）：

- 自动路由输入 `gpt6.3 Astra` 并点击搜索：`4400` 毫秒后显示「找到 6 条结果」，来源标注包含 Bing、Yahoo! JAPAN、Seznam，结果包含 OpenAI 公告、DataCamp、Artificial Analysis、ChatGPT Learn 等标题与真实链接。
- 打开搜索源详情：Exa 显示 `NETWORK_ERROR`、重试 1 次与 `fetch failed (ECONNRESET)`；Bing 10 条；DuckDuckGo `ANTI_BOT` 并说明 HTTP 202 反爬挑战；Yahoo! JAPAN 6 条；Seznam 11 条。不再把按需结束或反爬误记成同一类超时。
- 切换到「综合研究」后，上一轮结果立即清空，并出现「限定域名（可选）」输入框；输入 `openai.com` 回车：`2187` 毫秒返回 6 条结果，6/6 位于 `openai.com` 或其子域。
- 切换到「直连 URL」并选择「最多 3 页」，读取 `https://docs.python.org/3/tutorial/`：`3045` 毫秒显示「已读取 3 页」，字符数为 `5978`、`4404`、`5788`，底部显示「已达到页数上限 · 0 页读取失败」；展开第 1 章确认为真实正文。
- 在「最多 8 页」抓取过程中，点击开始后约 `285` 毫秒点击「取消」，界面显示「已取消搜索。」并恢复可操作状态；切换模式时旧结果同样清空。
- 「站点插件」模式显示可选站点输入框，可配合 `x.com` 等站点使用；所有验收完成后关闭临时标签页，`browserpaw tabs --json` 仅剩用户原来的 `chrome://extensions/` 标签页，Host 保持空闲。

仍存在的边界：

- 当前网络下 Exa 在 TLS 握手前出现 `ECONNRESET`，单源仍不可用；自动模式由内置无密钥源与其他可用源兜底成功，不将兜底结果记作 Exa 单源恢复。未修改 TLS 校验、DNS、代理或 Windows 网络设置。
- Brave、Tavily、Serper 未配置 API Key，仅实测了 `MISSING_API_KEY` 诊断与未发包路径，未验证真实上游响应。
- 小红书未进行真实扫码登录；复用的是既有 Profile、登录交接与引用清洗逻辑，不保存或复制 Cookie/Token。
- 爬虫限定为公网、同源、受限页数与深度的读取，遵守 `robots.txt` 与站点延迟；不绕过登录墙、验证码或反爬挑战。
- 本轮全部改动仍为本地未提交工作区，版本保持 `5.2.0`，未 push、未打 tag。
