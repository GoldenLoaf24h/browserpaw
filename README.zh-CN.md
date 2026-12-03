# BrowserPaw

[English](README.md)

BrowserPaw 让任意具备命令执行能力的 AI Agent 通过命令行高效、确定地操控你正在使用的桌面版 Chrome 或 Chromium——直接复用已登录状态、Cookie 与浏览器扩展，无需另起无头浏览器，也不会用几十个 MCP Schema 挤占 Agent 上下文。

Agent 阅读标准 Agent Skill 后即可通过认证的本地回环桥接（`com.browserpaw.nativehost`）运行精简的 `browserpaw` CLI 命令，并获得紧凑的 JSON/文本回执，或截图、Trace 与导出文件的本地路径。

> **从 v4.x 升级？** BrowserPaw v5.0.0 已由 MCP 服务、REPL 与 Jev 切换为统一的 `browserpaw` CLI、标准 Agent Skill 与 v5 客户端插件。请阅读 [v5.0.0 迁移指南](docs/MIGRATION.zh-CN.md)（[English](docs/MIGRATION.md)）完成迁移，或直接让你的 Agent 阅读 `docs/MIGRATION.zh-CN.md` 代为执行迁移配置。

## 双轨安装（推荐：复制提示词给 AI Agent，或使用手动终端）

需要 **Node.js 22.6+** 与 Windows、macOS 或 Linux 桌面版 Chrome 或 Chromium。两条路径任选其一，最终都会得到相同的 `5.1.0` 扩展与 Native Messaging 宿主注册。

### 方式 A：复制提示词给你的 AI Agent（推荐）

把下面这段提示词复制给你的 AI Agent。它会按 [Agent 主导安装指南](skills/browserpaw/references/SETUP-GUIDE.md) 完成终端操作，只留给你一次浏览器点击。

```text
请在这台电脑上安装 BrowserPaw。按照 skills/browserpaw/references/SETUP-GUIDE.md 中的 Agent 主导安装指南完整执行：
1. 确认 Node.js >= 22.6.0。
2. 安装 browserpaw CLI，或使用我的宿主插件自带的 CLI。
3. 运行 browserpaw setup，并把已暂存的扩展目录复制到我的剪贴板。
4. 只给我一行提示：打开 chrome://extensions，开启开发者模式，点击“加载已解压的扩展程序”，然后粘贴已复制的路径。
5. 轮询 browserpaw status --json，直到 data.connected 为 true 且 data.extension.buildId 与 browserpaw-build.json 一致。
6. 帮我把 BrowserPaw 固定到 Chrome 工具栏，并完成“欢迎设置助手”。
不要让我执行终端命令。
```

Agent 会完成 CLI 安装、`setup` 和剪贴板路径准备。你唯一的浏览器操作是在 `chrome://extensions` 点击**加载已解压的扩展程序**并粘贴路径。扩展加载后，请完成**欢迎设置助手**：它会自动检测是否已固定到工具栏，并提供可选的国内镜像插件市场。

### 方式 B：手动终端

```sh
npm install -g browserpaw@latest
browserpaw setup
```

随后在浏览器打开 `chrome://extensions`（Chromium 为 `chromium://extensions`），开启**开发者模式**，点击**加载已解压的扩展程序**，选择 `setup` 输出的扩展目录（默认 `~/.browserpaw/extension`，Windows 为 `%USERPROFILE%\.browserpaw\extension`）。运行 `browserpaw status --json` 验证连接，再固定 BrowserPaw 并完成**欢迎设置助手**。

> 日常安装使用 npm 的 `latest` 版本。测试本地 5.1.0 候选包时，运行 `npx --yes --package /path/to/browserpaw-5.1.0.tgz browserpaw setup`。

| 安装方式                          | 适用场景                                                      | 命令                                                   |
| :-------------------------------- | :------------------------------------------------------------ | :----------------------------------------------------- |
| **全局 Skill + npm CLI**          | Codex、Claude Code、Cursor、Windsurf、DSH 等日常主力使用      | `npm install -g browserpaw@latest && browserpaw setup` |
| **`npx` / 离线包 / 项目级 Skill** | 不全局安装或按工作区安装技能（`./.agents/skills/browserpaw`） | `npx browserpaw@latest setup --skill-scope project`    |
| **官方客户端插件**                | 通过宿主内置插件市场安装（只读基础技能 + npm CLI）            | 见下方 [客户端插件](#客户端插件持续同步支持)           |

- **常用安装参数：** `--skill-scope user`（默认）、`--skill-scope project`、`--skill-dir DIR`、`--no-skill` 以及 `--browser chromium`。
- 完整多路径安装说明与 Agent 协助安装指引见 [安装指南（INSTALL.md）](INSTALL.md)。
- **升级说明：** `browserpaw` 在按需调用时（无后台常驻守护进程）每 24 小时最多检查一次 npm 最新稳定版，校验 SHA-512 完整性与 tar 安全边界后自动安装至 `~/.browserpaw/cli-versions/`，并同步刷新受管 Native Host、内置配方与基础 Skill（可通过 `BROWSERPAW_NO_AUTO_UPDATE=1` 或 `BROWSERPAW_NO_UPDATE_CHECK=1` 关闭）。兼容的 `5.x` Chrome MV3 扩展仍为可选并在 `chrome://extensions` 手动更新或重载。[升级指南](INSTALL.md#upgrade-an-existing-v5-installation)

## 客户端插件（持续同步支持）

四个官方客户端插件均与规范技能源 `skills/browserpaw/` 和 v5 CLI 保持统一同步。基础技能以只读方式留在各客户端独立插件目录中，无需 Agent 修改；自学习、可演进的站点技能与配方统一保存在 `~/.browserpaw`，互不冲突。

| 客户端               | 插件目录                                                         | 集成能力                                                                                 | 安装方式                                                                                                                                                              |
| :------------------- | :--------------------------------------------------------------- | :--------------------------------------------------------------------------------------- | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **DeepSeek Harness** | [plugins/browserpaw-dsh](plugins/browserpaw-dsh/README.md)       | 一键安装 `browserpaw` npm 包 + 只读基础技能 + 读取 `~/.browserpaw` 自学习工作流表        | `dsh plugin --profile web add dsh-browserpaw` 后运行 `dsh plugin --profile web exec browserpaw setup --no-skill`                                                      |
| **Hermes Agent**     | [plugins/browserpaw-hermes](plugins/browserpaw-hermes/README.md) | 只读 `browserpaw:browserpaw` 技能 + 统一 `browserpaw` CLI 工具 + `MEDIA:` 截图路径输出   | `npm i -g browserpaw@latest && browserpaw setup --no-skill` + `hermes plugins install GoldenLoaf24h/browserpaw#plugins/browserpaw-hermes`                             |
| **Claude Code**      | [plugins/browserpaw-claude](plugins/browserpaw-claude/README.md) | 只读基础技能 + `SessionStart` 钩子（检测 CLI 并注入 `~/.browserpaw` 自学习工作流上下文） | `npm i -g browserpaw@latest && browserpaw setup --no-skill` + `claude plugin marketplace add GoldenLoaf24h/browserpaw && claude plugin install browserpaw@browserpaw` |
| **ChatGPT / Codex**  | [plugins/browserpaw](plugins/browserpaw/README.md)               | Portable Agent Plugins v1.0.0 只读基础技能与图标包（无钩子）                             | `npm i -g browserpaw@latest && browserpaw setup --no-skill` + `codex plugin marketplace add GoldenLoaf24h/browserpaw && codex plugin add browserpaw@browserpaw`       |

各宿主插件规范的能力边界与官方依据详见 [插件兼容性与规范边界](docs/development/PLUGIN_COMPATIBILITY.md)。

## 使用

通过 `browserpaw help data` 查看历史、书签、下载记录、存储和 Cookie 命令。通过 `browserpaw help debug` 查看网络抓包、控制台、性能、设备模拟、PDF 和 CDP 命令。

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

先运行 `browserpaw status` 确认连接，随后运行 `browserpaw help` 查看命令。多步工作用 `task start` 获取任务 ID，并在后续命令传入 `--task ID`。在现有页面工作时可通过 `tabs` 取得标签页 ID，然后传入 `--tab ID`。脚本使用 `browserpaw tabs --json` 并读取 `data.windows`。观察页面后再用 ref 操作，核实业务结果后运行 `task finish`。

用 `task start --max-pages N` 设置页数预算，取值为 1 到 32，默认 8 页。`task status` 显示页数预算及域名策略，对应 JSON 中的 `data.task.maxPages` 和 `data.task.domainPolicy`。扩展的**选项**页面可以跨浏览器重启暂停 Agent 控制，也可以配置站点允许列表或阻止列表。任务命令必须同时满足扩展和任务的域名规则，弹窗会显示当前设置。

`network list` 默认遮蔽 URL 查询参数的值以及 URL 中的认证凭据。直接运行 CLI 时，可加 `--reveal` 在终端查看原值。落盘回执仍然脱敏。

长时间命令会在 5 秒后向 `stderr` 输出当前请求阶段心跳。加 `--progress` 可从 1 秒开始输出，加 `--quiet` 可完全抑制心跳；使用 `--json` 时 `stdout` 仍保持有效 JSON。失败、阻断、结果未知或已取消的浏览器回执始终包含 `resultPath`，便于本地检查。

自学习的站点技能与保存的 CLI 工作流统一保存在 `~/.browserpaw`（`skills/`、`recipes/` 与 `learned-index.json`）。受信任的内置只读配方默认可通过 `browserpaw recipe find <关键词>` 或 `browserpaw recipe list` 直接检索（状态为 `bundled`），并在首次执行 `browserpaw recipe run ID key=value...` 时自动完成校验与激活；自定义或修补后的候选工作流可通过 `browserpaw recipe list --all` 查看，使用 `browserpaw recipe save FILE` 创建候选、`browserpaw recipe patch ID --step INDEX -- ARGS...` 修补单个步骤，并用 `browserpaw recipe validate ID` 校验只读候选后激活。未校验的候选不会进入自动路由，只有成功激活后才会刷新已安装 `SKILL.md` 的路由表。

在任务内用 `recipe record` 录制工作流，可记录填表、选择和点击等操作。保存后先审阅候选，并在重放时提供所需输入。交互式候选需显式运行，自动校验只会激活只读候选。详见 [录制与重放](skills/browserpaw/references/recipe-contract.md#record-check-and-share)。

## 故障排查与维护

- **核对桥接与构建版本**：运行 `browserpaw status --json`，将 `data.extension.buildId` 与 Chrome 已加载扩展目录中的 `browserpaw-build.json` 对比。用 `browserpaw status --extension-dir DIR --strict-build` 强制检查指定目录中的构建是否匹配，用 `browserpaw doctor` 诊断安装问题。
- **修复宿主注册**：运行 `browserpaw doctor --fix` 重新注册 `com.browserpaw.nativehost`。若从 v4 升级，请确认 Chrome 没有继续连接到已退役的 v4 `com.chromemcp.nativehost`（端口 `12306`）或旧版扩展目录。
- **干净卸载**：`browserpaw uninstall` 会移除宿主注册与受管扩展目录，默认保留 `~/.browserpaw` 中的自学习工作流；传入 `--purge` 可一并清理 `~/.browserpaw` 内的数据。

## 安全、隐私与更多文档

- [安全策略（SECURITY.md）](SECURITY.md) — 支持版本、回环鉴权、SSRF 与敏感路径防护及漏洞上报方式
- [隐私政策（PRIVACY.md）](PRIVACY.md) — 本地优先边界、更新检查说明与 Chrome 权限说明
- [安装指南](INSTALL.md) · [v5 迁移指南](docs/MIGRATION.zh-CN.md) · [命令参考](docs/COMMANDS.md) · [架构文档](docs/ARCHITECTURE.md) · [故障排查](docs/TROUBLESHOOTING.zh-CN.md) · [插件兼容性](docs/development/PLUGIN_COMPATIBILITY.md) · [发布记录](docs/releases/README.md)
