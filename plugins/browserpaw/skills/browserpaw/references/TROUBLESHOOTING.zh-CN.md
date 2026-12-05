# 故障排查

- 运行 `browserpaw doctor` 检查安装和连接，运行 `browserpaw doctor --fix` 修复注册。
- 首次安装建议直接从 Chrome 应用商店安装 BrowserPaw（`https://chromewebstore.google.com/detail/browserpaw/kdghgnagnmhiajodpddfjelnfcdmdkac`），再运行 `browserpaw setup`。若使用 Chromium 或离线解压版，则在 `chrome://extensions` 加载 `setup` 输出的目录，并在升级后手动重载。
- 同一个 Chrome 配置文件中只保留一份启用的 BrowserPaw 扩展；从旧解压版切到商店版时，请先移除或停用旧解压条目。
- 安装与调用需使用同一 `BROWSERPAW_HOME`。退出码 4 表示动作可能已发出，先观察页面再决定下一步。

## CLI 更新

- 仅使用 npx 时，将 `browserpaw` 替换为 `npx --yes browserpaw@latest`。
- CLI 按需每 24 小时检查 npm，将已验证的更新安装在 `~/.browserpaw/cli-versions/`，并刷新宿主、内置 Recipe 和托管 Skill。设为 `BROWSERPAW_NO_AUTO_UPDATE=1` 停用自动安装，设为 `BROWSERPAW_NO_UPDATE_CHECK=1` 停用检查。
- 停用自动更新后，如果标准错误流报告更新，在任务结束后提醒一次。运行 `browserpaw status` 检查已连接扩展版本；商店版会自动更新，解压版需按提示在 `chrome://extensions` 重载。
- 通过 Agent 客户端的插件管理器更新插件内置 Skill。
