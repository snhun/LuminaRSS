# 流光 RSS 阅读器 · Lumina RSS Reader

> 干净、快速、跨浏览器的 RSS / Atom / JSON Feed 阅读器扩展，中文界面优先，随时切换英文。
> A clean, fast, cross-browser RSS / Atom / JSON Feed reader with a Chinese-first interface and instant English switch.

**中文** ｜ [English](#english) ｜ [开发与发布](#开发与发布--development--release)

---

## 中文

流光 RSS 是一款浏览器扩展阅读器，支持 **Chrome / Edge / Brave / Arc** 与 **Firefox 140+**
（Firefox for Android 需 142+：`data_collection_permissions` 从 142 才被识别；
Chromium 需 110+：更早的版本不会因扩展 API 调用而续命 service worker，长刷新会被中途杀掉）。
它为订阅而设计：没有账号、没有服务器、没有推荐算法，所有数据都留在你自己的浏览器里。

### 主要功能

- **全格式订阅**：RSS 2.0、RSS 1.0、Atom 1.0、JSON Feed 1.0/1.1，一个输入框通吃。
  自建服务也能直接粘贴：`example.com/feed` 会补成 `https://`，带端口的 `miniflux.test:8080/feed`
  同样认（它长得像 scheme，但不可能是），`feed:` / `itpc:` / `pcast:` 前缀照旧转换。
- **网页订阅源嗅探**：点击工具栏图标即可列出当前页声明的订阅源（`<link rel="alternate">`，
  以及页脚里 `/feed`、`/rss.xml` 这类链接），一键订阅；页面确实没有订阅源时会明确提示，而不是留一片空白。
  嗅探认的 MIME 与解析器一致，包括 RSS 1.0 常见的 `application/rdf+xml` 与 `text/xml` / `application/xml`
  （此前只认 `+xml` / `+json` 三种拼写，于是能手动订阅的 RDF 源被报成「此页没有订阅源」）。
- **过滤规则**：关键词或 `/正则/`，可限定标题/摘要/作者与指定订阅源，动作为**屏蔽隐藏、自动已读、自动收藏、高亮标记**。
  另附一组**内置规则**（广告与赞助、促销与抽奖、论坛引流标签，可选周报与招聘），在规则面板里默认折叠，
  可逐条启用（没有总开关）；**任意规则（含内置）点一下即可修改**关键词、匹配范围、生效订阅源与动作，
  内置规则改过的会标「已修改」，可一键「恢复默认」；
  标签类规则只认 `[推广]` / `【推广】` 这类方括号形态，正文里的「智能合约」「API 中转」不会被误伤。
  每条内置规则会显示**在当前文章里已命中多少篇**并列出示例标题，命中是否合理一眼可判。
  侧栏「被过滤」视图列出被拦下的文章、标明命中哪条规则，可逐篇「保留」；保留过的文章在列表里
  带「已免过滤」标记，点一下即可恢复过滤。
  只有结尾确实是正则标志的 `/…/i` 才按正则解释，`/r/programming` 这类路径按普通关键词匹配；
  会引起灾难性回溯的写法（`(a+)+`、`(a|aa)+`、`a+a+a+a+b` 这种**不加括号**的连续量词，
  以及 `(a+){2}`、`(a+){3}(a+){3}b`、`((a+){3}){2}b` 这类**有界但可切分**的重复——回溯代价是
  相乘的，逐个重复都「不大」也会爆炸）自动降级为普通关键词，不会卡住界面；
  `.*.*.*x`、`a*a*a*b` 这类以 `*` 堆起来的写法，`(a|a){20}` 这类**同一字符的并列分支**放进有界重复，
  `.{0,100}.{0,100}.{0,100}x` 这类**宽幅有界**重复，`(?:a|a){20}` 这种**非捕获组**写法，
  以及 `[a-z]{0,9}` 连写五次这种**窄幅相乘**的写法，同样降级——它们都曾以正则身份跑满几十秒。
  还有一条更一般的**链式**判定：把模式摊平成执行路径上的原子，**三个以上**可变长度的原子若能
  分到同一批字符（中间的原子要么可空、要么也能吃这批字符），就是三次方代价，同样降级——
  `.*x.*x.*xz`（512 个 `x` 要 14.5 秒）、`(?:.+,){3}z`（512 个逗号 2.3 秒）、连写三十个 `a?`
  （永不返回）此前都是能跑的正则。`a.*b.*c`、`\s*#?\s*\d+`、`(\d+\.){3}\d+` 这类只有两个、
  或中间隔着「两边的重复都吃不到」的字符的写法不受影响。
  分组的量词同样算进摊平：`(?:a)?` 写十六次就是十六个可变原子（多一对括号不该改变结论），
  而**前瞻不再切断链**——链在同一个断言内部仍被拒（`(?=.*x.*y.*z)q`），跨断言共享同一批字符
  仍被拒（`a*(?=a)a*(?=a)a*(?=a)z`，它曾让守卫自己卡 10.7 秒），两个独立断言各持一个 `.*`
  仍是正则（`(?=.*x)(?=.*y).*z`）。
  最后还有一道**实测兜底**：结构规则毕竟都是近似，所以最终会真的把这条正则跑在 8 / 16 / 32 / 64 /
  128 字符逐级加长的短样本上（末尾带一个不可能匹配的哨兵，逼它走完所有回溯路径）；任一级超单次
  上限、超出上一级的涨幅倍数、或累计超 40 ms，就降级。逐级加长而不是直接跑 512，是因为**兜底
  本身不能卡死**——旧版只在跑完之后比较阈值，`a*(?=a)` 三个就能让它在自己的验证里停 10 秒。
  实测 30 条常见规则（`/sponsored/`、`/\d{4}-\d{2}-\d{2}/`、`/\bword\b/`、邮箱与文件后缀等）
  最慢 0.03 ms，而真正的炸弹是 0.4 ms 到 780 ms，两者差一个数量级以上，不会误伤。
  而 `(a+b){2}`、`(\d+\.){3}\d+` 这类切不开的写法，以及 `(foo|bar)+` 这种分支首字符不重叠、
  引擎不必猜是哪一支吃掉输入的写法，仍是正则（一律降级会让它们变成永不命中的死规则）。
  有界范围重复 `{m,n}` 也不误伤：`(\d+\.){1,3}`、`(\w+\s+){2,4}` 这类版本号与词组写法照旧是
  正则（它们此前被当成嵌套量词炸弹降级成永不命中的死规则），而无界或 `max ≥ 4` 的外层仍然一律拒绝。
  大小写由你写的标志决定：`/ABC/` 只匹配大写，`/abc/i` 才忽略大小写（旧版一律强制 `i`）。
  `v`/`y` 标志会被拒绝而不是悄悄丢掉——去掉它们会改变语义；`g`/`d` 可以安全忽略。
  关键词按**折叠空白后**的文本比较，和搜索框、列表渲染完全一致：标题里换行或连续空格，
  你照着屏幕上的样子写就能命中。
- **三栏阅读器**：订阅源分组、未读与收藏视图、实时搜索、时间范围筛选、文章列表分页。
  三栏宽度可**拖动分配**（双击分隔条恢复默认），第二栏的搜索与筛选默认折叠、点三角展开，
  正文宽度与字号均可调，订阅源图标可一键关闭改用统一灰色 RSS 图标，深浅色可跟随系统。
- **顺手的手势**：订阅源图标点一下即刷新该源；右键订阅源行（或按 `Shift+F10`）弹出
  「刷新 / 全部标为已读 / 复制订阅地址 / 编辑 / 删除」。
- **可控的本地占用**：最多 100 个订阅源、每个默认只保留 50 篇文章（设置里可调，
  **调小后立即生效**，不必等下一次刷新），可按 7 / 30 / 90 / 180 天或 1 年**自动清理**更早的文章
  （收藏与「保留」的不删，默认不清理），设置面板显示文章数、订阅数与本机占用，
  也可随时手动清理已读旧文章；**清掉的文章不会被下一轮刷新重新抓回来**（删过的 id 会被记住）；
  正文缓存按「最旧且已读未收藏」优先回收，长期使用也不会无限膨胀。
  订阅源上限是 100，而失效的订阅不会自动消失；因此触顶时提示会告诉你**其中有多少个长期加载失败**，
  删掉它们就能继续添加——否则用久了会变成"怎么加都加不进去"。
- **可配置的点击行为**：工具栏图标既可打开弹窗（默认），也可直接进入完整阅读器；
  反之也可以设置**打开阅读器时直接进入「未读」**，不必每次先看全部文章——**从弹窗点「打开完整阅读器」
  同样生效**（复用已经开着的阅读器标签页时也会切过去，而不是只把它聚焦到前台）。
  正在阅读的文章不会因为被标为已读就从「未读」列表里消失：它留在原位直到你切换视图或关闭阅读器，
  这样 `J` / `K` 的落点不会在点击的瞬间丢掉。
- **中英文双语**：界面默认简体中文，第一栏的语言按钮一键切换 `中文 / EN`；
  深浅色同样由第一栏的主题按钮循环切换，设置面板里不再重复放一份。
- **OPML 导入导出**：与其它阅读器互通的迁移方式。

### 安装

1. 下载或构建扩展包（见下文「开发与发布」）。
2. **Chrome / Edge / Brave**：打开 `chrome://extensions/`，开启开发者模式 → 加载已解压的扩展程序 → 选择 `dist/chromium/`。
3. **Firefox**：打开 `about:debugging#/runtime/this-firefox` → 临时载入附加组件 → 选择 `dist/firefox/manifest.json`。

### 快捷键

`J` / `K` 切换文章 · `M` 已读 · `S` 收藏 · `O` 打开原文 · `R` 全部刷新 · `/` 搜索 ·
`Shift+F10` 打开订阅源菜单（刷新 / 全部标为已读 / 复制订阅地址 / 编辑 / 删除）。

列表里的文章卡片也在 Tab 顺序里（`Enter` / `空格` 打开），所以不用先知道这些快捷键也能只用键盘操作；
侧栏、规则行、弹窗同理，`Esc` 关闭弹窗并把焦点交回打开它的控件。

### 隐私与权限

数据只存在本地扩展存储中，不联网上报任何使用信息；抓取订阅源时不携带 Cookie（`credentials: 'omit'`）。
正文经过正则 + DOM 双层清洗，脚本、内联事件与危险协议一律拦截；
正文里的懒加载图片（`data-src` / `data-original`）会还原成真实地址，不再显示成破图。

所需权限与用途：

| 权限 | 用途 |
| --- | --- |
| `storage`、`unlimitedStorage` | 保存订阅与文章；正文缓存可能超过默认 10 MB 配额 |
| `alarms` | 定时后台刷新 |
| `notifications` | 新文章桌面通知（默认关闭） |
| `activeTab`、`scripting` | 点击图标时读取当前页的订阅链接 |
| `<all_urls>` | 抓取任意站点的订阅源 |

---

## English

Lumina RSS is a browser extension feed reader for **Chrome / Edge / Brave / Arc** and **Firefox 140+**
(Firefox for Android needs 142+, the first version that understands `data_collection_permissions`).
It is built for subscribing: no account, no server, no recommendation feed — everything stays in your browser.

### Features

- **Every common format**: RSS 2.0, RSS 1.0, Atom 1.0 and JSON Feed 1.0/1.1 behind a single input box.
  Self-hosted services work too: `example.com/feed` gets its `https://` back, and a port-carrying
  `miniflux.test:8080/feed` is recognised (it looks like a scheme but cannot be one);
  the `feed:` / `itpc:` / `pcast:` spellings still normalise.
- **Feed discovery**: click the toolbar icon to list the feeds the current page advertises
  (`<link rel="alternate">`, plus footer links such as `/feed` or `/rss.xml`) and subscribe in one
  click; when a page genuinely has none, the popup says so instead of showing an empty panel.
- **Filter rules**: keywords or `/regex/`, scoped by title / summary / author and by feed, with **hide, auto-mark read, auto-star and highlight** actions.
  A **built-in pack** (ads & sponsored, promos & giveaways, forum promo tags, optional digests and job posts) sits collapsed in the
  rule panel, can be tuned rule by rule (there is no master switch), and **any rule — built-in or not — opens an editor on click**
  (pattern, match field, feed scope, action); edited built-ins are tagged and can be reset to their shipped default;
  tag rules only match bracketed forms such as `[推广]`, so ordinary titles like "智能合约入门" or "API 中转服务" survive.
  Each built-in rule reports **how many stored articles it matches** plus example titles, so an over-eager pattern is obvious.
  A **Filtered** view lists what the rules removed, names the matching rule, and lets you keep individual
  articles; kept ones carry a "Kept" chip in the list and can be filtered again with one click.
  Only a `/…/i` whose tail really is a flag set is read as a regex — `/r/programming` stays a plain
  keyword — and patterns that would backtrack catastrophically (`(a+)+`, `(a|aa)+`, and the
  **un-grouped** `a+a+a+a+b` shape) fall back to a literal search instead of freezing the UI.
  So do `*` chains (`.*.*.*x`, `a*a*a*b`), an overlapping alternation inside a bounded repeat
  (`(a|a){20}`), wide bounded repeats (`.{0,100}.{0,100}.{0,100}x`), the non-capturing spelling
  (`(?:a|a){20}`), and the product of narrow bounds (five `[a-z]{0,9}` in a row) — each of those
  once ran as a regex for tens of seconds on one article.
  A more general **chain** test sits behind them: the pattern is flattened into the atoms one
  execution path visits, and **three or more** variable-length atoms that can all be handed the
  same characters (every atom between them is either nullable or can match those characters too)
  are cubic, so they are downgraded as well — `.*x.*x.*xz` (14.5 s on 512 `x`s), `(?:.+,){3}z`
  (2.3 s on 512 commas) and thirty `a?` in a row (never returns) all compiled as regexes before.
  `a.*b.*c`, `\s*#?\s*\d+` and `(\d+\.){3}\d+` are unaffected: two repeats, or a gap neither
  repeat can consume.
  A group's own quantifier counts too — `(?:a)?` written sixteen times is sixteen variable atoms,
  and one extra pair of parentheses must not change the verdict — and a **lookaround no longer cuts
  the chain**: a chain inside one assertion is still refused (`(?=.*x.*y.*z)q`), one that shares the
  same characters *across* assertions is still refused (`a*(?=a)a*(?=a)a*(?=a)z`, which used to
  freeze the guard itself for 10.7 s), while two separate assertions holding one `.*` each stay a
  regex (`(?=.*x)(?=.*y).*z`).
  A final **measured backstop** covers whatever the structural rules approximate: the pattern is
  run against hostile samples of 8, 16, 32, 64 and 128 characters, each ending in a character it
  cannot match (which forces every backtracking path to be explored), and downgraded as soon as one
  step exceeds the per-run ceiling, grows faster than the step before, or the total passes 40 ms.
  Stepping up rather than jumping to 512 is what keeps the backstop from hanging itself: the old
  version only compared a threshold *after* the run, and three `a*(?=a)` were enough to stall it
  inside its own validation for ten seconds.
  Thirty ordinary rules (ad blockers, date/number matchers, `\bword\b`, e-mail and file-extension
  shapes) measure at most 0.03 ms; real bombs measure 0.4–780 ms.
  Disjoint alternation under a repeat (`(foo|bar)+`)
  stays a regex, because the engine does not have to guess which branch consumed the input;
  downgrading it would have turned a working rule into one that matches nothing.
  Bounded range repeats are not mistaken for bombs either: `(\d+\.){1,3}` and `(\w+\s+){2,4}`
  (version numbers, word groups) stay regexes — they used to be downgraded into rules that can
  never match — while an unbounded outer repeat, or one of four or more, is still refused outright.
  Keywords compare against **whitespace-folded** text, exactly like the search box and the rendered
  list, so a title wrapped across lines matches what you see on screen.
  Case sensitivity is yours to choose: `/ABC/` matches upper case only, `/abc/i` ignores case (older
  versions forced `i` on every rule). The `v`/`y` flags are refused rather than silently dropped,
  because removing them changes what the rule means; `g`/`d` are safely ignored.
- **Three-pane reader**: folders, unread and starred views, live search, time-range filters, a paged article list.
  Drag the dividers to rebalance the panes (double-click to reset), collapse the second pane's filters,
  tune article width and font size, and optionally replace feed icons with a neutral RSS glyph.
  Light / dark / follow-system themes.
- **Quick gestures**: click a feed's icon to refresh it, right-click a subscription row (or press
  `Shift+F10`) for refresh / mark all read / copy feed address / edit / delete.
- **Storage you can see**: up to 100 subscriptions and 50 articles per feed by default (adjustable,
  and **a lower limit applies immediately** rather than at the next refresh), optional **auto-cleanup**
  of anything older than 7 / 30 / 90 / 180 days or a year (starred and kept articles are never touched,
  and it is off by default), a settings panel that reports article/feed counts and the bytes stored
  locally, one-click cleanup of read articles, and cached bodies evicted oldest-read-first —
  and **a cleaned-up article stays gone**: its id is remembered so the next refresh does not
  download it again — a long-lived install cannot grow without bound.
- **Configurable click action**: the toolbar icon opens the popup (default) or goes straight to the full reader —
  and the reader itself can be set to **open on the unread view** instead of All Articles —
  **including when it is opened from the popup** (a reader tab that is already open is switched
  too, not merely focused).
- **Bilingual UI**: Simplified Chinese by default, one-click switch to English.
- **OPML import & export** for moving subscriptions in and out.

### Install

1. Download or build the package (see *Development & Release* below).
2. **Chrome / Edge / Brave**: open `chrome://extensions/`, enable Developer mode, choose *Load unpacked*, select `dist/chromium/`.
3. **Firefox**: open `about:debugging#/runtime/this-firefox`, choose *Load Temporary Add-on*, select `dist/firefox/manifest.json`.

### Shortcuts

`J` / `K` next / previous · `M` toggle read · `S` star · `O` open original · `R` refresh all · `/` search ·
`Shift+F10` the subscription menu (refresh / mark all read / copy feed address / edit / delete).

### Privacy & permissions

Data lives in local extension storage only — nothing is reported anywhere. Feed fetches never send cookies (`credentials: 'omit'`),
and article HTML passes a regex **and** a DOM sanitising pass that removes scripts, inline handlers and
unsafe protocols. Lazy-loaded images (`data-src` / `data-original`) are promoted to their real source
instead of rendering as broken boxes.

| Permission | Why |
| --- | --- |
| `storage`, `unlimitedStorage` | Subscriptions and articles; cached bodies can exceed the default 10 MB quota |
| `alarms` | Scheduled background refresh |
| `notifications` | Optional desktop notification for new articles |
| `activeTab`, `scripting` | Read feed links from the current page when you click the icon |
| `<all_urls>` | Fetch feeds from any site |

---

## 开发与发布 / Development & Release

需要 Node.js 20+（CI 固定使用 24 LTS），零第三方依赖。

```bash
npm test                          # 单元测试 + 语法/清单/构建校验
node scripts/build.mjs            # 产出 dist/ 下的 Chromium 与 Firefox 包（版本见下文）
```

`npm test` 逐个子进程跑 45 个套件，任何一个失败即中断并退出非零。
`tests/*.test.mjs` 里每个文件都必须被 `package.json` 的 `test` 脚本执行到——这条本身有测试兜底，
新增套件忘了登记会直接失败，而不是悄悄变成死代码。测试构建全部落在系统临时
目录（`buildAll(version, outDir)`），**不会动你本地的 `dist/`**。

- 代码分层：`src/background.js`（抓取与状态）、`src/reader.js` + `src/popup.js`（界面）、
  `src/lib/`（解析、清洗、存储、过滤、视图、HTTP、调度、OPML、i18n、订阅地址规范化、图标、跨浏览器 API）。
  其中 `parser.js`、`sanitizer.js`、`filters.js`、`view.js`、`http.js`、`schedule.js`、`opml.js`、`url.js`
  不依赖浏览器 API，由 `npm test` 直接覆盖；`tests/background.test.mjs` 用模拟的 `chrome` API 与 `fetch` 跑通
  订阅、去重、增量刷新、304 短路、重定向与删除的完整状态机。
- 回归套件：`tests/core-regressions.test.mjs`（解析/清洗/地址规范化）、`tests/build.test.mjs`
  （打包与清单，含独立 ZIP 校验器）、`tests/ui-regressions.dom.test.mjs`（界面状态机）。
  它们各自独立，失败时报出的名字就是坏掉的那块行为，而不是停在 700 条无关断言中的第一条。
- CI（`.github/workflows/release.yml`）**纯手动运行**：只有点击 *Run workflow* 才会构建，推送与 PR 都不会触发；
  勾选「发布到 GitHub Releases」才会打 tag 并发版。**版本号在运行工作流时填写（默认 `1.0.0`）**，
  产物文件名、tag 与发布说明都以它为准，运行摘要里会显示本次实际构建的版本。
  本地构建的默认版本来自 `package.json`（当前是 `1.2.0`），`manifests/*.json` 必须与它一致，
  `npm test` 会断言这一点。发布版本的唯一来源是工作流运行时填写的输入，与仓库里的数字无关——
  所以发版**不必**先改 `package.json`；要构建一个与仓库不同的版本，用 `--version <版本>`。
  构建脚本拒绝猜版本：`package.json` 的 `version` 缺失或不合法时直接报错，不会静默回退成 `1.0.0`
  （那曾让一个改坏的仓库产出可发布、却标着错误版本号的压缩包）。
  工作流、任务与步骤的显示名都是中文（`构建发布` / `构建` / `发布` / `校验版本号` / `打包` /
   `校验清单` / `校验压缩包`），在 Actions 页面上直接可读。**job id 仍是 ASCII**（`build` / `publish`）：
  GitHub 规定 job id 只能以字母或 `_` 开头、只含字母数字与 `-` `_`，改成中文会让整个工作流在解析阶段
  就失败；中文名放在 `name:` 字段。`npm test` 会断言这一点，防止"顺手翻译"把 id 改坏。
  **`${{ }}` 里只能用 GitHub 真正实现的函数**（`contains` / `startsWith` / `endsWith` / `format` /
  `join` / `toJSON` / `fromJSON` / `hashFiles` / `case` 与状态函数）。表达式语言**没有** `replace()`：
  曾经为了归一化 `v` 前缀写了一次，整个工作流立刻变成 `Unrecognized function: 'replace'`，
  连 *Run workflow* 按钮都消失——而 YAML 本身解析正常，本地测试当时一条也拦不住。
  现在 `npm test` 会扫出每个 `${{ }}` 里调用的函数名并与白名单比对。
- Release 正文**固定**取自 [`RELEASE_NOTES.md`](RELEASE_NOTES.md) 的中文简介（简介 / 主要功能 / 安装 / 附件 / 使用提示），
  不随版本变化，只有附件名里的 `<版本>` 会被替换。

### 有意为之的取舍

下面几条看起来"再改改会更好"，但都是权衡后的选择。动之前请先看理由——其中两条已有测试守着。

- **深色调色板写了两份**（`:root[data-theme="dark"]` 与 `@media (prefers-color-scheme: dark)`）。
  合并成 `light-dark()` 能少 50 行，但那个函数要 Chrome 123+ / Firefox 120+，更老的 Chromium 上
  整页会没有任何颜色。两份必须同步修改，`npm test` 会逐 token 比对，漂移即失败。
- **分隔条只有 10px 宽**。再宽就得侵占相邻栏的滚动条（两栏右侧就是各自的 6px 滚动条），或者把
  栏间距撑成设计改动；键盘聚焦 + 方向键是等价输入方式（WCAG 2.5.8 的等价输入例外）。
- **列表最多渲染 1000 张卡片**。再往上浏览器会先卡住；到顶时列表会提示用搜索/筛选缩小范围，
  标题旁的计数仍是完整命中数。
- **窄窗口会把两侧栏压到 120px**，只在窗口比「两侧下限 + 360px 正文」还窄时发生，且只影响显示，
  存储的栏宽永远不被改写（拉宽即恢复）。
- **没有做列表虚拟滚动**：1000 张卡片的上限已经把最坏情况框住；虚拟滚动要重做选区、滚动锚定与
  J/K 跨窗逻辑，收益不抵风险。
- **未读栏读完时不会自动跳回「全部文章」**，而是给出一个「查看全部文章」按钮——自动跳走会把
  "全部读完了"这个确认信号一起吞掉。
- **`sanitizer.js` 里扫标签的是一个手写扫描器，不是一条正则**。正则版本把"带引号的值"和
  "裸值"并列成两个分支，两者可以匹配同一段文本，于是一个**不闭合**的标签
  （`<div a0="v0" a1="v1" …`，正是被截断的正文的样子）有指数级的分法：20 个属性 84 ms，
  24 个 1.4 s，30 个永不返回——阅读器渲染已存正文时调它，一条这样的文章就能把整页卡死。
  扫描器逐字符前进、永不回退，因此对任何输入都是线性的；属性清洗仍交给下面那几遍线性正则。
  `parser.js` / `opml.js` 有同一类问题（未闭合的 `<link`、`<outline`、`<title`，以及正文里
  根本没有 `>` 的情况），修法一致：**裸值字符类一律排除 `<`**。
  这些都有测试守着，`npm test` 会按时间预算判定，退化即失败。
- **机器生成的墓碑是"低优先级"，用户删的才是保护对象**。清理旧文章、降低保留上限都会写下
  墓碑（记住"这篇别再抓回来"），它们和用户主动删除共用一个 20000 条的环形上限。按插入顺序
  淘汰的话，一个更新频繁的订阅源每轮刷新都在写新墓碑，几十轮之后就会把用户自己删的那批挤出去
  ——那些文章于是以"全新未读"的身份复活，还弹通知。现在**自动清理/保留淘汰写入的墓碑插在队首**，
  上限永远先丢它们；用户删的留在队尾，实测连灌 25000 条自动墓碑后 50 条用户墓碑一条不少。
- **导入 OPML 走批处理，不是"每个订阅源一个刷新任务"**。逐源刷新绕过了
  `fetchFeedBatch` 的并发上限（4）与分批大小（50），于是一个 30 条订阅的 OPML 会同时开
  30 个请求、在 worker 里同时持有 30 份解析结果，并把整个存储重写 30 次（1.5 MB 的库写出
  49 MB）。现在导入的 id 集合交给同一条批处理管线：30 个源只提交 2 次，`npm test` 会断言
  写入次数不随订阅数增长。
- **`IMPORT_FEEDS` 的写入次数有测试兜底**，`tests/background.test.mjs` 直接断言
  "30 条导入 ≤ 4 次提交"，把逐源刷新的写法钉死。
- **阅读列表在本标签页自己的写入回显时也要重绘**。只写 flags 时回显的表里"没有变化"是常态
  （内存里早就改好了），早期据此跳过重绘，于是刚打开的文章在未读视图里一直赖着不走，
  而侧栏徽标已经把它算成已读——同屏两个数字互相矛盾。现在回显一律重绘，列表本身的签名比对
  仍会跳过无谓的 DOM 重建。
- **清洗有两条不变量，破了任何一条都是真 bug**。
  1. **引号里的值是数据，不是标记**。所有按"属性名"匹配的清洗（`on*`、`class`、`style`、
     `name = value`）都在**把引号值遮起来之后**的文本上跑。此前直接在原始属性串上跑，
     于是 `href="https://ex.com/online-banking"` 被当成有个 `on…` 处理器，改写成
     `href="https://ex.com"`；`title="part one"` 变成 `title="part "`。普通英文标题和
     任何以 `on` 开头的路径段都会被悄悄改坏。
  2. **解析不了的一律丢弃，绝不原样放过**。扫描有两个上限（危险标签属性串 4096 字符、
     单个起始标签 16 KB），超限时旧代码把"没能解析的那一段"原样输出——而浏览器照样会把它
     当标签读，于是一个属性串超长的 `<script>`/`<iframe>` 反而活了下来。现在超限即整段丢弃。
  另外，注释与 CDATA 的剥离是 `indexOf` 游标扫描而不是惰性星号正则：后者在每个**未闭合**
  的标记处重新扫到文末，64 KB 的 `<!--` 要 132 ms，5 MB 上限外推就是几分钟卡死 worker。
- **CDATA 只在取值时还原，不在读标签前还原**。`maskCdata` 的用处是让扫描看不见 CDATA 里的
  标记，但旧代码先把整段头部/条目 `restore()` 回来、再从中读 `<title>`/`<link>`——于是
  `<description><![CDATA[<link>https://evil/…</link>]]></description>` 能改写订阅源标题、
  站点地址，并把每一条相对链接（也就是每个文章 id）指到别的域名。现在读标签始终在遮罩文本上，
  只还原最终取到的字段值。
- **清洗分两层，第二层（DOM）不是装饰**。正则层看不见"解析之后才成形"的东西：属性名粘在
  引号后、`data-i18n*` 这类改名钩子、以及浏览器自己的重解析规则。所以正文挂载前还有一遍
  `scrubDomSubtree` 在真实 DOM 上再扫一次，两层共用同一份 `FORBIDDEN_TAGS` /
  `UNSAFE_ATTRIBUTES`，不会各自漂移。这两层以前**没有被测试覆盖**——`tests/dom-shim.mjs`
  的 `DOMParser` 返回空 body，于是"挂载正文"的断言永远对着空节点通过。现在 shim 真的解析
  HTML，`tests/reader-body-mount.dom.test.mjs` 会检查挂载后的树。
- **原始文本元素（`<plaintext>`/`<xmp>`/`<listing>`/`<noembed>`/`<noframes>`）整条移除**。
  它们的内容不按标记解析，而 `<plaintext>` 根本没有闭合标签——之后的一切都变成文本。留着它们，
  一条 `<plaintext>` 就能吞掉正文剩余部分以及紧随其后的阅读器自身结构。
  有闭合标签的连内容一起删（内容无法逐属性校验）；**没有**闭合标签的只删标签、把后续当普通
  标记继续清洗——这样一份被截断的正文不会连带丢掉后面的整篇文章。`<script>`/`<style>`/
  `<noscript>` 是例外：浏览器本来就不显示它们的尾部，所以尾部一起丢掉，否则脚本源码会变成
  正文里可见的文字。
- **「同一个订阅源」只有一条判定规则**（`feedDedupeKey`：去尾斜杠、忽略大小写与片段），
  OPML 解析、导入、`ADD_FEED` 与 `isSameFeedUrl` 共用它。这几处以前各写各的：解析器把
  `/rss` 和 `/rss/` 合并，存储层却不合并，于是一个同时列了两者的 OPML 文件在解析时被去重、
  又在导入时被重新展开成两个订阅——同一地址抓两次，每篇文章以两个 feed id 存两份，且之后
  没有任何一遍能合并它们。查询串与不同路径仍然算不同订阅源。
- **短文本字段在解析时就截断**（标题 512 字、作者 256 字、URL 4096 字符）。这些字段每篇文章
  都要存一份、每个订阅源都要存一份、而且永久保存，所以无上限不只是渲染问题。按上限估算：
  100 个源 × 每源 200 篇（保留上限）× 每条约 1.2 KB 行数据（标题/作者/摘要/链接，
  JSON 里 UTF-16 转义后按 2 字节/字符算）≈ 24 MB，仍在 200 MB 全局预算内；若标题不设上限、
  被补到 5000 字，单这一项就是约 100 MB，正文缓存还没开始算。真实标题远在 300 字以内，
  上限留得足够宽，同时让恶意源占不满存储。超长 URL 直接丢弃（那是 data-URL 或攻击，
  不是文章地址）。
- **刷新间隔有上限**（`REFRESH_INTERVAL_LIMITS`，5–20160 分钟）。`chrome.alarms` 接受任意正数，
  所以存成 `1e12` 分钟会创建一条永远不会触发的定时器：设置显示"开着"，阅读器却再也不刷新，
  而且没有任何地方会报错。超出范围一律按「仅手动」处理，与 `sanitizeSettings` 的判定保持一致。
- **每一条删除路径都必须留墓碑**（`articleGraves`）。订阅源会一直重复列出它发布过的条目，所以
  "删掉"只是删掉我们这份副本；没有墓碑，下一轮刷新就会把它当新文章重新抓回来，未读徽标跳一下、
  桌面通知再弹一次。保留上限（`maxArticlesPerFeed`）此前是唯一不留墓碑的路径，因此把上限调小再
  调大，已经读过的文章会以**未读**身份复活。现在裁剪与合并时的淘汰都会记录墓碑；而订阅源一次
  给出、我们从未存过的溢出条目**不**记墓碑——否则一个高产源每轮刷新都会把 2 万条的墓碑上限刷满。
- **正文变更用指纹判断，不是用摘要**。摘要只有 140 字，正文深处的编辑看不见，旧缓存会永远留在
  屏幕上。行数据上记一个"长度 + 32 位哈希"的指纹（写盘时按**实际存储的**正文算），刷新时比对，
  命中才重写正文缓存。碰撞的后果与今天的行为相同（某一篇的正文不更新），代价可以接受。
- **`importFeedList` 逐条刷新导入的订阅源，而不是发起整表刷新**。整表刷新会去重进
  `activeFullRefresh` 并把**已经在跑**的那个任务返回给调用方；而那个任务的订阅源列表是导入提交
  之前快照的，永远看不到新订阅，之后也没有任何东西会重跑。手动模式下它们会一直是空的。
- **`maintainStorage()` 在写入队列内部重新读一次文章列表**。它按传入的列表删除"孤儿"正文，
  而列表若在队列外快照，一个并发写入刚存下的正文就会被当成孤儿删掉——而且永久删掉，因为未变更的
  条目永远不会重新抓取。
- **`configureAlarm` 每次都先查闹钟是否存在，再信缓存**。只按"缓存值相同"提前返回，会让一个丢失的
  闹钟永远不被重建：设置显示"开着"，却没有任何定时器，只有改成另一个间隔才会恢复。
- **设置面板只留没有替代入口的选项**。界面语言与外观主题在设置里被删掉了：第一栏的两个按钮
  （`中文 / EN`、主题循环）是同一件事的等价入口，设置里再放一份只是让面板更难扫。同理删掉了
  「内置过滤规则」总开关——它是对"每条规则各自的开关"再套一层，关掉之后那五行的开关全部失效，
  面板还得解释为什么。内置规则现在恒定启用，逐条开关是唯一控制；旧存储里的 `builtinFilters`
  值被直接忽略，不会因为残留值把整包规则关掉。「右键文章标题打开原文」也整条移除了：浏览器的
  原生右键菜单本来就能做这件事，多一个会劫持它的开关，收益不抵意外。
- **未读栏会暂时留住正在读的那一篇**。打开文章就会把它标为已读，于是它的行在点击的瞬间从
  「未读」里消失——选中态没了，`J` / `K` 失去锚点，列表还会跳一下。现在被打开的那篇在列表里
  原地保留（`ui.stickyArticleId`），切换视图或关闭阅读器时才真正隐藏。头部计数会把这行算进
  本栏总数，否则会显示「2 / 1」这种比栏目还多的匹配数。
- **ReDoS 守卫按"必需字符"计量，不按字符数**。第三类危险形态是"三个以上相邻的无界量词"
  （`a+a+a+a+b`），判定它靠的是两个量词之间隔了多少**必须被匹配**的字符。旧实现直接数长度，
  于是零宽的组语法也被当成了必需字符：`a+(?:)a+(?:)a+b` 编译成真正则，200 字的标题要 586 ms，
  四个组的写法 23 秒——一条存储的规则就足以冻住阅读器和 worker。现在先把 `(?:)`、`(?i:` 这类
  零宽组剥掉，再把 `()[ ] { } ? : | ^ $ * + \` 与空白一并剔除，剩下的才算必需字符。
  有测试逐条钉住这五种伪装，也钉住 `\s*#?\s*\d+` 这类正常写法不被误杀。
- **列表的"结构签名"和"内容签名"分开存**。一个变量既用来判断"要不要重建列表"，又用来判断
  "要不要重绘"，结果两者永远不相等：读/星标一改就重建整个窗口（1000 张卡片约 1 万节点），
  刚做的就地 `paintReadState` 立刻被自己的写入回声抹掉。现在先用结构签名（哪些卡片存在）
  比对，命中则只按差异就地补 class、未读点与无障碍名称；只有成员真的进出视图时才重建。
- **`<item>` / `<entry>` 的块扫描用 `indexOf` 游标，不用惰性星号正则**。`([\s\S]*?)</item>`
  在每个位置重试终止符，每个 `<item` 起点又会重扫到文末：20 000 个未闭合标记要 1.1 秒，
  而下载上限是 5 MB，截断的正文足以让 worker 卡上几分钟再被 MV3 杀掉。游标版本对任何输入都是线性的
  （实测 100 000 个标记 1.2 ms），并且 `(?=[\s/>])` 保证 `<itemized>` 不算条目。
- **`findRootElement` 的序言正则没有 `^` 锚点**。带锚点时循环只能匹配一次，于是
  `<?xml?><!-- … --><!DOCTYPE …>` 这种两个构造的序言会停在第二个上——被切成两半的注释里的
  `<br>` 就成了"根元素"，真正的 `<rss>` 永远看不到，这份源每轮刷新都报"无法识别格式"。
  同时格式嗅探的 8 KB 快路径只要**没认出**根元素就回退全量扫描，而不是只在"没找到"时回退。
- **`bodyKey` 只在正文真的写进去时才存在**。每次保存的正文预算按"最新优先"扣，被跳过的条目
  以前保留旧指纹，于是合并每次都比对失败、每次都重新排队、每次又被预算跳过——那篇文章的旧正文
  永远不更新。现在跳过的条目直接删掉 `bodyKey`，诚实地退化成摘要，等有空间时自然收敛。
  配额恢复里"先删正文、再写行"的顺序同理：删除的正文 key 会被记下来，并在同一个 payload 里
  从对应行上清掉，两次写不会各走各的。
- **配额丢弃写的墓碑是"低优先级"**，与自动清理、保留淘汰一样插在队首。此前它按尾部插入（= 高优先级），
  一次配额事件就会把最老的 2 万/N 条**用户自己删的**墓碑挤出去，那些文章于是以"全新未读"复活并弹通知。
- **`updateUnreadBadge` 只读它缺的那一项**。少传 `filterRules` 时它会走 `getStorageState()`，
  把整库文章、flags 表和墓碑表重新反序列化一遍——正是调用方把行数据递过来想省掉的那次读。
  `maintainStorage()` 现在把行和规则一起交回，空闲刷新从 4 次全量读降到 1 次。
- **`found` 与 `changed` 是两个字段**。`changed: false` 同时表示"库里已经是这个值"（成功）
  和"这篇文章没了"（失败）；阅读器把两者都当失败，于是把星标回滚、弹一次错误，界面从此和库相反。
  现在写回复带上 `found`，只有 `found: false` 才回滚。
- **正文清洗里"剥属性"的四条正则，裸值字符类必须排除 `"`**。它们跑在已经还原引号的串上，
  `[^\s/>]+` 会把引号一起吃掉：`alt="Encoding and decoding=mixed"` 变成 `alt="Encoding and `，
  属性不闭合，浏览器把后面整段正文都吞进这个属性里。一个 `<img>` 或一个锚点就够触发。
  另外 `/\s+$/` 对一长串尾随空格是二次方（4 万空格 377 ms），改成反向扫描。
- **JSON Feed 的条目 id 也按"声明的链接"取**，与 RSS/Atom 一致。以前它用的是解析后的绝对地址，
  于是 `home_page_url` 从 `https://site.test` 变成 `https://www.site.test` 就会给每篇文章换 id：
  整份列表以"全新未读"重新入库，旧行还留着。
- **id 盐必须等于存下来的 `idBase`**。`buildItemId` 哈希的是 `${idBase}::${key}`，而
  `ADD_FEED` 曾经用"重定向后"的地址做盐、却把"你输入的"地址存成 `idBase`：下一次刷新按
  `idBase` 重算，每个 id 都变了，于是整份订阅以新 id 再存一遍——文章翻倍、未读数翻倍、
  保留窗口白白浪费一半。http→https、CDN 换址这类重定向非常常见。现在两处都取同一个值，
  `tests/pipeline-regressions.test.mjs` 会用一次重定向订阅 + 一次刷新钉住它。
- **清洗的重写也必须跑在遮罩后的文本上**。名字级剥离早就遮罩了，但重写 `href`/`src` 的那一遍
  要"读值"，于是跑在原始文本上：`title="… href='javascript:1' …"` 里的 `href` 被匹配并替换，
  替换时插入的两个引号提前关闭了属性，后半段成了真正的属性——包括一个名字级剥离从没见过的
  `onerror`（那一刻整段值就是一个遮罩）。现在遮罩函数把"文本"和"被扣下的值"一起交给回调，
  值只用于判断，写回的是遮罩文本，任何属性值都不可能被重新解释。
- **内部占位符不能由正文伪造**。遮罩（以及解析器的 `maskCdata`）用 `\u0000序号\u0000` 保存
  引号值；正文是逐字扫描的，于是恰好出现这个形状时会被当成占位符还原，还原步骤自己造出了
  那个让处理器逃逸的引号，解析器里同样的写法还会让一个字段的 CDATA 漏进另一个字段。
  入口处统一把 NUL 映射为 U+FFFD——浏览器分词器本来就这么做——整类碰撞一次消除。
- **有界的外层重复并不安全**。`(a+){2}` 便宜，但 `(a+){10}` 让回溯器有 `C(n-1, 9)` 种切分
  方式：30 字的标题 868 ms，随长度指数增长；`(a{1,3})+`（有界内层 + 无界外层）同理，
  30 字 926 ms。守卫现在对"外层重复 ≥4 次且组内有任意量词"以及"无界组内有任意量词"一律降级，
  并对 `\B`（零宽断言，不约束任何字符）按零宽处理。`(ab){2}`、`(a+b){2}` 与内置包不受影响；
  `(a+){2}` 本身在 512 字标题上要 600 ms，也已降级（分割预算是乘积，不是"≥4 次"）。
- **正文指纹只在写入成功后才落到调用方对象上**。`buildPayload` 把指纹写在"要写入的行"上，
  而随后的预算回收跑在调用方的数组上；一篇本次刚写入、又被同一次预算淘汰的正文，指纹留在了
  盘上而正文已删，合并把"指纹一致"当成"正文是新的"，这篇文章永远只显示 140 字摘要。现在
  每次尝试都在副本上算指纹、写成功才提交，失败的重试阶段不会污染旧状态；预算回收也改为
  "淘汰的每一行都清指针"，而不是只看它当时是否已经有指纹。
- **"结构签名"不含选中项，但含 `filterExempt`**。选中项每次点击、每次 `j`/`k` 都变，而
  `selectArticle()` 已经自己重绘了那两张卡片；把它算进结构签名，下一次渲染（自动已读回写后
  约 800 ms 必然发生）就会重建整个窗口，最多 1000 张卡片、约 1 万个节点，只为移动一个高亮。
  反之 `filterExempt` 决定卡片上有没有"已免过滤"按钮，那是修补路径加不出来的，必须算进结构。
- **内置规则的开关只提交变化的那一个键**。`saveSettings` 对 `builtinRuleState` 做深合并，
  而此前每次提交整张表（点击前的快照）：两次相隔几十毫秒的开关，第二次会把第一次整体覆盖回去。
  同理，`DELETE_FEED` 清理内置规则的订阅源覆盖时也只提交被改写的那几个键，否则它带着整张
  旧快照写入，会把同时发生的规则编辑一起冲掉。
- **"恢复默认"提交的是 `null`，不是"删掉这个键"**。`saveSettings` 逐键合并
  `builtinRuleEdits`：`null` 表示"删掉这条覆盖"，键不存在表示"这条别动"。早期两处都用了
  `delete nextEdits[id]` 再提交，于是序列化出去什么也没有——提示说已恢复，覆盖却还在，
  规则行一直挂着「已修改」。没有 UI 能走出来，因为"把出厂写法存回去"走的也是这条删除路径。
- **`bodyKey` 记的是 `字符数:UTF-8 字节数:哈希`**。存储预算按 UTF-8 字节计量，而
  `String.length` 是 UTF-16 码元：按 `length * 2` 计费会让 CJK 正文少算三分之一（清理跑过头，
  永久删掉本可保留的正文），ASCII 正文多算一倍（400 MB 的库跑满 5 轮也只降到 280 MB）。
  字节数无法从字符数反推，所以在写入时一起记下来；旧行只有两段，仍按 `length * 2` 兼容。
- **配额恢复的每个阶段都要跑 `reconcileBodyKeys`**。第一版只在首次写入前跑一次，两个降级
  阶段直接用调用方快照重建 payload 就写：快照里可能带着一个刚被 `maintainStorage()` 删掉正文的
  `bodyKey`，而"指纹一致"正是合并判定"正文已缓存"的依据——那篇文章从此只显示 140 字摘要，
  且永远不会重取。
- **`findRootElement` 与 `discoverFeedsFromHtml` 的序言/`<head` 扫描是游标，不是惰性星号**。
  `<!--[\s\S]*?-->` 在每个未闭合的 `<!--` 处重扫到文末（62 KB 的 `<!--` 134 ms，5 MB 上限外推
  就是几分钟卡死 worker），`<head\b[^>]*>` 的 `[^>]*` 还会跨过 `<`（156 KB 的 `<head` 1.4 s）。
  两处都改成 `indexOf` 游标/限定在一个标签内的引号感知匹配，对任何输入都是线性的。
- **RSS 的 `<image>`/`<textInput>`、Atom 的 `<source>` 在读频道/条目字段前整段删掉**。
  按标签名取值不看层级，而 RSS 2.0 规定 `<image>` 必须自带 `<title>`/`<link>`：图片排在
  `<link>` 前面时，订阅源的站点地址会被图片地址覆盖，favicon 取自别的域名，相对链接
  （以及每篇文章的正文相对链接）全部指向错误的主机。`<source>` 是聚合器条目的"原始出处"，
  它带着自己的 `<title>`，于是文章被冠上原博客的标题。
- **可空的原子不是"必需字符"，也不能当量词链的分隔点**。`[0-9]?` 在 `[a-z]+` 之间不约束
  任何字符，`\s*` 也一样（`a+\s*a+\s*a+b` 就是 586 ms 那个形状）。判"必需字符"要按原子走，
  而不是剥掉 `?` 之后数字符；而量词链只在两个量词能吃掉同一批字符时才延续，否则出厂的
  `\s*#?\s*\d+` 会被误杀（它安全，因为 `\d` 不是空白）。
- **可空的"末尾原子"意味着组可以在它之前停下**，所以分裂点不受它的字符集约束，
  `(?:[A-Za-z]+\s?){10}` 不能因为 `\s` 与字母不重叠就放行（24 字 278 ms、40 字 16 s）。
  同理，末尾是 `)` 的组要递归看组内最后一个原子：`((a+)){10}` 多一对括号就绕过了整个分裂检查。

- **`<source>` 必须在读条目的任何字段之前删掉，而不只是标题**。第 9 轮修了 title/id/link，但
  author 和 published 仍从没删过 `<source>` 的块里取——而聚合器的 `<source>` 一定带着自己的
  `<author>` 和 `<updated>`。结果是署名写成原博客、日期取原源的最后更新，于是这篇排在了
  真正更新的文章前面。`content`/`summary` 仍读原块：删除用的正则会把 `<video>` 里的
  `<source src="…">` 一起吃掉。
- **Atom 的 `<author>` 可能只声明在 `<feed>` 上**（RFC 4287 §4.1.2），条目继承它。此前完全
  不读频道的 `<author>`，一份完全合规的源因此没有署名，按作者限定的过滤规则也永远匹配不到。
  条目自身有 `<author>` 时仍然优先。
- **`<author>` 没有 `<name>` 时不能退回整段文本**。旧代码取的是元素全文（含子标签），
  于是界面上显示 `<email>jane@a.test</email>`，而作者搜索与按作者限定的规则比的也是这串。
  现在依次尝试 `<name>`、`<email>`，都没有就留空——比一段 XML 诚实。
- **`<title type="html">` 是标记，不是文本**。标题用 `textContent` 渲染，所以带 `type="html"`
  的标题会把字面量 `A <b>bold</b> claim` 显示在卡片、正文和窗口标题上；`type="xhtml"` 还会
  带上 `<div xmlns=…>` 外壳。正文路径一直按 `type` 处理，只有标题没有。
- **`xml:base` 必须生效**（RFC 4287 §2）。忽略它会把 `posts/1.html` 解析到站点而不是源声明的
  CDN 前缀，于是每一条「查看原文」都 404，正文里的相对链接也指向错误主机。
- **`<content src="…"/>` 是「正文不内联」**（RFC 4287 §4.1.3.2）。它是自闭合的，没有文本，
  于是 content 与 summary 都是空——卡片只剩标题、正文挂了个空段落。现在把地址渲染成一个链接。
- **JSON Feed 的 `summary` 是纯文本，`content_text` 的换行是结构**。summary 此前原样存储、
  再被 `makeExcerpt` 剥标签，于是引用了标签的摘要会丢词（`Comparing <article> and <section>
  semantics` 变成 `Comparing and semantics`）。`content_text` 此前整段套一个 `<p>`，而正文区
  没有 `white-space: pre*`，两段文字会被折成一行。RSS/Atom 的摘要按规范是 HTML，保持原样。
- **订阅源的站点地址必须是 http(s)**。`resolveUrl()` 会返回任何 scheme，而 `javascript:` 的
  `<link>` 会成为正文里每条相对链接的基准、导出成 OPML 的 `htmlUrl`，再被我们自己的导入器
  悄悄丢掉。规则收进 `url.js` 的 `httpSiteUrl()`，解析、导入、存储共用一处；合并时若新值不可用，
  保留旧的站点地址而不是覆盖成空。
- **正文被单次写入预算拒收后，必须能再回来**。正文按「最新优先」写在 4 M 字符预算内，首次抓取
  多出的部分会被丢弃；而唯一能重新排队的是**重新解析**——一个总是回 304 的源永远不解析，那些
  文章就永久只剩 140 字摘要，尽管库离 200 MB 预算还很远。现在只要还有保留行没有正文，就不发
  条件请求头，一轮即可收敛（实测 40/45 → 45/45，之后恢复 304）。
- **两个源的条目 id 撞车时不能只留一个**。id 是 32 位哈希，2 万行时生日界约 5%。读路径留第一行、
  写路径留最后一行的正文，于是活下来的那篇显示另一个源的文字、另一篇永远不出现、两者共用一条
  flags；而每轮刷新都把被丢掉的那篇当「新文章」重新计数并弹通知。现在写入时第一行拥有正文键，
  入库时给撞车的条目加源后缀，两篇各自独立。
- **设置面板只提交变化的那几个键**。`saveSettings` 逐键合并，但分不清「没变」和「旧值」：
  面板提交的是打开对话框那一刻的十个字段，于是另一个标签页在此期间改过的设置（包括已经写进
  闹钟的刷新间隔）会被整份回滚。规则面板早就是这个规则，设置面板是最后一个整快照写入者。
- **只改分组不能把标题钉死**。编辑表单预填的是当前标题——对没改过名的源来说就是源自己的标题。
  原样提交回去会让后台认为「用户给了标题」并 `customTitle: true`，此后站点改名再也不进侧栏。
  只有标题真的变了才提交。
- **OPML 往返要保住「这个名字来自源本身」**。OPML 没有这个概念，于是重新导入自己的导出文件会把
  每个订阅的标题钉成自定义名。导出时写一个 `luminaCustomTitle` 属性，导入时读它；别的阅读器
  导出的文件没有这个属性，那里「文件声明的标题就是唯一的名字」，钉住才是诚实的读法。
- **时间戳超过 TimeClip 范围要返回空串，不能抛**。`hydrateArticle` 只检查 `Number.isFinite`，
  一个 1e16 的坏时间戳能通过守卫并在 `Intl.format` 里抛 `RangeError`，整次重绘就此中断。
- **`t()` 不能走原型链**。`dict['constructor']` 会拿到函数，接着在 `str.replace` 里抛错；
  `icons.js` 早就用 `Object.hasOwn` 防了同一类问题。
- **窄屏不能让面板「一次只显示一个」却没有切换入口**。≤620px 时侧栏**和整个文章列表**都是
  `display:none`，而唯一幸存的阅读区在没选中文章前是空状态——鼠标用户打不开任何一篇。现在只
  收起侧栏，列表与正文上下堆叠。621–900px 那段的三条轨道下限之和原本是 710px，配 `overflow-x:
  hidden` 之后 640px 窗口每行右侧会被裁掉约 19px 且没有滚动条；下限收到 610px。
- **样式表接管列宽时，分隔条不能再写存储**。≤900px 的媒体查询用流式模板替换了
  `grid-template-columns`，分隔条拖不动任何东西，却仍然 `persistColumnWidths`——把用户从未见过的
  分栏写进存储，之后把窗口拉宽就恢复成那个值。现在 JS 与样式表用同一个断点，`columnsAreFluid()`
  为真时拒绝持久化。
- **按钮样式的链接不该带下划线**。`#openOriginalLink` 是 `<a class="btn">`，全局 `a` 规则给它
  画了下划线（悬停还是 2px），于是应用里唯一的链接形按钮看起来像文本链接。
- **放弃重试的已读批次必须回滚**。其他所有被拒绝的写入都会 `reloadState()`，只有这条分支只弹
  toast：卡片仍显示已读、侧栏徽标把它排除在外，而工具栏徽标（从库算）仍算作未读。

- **声明的 charset 只是声明，不是事实**。`new TextDecoder('utf-8')` 非 fatal，永不抛错，所以早期
  无条件信任标签：一个 GBK 正文配 `charset=utf-8` 会静默变成 `���ı���`（6 个 U+FFFD），而
  `parseFeed` 照样成功，没有任何地方报错。反过来更隐蔽——UTF-8 正文配 `charset=gbk` 得到
  `涓枃鏍囬`，**零个替换字符**，任何基于替换符的启发式都发现不了。现在先用严格模式验证「正文是不是
  合法 UTF-8」，是就按 UTF-8；不是再试声明的标签，且要求它能把这段字节干净解出（fatal），
  否则落到下面的打分逻辑。NUL 探测把 UTF-16 排除在这条路径外。
- **GB18030 兜底不能吃掉拉丁词**。只数替换字符不够：GB18030 会把高位字节与**下一个**字节配对，
  于是 Latin-1 的 `Président` 解成汉字并吞掉后一个字母——零个 U+FFFD 却错两处，`0 * 2 < 1`
  成立，交回 `Pr閟ident de la soci閠`，比宽松 UTF-8 的一个替换字符更糟。现在若解码结果里的汉字
  是「粘在拉丁词中间」的（比例 ≥ 50%），拒绝这个读法。
- **无 BOM 且无声明的 UTF-16 要能解**。头部嗅探是 ASCII 扫描，UTF-16 的 NUL 会打断 `<?xml`，
  找不到声明；而严格 UTF-8 对「UTF-16LE 的纯 ASCII 部分」是合法的，于是静默成功并解出
  `"<\0?\0x\0m\0l\0…"`，`parseFeed` 抛「不支持的格式」。同一份字节只要回包带
  `charset=utf-16le` 就正常——缺的只是这一格。现在先看 NUL 的奇偶位置。
- **正文计时器是 idle 计时，不是整包计时**。90 s 固定上限会在 ~400 kbit/s 的链路上把一次健康的
  5 MB 下载在 88% 处杀掉，还报成「连接超时」；连续五次就进 90 分钟冷却——正是这个常量当初想
  避免的故障。现在每收到一块就续期，块间真的静默 90 s 仍然会死，一直在传的能跑完。字节上限不变。
- **页面可控的字符串在进入弹窗之前就要截断**。`detectActiveTabFeeds` 跑在**页面的**世界里，结果
  直接交给弹窗：八个 `<a href="/feed" title="…">`（或一个包住整个 body 的锚点，其 `textContent`
  就是标题）能把几十 MB 带过来。不执行代码，但足以让弹窗卡死或被回收。标题 512、URL 4096、
  type 64，与解析器对同样字段的上限一致。
- **站点地址在每一个入库点都要过 http(s) 门禁**。它决定正文里每条相对链接和图片的基准，
  所以不是装饰。解析器与 OPML 早已门禁，`importFeedList` 没有；而 OPML **导出**会把存储里的
  旧值原样写出去——一个历史遗留的 `javascript:` 就这样回到文件里。现在导出也门禁。
- **两个清单都带显式 CSP**。MV3 的默认值已经挡掉内联脚本，代码里也没有可挡的东西——但
  `base-uri` 与 `form-action` 此前只靠净化器里的一条 `'base'` 撑着。写成
  `script-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'`。
- **整篇文章不能放在 live region 里**。`aria-live` 原本挂在 `<article>` 上，连 `#readerBody`
  一起包住，于是该区域的文本**就是**文章（普通一篇 4500+ 字，正文上限 150 000）。每按一次
  `j`/`k` 就重播整篇，polite 的吐司与计数排在它后面。现在挂在 `<header>` 上并 `aria-atomic`，
  四次写入在同一任务里合并成一句「源 · 作者 · 日期 · 标题」。
- **空列表也要说话**。`#listCount` 是列表区唯一的 live region，而清空 live region 不算
  「addition」——切到一个空视图（未读已读完、筛选无命中）时什么都没播报，用户分不清是空的还是坏了。
  现在空栏显示 `0`。
- **列表要有名字**，否则只是匿名 `generic`：整个应用存在的意义所在的那一栏在地标导航里根本不存在
  （唯一的 `<main>` 是阅读区，选中前是空的）。加 `aria-labelledby="currentViewTitle"`。
- **激活后就消失的控件不能把焦点丢给 `<body>`**。「加载更多」在最后一页、被过滤提示（切视图）、
  「查看全部」（位置被卡片取代）都会自删；删除规则行同理。焦点落到 body 后，下一次 Tab 会走到
  侧栏的「全部刷新」——回车就刷新了所有源，而弹窗还开着（keydown 不再经过对话框的 Tab 陷阱）。
  现在焦点交给新窗口的第一张卡片 / 相邻规则行。
- **每张卡片的按钮要说出它属于哪篇**。100 张卡片时每个星标按钮都叫「收藏」，屏幕阅读器用户
  听到的是「收藏, 按钮」而不知道是哪篇——而收藏没有 toast，误按是无声的。弹窗的条目与未读徽标同理。
- **规则命中数缓存不随每次标志回显丢弃**。它只取决于规则集与 `filterExempt`，读/星标切换改不了它；
  而每次回显都清空，让一个打开并展开的规则面板每次切换都重走整库（20 000 行 11.7 ms）。
  现在只在 `setFilterExempt` 与 `state.articles` 被替换时失效。
- **离开搜索要释放它建的海量文本**。第一次击键会为每一行拼出「标题+摘要+作者」并折叠小写，
  缓存在文章对象上——而阅读器持有整库直到下次完整重载（`refreshInterval: 0` 时永远不重载）。
  20 000 行实测 18–30 MB。搜索框清空时释放；再输入一次付同样的 ~30 ms。

- **正则守卫多了一条"链式"判定，代价是三个通配符的写法被降级**。前五轮都在"再想一个危险形状"，
  每一轮都被下一种写法绕过；这一轮改成问一个更一般的问题：把模式摊平成执行路径上的原子，
  有多少个可变长度的原子能分到同一批字符。三个就是三次方（标题由订阅源决定，不由用户决定），
  `.*x.*x.*xz`、`(?:.+,){3}z`、连写三十个 `a?` 都属于这一类。副作用是 `.*foo.*bar.*baz`
  这种"三个通配符夹着词"的写法也会降级——它确实能被一篇 512 字的标题拖到几十毫秒一篇。
  两个通配符（`a.*b.*c`）以及中间隔着两边都吃不到的字符（`\s*#?\s*\d+`、`(\d+\.){3}\d+`）不受影响。
- **实测兜底现在只接得住"最多两个可分摊重复"的模式**。它是真的去跑正则，所以对 128 字符样本
  就已经爆炸的写法会卡在守卫自己的验证里（`(?:.*\d){3}z` 要 9.4 秒才被判为不安全，`{4}` 永不返回）。
  链式判定放在它前面，被它测到的模式最多二次方，代价有界。
- **降级后的规则是"按整段模式文本字面匹配"，提示语照实写**。旧文案说"已按普通关键词匹配"，
  而关键词分支的针是整段 `/…/flags` 小写后的文本，只有标题里原样出现这段字符才命中——
  与其说"几乎不会命中"，不如把话说清楚。`//`、`//i` 这种空正则也不再悄悄变成死规则。
- **`<map>` / `<area>` 与 `id` / `name` 一律剥离**。`<area>` 是唯一能像 `<a>` 一样导航、
  却拿不到 `target="_blank"` 待遇的元素，一个带热区的图片就能把阅读器自己的标签页导航到别处；
  `id` / `name` 是文档级名字，正文挂进阅读器页面后，feed 可以用 `id="feedModalTitle"` 抢走对话框的
  无障碍名称。代价是正文里 `href="#section"` 的页内跳转不再跳（链接本身保留）。
- **正文里的 `tel:` / `sms:` 链接保留**。它们和 `mailto:` 一样既不执行脚本也不加载资源，
  此前被改写成 `#`，一个电话号码于是变成"点了滚回顶部"的假链接。
- **编码判定先看字节，再看替换字符**。一个 CJK 的 UTF-8 订阅源只要有一个坏字节（截断的下载、
  手改留下的 0x92）就会被 GB18030 整篇重读成乱码，而替换字符计数完全看不出问题。
  现在先数「合法的多字节序列」与「非法序列」：合法不少于非法，就是带损伤的 UTF-8。
- **撞车条目换过 id 之后必须认得回来**。两个订阅源的条目 id 撞车时，后来者存成
  `<id>_<订阅源 id 的前 4 位>`；而解析器每次给的都是**原始** id，只按原始 id 找就永远找不到
  自己那行——每轮刷新多存一份、报一次"新文章"、弹一次通知，保留上限再把最老那份挤掉并写一条
  永远不会再出现的墓碑。现在按后缀反推来源，认得回来的就不再新建。
- **订阅源的标题与分组有上限**（512 / 256 字符），与解析器对标题的上限一致。用户输入和 OPML
  文件里的 `text` 属性此前不经过解析器，一个 2 MB 的属性就是 2 MB 的 `feeds` 数组，而它每轮刷新
  都要整份重写；读取时也会截断，所以已经存进去的会自愈。
- **预算回收先清指纹、再删正文**。反过来做时，被杀的 worker（或一次非配额原因的写入失败）
  会留下"行声称有正文、正文已不在"的记录，而合并把指纹一致当成"正文是新的"——那篇文章永远
  只剩 140 字摘要，在没有 `getKeys()` 的旧版本上没有任何东西能修好它。
- **保存设置时只写你改过的字段**（与打开时的表单比，而不是与点击那一刻的 `state.settings` 比）。
  后者每次回显都会被替换，于是另一个标签页刚改的字段会被"没动过的表单值"覆盖回去。
- **编辑订阅源时没改标题就不带 `title`**。`''` 的含义是"清除自定义名称"（随后会强制刷新去取
  订阅源自己的名字），而表单此前对没动过的标题也发 `''`，于是只改分组就悄悄丢掉了用户的改名。
- **窄化的站点授权下，仍会刷新被授权的那些订阅源**。Chromium 的"在特定站点上"只授予用户选中的
  主机，`contains({ origins: ['<all_urls>'] })` 对这种配置一律回答 false，于是整轮刷新被
  "请重新授权"挡下——而那些源本来就能抓。现在先问全量（常见情况只花一次调用），被拒后再逐个问
  订阅源自己的源；一个都没有授权时，提示不变。
- **在 Firefox 140–142 与 Chromium 110–129 上，孤儿清扫仍要整库反序列化一次**。这两个区间没有
  `getKeys()`，而 `get(null)` 是唯一的枚举手段；被限制的只是之后检查的键窗口，不是这次转储本身
  （200 MB 的库实测 0.4–0.8 秒、瞬时堆 200–400 MB）。彻底省掉它需要一份持久化的正文键索引——
  故意没做：索引一旦偏低，代价是永远收不回的孤儿正文，而存储自身的可修复性比旧版本上的一次
  清扫更重要。
- **那条"之后检查的键窗口"取消了**。它原本取最新 4000 个键，理由是"正文按最新优先写，所以
  孤儿在最新窗口里"——但制造孤儿的路径是保留淘汰与年龄清理，它们删的是**最老**的行，那些行的
  `body:<id>` 键写在最老一端，窗口恰好把要删的全排除在外：实测 6000 个正文键、保留最新 4000 行
  之后，2000 个孤儿（10 MB）一次 `remove()` 都没发生，30 轮里线性涨到 30 000 个、150 MB，逼得
  预算回收只能删**活**正文来凑数。转储本来就必须付，键列表已经在内存里，截断只是把付过的钱
  再扔一次，所以现在取全量列表——I/O 次数不变。
- **预算回收删掉的正文不再算"缺正文"**。`bodylessByFeed` 的判据是"有摘要却没有 `bodyKey`"，
  而预算回收正好会把行变成这个形状，于是"缺正文 → 跳过条件请求头整份重下 → 库再次超预算 →
  预算回收再删"自己喂自己：一个刚过 160 MB 目标的库每轮重下 20–30 MB、永不收敛。被**单次写入
  预算**拒收的正文不算（那里有空间，一次完整解析就能收敛，这条不变量仍然成立），只有预算回收
  记下的 id 才排除。代价是这个记录只在 worker 内存里，worker 重启后那一轮会退回旧行为一次。
- **前瞻不再切断链式判定，而是"消费路径跳过、断言体各自递归"**。把前瞻当成硬屏障时，
  `a*(?=a)a*(?=a)a*(?=a)z` 在链式判定里被切成互不相连的段，落到实测兜底——而兜底是真的去跑
  正则，于是**守卫自己**卡 10.7 秒（编译阶段，发生在每一处规则重载上）。反过来"前瞻一律当
  零宽"也不行：`(?=.*x)(?=.*y).*z` 这种两个独立断言会被误杀成永不命中的死规则。现在消费路径
  完全不经过前瞻，断言体各自递归判链，于是链在**一个**断言内部仍被拒、跨断言共享字符流仍被拒、
  两个独立断言各持一个 `.*` 仍是正则。
- **实测兜底现在有真正的上界**。以前 `REGEX_PROBE_BUDGET_MS` 只是事后比较的阈值，`timeTest`
  是裸的 `re.test()`、无法中断，所以"结构全放行 + 测量爆炸"的写法能让守卫卡死自己。现在按
  8 / 16 / 32 / 64 / 128 字符逐级加长，任一级超单次上限、超出上一级的涨幅倍数、或累计超
  40 ms 都判为不安全。天花板定在 128 而不是 512：128 已经露出 `a*(?=a)a*(?=a)z` 的 0.365 ms，
  而 256 会误伤 `a.*b.*c`（0.013 → 0.048 ms，涨幅 3.7 倍）——那是明确保留的形状。
- **有界范围重复 `{m,n}` 不再被当成嵌套量词炸弹**。`collectUnboundedQuantifiers` 会把
  `{1,3}` 这类宽有界花括号记成 site，于是 `(\d+\.){1,3}` 落进"组体含任意量词 → 一律拒绝"，
  而语义等价的 `{3}` 放行——`v1.2.3` 这种常见版本号规则因此变成永不命中的死规则。现在有界外层
  交给 `hasSplittableRepeat` 精确判定（它本来就在问"组体能不能分裂一段同字符流"），无界或
  `max ≥ 4` 仍然一律拒绝。
- **属性值的遮罩从"引号值"扩展到"任意值"**。名字级剥离（`on*` / `class` / `style` / 孤儿 `=`）
  只在遮罩后的文本上跑，而旧遮罩只遮引号值，裸值原样进入那几条正则：
  `href=https://ex.com/online-banking` 被当成有个 `on…` 处理器而改成 `href="https://ex.com"`。
  更糟的是五条剥离正则缺名字边界断言，剥 `class` 时把 `classonclick="alert(1)"` 变成一个**真正
  生效的 `onclick`**——那是正则层自己写进输出的处理器，DOM 层兜不住。现在所有值都是占位符，
  剥离正则只看得到属性名；代价是 `title=part one` 仍按 HTML 语义读成 `title=part` 加一个布尔
  属性 `one`（那是浏览器的读法，不是缺陷）。
- **解析器的开标签正则要求属性组以非空白开头**。`\s+` 与属性组里的非引号分支都能吃空白，一串
  n 个空白有 O(n) 种切分、每种都要试到标签末尾失败才回溯，于是单次匹配就是 O(n²)，而 `parseFeed`
  在每个起始位置重来一遍：64 KB 空白实测 3.1 秒，5 MB 上限外推几十分钟卡死 worker。有界量词
  `\s{1,16}` 能解决性能，但会改变超过 16 个空白时的捕获组（20 万随机串里 13 460 处差异），所以
  改用 `(?!\s)` 让空白串只剩一种切分——50 万随机串（含 `\u00a0` / `\u2028` / `\f` / `\v`）捕获组
  与 `parseAttributes` 输出差异为 0。
- **导入 OPML 不为缺 scheme 的地址补 scheme**。`normalizeFeedInputUrl` 的补 scheme 是为用户
  手输地址设计的（`example.com/feed`），而 OPML 解析器已经对 `xmlUrl=` / `url=` 归一化过了；
  导入路径再补一次，会把 `not-a-url` 变成一个永远抓不到的订阅。判据落在**原始字符串**上：
  必须以 `http(s)://` 或 `feed:` / `itpc:` / `pcast:` 开头，否则计入新增的 `invalidSkipped`
  （不污染 `skippedDuplicates`，那句文案说的是"你的订阅已经都在列表里了"）。
- **冷却期有 24 小时上限**。"三个周期"只对短间隔合理：30 分钟间隔给出 90 分钟正好止住打点，
  而 `refreshInterval` 的合法上限是两周，三个周期就是 42 天——一个源连续失败 5 次后要消失一个
  半月，而它可能只是那天站点挂了。上限取 24 小时：足够让死源每轮不再被重试，又不会把恢复的源
  藏几周；30 分钟间隔的 90 分钟与手动模式的 90 分钟都不变。
- **规则的命中数缓存键带一个"豁免指纹"**（豁免行数 + 顺序敏感的滚动哈希）。缓存以
  `state.articles` 的对象标识为键，而 flags-only 回显是**就地**改同一个数组，于是另一个标签页
  点「保留」不会让缓存失效，规则面板与侧栏徽标同屏矛盾。指纹而不是纯计数，是因为"同一批回显里
  保留 B、取消保留 A"计数不变而每个数字都变；用指纹而不是清缓存，是因为读/星标回显每次都清会让
  一个展开的规则面板每次切换都重走整库（20 000 行 11.7 ms）。
- **结构签名里没有 `sectionSize`**。它唯一的消费者是 `#listCount` 的文本，而那段文本在签名比较
  **之前**就已写入——所以"本栏多了一篇文章"与"哪些卡片存在"无关。搜索框里有 1000 张卡片时，
  后台每刷新到一篇被当前查询排除在外的文章就重建整个窗口（约 1.1 万节点）：实测 5 次到达 5 次
  重建，去掉后 0 次，而表头两版都正确。匹配的文章到达时仍然会重建。
- **规则面板忙碌时不禁用持有焦点的那个控件**。浏览器给持有焦点的控件设 `disabled` 会立刻把它
  blur 掉，`captureRuleFocus()` 随后读到 `<body>` 返回 null，而 Tab 陷阱绑在对话框上——焦点在
  `<body>` 时 keydown 根本不派发过去，下一次 Tab 就走出对话框落到背景里的「全部刷新」。保留它
  是安全的：所有行内处理器动手前都先查 `savingRules`，disable 在这里只是"别让人误以为还能点"。

### 第十五轮补充的取舍

- **正则守卫的分析本身也有预算，而且计的是"展开次数"不是"产出的原子数"**。`CHAIN_ATOM_BUDGET`
  数的是推进平铺列表的原子数，而一个只含前瞻的组体**一个原子都不推**——于是
  `((((…(?=a){3}…)…){3}){3}a`（85 字符，远在 200 字符的规则上限内）把 3^16 = 43 046 721 个断言体
  塞进数组并逐个重新摊平，原子计数却始终是 0，预算从未触发：88 字符的规则让 `compileFilterRules`
  跑 13.9 秒，再深一层直接抛未捕获的 `RangeError: Invalid array length`，而五个调用点都没有
  try/catch。实测那一步 16 层 13.9 s、17 层 22 s、18 层抛错；现在 16 层 4.1 ms、18 层 3.3 ms。
  代价是 `CHAIN_WORK_BUDGET`（2000 次组体展开）——实测最大的合法消费者（内置标签规则、常规规则
  语料、套件里每一种嵌套 `{m,n}` 写法）都不到 60 次，余量 30 倍以上。这个形状**本身不是 ReDoS**
  （128 字符上 0.003 ms），所以修法是让分析有界，不是一律拒绝。
- **实测兜底按用户声明的 flags 编译，不再硬编码 `i` 再回退 `iu`**。`\p{…}` 在**没有** `u` 时不抛错，
  只是变成字面量 `p{L}`——所以旧兜底测的是**另一条正则**：`/\p{L}+\p{L}+z/u` 探针读到 0.079 ms，
  而真正会跑的那条在同一个 haystack 上要 2 590 ms，差 3.2 万倍，五层守卫于是一起放行。512 字 CJK
  标题单篇 651 ms，2 万篇外推 217 分钟。`\u{…}` 是同一个故事。
- **`getCachedFields` 不再为每篇文章各存一份小写的 `title` / `author`**。那两个字段**没有任何读者**
  （全仓库只有一句注释提到 `fields.title`），却让每篇各付一次 `toLowerCase()`；`foldedFieldText`
  还会在只请求其中一个时把两个都折一遍。2 万篇的 `field: 'title'` 扫描 33.9 ms → 8.7 ms，
  并且不再常驻 2 万对小写字符串。哨兵用 `null` 而不是 `''`：空标题折出来就是 `''`（假值），
  用 `''` 会让空字段每次都重算。
- **带前缀的 Atom 文档保留它的 CDATA 遮罩**。`stripNamespacePrefix()` 遮住 CDATA、改写标签名之后
  把文本**还原**了，而还原出来的文本已经没有 `<![CDATA[` / `]]>` 标记——`parseAtom()` 再遮一次等于
  什么都没遮，正文里的 `</entry>` 会截断整篇、正文里的 `<link rel="alternate">` 抢走条目自己的
  link（连带文章 id 指向劫持域名）、`&amp;lt;b&amp;gt;` 被二次解码成 `<b>`。现在遮罩与 `restore`
  一起交给 `parseAtom` 复用。默认命名空间路径逐字节不变（612 份文档差分对比，差异 0 份）。
- **命名空间别名按 URI 限量，每个常规名最多一个**。一条 `xmlns:cN="…"` 只要 52 字节，而它派生出的
  每个别名都让 `firstTag` 对**每个条目**多做一遍全文扫描：单条目 O(别名数)，整文档 O(别名数 × 条目数)，
  两个量都由攻击者控制且都在同一个 5 MB 预算里。实测 1000 条目 + 88 000 条声明（4.92 MB）要 **76.4 秒**
  ——同样大小的无别名文档 21 ms；`TAG_REGEX_CACHE` 还留下约 19 万个正则、堆常驻 +71 到 +196 MB。
  现在 88 000 条声明 **29 ms**、堆增长 0。上限是**按 URI** 而不是"前 N 条声明"：扁平上限下，
  恶意文档可以用 `xmlns:c0…c7` 全绑 content 模块占满名额，挤掉合法邻居需要的 Dublin Core 别名。
- **`<content src="…"/>` 在省略 `type` 时也渲染出链接**。`formatAtomContent` 的文本分支对空正文返回
  `"<p></p>"`——非空字符串、真值——于是调用方的 `|| (contentSrc ? 链接 : '')` 兜底永不执行。
  RFC 4287 §4.1.3.3 规定 `type` **默认是 `text`**，所以最常见的写法坏得最彻底。
- **无时区标识的 `T` 形态日期按 UTC 读**。此前只修了空格形态，`2024-03-04T10:00:00` 原样进
  `Date.parse` 并按规范被读成**本地时间**：同一份源在 UTC / 上海 / 纽约读出三个时刻（±14 小时），
  正是这条修复当初要消除的问题，只换了个分隔符就复发了。带 `Z` / `+08:00` / ` +0800` 的三形态不受影响。
- **`httpSiteUrl()` 是有效性测试，不是前缀测试**。`/^https?:\/\//` 放过了 `https://`（无主机）与
  `https://a b/c`（主机含空格），于是 `resolveUrl('/posts/1.html', 'https://')` 抛错并返回原文相对路径
  （`isSafeHttpUrl` 永远拒绝它），刷新合并把好的已存站点覆盖成坏值，favicon 从无到有派生。
  仍然**不做** `normalizeFeedUrl()`：契约是"照声明、只做门禁"，导出 OPML 的 `htmlUrl` 依赖这一点。
- **无 BOM 的 UTF-16 探测不数 NUL 的奇偶比值**。偶数位的 0 不是噪声：每个 `U+xx00` 的 BMP 字符把零
  **低**字节存在偶索引上，而 `一` U+4E00 / `需` U+9700 / `退` U+9000 / `最` U+6700 都是普通汉字。
  一段 92 字的中文里有 9 个（9.8%），比值跌到 4.0:1；同一段文字加长到两倍是 3.28:1，也失败，
  而更短的一份（6.56:1）却通过——同一份源换个长度就时而能读时而不能读。现在判据是
  "两种字节序里有一种能把这段字节 `fatal` 干净解出含 `<` 或 `{` 的文本"。
- **原始文本结束标签的属性串有上界（256 字符）**。`[^>]*` 在没有 `>` 时一路扫到文末，
  而引擎在每个后续 `</script ` 处重启这次扫描：一个未闭合的原始文本元素加 N 个尾部候选是 O(N²)
  （18 KB 10 ms、288 KB 2.6 s，5 MB 上限外推 850 s）。可达性在于 `makeExcerpt` 的 20 000 字符窗口
  **挡不住**这个形状——起始标签之后再无 `>`，`excerptWindow` 返回空串，于是"窗口里没有可见文本"的
  回退把整篇交给 `stripHtml`；而 worker 路径的 `makeExcerpt` 拿的是**未截断**的解析结果。
  288 KB 现在 11.3 ms。
- **被丢弃的起始标签带走它配对的结束标签**。`<div a= b="c">TEXT</div>` 此前输出 `TEXT</div>`——
  起始标签被丢、结束标签留下，输出不平衡。浏览器按规范把 `a= b="c"` 读成**一个**属性，形状本身无害，
  坏的是"丢起始、留结束"的不对称。配平用**按名栈**而不是计数器：被丢的起始标签里可以嵌一个被保留的
  同名标签，它的 `</div>` 先到，计数器会吃掉它。栈必须由**每一个**被保留的起始标签压入
  （带属性的那一条曾经漏掉，导致 `</name>` 弹错条目）。
- **真 GBK 正文不再因为"合法序列 ≥ 非法序列"被当成受损 UTF-8**。GBK 的 23 940 个双字节字符里有
  **1 920 个（8.0%）**恰好也是合法 UTF-8 序列，且包含 `一 为 之 说 也 时 要 去 十 然 小 同 么 学 前 只 没 实`。
  乱码**零个 U+FFFD**，`parseFeed` 照样成功，没有任何地方报错（"小学同学" → "Сѧͬѧ"）。
  4 字标题 5.3% 被误解，长度 ≥8 字时 0%。仍有两个纯由这批组合构成的短标题修不好：字节层没有
  任何结构证据能把它们与"受损的 UTF-8 拉丁正文"区分开，翻过去会更糟——这条局限与今天的行为一致，
  测试里显式钉住。
- **`makeExcerpt` 只在块级标签处断词**。行内元素（`b`/`em`/`strong`/`span`/`sup`/`sub`/`a`/`ruby`/`wbr`）
  渲染时不产生空白，塞空格会把词切碎：`<p>Un<b>believ</b>able</p>` 变成 "Un believ able"、
  `H<sub>2</sub>O` 变成 "H 2 O"、`1<sup>st</sup>` 变成 "1 st"。摘要是**卡片正文**也是**搜索 haystack**，
  于是用户按屏幕上看到的词搜索会搜不到（实测 "unbelievable" / "h2o" / "1st place" 各 0/8 命中）。
- **OPML 往返保留 `idBase`、原始声明地址，并且不让"声明了订阅源但地址不可用"的 outline 变成文件夹**。
  三件事：导出写 `luminaIdBase`（仅当 `idBase !== url`，否则属性省略，已有导出逐字节不变）；
  解析器交出 `declaredUrl`（**原始**字符串），因为 `importFeedList` 拒绝导入它自己补过 scheme 的地址，
  而解析器返回时那个信息已经丢了——`not-a-url` 于是通过门禁成了永远抓不到的订阅；
  声明了 `xmlUrl=` 却不可用（`ftp:` / `javascript:` / 带凭据）的 outline 此前落进文件夹分支并压栈，
  把它之后**所有同级订阅源**塞进一个以它命名的假文件夹。
- **置顶行占住正文窗口后，非置顶保留行不再永久"缺正文"**。`compactParsedItems()` 按解析出的条目
  排序后只保留最新 `bodyLimit` 条的正文，而置顶行不参与排序竞争——它们占住窗口前 N 名，
  把同样保留但非置顶的行挤到窗口外，这些行却仍被 `bodylessByFeed` 计入，于是该源**每轮整份重下**、
  正文永远补不回来。实测出厂默认设置（保留 50 / 星标最新 12 篇）：三轮都是 432 KB/轮、
  `newCount` 停在 0。修后三轮全部走条件请求。
- **退订写失败时墓碑原样保留**。`deleteFeed` 的两次 `forgetFeedGraves` 此前不是 `finally`：
  第一次已经把墓碑清空、而 `saveFeedsAndArticles` 抛错时订阅源还在库里，下一轮刷新把已清理的文章
  当新文章重新入库并弹通知（实测 3 篇复活、徽标 2→3、1 条通知）。现在失败分支把墓碑放回去再抛。
- **HTML 自动发现路径与直接输入走同一道凭据门禁**。发现路径此前把候选直接交给 `normalizeFeedUrl()`，
  不查凭据，于是 `fetchFeedRaw` 抛出的 `TypeError` 原文（**含明文口令**）进 `lastError` 并显示在界面上；
  同一地址直接输入则正确返回 `INVALID_URL`。
- **零订阅不再报「请重新授权」**。`hasFeedAccess([])` 此前返回 `false`，`background.js` 于是回
  `NO_HOST_ACCESS`——一个没有任何订阅的用户被要求重新授权一件不存在的事。判据推广成
  "**没有需要授权的源**"（全是不可询问的行也算），而畸形行**不能**冒充授权。
- **`hasFeedAccess()` 问命名空间本身，不问摘下来的方法**。两个引擎都绑定这些 API，脱离命名空间调用会抛
  `Illegal invocation`——正是 `storage.js` 为 `storage.local` 记下的规则。两个 `catch` 此前语义相反：
  全量询问抛异常 `return true`（"已授权"），逐源询问抛异常跳过；而且前者提前 return，让第十四轮加的
  逐源兜底成了死代码。于是被撤销的授权被报成已授权，刷新闸门放行，每个源各自 `Failed to fetch`，
  界面把权限问题说成网络故障——恰好是它要消除的那件事。
- **逐源 match pattern 不带端口**。`url.origin` 保留显式非默认端口，而 match pattern 的 host
  **不能**带端口：Chromium 直接拒绝该 pattern，Gecko 接受但匹配不到任何 URL。自建 RSS 服务跑在
  `:8080` / `:3000` / `:1200` 上是常态，这类用户即使正确授权也会被 `NO_HOST_ACCESS` 挡住，
  文案还让他们去重做一件已经做过、且做了也没用的事。
- **被回拨的时钟不再让源永久"冷却"或永久排队尾**。`lastFetched` 落在未来时 `now - lastFetched` 是负数，
  恒 `< cooldownMs`；`stalestFirst` 用原值排序又把它永久排到队尾，而 run 的时间预算从队头开始消耗。
  两处取 0（"从未抓取"）而不是夹到 `now`：一个被决定重试的源不能同时被排成"最新"。
- **`getKeys()` 只在真的超预算时才付**。`trimBodyStorage()` 此前在 `if (used <= target) return 0;`
  **之前**就取了键列表，而键列表只在后面的回收循环里用——库未超预算时那次 `getKeys()` 纯属浪费。
  大库空闲刷新 2 次 → 1 次。
- **`maintainStorage()` 在 `filterRules` 键不存在时返回 `[]` 而不是 `undefined`**，于是
  `updateUnreadBadge` 不会为它多读一次整库（键缺失时整库读 4 次 → 3 次）。
- **设置「保存」在 patch 为空时也还原预览**。空 patch 的早退只调 `hideModal`，而 `closeModal`
  （Esc / 取消 / 背景 / ×）调 `hideModal` + `restoreSettingsPreview()`；设置对话框开着时
  `renderAllUnsafe` **故意**跳过字号与正文宽度的应用（让预览不被存储值覆盖），于是
  "另一个上下文改了字号 → 点保存但没动表单"之后阅读面板停在旧值，直到下一次任意渲染。
- **越界的保留篇数当场钳回字段，而不是保存时静默丢弃**。`formRetentionLimit` 把输入钳到 `[20, 200]`
  后与**已经钳过的**基线比较，基线在边界上时"用户改了值"被判成"没改"：patch 为空、无写入、无 toast，
  用户重开的对话框里 999 无声消失。
- **「清理已读旧文章」先确认，并说出会删多少篇**。这是整个 reader 里唯一一处不可逆的批量删除
  （被清掉的文章会写墓碑，下一轮刷新不再抓回），此前一次点击就执行；而**可恢复**的取消订阅反而有确认。
  零可删时提前返回，不再播报"已清理 0 篇"。
- **被拒的「保留」会回滚，并且落在活记录上**。`setFilterExempt` 是三个标志写入里唯一没有回滚路径的：
  `persistArticleFlags` 在 await **之前**就把标记放进 `optimisticFlags`，窗口内落地的回显把它涂到新快照的
  每一行上，写入被拒时那一项已经从 `optimisticFlags` 删掉、也没有任何东西撤销它——卡片显示「已免过滤」、
  文章出现在全部文章里、从被过滤视图消失、`#countHidden` 掉到 0，而库里规则仍然命中它。
- **`explicitlyUnreadIds` 的守卫绑定"只有 flush 能重入队"**。`toggleArticleRead` 在调 `releaseGuardIfIdle`
  之前就把自己从 `inflightReadIds` 删掉，于是那个 `inflightReadIds.size === 0` 判断只对**别的**批次敏感：
  另一批在飞时守卫不释放，而保留它的那批成功后**没有任何路径**再释放它。A 之后再次被打开时照常入队发送
  一次，但一次瞬时失败后重入队被守卫挡住——卡片已读、库里未读、只试 1 次、没有 toast。
  批量已读（`markFeedRead` / 全部已读）也往 `inflightReadIds` 放 id 却**永不重入队**，所以
  "批量写在飞时按 m" 同样锁死守卫。判据因此是新的 `inflightFlushIds`。
- **批量已读的成功播报在写确认之后**。`#toast` 是 `role="status" aria-live="polite"`，两次
  `textContent` 赋值是两次独立播报；写入被拒时读屏用户先听到"已把 5 篇标为已读"（假消息）、
  再听到"操作失败"。视觉用户只看到第二条，所以这个缺陷只对看不见 toast 被覆盖的受众存在。
- **每分钟的相对时间重绘只在值真的变了时才写**。同文件对 `#listCount` 与 `#articleReader` header
  都做了显式守卫，`[data-card-time]` 没有：300 张卡片时每分钟无条件写 600 次，值没变也写。
- **「取消编辑」/「恢复默认」/ 删掉最后一条规则 / 跨标签页收起内置规则组 / 列表被自己的操作清空，
  焦点都不再落到 `<body>`**。共同根因是 `replaceChildren` / `hidden = true` 之后没有兜底处理
  "被聚焦的节点刚刚消失"，而 Tab 陷阱绑在对话框上——焦点在 `<body>` 时 `keydown` 根本不派发过去，
  下一次 Tab 走出对话框落到背景里的「全部刷新」。第十四轮只覆盖了"删除规则行"一条路径。
  列表被清空时两条兜底都查卡片（返回 null），需要第三个落点 `#searchInput`。
- **弹窗的主题/语言写入有按字段的在途守卫与请求序号**。两个按钮此前在 `await` 期间不禁用自己，
  每个请求各自持有一份 `previous` 并无条件回滚到**自己的** previous：第 1 个被拒 + 第 2 个成功时
  界面回到 system、存储是 dark、toast 说"操作失败"——而那次写入其实成功了。
  序号保证只有仍是最新请求的那个才回滚；按字段隔离（不是全局单标志）让语言与主题互不连坐。
- **弹窗读取失败时也应用用户的语言与主题**。`setLanguage` 只在成功路径上执行，失败时错误态
  （`loadFailed` / `retry` + `<html lang>`）全部落到默认中文——en 用户看到中文错误态。
- **「正在订阅」按钮的重绘不再清空 class**。`subscribing` 分支只设 `disabled`/`textContent`/`aria-label`，
  从不设 `className`；一次无关的 storage 回显之后它变成裸 `<button>`、浏览器默认样式——
  正是 `paintDetectedButton` 的注释声称已消灭的那类问题。
- **孤儿文章的 feed 名用「已取消订阅」，与阅读器一致**。退订**故意**保留星标/免过滤的行，
  它们的 `feedId` 指向已不存在的源，弹窗此前渲染成空串（`aria-label` 里也少一段），
  而 `unknownFeed` 在 `popup.js` 里零命中——同一策略两处各写各的。
- **扩展被更新后说的是「请刷新此页面」**。上下文失效时每次 `sendMessage` 都抛
  `Extension context invalidated.`，弹窗的主题/语言路径不调 `describeFeedError`，一律
  "操作失败，请稍后重试"——邀请用户重试一件永远不会成功的事；同一时刻刷新按钮与阅读器都答对了。
- **语言按钮的可访问名包含可见标签**。`applyI18nToDOM` 此前对**所有** `[data-i18n-title]` 元素
  镜像 `aria-label`，而语言按钮**有可见文字**（`EN` / `中文`）：可访问名不含可见标签
  （WCAG 2.5.3 失败，语音控制用户说"EN"点不到它），且可见文字表达的正是"会切到哪种语言"、
  被 `aria-label` 完全覆盖。现在是「切换界面语言：EN」。
- **`.app-shell` 的 `overflow` 两值顺序**。`overflow: <x> <y>`，所以 `overflow: hidden auto` 是
  **横向裁掉、纵向滚动**——与它自己下面那行注释（"a horizontal scrollbar is the honest fallback"）
  正好相反，也正是它声称要修的"被挤扁的布局无法恢复"。基础模板把三栏钉死在
  260 + 10 + 340 + 10 + 360 = 980px，所以 901–979px 的窗口在 `applyColumnWidths()` 跑完之前横向溢出，
  而 `html, body` 也是 `overflow: hidden`——只有 `.app-shell` 自己能给那条滚动条。
- **三处源码断言的窗口从"固定字符数"改成"结构边界"**。`review-ten` 的两处（设置保存 handler、
  `flushPendingReads` 的放弃分支）与 `review-eleven` 的一处（`setFilterExempt`）此前用
  `indexOf(…) + N` 截取源码；第十五轮的修复让那几段变长，被断言的那一行就掉出了窗口，
  于是断言在**正确**的代码上失败。字符预算量的是它关心的那行**上方**的注释体积，
  而后一轮只能把那一行越推越远——结束在下一个顶层声明处（handler 的下一个 `on(els.`、
  函数的下一个 `function `、函数自己的收尾大括号）才是量对了东西。

## 许可证 / License

[MIT](LICENSE)
