import {
  extApi,
  applyTheme,
  nextTheme,
  getThemeI18nKey,
  createToast,
  sendMessage,
  openReaderPage,
  detectActiveTabFeeds,
} from './lib/browser-api.js';
import {
  getStorageState,
  getSettings,
  applyFlagsTable,
  feedDedupeKey,
  normalizeFeedInputUrl,
  STORAGE_DATA_KEYS,
  MAX_FEEDS,
} from './lib/storage.js';
import { compileFilterRules } from './lib/filters.js';
import { hydrateIcons, setIcon, themeIconName } from './lib/icons.js';
import { collectUnread, formatBadgeCount } from './lib/view.js';
import {
  setLanguage,
  getLanguage,
  t,
  applyI18nToDOM,
  describeFeedError,
  feedLimitMessage,
  refreshSummary,
  languageSwitchLabel,
  formatRelativeTime,
} from './lib/i18n.js';

const els = {
  unreadBadge: document.getElementById('unreadBadge'),
  themeToggleBtn: document.getElementById('themeToggleBtn'),
  langToggleBtn: document.getElementById('langToggleBtn'),
  refreshBtn: document.getElementById('refreshBtn'),
  openReaderBtn: document.getElementById('openReaderBtn'),
  detectedSection: document.getElementById('detectedSection'),
  detectedTitle: document.getElementById('detectedTitle'),
  detectedList: document.getElementById('detectedList'),
  quickAddForm: document.getElementById('quickAddForm'),
  quickAddInput: document.getElementById('quickAddInput'),
  quickAddBtn: document.getElementById('quickAddBtn'),
  articleList: document.getElementById('articleList'),
  emptyState: document.getElementById('emptyState'),
  emptyText: document.getElementById('emptyText'),
  retryLoadBtn: document.getElementById('retryLoadBtn'),
  toast: document.getElementById('toast'),
};

const showToast = createToast(els.toast, 2400);
hydrateIcons();
let state = { feeds: [], articles: [], settings: {}, filterRules: [] };
let detectedFeeds = [];
// `null` = the page could not be inspected; `true` = inspected (found or not).
let detectionRan = false;
let reloadPending = null;
let reloadDirty = false;
let lastI18nLang = '';
// Did a read ever succeed, and what did the most recent one fail with? Without the pair a failed
// read paints the initial, empty `state` — the "you have no subscriptions" copy — and the unread
// badge disappears with it, which is exactly how a storage failure used to be reported.
let loadedOnce = false;
let loadFailure = null;
// Feed identities the store itself confirmed as already subscribed (an `ALREADY_EXISTS` reply).
// A successful read sees the store directly and clears this; after a failed read it is the only
// thing that keeps that row in its 已订阅 state instead of turning clickable again.
const confirmedSubscribed = new Set();
/**
 * Detected feeds with an ADD_FEED in flight.
 *
 * `renderAll()` rebuilds the whole list from the store, so without this a repaint triggered by
 * anything else (a flags write, a settings change) repainted the row as a clickable 订阅 while
 * its request was still running — and a second click posted a duplicate ADD_FEED, which came
 * back `ALREADY_EXISTS` right after the first one had toasted "已成功订阅".
 */
const subscribingKeys = new Set();
let quickAddInFlight = false;

/**
 * Identities the store already holds, in the form the store dedupes on.
 *
 * `feedDedupeKey()` — not `normalizeFeedUrl().toLowerCase()` — is what `addFeed`,
 * `isSameFeedUrl` (the background) and the OPML importer compare with: it drops a trailing
 * slash and lower-cases **only the host**, because a URL's path and query are case-sensitive
 * (RFC 3986 §6.2.2.1). The popup's own looser rule disagreed with the store in both directions:
 * a stored `…/feed.xml/` did not match an advertised `…/feed.xml`, so the row offered 订阅 and
 * every click only produced "该订阅源已在列表中"; a stored `…/RSS` *did* match an advertised
 * `…/rss`, so a genuinely different feed could never be subscribed from here at all.
 *
 * `idBase` is the identity a feed was subscribed with. It survives redirects, so a stored feed
 * whose download URL moved still answers to the advertised address — the background checks it
 * for the same reason.
 */
function collectSubscribedKeys(feeds) {
  const keys = new Set(confirmedSubscribed);
  for (const feed of feeds) {
    if (!feed) continue;
    for (const candidate of [feed.url, feed.idBase]) {
      const key = feedDedupeKey(candidate);
      if (key) keys.add(key);
    }
  }
  return keys;
}

/**
 * Paint a detected-feed button in one of its idle states.
 *
 * `subscribing` is transitional and owned by the click handler. Both idle states are re-derived
 * from the store on every repaint, so this is the single place the label/disabled/emphasis
 * combination is decided — the failure paths used to restore only `disabled` and left the
 * button looking like a secondary action instead of the primary one.
 */
function paintDetectedButton(btn, subscribed, feedTitle = '') {
  btn.disabled = subscribed;
  btn.className = subscribed ? 'btn btn-sm' : 'btn btn-primary btn-sm';
  btn.textContent = subscribed ? t('subscribed') : t('subscribe');
  // The feed's name lives in a *sibling* div, which contributes nothing to a button's
  // accessible name: with up to eight detected feeds the panel exposed eight buttons all called
  // "订阅" (or "已订阅", disabled), so a screen-reader user could not tell which feed each one
  // subscribed to. The row's own text is never associated with the control.
  const label = feedTitle
    ? `${subscribed ? t('subscribed') : t('subscribe')}: ${feedTitle}`
    : (subscribed ? t('subscribed') : t('subscribe'));
  btn.setAttribute('aria-label', label);
}

/**
 * Identity *and position* of the focused row inside `container`, so a rebuild can put focus back.
 *
 * `replaceChildren()` throws every row away and a browser then moves the focus to `<body>`. The
 * reader page restores its sidebar row and its article card this way; the popup repaints on
 * *every* storage change (another tab marking one article read is enough), so a keyboard user
 * lost their place constantly. `attr` is the data attribute that identifies a row.
 *
 * The position is returned because identity is not always available: a row that *disappears* has
 * no rebuilt equivalent to look up, and the closest thing to "where the user was" is then the row
 * that now sits at the same place in the list (see `restoreRowFocus`).
 */
function focusedRowInfo(container, attr) {
  const active = document.activeElement;
  if (!active || typeof active.closest !== 'function') return null;
  const row = active.closest(`[${attr}]`);
  if (!row) return null;
  // Only a row of *this* container: the two lists rebuild independently, so one must never hand
  // its (stale) focus identity to the other.
  for (let node = row; node; node = node.parentNode) {
    if (node === container) {
      return {
        key: row.getAttribute(attr) || '',
        index: Array.from(container.querySelectorAll(`[${attr}]`)).indexOf(row),
      };
    }
  }
  return null;
}

/**
 * Re-focus the rebuilt equivalent of the row that had the focus.
 *
 * A row that came back disabled (the detected feed just became 已订阅) cannot take focus in a
 * browser, so it is skipped: a no-op `focus()` would look like success while the keyboard
 * position is still lost.
 *
 * Returns whether the focus actually moved, so the caller can tell "the row came back" from "the
 * row is gone" and hand the focus on (see the article list in `renderAllUnsafe`).
 */
function restoreRowFocus(container, attr, key) {
  if (!key) return false;
  const next = container.querySelector(`[${attr}="${CSS.escape(key)}"]`);
  if (next && !next.disabled) {
    next.focus?.({ preventScroll: true });
    return true;
  }
  return false;
}

/**
 * Focus the row that now sits where the focused one used to.
 *
 * Used when the focused row itself is gone: the article was marked read in another window, by an
 * auto-read batch, or by a `markRead` rule during a scheduled refresh, so it left the unread list
 * and the browser blurred the node it was on. Without this the next Tab restarted at the top of
 * the popup. The empty-list branch already had a fallback (`#openReaderBtn`); this is the same
 * courtesy for the non-empty case.
 *
 * A disabled row never takes the focus, here either: `focus()` on one is a no-op in a browser and
 * would look like success while the user's place is lost.
 */
function focusNeighbourRow(container, attr, index) {
  const rows = Array.from(container.querySelectorAll(`[${attr}]`)).filter((row) => !row.disabled);
  if (rows.length === 0) return false;
  const at = Math.min(Math.max(Number(index) || 0, 0), rows.length - 1);
  rows[at].focus?.({ preventScroll: true });
  return true;
}

/**
 * Record a failed store read and decide what the user sees.
 *
 * With no snapshot yet, rendering `state` would claim the account is empty; the error state
 * (copy + retry button, see `renderAllUnsafe`) is the only honest thing to paint.
 *
 * With a snapshot already on screen the previous render is kept: it is still the best data
 * available, and replacing it with an error panel would throw away what the user is reading.
 * No toast either — a read can fail right after a successful write whose own toast is still up,
 * and "操作失败" would then claim the add failed when it did not. The next storage event, the
 * toolbar 刷新 button or the next popup open reads again.
 */
function noteLoadFailure(err) {
  loadFailure = err || new Error('storage read failed');
  if (loadedOnce) return;
  renderAll();
}

function updateThemeButton() {
  const mode = state.settings.theme || 'system';
  setIcon(els.themeToggleBtn, themeIconName(mode));
  const themeLabel = `${t('themeLabel')}: ${t(getThemeI18nKey(mode))}`;
  els.themeToggleBtn.title = themeLabel;
  els.themeToggleBtn.setAttribute('aria-label', themeLabel);
}

function renderAll() {
  try {
    renderAllUnsafe();
  } catch (err) {
    console.error('[Lumina RSS] render failed', err);
  }
}

function renderAllUnsafe() {
  if (getLanguage() !== lastI18nLang) {
    lastI18nLang = getLanguage();
    applyI18nToDOM();
  }
  // The window title is not a `[data-i18n]` node, so the pass above never touched it and an
  // English popup kept a Chinese tab title (the reader already syncs its own).
  document.title = t('appName');
  els.langToggleBtn.textContent = languageSwitchLabel();
  updateThemeButton();

  // Captured before any list is rebuilt; see restoreRowFocus().
  const focusedArticleRow = focusedRowInfo(els.articleList, 'data-article-id');
  const focusedDetectedRow = focusedRowInfo(els.detectedList, 'data-detected-index');

  const feedMap = new Map(state.feeds.map((f) => [f.id, f]));
  const { unreadCount, top: topUnread } = collectUnread(
    state.articles,
    compileFilterRules(state.filterRules, state.settings),
    8
  );

  // Same formatter as the toolbar badge (`updateUnreadBadge`), so one unread count cannot read
  // as two different numbers depending on where it is shown.
  const badgeText = formatBadgeCount(unreadCount);
  els.unreadBadge.hidden = badgeText === '';
  if (badgeText) {
    els.unreadBadge.textContent = badgeText;
    // "流光 RSS 2" is what the brand block read without this — two of what? The badge is a bare
    // number next to the wordmark, so it needs its own name.
    els.unreadBadge.setAttribute('aria-label', t('feedRowUnread', { n: unreadCount }));
  } else {
    els.unreadBadge.removeAttribute('aria-label');
  }

  // Render detected feeds on current tab
  const subscribedKeys = collectSubscribedKeys(state.feeds);
  if (detectedFeeds.length > 0) {
    els.detectedSection.hidden = false;
    els.detectedTitle.textContent = t('detectedFeedsTitle');
    const frag = document.createDocumentFragment();
    detectedFeeds.forEach((df, idx) => {
      const row = document.createElement('div');
      row.className = 'detected-item';

      const info = document.createElement('div');
      info.className = 'detected-info';
      const titleEl = document.createElement('div');
      titleEl.className = 'detected-title';
      titleEl.textContent = df.title;
      const urlEl = document.createElement('div');
      urlEl.className = 'detected-url';
      urlEl.textContent = df.url;
      info.append(titleEl, urlEl);

      const btn = document.createElement('button');
      btn.dataset.detectedIndex = String(idx);
      const dedupeKey = feedDedupeKey(df.url);
      if (dedupeKey && subscribingKeys.has(dedupeKey)) {
        btn.disabled = true;
        btn.textContent = t('subscribing');
        btn.setAttribute('aria-label', `${t('subscribing')}: ${df.title}`);
      } else {
        paintDetectedButton(btn, Boolean(dedupeKey) && subscribedKeys.has(dedupeKey), df.title);
      }

      row.append(info, btn);
      frag.appendChild(row);
    });
    els.detectedList.replaceChildren(frag);
    restoreRowFocus(els.detectedList, 'data-detected-index', focusedDetectedRow?.key || '');
  } else if (detectionRan) {
    // The page was inspected and advertises nothing: say so, instead of leaving the user
    // wondering whether the feature exists at all.
    els.detectedSection.hidden = false;
    els.detectedTitle.textContent = t('noDetectedFeedsTitle');
    const hint = document.createElement('p');
    hint.className = 'detected-empty';
    hint.textContent = t('noDetectedFeedsHint');
    els.detectedList.replaceChildren(hint);
  } else {
    // 第三支是「页面根本无法检视」（`detectActiveTabFeeds()` 返回 null：没有活动标签页、
    // 不是 http(s) 页面，或 `executeScript` 被拒）。它原来只 `hidden = true`，**不清 DOM**：
    // 面板藏了，行还在。实测（同一份 DOM 上先画出 1 行，再走这一支）修复前是
    // `children 1 / hidden true`，修复后 `children 0 / hidden true`。
    //
    // 留着行的代价不是「看不见」而是「还能碰到」：`restoreRowFocus()` 按
    // `data-detected-index` 在列表里找节点，`#detectedList` 上的 click 委托按
    // `detectedFeeds[idx]` 发 ADD_FEED——两者都还看得见这些节点，于是一个已经被藏起来、
    // 属于**另一个**页面的按钮仍然能被聚焦和点击。
    //
    // 同时把两个变量复位成「没检视过」。它们只在启动 IIFE 里赋值一次，之后 `renderAll()`
    // 从不重算，所以不复位的话它们会一直是旧值：下一次重绘又走第一支（`detectedFeeds.length > 0`）
    // 或第二支（`detectionRan`），陈旧行就在两个分支之间来回闪现。复位后每一次重绘都稳定
    // 停在这一支——测试里「第三支执行后再触发一次 storage 变更」钉的就是这条。
    detectedFeeds = [];
    detectionRan = false;
    els.detectedList.replaceChildren();
    els.detectedSection.hidden = true;
  }

  // Render latest unread articles
  // A read that never succeeded has no snapshot to show: report the failure and offer the retry
  // instead of the "还没有订阅源" copy, which is what the empty initial `state` looks like. The
  // unread count is unknown in that case, so the badge stays hidden — the error copy is what
  // replaces its silent disappearance.
  const loadFailed = Boolean(loadFailure) && !loadedOnce;
  els.retryLoadBtn.hidden = !loadFailed;
  if (topUnread.length === 0) {
    els.articleList.replaceChildren();
    // The row that had focus is gone with the list. Put focus somewhere real instead of letting
    // it fall to <body>, where Tab restarts from the top of the popup.
    if (focusedArticleRow) els.openReaderBtn.focus?.({ preventScroll: true });
    els.emptyState.hidden = false;
    // "The store could not be read" is not the same message as "you have no subscriptions":
    // rendering the empty-account copy for a failed read tells the user their data is gone.
    els.emptyText.textContent = loadFailed
      ? t('loadFailed')
      : state.feeds.length === 0 ? t('noFeedsPopup') : t('noUnreadPopup');
  } else {
    els.emptyState.hidden = true;
    const frag = document.createDocumentFragment();
    for (const art of topUnread) {
      const item = document.createElement('div');
      item.className = 'article-item';
      item.dataset.articleId = art.id;
      // The list is the popup's main action surface: make it reachable and operable
      // without a mouse (the reader page has J/K, the popup had nothing).
      item.tabIndex = 0;
      item.setAttribute('role', 'button');
      // Named, not just concatenated: without this the accessible name was "未读一A 订阅源1 分钟前"
      // — title, feed and timestamp run together with nothing saying which part is which. The
      // reader fixed exactly this for its cards (`articleCardLabel`); the popup never did.
      const feedName = feedMap.get(art.feedId)?.title || '';
      const relTime = formatRelativeTime(art.publishedAt);
      item.setAttribute('aria-label', [art.title, feedName, relTime].filter(Boolean).join(' · '));

      const title = document.createElement('div');
      title.className = 'article-title';
      title.textContent = art.title;

      const meta = document.createElement('div');
      meta.className = 'article-meta';
      const feedSpan = document.createElement('span');
      feedSpan.className = 'article-feed';
      feedSpan.textContent = feedMap.get(art.feedId)?.title || '';
      const timeSpan = document.createElement('span');
      timeSpan.textContent = formatRelativeTime(art.publishedAt);
      meta.append(feedSpan, timeSpan);

      item.append(title, meta);
      frag.appendChild(item);
    }
    els.articleList.replaceChildren(frag);
    // The row that had the focus may be gone — it became read somewhere else, or a scheduled
    // refresh's `markRead` rule took it out — so "did the focus land?" decides what happens next.
    // The browser blurred the replaced node, and without a fallback the next Tab restarted at the
    // top of the popup, where Enter opens the reader instead of returning to the list.
    if (!restoreRowFocus(els.articleList, 'data-article-id', focusedArticleRow?.key || '')
      && focusedArticleRow) {
      if (!focusNeighbourRow(els.articleList, 'data-article-id', focusedArticleRow.index)) {
        els.openReaderBtn.focus?.({ preventScroll: true });
      }
    }
  }
}

function reloadState() {
  if (reloadPending) {
    reloadDirty = true;
    return reloadPending;
  }
  const run = async () => {
    try {
      do {
        reloadDirty = false;
        state = await getStorageState({ graves: false });
        loadedOnce = true;
        setLanguage(state.settings.lang);
        applyTheme(state.settings.theme);
        // A read that succeeded is the authority on which feeds exist: the store now shows them
        // itself, so duplicate keys confirmed by earlier replies are no longer needed (keeping
        // them forever would refuse to re-subscribe a feed the user deleted in the reader).
        confirmedSubscribed.clear();
        loadFailure = null;
        renderAll();
      } while (reloadDirty);
    } catch (err) {
      console.error('[Lumina RSS]', err);
      noteLoadFailure(err);
    }
  };
  reloadPending = run().finally(() => {
    reloadPending = null;
  });
  return reloadPending;
}

// Event delegation for detected feeds
els.detectedList.addEventListener('click', async (e) => {
  const btn = e.target.closest('button[data-detected-index]');
  if (!btn || btn.disabled) return;
  const df = detectedFeeds[Number(btn.dataset.detectedIndex)];
  if (!df) return;
  btn.disabled = true;
  btn.textContent = t('subscribing');
  // The visible label is only half the name: `aria-label` wins the accessible-name computation,
  // and `paintDetectedButton()` set it to the idle "订阅: <feed>" — so an in-flight, disabled
  // button still announced a live Subscribe action. Both writes go through the same shape here.
  btn.setAttribute('aria-label', `${t('subscribing')}: ${df.title}`);
  const subscribingKey = feedDedupeKey(df.url);
  if (subscribingKey) subscribingKeys.add(subscribingKey);
  const res = await sendMessage({
    type: 'ADD_FEED',
    // No title on purpose: the detected title is the *page's* (often "Example Blog — Home")
    // or the feed URL itself, and the background treats any supplied title as a custom name
    // that the feed's own title may never replace. The quick-add path below does the same.
    payload: { url: df.url, title: '', folder: '' },
  });
  // Both outcomes that mean "the store holds it" converge the row to 已订阅 *before* the reload:
  // the repaint only happens if the read succeeds, and a failed read used to leave the button
  // stuck on 正在订阅 (disabled, and clicking it could never do anything again). For
  // ALREADY_EXISTS this is also the answer the reply asks for — the background may have matched
  // a redirect target or an `idBase` identity the local comparison cannot see, so the store's
  // verdict wins over ours whichever way our own comparison went.
  if (subscribingKey) subscribingKeys.delete(subscribingKey);
  // Paint the button that is *currently* in the list, not the one that was clicked.
  //
  // `renderAll()` rebuilds `#detectedList` with `replaceChildren`, so any storage change during
  // the in-flight `ADD_FEED` (another tab marking an article read is enough — that is the
  // flags-only fast path) replaces this node. The captured `btn` then refers to a detached
  // element, and painting it left the live row stuck on a disabled 正在订阅 that could never be
  // clicked again — while the toast said the subscription had failed (or succeeded).
  const liveBtn = () => els.detectedList.querySelector(
    `button[data-detected-index="${CSS.escape(String(btn.dataset.detectedIndex))}"]`
  );
  if (res?.ok || res?.error === 'ALREADY_EXISTS') {
    if (res.ok) showToast(t('feedAddedSuccess', { title: res.feed?.title || df.url }));
    else showToast(t('feedAlreadyExists'));
    const target = liveBtn();
    if (target) paintDetectedButton(target, true, df.title);
    const key = feedDedupeKey(df.url);
    // Until a read proves otherwise, remember the confirmation: any repaint that cannot re-read
    // the store (the flags fast path below) must keep this row subscribed.
    if (key) confirmedSubscribed.add(key);
    await reloadState();
    return;
  }
  // Every failure path restores the button to its clickable 订阅 state, or the user would be
  // left with a disabled control that never retries.
  const failedBtn = liveBtn();
  if (failedBtn) paintDetectedButton(failedBtn, false, df.title);
  const limitMessage = feedLimitMessage(res?.error, MAX_FEEDS);
  if (limitMessage) {
    showToast(limitMessage);
  } else {
    showToast(t('feedFetchFailed', { error: describeFeedError(res?.error) }));
  }
});

// Event delegation for article list
els.articleList.addEventListener('click', async (e) => {
  const item = e.target.closest('.article-item[data-article-id]');
  if (!item) return;
  const opened = await openReaderPage(item.dataset.articleId);
  if (!opened) {
    // Keep the popup open: closing it here would leave the user with nothing.
    showToast(t('genericError'));
    return;
  }
  window.close();
});

els.articleList.addEventListener('keydown', (e) => {
  if (e.key !== 'Enter' && e.key !== ' ') return;
  const item = e.target && e.target.closest ? e.target.closest('.article-item[data-article-id]') : null;
  if (!item) return;
  e.preventDefault();
  item.click();
});

els.openReaderBtn.addEventListener('click', async () => {
  const opened = await openReaderPage();
  if (!opened) {
    showToast(t('genericError'));
    return;
  }
  window.close();
});

/**
 * Write a preference the UI has already applied, and report a refusal.
 *
 * The reader routes its theme/language switches through a helper that toasts on `!res.ok`; the
 * popup awaited the same reply and ignored it, so a refused write looked like a successful
 * switch until the next open silently reverted the setting.
 */
async function persistPreference(patch) {
  return sendMessage({ type: 'UPDATE_SETTINGS', settings: patch });
}

els.themeToggleBtn.addEventListener('click', async () => {
  const previous = state.settings.theme;
  const next = nextTheme(previous);
  state.settings.theme = next;
  applyTheme(next);
  updateThemeButton();
  showToast(t('themeSwitched', { mode: t(getThemeI18nKey(next)) }));
  const res = await persistPreference({ theme: next });
  if (res?.ok) return;
  // The toast above already claimed the switch happened: put the old theme back before saying
  // that it failed, or the popup keeps painting a theme storage never accepted.
  state.settings.theme = previous;
  applyTheme(previous);
  updateThemeButton();
  showToast(t('genericError'));
});

els.langToggleBtn.addEventListener('click', async () => {
  const previousLang = getLanguage();
  const nextLang = getLanguage() === 'zh_CN' ? 'en' : 'zh_CN';
  setLanguage(nextLang);
  state.settings.lang = nextLang;
  renderAll();
  const res = await persistPreference({ lang: nextLang });
  if (res?.ok) return;
  // Same treatment as the theme: revert the copy and the toggle label, then say it failed.
  setLanguage(previousLang);
  state.settings.lang = previousLang;
  renderAll();
  showToast(t('genericError'));
});

els.refreshBtn.addEventListener('click', async () => {
  els.refreshBtn.disabled = true;
  showToast(t('refreshing'));
  const res = await sendMessage({ type: 'REFRESH_FEEDS' });
  els.refreshBtn.disabled = false;
  showToast(refreshSummary(res, state.feeds.length));
  if (res?.ok) await reloadState();
});

els.quickAddForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  // Accepts `feed://` / `feed:https://` spellings as well, which older readers export.
  const url = normalizeFeedInputUrl(els.quickAddInput.value);
  if (!/^https?:\/\//i.test(url)) {
    showToast(t('errorInvalidUrl'));
    return;
  }
  // Implicit submission (Enter in the field) ignores a disabled submit button in some browsers,
  // and two overlapping ADD_FEEDs for one address are two subscriptions to wait for, not one.
  if (quickAddInFlight) return;
  quickAddInFlight = true;
  els.quickAddBtn.disabled = true;
  els.quickAddBtn.textContent = t('subscribing');
  let res;
  try {
    res = await sendMessage({
      type: 'ADD_FEED',
      payload: { url, title: '', folder: '' },
    });
  } finally {
    // Restored before anything else can await: the reply is in, so the button has to be clickable
    // again on every path — including a thrown send, which used to leave it on 正在订阅 forever.
    quickAddInFlight = false;
    els.quickAddBtn.disabled = false;
    els.quickAddBtn.textContent = t('subscribe');
  }
  const limitMessage = feedLimitMessage(res?.error, MAX_FEEDS);
  if (res?.ok) {
    els.quickAddInput.value = '';
    showToast(t('feedAddedSuccess', { title: res.feed?.title || url }));
    // The subscription exists whatever this read does — the button above is already usable again,
    // so a failed reload leaves a working control instead of a permanently disabled one.
    await reloadState();
  } else if (res?.error === 'ALREADY_EXISTS') {
    showToast(t('feedAlreadyExists'));
  } else if (limitMessage) {
    showToast(limitMessage);
  } else {
    showToast(t('feedFetchFailed', { error: describeFeedError(res?.error) }));
  }
});

// The way back out of the error state: re-run the read that failed. Disabled while its own read
// is in flight so a second click cannot queue another attempt (the button is the only affordance
// that state offers).
els.retryLoadBtn.addEventListener('click', () => {
  if (els.retryLoadBtn.disabled) return;
  els.retryLoadBtn.disabled = true;
  reloadState()
    .catch((err) => console.error('[Lumina RSS]', err))
    .finally(() => {
      // A successful reload has already hidden the button with the error state; this only keeps
      // it usable when the read failed again.
      els.retryLoadBtn.disabled = false;
    });
});

// `articleFlags` is a separate key (read/star/kept live there), so a change made in another
// tab has to trigger a reload here as well or the unread badge and list go stale.
/**
 * Repaint for a settings-only change.
 *
 * `state.settings` is the only thing that moved, so reading the whole store back — every
 * article row, the flags table and the tombstone map — would be paid for a property that
 * affects none of them.
 */
async function reloadSettingsOnly() {
  try {
    state.settings = await getSettings();
    setLanguage(state.settings.lang);
    applyTheme(state.settings.theme);
    renderAll();
  } catch (err) {
    console.error('[Lumina RSS]', err);
    noteLoadFailure(err);
  }
}

extApi.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  // A read/star toggle is the most frequent change by far, and the background always sends the
  // whole flags table with it. Overlaying that table on the rows already in memory (the reader
  // has the same fast path) is one pass over booleans; reloading instead meant deserialising
  // and re-hydrating every article in the library because one article was opened in a tab.
  const flagsOnly = Boolean(changes.articleFlags)
    && !changes.settings
    && !STORAGE_DATA_KEYS.some((key) => key !== 'articleFlags' && changes[key]);
  if (flagsOnly) {
    // A missing `newValue` means the key was removed, i.e. every flag was cleared.
    if (!applyFlagsTable(state.articles, changes.articleFlags.newValue || {})) return;
    renderAll();
    return;
  }
  // A settings write (theme / language / font) affects no article, so it must not pull the whole
  // library back through `getStorageState()`: that reads and re-hydrates every row, the flags
  // table and the tombstone map. The reader has had the same split for a while.
  const dataChanged = STORAGE_DATA_KEYS.some((key) => changes[key]);
  if (dataChanged) reloadState();
  else if (changes.settings) reloadSettingsOnly();
});

(async () => {
  try {
    const [detected] = await Promise.all([detectActiveTabFeeds(), reloadState()]);
    detectionRan = Array.isArray(detected);
    detectedFeeds = detectionRan ? detected : [];
    renderAll();
  } catch (err) {
    console.error('[Lumina RSS]', err);
  }
})();
