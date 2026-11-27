# 流光 RSS 阅读器 / Lumina RSS Reader

简洁、高性能的跨浏览器 Manifest V3 RSS / Atom / JSON Feed 阅读器扩展，支持 **Chromium（Chrome / Edge / Brave / Arc）** 与 **Firefox（112+）**。默认简体中文界面，支持一键切换英文。

## 特性亮点 / Features

- **多格式订阅解析**：纯 JS 零依赖解析器，支持 RSS 2.0、RSS 1.0 (RDF)、Atom 1.0、JSON Feed 1.0/1.1；单个订阅源单次解析上限 1000 条，异常源不会撑爆内存。
- **网页订阅源自动嗅探**：点击工具栏图标自动识别当前网页的 RSS/Atom 订阅链接并一键订阅。
- **智能文章过滤与筛选**：支持关键词与 `/正则/` 规则（可按标题/摘要/作者与指定订阅源生效），提供**屏蔽隐藏、自动标为已读、自动收藏、高亮标记**四种动作，并支持按时间范围（24 小时 / 7 天 / 30 天）与新旧排序快速筛选。
- **三栏全页阅读器**：支持分组管理、未读/收藏视图、实时防抖搜索、分页渲染、正文字号调节、深浅色与跟随系统主题。
- **高性能与低资源占用**：
  - 元数据与正文分离存储，正文按 `body:<id>` 键按需读取；LRU 缓存同时受条数与字节数双上限约束。
  - 已读 / 收藏等轻量变更只重写 `articles`，连续「打开即已读」还会合并成一次批量写入，避免整表反复落盘。
  - 侧边栏与文章列表按内容签名做差量渲染：没有实际变化时不重建 DOM，收藏夹图标不重复请求，滚动位置保持不变。
  - HTTP `ETag` / `Last-Modified`（`304 Not Modified`）条件刷新，无变化时零写入。
  - 刷新按「最久未更新优先」排队；单轮网络耗时超过 3 分钟自动收尾并落盘，避免后台被浏览器回收后白跑一趟。
  - 流式字节上限防护（单源 5MB）+ 统一串行状态写队列 + 存储配额不足时的分级降级。
- **中英文双语**：默认简体中文，弹窗与阅读器内随时一键切换 `中文 / EN`。
- **OPML 导入导出 & 快捷键**：支持标准 OPML 2.0 迁移；快捷键 `J`/`K` 切换、`M` 已读、`S` 收藏、`O` 原文、`R` 刷新、`/` 搜索。

## 安全设计 / Security

- 正文经过**双层清洗**：正则清洗（移除 `script`/`style`/`iframe`/`svg`/`form` 等元素与所有 `on*`、内联样式、`srcset`、`formaction` 等属性）后，再用 `DOMParser` 构建 DOM 并二次遍历清除，两层共用同一份禁用清单。
- 链接协议白名单：`http(s)`、锚点、`mailto:`（仅 `href`）、`data:image/*;base64`（仅 `img src`）；其余（如 `javascript:`、实体编码绕过）一律替换为 `#`，外链强制 `target="_blank" rel="noopener noreferrer"`。
- 过滤规则的正则带 ReDoS 防护：拒绝嵌套量词（如 `(a+)+`），匹配输入长度截断，非法正则自动回退为字面量匹配。
- 抓取订阅源统一使用 `credentials: 'omit'`，不携带任何 Cookie，且限制响应体大小与请求超时。

## 权限说明 / Permissions

| 权限 | 用途 |
| --- | --- |
| `storage`、`unlimitedStorage` | 保存订阅元数据与文章；正文缓存可能超出默认 10 MB 配额 |
| `alarms` | 定时后台刷新订阅源 |
| `notifications` | 新文章桌面通知（默认关闭，可在设置中开启） |
| `activeTab`、`scripting` | 点击图标时读取当前页 `<link rel="alternate">` 以嗅探订阅源 |
| `host_permissions: <all_urls>` | 抓取任意站点的订阅源（不读取页面内容，仅按需注入嗅探脚本） |

## 项目结构 / Layout

```
src/
├─ background.js        # 后台：定时刷新、抓取解析、状态写队列、消息路由
├─ popup.html/js        # 工具栏弹窗：未读预览、订阅源嗅探、快速订阅
├─ reader.html/js/css   # 三栏全屏阅读器
├─ lib/
│  ├─ parser.js         # RSS 2.0 / RSS 1.0 / Atom / JSON Feed 解析
│  ├─ sanitizer.js      # 正文清洗（正则 + DOM 双层）与摘要生成
│  ├─ http.js           # 流式限长读取、BOM/Content-Type/XML/HTML 字符集识别
│  ├─ filters.js        # 过滤规则引擎（关键词 / 正则 / ReDoS 防护）
│  ├─ view.js           # 纯逻辑：列表筛选、未读计数、渲染差量签名
│  ├─ storage.js        # 存储读写、配额降级、角标去重
│  ├─ opml.js           # OPML 2.0 导入导出
│  ├─ i18n.js           # 中英文文案与时间格式化
│  └─ browser-api.js    # Chromium / Firefox API 兼容层
├─ styles/theme.css     # 设计令牌、主题、动效偏好
└─ _locales/            # 扩展名称与描述的多语言
```

`src/lib/view.js` 与 `src/lib/http.js` 不依赖任何浏览器 API，因此 `npm test` 可以直接覆盖
列表筛选、未读计数、渲染差量签名、字符集识别与限长读取等关键逻辑。

## 本地构建与安装 / Local Build & Install

需要 Node.js 20+（开发与 CI 使用 24 LTS；零第三方 npm 依赖）：

```bash
# 运行单元测试、语法检查、manifest 与构建产物校验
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

1. **插件版本号 (`version`)**：填写本次发布版本号（格式如 `1.2.0`，可带 `v` 前缀）；**留空则自动使用 `package.json` 的 `version`**。构建时会写入 Chromium 与 Firefox 的 `manifest.json`。
2. **是否推送到 GitHub Releases (`publish_release`)**：
   - 不勾选（默认 `false`）：仅运行测试并构建，产物保留在 Workflow Artifacts 中供下载。
   - 勾选（`true`）：测试与构建通过后，自动创建 Tag `v<版本号>` 并将 Chromium 与 Firefox ZIP 产物发布到 GitHub Releases。

推送到 `main` / `master` 或提交 PR 时也会自动执行测试与构建（不发布 Release）。

CI 使用 Node 24 LTS 运行时；action 均固定为 Node 24 原生的大版本
（`actions/checkout@v7`、`actions/setup-node@v7`、`actions/upload-artifact@v7`），
因此在 GitHub Actions 的 Node 20 弃用过渡期不会出现运行时强制升级告警。
构建产物缺失时 `upload-artifact` 会直接失败（`if-no-files-found: error`），
避免「构建成功但没有包」的静默失败。
