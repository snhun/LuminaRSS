import {
  extApi,
  applyTheme,
  nextTheme,
  getThemeIcon,
  getThemeI18nKey,
  watchSystemTheme,
  createToast,
  sendMessage,
  openReaderPage,
  detectActiveTabFeeds,
} from './lib/browser-api.js';
import { getStorageState } from './lib/storage.js';
import {
  setLanguage,
  getLanguage,
  t,
  applyI18nToDOM,
  formatRelativeTime,
} from './lib/i18n.js';

const els = {
  unreadBadge: document.getElementById('unreadBadge'),
  themeToggleBtn: document.getElementById('themeToggleBtn'),
  langToggleBtn: document.getElementById('langToggleBtn'),
  refreshBtn: document.getElementById('refreshBtn'),
  openReaderBtn: document.getElementById('openReaderBtn'),
  detectedSection: document.getElementById('detectedSection'),
  detectedList: document.getElementById('detectedList'),
  quickAddForm: document.getElementById('quickAddForm'),
  quickAddInput: document.getElementById('quickAddInput'),
  quickAddBtn: document.getElementById('quickAddBtn'),
  articleList: document.getElementById('articleList'),
  emptyState: document.getElementById('emptyState'),
  emptyText: document.getElementById('emptyText'),
  starterBtn: document.getElementById('starterBtn'),
  toast: document.getElementById('toast'),
};

const showToast = createToast(els.toast, 2400);
let state = { feeds: [], articles: [], settings: {} };
let detectedFeeds = [];

function updateThemeButton() {
  const mode = state.settings.theme || 'system';
  els.themeToggleBtn.textContent = getThemeIcon(mode);
  els.themeToggleBtn.title = `${t('themeLabel')}: ${t(getThemeI18nKey(mode))}`;
}

function renderAll() {
  applyI18nToDOM();
  els.langToggleBtn.textContent = getLanguage() === 'zh_CN' ? 'EN' : '中文';
  updateThemeButton();

  const feedMap = new Map(state.feeds.map((f) => [f.id, f]));
  const unread = state.articles.filter((a) => !a.read);

  if (unread.length > 0) {
    els.unreadBadge.hidden = false;
    els.unreadBadge.textContent = unread.length > 99 ? '99+' : String(unread.length);
  } else {
    els.unreadBadge.hidden = true;
  }

  // Render detected feeds on current tab
  const subscribedUrls = new Set(state.feeds.map((f) => f.url.toLowerCase()));
  if (detectedFeeds.length > 0) {
    els.detectedSection.hidden = false;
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
      const isSub = subscribedUrls.has(df.url.toLowerCase());
      btn.className = isSub ? 'btn btn-sm' : 'btn btn-primary btn-sm';
      btn.dataset.detectedIndex = String(idx);
      btn.textContent = isSub ? t('subscribed') : t('subscribe');
      btn.disabled = isSub;

      row.append(info, btn);
      frag.appendChild(row);
    });
    els.detectedList.replaceChildren(frag);
  } else {
    els.detectedSection.hidden = true;
  }

  // Render latest unread articles
  const topUnread = unread.slice(0, 8);
  if (topUnread.length === 0) {
    els.articleList.replaceChildren();
    els.emptyState.hidden = false;
    if (state.feeds.length === 0) {
      els.emptyText.textContent = t('noFeedsPopup');
      els.starterBtn.hidden = false;
    } else {
      els.emptyText.textContent = t('noUnreadPopup');
      els.starterBtn.hidden = true;
    }
  } else {
    els.emptyState.hidden = true;
    const frag = document.createDocumentFragment();
    for (const art of topUnread) {
      const item = document.createElement('div');
      item.className = 'article-item';
      item.dataset.articleId = art.id;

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

async function reloadState() {
  state = await getStorageState();
  setLanguage(state.settings.lang);
  applyTheme(state.settings.theme);
  renderAll();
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
    payload: { url: df.url, title: df.title, folder: '' },
  });
  if (res?.ok) {
    showToast(t('feedAddedSuccess', { title: res.feed.title }));
    await reloadState();
  } else {
    btn.disabled = false;
    btn.textContent = t('subscribe');
    showToast(t('feedFetchFailed', { error: res?.error || 'Error' }));
  }
});

// Event delegation for article list
els.articleList.addEventListener('click', async (e) => {
  const item = e.target.closest('.article-item[data-article-id]');
  if (!item) return;
  await openReaderPage(`?article=${encodeURIComponent(item.dataset.articleId)}`);
  window.close();
});

els.openReaderBtn.addEventListener('click', async () => {
  await openReaderPage();
  window.close();
});

els.themeToggleBtn.addEventListener('click', async () => {
  const next = nextTheme(state.settings.theme);
  state.settings.theme = next;
  applyTheme(next);
  updateThemeButton();
  showToast(t('themeSwitched', { mode: t(getThemeI18nKey(next)) }));
  await sendMessage({ type: 'UPDATE_SETTINGS', settings: { theme: next } });
});

els.langToggleBtn.addEventListener('click', async () => {
  const nextLang = getLanguage() === 'zh_CN' ? 'en' : 'zh_CN';
  setLanguage(nextLang);
  state.settings.lang = nextLang;
  renderAll();
  await sendMessage({ type: 'UPDATE_SETTINGS', settings: { lang: nextLang } });
});

els.refreshBtn.addEventListener('click', async () => {
  els.refreshBtn.disabled = true;
  showToast(t('refreshing'));
  const res = await sendMessage({ type: 'REFRESH_FEEDS' });
  els.refreshBtn.disabled = false;
  if (res?.ok) {
    showToast(res.newCount > 0 ? t('refreshComplete', { count: res.newCount }) : t('refreshNoNew'));
    await reloadState();
  } else {
    showToast(t('feedFetchFailed', { error: res?.error || 'Error' }));
  }
});

els.quickAddForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const url = els.quickAddInput.value.trim();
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
    showToast(t('feedAddedSuccess', { title: res.feed.title }));
    await reloadState();
  } else if (res?.error === 'ALREADY_EXISTS') {
    showToast(t('feedAlreadyExists'));
  } else {
    showToast(t('feedFetchFailed', { error: res?.error || 'Error' }));
  }
});

els.starterBtn.addEventListener('click', async () => {
  els.starterBtn.disabled = true;
  const res = await sendMessage({ type: 'LOAD_STARTER_FEEDS' });
  els.starterBtn.disabled = false;
  if (res?.ok) {
    showToast(t('opmlImportSuccess', { count: res.added }));
    await reloadState();
  }
});

watchSystemTheme(() => state.settings.theme || 'system');

extApi.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  if (changes.feeds || changes.articles || changes.settings) {
    reloadState();
  }
});

(async () => {
  const [detected] = await Promise.all([detectActiveTabFeeds(), reloadState()]);
  if (detected.length > 0) {
    detectedFeeds = detected;
    renderAll();
  }
})();
