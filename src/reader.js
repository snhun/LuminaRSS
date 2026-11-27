import {
  extApi,
  applyTheme,
  nextTheme,
  getThemeIcon,
  getThemeI18nKey,
  watchSystemTheme,
  createToast,
  sendMessage,
} from './lib/browser-api.js';
import {
  getStorageState,
  getArticleBody,
  saveFeedsAndArticles,
} from './lib/storage.js';
import {
  setLanguage,
  getLanguage,
  t,
  applyI18nToDOM,
  formatRelativeTime,
  formatFullDateTime,
} from './lib/i18n.js';
import { sanitizeHtml, escapeHtml, isSafeHttpUrl } from './lib/sanitizer.js';
import { parseOpml, generateOpml } from './lib/opml.js';

const PAGE_SIZE = 100;
const BODY_CACHE_LIMIT = 40;

const els = {
  refreshAllBtn: document.getElementById('refreshAllBtn'),
  addFeedBtn: document.getElementById('addFeedBtn'),
  countAll: document.getElementById('countAll'),
  countUnread: document.getElementById('countUnread'),
  countStarred: document.getElementById('countStarred'),
  feedTree: document.getElementById('feedTree'),
  importOpmlBtn: document.getElementById('importOpmlBtn'),
  exportOpmlBtn: document.getElementById('exportOpmlBtn'),
  opmlFileInput: document.getElementById('opmlFileInput'),
  themeQuickBtn: document.getElementById('themeQuickBtn'),
  langQuickBtn: document.getElementById('langQuickBtn'),
  settingsBtn: document.getElementById('settingsBtn'),

  currentViewTitle: document.getElementById('currentViewTitle'),
  markAllReadBtn: document.getElementById('markAllReadBtn'),
  searchInput: document.getElementById('searchInput'),
  articleList: document.getElementById('articleList'),

  readerToolbar: document.getElementById('readerToolbar'),
  toggleReadBtn: document.getElementById('toggleReadBtn'),
  toggleStarBtn: document.getElementById('toggleStarBtn'),
  copyLinkBtn: document.getElementById('copyLinkBtn'),
  fontCycleBtn: document.getElementById('fontCycleBtn'),
  openOriginalLink: document.getElementById('openOriginalLink'),
  readerEmpty: document.getElementById('readerEmpty'),
  readerEmptyTitle: document.getElementById('readerEmptyTitle'),
  readerEmptyDesc: document.getElementById('readerEmptyDesc'),
  onboardingActions: document.getElementById('onboardingActions'),
  onboardAddBtn: document.getElementById('onboardAddBtn'),
  onboardStarterBtn: document.getElementById('onboardStarterBtn'),
  onboardOpmlBtn: document.getElementById('onboardOpmlBtn'),

  articleReader: document.getElementById('articleReader'),
  readerFeedName: document.getElementById('readerFeedName'),
  readerAuthor: document.getElementById('readerAuthor'),
  readerDate: document.getElementById('readerDate'),
  readerTitle: document.getElementById('readerTitle'),
  readerBody: document.getElementById('readerBody'),

  feedModal: document.getElementById('feedModal'),
  feedModalTitle: document.getElementById('feedModalTitle'),
  feedForm: document.getElementById('feedForm'),
  editFeedId: document.getElementById('editFeedId'),
  feedUrlInput: document.getElementById('feedUrlInput'),
  feedTitleInput: document.getElementById('feedTitleInput'),
  feedFolderInput: document.getElementById('feedFolderInput'),
  folderSuggestions: document.getElementById('folderSuggestions'),
  feedSubmitBtn: document.getElementById('feedSubmitBtn'),

  settingsModal: document.getElementById('settingsModal'),
  settingLang: document.getElementById('settingLang'),
  settingTheme: document.getElementById('settingTheme'),
  settingFontSize: document.getElementById('settingFontSize'),
  settingInterval: document.getElementById('settingInterval'),
  settingMaxArticles: document.getElementById('settingMaxArticles'),
  settingAutoMarkRead: document.getElementById('settingAutoMarkRead'),
  settingNotifyNew: document.getElementById('settingNotifyNew'),
  clearReadBtn: document.getElementById('clearReadBtn'),
  saveSettingsBtn: document.getElementById('saveSettingsBtn'),

  toast: document.getElementById('toast'),
};

const showToast = createToast(els.toast, 2600);
let state = { feeds: [], articles: [], settings: {} };
let ui = {
  view: 'all',          // 'all' | 'unread' | 'starred' | 'feed:<id>'
  filter: 'all',        // 'all' | 'unread' | 'starred'
  search: '',
  visibleLimit: PAGE_SIZE,
  selectedArticleId: null,
  renderedArticleId: null,
};

const bodyCache = new Map();
let pendingLocalWrites = 0;
let searchDebounce = null;
let renderBodyToken = 0;

function updateThemeButton() {
  const mode = state.settings.theme || 'system';
  els.themeQuickBtn.textContent = getThemeIcon(mode);
  els.themeQuickBtn.title = `${t('themeLabel')}: ${t(getThemeI18nKey(mode))}`;
}

function applyFontSize(size) {
  els.articleReader.classList.remove('font-small', 'font-medium', 'font-large');
  els.articleReader.classList.add(`font-${size || 'medium'}`);
}

async function persistLocalState(feeds, articles, pruneBodies = false) {
  pendingLocalWrites += 1;
  try {
    await saveFeedsAndArticles(feeds, articles, null, pruneBodies);
  } finally {
    setTimeout(() => {
      pendingLocalWrites = Math.max(0, pendingLocalWrites - 1);
    }, 80);
  }
}

async function fetchBodyCached(articleId) {
  if (bodyCache.has(articleId)) {
    const val = bodyCache.get(articleId);
    bodyCache.delete(articleId);
    bodyCache.set(articleId, val);
    return val;
  }
  const html = await getArticleBody(articleId);
  if (bodyCache.size >= BODY_CACHE_LIMIT) {
    const oldestKey = bodyCache.keys().next().value;
    bodyCache.delete(oldestKey);
  }
  bodyCache.set(articleId, html);
  return html;
}

function getFilteredArticles() {
  const q = ui.search.trim().toLowerCase();
  return state.articles.filter((a) => {
    if (ui.view === 'unread' && a.read) return false;
    if (ui.view === 'starred' && !a.starred) return false;
    if (ui.view.startsWith('feed:') && a.feedId !== ui.view.slice(5)) return false;

    if (ui.filter === 'unread' && a.read) return false;
    if (ui.filter === 'starred' && !a.starred) return false;

    if (q) {
      const hay = `${a.title || ''} ${a.excerpt || ''} ${a.author || ''}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
}

function renderSidebar() {
  let unreadCount = 0;
  let starredCount = 0;
  const unreadByFeed = new Map();

  for (const a of state.articles) {
    if (!a.read) {
      unreadCount += 1;
      unreadByFeed.set(a.feedId, (unreadByFeed.get(a.feedId) || 0) + 1);
    }
    if (a.starred) starredCount += 1;
  }

  els.countAll.textContent = String(state.articles.length);
  els.countUnread.textContent = String(unreadCount);
  els.countStarred.textContent = String(starredCount);

  document.querySelectorAll('.nav-item[data-view]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.view === ui.view);
  });

  const grouped = new Map();
  for (const f of state.feeds) {
    const folder = (f.folder || '').trim() || t('defaultFolder');
    if (!grouped.has(folder)) grouped.set(folder, []);
    grouped.get(folder).push(f);
  }

  const frag = document.createDocumentFragment();
  for (const [folder, feeds] of grouped.entries()) {
    const groupEl = document.createElement('div');
    groupEl.className = 'folder-group';

    const folderHeader = document.createElement('div');
    folderHeader.className = 'folder-title';
    folderHeader.textContent = folder;
    groupEl.appendChild(folderHeader);

    for (const feed of feeds) {
      const row = document.createElement('div');
      const viewKey = `feed:${feed.id}`;
      row.className = `feed-row${ui.view === viewKey ? ' active' : ''}`;
      row.dataset.feedId = feed.id;

      const main = document.createElement('div');
      main.className = 'feed-main';

      const img = document.createElement('img');
      img.className = 'feed-favicon';
      img.src = feed.icon || 'icons/icon16.png';
      img.alt = '';
      img.loading = 'lazy';
      img.addEventListener('error', () => {
        if (!img.src.endsWith('icons/icon16.png')) img.src = 'icons/icon16.png';
      }, { once: true });

      const name = document.createElement('span');
      name.className = 'feed-name';
      name.textContent = feed.title;
      name.title = feed.url;

      main.append(img, name);
      if (feed.lastError) {
        const errDot = document.createElement('span');
        errDot.className = 'feed-error-dot';
        errDot.textContent = '!';
        errDot.title = feed.lastError;
        main.appendChild(errDot);
      }

      const right = document.createElement('div');
      right.className = 'feed-right';

      const fUnread = unreadByFeed.get(feed.id) || 0;
      if (fUnread > 0) {
        const badge = document.createElement('span');
        badge.className = 'badge feed-badge';
        badge.textContent = String(fUnread);
        right.appendChild(badge);
      }

      const actions = document.createElement('div');
      actions.className = 'feed-actions';

      const refBtn = document.createElement('button');
      refBtn.className = 'mini-btn';
      refBtn.dataset.feedAction = 'refresh';
      refBtn.textContent = '↻';
      refBtn.title = t('refreshFeed');

      const editBtn = document.createElement('button');
      editBtn.className = 'mini-btn';
      editBtn.dataset.feedAction = 'edit';
      editBtn.textContent = '✎';
      editBtn.title = t('edit');

      const delBtn = document.createElement('button');
      delBtn.className = 'mini-btn';
      delBtn.dataset.feedAction = 'delete';
      delBtn.textContent = '✕';
      delBtn.title = t('delete');

      actions.append(refBtn, editBtn, delBtn);
      right.appendChild(actions);

      row.append(main, right);
      groupEl.appendChild(row);
    }

    frag.appendChild(groupEl);
  }
  els.feedTree.replaceChildren(frag);
}

function renderArticleList() {
  const feedMap = new Map(state.feeds.map((f) => [f.id, f]));
  if (ui.view === 'all') els.currentViewTitle.textContent = t('allArticles');
  else if (ui.view === 'unread') els.currentViewTitle.textContent = t('unreadArticles');
  else if (ui.view === 'starred') els.currentViewTitle.textContent = t('starredArticles');
  else if (ui.view.startsWith('feed:')) {
    const f = feedMap.get(ui.view.slice(5));
    els.currentViewTitle.textContent = f ? f.title : t('allArticles');
  }

  document.querySelectorAll('.pill[data-filter]').forEach((p) => {
    p.classList.toggle('active', p.dataset.filter === ui.filter);
  });

  const filtered = getFilteredArticles();
  if (filtered.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'list-empty';
    empty.textContent = t('emptyArticleList');
    els.articleList.replaceChildren(empty);
    return;
  }

  const visible = filtered.slice(0, ui.visibleLimit);
  const frag = document.createDocumentFragment();

  for (const art of visible) {
    const card = document.createElement('div');
    card.className = `article-card${art.read ? ' is-read' : ''}${art.id === ui.selectedArticleId ? ' selected' : ''}`;
    card.dataset.articleId = art.id;

    const top = document.createElement('div');
    top.className = 'card-top';

    const meta = document.createElement('div');
    meta.className = 'card-meta';
    if (!art.read) {
      const dot = document.createElement('span');
      dot.className = 'unread-dot';
      meta.appendChild(dot);
    }
    const feedSpan = document.createElement('span');
    feedSpan.className = 'card-feed-name';
    feedSpan.textContent = feedMap.get(art.feedId)?.title || '';
    const sep = document.createElement('span');
    sep.textContent = '·';
    const timeSpan = document.createElement('span');
    timeSpan.textContent = formatRelativeTime(art.publishedAt);
    meta.append(feedSpan, sep, timeSpan);

    const starBtn = document.createElement('button');
    starBtn.className = `card-star-btn${art.starred ? ' starred' : ''}`;
    starBtn.dataset.cardAction = 'star';
    starBtn.textContent = art.starred ? '★' : '☆';
    starBtn.title = art.starred ? t('unstar') : t('star');

    top.append(meta, starBtn);

    const title = document.createElement('div');
    title.className = 'card-title';
    title.textContent = art.title;

    const excerpt = document.createElement('div');
    excerpt.className = 'card-excerpt';
    excerpt.textContent = art.excerpt || '';

    card.append(top, title, excerpt);
    frag.appendChild(card);
  }

  const remaining = filtered.length - visible.length;
  if (remaining > 0) {
    const moreBtn = document.createElement('button');
    moreBtn.className = 'btn btn-sm load-more-btn';
    moreBtn.dataset.listAction = 'load-more';
    moreBtn.textContent = t('loadMore', { n: remaining });
    frag.appendChild(moreBtn);
  }

  els.articleList.replaceChildren(frag);
}

async function renderReaderPane(forceBodyRefresh = false) {
  const art = state.articles.find((a) => a.id === ui.selectedArticleId);
  if (!art) {
    ui.renderedArticleId = null;
    els.readerToolbar.hidden = true;
    els.articleReader.hidden = true;
    els.readerEmpty.hidden = false;

    if (state.feeds.length === 0) {
      els.readerEmptyTitle.textContent = t('onboardingTitle');
      els.readerEmptyDesc.textContent = t('onboardingDesc');
      els.onboardingActions.hidden = false;
    } else {
      els.readerEmptyTitle.textContent = t('emptyReaderTitle');
      els.readerEmptyDesc.textContent = t('emptyReaderHint');
      els.onboardingActions.hidden = true;
    }
    return;
  }

  const feed = state.feeds.find((f) => f.id === art.feedId);
  els.readerToolbar.hidden = false;
  els.readerEmpty.hidden = true;
  els.articleReader.hidden = false;

  els.toggleReadBtn.textContent = art.read ? t('markUnread') : t('markRead');
  els.toggleStarBtn.textContent = art.starred ? `★ ${t('unstar')}` : `☆ ${t('star')}`;

  if (isSafeHttpUrl(art.link)) {
    els.openOriginalLink.href = art.link;
    els.openOriginalLink.hidden = false;
    els.copyLinkBtn.hidden = false;
  } else {
    els.openOriginalLink.hidden = true;
    els.copyLinkBtn.hidden = true;
  }

  els.readerFeedName.textContent = feed?.title || '';
  els.readerAuthor.textContent = art.author || '';
  els.readerDate.textContent = formatFullDateTime(art.publishedAt);
  els.readerTitle.textContent = art.title;

  if (forceBodyRefresh || ui.renderedArticleId !== art.id) {
    ui.renderedArticleId = art.id;
    const token = ++renderBodyToken;
    const rawBody = await fetchBodyCached(art.id);
    if (token !== renderBodyToken) return;
    const safeHtml = sanitizeHtml(rawBody, art.link || feed?.siteUrl || '');
    els.readerBody.innerHTML = safeHtml || `<p>${escapeHtml(art.excerpt || '')}</p>`;
    els.articleReader.scrollTop = 0;
  }
}

function renderAll(forceBodyRefresh = false) {
  document.title = t('appFullName');
  applyI18nToDOM();
  els.langQuickBtn.textContent = getLanguage() === 'zh_CN' ? 'EN' : '中文';
  applyTheme(state.settings.theme);
  updateThemeButton();
  applyFontSize(state.settings.fontSize);
  renderSidebar();
  renderArticleList();
  renderReaderPane(forceBodyRefresh);
}

async function selectArticle(articleId) {
  const prevId = ui.selectedArticleId;
  ui.selectedArticleId = articleId;
  const art = state.articles.find((a) => a.id === articleId);
  let mutated = false;
  if (art && !art.read && state.settings.autoMarkRead) {
    art.read = true;
    mutated = true;
  }

  // O(1) incremental DOM update on article list (preserves scroll & keeps item visible in Unread view)
  if (prevId && prevId !== articleId) {
    els.articleList.querySelector(`[data-article-id="${CSS.escape(prevId)}"]`)?.classList.remove('selected');
  }
  const card = els.articleList.querySelector(`[data-article-id="${CSS.escape(articleId)}"]`);
  if (card) {
    card.classList.add('selected');
    if (art?.read) {
      card.classList.add('is-read');
      card.querySelector('.unread-dot')?.remove();
    }
    card.scrollIntoView({ block: 'nearest' });
  }

  if (mutated) renderSidebar();
  await renderReaderPane();

  if (mutated) {
    await persistLocalState(state.feeds, state.articles);
  }
}

async function toggleArticleRead(articleId) {
  const art = state.articles.find((a) => a.id === articleId);
  if (!art) return;
  art.read = !art.read;
  const card = els.articleList.querySelector(`[data-article-id="${CSS.escape(articleId)}"]`);
  if (card) {
    card.classList.toggle('is-read', art.read);
    const meta = card.querySelector('.card-meta');
    const existingDot = meta?.querySelector('.unread-dot');
    if (art.read && existingDot) {
      existingDot.remove();
    } else if (!art.read && !existingDot && meta) {
      const dot = document.createElement('span');
      dot.className = 'unread-dot';
      meta.prepend(dot);
    }
  }
  renderSidebar();
  renderReaderPane(false);
  await persistLocalState(state.feeds, state.articles);
}

async function toggleArticleStar(articleId) {
  const art = state.articles.find((a) => a.id === articleId);
  if (!art) return;
  art.starred = !art.starred;
  const card = els.articleList.querySelector(`[data-article-id="${CSS.escape(articleId)}"]`);
  const starBtn = card?.querySelector('[data-card-action="star"]');
  if (starBtn) {
    starBtn.classList.toggle('starred', art.starred);
    starBtn.textContent = art.starred ? '★' : '☆';
    starBtn.title = art.starred ? t('unstar') : t('star');
  }
  renderSidebar();
  renderReaderPane(false);
  await persistLocalState(state.feeds, state.articles);
}

async function reloadState() {
  state = await getStorageState();
  setLanguage(state.settings.lang);
  renderAll(false);
}

function openFeedModal(editFeed = null) {
  const frag = document.createDocumentFragment();
  const folders = [...new Set(state.feeds.map((f) => (f.folder || '').trim()).filter(Boolean))];
  for (const folder of folders) {
    const opt = document.createElement('option');
    opt.value = folder;
    frag.appendChild(opt);
  }
  els.folderSuggestions.replaceChildren(frag);

  if (editFeed) {
    els.feedModalTitle.textContent = t('editFeedTitle');
    els.editFeedId.value = editFeed.id;
    els.feedUrlInput.value = editFeed.url;
    els.feedUrlInput.disabled = true;
    els.feedTitleInput.value = editFeed.title;
    els.feedFolderInput.value = editFeed.folder || '';
    els.feedSubmitBtn.textContent = t('save');
  } else {
    els.feedModalTitle.textContent = t('addFeedTitle');
    els.editFeedId.value = '';
    els.feedUrlInput.value = '';
    els.feedUrlInput.disabled = false;
    els.feedTitleInput.value = '';
    els.feedFolderInput.value = '';
    els.feedSubmitBtn.textContent = t('subscribe');
  }
  els.feedModal.hidden = false;
  (editFeed ? els.feedTitleInput : els.feedUrlInput).focus();
}

function openSettingsModal() {
  els.settingLang.value = state.settings.lang;
  els.settingTheme.value = state.settings.theme;
  els.settingFontSize.value = state.settings.fontSize;
  els.settingInterval.value = String(state.settings.refreshInterval);
  els.settingMaxArticles.value = String(state.settings.maxArticlesPerFeed || 80);
  els.settingAutoMarkRead.checked = Boolean(state.settings.autoMarkRead);
  els.settingNotifyNew.checked = Boolean(state.settings.notifyNew);
  els.settingsModal.hidden = false;
}

// Event delegation for feed sidebar
els.feedTree.addEventListener('click', async (e) => {
  const row = e.target.closest('.feed-row[data-feed-id]');
  if (!row) return;
  const feedId = row.dataset.feedId;
  const feed = state.feeds.find((f) => f.id === feedId);
  if (!feed) return;

  const actionBtn = e.target.closest('[data-feed-action]');
  if (actionBtn) {
    const action = actionBtn.dataset.feedAction;
    if (action === 'refresh') {
      showToast(t('refreshing'));
      const res = await sendMessage({ type: 'REFRESH_FEEDS', feedId });
      if (res?.ok && (!res.errors || res.errors.length === 0)) {
        bodyCache.clear();
        showToast(res.newCount > 0 ? t('refreshComplete', { count: res.newCount }) : t('refreshNoNew'));
        await reloadState();
      } else {
        const errMsg = res?.errors?.[0]?.error || res?.error || 'Error';
        showToast(t('feedFetchFailed', { error: errMsg }));
        await reloadState();
      }
    } else if (action === 'edit') {
      openFeedModal(feed);
    } else if (action === 'delete') {
      if (!window.confirm(t('confirmDeleteFeed', { title: feed.title }))) return;
      state.feeds = state.feeds.filter((f) => f.id !== feedId);
      state.articles = state.articles.filter((a) => a.feedId !== feedId || a.starred);
      if (ui.view === `feed:${feedId}`) ui.view = 'all';
      if (ui.selectedArticleId && !state.articles.some((a) => a.id === ui.selectedArticleId)) {
        ui.selectedArticleId = null;
        ui.renderedArticleId = null;
      }
      bodyCache.clear();
      await persistLocalState(state.feeds, state.articles, true);
      renderAll();
    }
    return;
  }

  ui.view = `feed:${feedId}`;
  ui.visibleLimit = PAGE_SIZE;
  renderSidebar();
  renderArticleList();
});

// Event delegation for article list
els.articleList.addEventListener('click', (e) => {
  if (e.target.closest('[data-list-action="load-more"]')) {
    ui.visibleLimit += PAGE_SIZE;
    renderArticleList();
    return;
  }
  const card = e.target.closest('.article-card[data-article-id]');
  if (!card) return;
  const articleId = card.dataset.articleId;
  if (e.target.closest('[data-card-action="star"]')) {
    toggleArticleStar(articleId);
    return;
  }
  selectArticle(articleId);
});

document.querySelectorAll('.nav-item[data-view]').forEach((btn) => {
  btn.addEventListener('click', () => {
    ui.view = btn.dataset.view;
    ui.visibleLimit = PAGE_SIZE;
    renderSidebar();
    renderArticleList();
  });
});

document.querySelectorAll('.pill[data-filter]').forEach((pill) => {
  pill.addEventListener('click', () => {
    ui.filter = pill.dataset.filter;
    ui.visibleLimit = PAGE_SIZE;
    renderArticleList();
  });
});

document.querySelectorAll('[data-close]').forEach((btn) => {
  btn.addEventListener('click', () => {
    const target = document.getElementById(btn.dataset.close);
    if (target) target.hidden = true;
  });
});

[els.feedModal, els.settingsModal].forEach((modal) => {
  modal.addEventListener('click', (e) => {
    if (e.target === modal) modal.hidden = true;
  });
});

els.searchInput.addEventListener('input', () => {
  clearTimeout(searchDebounce);
  searchDebounce = setTimeout(() => {
    ui.search = els.searchInput.value;
    ui.visibleLimit = PAGE_SIZE;
    renderArticleList();
  }, 120);
});

els.addFeedBtn.addEventListener('click', () => openFeedModal(null));
els.onboardAddBtn.addEventListener('click', () => openFeedModal(null));
els.onboardOpmlBtn.addEventListener('click', () => els.opmlFileInput.click());

els.onboardStarterBtn.addEventListener('click', async () => {
  els.onboardStarterBtn.disabled = true;
  const res = await sendMessage({ type: 'LOAD_STARTER_FEEDS' });
  els.onboardStarterBtn.disabled = false;
  if (res?.ok) {
    showToast(t('opmlImportSuccess', { count: res.added }));
    await reloadState();
  }
});

els.refreshAllBtn.addEventListener('click', async () => {
  els.refreshAllBtn.disabled = true;
  showToast(t('refreshing'));
  const res = await sendMessage({ type: 'REFRESH_FEEDS' });
  els.refreshAllBtn.disabled = false;
  if (res?.ok) {
    bodyCache.clear();
    showToast(res.newCount > 0 ? t('refreshComplete', { count: res.newCount }) : t('refreshNoNew'));
    await reloadState();
  } else {
    showToast(t('feedFetchFailed', { error: res?.error || 'Error' }));
  }
});

els.markAllReadBtn.addEventListener('click', async () => {
  const visibleIds = new Set(getFilteredArticles().map((a) => a.id));
  let changed = false;
  for (const a of state.articles) {
    if (visibleIds.has(a.id) && !a.read) {
      a.read = true;
      changed = true;
    }
  }
  if (changed) {
    renderSidebar();
    renderArticleList();
    renderReaderPane(false);
    await persistLocalState(state.feeds, state.articles);
  }
});

els.toggleReadBtn.addEventListener('click', () => {
  if (ui.selectedArticleId) toggleArticleRead(ui.selectedArticleId);
});

els.toggleStarBtn.addEventListener('click', () => {
  if (ui.selectedArticleId) toggleArticleStar(ui.selectedArticleId);
});

els.copyLinkBtn.addEventListener('click', async () => {
  const art = state.articles.find((a) => a.id === ui.selectedArticleId);
  if (!isSafeHttpUrl(art?.link)) return;
  try {
    await navigator.clipboard.writeText(art.link);
    showToast(t('linkCopied'));
  } catch (_) {
    // Ignore clipboard permission errors
  }
});

els.fontCycleBtn.addEventListener('click', async () => {
  const order = ['small', 'medium', 'large'];
  const idx = order.indexOf(state.settings.fontSize || 'medium');
  const nextSize = order[(idx + 1) % order.length];
  state.settings.fontSize = nextSize;
  applyFontSize(nextSize);
  await sendMessage({ type: 'UPDATE_SETTINGS', settings: { fontSize: nextSize } });
});

els.themeQuickBtn.addEventListener('click', async () => {
  const next = nextTheme(state.settings.theme);
  state.settings.theme = next;
  applyTheme(next);
  updateThemeButton();
  showToast(t('themeSwitched', { mode: t(getThemeI18nKey(next)) }));
  await sendMessage({ type: 'UPDATE_SETTINGS', settings: { theme: next } });
});

els.langQuickBtn.addEventListener('click', async () => {
  const nextLang = getLanguage() === 'zh_CN' ? 'en' : 'zh_CN';
  setLanguage(nextLang);
  state.settings.lang = nextLang;
  renderAll(false);
  await sendMessage({ type: 'UPDATE_SETTINGS', settings: { lang: nextLang } });
});

els.settingsBtn.addEventListener('click', openSettingsModal);

els.feedForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const editId = els.editFeedId.value;
  if (editId) {
    const feed = state.feeds.find((f) => f.id === editId);
    if (feed) {
      const nextTitle = els.feedTitleInput.value.trim();
      if (nextTitle) {
        feed.title = nextTitle;
        feed.customTitle = true;
      }
      feed.folder = els.feedFolderInput.value.trim();
      els.feedModal.hidden = true;
      renderSidebar();
      renderArticleList();
      await persistLocalState(state.feeds, state.articles);
    }
    return;
  }

  const url = els.feedUrlInput.value.trim();
  if (!/^https?:\/\//i.test(url)) {
    showToast(t('errorInvalidUrl'));
    return;
  }
  els.feedSubmitBtn.disabled = true;
  els.feedSubmitBtn.textContent = t('subscribing');
  const res = await sendMessage({
    type: 'ADD_FEED',
    payload: {
      url,
      title: els.feedTitleInput.value.trim(),
      folder: els.feedFolderInput.value.trim(),
    },
  });
  els.feedSubmitBtn.disabled = false;
  els.feedSubmitBtn.textContent = t('subscribe');
  if (res?.ok) {
    els.feedModal.hidden = true;
    showToast(t('feedAddedSuccess', { title: res.feed.title }));
    await reloadState();
  } else if (res?.error === 'ALREADY_EXISTS') {
    showToast(t('feedAlreadyExists'));
  } else {
    showToast(t('feedFetchFailed', { error: res?.error || 'Error' }));
  }
});

els.saveSettingsBtn.addEventListener('click', async () => {
  const nextSettings = {
    lang: els.settingLang.value,
    theme: els.settingTheme.value,
    fontSize: els.settingFontSize.value,
    refreshInterval: Number(els.settingInterval.value) || 0,
    maxArticlesPerFeed: Math.max(20, Math.min(500, Number(els.settingMaxArticles.value) || 80)),
    autoMarkRead: els.settingAutoMarkRead.checked,
    notifyNew: els.settingNotifyNew.checked,
  };
  const res = await sendMessage({ type: 'UPDATE_SETTINGS', settings: nextSettings });
  if (res?.ok) {
    state.settings = res.settings;
    setLanguage(state.settings.lang);
    els.settingsModal.hidden = true;
    renderAll(false);
  }
});

els.clearReadBtn.addEventListener('click', async () => {
  const before = state.articles.length;
  state.articles = state.articles.filter((a) => !a.read || a.starred);
  const removed = before - state.articles.length;
  if (removed > 0) {
    bodyCache.clear();
    if (ui.selectedArticleId && !state.articles.some((a) => a.id === ui.selectedArticleId)) {
      ui.selectedArticleId = null;
      ui.renderedArticleId = null;
    }
    await persistLocalState(state.feeds, state.articles, true);
    renderAll(false);
  }
  showToast(t('clearReadDone', { count: removed }));
});

els.importOpmlBtn.addEventListener('click', () => els.opmlFileInput.click());

els.opmlFileInput.addEventListener('change', async (e) => {
  const file = e.target.files?.[0];
  if (!file) return;
  try {
    const text = await file.text();
    const entries = parseOpml(text, t('defaultFolder'));
    if (entries.length === 0) {
      showToast(t('opmlImportEmpty'));
    } else {
      const res = await sendMessage({ type: 'IMPORT_FEEDS', entries });
      if (res?.ok) {
        showToast(res.added > 0 ? t('opmlImportSuccess', { count: res.added }) : t('opmlImportEmpty'));
        await reloadState();
      }
    }
  } catch (_) {
    showToast(t('opmlImportError'));
  } finally {
    els.opmlFileInput.value = '';
  }
});

els.exportOpmlBtn.addEventListener('click', () => {
  const xml = generateOpml(state.feeds, t('appFullName'));
  const blob = new Blob([xml], { type: 'text/xml;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `lumina-rss-${new Date().toISOString().slice(0, 10)}.opml`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
});

document.addEventListener('keydown', (e) => {
  if (['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName)) {
    if (e.key === 'Escape') document.activeElement.blur();
    return;
  }
  if (!els.feedModal.hidden || !els.settingsModal.hidden) {
    if (e.key === 'Escape') {
      els.feedModal.hidden = true;
      els.settingsModal.hidden = true;
    }
    return;
  }

  const renderedIds = Array.from(
    els.articleList.querySelectorAll('.article-card[data-article-id]'),
    (el) => el.dataset.articleId
  );
  const idx = renderedIds.indexOf(ui.selectedArticleId);

  if (e.key === 'j' || e.key === 'ArrowDown') {
    e.preventDefault();
    const nextId = renderedIds[Math.min(renderedIds.length - 1, idx + 1)];
    if (nextId) selectArticle(nextId);
  } else if (e.key === 'k' || e.key === 'ArrowUp') {
    e.preventDefault();
    const prevId = renderedIds[Math.max(0, idx <= 0 ? 0 : idx - 1)];
    if (prevId) selectArticle(prevId);
  } else if (e.key === 'm' && ui.selectedArticleId) {
    toggleArticleRead(ui.selectedArticleId);
  } else if (e.key === 's' && ui.selectedArticleId) {
    toggleArticleStar(ui.selectedArticleId);
  } else if (e.key === 'o' && ui.selectedArticleId) {
    const art = state.articles.find((a) => a.id === ui.selectedArticleId);
    if (isSafeHttpUrl(art?.link)) window.open(art.link, '_blank', 'noopener,noreferrer');
  } else if (e.key === 'r') {
    els.refreshAllBtn.click();
  } else if (e.key === '/') {
    e.preventDefault();
    els.searchInput.focus();
  }
});

watchSystemTheme(() => state.settings.theme || 'system');

extApi.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local' || pendingLocalWrites > 0) return;
  if (changes.articles) bodyCache.clear();
  if (changes.feeds || changes.articles || changes.settings) {
    reloadState();
  }
});

(async () => {
  await reloadState();
  const params = new URLSearchParams(window.location.search);
  const targetArt = params.get('article');
  if (targetArt && state.articles.some((a) => a.id === targetArt)) {
    await selectArticle(targetArt);
  }
})();
