# 流光 RSS 阅读器 / Lumina RSS Reader

简洁、高性能的跨浏览器 Manifest V3 RSS / Atom / JSON Feed 阅读器扩展，支持 **Chromium（Chrome / Edge / Brave / Arc）** 与 **Firefox（112+）**。默认简体中文界面，支持一键切换英文。

## 特性亮点 / Features

- **多格式订阅解析**：纯 JS 零依赖解析器，支持 RSS 2.0、RSS 1.0 (RDF)、Atom 1.0、JSON Feed 1.0/1.1。
- **网页订阅源自动嗅探**：点击工具栏图标自动识别当前网页的 RSS/Atom 订阅链接并一键订阅。
- **三栏全页阅读器**：支持分组管理、未读/收藏视图、实时防抖搜索、分页渲染、正文字号调节、深浅色与跟随系统主题。
- **高性能与低资源占用**：元数据与文章正文分离存储、正文按需加载 + LRU 缓存、HTTP `ETag` / `Last-Modified` (`304 Not Modified`) 条件刷新、并发锁与原子状态合并。
- **中英文双语**：默认简体中文，弹窗与阅读器内随时一键切换 `中文 / EN`。
- **OPML 导入导出 & 快捷键**：支持标准 OPML 2.0 迁移；快捷键 `J`/`K` 切换、`M` 已读、`S` 收藏、`O` 原文、`R` 刷新、`/` 搜索。

## 本地构建与安装 / Local Build & Install

需要 Node.js 18+（零第三方 npm 依赖）：

```bash
# 运行单元测试与语法检查
npm test

# 构建默认版本 (1.0.0) 或指定版本
node scripts/build.mjs --version 1.0.0
```

构建完成后将在 `dist/` 目录生成：
- `dist/chromium/` 与 `dist/lumina-rss-reader-chromium-v1.0.0.zip`
- `dist/firefox/` 与 `dist/lumina-rss-reader-firefox-v1.0.0.zip`

### 加载到浏览器
- **Chrome / Edge / Brave**：打开 `chrome://extensions/`（Edge 为 `edge://extensions/`），开启**开发者模式**，点击**加载已解压的扩展程序**并选择 `dist/chromium/`。
- **Firefox**：打开 `about:debugging#/runtime/this-firefox`，点击**临时载入附加组件**并选择 `dist/firefox/manifest.json`。

## GitHub Actions 自动构建与发布 / Workflows Release

将本仓库推送到 GitHub 后，进入仓库的 **Actions → Build & Release Extension → Run workflow**：

1. **插件版本号 (`version`)**：填写本次发布版本号（默认 `1.0.0`，格式如 `1.2.0`），构建时会自动写入 Chromium 与 Firefox 的 `manifest.json`。
2. **是否推送到 GitHub Releases (`publish_release`)**：
   - 不勾选（默认 `false`）：仅运行测试并构建，产物保留在 Workflow Artifacts 中供下载。
   - 勾选（`true`）：测试与构建通过后，自动创建 Tag `v<版本号>` 并将 Chromium 与 Firefox ZIP 产物发布到 GitHub Releases。
