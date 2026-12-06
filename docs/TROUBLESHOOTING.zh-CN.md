# 故障排查

先运行 `browserpaw doctor`，再按 [安装指南](../INSTALL.md) 核对扩展路径与宿主注册。其他连接与页面操作排查步骤见 [技能故障排查](../skills/browserpaw/references/TROUBLESHOOTING.zh-CN.md)。

## 扩展重载后仍是旧界面（如仍出现 Jev）或重载不生效

1. **确保同一配置仅启用一份扩展**：打开 `chrome://extensions`，确认没有同时启用 Chrome 应用商店版（`kdghgnagnmhiajodpddfjelnfcdmdkac`）与旧解压版扩展。若使用解压版，点击**详情**确认加载目录与 `~/.browserpaw/extension`（或 `browserpaw.local.json` 中的 `extensionSyncDir`）一致。
2. **核对 v5 宿主注册与商店白名单**：使用 `browserpaw@5.1.0` 及以上版本运行 `browserpaw doctor --fix`，确保 `com.browserpaw.nativehost` 已写入商店扩展 ID。v4 使用 `com.chromemcp.nativehost`（端口 `12306`），无法连接 v5 扩展；未连接时弹窗显示 **Offline**。
3. **本地源码交付按顺序执行（贡献者）**：`pnpm verify` → `pnpm build` → `pnpm build:deploy` → `pnpm verify:delivery`，然后按第 4 步手动重载扩展。`pnpm verify`、`pnpm build`、`pnpm build:extension` 均不读取 `browserpaw.local.json`，只会更新仓库内 `app/chrome-extension/.output/chrome-mv3`。`pnpm build:deploy` 把现有构建部署到配置的 Chrome 加载目录、依据 `browserpaw-build.json` 清理已删旧文件并校验部署凭据（不执行构建）；`pnpm verify:delivery` 仅做全量文件集与 SHA-256 校验（不修改文件）。
4. 关闭弹窗与 DevTools，在 `chrome://extensions` 点击**重新加载**。测试内容脚本时刷新测试标签页。解压版可将 `browserpaw status` 返回的构建 ID 与加载目录的 `browserpaw-build.json` 对照。完整步骤见 [开发规范](development/DEVELOPMENT.md#extension-build-deploy-and-reload-rules)。
