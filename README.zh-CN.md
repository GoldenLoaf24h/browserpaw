<div align="center">
  <img src="docs/images/logo.png" alt="BrowserPaw" width="88" height="88" />
  <h1>BrowserPaw</h1>
  <p><strong>用你选的 Agent，操作你常用的浏览器。</strong><br />沿用现有浏览器配置和登录状态，无需迁移数据。</p>
  <p>
    <a href="https://chromewebstore.google.com/detail/browserpaw/kdghgnagnmhiajodpddfjelnfcdmdkac"><img src="docs/images/readme/badge-chrome-web-store.svg" alt="前往 Chrome 应用商店安装" height="48" /></a>
    &nbsp;&nbsp;
    <a href="https://microsoftedge.microsoft.com/addons/detail/browserpaw/kicdjjpdheljnbcoepjpaaecjlinobfo"><img src="docs/images/readme/badge-edge-addons.svg" alt="前往 Microsoft Edge 加载项安装" height="48" /></a>
  </p>
  <p>
    <a href="https://www.npmjs.com/package/browserpaw"><img src="https://img.shields.io/npm/v/browserpaw?style=flat&label=npm&color=1d1d1f" alt="npm 版本" /></a>
    <a href="INSTALL.md"><img src="https://img.shields.io/badge/Node.js-%3E%3D22.6-3c873a?style=flat" alt="Node.js 22.6 及以上" /></a>
    <a href="LICENSE"><img src="https://img.shields.io/badge/License-AGPL--3.0-6e7681?style=flat" alt="AGPL-3.0 许可证" /></a>
  </p>
  <p>
    <a href="#为什么选择-browserpaw">为什么选择</a>
    &nbsp;·&nbsp;
    <a href="#快速开始">快速开始</a>
    &nbsp;·&nbsp;
    <a href="#常用工作流与命令">工作流</a>
    &nbsp;·&nbsp;
    <a href="#界面一览">界面一览</a>
    &nbsp;·&nbsp;
    <a href="#官方客户端插件">客户端插件</a>
    &nbsp;·&nbsp;
    <a href="INSTALL.md">完整安装指南</a>
    &nbsp;·&nbsp;
    <a href="README.md">English</a>
  </p>
  <br />
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/readme/hero-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="docs/images/readme/hero-light.png" />
    <img src="docs/images/readme/overview.png" alt="BrowserPaw 设置中心展示活动指标对比图和八周热力图" width="100%" />
  </picture>
  <p><sub>基于 Native Messaging 的 Chrome &amp; Edge 本地回环桥接 · 零云端中转 · <em>截图中的统计数据为演示示例。</em></sub></p>
</div>

BrowserPaw 通过轻量扩展和本地命令行，把 Codex、Claude Code、Cursor 等支持命令执行的 Agent 接入你正在用的桌面浏览器。Agent 独立运行，沿用浏览器已有的配置和登录状态。常规操作通过页面结构和元素引用精准定位。页面缺少可用目标时，Agent 可以根据截图按坐标点击或拖动。内置市场还提供 GitHub、YouTube、arXiv 等站点的只读工作流。

## 为什么选择 BrowserPaw

| 对比维度         | BrowserPaw（v5 CLI + Skill）                             | 传统 Browser MCP                           | 无头浏览器（Playwright / Puppeteer） |
| :--------------- | :------------------------------------------------------- | :----------------------------------------- | :----------------------------------- |
| **登录态与扩展** | 直接复用日常 Chrome / Edge 登录会话、Cookie 与扩展       | 视具体实现而定                             | 需重新登录或维护独立 Profile         |
| **上下文开销**   | 仅加载精简 Agent Skill，按需返回紧凑 JSON 回执或文件路径 | 每轮注入数十个 Tool Schema，持续挤占上下文 | 需编写或封装自动化脚本               |
| **人类可控性**   | 工具栏一键暂停、跨重启锁定、64 个域名黑白名单            | 多数缺乏浏览器端即时熔断开关               | 后台运行，难以实时人工介入           |
| **隐私与安全**   | 纯本地 Native Messaging 回环，诊断日志默认脱敏           | 部分依赖额外中转或默认明文日志             | 本地运行，但易触发反爬风控           |

```text
AI Agent（读取 SKILL.md）
   │
   ▼
browserpaw CLI  ──(本地回环 HTTP + Bearer Token)──▶  Native Host (com.browserpaw.nativehost)
                                                            │
                                               (浏览器 Native Messaging)
                                                            ▼
                                           Chrome / Edge 扩展 (MV3)  ──▶  你正在使用的浏览器标签页
```

- **严格本地控制与安全围栏**：在工具栏弹窗一键暂停 Agent 控制，或在设置页开启跨重启持久暂停与最多 64 个域名的白名单/黑名单，不影响你的正常浏览。
- **诊断默认脱敏**：`network list` 默认遮蔽 URL 查询参数值与认证凭据（`--reveal` 仅在直连终端显示，落盘回执始终脱敏）。
- **自学习本地工作流**：受信任内置配方与录制的工作流统一存放于 `~/.browserpaw`（`skills/`、`recipes/`、`learned-index.json`），与只读客户端插件包完全解耦。

## 快速开始

需要 **Node.js 22.6+** 以及 Windows、macOS 或 Linux 桌面版 **Google Chrome**、**Microsoft Edge** 或 **Chromium**。

### 1. 安装浏览器扩展

点击页面顶部的 **Chrome Web Store** 或 **Microsoft Edge** 商店安装标签即可一键安装并固定到浏览器工具栏——无需开启开发者模式，也无需手动加载解压目录。（Chromium 或离线解压加载方式见 [进阶构建说明](INSTALL.md#advanced-unpacked-chromium-offline--source-builds)。）

### 2. 连接本地桥接（双轨任选其一）

#### 方式 A：复制提示词给你的 AI Agent（推荐）

将下方自包含提示词直接发给你的 AI Agent（Codex、Claude Code、Cursor、Windsurf、Hermes、DSH 等）。提示词自带仓库地址与完整步骤，Agent 会自动完成终端安装并核验连接：

```text
请在这台电脑上安装并验证 BrowserPaw（https://github.com/GoldenLoaf24h/browserpaw），不要让我手动执行终端命令。如需参考完整规范可查阅：https://github.com/GoldenLoaf24h/browserpaw/blob/main/skills/browserpaw/references/SETUP-GUIDE.md

执行步骤：
1. 确认 Node.js >= 22.6.0（`node -v`），若版本过低请停止并提示我升级。
2. 通过 npm 全局安装 `browserpaw@latest`，或使用我的宿主插件自带的 CLI。
3. 运行 `browserpaw setup` 注册 `com.browserpaw.nativehost`（Microsoft Edge 加 `--browser edge`，Chromium 加 `--browser chromium`，多浏览器加 `--browser all`）。Chrome 应用商店与 Microsoft Edge 加载项的官方扩展 ID 均已内置自动注册。
4. 若我尚未安装浏览器扩展，给我对应的商店链接——Chrome 应用商店（https://chromewebstore.google.com/detail/browserpaw/kdghgnagnmhiajodpddfjelnfcdmdkac）或 Microsoft Edge 加载项（https://microsoftedge.microsoft.com/addons/detail/browserpaw/kicdjjpdheljnbcoepjpaaecjlinobfo）——并等我确认。
5. 轮询 `browserpaw status --json` 直到 `data.connected` 为 `true`，再运行 `browserpaw doctor` 确认无异常项。
6. 提醒我把 BrowserPaw 固定到浏览器工具栏，并完成“欢迎设置助手”。
```

#### 方式 B：手动终端

```sh
npm install -g browserpaw@latest
browserpaw setup            # Edge 加 --browser edge | Chromium 加 --browser chromium | 全部加 --browser all
browserpaw status
```

### 3. 完成首次引导

安装后在扩展内完成三步**欢迎设置助手**，确认本地桥接状态、工具栏固定状态及初始工作流偏好（含可选的国内镜像加速插件市场）。

- **需要 `npx`、项目级 Skill、Edge/Chromium、离线包或升级步骤？** 请查阅完整 **[安装指南（INSTALL.md，英文）](INSTALL.md)**（[v5 升级与商店迁移](INSTALL.md#upgrade-an-existing-v5-installation) · [解压版 / Chromium / 离线 / 源码构建](INSTALL.md#advanced-unpacked-chromium-offline--source-builds)）。
- **从 v4.x 升级？** BrowserPaw v5 已由旧版 MCP 服务、REPL 与 Jev 切换为统一的 `browserpaw` CLI 与标准 Agent Skill。请阅读 [v5 迁移指南](docs/MIGRATION.zh-CN.md)（[English](docs/MIGRATION.md)）或让你的 Agent 自动迁移。

## 常用工作流与命令

```sh
# 1. 启动带页数预算与双重站点策略的任务（默认最多 8 页）
browserpaw task start research --max-pages 8 --json

# 2. 打开页面、获取语义元素引用、提取正文或截图
browserpaw open https://example.com --task TASK_ID
browserpaw observe --task TASK_ID
browserpaw text --task TASK_ID
browserpaw screenshot --task TASK_ID --out page.png
browserpaw task finish --task TASK_ID

# 3. 检索并运行内置只读配方，或录制可复用工作流
browserpaw recipe find "github"
browserpaw recipe run RECIPE_ID key=value
```

通过 `browserpaw help` 查看全部命令，`browserpaw help data` 查看历史、书签、下载、存储和 Cookie 命令，`browserpaw help debug` 查看网络抓包、控制台、性能、设备模拟、PDF 和 CDP 命令。完整参考见 [命令参考](docs/COMMANDS.md) 与 [Agent Skill](skills/browserpaw/SKILL.md)。

<details>
<summary><strong>任务预算、配方录制、诊断与维护详情</strong></summary>

- **任务页数预算与双重站点策略**：使用 `task start --max-pages N` 设置页数预算（`1..32`，默认 `8`），`task status` 输出 `data.task.maxPages` 与 `data.task.domainPolicy`。任务命令必须同时满足扩展站点策略和任务域名规则。
- **进度心跳与本地回执**：长耗时命令在 5 秒后向 `stderr` 输出阶段心跳（`--progress` 为 1 秒，`--quiet` 静默），`--json` 下 `stdout` 保持合法 JSON。失败、阻断、未知或取消的回执始终包含 `resultPath`。
- **交互式配方录制**：在任务中用 `recipe record` 录制可重放工作流，用 `recipe save` / `recipe patch` / `recipe validate ID` 管理与激活只读候选。详见 [录制与重放](skills/browserpaw/references/recipe-contract.md#record-check-and-share)。
- **诊断与干净卸载**：用 `browserpaw doctor` 诊断连接，用 `browserpaw doctor --fix` 修复 `com.browserpaw.nativehost` 注册。执行 `browserpaw uninstall` 移除宿主注册并保留 `~/.browserpaw` 工作流（加 `--purge` 一并清理本地数据）。

</details>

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

## 官方客户端插件

四个官方客户端插件均与规范基础技能 `skills/browserpaw/` 及 v5 CLI 保持同步。安装一次浏览器扩展后，按你使用的宿主选择对应集成（完整分步命令见 [INSTALL.md](INSTALL.md#official-client-plugins)）：

| 客户端               | 插件目录                                                         | 集成能力                                                                                 | 安装指引                                                          |
| :------------------- | :--------------------------------------------------------------- | :--------------------------------------------------------------------------------------- | :---------------------------------------------------------------- |
| **DeepSeek Harness** | [plugins/browserpaw-dsh](plugins/browserpaw-dsh/README.md)       | 自动捆绑 `browserpaw` npm CLI + 只读基础技能 + `~/.browserpaw` 自学习工作流表            | [DSH 安装](INSTALL.md#deepseek-harness)                           |
| **Hermes Agent**     | [plugins/browserpaw-hermes](plugins/browserpaw-hermes/README.md) | 只读 `browserpaw:browserpaw` 技能 + 统一 `browserpaw` CLI 工具 + `MEDIA:` 截图路径输出   | [Hermes 安装](INSTALL.md#hermes-agent)                            |
| **Claude Code**      | [plugins/browserpaw-claude](plugins/browserpaw-claude/README.md) | 只读基础技能 + `SessionStart` 钩子（检测 CLI 并注入 `~/.browserpaw` 自学习工作流上下文） | [Claude Code 安装](INSTALL.md#claude-code)                        |
| **ChatGPT / Codex**  | [plugins/browserpaw](plugins/browserpaw/README.md)               | Portable Agent Plugins v1.0.0 只读基础技能与图标包（无钩子）                             | [Codex 安装](INSTALL.md#chatgpt--codex-portable-agent-plugins-v1) |

各宿主插件规范的能力边界与官方依据详见 [插件兼容性与规范边界](docs/development/PLUGIN_COMPATIBILITY.md)。

## 安全、隐私与更多文档

- [安全策略（SECURITY.md）](SECURITY.md) — 支持版本、回环鉴权、SSRF 与敏感路径防护及漏洞上报方式
- [隐私政策（PRIVACY.md）](PRIVACY.md) — 本地优先边界、更新检查说明与浏览器权限说明
- [安装指南](INSTALL.md) · [v5 迁移指南](docs/MIGRATION.zh-CN.md) · [命令参考](docs/COMMANDS.md) · [故障排查](docs/TROUBLESHOOTING.zh-CN.md) · [插件兼容性](docs/development/PLUGIN_COMPATIBILITY.md) · [发布记录](docs/releases/README.md)

## 许可证

本项目采用 [AGPL-3.0-or-later](LICENSE) 开源许可。
