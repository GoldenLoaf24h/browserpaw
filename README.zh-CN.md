<div align="center">
  <img src="docs/images/logo.png" alt="BrowserPaw" width="88" height="88" />
  <h1>BrowserPaw</h1>
  <p><strong>本地优先、可随时暂停、支持细粒度站点围栏——让 AI Agent 确定地操控你正在使用的 Chrome。</strong></p>
  <p>
    <a href="https://chromewebstore.google.com/detail/browserpaw/kdghgnagnmhiajodpddfjelnfcdmdkac"><img src="https://img.shields.io/badge/Chrome%20Web%20Store-Add%20to%20Chrome-007AFF?style=flat&logo=googlechrome&logoColor=white" alt="前往 Chrome 应用商店安装" /></a>
    <a href="https://microsoftedge.microsoft.com/addons/detail/browserpaw/kicdjjpdheljnbcoepjpaaecjlinobfo"><img src="https://img.shields.io/badge/Edge%20Add--ons-Get%20for%20Edge-0078D7?style=flat&logo=microsoftedge&logoColor=white" alt="前往 Microsoft Edge 加载项商店安装" /></a>
    <a href="https://www.npmjs.com/package/browserpaw"><img src="https://img.shields.io/npm/v/browserpaw?style=flat&label=npm&color=1d1d1f" alt="npm 版本" /></a>
    <a href="INSTALL.md"><img src="https://img.shields.io/badge/Node.js-%3E%3D22.6-3c873a?style=flat" alt="Node.js 22.6 及以上" /></a>
    <a href="LICENSE"><img src="https://img.shields.io/badge/License-AGPL--3.0-6e7681?style=flat" alt="AGPL-3.0 许可证" /></a>
  </p>
  <p>
    <a href="https://chromewebstore.google.com/detail/browserpaw/kdghgnagnmhiajodpddfjelnfcdmdkac">Chrome 应用商店</a>
    &nbsp;·&nbsp;
    <a href="https://microsoftedge.microsoft.com/addons/detail/browserpaw/kicdjjpdheljnbcoepjpaaecjlinobfo">Edge 加载项商店</a>
    &nbsp;·&nbsp;
    <a href="#快速开始">快速开始</a>
    &nbsp;·&nbsp;
    <a href="#界面一览">界面一览</a>
    &nbsp;·&nbsp;
    <a href="#官方客户端插件">客户端插件</a>
    &nbsp;·&nbsp;
    <a href="INSTALL.md">完整安装指南</a>
    &nbsp;·&nbsp;
    <a href="docs/COMMANDS.md">命令参考</a>
    &nbsp;·&nbsp;
    <a href="README.md">English</a>
  </p>
  <br />
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/readme/hero-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="docs/images/readme/hero-light.png" />
    <img src="docs/images/readme/overview.png" alt="BrowserPaw 设置中心展示活动指标对比图和八周热力图" width="100%" />
  </picture>
  <p><sub>基于 Chrome Native Messaging 的本地回环桥接 · 零云端中转 · <em>截图中的统计数据为演示示例。</em></sub></p>
</div>

BrowserPaw 让任意具备命令执行能力的 AI Agent 通过命令行高效、确定地操控你正在使用的桌面版 Chrome 或 Chromium——直接复用已登录状态、Cookie 与浏览器扩展，无需另起无头浏览器，也不会用几十个 MCP Schema 挤占 Agent 上下文。

Agent 阅读标准 BrowserPaw Agent Skill 后，即可通过认证的本地回环桥接（`com.browserpaw.nativehost`）运行精简的 `browserpaw` CLI 命令，并获得紧凑的 JSON/文本回执，或截图、Trace 与导出文件的本地路径。

> **从 v4.x 升级？** BrowserPaw v5 已由旧版 MCP 服务、REPL 与 Jev 切换为统一的 `browserpaw` CLI、标准 Agent Skill 与 Chrome 应用商店扩展。请阅读 [v5 迁移指南](docs/MIGRATION.zh-CN.md)（[English](docs/MIGRATION.md)），或直接让你的 Agent 按文档自动完成迁移。

## 快速开始

需要 **Node.js 22.6+** 以及 Windows、macOS 或 Linux 桌面版 Chrome、Microsoft Edge 或 Chromium。

### 1. 从 Chrome 应用商店或 Microsoft Edge 加载项商店安装扩展

前往 **[Chrome 应用商店](https://chromewebstore.google.com/detail/browserpaw/kdghgnagnmhiajodpddfjelnfcdmdkac)** 或 **[Microsoft Edge 加载项商店](https://microsoftedge.microsoft.com/addons/detail/browserpaw/kicdjjpdheljnbcoepjpaaecjlinobfo)** 安装 BrowserPaw 并固定到工具栏。无需开启开发者模式，也无需手动加载解压目录。

### 2. 连接本地桥接（双轨任选其一）

#### 方式 A：复制提示词给你的 AI Agent（推荐）

把下面这段提示词复制给你的 AI Agent，它会按 [Agent 主导安装指南](skills/browserpaw/references/SETUP-GUIDE.md) 完成终端步骤并自动核验连接。

```text
请在这台电脑上安装 BrowserPaw。按照 skills/browserpaw/references/SETUP-GUIDE.md 中的 Agent 主导安装指南完整执行：
1. 确认 Node.js >= 22.6.0。
2. 全局安装 browserpaw@latest，或使用我的宿主插件自带的 CLI。
3. 运行 browserpaw setup，自动为 Chrome 应用商店扩展 ID 注册 com.browserpaw.nativehost。
4. 若我尚未安装商店扩展，给我 Chrome 应用商店安装链接并等我确认。
5. 轮询 browserpaw status --json 直到 data.connected 为 true，并运行 browserpaw doctor 确认无异常项。
6. 提醒我把 BrowserPaw 固定到 Chrome 工具栏，并完成“欢迎设置助手”。
不要让我执行终端命令。
```

#### 方式 B：手动终端

```sh
npm install -g browserpaw@latest
browserpaw setup
browserpaw status
```

`browserpaw@5.2.0` 会自动将 Chrome 应用商店扩展 ID（`kdghgnagnmhiajodpddfjelnfcdmdkac`）与 Microsoft Edge 加载项商店扩展 ID（`kicdjjpdheljnbcoepjpaaecjlinobfo`）连同本地解压回退目录（`~/.browserpaw/extension`）一并注册到 Native Messaging 白名单；使用 Edge 时可执行 `browserpaw setup --browser edge`（或 `--browser all`）。

### 3. 完成首次引导

安装后在扩展内完成三步**欢迎设置助手**，确认本地桥接状态、工具栏固定状态及初始工作流偏好（含可选的国内镜像加速插件市场）。

| 安装方式                       | 适用场景                                                        | 入口                                                                            |
| :----------------------------- | :-------------------------------------------------------------- | :------------------------------------------------------------------------------ |
| **Chrome 商店 + 全局 CLI**     | Codex、Claude Code、Cursor、Windsurf、DSH 等日常主力使用        | 商店安装 + `npm install -g browserpaw@latest && browserpaw setup`               |
| **`npx` 或项目级 Skill**       | 不全局安装，或按工作区安装技能（`./.agents/skills/browserpaw`） | 商店安装 + `npx browserpaw@latest setup --skill-scope project`                  |
| **官方客户端插件**             | 通过宿主原生插件管理器安装（只读基础技能 + CLI）                | 见下方 [官方客户端插件](#官方客户端插件)                                        |
| **Chromium / 离线 / 源码构建** | 加载解压扩展、离线 `.tgz` 或开发者源码调试                      | 见 [完整安装指南](INSTALL.md#advanced-unpacked-chromium-offline--source-builds) |

- **常用选项：** `--skill-scope user`（默认）、`--skill-scope project`、`--skill-dir DIR`、`--no-skill`、`--browser chromium`。
- **升级与迁移：** Chrome 应用商店版会自动更新。CLI 按需调用时（无常驻后台）每 24 小时最多检查一次 npm，校验 SHA-512 完整性后自动刷新受管宿主、内置配方与基础 Skill（可通过 `BROWSERPAW_NO_AUTO_UPDATE=1` 或 `BROWSERPAW_NO_UPDATE_CHECK=1` 关闭）。从旧版解压扩展切到商店版的步骤见 [v5 升级指南](INSTALL.md#upgrade-an-existing-v5-installation)。

## 界面一览

BrowserPaw 内置全新本地设置中心与紧凑工具栏快捷弹窗，采用 macOS 视觉体系与浅色/深色自适应外观，全程零云端埋点。_以下截图展示演示示例数据。_

|                              实时控制与站点策略                               |                         本地学习                         |
| :---------------------------------------------------------------------------: | :------------------------------------------------------: |
|    ![BrowserPaw 实时控制与站点策略](docs/images/readme/control-policy.png)    | ![BrowserPaw 本地学习](docs/images/readme/learning.png)  |
| 工具栏弹窗与设置页实时双向同步，支持跨重启持久暂停与 64 个域名允许/阻止列表。 | 可选开启，学习重复工作流，并设置学习计划和数据保留期限。 |

|                             内置只读工作流插件市场                              |                      原生深色模式与无密备份还原                      |
| :-----------------------------------------------------------------------------: | :------------------------------------------------------------------: |
|           ![BrowserPaw 插件市场](docs/images/readme/marketplace.png)            | ![BrowserPaw 深色模式与备份还原](docs/images/readme/dark-backup.png) |
| 21 个经校验的只读站点工作流（社交、代码、视频、社区、学术），支持可选镜像加速。 |   自适应深色界面与自动剔除敏感凭据的便携 JSON 配置备份导入/导出。    |

<details>
<summary><strong>首次安装三步欢迎设置助手</strong></summary>
<br />
<p align="center">
  <img src="docs/images/readme/welcome.png" alt="BrowserPaw 欢迎设置助手" width="90%" />
</p>
</details>

## 为什么选择 BrowserPaw

```text
AI Agent（读取 SKILL.md）
   │
   ▼
browserpaw CLI  ──(本地回环 HTTP + Bearer Token)──▶  Native Host (com.browserpaw.nativehost)
                                                            │
                                               (Chrome Native Messaging)
                                                            ▼
                                                Chrome 扩展 (MV3)  ──▶  你正在使用的 Chrome 标签页
```

- **复用真实登录态，不挤占上下文**：直接沿用日常 Chrome 的登录会话、Cookie 与扩展，用精简 CLI 命令和紧凑 JSON/文本回执替代几十个冗余 MCP Schema。
- **严格本地控制与安全围栏**：在工具栏弹窗一键暂停 Agent 控制，或在设置页开启跨重启持久暂停与最多 64 个域名的白名单/黑名单，不影响你的正常浏览。
- **诊断默认脱敏**：`network list` 默认遮蔽 URL 查询参数值与认证凭据（`--reveal` 仅在直连终端显示，落盘回执始终脱敏）。
- **自学习本地工作流**：受信任内置配方与自学习站点工作流统一存放于 `~/.browserpaw`（`skills/`、`recipes/`、`learned-index.json`），与只读插件包完全解耦。

## 官方客户端插件

四个官方客户端插件均与规范基础技能 `skills/browserpaw/` 及 v5 CLI 保持同步。在 Chrome 应用商店安装一次扩展后，按你使用的宿主选择对应集成即可：

| 客户端               | 插件目录                                                         | 集成能力                                                                                 | 安装方式                                                                                                                                                              |
| :------------------- | :--------------------------------------------------------------- | :--------------------------------------------------------------------------------------- | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **DeepSeek Harness** | [plugins/browserpaw-dsh](plugins/browserpaw-dsh/README.md)       | 一键安装 `browserpaw` npm 包 + 只读基础技能 + 读取 `~/.browserpaw` 自学习工作流表        | `dsh plugin --profile web add dsh-browserpaw` 后运行 `dsh plugin --profile web exec browserpaw setup --no-skill`                                                      |
| **Hermes Agent**     | [plugins/browserpaw-hermes](plugins/browserpaw-hermes/README.md) | 只读 `browserpaw:browserpaw` 技能 + 统一 `browserpaw` CLI 工具 + `MEDIA:` 截图路径输出   | `npm i -g browserpaw@latest && browserpaw setup --no-skill` + `hermes plugins install GoldenLoaf24h/browserpaw#plugins/browserpaw-hermes`                             |
| **Claude Code**      | [plugins/browserpaw-claude](plugins/browserpaw-claude/README.md) | 只读基础技能 + `SessionStart` 钩子（检测 CLI 并注入 `~/.browserpaw` 自学习工作流上下文） | `npm i -g browserpaw@latest && browserpaw setup --no-skill` + `claude plugin marketplace add GoldenLoaf24h/browserpaw && claude plugin install browserpaw@browserpaw` |
| **ChatGPT / Codex**  | [plugins/browserpaw](plugins/browserpaw/README.md)               | Portable Agent Plugins v1.0.0 只读基础技能与图标包（无钩子）                             | `npm i -g browserpaw@latest && browserpaw setup --no-skill` + `codex plugin marketplace add GoldenLoaf24h/browserpaw && codex plugin add browserpaw@browserpaw`       |

各宿主插件规范的能力边界与官方依据详见 [插件兼容性与规范边界](docs/development/PLUGIN_COMPATIBILITY.md)。

## 常用工作流与命令

```text
browserpaw status
browserpaw help
browserpaw search "网络"
browserpaw task start research --json
browserpaw open https://example.com --task TASK_ID
browserpaw observe --task TASK_ID
browserpaw text --task TASK_ID
browserpaw screenshot --task TASK_ID --out page.png
browserpaw task finish --task TASK_ID
```

通过 `browserpaw help data` 查看历史、书签、下载记录、存储和 Cookie 命令；通过 `browserpaw help debug` 查看网络抓包、控制台、性能、设备模拟、PDF 和 CDP 命令。完整参考见 [命令参考](docs/COMMANDS.md) 与 [Agent Skill](skills/browserpaw/SKILL.md)。

<details>
<summary><strong>任务预算、配方录制、脱敏与维护详情</strong></summary>

- **任务页数预算与双重站点策略**：使用 `task start --max-pages N` 设置页数预算（`1..32`，默认 `8`），`task status` 输出 `data.task.maxPages` 与 `data.task.domainPolicy`。任务命令必须同时满足扩展站点策略和任务域名规则。
- **进度心跳与本地回执**：长耗时命令在 5 秒后向 `stderr` 输出阶段心跳（`--progress` 为 1 秒，`--quiet` 静默），`--json` 下 `stdout` 保持合法 JSON。失败、阻断、未知或取消的回执始终包含 `resultPath`。
- **配方检索与交互式录制**：用 `browserpaw recipe find <关键词>` / `browserpaw recipe list` 发现内置只读配方并用 `browserpaw recipe run ID key=value...` 运行；在任务中用 `recipe record` 录制可重放工作流，用 `recipe save` / `recipe patch` / `recipe validate ID` 管理与激活候选。详见 [录制与重放](skills/browserpaw/references/recipe-contract.md#record-check-and-share)。
- **诊断与干净卸载**：用 `browserpaw doctor` 诊断连接，用 `browserpaw doctor --fix` 修复 `com.browserpaw.nativehost` 注册；使用解压版时可通过 `browserpaw status --extension-dir DIR --strict-build` 核对构建指纹。执行 `browserpaw uninstall` 移除宿主注册并保留 `~/.browserpaw` 工作流（加 `--purge` 一并清理本地数据，同时在 `chrome://extensions` 移除扩展）。

</details>

## 安全、隐私与更多文档

- [安全策略（SECURITY.md）](SECURITY.md) — 支持版本、回环鉴权、SSRF 与敏感路径防护及漏洞上报方式
- [隐私政策（PRIVACY.md）](PRIVACY.md) — 本地优先边界、更新检查说明与 Chrome 权限说明
- [安装指南](INSTALL.md) · [v5 迁移指南](docs/MIGRATION.zh-CN.md) · [命令参考](docs/COMMANDS.md) · [故障排查](docs/TROUBLESHOOTING.zh-CN.md) · [插件兼容性](docs/development/PLUGIN_COMPATIBILITY.md) · [发布记录](docs/releases/README.md)

## 许可证

本项目采用 [AGPL-3.0-or-later](LICENSE) 开源许可。
