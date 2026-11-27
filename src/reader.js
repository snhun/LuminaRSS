import {
  extApi,
  applyTheme,
  nextTheme,
  getThemeIcon,
  getThemeI18nKey,
  createToast,
  sendMessage,
} from './lib/browser-api.js';
import { getStorageState, getArticleBody } from './lib/storage.js';
import {
  compileFilterRules,
  isArticleHidden,
  isArticleHighlighted,
  getTimeRangeCutoff,
  getArticleSearchText,
} from './lib/filters.js';
import {
  setLanguage,
  getLanguage,
  t,
  applyI18nToDOM,
  formatRelativeTime,
  formatFullDateTime,
} from './lib/i18n.js';
import {
  sanitizeHtml,
  isSafeHttpUrl,
  FORBIDDEN_TAGS,
  UNSAFE_ATTRIBUTES,
} from './lib/sanitizer.js';
import { parseOpml, generateOpml } from './lib/opml.js';

const PAGE_SIZE = 100;
const BODY_CACHE_LIMIT = 32;
// Soft ceiling on cached article HTML so a long reading session cannot pin tens of MB.
const BODY_CACHE_MAX_CHARS = 4_000_000;
const MAX_OPML_BYTES = 5 * 1024 * 1024;
const BODY_KEY_PREFIX = 'body:';
const AUTO_READ_FLUSH_MS = 800;
const RELOAD_DEBOUNCE_MS = 100;

function scrubDomSubtree(root) {
  const nodes = Array.from(root.childNodes);
  for (const node of nodes) {
    if (node.nodeType === Node.COMMENT_NODE) {
      node.remove();
      continue;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) continue;
    if (FORBIDDEN_TAGS.has(node.tagName.toLowerCase())) {
      node.remove();
      continue;
    }
    for (const attr of Array.from(node.attributes)) {
      const name = attr.name.toLowerCase();
      if (name.startsWith('on') || UNSAFE_ATTRIBUTES.has(name)) {
        node.removeAttribute(attr.name);
        continue;
      }
      if (name === 'href' || name === 'src' || name === 'xlink:href' || name === 'poster' || name === 'action') {
        const val = attr.value.replace(/[\u0000-\u0020]+/g, '');
        const safeHref = name === 'href' && (val.startsWith('#') || /^mailto:/i.test(val));
        const safeDataImg = name === 'src' && /^data:image\/(?:png|jpeg|jpg|gif|webp|avif);base64,/i.test(val);
        if (!isSafeHttpUrl(val) && !safeHref && !safeDataImg) {
          node.removeAttribute(attr.name);
        }
      }
    }
    scrubDomSubtree(node);
  }
}

function mountSafeArticleHtml(container, safeHtml, fallbackExcerpt) {
  if (!safeHtml) {
    const p = document.createElement('p');
    p.textContent = fallbackExcerpt || '';
    container.replaceChildren(p);
    return;
  }
  const doc = new DOMParser().parseFromString(safeHtml, 'text/html');
  scrubDomSubtree(doc.body);
  const frag = document.createDocumentFragment();
  while (doc.body.firstChild) {
    frag.appendChild(document.adoptNode(doc.body.firstChild));
  }
  container.replaceChildren(frag);
}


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
  filterRulesBtn: document.getElementById('filterRulesBtn'),
  filterRuleCount: document.getElementById('filterRuleCount'),
  timeFilterSelect: document.getElementById('timeFilterSelect'),
  sortOrderBtn: document.getElementById('sortOrderBtn'),
  sortOrderIcon: document.getElementById('sortOrderIcon'),
  sortOrderLabel: document.getElementById('sortOrderLabel'),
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

  filterModal: document.getElementById('filterModal'),
  filterRuleForm: document.getElementById('filterRuleForm'),
  filterPatternInput: document.getElementById('filterPatternInput'),
  filterFieldSelect: document.getElementById('filterFieldSelect'),
  filterScopeSelect: document.getElementById('filterScopeSelect'),
  filterActionSelect: document.getElementById('filterActionSelect'),
  filterRulesList: document.getElementById('filterRulesList'),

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
let state = { feeds: [], articles: [], settings: {}, filterRules: [] };
let feedById = new Map();
let articleById = new Map();
let compiledRules = compileFilterRules([]);

let ui = {
  view: 'all',          // 'all' | 'unread' | 'starred' | 'feed:<id>'
  filter: 'all',        // 'all' | 'unread' | 'starred'
  timeRange: 'all',     // 'all' | 'today' | '7d' | '30d'
  sortOrder: 'newest',  // 'newest' | 'oldest'
  search: '',
  visibleLimit: PAGE_SIZE,
  selectedArticleId: null,
  renderedArticleId: null,
};

const bodyCache = new Map();
let bodyCacheChars = 0;
const pendingReadIds = new Set();
let readFlushTimer = null;
let searchDebounce = null;
let reloadTimer = null;
let reloadInFlight = null;
let renderBodyToken = 0;
let lastI18nLang = '';
let feedSignature = '';
let listSignature = '';
let listContextKey = '';

function rebuildIndexes() {
  feedById = new Map(state.feeds.map((f) => [f.id, f]));
  articleById = new Map(state.articles.map((a) => [a.id, a]));
  compiledRules = compileFilterRules(state.filterRules);
  if (ui.view.startsWith('feed:') && !feedById.has(ui.view.slice(5))) {
    ui.view = 'all';
  }
  if (ui.selectedArticleId) {
    const sel = articleById.get(ui.selectedArticleId);
    if (!sel || isArticleHidden(sel, compiledRules)) {
      ui.selectedArticleId = null;
      ui.renderedArticleId = null;
    }
  }
}

function updateThemeButton() {
  const mode = state.settings.theme || 'system';
  els.themeQuickBtn.textContent = getThemeIcon(mode);
  els.themeQuickBtn.title = `${t('themeLabel')}: ${t(getThemeI18nKey(mode))}`;
}

function updateSortButton() {
  const isNewest = ui.sortOrder === 'newest';
  const label = isNewest ? t('sortNewest') : t('sortOldest');
  els.sortOrderIcon.textContent = isNewest ? '↓' : '↑';
  els.sortOrderLabel.textContent = label;
  els.sortOrderBtn.title = label;
}

function updateFilterRuleBadge() {
  const activeCount = compiledRules.all.length;
  els.filterRuleCount.textContent = String(activeCount);
  els.filterRuleCount.hidden = activeCount === 0;
}

function applyFontSize(size) {
  els.articleReader.classList.remove('font-small', 'font-medium', 'font-large');
  els.articleReader.classList.add(`font-${size || 'medium'}`);
}

/**
 * Register a DOM listener whose handler may be async: a rejected promise can never
 * become an unhandled rejection that silently freezes the reader. Missing elements are
 * reported once instead of throwing during wiring.
 */
function on(target, type, handler) {
  if (!target || typeof target.addEventListener !== 'function') {
    console.warn('[Lumina RSS] no element bound for', type);
    return;
  }
  target.addEventListener(type, async (event) => {
    try {
      await handler(event);
    } catch (err) {
      console.error('[Lumina RSS]', err);
      showToast(t('genericError'));
    }
  });
}

function applyI18nIfNeeded() {
  const lang = getLanguage();
  if (lang === lastI18nLang) return;
  lastI18nLang = lang;
  applyI18nToDOM();
}

function cacheBody(articleId, html) {
  const prev = bodyCache.get(articleId);
  if (prev !== undefined) bodyCacheChars -= prev.length;
  bodyCache.delete(articleId);
  bodyCache.set(articleId, html);
  bodyCacheChars += html.length;
  while (
    bodyCache.size > BODY_CACHE_LIMIT
    || (bodyCacheChars > BODY_CACHE_MAX_CHARS && bodyCache.size > 1)
  ) {
    const oldestKey = bodyCache.keys().next().value;
    const oldest = bodyCache.get(oldestKey);
    bodyCache.delete(oldestKey);
    bodyCacheChars -= oldest ? oldest.length : 0;
  }
}

function invalidateBody(articleId) {
  const cached = bodyCache.get(articleId);
  if (cached === undefined) return;
  bodyCacheChars -= cached.length;
  bodyCache.delete(articleId);
}

function clearBodyCache() {
  bodyCache.clear();
  bodyCacheChars = 0;
}

async function fetchBodyCached(articleId) {
  if (bodyCache.has(articleId)) {
    const val = bodyCache.get(articleId);
    bodyCache.delete(articleId);
    bodyCache.set(articleId, val);
    return val;
  }
  const html = await getArticleBody(articleId);
  cacheBody(articleId, html);
  return html;
}

/**
 * Auto-mark-read fires on every J/K navigation. Batching the ids keeps a reading
 * session from rewriting the whole article array once per keypress.
 */
function queueAutoRead(articleId) {
  pendingReadIds.add(articleId);
  if (readFlushTimer) return;
  readFlushTimer = setTimeout(() => { flushPendingReads(); }, AUTO_READ_FLUSH_MS);
}

async function flushPendingReads() {
  if (readFlushTimer) {
    clearTimeout(readFlushTimer);
    readFlushTimer = null;
  }
  if (pendingReadIds.size === 0) return;
  const ids = [...pendingReadIds];
  pendingReadIds.clear();
  const res = await sendMessage({ type: 'MARK_ARTICLES_READ', articleIds: ids });
  if (!res?.ok) {
    for (const id of ids) pendingReadIds.add(id);
  }
}

function getFilteredArticlesWithStats() {
  const q = ui.search.trim().toLowerCase();
  const targetFeedId = ui.view.startsWith('feed:') ? ui.view.slice(5) : null;
  const cutoff = getTimeRangeCutoff(ui.timeRange);
  const items = [];
  let hiddenCount = 0;

  for (const a of state.articles) {
    if (ui.view === 'unread' && a.read) continue;
    if (ui.view === 'starred' && !a.starred) continue;
    if (targetFeedId && a.feedId !== targetFeedId) continue;

    if (ui.filter === 'unread' && a.read) continue;
    if (ui.filter === 'starred' && !a.starred) continue;

    if (cutoff > 0 && (a.publishedAt || 0) < cutoff) continue;

    if (isArticleHidden(a, compiledRules)) {
      hiddenCount += 1;
      continue;
    }

    if (q) {
      if (!getArticleSearchText(a).includes(q)) continue;
    }
    items.push(a);
  }

  if (ui.sortOrder === 'oldest') {
    items.reverse();
  }
  return { items, hiddenCount };
}

function computeCounts() {
  let visibleTotal = 0;
  let unreadCount = 0;
  let starredCount = 0;
  const unreadByFeed = new Map();

  for (const a of state.articles) {
    if (isArticleHidden(a, compiledRules)) continue;
    visibleTotal += 1;
    if (!a.read) {
      unreadCount += 1;
      unreadByFeed.set(a.feedId, (unreadByFeed.get(a.feedId) || 0) + 1);
    }
    if (a.starred) starredCount += 1;
  }
  return { visibleTotal, unreadCount, starredCount, unreadByFeed };
}

/**
 * Swap unread badges in place so a read/star toggle never has to rebuild feed rows
 * (which would re-request every favicon and reset the sidebar scroll position).
 */
function applyFeedBadges(unreadByFeed) {
  for (const row of els.feedTree.querySelectorAll('.feed-row[data-feed-id]')) {
    const fUnread = unreadByFeed.get(row.dataset.feedId) || 0;
    const right = row.querySelector('.feed-right');
    if (!right) continue;
    let badge = right.querySelector('.feed-badge');
    if (fUnread > 0) {
      if (!badge) {
        badge = document.createElement('span');
        badge.className = 'badge feed-badge';
        right.prepend(badge);
      }
      badge.textContent = String(fUnread);
    } else if (badge) {
      badge.remove();
    }
  }
}

/**
 * O(1) incremental count update on the existing sidebar DOM.
 */
function updateSidebarCounts(stats = null) {
  const counts = stats || computeCounts();
  els.countAll.textContent = String(counts.visibleTotal);
  els.countUnread.textContent = String(counts.unreadCount);
  els.countStarred.textContent = String(counts.starredCount);
  applyFeedBadges(counts.unreadByFeed);
}

function updateActiveNavSelection() {
  document.querySelectorAll('.nav-item[data-view]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.view === ui.view);
  });
  els.feedTree.querySelectorAll('.feed-row[data-feed-id]').forEach((row) => {
    row.classList.toggle('active', `feed:${row.dataset.feedId}` === ui.view);
  });
}

/** Everything the feed rows actually paint; unchanged means the DOM can be kept as-is. */
function buildFeedSignature() {
  const parts = [getLanguage()];
  for (const f of state.feeds) {
    parts.push(f.id, f.title || '', f.folder || '', f.icon || '', f.lastError || '');
  }
  return parts.join('\u0001');
}

function renderSidebar() {
  const counts = computeCounts();
  updateSidebarCounts(counts);
  updateActiveNavSelection();

  const signature = buildFeedSignature();
  if (signature === feedSignature) return;
  feedSignature = signature;

  const { unreadByFeed } = counts;
  const grouped = new Map();
  for (const f of state.feeds) {
    const folder = (f.folder || '').trim() || t('defaultFolder');
    let list = grouped.get(folder);
    if (!list) {
      list = [];
      grouped.set(folder, list);
    }
    list.push(f);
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
      img.decoding = 'async';
      img.referrerPolicy = 'no-referrer';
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

  const prevScroll = els.feedTree.scrollTop;
  els.feedTree.replaceChildren(frag);
  els.feedTree.scrollTop = prevScroll;
}

/** Query state whose change means "this is a different list" (scroll resets). */
function currentListContextKey() {
  return [ui.view, ui.filter, ui.timeRange, ui.sortOrder, ui.search].join('\u0001');
}

/** Everything the rendered cards actually paint. */
function buildListSignature(visible, highlightIds, total, hiddenCount) {
  const parts = [
    getLanguage(),
    currentListContextKey(),
    String(ui.visibleLimit),
    String(total),
    String(hiddenCount),
    ui.selectedArticleId || '',
  ];
  for (const art of visible) {
    parts.push(
      art.id,
      art.read ? '1' : '0',
      art.starred ? '1' : '0',
      art.title || '',
      art.excerpt || '',
      feedById.get(art.feedId)?.title || '',
      highlightIds.has(art.id) ? '1' : '0'
    );
  }
  return parts.join('\u0001');
}

function renderArticleList() {
  if (ui.view === 'all') els.currentViewTitle.textContent = t('allArticles');
  else if (ui.view === 'unread') els.currentViewTitle.textContent = t('unreadArticles');
  else if (ui.view === 'starred') els.currentViewTitle.textContent = t('starredArticles');
  else if (ui.view.startsWith('feed:')) {
    const f = feedById.get(ui.view.slice(5));
    els.currentViewTitle.textContent = f ? f.title : t('allArticles');
  }

  document.querySelectorAll('.pill[data-filter]').forEach((p) => {
    p.classList.toggle('active', p.dataset.filter === ui.filter);
  });

  const { items: filtered, hiddenCount } = getFilteredArticlesWithStats();
  const visible = filtered.slice(0, ui.visibleLimit);
  // Evaluate highlight rules once per visible article and reuse the result for both
  // the change signature and the cards themselves.
  const highlightIds = new Set();
  for (const art of visible) {
    if (isArticleHighlighted(art, compiledRules)) highlightIds.add(art.id);
  }
  const signature = buildListSignature(visible, highlightIds, filtered.length, hiddenCount);
  if (signature === listSignature) return;
  listSignature = signature;

  const contextKey = currentListContextKey();
  const keepScroll = contextKey === listContextKey;
  listContextKey = contextKey;
  const prevScroll = els.articleList.scrollTop;

  const frag = document.createDocumentFragment();

  if (filtered.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'list-empty';
    empty.textContent = t('emptyArticleList');
    frag.appendChild(empty);
  } else {
    for (const art of visible) {
      const highlighted = highlightIds.has(art.id);
      const card = document.createElement('div');
      card.className = `article-card${art.read ? ' is-read' : ''}${art.id === ui.selectedArticleId ? ' selected' : ''}${highlighted ? ' is-highlighted' : ''}`;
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
      feedSpan.textContent = feedById.get(art.feedId)?.title || '';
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
  }

  if (hiddenCount > 0) {
    const notice = document.createElement('button');
    notice.type = 'button';
    notice.className = 'hidden-notice';
    notice.dataset.listAction = 'open-filters';
    notice.textContent = t('filterHiddenNotice', { n: hiddenCount });
    frag.appendChild(notice);
  }

  els.articleList.replaceChildren(frag);
  if (keepScroll) els.articleList.scrollTop = prevScroll;
  else els.articleList.scrollTop = 0;
}

async function renderReaderPane(forceBodyRefresh = false) {
  const art = articleById.get(ui.selectedArticleId);
  if (!art) {
    ui.renderedArticleId = null;
    els.readerBody.replaceChildren();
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

  const feed = feedById.get(art.feedId);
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
    els.openOriginalLink.removeAttribute('href');
    els.openOriginalLink.hidden = true;
    els.copyLinkBtn.hidden = true;
  }

  els.readerFeedName.textContent = feed?.title || '';
  els.readerFeedName.hidden = !feed?.title;
  els.readerAuthor.textContent = art.author || '';
  els.readerAuthor.hidden = !art.author;
  els.readerDate.textContent = formatFullDateTime(art.publishedAt);
  els.readerTitle.textContent = art.title;

  if (forceBodyRefresh || ui.renderedArticleId !== art.id) {
    ui.renderedArticleId = art.id;
    const token = ++renderBodyToken;
    let rawBody = '';
    try {
      rawBody = await fetchBodyCached(art.id);
    } catch (_) {
      rawBody = '';
    }
    if (token !== renderBodyToken) return;
    const safeHtml = sanitizeHtml(rawBody, art.link || feed?.siteUrl || '');
    mountSafeArticleHtml(els.readerBody, safeHtml, art.excerpt || '');
    els.articleReader.scrollTop = 0;
  }
}

function renderAll(forceBodyRefresh = false) {
  document.title = t('appFullName');
  applyI18nIfNeeded();
  els.langQuickBtn.textContent = getLanguage() === 'zh_CN' ? 'EN' : '中文';
  applyTheme(state.settings.theme);
  updateThemeButton();
  updateSortButton();
  updateFilterRuleBadge();
  applyFontSize(state.settings.fontSize);
  renderSidebar();
  renderArticleList();
  renderReaderPane(forceBodyRefresh).catch(() => {});
  if (!els.filterModal.hidden) {
    renderFilterRulesList();
  }
}

async function selectArticle(articleId) {
  const prevId = ui.selectedArticleId;
  ui.selectedArticleId = articleId;
  const art = articleById.get(articleId);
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

  if (mutated) updateSidebarCounts();
  await renderReaderPane();

  if (mutated) queueAutoRead(articleId);
}

async function toggleArticleRead(articleId) {
  const art = articleById.get(articleId);
  if (!art) return;
  // An explicit toggle must win over a still-queued auto-mark-read for the same article.
  pendingReadIds.delete(articleId);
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
  updateSidebarCounts();
  renderReaderPane(false).catch(() => {});
  await sendMessage({ type: 'SET_ARTICLE_FLAGS', articleId, read: art.read });
}

async function toggleArticleStar(articleId) {
  const art = articleById.get(articleId);
  if (!art) return;
  art.starred = !art.starred;
  const card = els.articleList.querySelector(`[data-article-id="${CSS.escape(articleId)}"]`);
  const starBtn = card?.querySelector('[data-card-action="star"]');
  if (starBtn) {
    starBtn.classList.toggle('starred', art.starred);
    starBtn.textContent = art.starred ? '★' : '☆';
    starBtn.title = art.starred ? t('unstar') : t('star');
  }
  updateSidebarCounts();
  renderReaderPane(false).catch(() => {});
  await sendMessage({ type: 'SET_ARTICLE_FLAGS', articleId, starred: art.starred });
}

function reloadState() {
  if (!reloadInFlight) {
    reloadInFlight = (async () => {
      try {
        state = await getStorageState();
        // Keep optimistic read marks that are still queued for the background, so a
        // concurrent refresh cannot visually revert them before the batch is flushed.
        if (pendingReadIds.size > 0) {
          for (const art of state.articles) {
            if (!art.read && pendingReadIds.has(art.id)) art.read = true;
          }
        }
        rebuildIndexes();
        setLanguage(state.settings.lang);
        renderAll(false);
      } finally {
        reloadInFlight = null;
      }
    })();
  }
  return reloadInFlight;
}

function scheduleReloadState() {
  clearTimeout(reloadTimer);
  reloadTimer = setTimeout(() => {
    reloadState().catch((err) => console.error('[Lumina RSS]', err));
  }, RELOAD_DEBOUNCE_MS);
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

function filterFieldLabel(field) {
  if (field === 'title') return t('filterFieldTitle');
  if (field === 'author') return t('filterFieldAuthor');
  return t('filterFieldAll');
}

function filterActionLabel(action) {
  if (action === 'markRead') return t('filterActionMarkRead');
  if (action === 'star') return t('filterActionStar');
  if (action === 'highlight') return t('filterActionHighlight');
  return t('filterActionHide');
}

function renderFilterRulesList() {
  if (state.filterRules.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'filter-rules-empty';
    empty.textContent = t('filterEmptyList');
    els.filterRulesList.replaceChildren(empty);
    return;
  }

  const frag = document.createDocumentFragment();
  for (const rule of state.filterRules) {
    const item = document.createElement('div');
    item.className = `filter-rule-item${rule.enabled === false ? ' is-disabled' : ''}`;
    item.dataset.ruleId = rule.id;

    const toggle = document.createElement('input');
    toggle.type = 'checkbox';
    toggle.checked = rule.enabled !== false;
    toggle.dataset.ruleAction = 'toggle';

    const info = document.createElement('div');
    info.className = 'filter-rule-info';

    const patternEl = document.createElement('div');
    patternEl.className = 'filter-rule-pattern';
    patternEl.textContent = rule.pattern;

    const tags = document.createElement('div');
    tags.className = 'filter-rule-tags';

    const actionTag = document.createElement('span');
    actionTag.className = `rule-tag rule-tag-${rule.action}`;
    actionTag.textContent = filterActionLabel(rule.action);

    const fieldTag = document.createElement('span');
    fieldTag.className = 'rule-tag';
    fieldTag.textContent = filterFieldLabel(rule.field);

    const scopeTag = document.createElement('span');
    scopeTag.className = 'rule-tag';
    scopeTag.textContent = rule.feedId
      ? (feedById.get(rule.feedId)?.title || t('filterScopeAll'))
      : t('filterScopeAll');

    tags.append(actionTag, fieldTag, scopeTag);
    info.append(patternEl, tags);

    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'mini-btn';
    delBtn.dataset.ruleAction = 'delete';
    delBtn.textContent = '✕';
    delBtn.title = t('delete');

    item.append(toggle, info, delBtn);
    frag.appendChild(item);
  }
  els.filterRulesList.replaceChildren(frag);
}

function openFilterModal() {
  const frag = document.createDocumentFragment();
  const allOpt = document.createElement('option');
  allOpt.value = '';
  allOpt.textContent = t('filterScopeAll');
  frag.appendChild(allOpt);
  for (const f of state.feeds) {
    const opt = document.createElement('option');
    opt.value = f.id;
    opt.textContent = f.title;
    frag.appendChild(opt);
  }
  els.filterScopeSelect.replaceChildren(frag);
  if (ui.view.startsWith('feed:') && feedById.has(ui.view.slice(5))) {
    els.filterScopeSelect.value = ui.view.slice(5);
  } else {
    els.filterScopeSelect.value = '';
  }
  renderFilterRulesList();
  els.filterModal.hidden = false;
  els.filterPatternInput.focus();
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
on(els.feedTree, 'click', async (e) => {
  const row = e.target.closest('.feed-row[data-feed-id]');
  if (!row) return;
  const feedId = row.dataset.feedId;
  const feed = feedById.get(feedId);
  if (!feed) return;

  const actionBtn = e.target.closest('[data-feed-action]');
  if (actionBtn) {
    const action = actionBtn.dataset.feedAction;
    if (action === 'refresh') {
      showToast(t('refreshing'));
      const res = await sendMessage({ type: 'REFRESH_FEEDS', feedId });
      if (res?.ok && (!res.errors || res.errors.length === 0)) {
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
      state.filterRules = state.filterRules.filter((r) => r.feedId !== feedId);
      rebuildIndexes();
      if (ui.selectedArticleId && !articleById.has(ui.selectedArticleId)) {
        ui.selectedArticleId = null;
        ui.renderedArticleId = null;
      }
      clearBodyCache();
      renderAll();
      await sendMessage({ type: 'DELETE_FEED', feedId });
    }
    return;
  }

  ui.view = `feed:${feedId}`;
  ui.visibleLimit = PAGE_SIZE;
  updateActiveNavSelection();
  renderArticleList();
});

// Event delegation for article list
on(els.articleList, 'click', async (e) => {
  if (e.target.closest('[data-list-action="load-more"]')) {
    ui.visibleLimit += PAGE_SIZE;
    renderArticleList();
    return;
  }
  if (e.target.closest('[data-list-action="open-filters"]')) {
    openFilterModal();
    return;
  }
  const card = e.target.closest('.article-card[data-article-id]');
  if (!card) return;
  const articleId = card.dataset.articleId;
  if (e.target.closest('[data-card-action="star"]')) {
    await toggleArticleStar(articleId);
    return;
  }
  await selectArticle(articleId);
});

document.querySelectorAll('.nav-item[data-view]').forEach((btn) => {
  on(btn, 'click', () => {
    ui.view = btn.dataset.view;
    ui.visibleLimit = PAGE_SIZE;
    updateActiveNavSelection();
    renderArticleList();
  });
});

document.querySelectorAll('.pill[data-filter]').forEach((pill) => {
  on(pill, 'click', () => {
    ui.filter = pill.dataset.filter;
    ui.visibleLimit = PAGE_SIZE;
    renderArticleList();
  });
});

on(els.timeFilterSelect, 'change', () => {
  ui.timeRange = els.timeFilterSelect.value || 'all';
  ui.visibleLimit = PAGE_SIZE;
  renderArticleList();
});

on(els.sortOrderBtn, 'click', () => {
  ui.sortOrder = ui.sortOrder === 'newest' ? 'oldest' : 'newest';
  ui.visibleLimit = PAGE_SIZE;
  updateSortButton();
  renderArticleList();
});

on(els.filterRulesBtn, 'click', openFilterModal);

on(els.filterRuleForm, 'submit', async (e) => {
  e.preventDefault();
  const pattern = els.filterPatternInput.value.trim();
  if (!pattern) return;

  const newRule = {
    id: `rule_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
    pattern,
    field: els.filterFieldSelect.value || 'all',
    feedId: els.filterScopeSelect.value || '',
    action: els.filterActionSelect.value || 'hide',
    enabled: true,
  };
  const nextRules = [newRule, ...state.filterRules];
  const applyExisting = newRule.action === 'markRead' || newRule.action === 'star';

  const res = await sendMessage({
    type: 'SAVE_FILTER_RULES',
    rules: nextRules,
    applyToExisting: applyExisting,
  });
  if (res?.ok) {
    els.filterPatternInput.value = '';
    showToast(t('filterRuleAdded'));
    if (res.articlesChanged) {
      await reloadState();
    } else {
      state.filterRules = res.filterRules;
      rebuildIndexes();
      updateFilterRuleBadge();
      updateSidebarCounts();
      renderArticleList();
      renderReaderPane(false).catch(() => {});
      renderFilterRulesList();
    }
  }
});

on(els.filterRulesList, 'click', async (e) => {
  const delBtn = e.target.closest('[data-rule-action="delete"]');
  if (!delBtn) return;
  const row = delBtn.closest('.filter-rule-item[data-rule-id]');
  if (!row) return;
  const ruleId = row.dataset.ruleId;
  const nextRules = state.filterRules.filter((r) => r.id !== ruleId);
  const res = await sendMessage({ type: 'SAVE_FILTER_RULES', rules: nextRules });
  if (res?.ok) {
    state.filterRules = res.filterRules;
    rebuildIndexes();
    updateFilterRuleBadge();
    updateSidebarCounts();
    renderArticleList();
    renderFilterRulesList();
    showToast(t('filterRuleDeleted'));
  }
});

on(els.filterRulesList, 'change', async (e) => {
  const checkbox = e.target.closest('input[data-rule-action="toggle"]');
  if (!checkbox) return;
  const row = checkbox.closest('.filter-rule-item[data-rule-id]');
  if (!row) return;
  const ruleId = row.dataset.ruleId;
  const nextRules = state.filterRules.map((r) => (
    r.id === ruleId ? { ...r, enabled: checkbox.checked } : r
  ));
  const res = await sendMessage({
    type: 'SAVE_FILTER_RULES',
    rules: nextRules,
    applyToExisting: checkbox.checked,
  });
  if (res?.ok) {
    if (res.articlesChanged) {
      await reloadState();
    } else {
      state.filterRules = res.filterRules;
      rebuildIndexes();
      updateFilterRuleBadge();
      updateSidebarCounts();
      renderArticleList();
      renderReaderPane(false).catch(() => {});
      renderFilterRulesList();
    }
  }
});

document.querySelectorAll('[data-close]').forEach((btn) => {
  on(btn, 'click', () => {
    const target = document.getElementById(btn.dataset.close);
    if (target) target.hidden = true;
  });
});

[els.feedModal, els.filterModal, els.settingsModal].forEach((modal) => {
  on(modal, 'click', (e) => {
    if (e.target === modal) modal.hidden = true;
  });
});

on(els.searchInput, 'input', () => {
  clearTimeout(searchDebounce);
  searchDebounce = setTimeout(() => {
    ui.search = els.searchInput.value;
    ui.visibleLimit = PAGE_SIZE;
    renderArticleList();
  }, 120);
});

on(els.addFeedBtn, 'click', () => openFeedModal(null));
on(els.onboardAddBtn, 'click', () => openFeedModal(null));
on(els.onboardOpmlBtn, 'click', () => els.opmlFileInput.click());

on(els.onboardStarterBtn, 'click', async () => {
  els.onboardStarterBtn.disabled = true;
  try {
    const res = await sendMessage({ type: 'LOAD_STARTER_FEEDS' });
    if (res?.ok) {
      showToast(t('opmlImportSuccess', { count: res.added }));
      await reloadState();
    }
  } finally {
    els.onboardStarterBtn.disabled = false;
  }
});

on(els.refreshAllBtn, 'click', async () => {
  els.refreshAllBtn.disabled = true;
  showToast(t('refreshing'));
  let res;
  try {
    res = await sendMessage({ type: 'REFRESH_FEEDS' });
  } finally {
    els.refreshAllBtn.disabled = false;
  }
  if (res?.ok) {
    const failed = res.errors?.length || 0;
    if (failed > 0 && res.newCount === 0 && failed === state.feeds.length) {
      showToast(t('feedFetchFailed', { error: res.errors[0].error }));
    } else if (failed > 0) {
      showToast(t('refreshPartialError', { count: res.newCount, failed }));
    } else {
      showToast(res.newCount > 0 ? t('refreshComplete', { count: res.newCount }) : t('refreshNoNew'));
    }
    await reloadState();
  } else {
    showToast(t('feedFetchFailed', { error: res?.error || 'Error' }));
  }
});

on(els.markAllReadBtn, 'click', async () => {
  const { items } = getFilteredArticlesWithStats();
  const unreadIds = [];
  for (const a of items) {
    if (!a.read) {
      a.read = true;
      unreadIds.push(a.id);
    }
  }
  if (unreadIds.length > 0) {
    updateSidebarCounts();
    renderArticleList();
    renderReaderPane(false).catch(() => {});
    await sendMessage({ type: 'MARK_ARTICLES_READ', articleIds: unreadIds });
  }
});

on(els.toggleReadBtn, 'click', async () => {
  if (ui.selectedArticleId) await toggleArticleRead(ui.selectedArticleId);
});

on(els.toggleStarBtn, 'click', async () => {
  if (ui.selectedArticleId) await toggleArticleStar(ui.selectedArticleId);
});

on(els.copyLinkBtn, 'click', async () => {
  const art = articleById.get(ui.selectedArticleId);
  if (!isSafeHttpUrl(art?.link)) return;
  try {
    await navigator.clipboard.writeText(art.link);
    showToast(t('linkCopied'));
  } catch (_) {
    // Ignore clipboard permission errors
  }
});

on(els.fontCycleBtn, 'click', async () => {
  const order = ['small', 'medium', 'large'];
  const idx = order.indexOf(state.settings.fontSize || 'medium');
  const nextSize = order[(idx + 1) % order.length];
  state.settings.fontSize = nextSize;
  applyFontSize(nextSize);
  await sendMessage({ type: 'UPDATE_SETTINGS', settings: { fontSize: nextSize } });
});

on(els.themeQuickBtn, 'click', async () => {
  const next = nextTheme(state.settings.theme);
  state.settings.theme = next;
  applyTheme(next);
  updateThemeButton();
  showToast(t('themeSwitched', { mode: t(getThemeI18nKey(next)) }));
  await sendMessage({ type: 'UPDATE_SETTINGS', settings: { theme: next } });
});

on(els.langQuickBtn, 'click', async () => {
  const nextLang = getLanguage() === 'zh_CN' ? 'en' : 'zh_CN';
  setLanguage(nextLang);
  state.settings.lang = nextLang;
  renderAll(false);
  await sendMessage({ type: 'UPDATE_SETTINGS', settings: { lang: nextLang } });
});

on(els.settingsBtn, 'click', openSettingsModal);

on(els.feedForm, 'submit', async (e) => {
  e.preventDefault();
  const editId = els.editFeedId.value;
  if (editId) {
    const feed = feedById.get(editId);
    if (feed) {
      const nextTitle = els.feedTitleInput.value.trim();
      const nextFolder = els.feedFolderInput.value.trim();
      if (nextTitle) {
        feed.title = nextTitle;
        feed.customTitle = true;
      }
      feed.folder = nextFolder;
      els.feedModal.hidden = true;
      renderSidebar();
      renderArticleList();
      renderReaderPane(false).catch(() => {});
      await sendMessage({
        type: 'UPDATE_FEED',
        feedId: editId,
        title: nextTitle,
        folder: nextFolder,
      });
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
  let res;
  try {
    res = await sendMessage({
      type: 'ADD_FEED',
      payload: {
        url,
        title: els.feedTitleInput.value.trim(),
        folder: els.feedFolderInput.value.trim(),
      },
    });
  } finally {
    els.feedSubmitBtn.disabled = false;
    els.feedSubmitBtn.textContent = t('subscribe');
  }
  if (res?.ok) {
    els.feedModal.hidden = true;
    showToast(t('feedAddedSuccess', { title: res.feed?.title || url }));
    await reloadState();
  } else if (res?.error === 'ALREADY_EXISTS') {
    showToast(t('feedAlreadyExists'));
  } else {
    showToast(t('feedFetchFailed', { error: res?.error || 'Error' }));
  }
});

on(els.saveSettingsBtn, 'click', async () => {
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

on(els.clearReadBtn, 'click', async () => {
  const res = await sendMessage({ type: 'CLEAR_READ_ARTICLES' });
  const removed = res?.ok ? (res.removed || 0) : 0;
  if (removed > 0) {
    state.articles = state.articles.filter((a) => !a.read || a.starred);
    rebuildIndexes();
    clearBodyCache();
    if (ui.selectedArticleId && !articleById.has(ui.selectedArticleId)) {
      ui.selectedArticleId = null;
      ui.renderedArticleId = null;
    }
    renderAll(false);
  }
  showToast(t('clearReadDone', { count: removed }));
});

on(els.importOpmlBtn, 'click', () => els.opmlFileInput.click());

on(els.opmlFileInput, 'change', async (e) => {
  const file = e.target.files?.[0];
  if (!file) return;
  try {
    if (file.size > MAX_OPML_BYTES) {
      showToast(t('opmlFileTooLarge'));
      return;
    }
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

on(els.exportOpmlBtn, 'click', () => {
  const xml = generateOpml(state.feeds, t('appFullName'));
  const blob = new Blob([xml], { type: 'text/xml;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `lumina-rss-${new Date().toISOString().slice(0, 10)}.opml`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
});

on(document, 'keydown', (e) => {
  if (e.ctrlKey || e.metaKey || e.altKey) return;
  const active = document.activeElement;
  if (active && (['INPUT', 'TEXTAREA', 'SELECT'].includes(active.tagName) || active.isContentEditable)) {
    if (e.key === 'Escape') active.blur();
    return;
  }
  if (!els.feedModal.hidden || !els.filterModal.hidden || !els.settingsModal.hidden) {
    if (e.key === 'Escape') {
      els.feedModal.hidden = true;
      els.filterModal.hidden = true;
      els.settingsModal.hidden = true;
    }
    return;
  }

  const key = e.key.length === 1 ? e.key.toLowerCase() : e.key;
  if (key === 'j' || key === 'ArrowDown' || key === 'k' || key === 'ArrowUp') {
    const renderedIds = Array.from(
      els.articleList.querySelectorAll('.article-card[data-article-id]'),
      (el) => el.dataset.articleId
    );
    if (renderedIds.length === 0) return;
    e.preventDefault();
    const forward = key === 'j' || key === 'ArrowDown';
    const idx = ui.selectedArticleId ? renderedIds.indexOf(ui.selectedArticleId) : -1;
    let targetIdx;
    if (idx < 0) targetIdx = forward ? 0 : renderedIds.length - 1;
    else targetIdx = forward
      ? Math.min(renderedIds.length - 1, idx + 1)
      : Math.max(0, idx - 1);
    const targetId = renderedIds[targetIdx];
    if (targetId && targetId !== ui.selectedArticleId) selectArticle(targetId).catch(() => {});
  } else if (key === 'm' && ui.selectedArticleId) {
    toggleArticleRead(ui.selectedArticleId).catch(() => {});
  } else if (key === 's' && ui.selectedArticleId) {
    toggleArticleStar(ui.selectedArticleId).catch(() => {});
  } else if (key === 'o' && ui.selectedArticleId) {
    const art = articleById.get(ui.selectedArticleId);
    if (isSafeHttpUrl(art?.link)) window.open(art.link, '_blank', 'noopener,noreferrer');
  } else if (key === 'r') {
    els.refreshAllBtn.click();
  } else if (e.key === '/') {
    e.preventDefault();
    els.searchInput.focus();
  }
});

// Handle instant article switching from Popup without reloading reader.html
extApi.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.type === 'SELECT_ARTICLE' && message.articleId) {
    (async () => {
      try {
        if (!articleById.has(message.articleId)) {
          await reloadState();
        }
        if (!articleById.has(message.articleId)) {
          sendResponse({ ok: false });
          return;
        }
        // Jump back to the unfiltered newest view so the target card is guaranteed to be rendered.
        ui.view = 'all';
        ui.filter = 'all';
        ui.timeRange = 'all';
        ui.sortOrder = 'newest';
        ui.search = '';
        ui.visibleLimit = PAGE_SIZE;
        els.searchInput.value = '';
        els.timeFilterSelect.value = 'all';
        updateSortButton();
        updateActiveNavSelection();
        renderArticleList();
        await selectArticle(message.articleId);
        sendResponse({ ok: true });
      } catch (err) {
        console.error('[Lumina RSS]', err);
        sendResponse({ ok: false });
      }
    })();
    return true;
  }
  return false;
});

extApi.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  for (const key of Object.keys(changes)) {
    if (key.startsWith(BODY_KEY_PREFIX)) {
      const id = key.slice(BODY_KEY_PREFIX.length);
      invalidateBody(id);
      if (id === ui.renderedArticleId) {
        renderReaderPane(true).catch(() => {});
      }
    }
  }
  // Always reconcile: a refresh finishing behind our own write must not be dropped.
  if (changes.feeds || changes.articles || changes.settings || changes.filterRules) {
    scheduleReloadState();
  }
});

window.addEventListener('pagehide', () => {
  if (pendingReadIds.size > 0) flushPendingReads();
});

(async () => {
  try {
    await reloadState();
    const targetArt = new URLSearchParams(window.location.search).get('article');
    if (targetArt && articleById.has(targetArt)) {
      await selectArticle(targetArt);
    }
  } catch (err) {
    console.error('[Lumina RSS]', err);
    showToast(t('genericError'));
  }
})();
