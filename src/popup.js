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
  applyFlagsTable,
  normalizeFeedUrl,
  normalizeFeedInputUrl,
  STORAGE_DATA_KEYS,
  MAX_FEEDS,
} from './lib/storage.js';
import { compileFilterRules } from './lib/filters.js';
import { hydrateIcons, setIcon, themeIconName } from './lib/icons.js';
import { collectUnread } from './lib/view.js';
import {
  setLanguage,
  getLanguage,
  t,
  applyI18nToDOM,
  describeFeedError,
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
  els.langToggleBtn.textContent = languageSwitchLabel();
  updateThemeButton();

  const feedMap = new Map(state.feeds.map((f) => [f.id, f]));
  const { unreadCount, top: topUnread } = collectUnread(
    state.articles,
    compileFilterRules(state.filterRules, state.settings),
    8
  );

  if (unreadCount > 0) {
    els.unreadBadge.hidden = false;
    els.unreadBadge.textContent = unreadCount > 99 ? '99+' : String(unreadCount);
  } else {
    els.unreadBadge.hidden = true;
  }

  // Render detected feeds on current tab
  const subscribedUrls = new Set(
    state.feeds.map((feed) => normalizeFeedUrl(feed.url).toLowerCase()).filter(Boolean)
  );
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
      const isSub = subscribedUrls.has(normalizeFeedUrl(df.url).toLowerCase());
      btn.className = isSub ? 'btn btn-sm' : 'btn btn-primary btn-sm';
      btn.dataset.detectedIndex = String(idx);
      btn.textContent = isSub ? t('subscribed') : t('subscribe');
      btn.disabled = isSub;

      row.append(info, btn);
      frag.appendChild(row);
    });
    els.detectedList.replaceChildren(frag);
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
    els.detectedSection.hidden = true;
  }

  // Render latest unread articles
  if (topUnread.length === 0) {
    els.articleList.replaceChildren();
    els.emptyState.hidden = false;
    els.emptyText.textContent = state.feeds.length === 0 ? t('noFeedsPopup') : t('noUnreadPopup');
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
        state = await getStorageState();
        setLanguage(state.settings.lang);
        applyTheme(state.settings.theme);
        renderAll();
      } while (reloadDirty);
    } catch (err) {
      console.error('[Lumina RSS]', err);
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
  const res = await sendMessage({
    type: 'ADD_FEED',
    // No title on purpose: the detected title is the *page's* (often "Example Blog — Home")
    // or the feed URL itself, and the background treats any supplied title as a custom name
    // that the feed's own title may never replace. The quick-add path below does the same.
    payload: { url: df.url, title: '', folder: '' },
  });
  if (res?.ok) {
    showToast(t('feedAddedSuccess', { title: res.feed?.title || df.url }));
    await reloadState();
  } else if (res?.error === 'ALREADY_EXISTS') {
    showToast(t('feedAlreadyExists'));
    await reloadState();
  } else if (res?.error === 'FEED_LIMIT') {
    btn.disabled = false;
    btn.textContent = t('subscribe');
    showToast(t('feedLimitReached', { max: MAX_FEEDS }));
  } else {
    btn.disabled = false;
    btn.textContent = t('subscribe');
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
  els.quickAddBtn.disabled = true;
  els.quickAddBtn.textContent = t('subscribing');
  const res = await sendMessage({
    type: 'ADD_FEED',
    payload: { url, title: '', folder: '' },
  });
  els.quickAddBtn.disabled = false;
  els.quickAddBtn.textContent = t('subscribe');
  if (res?.ok) {
    els.quickAddInput.value = '';
    showToast(t('feedAddedSuccess', { title: res.feed?.title || url }));
    await reloadState();
  } else if (res?.error === 'ALREADY_EXISTS') {
    showToast(t('feedAlreadyExists'));
  } else if (res?.error === 'FEED_LIMIT') {
    showToast(t('feedLimitReached', { max: MAX_FEEDS }));
  } else {
    showToast(t('feedFetchFailed', { error: describeFeedError(res?.error) }));
  }
});

// `articleFlags` is a separate key (read/star/kept live there), so a change made in another
// tab has to trigger a reload here as well or the unread badge and list go stale.
const POPUP_CHANGE_KEYS = [...STORAGE_DATA_KEYS, 'settings'];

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
  if (POPUP_CHANGE_KEYS.some((key) => changes[key])) reloadState();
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
