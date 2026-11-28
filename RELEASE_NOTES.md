# 流光 RSS 阅读器 · Lumina RSS Reader

干净、快速、跨浏览器的 RSS / Atom / JSON Feed 阅读器扩展，中文界面优先，随时切换英文。
支持 Chrome / Edge / Brave / Arc 与 Firefox 128+。

## 简介

为订阅而设计：没有账号、没有服务器、没有推荐算法，所有数据都留在你自己的浏览器里。

## 主要功能

- **全格式订阅**：RSS 2.0、RSS 1.0、Atom 1.0、JSON Feed 1.0/1.1。
- **网页订阅源嗅探**：打开任意网站点击工具栏图标，一键订阅该页提供的订阅源。
- **过滤规则**：关键词或正则，可按标题/摘要/作者与订阅源限定，支持屏蔽、自动已读、自动收藏、高亮。
- **三栏阅读器**：分组、未读与收藏视图、实时搜索、时间筛选、分页正文；
  三栏宽度可拖动分配（双击分隔条恢复默认），第二栏搜索与筛选可折叠，正文宽度与字号可调，
  订阅源图标可关闭改用统一灰色 RSS 图标；
  列表中右键点击文章标题可直接打开原文。
- **点击行为可选**：工具栏图标默认打开弹窗，也可设为直接进入完整阅读器。
- **数据留在本地**：不联网上报使用信息，抓取订阅源不携带 Cookie。

## 安装

- **Chrome / Edge / Brave / Arc**：解压 `chromium` 包 → 打开 `chrome://extensions/` → 开启开发者模式 → 加载已解压的扩展程序 → 选择解压后的目录。
- **Firefox 112+**：打开 `about:debugging#/runtime/this-firefox` → 临时载入附加组件 → 选择 `firefox` 包中的 `manifest.json`。

## 本次附件

| 文件 | 适用浏览器 |
| --- | --- |
| `lumina-rss-reader-chromium-v<版本>.zip` | Chrome / Edge / Brave / Arc |
| `lumina-rss-reader-firefox-v<版本>.zip` | Firefox 128+ |

## 使用提示

- 首次使用可在阅读器空白页点击「添加订阅」，或用右下角的导入按钮载入 OPML。
- 升级只需重新载入解压目录 / 重新载入附加组件，已有订阅与阅读状态会保留。

<sub>源码：https://github.com/snhun/LuminaRSS · MIT License</sub>
