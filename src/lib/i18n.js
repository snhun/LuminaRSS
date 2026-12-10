/**
 * Runtime i18n module.
 * Defaults to Simplified Chinese ('zh_CN') and supports instant switching to English ('en').
 */
export const DEFAULT_LANG = 'zh_CN';
const SUPPORTED_LANGS = ['zh_CN', 'en'];

export const MESSAGES = {
  zh_CN: {
    appName: '流光 RSS',
    appFullName: '流光 RSS 阅读器',
    openReader: '打开完整阅读器',
    refreshAll: '全部刷新',
    refreshing: '正在刷新...',
    refreshFeed: '刷新此订阅源',
    addFeed: '添加订阅',
    addFeedTitle: '添加 RSS / Atom 订阅源',
    editFeedTitle: '编辑订阅源',
    feedUrlLabel: '订阅源地址 (URL)',
    feedUrlPlaceholder: 'https://example.com/feed.xml',
    feedTitleLabel: '自定义名称（可选）',
    feedTitlePlaceholder: '留空将自动获取订阅源标题',
    feedFolderLabel: '分组文件夹',
    feedFolderPlaceholder: '例如：科技、资讯、博客',
    defaultFolder: '默认分组',
    subscribe: '订阅',
    subscribed: '已订阅',
    subscribing: '正在订阅...',
    cancel: '取消',
    close: '关闭',
    save: '保存',
    delete: '删除',
    edit: '编辑',
    confirmDeleteFeed: '确定要取消订阅「{title}」吗？该订阅源下的未收藏文章也将被移除。',
    detectedFeedsTitle: '当前页面发现的订阅源',
    noDetectedFeedsTitle: '未发现订阅源',
    noDetectedFeedsHint: '此页面没有声明订阅源，可在下方直接粘贴订阅链接。',
    quickAddLabel: '订阅源链接',
    quickAddPlaceholder: '粘贴 RSS / Atom 链接快速订阅...',
    latestUnread: '最新未读',
    noUnreadPopup: '太棒了，当前没有未读文章。',
    noFeedsPopup: '还没有订阅源，在上方粘贴链接订阅，或打开完整阅读器导入 OPML。',
    allArticles: '全部文章',
    unreadArticles: '未读文章',
    starredArticles: '我的收藏',
    hiddenArticles: '被过滤',
    hiddenArticlesHint: '被过滤规则隐藏的文章',
    hiddenEmptyList: '当前范围内没有被过滤的文章',
    cardHiddenBy: '被「{rule}」过滤',
    cardKeep: '保留',
    cardExempt: '已免过滤',
    cardExemptHint: '点击恢复过滤',
    articleKept: '已保留这篇，不再被过滤',
    articleRefiltered: '已恢复过滤',
    feedsSection: '订阅源',
    searchLabel: '搜索文章',
    searchPlaceholder: '搜索文章标题、摘要或作者...',
    filterAll: '全部',
    filterUnread: '未读',
    filterStarred: '收藏',
    timeFilterLabel: '时间范围',
    timeAll: '全部时间',
    timeToday: '24 小时内',
    time7d: '近 7 天',
    time30d: '近 30 天',
    sortNewest: '最新优先',
    sortOldest: '最早优先',
    filterRules: '过滤规则',
    filterRuleCountHint: '过滤规则：共 {total} 条生效（内置 {builtin} 条）',
    filterRulesTitle: '文章过滤规则',
    filterPatternLabel: '关键词或正则（如 广告 或 /促销|推广/i）',
    filterPatternPlaceholder: '输入关键词或 /正则表达式/',
    filterFieldLabel: '匹配范围',
    filterFieldAll: '标题 / 摘要 / 作者',
    filterFieldTitle: '仅标题',
    filterFieldAuthor: '仅作者',
    filterScopeLabel: '生效订阅源',
    filterScopeAll: '全部订阅源',
    filterActionLabel: '匹配动作',
    filterActionHide: '屏蔽隐藏',
    filterActionMarkRead: '自动标为已读',
    filterActionStar: '自动收藏',
    filterActionHighlight: '高亮标记',
    filterAddBtn: '添加规则',
    filterEmptyList: '暂无过滤规则，可在上方添加关键词或正则规则。',
    filterRuleAdded: '已添加过滤规则',
    filterRuleDeleted: '已删除过滤规则',
    builtinRulesTitle: '内置规则',
    filterCustomTitle: '我的规则',
    builtinRuleTag: '内置',
    builtinRuleAd: '广告与赞助',
    builtinRulePromo: '促销与抽奖',
    builtinRuleSpamTag: '论坛引流标签',
    builtinRuleDigest: '周报与合辑',
    builtinRuleJobs: '招聘与征稿',
    filterSaveEdit: '保存修改',
    filterCancelEdit: '取消编辑',
    filterResetDefault: '恢复默认',
    filterEditingBuiltin: '正在编辑内置规则：{name}',
    filterEditingRule: '正在编辑规则：{pattern}',
    ruleEditedTag: '已修改',
    ruleProblemUnsafe: '规则含灾难性回溯写法，已降级为按整段模式文本字面匹配（几乎不会命中）',
    ruleProblemSyntax: '正则语法无效，已降级为按整段模式文本字面匹配（几乎不会命中）',
    ruleProblemFlags: '不支持的正则标志（v/y），该规则未生效',
    ruleToggleLabel: '启用规则：{pattern}',
    ruleClickToEdit: '点击修改',
    ruleUpdated: '已更新规则',
    builtinRuleSaved: '已更新内置规则',
    builtinRuleReset: '已恢复默认规则',
    builtinRuleSummary: '{on}/{total} 启用',
    ruleHitCount: '已命中 {n} 篇',
    ruleHitCountOff: '开启后会命中 {n} 篇',
    ruleSampleHint: '示例：{list}',
    filterHiddenNotice: '已按规则隐藏 {n} 篇 · 点此查看',
    markAllRead: '全部已读',
    markAllReadDone: '已把 {n} 篇标为已读',
    markAllReadFiltered: '本列表已读',
    markRead: '标为已读',
    markUnread: '标为未读',
    star: '收藏',
    unstar: '取消收藏',
    openOriginal: '查看原文',
    filterByFeed: '只看该订阅源',
    unknownFeed: '已取消订阅',
    feedGone: '这个订阅源已被删除',
    feedFailStreak: '连续 {n} 次失败',
    feedRowUnread: '{n} 篇未读',
    feedLastFetched: '上次刷新：{time}',
    copyLink: '复制链接',
    linkCopied: '链接已复制',
    emptyArticleList: '暂无符合条件的文章',
    emptyUnreadList: '没有未读文章，全部读完了',
    emptyUnreadAction: '查看全部文章',
    emptyReaderTitle: '选择一篇文章开始阅读',
    emptyReaderHint: '使用键盘 J / K 快速切换文章，M 切换已读，S 收藏，O 打开原文。',
    onboardingTitle: '欢迎使用流光 RSS 阅读器',
    onboardingDesc: '订阅你喜爱的博客、新闻网站或技术专栏，在一个干净无干扰的空间中高效阅读。',
    loadMore: '加载更多（剩余 {n} 篇）',
    listCapped: '已显示前 {shown} 篇（共 {total} 篇），用搜索或筛选缩小范围',
    jumpBeyondCap: '这篇太旧，不在前 {shown} 篇之内；已打开正文，可用搜索找到它',
    listCountTotal: '本栏共 {total} 篇',
    listCountFiltered: '筛选命中 {matched} 篇，本栏共 {total} 篇',
    importOpml: '导入 OPML',
    exportOpml: '导出 OPML',
    opmlImportSuccess: '成功导入 {count} 个订阅源',
    opmlImportEmpty: '未在 OPML 文件中找到新的订阅源',
    opmlImportAllDuplicates: '文件里的 {count} 个订阅源都已经订阅过了',
    opmlImportTruncated: '已导入 {count} 个订阅源，另有 {skipped} 个超出上限（最多 {max} 个）',
    opmlImportTruncatedNoMax: '已导入 {count} 个订阅源，另有 {skipped} 个超出上限',
    feedLimitReached: '订阅源数量已达上限（{max} 个）',
    feedLimitReachedStale: '订阅源已达上限（{max} 个），其中 {stale} 个长期加载失败——删掉它们就能继续添加',
    opmlImportError: 'OPML 文件解析失败，请确认文件格式正确',
    opmlImportFailed: '导入订阅失败：{error}',
    opmlFileTooLarge: 'OPML 文件过大（超过 5MB）',
    settings: '设置',
    settingsTitle: '阅读器设置',
    switchLanguage: '切换界面语言',
    // 语言按钮**有可见文字**（`EN` / `中文`），所以它的可访问名不能只是「切换界面语言」：
    // WCAG 2.5.3 要求可访问名包含可见标签，否则语音控制用户说「EN」点不到这个按钮；
    // 同时可见标签本身就是「按下去会切到哪种语言」，丢掉它就等于让屏幕阅读器用户不知道
    // 这个按钮会切到哪。`{label}` 由 `languageSwitchLabel()` 提供，两种语言都用同一个占位符。
    switchLanguageNamed: '切换界面语言：{label}',
    themeSystem: '跟随浏览器/系统',
    themeLight: '浅色模式',
    themeDark: '深色模式',
    themeSwitched: '外观已切换：{mode}',
    fontSizeLabel: '正文字号',
    fontSmall: '小',
    fontMedium: '中',
    fontLarge: '大',
    clickActionLabel: '点击图标时',
    clickActionPopup: '打开弹窗（默认）',
    clickActionReader: '直接打开完整阅读器',
    showFaviconsLabel: '显示订阅源图标',
    feedMenuTitle: '订阅源操作',
    refreshFeedHint: '点击图标刷新此订阅源',
    markFeedRead: '全部标为已读',
    markFeedReadDone: '已将该订阅源的 {count} 篇文章标为已读',
    markFeedReadEmpty: '该订阅源没有未读文章',
    copyFeedUrl: '复制订阅地址',
    feedUrlCopied: '订阅地址已复制',
    contentWidthLabel: '正文宽度',
    widthNarrow: '窄（62%）',
    widthMedium: '标准（78%）',
    widthWide: '宽（92%）',
    toggleListControls: '展开/收起筛选与搜索',
    activeSearch: '搜索“{q}”',
    resizerHint: '拖动调整分栏宽度，双击恢复默认',
    refreshIntervalLabel: '自动刷新间隔',
    intervalManual: '仅手动刷新',
    interval15: '每 15 分钟',
    interval30: '每 30 分钟',
    interval60: '每 1 小时',
    interval120: '每 2 小时',
    intervalCustom: '每 {n} 分钟',
    notifyNewLabel: '新文章桌面通知',
    notifyNewDesc: '后台抓取到新文章时弹出浏览器通知',
    themeLabel: '主题',
    openUnreadLabel: '默认显示未读文章',
    openUnreadDesc: '打开时直接进入未读视图',
    autoMarkReadLabel: '打开文章自动标为已读',
    maxArticlesLabel: '单个订阅源最多保留文章数',
    autoPruneLabel: '自动清理旧文章',
    autoPruneDesc: '删除早于所选时间的文章；收藏和标为「保留」的文章不会被删',
    autoPruneNever: '不清理',
    autoPrune7d: '7 天前的文章',
    autoPrune30d: '30 天前的文章',
    autoPrune90d: '90 天前的文章',
    autoPrune180d: '180 天前的文章',
    autoPrune365d: '1 年前的文章',
    autoPruneDone: '已清理 {count} 篇过期文章',
    retentionTrimmed: '已按保留上限清理 {count} 篇文章',
    feedAddedSuccess: '已成功订阅「{title}」',
    feedAlreadyExists: '该订阅源已在列表中',
    feedFetchFailed: '获取订阅源失败：{error}',
    errorHttp: '服务器返回 {status}',
    errorTimeout: '连接超时',
    errorTooLarge: '订阅源内容过大',
    errorUnsupported: '无法识别订阅源格式',
    errorNetwork: '网络连接失败',
    errorNoHostAccess: '扩展没有访问网站的权限，请在扩展设置里重新授权',
    refreshComplete: '刷新完成，新增 {count} 篇文章',
    refreshPartialError: '刷新完成，新增 {count} 篇（{failed} 个源失败）',
    refreshNoNew: '已是最新，暂无新文章',
    refreshSkipped: '{n} 个订阅源本次未刷新（用时超限），下一轮会继续',
    refreshHiddenNew: '{n} 篇被过滤规则隐藏或自动已读',
    refreshCooling: '{n} 个订阅源连续失败，已暂停自动重试（点该源右侧 ↻ 可强制刷新）',
    newArticlesNotifTitle: '流光 RSS 有新内容',
    newArticlesNotifBody: '本次刷新共获取到 {count} 篇新文章',
    justNow: '刚刚',
    minutesAgo: '{n} 分钟前',
    hoursAgo: '{n} 小时前',
    daysAgo: '{n} 天前',
    errorInvalidUrl: '请输入有效的 http:// 或 https:// 订阅源链接',
    genericError: '操作失败，请稍后重试',
    contextInvalidated: '扩展已更新，请刷新此页面',
    clearReadOld: '清理已读旧文章',
    clearReadDone: '已清理 {count} 篇已读未收藏文章',
    // 这是一次不可逆的批量删除（被清掉的文章会写墓碑，下一轮刷新不再抓回），所以它和取消订阅
    // 一样要先确认，并且把「这一下会删多少篇」写在问题里——点之前最需要知道的就是这个数字。
    // `{n}` 而不是 `{count}`：它和 `confirmDeleteFeed` 的 `{title}` 一样是「问题里的那个量」，
    // 而 `clearReadDone` 的 `{count}` 是事后报告；两个不同的占位符名让一句文案里的两者不会混用。
    confirmClearRead: '确定要清理 {n} 篇已读未收藏文章吗？清理后这些文章不会在下次刷新时重新抓回，且无法撤销。',
    clearReadNone: '没有可清理的已读文章',
    storageUsage: '{articles} 篇文章 · {feeds} 个订阅源 · 本地占用 {size}',
    readFlushFailed: '部分「已读」状态没能保存，刷新页面后可能恢复为未读',
    loadFailed: '订阅数据加载失败，请重试',
    retry: '重试',
  },
  en: {
    appName: 'Lumina RSS',
    appFullName: 'Lumina RSS Reader',
    openReader: 'Open Full Reader',
    refreshAll: 'Refresh All',
    refreshing: 'Refreshing...',
    refreshFeed: 'Refresh this feed',
    addFeed: 'Add Feed',
    addFeedTitle: 'Add RSS / Atom Feed',
    editFeedTitle: 'Edit Feed',
    feedUrlLabel: 'Feed URL',
    feedUrlPlaceholder: 'https://example.com/feed.xml',
    feedTitleLabel: 'Custom Title (optional)',
    feedTitlePlaceholder: 'Leave blank to use feed title',
    feedFolderLabel: 'Folder',
    feedFolderPlaceholder: 'e.g. Tech, News, Blogs',
    defaultFolder: 'General',
    subscribe: 'Subscribe',
    subscribed: 'Subscribed',
    subscribing: 'Subscribing...',
    cancel: 'Cancel',
    close: 'Close',
    save: 'Save',
    delete: 'Delete',
    edit: 'Edit',
    confirmDeleteFeed: 'Unsubscribe from "{title}"? Unstarred articles from this feed will also be removed.',
    detectedFeedsTitle: 'Feeds detected on this page',
    noDetectedFeedsTitle: 'No feeds found',
    noDetectedFeedsHint: 'This page does not advertise a feed — paste a feed URL below.',
    quickAddLabel: 'Feed URL',
    quickAddPlaceholder: 'Paste an RSS / Atom feed URL...',
    latestUnread: 'Latest Unread',
    noUnreadPopup: 'All caught up! No unread articles.',
    noFeedsPopup: 'No feeds yet — paste a link above to subscribe, or open the full reader to import an OPML file.',
    allArticles: 'All Articles',
    unreadArticles: 'Unread',
    starredArticles: 'Starred',
    hiddenArticles: 'Filtered',
    hiddenArticlesHint: 'Articles hidden by filter rules',
    hiddenEmptyList: 'Nothing is being filtered here',
    cardHiddenBy: 'Hidden by "{rule}"',
    cardKeep: 'Keep',
    cardExempt: 'Kept',
    cardExemptHint: 'Click to filter it again',
    articleKept: 'Kept this article',
    articleRefiltered: 'Filtering restored',
    feedsSection: 'Feeds',
    searchLabel: 'Search articles',
    searchPlaceholder: 'Search titles, summaries, or authors...',
    filterAll: 'All',
    filterUnread: 'Unread',
    filterStarred: 'Starred',
    timeFilterLabel: 'Time range',
    timeAll: 'Any time',
    timeToday: 'Last 24h',
    time7d: 'Last 7 days',
    time30d: 'Last 30 days',
    sortNewest: 'Newest first',
    sortOldest: 'Oldest first',
    filterRules: 'Filter Rules',
    filterRuleCountHint: 'Filter Rules: {total} active ({builtin} built-in)',
    filterRulesTitle: 'Article Filter Rules',
    filterPatternLabel: 'Keyword or Regex (e.g. sponsored or /promo|deal/i)',
    filterPatternPlaceholder: 'Enter keyword or /regex/',
    filterFieldLabel: 'Match In',
    filterFieldAll: 'Title / Summary / Author',
    filterFieldTitle: 'Title only',
    filterFieldAuthor: 'Author only',
    filterScopeLabel: 'Apply To',
    filterScopeAll: 'All feeds',
    filterActionLabel: 'Action',
    filterActionHide: 'Hide',
    filterActionMarkRead: 'Auto-mark read',
    filterActionStar: 'Auto-star',
    filterActionHighlight: 'Highlight',
    filterAddBtn: 'Add Rule',
    filterEmptyList: 'No filter rules yet. Add a keyword or regex rule above.',
    filterRuleAdded: 'Filter rule added',
    filterRuleDeleted: 'Filter rule deleted',
    builtinRulesTitle: 'Built-in',
    filterCustomTitle: 'My rules',
    builtinRuleTag: 'Built-in',
    builtinRuleAd: 'Ads & sponsored',
    builtinRulePromo: 'Promos & giveaways',
    builtinRuleSpamTag: 'Forum promo tags',
    builtinRuleDigest: 'Weekly digests',
    builtinRuleJobs: 'Job posts',
    filterSaveEdit: 'Save Changes',
    filterCancelEdit: 'Cancel Edit',
    filterResetDefault: 'Reset to Default',
    filterEditingBuiltin: 'Editing built-in rule: {name}',
    filterEditingRule: 'Editing rule: {pattern}',
    ruleEditedTag: 'Edited',
    ruleProblemUnsafe: 'This rule could backtrack catastrophically, so it now matches its own text literally and will almost never hit',
    ruleProblemSyntax: 'Invalid regular expression, so it now matches its own text literally and will almost never hit',
    ruleProblemFlags: 'Unsupported regex flags (v/y) — this rule is not applied',
    ruleToggleLabel: 'Enable rule: {pattern}',
    ruleClickToEdit: 'Click to edit',
    ruleUpdated: 'Rule updated',
    builtinRuleSaved: 'Built-in rule updated',
    builtinRuleReset: 'Default rule restored',
    builtinRuleSummary: '{on}/{total} on',
    ruleHitCount: '{n} matched',
    ruleHitCountOff: 'would match {n}',
    ruleSampleHint: 'Examples: {list}',
    filterHiddenNotice: '{n} hidden by rules · view',
    markAllRead: 'Mark All Read',
    markAllReadDone: 'Marked {n} article(s) as read',
    markAllReadFiltered: 'Mark listed read',
    markRead: 'Mark Read',
    markUnread: 'Mark Unread',
    star: 'Star',
    unstar: 'Unstar',
    openOriginal: 'Open Original',
    filterByFeed: 'Show only this feed',
    unknownFeed: 'Unsubscribed',
    feedGone: 'This feed has been deleted',
    feedFailStreak: '{n} failures in a row',
    feedRowUnread: '{n} unread',
    feedLastFetched: 'Last refresh: {time}',
    copyLink: 'Copy Link',
    linkCopied: 'Link copied',
    emptyArticleList: 'No matching articles',
    emptyUnreadList: 'All caught up — nothing unread',
    emptyUnreadAction: 'Show all articles',
    emptyReaderTitle: 'Select an article to start reading',
    emptyReaderHint: 'Shortcuts: J / K to navigate, M to toggle read, S to star, O to open original.',
    onboardingTitle: 'Welcome to Lumina RSS Reader',
    onboardingDesc: 'Subscribe to your favorite blogs, news sites, and newsletters in one clean, distraction-free reader.',
    loadMore: 'Load more ({n} remaining)',
    listCapped: 'Showing the first {shown} of {total} — narrow it with search or filters',
    jumpBeyondCap: 'That article is older than the first {shown} — it is open, but search to find it in the list',
    listCountTotal: '{total} in this view',
    listCountFiltered: '{matched} of {total} match the current filter',
    importOpml: 'Import OPML',
    exportOpml: 'Export OPML',
    opmlImportSuccess: 'Imported {count} new feed(s)',
    opmlImportEmpty: 'No new feeds found in OPML file',
    opmlImportAllDuplicates: 'All {count} feed(s) in the file are already subscribed',
    opmlImportTruncated: 'Imported {count} feed(s); {skipped} skipped (limit {max})',
    opmlImportTruncatedNoMax: 'Imported {count} feed(s); {skipped} skipped over the limit',
    feedLimitReached: 'Feed limit reached ({max} feeds)',
    feedLimitReachedStale: 'Feed limit reached ({max} feeds), and {stale} of them have been failing for a long time — remove those to add more',
    opmlImportError: 'Failed to parse OPML file. Please check the file format.',
    opmlImportFailed: 'Import failed: {error}',
    opmlFileTooLarge: 'OPML file is too large (>5MB)',
    settings: 'Settings',
    settingsTitle: 'Reader Settings',
    switchLanguage: 'Switch language',
    switchLanguageNamed: 'Switch language: {label}',
    themeSystem: 'Auto (Browser / System)',
    themeLight: 'Light',
    themeDark: 'Dark',
    themeSwitched: 'Theme: {mode}',
    fontSizeLabel: 'Reading Font Size',
    fontSmall: 'Small',
    fontMedium: 'Medium',
    fontLarge: 'Large',
    clickActionLabel: 'Toolbar icon opens',
    clickActionPopup: 'Popup (default)',
    clickActionReader: 'Full reader',
    showFaviconsLabel: 'Show feed icons',
    feedMenuTitle: 'Feed actions',
    refreshFeedHint: 'Click the icon to refresh this feed',
    markFeedRead: 'Mark all as read',
    markFeedReadDone: 'Marked {count} article(s) in this feed as read',
    markFeedReadEmpty: 'This feed has no unread articles',
    copyFeedUrl: 'Copy feed URL',
    feedUrlCopied: 'Feed URL copied',
    contentWidthLabel: 'Article width',
    widthNarrow: 'Narrow (62%)',
    widthMedium: 'Standard (78%)',
    widthWide: 'Wide (92%)',
    toggleListControls: 'Show/hide search and filters',
    activeSearch: 'Search “{q}”',
    resizerHint: 'Drag to resize panes, double-click to reset',
    refreshIntervalLabel: 'Auto-Refresh Interval',
    intervalManual: 'Manual only',
    interval15: 'Every 15 minutes',
    interval30: 'Every 30 minutes',
    interval60: 'Every 1 hour',
    interval120: 'Every 2 hours',
    intervalCustom: 'Every {n} minutes',
    notifyNewLabel: 'Desktop Notifications',
    notifyNewDesc: 'Show a browser notification when new articles arrive',
    themeLabel: 'Theme',
    openUnreadLabel: 'Open the unread view by default',
    openUnreadDesc: 'Start on the unread view',
    autoMarkReadLabel: 'Mark as read when opened',
    maxArticlesLabel: 'Max articles kept per feed',
    autoPruneLabel: 'Auto-clean old articles',
    autoPruneDesc: 'Removes articles older than the selected age; starred and kept ones stay',
    autoPruneNever: 'Never',
    autoPrune7d: 'Older than 7 days',
    autoPrune30d: 'Older than 30 days',
    autoPrune90d: 'Older than 90 days',
    autoPrune180d: 'Older than 180 days',
    autoPrune365d: 'Older than 1 year',
    autoPruneDone: 'Removed {count} expired article(s)',
    retentionTrimmed: 'Trimmed {count} article(s) to the retention limit',
    feedAddedSuccess: 'Subscribed to "{title}"',
    feedAlreadyExists: 'This feed is already in your list',
    feedFetchFailed: 'Failed to fetch feed: {error}',
    errorHttp: 'server returned {status}',
    errorTimeout: 'connection timed out',
    errorTooLarge: 'feed is too large',
    errorUnsupported: 'unrecognised feed format',
    errorNetwork: 'network request failed',
    errorNoHostAccess: 'This extension lost permission to access websites — re-grant it in the extension settings',
    refreshComplete: 'Refreshed: {count} new article(s)',
    refreshPartialError: 'Refreshed: {count} new ({failed} feed(s) failed)',
    refreshNoNew: 'Up to date — no new articles',
    refreshSkipped: '{n} feed(s) not reached in time — they continue next round',
    refreshHiddenNew: '{n} hidden or auto-marked read by filter rules',
    refreshCooling: '{n} feed(s) paused after repeated failures (press ↻ on the feed to retry now)',
    newArticlesNotifTitle: 'New articles in Lumina RSS',
    newArticlesNotifBody: '{count} new article(s) fetched',
    justNow: 'Just now',
    minutesAgo: '{n}m ago',
    hoursAgo: '{n}h ago',
    daysAgo: '{n}d ago',
    errorInvalidUrl: 'Please enter a valid http:// or https:// feed URL',
    genericError: 'Something went wrong. Please try again.',
    contextInvalidated: 'The extension was updated — please refresh this page',
    clearReadOld: 'Clean up read articles',
    clearReadDone: 'Removed {count} read unstarred article(s)',
    confirmClearRead: 'Clean up {n} read unstarred article(s)? They will not be fetched again on the next refresh, and this cannot be undone.',
    clearReadNone: 'Nothing to clean up — no read unstarred articles',
    storageUsage: '{articles} articles · {feeds} feeds · {size} stored locally',
    readFlushFailed: 'Some read marks could not be saved and may come back as unread',
    loadFailed: 'Could not load your subscriptions — please try again',
    retry: 'Retry',
  },
};

let currentLang = DEFAULT_LANG;

export function setLanguage(lang) {
  currentLang = SUPPORTED_LANGS.includes(lang) ? lang : DEFAULT_LANG;
  if (typeof document !== 'undefined' && document.documentElement) {
    const tag = currentLang === 'zh_CN' ? 'zh-CN' : 'en';
    // Both spellings on purpose. `lang` is the property a browser reflects to the attribute, but
    // the attribute is what a screen reader and the DOM shim actually read — and a popup that
    // announces `zh-CN` over English copy is the whole defect this guards. Setting the property
    // alone left the attribute at its shipped value wherever the reflection was not implemented.
    document.documentElement.lang = tag;
    document.documentElement.setAttribute?.('lang', tag);
  }
  return currentLang;
}

export function getLanguage() {
  return currentLang;
}

/** Label for the language toggle: shows the language you would switch *to*. */
export function languageSwitchLabel() {
  return currentLang === 'zh_CN' ? 'EN' : '中文';
}

/**
 * Accessible name for the language toggle, built from the *visible* label.
 *
 * The toggle is a text button, so its name has to contain the text a person reads off it (WCAG
 * 2.5.3): a voice-control user says "EN" and expects that button to activate. It also has to say
 * what the click *does*, which the visible label alone does not — "EN" is the target language, not
 * an action. Hence "切换界面语言：EN". Shared by the popup and the reader so the two pages cannot
 * drift; both call it wherever they repaint the label.
 */
export function languageSwitchAccessibleName() {
  return t('switchLanguageNamed', { label: languageSwitchLabel() });
}

export function t(key, vars = {}) {
  const dict = MESSAGES[currentLang] || MESSAGES[DEFAULT_LANG];
  // `Object.hasOwn`, not a plain index: `dict['constructor']` walks the prototype chain and hands
  // back a *function*, which then blew up in `str.replace`. Not reachable from the shipped UI
  // (every key is a literal or comes from the built-in pack), but `icons.js` already guards the
  // identical hazard and the cost of being wrong is a thrown render.
  const own = (obj, k) => (Object.hasOwn(obj, k) ? obj[k] : undefined);
  const str = own(dict, key) ?? own(MESSAGES[DEFAULT_LANG], key) ?? String(key);
  if (!vars || typeof vars !== 'object') return str;
  // One pass over the template. Replacing variable by variable meant a value that itself
  // contained `{other}` was eaten by the next replacement, and a missing variable left the
  // placeholder in the UI ("已命中 {n} 篇"). A placeholder with no matching variable stays as
  // written — a missing variable must be visible in a test, not silently render "undefined";
  // an explicitly undefined/null value renders as empty.
  return str.replace(/\{(\w+)\}/g, (match, name) => {
    if (!Object.hasOwn(vars, name)) return match;
    const value = vars[name];
    return value === undefined || value === null ? '' : String(value);
  });
}

/**
 * Turn a raw fetch/parse error into a localised one-liner. Unknown errors pass through
 * unchanged so debugging never loses information.
 */
export function describeFeedError(error, maxFeeds = 0) {
  const raw = String(error || '').trim();
  if (!raw) return t('errorNetwork');
  const http = raw.match(/^HTTP (\d{3})$/);
  if (http) return t('errorHttp', { status: http[1] });
  if (/^timeout$/i.test(raw)) return t('errorTimeout');
  if (/^feed too large/i.test(raw)) return t('errorTooLarge');
  // A revoked host permission, reported by the refresh gate. It is not a network failure and
  // must not be described as one: the fix is a permission grant, not a connection.
  if (/^no_host_access$/i.test(raw)) return t('errorNoHostAccess');
  // "Failed to fetch" (Chromium), "NetworkError when attempting to fetch resource"
  // (Firefox), and our own transport errors are all network failures — none of them should
  // reach the UI as raw English.
  if (/failed to fetch|network ?error|load failed|fetch error|connection failed|no response from background/i.test(raw)) {
    return t('errorNetwork');
  }
  // The transport errors an MV3 worker eviction produces. These are not feed failures at all —
  // the message never reached the background — and they used to render verbatim, so a routine
  // worker restart showed the zh UI "获取订阅源失败：The message port closed before a response
  // was received." The wording differs per browser and per failure mode, so match the family.
  if (/message port closed|receiving end does not exist|could not establish connection|extension context invalidated|context invalidated|message channel closed|port closed before/i.test(raw)) {
    return t('contextInvalidated');
  }
  // An aborted fetch (the subscribe path has no AbortError translation, unlike the refresh
  // path) reports the DOMException's own wording, which differs across engines and versions.
  if (/^abort/i.test(raw) || /the user aborted a request|signal is aborted|operation was aborted/i.test(raw)) {
    return t('errorTimeout');
  }
  if (/unsupported feed format|invalid json feed|empty feed content/i.test(raw)) {
    return t('errorUnsupported');
  }
  // Internal protocol codes. These are ours, not the network's: `INVALID_URL`,
  // `INVALID_ENTRIES`, `Unknown message type` and friends were passed through verbatim, so the
  // Chinese UI showed a raw English identifier (reachable from the OPML failure path, among
  // others). Anything shaped like a screaming-snake code that we do not recognise is an
  // internal detail with no user-facing meaning — say something true instead.
  // `FEED_LIMIT` may carry a count after a colon (`FEED_LIMIT:12`), which the shape test below
  // rejects — so it fell through to `return raw` and the user saw the bare code. The dedicated
  // `feedLimitMessage()` knows how to render it, but relying on every caller to try that first is
  // how the three ADD_FEED paths each ended up with their own pre-check. Handling it here means
  // the funnel is correct no matter which entry point reaches it.
  if (raw.startsWith('FEED_LIMIT')) {
    // `maxFeeds` is threaded through rather than imported: `storage.js` imports this module, so
    // reaching for `MAX_FEEDS` here would close a dependency cycle.
    //
    // With no usable cap, `feedLimitMessage()` renders "订阅源数量已达上限（0 个）" — and with a
    // `FEED_LIMIT:12` suffix it printed the self-contradictory "上限（0 个），其中 12 个长期加载
    // 失败". A count we do not know is worse than no count, so the generic message wins instead.
    const cap = Number(maxFeeds);
    if (!Number.isFinite(cap) || cap <= 0) return t('genericError');
    return feedLimitMessage(raw, cap) || t('genericError');
  }
  if (/^[A-Z][A-Z0-9_]*$/.test(raw) || /^unknown message type$/i.test(raw)) {
    // Only `INVALID_URL` is about a link. `INVALID_ENTRIES` means the *message* was malformed
    // (an IMPORT_FEEDS payload that was not an array), and telling the user to "enter a valid
    // http(s) link" while a perfectly good OPML file sits in the picker sends them after the
    // wrong thing — the import failed for a reason no input can fix.
    if (/INVALID_URL/.test(raw)) return t('errorInvalidUrl');
    return t('genericError');
  }
  return raw;
}

/**
 * Render the `FEED_LIMIT` error, which may carry how many slots are held by dead subscriptions
 * (`FEED_LIMIT:12`). Kept next to the other message helpers so the popup and the reader cannot
 * drift on the wording, and so the parsing lives in one place instead of three `=== 'FEED_LIMIT'`
 * comparisons that silently stopped matching once the detail was appended.
 *
 * @param {string} error the raw `error` field from the reply
 * @param {number} max the subscription cap
 * @returns {string|null} the message, or null when this is not a limit error
 */
export function feedLimitMessage(error, max) {
  const raw = String(error || '');
  if (!raw.startsWith('FEED_LIMIT')) return null;
  const stale = Number(raw.split(':')[1]);
  if (Number.isFinite(stale) && stale > 0) {
    return t('feedLimitReachedStale', { max, stale });
  }
  return t('feedLimitReached', { max });
}

/**
 * One-line summary of a refresh run, shared by the popup and the reader: the two used to
 * carry their own copies and drifted (neither mentioned the feeds a time-limited run never
 * reached, so "up to date" could be a lie).
 *
 * @param {object|undefined} result the background reply (`{ newCount, errors, skipped, cooling }`)
 * @param {number} [feedCount] subscriptions the run was supposed to cover
 */
export function refreshSummary(result, feedCount = 0) {
  if (!result || result.ok === false) {
    return t('feedFetchFailed', { error: describeFeedError(result?.error) });
  }
  const failed = Array.isArray(result.errors) ? result.errors.length : 0;
  const created = Number(result.newCount) || 0;
  const skipped = Number(result.skipped) || 0;
  // `feedCount` is how many subscriptions the run was meant to cover. Both pages pass
  // `state.feeds.length`, which is still 0 before the first load finishes, so 0 means "unknown",
  // not "zero feeds": using it as a count printed "刷新完成，新增 0 篇（1 个源失败）" for a run whose
  // only attempt had failed.
  const total = Number(feedCount);
  const knownFeeds = Number.isFinite(total) && total > 0;
  let message;
  if (failed > 0 && created === 0 && (!knownFeeds || failed >= total)) {
    // Every single feed failed: the reason is more useful than a "0 new" summary.
    message = t('feedFetchFailed', { error: describeFeedError(result.errors[0]?.error) });
  } else if (failed > 0) {
    message = t('refreshPartialError', { count: created, failed });
  } else {
    message = created > 0 ? t('refreshComplete', { count: created }) : t('refreshNoNew');
  }
  // "2 new articles" on an unchanged list is confusing: say how many never reached the list.
  const hidden = Math.max(0, created - (Number.isFinite(result.visibleNewCount)
    ? Number(result.visibleNewCount)
    : created));
  if (hidden > 0) message += ` · ${t('refreshHiddenNew', { n: hidden })}`;
  if (skipped > 0) message += ` · ${t('refreshSkipped', { n: skipped })}`;
  // `cooling` is a feed *count*. Interpolating it unchecked printed "true 个订阅源…" for a reply
  // that carried a boolean, so only a real number is reported.
  if (typeof result.cooling === 'number' && Number.isFinite(result.cooling) && result.cooling > 0) {
    message += ` · ${t('refreshCooling', { n: Math.floor(result.cooling) })}`;
  }
  return message;
}

/**
 * Human summary of an import result (`{ added, limitSkipped, max }`).
 * Shared by the popup and the reader so truncation is reported the same way.
 */
export function importResultMessage(result) {
  if (!result) return '';
  const added = Number(result.added) || 0;
  const skipped = Number(result.limitSkipped) || 0;
  if (skipped > 0) {
    // The cap comes from the store. Reporting the sentence without a cap is better than
    // "（最多  个）", a clause about a number nobody supplied.
    const max = Number(result.max);
    return Number.isFinite(max) && max > 0
      ? t('opmlImportTruncated', { count: added, skipped, max })
      : t('opmlImportTruncatedNoMax', { count: added, skipped });
  }
  if (added > 0) return t('opmlImportSuccess', { count: added });
  // "Nothing new" and "you already have all of these" are different answers, and only the second
  // one is actionable ("your subscriptions are already up to date"). Both used to read as an
  // empty file, which is alarming when the file plainly lists forty feeds.
  const duplicates = Number(result.skippedDuplicates) || 0;
  return duplicates > 0 ? t('opmlImportAllDuplicates', { count: duplicates }) : t('opmlImportEmpty');
}

/**
 * Tags whose accessible name a browser computes from their own text content, so an `aria-label`
 * on them *overrides* something the user can read. A `<select>`/`<input>` is the opposite: its
 * textContent is its data (all options concatenated), never a label, so the tooltip is the name.
 * A container such as the feed menu (`role="menu"`) is excluded too: its textContent is a list of
 * other controls' labels, and using it as a name would produce a sentence, not a name.
 */
const NAMED_FROM_OWN_TEXT = new Set(['BUTTON', 'A']);

/** Fold a label for containment comparison: counts and spacing are not part of the wording. */
function foldLabel(text) {
  return String(text || '').replace(/[\d\s]+/g, '').toLowerCase();
}

export function applyI18nToDOM(root = document) {
  if (!root) return;
  root.querySelectorAll('[data-i18n]').forEach((el) => {
    el.textContent = t(el.getAttribute('data-i18n'));
  });
  root.querySelectorAll('[data-i18n-placeholder]').forEach((el) => {
    el.setAttribute('placeholder', t(el.getAttribute('data-i18n-placeholder')));
  });
  root.querySelectorAll('[data-i18n-title]').forEach((el) => {
    const key = el.getAttribute('data-i18n-title');
    const label = t(key);
    el.setAttribute('title', label);
    // The language toggle is the one title-carrying control whose visible text is *derived from
    // the current language* rather than from the tooltip key, so the generic rules below cannot
    // name it: at this point the element still shows the previous language's label. Naming it
    // from `languageSwitchLabel()` keeps both pages correct without either having to remember
    // (the reader repaints the text right after this pass; the popup does the same).
    if (key === 'switchLanguage') {
      el.setAttribute('aria-label', languageSwitchAccessibleName());
      return;
    }
    // `aria-label` does not *add* to the accessible name, it *replaces* it — so mirroring the
    // tooltip unconditionally is only right for a control with nothing else to be called. The
    // language toggle visibly says "EN" / "中文" and was announced as "切换界面语言" /
    // "Switch language": WCAG 2.5.3 (Label in Name) fails, so a voice-control user who says the
    // word on the button cannot reach it, and the one thing the label says — which language the
    // click switches to — was gone.
    const visible = NAMED_FROM_OWN_TEXT.has(el.tagName)
      ? String(el.textContent || '').replace(/\s+/g, ' ').trim()
      : '';
    if (!visible) {
      el.setAttribute('aria-label', label);
      return;
    }
    // The visible text stays in the name. When the tooltip already carries it (`添加订阅`, the
    // sidebar's `被过滤` + its count), the tooltip alone is the name, exactly as before; when it
    // does not, the visible text leads and the description follows ("Aa: 正文字号") — the button
    // keeps a name a person can say *and* the name a person can understand.
    el.setAttribute('aria-label', foldLabel(label).includes(foldLabel(visible))
      ? label
      : `${visible}: ${label}`);
  });
}

const DATE_FMT_CACHE = new Map();
const DATETIME_FMT_CACHE = new Map();

function getDateFormatter(locale) {
  let fmt = DATE_FMT_CACHE.get(locale);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat(locale, { year: 'numeric', month: 'short', day: 'numeric' });
    DATE_FMT_CACHE.set(locale, fmt);
  }
  return fmt;
}

function getDateTimeFormatter(locale) {
  let fmt = DATETIME_FMT_CACHE.get(locale);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat(locale, {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
    DATETIME_FMT_CACHE.set(locale, fmt);
  }
  return fmt;
}

/**
 * The largest magnitude `Intl.DateTimeFormat` accepts (ECMA-262 TimeClip: |ms| <= 8.64e15).
 * Past it `format()` throws `RangeError: Invalid time value` instead of returning a string.
 */
const MAX_TIME_MS = 8.64e15;

export function formatRelativeTime(timestamp) {
  const ms = Number(timestamp);
  // A stored row can carry any finite number: `hydrateArticle` only checks `Number.isFinite`, so
  // a corrupt or hand-edited timestamp of 1e16 passed the guard below and then threw inside
  // `Intl.format`, aborting the whole repaint (the reader catches it and logs "render failed").
  if (!Number.isFinite(ms) || ms <= 0 || ms > MAX_TIME_MS) return '';
  const now = Date.now();
  // A timestamp meaningfully in the future is not "just now": it is a broken date. `pubDate`
  // year typos (2062 for 2026) are common, and `Math.max(0, …)` below collapsed *any* future
  // value to `diffSec = 0`, so such an item was labelled 刚刚 forever while its own tooltip
  // said 2062. An hour of tolerance covers ordinary clock skew between the feed server and the
  // reader; past that, show the real date instead of pretending it is current.
  if (ms - now > 60 * 60 * 1000) {
    const locale = currentLang === 'zh_CN' ? 'zh-CN' : 'en-US';
    return getDateFormatter(locale).format(ms);
  }
  const diffSec = Math.max(0, Math.floor((now - ms) / 1000));
  if (diffSec < 60) return t('justNow');
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return t('minutesAgo', { n: diffMin });
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return t('hoursAgo', { n: diffHr });
  const diffDay = Math.floor(diffHr / 24);
  if (diffDay < 30) return t('daysAgo', { n: diffDay });
  const locale = currentLang === 'zh_CN' ? 'zh-CN' : 'en-US';
  return getDateFormatter(locale).format(ms);
}

/**
 * Compact human-readable byte size for the storage readout (`812 KB`, `1.4 MB`).
 * One decimal below 10 units keeps both "0.9 MB" and "128 MB" readable.
 */
export function formatFileSize(bytes) {
  const num = Number(bytes);
  if (!Number.isFinite(num) || num <= 0) return '0 KB';
  const UNITS = ['B', 'KB', 'MB', 'GB'];
  // The value as it would be *printed* at this unit: bytes are whole numbers, larger units keep
  // one decimal so "0.9 MB" stays readable.
  const roundedAt = (unit) => (unit === 0
    ? Math.round(num)
    : Math.round((num / 1024 ** unit) * 10) / 10);
  // Pick the largest unit the value rounds to at least 1 of. Doing the rounding first is the
  // whole fix: choosing the unit from the raw number and rounding afterwards printed "1024 KB"
  // for 1048575 and "1023 B" for a value that reads as 1.0 KB, and it flipped the print style
  // one step before the boundary (10239 -> "10.0 KB" beside 10240 -> "10 KB").
  let unit = 0;
  while (unit < UNITS.length - 1 && roundedAt(unit + 1) >= 1) unit += 1;
  const value = roundedAt(unit);
  if (unit === 0) return `${value} B`;
  // Below ten the decimal carries information; from ten up both the value and the style are
  // whole numbers, so the style cannot split at the boundary on its own.
  return value < 10 ? `${value.toFixed(1)} ${UNITS[unit]}` : `${Math.round(value)} ${UNITS[unit]}`;
}

export function formatFullDateTime(timestamp) {
  const ms = Number(timestamp);
  // Same TimeClip guard as `formatRelativeTime`: past 8.64e15 `Intl.format` throws.
  if (!Number.isFinite(ms) || ms <= 0 || ms > MAX_TIME_MS) return '';
  const locale = currentLang === 'zh_CN' ? 'zh-CN' : 'en-US';
  return getDateTimeFormatter(locale).format(ms);
}
