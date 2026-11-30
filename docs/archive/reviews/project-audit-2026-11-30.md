# BrowserPaw 全面项目体检审核报告（2026-11-30）

- **审计日期**：`2026-11-30`（Asia/Shanghai）
- **基线提交**：`57a1922eadf42463981576a79a14dd0982bd321a`（`57a1922 fix(browser): harden observation and delivery`，前序提交 `86ce9c4`、`91b09e5`）
- **仓库与分支**：`D:\workspace\mcp-chrome-master\mcp-chrome-master`，`main` 分支（与 `origin/main` 同步，工作树在审计期间保持源码零改动）
- **审计口径**：本轮为只读全面体检与实证汇总，未修改源码、未提交代码、未推送、未触发公开 release 或重写本地扩展部署。

---

## 1. 执行摘要

1. **未发现可直接利用的 P0 安全漏洞**：回环地址仅绑定 `127.0.0.1`、精确 `Host` 校验与 `Origin` 拒绝、32 字节 `timingSafeEqual` Token、Native `allowed_origins` 扩展 ID 绑定、SSRF 逐跳重定向与 `safeLookup`、tar SRI 校验及只读程序哈希白名单等主控制均经源码与测试确认成立。
2. **真正的 P0 风险是“无界页内观察与探测导致的主线程卡顿/超时”**：标准 `observe` 未向页内传递元素硬上限（2,560 字段触发 `executeScript timeout (eval-or-start, 4000ms)`）；文本定位器在嵌套 DOM 上呈 $O(N^2)$；遮挡滚动求解缺乏全局 probe 预算且重复检测；fast guard 对每个顶层 action 重复调用 `body.innerText`。
3. **交互与并发高优先级隐患（P1）集中在“局部成功掩盖全局偏差”**：
   - 观察侧按视口裁剪后多点探测可达即写入安全点，点击侧 `inPageCheckOcclusion` 却只测未裁剪几何中心，导致局部可见控件在 `observe` 后立即报 `target_occluded`；且闸门异常时会 fail-open 降级为合成点击；实测 `edge-slice-btn` 返回 `ok: true` 但实际点击落到 `slice-mask`（`actualTargetOk: false`）。
   - `batch` 存在两类绕过/越界：步骤间发生导航时 `completedSteps` 未显式结构化报告（仅整体报错且 `completedSteps: null`）；并发直连返回 lock 错误（`code: 1`），但通过 `batch` 提交对同一页返回 `code: 0, ok: true` 绕过了入口锁；此外 `syncOwnedPopups` 新收养的弹窗页未进既有锁集合。
   - 交付与门禁存在“验证收据脱节”：`build:deploy` 与 `npm pack` 未强制要求与当前产物摘要一致的 `passed` 验证收据；覆盖分页/超时/尾连字符的核心测试 [`packages/shared/src/version.test.mjs`](../../../packages/shared/src/version.test.mjs)（独立运行 5/5 通过）尚未纳入 `pnpm verify`。
4. **明确不成立或未定论的结论边界（禁止过度推断）**：
   - **Windows CI 失败（Run `46347823706` / Job `141614192404`）仍属环境/时序未定论**：该失败发生于旧构建 `paw-5485781f1c4e` + `Chrome/158.0.8127.88` 的 `submit-form-same-url`；本地 `paw-d40aabae07ca` + `Chrome/154.0.8037.57` 在 `1024x512`、`1024x571`、`1024x640` 共 5 轮复现均点击成功且 `submissionsDelta: 1`，未能复现为确定性中心点遮挡。
   - **全页截图 + 内滚动容器实验未能验证出 `CSS transform` 回归**：实验中两次全页截图均因 `CDP_SEND_TIMEOUT: Page.captureScreenshot no ack within 20000ms` 超时失败；该问题仍属“静态代码确认 + `vitest.setup.ts` 缺失 `chrome.scripting` 导致的测试盲区”，尚缺真实长页实测复现。
   - **`scrollBottomZeroDelta` 静态声称的 `success: true` 未复现**：实测页面底部向下滚动返回 `code: 1, success: false, verification.status: "not_requested"`；静态分析指出的 `BSS:417-432` 问题仅在成功派发滚轮但回查异常或未请求观测时触发。
   - **`exp3` 内部 DOM/布局 API 计数均为 `0`**：原因是测试服务在页面 MAIN 世界插桩 `window.__exp3Counts`，而扩展 `executeScript` 运行于 ISOLATED 世界；因此复杂度结论属于**源码推导**并由端到端耗时的非线性增长与 4,000ms 超时佐证。
   - **变异探针（Mutation Probes）本轮未执行**：四个假设性故障注入探针留作可选后续验证项。

---

## 2. 三项核心决策

| 决策维度 | 结论与排期依据 |
|---|---|
| **先修什么（Immediate Fix）** | 先执行 **P0 队列（4 项）**：为标准 `observe` 增加页内 `maxElements` 硬预算；将文本定位器改为后序可见文本缓存 + 候选/字符上限；为 `occlusion-scroll` 增加全局 probe 预算与坐标记忆化；移除 fast guard 的 `body.innerText` 退化。随后推进 **P1 核心真实性与门禁修复**：统一点击闸门与安全点探测并 fail-closed、修 `edge-slice-btn` 误中、`batch` 锁覆盖与步间文档校验、将 `version.test.mjs` 纳入 `pnpm verify`、让 `deploy`/`pack` 消费验证收据。 |
| **接着开发什么（Next Roadmap）** | 在 P0/P1 收口后进入 **架构拆解与上下文瘦身（P2/P3）**：按“先抽叶子原语、消除反向 barrel import”顺序拆分 [`dom-indexer.ts`](../../../app/chrome-extension/entrypoints/background/tools/browser/dom-indexer.ts)（3,036 行）、[`browser-tasks.ts`](../../../app/native-server/src/browser-tasks.ts)（2,918 行）、[`accessibility-tree-helper.js`](../../../app/chrome-extension/inject-scripts/accessibility-tree-helper.js)（2,318 行）与 [`command-dispatch.ts`](../../../app/native-server/src/command-dispatch.ts)（1,328 行）；优化 Recipe 路由结构化路径/查询评分与阈值；压缩 DSH 与托管 Skill 的静态注入体积。 |
| **还缺哪些实证（Evidence Needed）** | ① 在隔离页内直接插桩（非 MAIN 世界）采集 `getBoundingClientRect` / `elementsFromPoint` / `getComputedStyle` 精确调用次数；② 在可正常完成 `Page.captureScreenshot` 的含内滚动容器长页上复现并验证全页稳定性断言；③ 补跑 `scroll REF --until`（数字 ref，而非 CSS 选择器）与 `--bottom` 的实测探针；④ 在 `Chrome >= 158` Windows 环境进一步排查 `submit-form-same-url` 偶发 `target_occluded` 时序原因；⑤ 在独立临时副本执行 4 组变异探针确认测试有效性；⑥ 若需评估插件/CLI 版本解耦，需单独发起治理策略确认。 |

---

## 3. 基线与证据身份

| 证据对象 | 标识 / 版本 / 摘要 | 来源 |
|---|---|---|
| **Git 基线** | `main` @ `57a1922eadf42463981576a79a14dd0982bd321a`（工作树在报告写入前完全干净） | `git status -sb` / `git log` |
| **门禁验证收据（本轮复跑）** | `status: passed`，**14/14 步骤全通过**（总耗时 `114,546 ms`）；Extension Vitest `1,876` passed，Native Jest `392` passed，Hermes pytest `12` passed，root-script-tests `8` files passed；`sourceFingerprint`: `3257dc3e9bdd2bd9610ecbd7c2ce4f617a3ebc8705cf79587829461cbef26e06` | `.artifacts/verification/latest.json` |
| **扩展构建与本地部署** | `buildId`: `paw-d40aabae07ca`，`version`: `5.0.1`，`artifactDigest`: `785960e610824fd9c5a624c9b2f0deb7036dcbf73d85f63420ef80228a9c2ddb`，部署目录：`D:\workspace\browserpaw` | `D:\workspace\browserpaw\browserpaw-build.json`、`browserpaw.local.json` |
| **隔离打包 E2E（已通过）** | `status: passed`，**146 checks**，Chrome `154.0.8037.57`，`isolatedVariantDigest`: `ad94f50b603ddc82e135b60b614ea59804a0d83ed502da93fc1d8d9a01566491`（65 files），`isolatedRegistrationRemoved: true` | `.artifacts/audit-2026-11-30/e2e-packaged/runtime-report.json` |
| **端到端基准重跑（已通过）** | `status: passed`，6 个场景各 3 次预热 + 30 次采样全部成功（`30/30`），`buildId`: `paw-d40aabae07ca`，`isolatedRegistrationRemoved: true`（注：早先一次 `e2e-benchmark` 在 `fill-occluded` 第 12 次采样因 `fetch failed` 中断） | `.artifacts/audit-2026-11-30/e2e-benchmark-rerun/runtime-report.json` |
| **定制 Chrome 实机实验** | `status: passed`，Chrome `154.0.8037.57`，`buildId`: `paw-d40aabae07ca`，`isolatedRegistrationRemoved: true` | `.artifacts/audit-2026-11-30/experiments/chrome-experiments.json` |
| **Recipe / CLI 离线实验** | 使用打包产物 `.artifacts/audit-2026-11-30/pkg-5.0.1/package/dist/v5/cli.cjs` 实测 38 条校准集、17 条保留集、8 条 CLI search、7 条 CLI contract 及宿主注入体积 | `.artifacts/audit-2026-11-30/experiments/recipe-cli-experiments.json` |
| **Windows CI 失败档案** | GitHub Actions Run `46347823706` / Job `141614192404`，构建 `paw-5485781f1c4e`（`Chrome/158.0.8127.88`），`submit-form-same-url` 报 `target_occluded`、`dispatchedCount: 0` | `.artifacts/audit-2026-11-30/ci-windows-46347823706/cli-live/runtime-report.json` |
| **本轮补充门禁执行** | `pnpm release:check` PASS、`node scripts/sync-skills.mjs --check` PASS、`git -c core.whitespace=cr-at-eol diff --check` PASS、`node --test packages/shared/src/version.test.mjs` **5/5 PASS** | 本轮命令实测输出 |

---

## 4. 六条审计线核心结论

1. **架构、性能与技术债（`audit_arch_perf_debt`）**：
   - 系统存在“预算后置”通病：标准 `observe`、fast snapshot（250 条限额在完整构建后裁剪）、文本搜索预算均未在源头早停；同一元素在单次观察中重复触发 `getBoundingClientRect` / `getComputedStyle` / `innerText` / shadow API。
   - 存在 12 个 >1,000 行巨型文件，最严重的是 [`dom-indexer.ts`](../../../app/chrome-extension/entrypoints/background/tools/browser/dom-indexer.ts)（3,036 行）作为 barrel 同时被至少 15 个 sibling 反向导入，必须先抽离叶子模块再拆包。
   - Schema 层面 [`packages/shared/src/tools.ts`](../../../packages/shared/src/tools.ts) 缺失 `points`/`actions`/`fields` 的 `maxItems`；扩展缓存 `ConsoleBuffer`（仅按 2000/500 条数限制）与 Debugger 网络捕获终态结果缺少总字节上限。
2. **浏览器观察、定位与遮挡（`audit_browser_occlusion_obs`）**：
   - `57a1922` 已删去 `dom-indexer.ts` 旧边沿硬常数（`15px / 0.4 / 20px / 160px / 80px / 35%`），定位/滚动主路径改用视口裁剪+命中测试与包含块物理分析。
   - 关键 P1 断裂：`observe` 侧允许边缘可见即可达并记录安全点击点，而点击闸门 [`inPageCheckOcclusion`](../../../app/chrome-extension/entrypoints/background/tools/browser/fast-snapshot.ts#L962) 仅查未裁剪中心点且不读 `safeClickPointWeakMap`；且闸门抛异常时未在 `StalePageError` 捕获，会 fail-open 走合成点击并回报 `success: true`。
   - 模态隔离 [`modal-scope.ts`](../../../app/chrome-extension/entrypoints/background/tools/browser/dom-indexer/modal-scope.ts) 跨堆叠上下文时退回 `domOrder`，未覆盖 `will-change` / `backdrop-filter` / `perspective`；`dismiss` 对 `fixed` banner 上的 `Cancel` 仍可误触；`perceptive-signature.ts` 仍将 `.page` 内两段式日期 `11/27` 误判为进度、`site-header` 类名标题误判为题目。
3. **表单、下拉、滚动、截图与回执（`audit_browser_forms_scroll`）**：
   - 下拉双击、隐藏无关列表、负状态子串、数字容差（`-5 == 5`）、布尔 `False`、Enter 误合成、watchdog 异常装死等问题主体已修复。
   - 残余 P1：`screenshot.ts` 全页模式在恢复滚动前调用 `assertScreenshotCaptureStable` 比较容器 `rect`，因 `vitest.setup.ts` 缺失 `chrome.scripting` 导致该校验在所有单元测试中跳过；[`commands-page.ts`](../../../app/native-server/src/commands-page.ts#L333) 发出的 `containerRef`/`edge` 在 [`packages/shared/src/types.ts`](../../../packages/shared/src/types.ts) 和扩展侧被静默丢弃；横向滚动 `atEdge` 用错垂直轴；可编辑 `combobox` 只输入文本不核验选项激活态；`batch` 对 stale ref 仅警告不失败。
4. **并发、任务身份与生命周期（`audit_concurrency_lifecycle`）**：
   - 服务端预检 → 执行点 [`assertTaskExecutionGuard`](../../../app/chrome-extension/entrypoints/background/tools/index.ts#L39) → 事后 `persistObservedIdentity` 的三段式身份链已建立；`/ping` 已验证 `service === 'browserpaw-native-host'` 与 `instanceId`；同版本更新改用 `host.cjs` SHA-256 指纹；传输媒体、离线错误码与 UTF-8 30,000 字节截断已结构化。
   - 残余 P1/P2：`batch` 内部多步共享入口一次 guard、且实验证实通过 `batch` 可绕过页面并发锁；[`syncOwnedPopups`](../../../app/native-server/src/browser-tasks.ts#L2581) 新收养弹窗页未进锁集合；[`finish`](../../../app/native-server/src/browser-tasks.ts) 需确保在清理页前继承 popup 下载；`.reap` 守卫缺所有者 `token`；跨进程无 `tasks.json` 文件锁；`download-waiter` 无归属跨 agent 抢单。
5. **CLI、Recipe、Skill 与插件（`audit_cli_skills_recipes_plugins`）**：
   - CLI 已用 [`packages/shared/src/commands.ts`](../../../packages/shared/src/commands.ts) 结构化元数据替代 usage 正则，拒绝未消费参数并补齐公历日期校验与 `tabs/text --limit`。
   - 残余问题：`recipe run --tab <skill>` 静默忽略 `--tab` 并新开页；[`browser-skills.ts`](../../../app/native-server/src/browser-skills.ts#L554) 单条损坏记录会导致 `chrome_skill list` 整体失败；CLI 英文搜索对拉丁词仍为全量 AND 导致长句归零；Recipe URL 路由在同域子路径与移动端域名下区分度不足；`8-manifest` 版本强绑虽符合根 `AGENTS.md` 当前基线规范，但会导致 CLI-only 补丁耦合插件分发与市场审核；DSH 宿主注入仍达 ~10 KB。
6. **安全、部署、更新与 CI 门禁（`audit_security_deploy_gates`）**：
   - 原子暂存部署与 Windows 跨盘路径判断、Recipe 衍生校验、`inpage-<hash>`、GitHub Release 分页与尾连字符拒绝已落地。
   - 残余 P1/P2：`deploy()` 与 `pack-assets.cjs` 可旁路验证收据直接部署/打包；[`packages/shared/src/version.test.mjs`](../../../packages/shared/src/version.test.mjs) 未入 `pnpm verify`；`version.ts` 更新检查硬限 `30×5=150` 条且 5 页共享 3 秒预算；npm tarball 缺 `NOTICE`、扩展产物缺 `LICENSE/NOTICE`；敏感路径黑名单未覆盖浏览器 `Cookies`/`Login Data`；`wxt.config.ts` 引擎哈希漏掉传递依赖 `observation-priority.ts`；GitHub Actions 使用可变 major tag 且缺少 `pnpm audit` 门禁。

---

## 5. 历史 20 项问题追踪矩阵（基线：[`heuristic-rules-2026-11-28.md`](./heuristic-rules-2026-11-28.md)）

| # | 历史主题 | 当前状态 | 关键当前证据 | 残余缺口摘要 |
|---|---|---|---|---|
| 1 | 定位和滚动使用旧版贴边规则 | **已修复** | [`dom-indexer.ts`](../../../app/chrome-extension/entrypoints/background/tools/browser/dom-indexer.ts#L2488) | 兼容导出 `getStickyOcclusionMargins` 仍注入页面；几何回退未显式标注 `proven: false` |
| 2 | 遮挡检测把采样当全覆盖/安全坐标 | **部分修复** | [`fast-snapshot.ts`](../../../app/chrome-extension/entrypoints/background/tools/browser/fast-snapshot.ts#L962)、[`dom-indexer.ts`](../../../app/chrome-extension/entrypoints/background/tools/browser/dom-indexer.ts#L1023) | 点击闸门只测中心点与 observe 不一致；异常 fail-open；`unknown` 写入安全点；错误码混用 |
| 3 | 滚动揭露以类名和单轴近似提前终止 | **部分修复** | [`occlusion-scroll.ts`](../../../app/chrome-extension/entrypoints/background/tools/browser/dom-indexer/occlusion-scroll.ts#L172) | 无全局 probe 预算；仅垂直；co-moving 遮挡放行；`overflow:hidden` 容器被排；`highlights` 不重测 |
| 4 | 模态作用域由标记/文本/面积/整数权重决定 | **部分修复** | [`modal-scope.ts`](../../../app/chrome-extension/entrypoints/background/tools/browser/dom-indexer/modal-scope.ts#L107) | 跨堆叠上下文退化为 DOM 序；缺 `will-change`/`backdrop-filter` 等上下文；无 `ambiguous` 态 |
| 5 | 自动关闭把视觉线索和词表当授权 | **部分修复** | [`dismiss-overlays.ts`](../../../app/chrome-extension/entrypoints/background/tools/browser/dom-indexer/dismiss-overlays.ts#L135) | fixed/sticky banner 内 `Cancel` 仍可误触；`absolute` 扫描不全；`opacity:0` 离开误判仍在 |
| 6 | 下拉和补全按全页首个列表与固定时间决策 | **部分修复** | [`dropdown-options.ts`](../../../app/chrome-extension/entrypoints/background/tools/browser/dom-indexer/dropdown-options.ts#L220)、[`input-commitment.ts`](../../../app/chrome-extension/entrypoints/background/tools/browser/dom-indexer/input-commitment.ts#L298) | `select` 仍归入只读列表但发真实点击；可编辑 combobox 只填文本不核验选项选中 |
| 7 | 智能滚动以尺寸/类名/安全带选容器 | **部分修复** | [`smart-scroll.ts`](../../../app/chrome-extension/entrypoints/background/tools/browser/dom-indexer/smart-scroll.ts#L458)、[`scroll-until-found.ts`](../../../app/chrome-extension/entrypoints/background/tools/browser/dom-indexer/scroll-until-found.ts#L55) | CLI `containerRef` / `edge` 被静默丢弃；横向 `atEdge` 用错轴；零位移与 `not_requested` 顶层仍 `success: true` |
| 8 | 输入回执用统一归一化和时钟判断成功 | **已修复** | [`input-commitment.ts`](../../../app/chrome-extension/entrypoints/background/tools/browser/dom-indexer/input-commitment.ts#L1071)、[`action-watchdog.ts`](../../../app/chrome-extension/utils/action-watchdog.ts#L385) | `settle` 仍以 2 帧无 mutation 判定；后台标签页 rAF 暂停会超时 |
| 9 | 截图身份取代理指标，长图预算缺失 | **部分修复** | [`screenshot.ts`](../../../app/chrome-extension/entrypoints/background/tools/browser/screenshot.ts#L1220)、[`screenshot-validity.ts`](../../../app/chrome-extension/utils/screenshot-validity.ts#L521) | 全页截图恢复滚动前比较容器 `rect` 存在 P1 回归风险（且单测缺 `chrome.scripting`） |
| 10 | 压缩观察用标签/词表/小样本代语义 | **部分修复** | [`perceptive-signature.ts`](../../../app/chrome-extension/entrypoints/background/tools/browser/dom-indexer/perceptive-signature.ts#L70)、[`aria-roles.ts`](../../../app/chrome-extension/entrypoints/background/tools/browser/dom-indexer/aria-roles.ts) | `.page` 内 `11/27` 误判进度；`site-header` 误判题目；timer 折叠缺可追溯字段；role 表未完全统一；AX 重建丢省略行 |
| 11 | 任务身份仅在部分路径绑定执行点 | **已修复** | [`browser-tasks.ts`](../../../app/native-server/src/browser-tasks.ts#L745)、[`tools/index.ts`](../../../app/chrome-extension/entrypoints/background/tools/index.ts#L39) | 单次 guard 覆盖多步 `batch`；子 frame 未进 guard（拆入并发 P1/P2 追踪） |
| 12 | 导航以占位文档与字串作已打开依据 | **部分修复** | [`browser-tasks.ts`](../../../app/native-server/src/browser-tasks.ts#L1313) | `navigation_pending` 仍返回 `ok: true`，仅检查 `ok` 的调用方会误判已就绪 |
| 13 | 连接与升级以 HTTP 200/版本字串代组件身份 | **已修复** | [`native-host.ts`](../../../app/chrome-extension/entrypoints/background/native-host.ts#L60)、[`command-client.ts`](../../../app/native-server/src/command-client.ts#L309) | 首次连接尚未学习 `instanceId` 前仅做 JSON 形态与 `service` 名校验 |
| 14 | 输出/恢复用形状/字串/阈值判状态 | **部分修复** | [`command-client.ts`](../../../app/native-server/src/command-client.ts#L126)、[`cli-files.cjs`](../../../app/native-server/src/cli-files.cjs#L151) | 主体已修复；`.reap` 守卫缺所有者 `token`，PID 复用存在长期报忙风险；JS ref 仍受运行时计算限制 |
| 15 | 捕获统计样本偏差与缺覆盖证据 | **已修复** | [`network-capture-web-request.ts`](../../../app/chrome-extension/entrypoints/background/tools/browser/network-capture-web-request.ts#L80)、[`performance.ts`](../../../app/chrome-extension/entrypoints/background/tools/browser/performance.ts#L214) | `filteredOutCount` 未分拆名单/静态/MIME；trace 未输出丢弃时间区间 |
| 16 | CLI 用帮助文本定义语法与整串匹配 | **已修复** | [`packages/shared/src/commands.ts`](../../../packages/shared/src/commands.ts#L297)、[`commands-data.ts`](../../../app/native-server/src/commands-data.ts#L6) | 英文检索对拉丁词仍为全量 AND，多词含无关词时易归零（P2） |
| 17 | Recipe 用别名权重/主机名/试跑次决定相关性 | **部分修复** | [`learned-recipes.ts`](../../../app/native-server/src/learned-recipes.ts#L148)、[`browser-skills.ts`](../../../app/native-server/src/browser-skills.ts#L554) | `recipe run --tab` 对内置 skill 静默忽略；单条损坏记录拖垮 `chrome_skill list`；同域子路径与移动端匹配待优化 |
| 18 | 插件版本/上下文/进程策略与能力脱节 | **部分修复** | [`validate-docs.mjs`](../../../scripts/validate-docs.mjs#L191)、[`plugins/browserpaw-dsh/index.js`](../../../plugins/browserpaw-dsh/index.js) | 遵循 `AGENTS.md` 保留 8 清单版本对齐；DSH/托管 Skill 注入仍然偏重；`cli-setup` 组件标记写入顺序可优化 |
| 19 | 部署覆盖、构建身份与包内容脱节 | **部分修复** | [`extension-artifacts.mjs`](../../../scripts/extension-artifacts.mjs#L517)、[`wxt.config.ts`](../../../app/chrome-extension/wxt.config.ts#L26) | `deploy()`/`pack-assets.cjs` 未强制消费验证收据；引擎哈希漏传递依赖；构建物缺少 `NOTICE`/`LICENSE` |
| 20 | 发布提示与门禁依赖有限窗口/约定 | **部分修复** | [`packages/shared/src/version.ts`](../../../packages/shared/src/version.ts#L11)、[`scripts/verify.mjs`](../../../scripts/verify.mjs#L199) | `version.test.mjs` 未进 `verify`；更新检查 `150` 条 / 3 秒总预算上限；发布说明未机检扩展变更；Windows E2E 变体未重算 `buildId` |

> **统计**：6 项**已修复**（`#1, #8, #11, #13, #15, #16`），14 项**部分修复**（`#2, #3, #4, #5, #6, #7, #9, #10, #12, #14, #17, #18, #19, #20`），0 项完全未动。

---

## 6. 五组实验与实机探针结果

### 6.1 Windows CI 失败复现与实验 1：定位、遮挡与 P1 探针

- **CI 复现（`ciRepro`）**：在隔离 Chrome `154.0.8037.57`（`paw-d40aabae07ca`）分别于 `1024x512`（3 次）、`1024x571`（1 次）、`1024x640`（1 次）运行同 URL 表单提交：**5/5 次全部成功**（`clickOk: true`, `submissionsDelta: 1`）。即便在 `1024x512` 下目标按钮中心 `cy = 531 > 512`（`inViewport: false`），点击仍成功，未复现 Run `46347823706`（Chrome `158.0.8127.88`）的 `target_occluded`。
- **定位与遮挡矩阵（`exp1.matrix`）**：覆盖 `1024x512_dpr1`、`1280x800_dpr1`、`1280x800_dpr2` 三组配置：
  - 漏报率 `missRate = 0`（预期 4 个可达控件全被观察到，半透明/随动干扰项正确未索引）；`modalOkVisible = true`、`outsideVisibleUnderModal = false`。
  - **错目标率 `wrongTargets = 1/4`（3 组配置均复现）**：`#edge-slice-btn` 在 `observe` 中提示 `[occluded by div#slice-mask]`，执行 `click` 返回 `code: 0, ok: true, outcome: "done"`，但页面捕获的真实点击目标为 `div#slice-mask`（`(60, 65)`，`actualTargetOk: false`）。
  - `#floating-48-input` 在 `1024x512_dpr1` 下返回 `target_occluded`（`code: 1`），在 `1280x800_dpr1/dpr2` 下成功输入。
- **P1 专项探针（`exp1.p1Probes`）**：
  - `fullpageInnerScroll`：直连与模拟视口两次均报 `Screenshot error: CDP_SEND_TIMEOUT: Page.captureScreenshot no ack within 20000ms`（未观测到 `CSS transform` 报错，也未完成截图）。
  - `scrollUntilContainer`：使用 `css:#inner-list` 时容器滚至 `innerTop: 972, winY: 0` 成功（注：该探针走了 `containerSelector`，未触及数字 `REF` 走 `containerRef` 被丢弃的 P1 路径）。
  - `scrollBottomZeroDelta`：页底执行 `scroll --down` 返回 `code: 1, success: false, verification.status: "not_requested"`（未复现静态指出的 `success: true`）。
  - `editableCombobox`：`fill` 与 `select` 均返回 `code: 0, ok: true`，但 DOM 中 `aria-activedescendant` 与 `__comboOptionSelected` 均为 `null`（仅填值未选建议，实证确认 P1）。
  - `batchStaleRef`：元素重排移动后 `batch` 两步仍成功且写入正确字段；但元素被 DOM 替换后第 1 步已成功写入 `valA2`、`stepResults` 记录 `ok: true`，第 2 步才因未找到新节点整体报错退出。
  - `dismissInlineCancel`：`dismissedCount: 0`（流内 `Cancel` 未被误点击）。

### 6.2 实验 2：缓存、DOM 变更与旧引用（`exp2`）

- `replaceWith` 与 `sameIdReuse`：替换或同 ID 复用节点后，旧 ref 点击均被正确拒绝（`code: 1`，提示 `not found in active DOM index map`），页面捕获 `domClicks = []`。
- `hideShift`：节点隐藏后，点击旧 ref 正确返回 `Element [...] is not actionable (hidden)`。
- `midBatchNav`：第 1 步触发导航、第 2 步执行变更时，整体被 identity guard 拦截（`code: 1`，要求 `task resume --adopt`），但回执 `completedSteps` 为 `null`，未明确向调用方报告已完成步数。

### 6.3 实验 3：规模扩展与预算（`exp3`）

- **平铺表单扩展（`flatScaling`）**：
  - `40` 字段：p50 `134.2 ms`（p95 `141.3 ms`），`40` 元素，`omitted: 0`。
  - `160` 字段：p50 `331.9 ms`（p95 `385.1 ms`），`160` 元素，`omitted: 0`，外置结果 `10,954 B`。
  - `640` 字段：p50 `2,340.6 ms`（p95 `3,011.9 ms`，相较 160 字段 **耗时增长 ~7.05×**），返回 `449` 元素、`omittedElements: 199`，外置结果 `17,044 B`。
  - `2,560` 字段：全部样本于 `4,115–4,136 ms`（p50 `4,126.9 ms`）触发 `executeScript timeout (eval-or-start, 4000ms)` 失败，**证实 P0-1**。
- **深度 / Frame / 遮挡扩展**：
  - `depthScaling`（8 / 32 / 64 层嵌套）：`2,283.3 ms` / `2,296.3 ms` / `2,307.9 ms`（全部成功）。
  - `frameScaling`（1 / 4 / 12 子帧）：`132.4 ms`（2 元素）/ `148.2 ms`（8 元素）/ `285.1 ms`（24 元素），`coverage.status: "complete"`。
  - `occluderScaling`（0 / 4 / 16 遮挡层）：`162.5 ms`（40 元素）/ `169.5 ms`（30 元素）/ `188.1 ms`（0 元素）。

### 6.4 实验 4：生命周期、锁与中断恢复（`exp4`）

- `batchLockBypass`（**证实 P1**）：直连并发命令被锁拒绝（`code: 1`, `"A command is already running for this page, task, or profile command group."`），但通过 `batch` 并发提交返回 `code: 0, ok: true`，绕过了页面级互斥锁。
- `borrowedTabPreservation`：任务结束后 `borrowedStillOpen: true`、`ownedClosed: true`。
- `midFlightHostKill`：在途强制结束 Native Host 进程（PID `33656` -> 重连 PID `9140`），服务端事件计数器 `markersDelta = 1`（最多一次副作用），CLI 返回退出码 `4`、`outcome: "unknown"`、`requestDispatched: null`。
- `invalidDateLive`：非法日期被拒绝（`code: 2`）。
- `slowOpen`：`11.5s` 慢页期间执行变更被拦截（`code: 1`），`task resume --adopt` 后恢复正常（`adoptedOk: true`）。

### 6.5 实验 5：Recipe 路由、CLI Search 与宿主上下文注入（`recipe-cli-experiments.json`）

- **路由校准集（38 条）**：28 条正例中 Top-1 命中 **22 条（78.6%）**；10 条应拒答用例中 **4 条误命中（40.0%）**。失败集中在同域多 Recipe 抢位（`github.com/.../releases`、`github.com/owner/repo`、`x.com/user/status/123456789`、`reddit.com/r/.../comments/...`、`v2ex.com/t/...`）及单字符 `x` 与同域未匹配路径（`github.com/settings/profile`、`x.com/explore`、`youtube.com/feed/subscriptions`）。
- **路由保留集（17 条）**：12 条正例 Top-1 命中 **6 条（50.0%）**；5 条应拒答用例 **5/5 全部误命中（100.0%）**。暴露三大规律性盲区：① 移动端域名 `m.youtube.com` / `m.bilibili.com` 落入搜索/热门默认项；② 带查询参数的 GitHub Issue URL 错配成 `github-repo-search`；③ 任意英文文本查询（如 `how to bake sourdough bread`、`git rebase conflict resolution`）与无关子域（`account.bilibili.com`、`developer.x.com`、`gist.github.com`）未设置信度门槛而全数误命中。
- **CLI Intent Search（8 条）**：**4/8 通过**；失败项为 `"how to capture a screenshot on windows"`（0 命中）、`"scroll until button"`（0 命中）、`"滚动查找元素"`（Top-1 为 `search`）、`"关闭弹窗"`（0 命中）。
- **CLI 契约与损坏隔离**：7 项 CLI 契约检查 **7/7 通过**；存在 1 条损坏 JSON Skill 时 `recipe list`（17 条）与 `recipe find`（6 条）均正常工作（对比 `chrome_skill list` 仍会整体抛错）。
- **宿主上下文体积实测**：全局安装 `SKILL.md` 为 `10,144 B`（frontmatter description `479` 字符）；Claude `SessionStart` 17/31 条工作流注入为 `2,168 B` / `2,039 B`（超大索引降级至 `308 B`）；DSH 17/31 条仍达 **`10,523 B` / `9,760 B`**（超大索引降级后仍有 `6,242 B`）。

---

## 7. 性能基线（E2E Benchmark 重跑）

来源：`.artifacts/audit-2026-11-30/e2e-benchmark-rerun/runtime-report.json`（Chrome `154.0.8037.57`，Node `v22.22.1`，win32 x64，视口 `1036×897 @ DPR 1.5`，160 字段表单，每场景预热 3 次 + 正式测量 30 次，指标为 CLI 端到端耗时）：

| 场景 | 成功 / 样本 | 耗时 `p50` (ms) | 耗时 `p95` (ms) | Stdout `p50` (B) | 外置结果 `p50` (B) |
|---|---:|---:|---:|---:|---:|
| `observe-first` | 30 / 30 | `132.73` | `208.47` | 959 | 0 |
| `large-form-first` | 30 / 30 | `334.11` | `428.81` | 1,314 | 13,595 |
| `large-form-repeat` | 30 / 30 | `349.18` | `428.27` | 1,314 | 13,595 |
| `large-form-after-update` | 30 / 30 | `341.47` | `581.42` | 1,314 | 13,600 |
| `observe-iframe` | 30 / 30 | `166.33` | `196.78` | 1,936 | 0 |
| `fill-occluded` | 30 / 30 | `3,622.16` | `3,670.12` | 1,927 | 0 |

---

## 8. 依赖序修复队列（P0 → P3）

### Phase A — P0：消除标准路径无界扫描与主线程冻结（最先执行）

1. **P0-1 标准 `observe` 页内元素硬预算**
   - 位置：[`read-dom.ts`](../../../app/chrome-extension/entrypoints/background/tools/browser/read-dom.ts#L875)、[`dom-indexer.ts`](../../../app/chrome-extension/entrypoints/background/tools/browser/dom-indexer.ts#L2079)
   - 修复：在 `flattenCompositeCards` 后、`checkOcclusionGrid`/`indexElement` 前执行 `maxElements` 截断，透传并回执 `totalCandidates` / `omittedCount`；被截断节点不分配索引也不序列化。
   - 验收：2,560 字段表单不再触发 4,000ms `executeScript` 超时；10k 候选时 `indexedElements.length <= maxElements`。
2. **P0-2 文本定位器可见文本缓存与候选上限**
   - 位置：[`locators.ts`](../../../app/chrome-extension/entrypoints/background/tools/browser/dom-indexer/locators.ts#L569)
   - 修复：一次后序遍历构建每轮 `WeakMap<Element, string>` 可见文本索引或限定叶子/交互候选；增加 `MAX_TEXT_CANDIDATES` 与总字符预算，超限返回 `budgetExceeded`。
   - 验收：5k 嵌套 `div` 文本定位保持线性 $O(N)$ 访问；超预算显式截断/报错。
3. **P0-3 遮挡滚动全局 Probe 预算与记忆化**
   - 位置：[`occlusion-scroll.ts`](../../../app/chrome-extension/entrypoints/background/tools/browser/dom-indexer/occlusion-scroll.ts#L172)、[`dom-indexer.ts`](../../../app/chrome-extension/entrypoints/background/tools/browser/dom-indexer.ts#L2093)
   - 修复：单次规划及批处理共享全局 probe 预算（含 `measureOpenSpan`）与 `Map<"x,y", ProbeResult>`，并复用 `checkOcclusionGrid` 已识别的 blockers。
   - 验收：200 个被遮挡控件批量观察不产生无界命中测试与长任务。
4. **P0-4 Fast Guard 移除 `body.innerText` 退化**
   - 位置：[`fast-snapshot.ts`](../../../app/chrome-extension/entrypoints/background/tools/browser/fast-snapshot.ts#L398)
   - 修复：guard 直接复用 action 构建阶段已算出的 `role`/`name`/`visible`，禁止对 `body` 回退调用 `innerText`（改用有界前缀或省略）。
   - 验收：100 个顶层按钮快照期间 `body.innerText` 调用为 0/1 次。

### Phase B — P1：核心交互真实性、并发闭环与门禁对齐（依赖 Phase A 部分索引语义）

| 编号 | 问题与根因位置 | 最小修复与验收 |
|---|---|---|
| **P1-1** | 点击闸门仅测中心点，与 `observe` 裁剪可达矛盾；`unknown` 被写为安全点（[`fast-snapshot.ts`](../../../app/chrome-extension/entrypoints/background/tools/browser/fast-snapshot.ts#L962)、[`dom-indexer.ts`](../../../app/chrome-extension/entrypoints/background/tools/browser/dom-indexer.ts#L2812)） | 优先在 `safeClickPointWeakMap` / 裁剪可达点探测，返回结构化拒绝原因（区分 `occluded`/`disabled`/`out_of_viewport`/`detached`），禁止 `unknown` 当安全点。 |
| **P1-2** | 遮挡闸门抛异常 fail-open 降级合成点击；`edge-slice-btn` 返回 `ok: true` 却击中 `slice-mask`（[`interact-index.ts`](../../../app/chrome-extension/entrypoints/background/tools/browser/interact-index.ts#L1336)） | 闸门异常 fail-closed 返回 `unknown`/`error`，禁止回退合成点击；复核 `safeClickPoint` 命中与目标一致性。 |
| **P1-3** | `batch` 绕过页面并发锁、步间导航缺 `completedSteps`、stale ref 只告警不失败（[`batch-actions.ts`](../../../app/chrome-extension/entrypoints/background/tools/browser/batch-actions.ts#L240)、[`server/index.ts`](../../../app/native-server/src/server/index.ts#L263)） | `commandLockKeys` 解析并锁定 batch 内部 step 的 `--tab`/`--task`；每步前后校验主文档 `documentId` 与 `scopeHash` 并失败中止；回执强制输出 `completedSteps`。 |
| **P1-4** | `syncOwnedPopups` 收养的弹窗未入既有并发锁；`finish` 与下载保护时序（[`browser-tasks.ts`](../../../app/native-server/src/browser-tasks.ts#L2581)） | 收养前核对并登记 `tab:<id>` 锁（冲突降级 `handedOff`）；`finish` 须先同步继承 popup 再核对 pending downloads。 |
| **P1-5** | 全页截图在恢复滚动前比较内滚动容器 `rect` 造成假失败（[`screenshot.ts`](../../../app/chrome-extension/entrypoints/background/tools/browser/screenshot.ts#L1220)、[`screenshot-validity.ts`](../../../app/chrome-extension/utils/screenshot-validity.ts#L521)） | 全页模式下传入 `ignoreContainerRects`（或先复原滚动再校验）并补齐含 `chrome.scripting` 的单元测试。 |
| **P1-6** | `scroll REF --until` 静默丢弃 `containerRef`/`edge`；横向 `atEdge` 用错轴；零位移与 `not_requested` 顶层仍报 `success: true`（[`packages/shared/src/types.ts`](../../../packages/shared/src/types.ts#L457)、[`smart-scroll.ts`](../../../app/chrome-extension/entrypoints/background/tools/browser/dom-indexer/smart-scroll.ts#L628)） | 补齐字段解析并在扩展侧解析 `containerRef`/`edge`；按轴判 `atEdge`；使顶层 `success` 与 `interaction.verification` 一致。 |
| **P1-7** | 可编辑 `combobox` 只输入文本、不校验选项选中（[`fill-core.ts`](../../../app/chrome-extension/entrypoints/background/tools/browser/fill-core.ts#L647)、[`input-commitment.ts`](../../../app/chrome-extension/entrypoints/background/tools/browser/dom-indexer/input-commitment.ts#L1022)） | 分流带 `role=combobox`/`aria-autocomplete` 控件并要求观测到 `aria-activedescendant` 或 `aria-selected="true"`。 |
| **P1-8** | 模态跨堆叠上下文回退 `domOrder` 选错对话框（[`modal-scope.ts`](../../../app/chrome-extension/entrypoints/background/tools/browser/dom-indexer/modal-scope.ts#L440)） | 比较根到节点的 z-index 堆叠路径并补齐 `will-change`/`backdrop-filter` 等上下文；不可比时返回 `ambiguous`。 |
| **P1-9** | `recipe run --tab <skill>` 静默新开页；`chrome_skill list` 因单条坏记录整体失败（[`command-dispatch.ts`](../../../app/native-server/src/command-dispatch.ts#L723)、[`browser-skills.ts`](../../../app/native-server/src/browser-skills.ts#L554)） | `skill` 分支接 `--tab` 时显式报错或走 `borrow` 并回执 `tabId`；`skills.list()` 逐条 `try/catch` 隔离损坏记录。 |
| **P1-10** | `build:deploy` 与 `npm pack` 旁路验证收据；`version.test.mjs` 未进 `pnpm verify`（[`extension-artifacts.mjs`](../../../scripts/extension-artifacts.mjs#L510)、[`pack-assets.cjs`](../../../app/native-server/scripts/pack-assets.cjs#L126)、[`verify.mjs`](../../../scripts/verify.mjs#L199)） | `deploy()` 与 `pack-assets.cjs` 强校验 `passed` 收据且匹配当前构建摘要/源码新鲜度；将 [`packages/shared/src/version.test.mjs`](../../../packages/shared/src/version.test.mjs) 纳入 `pnpm verify`。 |

### Phase C — P2：预算前置、缓存治理、路由与分发加固（依赖 Phase A/B 收口）

- **观察与预算前置**：fast snapshot 在构建前执行 250 top-K；deep query 命中首项后早停并缓存 shadow root；`read-dom` 合并查询映射、按需调用 AX 并保留 select 省略行；`modal-scope` 预计算候选盒模型再排序；`dismiss-overlays` 对 `fixed/sticky` 内 `Cancel` 增加否定词门控并扩大 `absolute` 覆盖。
- **语义与表单健壮性**：修正 `.page` `11/27` 误判与 `site-header` 题干误判；timer 去噪保留 `suppressed` 可追溯字段；统一 `scroll-until-found` 与 [`aria-roles.ts`](../../../app/chrome-extension/entrypoints/background/tools/browser/dom-indexer/aria-roles.ts)；补齐 `file-upload` 读回、批量修饰键 `finally` 释放、`focusByRef` 焦点校验与元素截图 DPR 比例计算。
- **缓存与并发安全**：为 `ConsoleBuffer`、Debugger 网络结果、`SnapshotCacheManager` 增加字节与条目预算及 `tabs.onReplaced` 清理；移除或限制写-only `ScreenshotRingBuffer`；为 `.reap` 增加所有者 `token`、跨进程任务账本文件锁及子帧 execution guard；`navigation_pending` 增加 `committed: false`；`download-waiter` 强制归属隔离；`/ping` 首次接触交叉核对 `host.json`。
- **Recipe、搜索与上下文瘦身**：CLI 拉丁词检索改命中比例阈值；Recipe 路由加入路径/查询/移动端域正则与最低置信度门槛；压缩 DSH 与托管 Skill 静态上下文并按需引导 `recipe find`；`cli-setup` 延后写 `host-version.txt` 至 Skill 同步成功后。
- **安全、合规与打包完整性**：`file-handler.ts` 敏感黑名单补充各 OS Chrome 凭据路径；`token.ts` 启动时收紧既有文件权限（`0700`/`0600`）；引擎版本哈希覆盖构建产物或全传递依赖；版本检查改为每页超时 + 可分页；发布校验机检扩展变更；npm tarball 与扩展包补齐 `NOTICE`/`LICENSE`；GitHub Actions 固定 SHA 并增加 `pnpm audit`。
- **策略待决项（P1 政策议题，未在本轮解耦）**：若后续用户确认放开根 `AGENTS.md` 中的 8-manifest 版本对齐要求，可拆出 `cliVersion` 与 `pluginVersion`，使 CLI-only 补丁不再触发插件与 Skill 镜像变更。

### Phase D — P3：巨型文件拆分与死代码清理（最后收口，依赖稳定接口）

1. **拆分顺序**：① [`dom-indexer.ts`](../../../app/chrome-extension/entrypoints/background/tools/browser/dom-indexer.ts)（先让 sibling 直接 import 叶子模块，消灭反向 barrel import，降至 <300 行） → ② [`browser-tasks.ts`](../../../app/native-server/src/browser-tasks.ts)（拆出 inventory/navigation/downloads/popups/ledger） → ③ [`command-dispatch.ts`](../../../app/native-server/src/command-dispatch.ts)（薄路由 <200 行） → ④ [`accessibility-tree-helper.js`](../../../app/chrome-extension/inject-scripts/accessibility-tree-helper.js) → ⑤ `screenshot.ts` / `batch-actions.ts` / `interact-index.ts` / `javascript.ts` / `cdp-session-manager.ts` / `read-dom.ts`。
2. **死代码与漂移清理**：核实后清理未接入 i18n 的 `app/chrome-extension/_locales`、`OVERLAY_OCCLUDER_SELECTOR`、`case 'tabs'` 死分支、`getNativeCheckedSetter` 冗余导出、重复的 `computeScopeHash`、过时 `port 12306` 注释及 `SECURITY.md`/`PRIVACY.md` 中的 `per_page=20` 漂移。

---

## 9. 测试盲区与验证边界

1. **`vitest.setup.ts` 缺失 `chrome.scripting`**：[`app/chrome-extension/tests/vitest.setup.ts`](../../../app/chrome-extension/tests/vitest.setup.ts#L12) 未 mock `chrome.scripting`，导致全页截图前置状态探针在所有 Vitest 用例中抛错并跳过 `assertScreenshotCaptureStable` 稳定性断言（直接放行了 P1-5 回归）。
2. **`packages/shared/src/version.test.mjs` 游离在 `pnpm verify` 之外**：[`scripts/verify.mjs`](../../../scripts/verify.mjs#L199) 仅递归扫描 `scripts/`，而 [`packages/shared/package.json`](../../../packages/shared/package.json) 未配置 `test` 脚本，使得覆盖分页、慢 body 超时与尾连字符的 5 项测试无法在常规门禁中被发现。
3. **语义覆盖盲区与固化旧行为的测试**：
   - 现有测试对 `inPageCheckOcclusion` + 真实 CDP `mousePressed` 联合门禁覆盖不足；
   - `delta-truthfulness.test.ts` 将 1 秒 timer tick 的静默丢弃固化为预期，需在保留折叠的同时增加可追溯字段测试；
   - `commands-page.test.ts` 断言了含 `containerRef` / `edge` 对象的转发，却未测到扩展侧实际忽略这两字段；
   - `batch-assert-extract.test.ts` 部分断言属于字面量/自造对象自证。
4. **Windows CI 与 macOS 覆盖缺口**：GitHub Actions 仅在 Linux 与 Windows 跑真实 Chrome E2E，macOS 只执行常规构建与单元/包检查；Windows E2E 改写隔离包字节后仍沿用原 `buildId` 做断言。
5. **Mutation Probes 未运行**：关于 `assertTaskExecutionGuard`、`isStrictMatch`、`snapshot-cache-manager.invalidate`、`isNewerVersion` 的四组受控变异破坏探针本轮未执行。

---

## 10. 必须保留的约束

- **8 清单版本对齐**：当前根 [`AGENTS.md`](../../../AGENTS.md) 明确要求根、workspace 与 4 个插件清单版本保持一致，未获用户单独确认前不得擅自解除 `validate-docs.mjs` 与 `sync-skills.mjs` 对齐校验。
- **安全信任链不降级**：loopback + Host/Origin + token + Native `allowed_origins` + SSRF `safeLookup` + tar SRI + 只读程序哈希白名单不得为图方便而削弱。
- **禁止自动重放不确定写操作**：触发点击、提交、填写、下载等副作用若遇页面跳转或连接断开返回 `unknown`（退出码 `4`），必须交给观测与 `task resume --adopt` 决策。
- **通用性原则**：所有修复必须面向一般 Web 标准与浏览器几何/语义机制，禁止编写特定网站域名或选择器特判。
- **部署与发布边界**：遵守用户长期要求“每次修改代码并验证通过后直接部署并核验在线 `buildId`”；纯审计无代码修改时不触碰本地部署；未获明确指令不执行 `git commit`、`git push`、打 tag 或发布 GitHub Release。
- **语言与隐私**：仓库代码和活跃规范文档使用英文，归档评审与向用户汇报使用简体中文；严禁泄露本地 token、cookie 或账号登录态。

---

## 11. 证据索引

- **历史基线与规范**：[`docs/archive/reviews/heuristic-rules-2026-11-28.md`](./heuristic-rules-2026-11-28.md)、[`AGENTS.md`](../../../AGENTS.md)、[`docs/archive/reviews/AGENTS.md`](./AGENTS.md)
- **六大审计线主报告（`.artifacts/audit-2026-11-30/` 下）**：
  - `agent__root_audit_arch_perf_debt.md`（及 `cache_audit`、`native_audit/*`、`perception_audit*` 子报告）
  - `agent__root_audit_browser_occlusion_obs.md`（及 `cache_tests`、`compact_observation`、`modal_dismiss`、`occlusion_scroll` 子报告）
  - `agent__root_audit_browser_forms_scroll.md`（及 `action_audit`、`forms_audit`、`scroll_audit`、`shot_audit` 子报告）
  - `agent__root_audit_concurrency_lifecycle.md`（及 `native_task_identity` 子报告）
  - `agent__root_audit_cli_skills_recipes_plugins.md`
  - `agent__root_audit_security_deploy_gates.md`
- **实验脚本与结果（`.artifacts/audit-2026-11-30/` 下）**：
  - `chrome-exp-server.mjs`、`run-chrome-experiments.mjs` -> `experiments/chrome-experiments.json`
  - `run-recipe-cli-experiments.mjs` -> `experiments/recipe-cli-experiments.json`
- **运行期 / CI / 门禁收据**：
  - `.artifacts/verification/latest.json`
  - `.artifacts/audit-2026-11-30/e2e-packaged/runtime-report.json`
  - `.artifacts/audit-2026-11-30/e2e-benchmark-rerun/runtime-report.json`（及首轮失败 `e2e-benchmark/runtime-report.json`）
  - `.artifacts/audit-2026-11-30/ci-windows-46347823706/cli-live/runtime-report.json`（`observe-before-submit.json`、`submit-form-same-url.json`）
