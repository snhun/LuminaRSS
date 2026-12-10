import {
  extApi,
  applyTheme,
  nextTheme,
  getThemeI18nKey,
  createToast,
  sendMessage,
  isExtensionAlive,
} from './lib/browser-api.js';
import {
  getStorageState,
  getArticleBody,
  getSettings,
  getStorageUsage,
  applyFlagsTable,
  isPinnedArticle,
  sanitizeColumnWidths,
  normalizeFeedInputUrl,
  BODY_KEY_PREFIX,
  STORAGE_DATA_KEYS,
  MAX_FEEDS,
  DEFAULT_MAX_ARTICLES_PER_FEED,
  ARTICLE_RETENTION_LIMITS,
  DEFAULT_COLUMNS,
  COLUMN_LIMITS,
} from './lib/storage.js';
import {
  buildBuiltinRuleEdit,
  compileFilterRules,
  releaseDerivedText,
  countBuiltinRuleMatches,
  getBuiltinFilterRules,
  isArticleHidden,
  matchingHideRules,
} from './lib/filters.js';
import {
  PAGE_SIZE,
  selectArticles,
  countArticles,
  listContextKey,
  buildFeedSignature,
  buildListSignature,
  highlightIdsFor,
  describeActiveFilters,
  nextArticleId,
  sectionTotal,
  describeListCount,
  fitColumnsToViewport,
  listWindow,
  MAX_RENDERED_ARTICLES,
} from './lib/view.js';
import {
  setLanguage,
  getLanguage,
  t,
  applyI18nToDOM,
  importResultMessage,
  describeFeedError,
  feedLimitMessage,
  refreshSummary,
  languageSwitchLabel,
  languageSwitchAccessibleName,
  formatRelativeTime,
  formatFullDateTime,
  formatFileSize,
} from './lib/i18n.js';
import {
  sanitizeHtml,
  isSafeHttpUrl,
  FORBIDDEN_TAGS,
  UNSAFE_ATTRIBUTES,
} from './lib/sanitizer.js';
import { parseOpml, generateOpml } from './lib/opml.js';
import { createIcon, setIcon, themeIconName, hydrateIcons } from './lib/icons.js';

const BODY_CACHE_LIMIT = 32;
// Soft ceiling on cached article HTML so a long reading session cannot pin tens of MB.
const BODY_CACHE_MAX_CHARS = 4_000_000;
const MAX_OPML_BYTES = 5 * 1024 * 1024;
const AUTO_READ_FLUSH_MS = 800;
// Bounded retry for a read-flush that hit a restarting worker (never spins on a dead context).
const READ_FLUSH_MAX_RETRIES = 2;
const RELOAD_DEBOUNCE_MS = 100;

/**
 * Enforce the link policy on the parsed tree instead of trusting the string stage.
 *
 * The regex stage already prepends `target="_blank" rel="noopener noreferrer"` to every `<a>` that
 * carries a non-fragment `href`, but it only ever sees text: a body stored by an older build, or
 * markup it rebuilds differently from the way a browser's tokenizer reads it, can still reach the
 * pane carrying `target="_self"` (a click then navigates the reader's own tab out from under the
 * article) or a `rel` that hands the opener over. This layer has the real attributes in front of
 * it, so the policy is applied here as well.
 *
 * A fragment href is a jump inside the article and gets neither: `#section` must not open a second
 * tab onto the same page, and `<a href="#x">` is common in feed bodies.
 */
function hardenAnchorElement(element) {
  const href = element.getAttribute('href');
  if (!href || href.startsWith('#')) return;
  element.setAttribute('target', '_blank');
  // Merge rather than replace: `nofollow`, `ugc` and friends are the feed's business, and
  // dropping them would change what the link tells the destination site for no security reason.
  const tokens = new Set(
    String(element.getAttribute('rel') || '').toLowerCase().split(/\s+/).filter(Boolean)
  );
  tokens.add('noopener');
  tokens.add('noreferrer');
  element.setAttribute('rel', [...tokens].join(' '));
}

/** Second sanitising stage: strip what the regex pass cannot see once the HTML is a tree. */
function scrubElement(element) {
  for (const attr of Array.from(element.attributes)) {
    const name = attr.name.toLowerCase();
    // `data-i18n*` would let feed content rewrite itself (or our chrome) on a language
    // switch; `class` would let it reuse the reader's own component styles.
    if (
      name.startsWith('on')
      || name.startsWith('data-i18n')
      || name === 'class'
      || UNSAFE_ATTRIBUTES.has(name)
    ) {
      element.removeAttribute(attr.name);
      continue;
    }
    if (name === 'href' || name === 'src' || name === 'xlink:href' || name === 'poster' || name === 'action') {
      const val = attr.value.replace(/[\u0000-\u0020]+/g, '');
      // `tel:` and `sms:` belong next to `mailto:`: the three schemes a link can carry that hand a
      // fixed address to the OS instead of executing script or loading a resource. Keeping only
      // `mailto:` here (while the regex stage allowed all three) meant the second pass stripped
      // the href off a phone number the feed's markup had spelled correctly, so it rendered as a
      // dead link with the number as its text.
      const safeHref = name === 'href'
        && (val.startsWith('#') || /^(?:mailto|tel|sms):/i.test(val));
      const safeDataImg = name === 'src' && /^data:image\/(?:png|jpeg|jpg|gif|webp|avif);base64,/i.test(val);
      if (!isSafeHttpUrl(val) && !safeHref && !safeDataImg) {
        element.removeAttribute(attr.name);
      }
    }
  }
  if (String(element.tagName || '').toLowerCase() === 'a') hardenAnchorElement(element);
}

/**
 * Walk the parsed body and remove comments, forbidden elements and unsafe attributes.
 *
 * Iterative on purpose: article HTML is untrusted, and a body nested a few thousand
 * elements deep (real feeds do this with generated markup) overflowed the call stack and
 * left the reading pane blank for that article.
 */
function scrubDomSubtree(root) {
  const stack = [root];
  while (stack.length > 0) {
    const parent = stack.pop();
    for (const node of Array.from(parent.childNodes)) {
      if (node.nodeType === Node.COMMENT_NODE) {
        node.remove();
        continue;
      }
      if (node.nodeType !== Node.ELEMENT_NODE) continue;
      if (FORBIDDEN_TAGS.has(node.tagName.toLowerCase())) {
        node.remove();
        continue;
      }
      scrubElement(node);
      stack.push(node);
    }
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
  appShell: document.getElementById('appShell'),
  resizeSidebar: document.getElementById('resizeSidebar'),
  resizeList: document.getElementById('resizeList'),
  refreshAllBtn: document.getElementById('refreshAllBtn'),
  addFeedBtn: document.getElementById('addFeedBtn'),
  countAll: document.getElementById('countAll'),
  countUnread: document.getElementById('countUnread'),
  countStarred: document.getElementById('countStarred'),
  countHidden: document.getElementById('countHidden'),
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
  listSummary: document.getElementById('listSummary'),
  listCount: document.getElementById('listCount'),
  listControls: document.getElementById('listControls'),
  controlsToggle: document.getElementById('controlsToggle'),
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
  filterBuiltinToggle: document.getElementById('filterBuiltinToggle'),
  filterBuiltinList: document.getElementById('filterBuiltinList'),
  filterBuiltinHint: document.getElementById('filterBuiltinHint'),
  filterRulesList: document.getElementById('filterRulesList'),
  filterEditBanner: document.getElementById('filterEditBanner'),
  filterEditLabel: document.getElementById('filterEditLabel'),
  filterCancelEditBtn: document.getElementById('filterCancelEditBtn'),
  filterSubmitBtn: document.getElementById('filterSubmitBtn'),
  filterResetBtn: document.getElementById('filterResetBtn'),

  settingsModal: document.getElementById('settingsModal'),
  settingFontSize: document.getElementById('settingFontSize'),
  settingShowFavicons: document.getElementById('settingShowFavicons'),
  settingContentWidth: document.getElementById('settingContentWidth'),
  settingClickAction: document.getElementById('settingClickAction'),
  settingInterval: document.getElementById('settingInterval'),
  settingMaxArticles: document.getElementById('settingMaxArticles'),
  settingAutoPrune: document.getElementById('settingAutoPrune'),
  settingOpenUnread: document.getElementById('settingOpenUnread'),
  settingAutoMarkRead: document.getElementById('settingAutoMarkRead'),
  settingNotifyNew: document.getElementById('settingNotifyNew'),
  clearReadBtn: document.getElementById('clearReadBtn'),
  feedMenu: document.getElementById('feedMenu'),
  storageSummary: document.getElementById('storageSummary'),
  saveSettingsBtn: document.getElementById('saveSettingsBtn'),

  toast: document.getElementById('toast'),
};

const showToast = createToast(els.toast, 2600);
hydrateIcons();

// Keep the input's hints in step with the clamp the save path actually applies, so the two
// cannot drift apart when the limits change.
els.settingMaxArticles.min = String(ARTICLE_RETENTION_LIMITS.min);
els.settingMaxArticles.max = String(ARTICLE_RETENTION_LIMITS.max);

// Static chrome collections are resolved once: a render pass runs on every storage change,
// and re-scanning the document for four nav buttons and three pills is pure overhead.
const navItems = Array.from(document.querySelectorAll('.nav-item[data-view]'));
const filterPills = Array.from(document.querySelectorAll('.pill[data-filter]'));
let state = { feeds: [], articles: [], settings: {}, filterRules: [] };
let feedById = new Map();
let articleById = new Map();
let compiledRules = compileFilterRules([]);
/**
 * Last counters painted by the sidebar. The list header shows the *per-section total*, which
 * has to be the same number the sidebar badge shows, so it reads them from here instead of
 * recounting with a different definition.
 */
let countsCache = null;

let ui = {
  view: 'all',          // 'all' | 'unread' | 'starred' | 'feed:<id>'
  filter: 'all',        // 'all' | 'unread' | 'starred'
  timeRange: 'all',     // 'all' | 'today' | '7d' | '30d'
  sortOrder: 'newest',  // 'newest' | 'oldest'
  search: '',
  visibleLimit: PAGE_SIZE,
  selectedArticleId: null,
  renderedArticleId: null,
  // The article kept visible in the list while it is open in the reading pane. Opening an
  // article marks it read, which would otherwise remove its own row from the unread section
  // under the reader. Cleared on a view change and when the reader pane closes.
  stickyArticleId: null,
  // `{ id, builtin }` while the rule form is editing an existing rule, null when creating.
  editingRule: null,
};

const bodyCache = new Map();
let bodyCacheChars = 0;
const pendingReadIds = new Set();
/**
 * Ids of a read batch that has been handed to the background but not acknowledged yet.
 *
 * `flushPendingReads` drains `pendingReadIds` before awaiting the write, so for the length of
 * that await the queue was empty and the overlay protected nothing: a flags write from another
 * context landing in that window flipped the article that had just been opened back to unread —
 * the badge grew and the row's dot came back, then disappeared again. They stay overlaid until
 * the write actually settles (either way: after a failure the batch is re-queued for a retry).
 */
const inflightReadIds = new Set();
/**
 * Ids currently carried by a `flushPendingReads` batch, i.e. the only ids a retry can re-queue.
 *
 * `inflightReadIds` holds two unrelated kinds of id: the ones an auto-read flush will *re-queue*
 * if the write fails, and the ones a bulk action (全部已读, 整源已读) painted optimistically and
 * will only ever roll back. Only the first kind can bring an id back after the user pressed `m`,
 * which is the single thing `explicitlyUnreadIds` exists to stop — so the guard's lifetime has to
 * be measured against *this* set, not against the shared one. Counting bulk ids there made a
 * guard un-releasable for as long as an unrelated bulk write was in flight, and no bulk handler
 * ever runs the release: the same leak, through a third door.
 */
const inflightFlushIds = new Set();
/**
 * Ids the user explicitly marked unread, so a failed auto-read batch cannot re-mark them.
 *
 * `flushPendingReads` re-queues a failed batch wholesale. Pressing `m` to undo an auto-mark used
 * to be silently overridden by that retry a few seconds later, with the overlay making the UI
 * agree with it. The guard only has to outlive that retry, so an id leaves the set as soon as its
 * own write settles — succeeded or rolled back — and the set cannot grow for the session.
 */
const explicitlyUnreadIds = new Set();
/**
 * Flag writes that are in flight: `id -> { read?, starred?, filterExempt? }`.
 *
 * A read/star toggle patches the article and the card immediately, but the write reaches the
 * store later. A full reload that takes its snapshot in between replaced `state.articles` with
 * pre-toggle rows, and because the repainted signature then matched the one already on screen,
 * the stale card survived: the row showed a star the store never had. Every overlay below is
 * dropped again as soon as the matching write settles.
 */
const optimisticFlags = new Map();
let readFlushTimer = null;
let readFlushRetries = 0;
let searchDebounce = null;
let reloadTimer = null;
let reloadInFlight = null;
let reloadDirty = false;
let renderBodyToken = 0;
let lastI18nLang = '';
let feedSignature = '';
// Two signatures, because they answer different questions and are compared against different
// things. `listStructureSignature` decides *which* cards exist; `listSignature` adds each card's
// own flags. Comparing a structure signature against the full one (as a single variable did)
// never matches, so every flag write rebuilt the whole window.
let listSignature = '';
let listStructureSignature = '';
let lastListContextKey = '';
let resizing = false;
/**
 * The pane split that is actually on screen.
 *
 * `state.settings.columnWidths` is the *stored* choice; `fitColumnsToViewport` may have shrunk
 * it for the current window, so the two differ on a narrow window. A drag or an arrow key has
 * to start from what the user can see — starting from the stored value moved a divider that was
 * not where the pointer was, and persisted a split that was never shown (the pane then jumped
 * when the window was widened again).
 */
let lastAppliedWidths = { ...DEFAULT_COLUMNS };
// feedId -> { row, right, badge, name, count } so badge/selection updates never re-query the
// sidebar, and a count update can skip a row whose number did not move.
const feedRowEls = new Map();

/**
 * Fingerprint of the *rule set* the list is painted with: the hidden view names the rule that
 * hid each card, so an edit that does not change any count still has to repaint. Bumped only
 * when the rules actually differ, so unrelated storage changes keep the signature fast path.
 */
let rulesGeneration = 0;
let rulesFingerprint = '';

function rulesSignature(compiled) {
  return compiled.all
    .map((rule) => `${rule.id}:${rule.action}:${rule.field}:${rule.feedId}:${rule.pattern}`)
    .join('\u0001');
}

function rebuildIndexes() {
  feedById = new Map(state.feeds.map((f) => [f.id, f]));
  articleById = new Map(state.articles.map((a) => [a.id, a]));
  const nextRules = compileFilterRules(state.filterRules, state.settings);
  const nextFingerprint = rulesSignature(nextRules);
  if (nextFingerprint !== rulesFingerprint) {
    rulesFingerprint = nextFingerprint;
    rulesGeneration += 1;
  }
  compiledRules = nextRules;
  // The counters depend on both, and a reload may not be followed by a sidebar paint.
  countsCache = null;
  if (ui.view.startsWith('feed:') && !feedById.has(ui.view.slice(5))) {
    ui.view = 'all';
  }
  if (ui.selectedArticleId) {
    const sel = articleById.get(ui.selectedArticleId);
    // "Not in the current view" and "hidden" are two different things: everything listed in
    // the 被过滤 view is hidden by definition, so that guard must not apply there or reading a
    // filtered article closed the pane as soon as its read flag was written.
    const listedHere = sel
      ? (ui.view === 'hidden' ? isArticleHidden(sel, compiledRules) : !isArticleHidden(sel, compiledRules))
      : false;
    // A row that is only *momentarily* out of place keeps the pane.
    //
    // `setFilterExempt()` is the case this exists for: pressing 保留 in the 被过滤 view makes the
    // article non-hidden, so it is no longer part of that list — and this guard used to clear the
    // selection, which emptied the reading pane on the very article the user was reading while
    // the toast said "已保留这篇". The article still exists, and the next view change drops it
    // naturally, so only a genuinely missing article closes the pane here.
    if (!sel) {
      ui.selectedArticleId = null;
      ui.renderedArticleId = null;
    }
  }
}

function updateThemeButton() {
  const mode = state.settings.theme || 'system';
  setIcon(els.themeQuickBtn, themeIconName(mode));
  setLabel(els.themeQuickBtn, `${t('themeLabel')}: ${t(getThemeI18nKey(mode))}`);
}

function updateSortButton() {
  const isNewest = ui.sortOrder === 'newest';
  const label = isNewest ? t('sortNewest') : t('sortOldest');
  setIcon(els.sortOrderIcon, isNewest ? 'arrowDown' : 'arrowUp');
  els.sortOrderLabel.textContent = label;
  setLabel(els.sortOrderBtn, label);
}

/**
 * Badge on the rules button: how many rules are in force right now.
 *
 * The built-in pack is on out of the box, so a brand-new install already shows a number here.
 * The tooltip spells out the split — a bare "3" next to a button labelled "filter rules" reads
 * like three rules the user made, and there are none.
 */
function updateFilterRuleBadge() {
  const activeCount = compiledRules.all.length;
  const builtinCount = compiledRules.all.filter((rule) => rule.builtin).length;
  els.filterRuleCount.textContent = String(activeCount);
  els.filterRuleCount.hidden = activeCount === 0;
  setLabel(
    els.filterRulesBtn,
    activeCount === 0
      ? t('filterRules')
      : t('filterRuleCountHint', { total: activeCount, builtin: builtinCount })
  );
}

function applyFontSize(size) {
  els.articleReader.classList.remove('font-small', 'font-medium', 'font-large');
  els.articleReader.classList.add(`font-${size || 'medium'}`);
}

/** Article column width inside the reading pane (settings → 正文宽度). */
function applyContentWidth(width) {
  const next = width === 'narrow' || width === 'wide' ? width : 'medium';
  els.articleReader.classList.remove('width-narrow', 'width-medium', 'width-wide');
  els.articleReader.classList.add(`width-${next}`);
}

/** Second-pane filter rows are collapsed by default and remember the choice. */
function applyListCollapsed(collapsed) {
  const isCollapsed = collapsed !== false;
  els.listControls.hidden = isCollapsed;
  els.controlsToggle.classList.toggle('is-collapsed', isCollapsed);
  els.controlsToggle.setAttribute('aria-expanded', String(!isCollapsed));
  updateListSummary();
}

function updateListSummary() {
  if (!els.listSummary) return;
  const collapsed = state.settings.listCollapsed !== false;
  const parts = describeActiveFilters(ui);
  if (!collapsed || parts.length === 0) {
    els.listSummary.hidden = true;
    els.listSummary.textContent = '';
    return;
  }
  els.listSummary.textContent = parts.join(' · ');
  els.listSummary.hidden = false;
}

function setListCollapsed(collapsed) {
  const next = collapsed !== false;
  state.settings.listCollapsed = next;
  applyListCollapsed(next); // synchronous, so callers can focus right after
  return persistPreference({ listCollapsed: next });
}

function clampNumber(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

/** Fit the stored split to the current window (display only; see `fitColumnsToViewport`). */
function fitToViewport(widths) {
  return fitColumnsToViewport(widths, window.innerWidth || 1280, COLUMN_LIMITS);
}

/** Paint the split (view only). */
/**
 * True while the stylesheet owns the column template, i.e. the two dividers are inert.
 *
 * Below 900px `reader.css` replaces `grid-template-columns` with a fluid template that does not
 * read `--sidebar-w`/`--list-w`, so a drag or an arrow key cannot move anything on screen. The
 * handles were still live (cursor, role, tabindex, tooltip) and — worse — a drag still called
 * `persistColumnWidths`, writing a split the user never saw; widening the window later restored
 * it. This keeps the JS and the stylesheet agreeing about who owns the layout.
 */
function columnsAreFluid() {
  try {
    return window.matchMedia('(max-width: 900px)').matches;
  } catch (_) {
    return false;
  }
}

function applyColumnWidths(raw) {
  const widths = fitToViewport(sanitizeColumnWidths(raw));
  // Remember the painted split: drag and keyboard steps are relative to what is on screen.
  lastAppliedWidths = { ...widths };
  els.appShell.style.setProperty('--sidebar-w', `${widths.sidebar}px`);
  els.appShell.style.setProperty('--list-w', `${widths.list}px`);
  // Announced value for the two `role="separator"` handles; min/max are attached once in
  // setupResizers() from the same limits the drag and keyboard paths clamp to.
  els.resizeSidebar?.setAttribute('aria-valuenow', String(widths.sidebar));
  els.resizeList?.setAttribute('aria-valuenow', String(widths.list));
  // A window too narrow for the drag floors squeezes a pane below its minimum, and `aria-valuenow`
  // must stay inside `[aria-valuemin, aria-valuemax]`: report the floor that is actually in force.
  els.resizeSidebar?.setAttribute('aria-valuemin', String(Math.min(COLUMN_LIMITS.sidebar.min, widths.sidebar)));
  els.resizeList?.setAttribute('aria-valuemin', String(Math.min(COLUMN_LIMITS.list.min, widths.list)));
  // Below this the wordmark would be a few pixels wide in English; drop it so the header
  // actions keep their full width on one line.
  //
  // The threshold is on the *fitted* widths, which are the ones this function paints — but below
  // 900px the stylesheet owns the template and renders the sidebar at 0.55fr of the window
  // (~150px between 880 and 900) while the fitted number is still 250–260. The class was
  // therefore off exactly where the sidebar is narrowest, and the header's actions clipped. When
  // the stylesheet is in charge the sidebar is narrow by construction, so say so.
  els.appShell.classList.toggle('narrow-sidebar', columnsAreFluid() || widths.sidebar < 240);
  return widths;
}

/** Persist the split the user actually chose. */
function persistColumnWidths(raw) {
  // Below 900px the template is fluid, so a "chosen" split would be one the user never saw.
  if (columnsAreFluid()) return;
  const widths = sanitizeColumnWidths(raw);
  state.settings.columnWidths = widths;
  applyColumnWidths(widths);
  sendMessage({ type: 'UPDATE_SETTINGS', settings: { columnWidths: widths } }).catch(() => {});
}

/** Drag-to-resize for the two pane dividers (pointer + keyboard + double-click reset). */
function setupResizers() {
  for (const handle of [els.resizeSidebar, els.resizeList]) {
    if (!handle) continue;
    const key = handle.dataset.resize === 'list' ? 'list' : 'sidebar';
    handle.setAttribute('aria-valuemin', String(COLUMN_LIMITS[key].min));
    handle.setAttribute('aria-valuemax', String(COLUMN_LIMITS[key].max));
    let pointerId = null;
    let startX = 0;
    let startWidths = null;
    let dragWidths = null;

    const stopDrag = () => {
      // Idempotent, and it cleans up after a release that never reached this handle: the
      // `is-active` class is the evidence that a drag is still considered live, so a stale
      // `resizing === true` cannot outlive the gesture. That flag gates every later width
      // re-apply (render passes and the window-resize handler), so leaving it set froze the
      // layout for the rest of the session — a narrow window never got its reading column back.
      if (pointerId === null && !handle.classList.contains('is-active')) return;
      pointerId = null;
      resizing = false;
      handle.classList.remove('is-active');
      // Persist only a real move: a click on the divider (or a drag that ended where it started)
      // must not rewrite the stored split, which is what made a narrowly-fitted pane disagree
      // with the value the next window size would restore.
      const moved = dragWidths && startWidths
        && (dragWidths.sidebar !== startWidths.sidebar || dragWidths.list !== startWidths.list);
      // Persist only a move that survived the viewport fit — see the keydown handler below for
      // why an un-painted value must never reach the store.
      if (moved) {
        const fitted = fitToViewport(sanitizeColumnWidths(dragWidths));
        const painted = fitted.sidebar === dragWidths.sidebar && fitted.list === dragWidths.list;
        if (painted) persistColumnWidths(dragWidths);
      }
      dragWidths = null;
      startWidths = null;
    };

    on(handle, 'pointerdown', (event) => {
      if (event.button !== 0) return;
      event.preventDefault();
      pointerId = event.pointerId;
      startX = event.clientX;
      // What is painted, not what is stored: see `lastAppliedWidths`.
      startWidths = { ...lastAppliedWidths };
      dragWidths = null;
      resizing = true;
      handle.classList.add('is-active');
      try {
        handle.setPointerCapture?.(event.pointerId);
      } catch (_) {
        // Pointer already released (fast tap): dragging simply will not start. The window-level
        // listeners below are what still guarantee that `resizing` gets cleared again.
      }
    });

    on(handle, 'pointermove', (event) => {
      if (pointerId === null || !startWidths) return;
      const next = { ...startWidths };
      next[key] = clampNumber(
        startWidths[key] + (event.clientX - startX),
        COLUMN_LIMITS[key].min,
        COLUMN_LIMITS[key].max
      );
      dragWidths = next;
      applyColumnWidths(next);
    });

    on(handle, 'pointerup', stopDrag);
    on(handle, 'pointercancel', stopDrag);
    // The pointer can be released (or the capture lost) without the event ever reaching this
    // handle — the pointer left the window, the browser cancelled the gesture, or the capture
    // was refused above. `lostpointercapture` fires exactly in those cases, and the window
    // listeners cover the rest, so `resizing` cannot be stranded at `true`.
    on(handle, 'lostpointercapture', stopDrag);
    window.addEventListener('pointerup', stopDrag);
    window.addEventListener('pointercancel', stopDrag);
    window.addEventListener('blur', stopDrag);

    // Pending keyboard width: repeats must build on the value that is on screen, not on the
    // last *persisted* one (which lags by the debounce), or holding an arrow key moved the
    // divider exactly one step.
    let keyWidths = null;
    let keyTimer = null;

    on(handle, 'dblclick', () => {
      clearTimeout(keyTimer);
      keyWidths = null;
      persistColumnWidths({ ...DEFAULT_COLUMNS });
    });

    on(handle, 'keydown', (event) => {
      if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
      event.preventDefault();
      const step = event.shiftKey ? 40 : 16;
      // Same rule as the drag: repeats build on the pending value, a fresh press starts from
      // the split that is actually on screen.
      const base = keyWidths || lastAppliedWidths;
      const next = { ...base };
      next[key] = clampNumber(
        next[key] + (event.key === 'ArrowRight' ? step : -step),
        COLUMN_LIMITS[key].min,
        COLUMN_LIMITS[key].max
      );
      // Already at the floor/ceiling: nothing moved, so there is nothing to persist either.
      if (next.sidebar === base.sidebar && next.list === base.list) return;
      // Apply instantly, persist once the key repeat settles.
      //
      // Only what was actually *painted* may be persisted. On a narrow window
      // `fitColumnsToViewport` squeezes both panes below their drag floors for display, so a
      // press moved nothing on screen — yet `persistColumnWidths(next)` clamped the un-painted
      // value to both floors and saved it: ArrowRight on a 700px window rewrote a stored
      // {260,340} to {200,260}, making the sidebar 60px narrower and dragging the untouched list
      // down to its minimum, permanently (the documented rule is that a narrow window affects
      // display only, and widening restores the stored split).
      const applied = applyColumnWidths(next);
      keyWidths = applied;
      clearTimeout(keyTimer);
      keyTimer = setTimeout(() => {
        keyWidths = null;
        if (applied.sidebar !== next.sidebar || applied.list !== next.list) return;
        persistColumnWidths(applied);
      }, 400);
    });
  }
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
      showToast(isExtensionAlive() ? t('genericError') : t('contextInvalidated'));
    }
  });
}

/** Title + accessible name for an icon-only button. */
function setLabel(el, text) {
  el.title = text;
  el.setAttribute('aria-label', text);
}

function applyI18nIfNeeded() {
  const lang = getLanguage();
  if (lang === lastI18nLang) return;
  lastI18nLang = lang;
  applyI18nToDOM();
  updateFilterFormMode();
  // Three surfaces are built by JS rather than carrying `data-i18n`, so `applyI18nToDOM` cannot
  // reach them: the rule form's feed-scope options, the settings panel's storage summary, and the
  // injected "every N minutes" `<option>` a non-standard refresh interval needs. All are
  // idempotent, and all stayed in the previous language across a switch (reachable from the popup,
  // or from a second reader tab) while the rest of the page changed.
  renderFilterScopeOptions();
  // 注入的「每 N 分钟」选项也要重标注，**不管对话框开没开**。
  //
  // 旧代码把重标注包在 `if (settingsModal && !settingsModal.hidden)` 里，于是对话框关着时
  // 切语言，那个 option 的文案就留在旧语言里：实测 zh 打开对话框看到 `每 45 分钟` → 切 EN
  // （对话框关着）→ 重开仍是 `每 45 分钟`，选项列表 `["Manual only", …, "每 45 分钟"]`。
  // 选项的 `value` 是用户当前的选择，重写 `textContent` 不会动它，所以这里可以无条件跑；
  // `syncIntervalOptions()` 只在该选项不存在时插入，不负责改已有选项的文案。
  for (const opt of Array.from(els.settingInterval.options)) {
    if (opt.dataset.custom === '1') {
      opt.textContent = t('intervalCustom', { n: Number(opt.value) });
    }
  }
  if (els.settingsModal && !els.settingsModal.hidden) {
    updateStorageSummary();
  }
  // Same reason as `updateFilterFormMode`: the modal's title and submit label are written by
  // JS to describe the current mode, and `applyI18nToDOM` would flatten them back to the
  // "add" wording while the dialog is editing an existing subscription.
  updateFeedFormMode();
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
  // A new batch gets a new retry budget: leaving the exhausted counter at its ceiling made
  // every later batch single-shot after one transient failure.
  readFlushRetries = 0;
  readFlushTimer = setTimeout(() => { flushPendingReads(); }, AUTO_READ_FLUSH_MS);
}

/**
 * Drop guards that nothing can re-queue any more.
 *
 * A guard's whole purpose is to stop a *failed* `flushPendingReads` batch from re-marking an
 * article the user explicitly marked unread, so its lifetime has to be tied to "a flush could
 * still carry this id". Testing the collections from inside `toggleArticleRead` is not enough:
 * that call removes its own id from `inflightReadIds` *before* asking, so one *other* batch in
 * flight makes it refuse — and when that batch then settles, its own branch only deletes its own
 * ids and the guard is left behind with no timer and no queue to ever clear it. From then on the
 * article's auto-read is single-shot: one transient failure, the re-queue loop skips the id, the
 * next flush finds an empty queue and returns silently, and the card says read while the store
 * says unread. Every settling branch of `flushPendingReads` therefore ends with this call.
 *
 * The test is on `inflightFlushIds` rather than `inflightReadIds`: only a flush batch re-queues
 * anything, and a bulk batch (全部已读 / 整源已读) has no release point of its own.
 */
function releaseStaleGuards() {
  if (readFlushTimer || pendingReadIds.size > 0 || inflightFlushIds.size > 0) return;
  explicitlyUnreadIds.clear();
}

async function flushPendingReads() {
  if (readFlushTimer) {
    clearTimeout(readFlushTimer);
    readFlushTimer = null;
  }
  if (pendingReadIds.size === 0) {
    // 队列空 = 再没有任何批次能把 id 重新入队，`explicitlyUnreadIds` 里的守卫已经无意义，
    // 必须在早退前释放。否则「打开文章 → 800 ms 内按 m 撤销」这条最自然的路径会永久泄漏：
    // `toggleArticleRead` 把 id 从 `pendingReadIds` 删掉（队列因此为空），`readFlushTimer`
    // 还在所以它的 `releaseGuardIfIdle` 不释放；800 ms 后这里清掉 timer，而旧代码在清空
    // timer 之后**没有任何地方**再调 `releaseGuardIfIdle`，守卫就留在了集合里。之后该 id
    // 重新入队时被 `if (!explicitlyUnreadIds.has(id)) pendingReadIds.add(id)` 挡掉，一次
    // 瞬时失败后再也不重试 → `pendingReadIds` 为空 → 走到 `READ_FLUSH_MAX_RETRIES` 放弃
    // 分支，只弹 toast 不写库：卡片显示已读、库里仍是未读（实测原版 `explicit ['a6']`、
    // MARK 只尝试 1 次；修复后 `[]`、尝试 2 次并成功）。
    //
    // 有别的 flush 批次在飞时不能整片清空：那些 id 正是那个批次的保护对象，清掉它们会让在飞
    // 批次落地后把用户刚按的 `m` 覆盖回已读。按 id 精确释放——只丢既不在队列、也不在飞的那
    // 些，它们已经没有任何批次能再入队了。
    //
    // 判据是 `inflightFlushIds` 而不是 `inflightReadIds`：只有 flush 批次会重入队，批量已读
    // （全部已读 / 整源已读）只会回滚，而它们自己的 `finally` 不会调本函数——按共用的集合判，
    // 一个无关的批量写就能把守卫锁死（实测第三条泄漏路径）。
    if (inflightFlushIds.size === 0) {
      explicitlyUnreadIds.clear();
    } else {
      for (const id of explicitlyUnreadIds) {
        if (!pendingReadIds.has(id) && !inflightFlushIds.has(id)) explicitlyUnreadIds.delete(id);
      }
    }
    return;
  }
  const ids = [...pendingReadIds];
  pendingReadIds.clear();
  for (const id of ids) {
    inflightReadIds.add(id);
    inflightFlushIds.add(id);
  }
  let res;
  try {
    res = await sendMessage({ type: 'MARK_ARTICLES_READ', articleIds: ids });
  } finally {
    // Settled one way or the other: a failed batch is re-queued below, a successful one is in
    // the store, so the overlay must let go of these ids now.
    for (const id of ids) {
      inflightReadIds.delete(id);
      inflightFlushIds.delete(id);
    }
  }
  if (res?.ok) {
    readFlushRetries = 0;
    // The batch is settled: the ids it carried no longer need protecting from a retry.
    for (const id of ids) explicitlyUnreadIds.delete(id);
    // …but a guard left behind by *another* id's toggle while this batch was in flight has just
    // lost the last thing that could have cleared it: `toggleArticleRead`'s own release refused
    // (this batch was in flight), and this success branch used to delete only its own ids. With
    // no timer armed and an empty queue, nothing would ever run `flushPendingReads` again, so the
    // guard stayed for the session and made that article's next auto-read single-shot.
    releaseStaleGuards();
    return;
  }
  // The worker may be restarting: keep the optimistic marks and retry on the flush timer
  // instead of dropping them until the next article is opened. The retry count is bounded
  // so a dead extension context does not spin forever.
  for (const id of ids) {
    if (!explicitlyUnreadIds.has(id)) pendingReadIds.add(id);
  }
  if (readFlushRetries >= READ_FLUSH_MAX_RETRIES) {
    // Giving up silently left the sidebar claiming "0 unread" while the stored flags — and
    // the toolbar badge the background computes from them — still said otherwise.
    // Only *this* batch is abandoned: ids queued while it was in flight (the user opened
    // another article during the await) were never sent and must survive, or they would stay
    // unread in the store while the UI keeps showing them as read.
    for (const id of ids) pendingReadIds.delete(id);
    for (const id of ids) explicitlyUnreadIds.delete(id);
    readFlushRetries = 0;
    // Resync, like every other refused write.
    //
    // This branch used to toast and return, leaving the cards painted "read", the sidebar badge
    // excluding them and the toolbar badge (computed from the store) still counting them unread —
    // the same same-screen contradiction the flags-echo path treats as a bug. `reportWriteFailure`
    // already carries the right wording for a dead context and reloads the store otherwise; the
    // specific "the batch was dropped" line is kept by choosing it first.
    showToast(isExtensionAlive() ? t('readFlushFailed') : t('contextInvalidated'));
    if (isExtensionAlive()) {
      try {
        await reloadState();
      } catch (_) {
        // The toast above already said it; a failing read means the page is unusable anyway.
      }
    }
    // Same reason as the success branch: this batch is done, so any guard it was holding up for
    // an id that nothing else can re-queue has to go now — nothing after this return will run.
    releaseStaleGuards();
    return;
  }
  readFlushRetries += 1;
  if (!readFlushTimer) {
    readFlushTimer = setTimeout(() => { flushPendingReads(); }, AUTO_READ_FLUSH_MS * 3);
  }
}

/** Is a filter pill, a time range or a search narrowing the list right now? */
function queryNarrowsList() {
  return ui.filter !== 'all'
    || ui.timeRange !== 'all'
    || String(ui.search || '').trim() !== '';
}

/**
 * Drop the per-article search haystack when nothing needs it any more.
 *
 * The first keystroke in the search box materialises a folded title+excerpt+author string for
 * every row (~830 B at 20 000 rows, measured 18–30 MB) and caches it on the article object, which
 * the reader holds until the next full reload — indefinitely with `refreshInterval: 0`. Clearing
 * the box has to return that memory, or a single search pins it for the life of the tab.
 *
 * Only the `input` handler used to do this. The two *other* ways a query can be emptied — the Esc
 * key and `jumpToArticle()`'s reset — left the haystack in place, so "type a search, press Esc"
 * (the most natural way to leave a search) reclaimed nothing.
 *
 * Only when nothing else needs it: an `all`-scope substring rule reads the same haystack on every
 * render, so releasing it there would just rebuild it immediately.
 */
function maybeReleaseDerivedText() {
  if (String(ui.search || '').trim() !== '') return;
  const stillNeeded = compiledRules.all.some(
    (rule) => rule.field === 'all' && rule.matcher && rule.matcher.type === 'substring'
  );
  if (!stillNeeded) releaseDerivedText();
}

/** What the second pane says when the current query produced no rows. */
function emptyListMessage() {
  // One guard in front of both view-specific messages, because both of them make a claim about
  // the *view* ("nothing is being filtered here", "everything is read") and that claim is only
  // true while the list shows the whole view. A search, a time range or the 收藏 pill narrows it,
  // so a list that is empty because of the query has to say so — otherwise the message
  // contradicts the `0 / 3` printed right next to it in `#listCount`.
  //
  // The 被过滤 branch had no such guard (the unread one did), so searching a word no hidden
  // article contains showed "当前范围内没有被过滤的文章" beside a count of `0 / 3`. Merging the two
  // into one front check means a third view cannot be added later and have its guard forgotten:
  // it either joins this block or falls through to `emptyArticleList`.
  if (!queryNarrowsList()) {
    if (ui.view === 'hidden') return t('hiddenEmptyList');
    if (ui.view === 'unread') return t('emptyUnreadList');
  }
  return t('emptyArticleList');
}

/** Filter the article list for the current view; thin wrapper over the pure helper. */
function getFilteredArticlesWithStats() {
  return selectArticles(state.articles, ui, compiledRules);
}

function computeCounts() {
  countsCache = countArticles(state.articles, compiledRules);
  return countsCache;
}

/** Counters for a caller that only paints (the sidebar already refreshed them this pass). */
function currentCounts() {
  return countsCache || computeCounts();
}

function applyFeedBadges(unreadByFeed) {
  for (const [feedId, entry] of feedRowEls) {
    const fUnread = unreadByFeed.get(feedId) || 0;
    // This runs on every read toggle and on every `j`/`k` with auto-mark-read, over every
    // feed. The badge, the row's accessible name and its tooltip are all derived from the
    // number, so a row whose number did not move has nothing to repaint — and rebuilding
    // `feedTooltip()` per feed per keypress (relative-time formatting plus several lookups)
    // was the bulk of the cost. `renderSidebar` rebuilds the rows themselves, with a fresh
    // label, whenever anything else about the feed changes.
    if (entry.count === fUnread) continue;
    entry.count = fUnread;
    let { badge } = entry;
    if (fUnread > 0) {
      if (!badge) {
        badge = document.createElement('span');
        badge.className = 'badge';
        entry.right.prepend(badge);
        entry.badge = badge;
      }
      badge.textContent = String(fUnread);
    } else if (badge) {
      badge.remove();
      entry.badge = null;
    }
    // The badge is part of the row's accessible name, so an O(1) count update also refreshes
    // the label (and the tooltip that explains the number).
    const feed = feedById.get(feedId);
    if (feed) {
      entry.row.setAttribute('aria-label', feedRowLabel(feed, fUnread));
      if (entry.name) entry.name.title = feedTooltip(feed, fUnread);
    }
  }
}

/**
 * O(1) incremental count update on the existing sidebar DOM.
 */
function updateSidebarCounts(stats = null) {
  const counts = stats || computeCounts();
  countsCache = counts;
  els.countAll.textContent = String(counts.visibleTotal);
  els.countUnread.textContent = String(counts.unreadCount);
  els.countStarred.textContent = String(counts.starredCount);
  els.countHidden.textContent = String(counts.hiddenCount || 0);
  applyFeedBadges(counts.unreadByFeed);
}

/** Switch the second pane's view (also used by the "hidden by rules" notice). */
function setView(view) {
  ui.view = view;
  ui.visibleLimit = PAGE_SIZE;
  // A section change is the moment the "still reading it" exception ends: the user asked for a
  // different list, so an article that no longer belongs to it must go (that is the whole point
  // of switching). The reading pane keeps showing it; only its row is dropped.
  ui.stickyArticleId = null;
  updateActiveNavSelection();
  renderArticleList();
}

/**
 * The tab title follows the open article. Rendering it synchronously (instead of waiting
 * for the async reading-pane pass) is what keeps a re-render from flashing the app name.
 */
function syncDocumentTitle() {
  const art = articleById.get(ui.selectedArticleId);
  document.title = art && art.title ? `${art.title} · ${t('appName')}` : t('appFullName');
}

function updateActiveNavSelection() {
  for (const btn of navItems) {
    const active = btn.dataset.view === ui.view;
    btn.classList.toggle('active', active);
    // The highlight is the only visual cue, so the selection is also exposed to assistive
    // technology instead of being a colour a screen reader cannot report.
    btn.setAttribute('aria-current', active ? 'true' : 'false');
  }
  for (const [feedId, entry] of feedRowEls) {
    const active = `feed:${feedId}` === ui.view;
    entry.row.classList.toggle('active', active);
    entry.row.setAttribute('aria-current', active ? 'true' : 'false');
  }
}

/**
 * Row tooltip: address, last successful refresh and the last failure. Kept as a function of
 * the feed record so the hover handler can rebuild it without repainting the sidebar.
 */
function feedTooltip(feed, unreadCount = 0) {
  if (!feed) return '';
  const count = Number(unreadCount) || 0;
  return [
    feed.title,
    feed.url,
    // The row's badge is the unread count while the list header counts the whole section, so
    // the tooltip spells the badge out instead of leaving two different numbers unexplained.
    count > 0 ? t('feedRowUnread', { n: count }) : '',
    feed.lastFetched ? t('feedLastFetched', { time: formatRelativeTime(feed.lastFetched) }) : '',
    feed.lastError ? describeFeedError(feed.lastError) : '',
  ].filter(Boolean).join('\n');
}

/**
 * Accessible name of a sidebar row: the feed, how much of it is unread, and any standing error.
 * Without it the row's name is just the concatenated texts ("A 订阅源 3"), which does not say
 * what the 3 counts.
 */
function feedRowLabel(feed, unreadCount) {
  if (!feed) return '';
  const count = Number(unreadCount) || 0;
  const parts = [feed.title || ''];
  if (count > 0) parts.push(t('feedRowUnread', { n: count }));
  if (feed.lastError) parts.push(describeFeedError(feed.lastError));
  return parts.filter(Boolean).join(' · ');
}

/**
 * Accessible name of an article card: title, its source, and its state.
 *
 * Without it the row's name is just the concatenated text ("标题 订阅源 3 分钟前"), which does
 * not say which part is the title or whether the article is unread — the same problem
 * `feedRowLabel` solves for the sidebar.
 */
function articleCardLabel(art) {
  if (!art) return '';
  const parts = [art.title || ''];
  const feed = feedById.get(art.feedId);
  if (feed?.title) parts.push(feed.title);
  else parts.push(t('unknownFeed'));
  if (!art.read) parts.push(t('filterUnread'));
  if (art.starred) parts.push(t('starredArticles'));
  if (art.filterExempt) parts.push(t('cardExempt'));
  return parts.filter(Boolean).join(' · ');
}

/**
 * Re-derive one rendered card's accessible name from its article record.
 *
 * Read/star toggles patch the card in place (that is what keeps a toggle from rebuilding the
 * whole list), but the name is built once by `buildArticleCard`. Without this the name kept
 * announcing "未读" for an article that had just been read — a screen-reader user got exactly
 * the opposite of the truth — and starring never added 我的收藏.
 */
function refreshCardLabel(articleId) {
  const art = articleById.get(articleId);
  if (!art) return;
  const card = els.articleList.querySelector(`[data-article-id="${CSS.escape(articleId)}"]`);
  if (!card) return;
  card.setAttribute('aria-label', articleCardLabel(art));
}

function createFeedFavicon(feed) {
  const img = document.createElement('img');
  img.className = 'feed-favicon';
  // `getFaviconUrl()` only ever stores http(s), but the record comes from storage: a corrupt or
  // hand-edited icon must not become an arbitrary URL in the chrome.
  img.src = isSafeHttpUrl(feed.icon) ? feed.icon : 'icons/icon16.png';
  img.alt = '';
  img.loading = 'lazy';
  img.decoding = 'async';
  img.referrerPolicy = 'no-referrer';
  img.addEventListener('error', () => {
    if (!img.src.endsWith('icons/icon16.png')) img.src = 'icons/icon16.png';
  }, { once: true });
  return img;
}

/**
 * One sidebar row. Kept separate so a single malformed feed cannot abort the whole
 * sidebar (which would leave the article list empty and every click erroring).
 */
function buildFeedRow(feed, unreadCount) {
  const row = document.createElement('div');
  const viewKey = `feed:${feed.id}`;
  row.className = `feed-row${ui.view === viewKey ? ' active' : ''}`;
  row.dataset.feedId = feed.id;

  const main = document.createElement('div');
  main.className = 'feed-main';

  const name = document.createElement('span');
  name.className = 'feed-name';
  name.textContent = feed.title;
  name.title = feedTooltip(feed, unreadCount);

  // The icon is the "refresh this feed" affordance (the per-row buttons moved to a
  // right-click menu, so nothing in the row competes with selecting the feed any more).
  // A real `<button>`: the row itself is a button-like control that opens the feed, so a plain
  // span here was pointer-only — a keyboard user could reach "refresh this feed" only through
  // the context menu (Shift+F10 → 刷新此订阅源), which is not a discoverable control.
  const iconBtn = document.createElement('button');
  iconBtn.type = 'button';
  iconBtn.className = 'feed-icon-btn';
  iconBtn.dataset.feedRefresh = feed.id;
  setLabel(iconBtn, t('refreshFeedHint'));
  // Neutral glyph instead of a favicon when the user turned icons off.
  iconBtn.appendChild(
    state.settings.showFavicons === false
      ? createIcon('rss', 'feed-favicon-fallback')
      : createFeedFavicon(feed)
  );
  main.append(iconBtn, name);
  if (feed.lastError) {
    // Consecutive failures turn the marker into a counter; three or more also escalate
    // the colour so a permanently broken feed is obvious in the sidebar. The stored error
    // is an internal token ("HTTP 404"), so it is localised for display only — the record
    // keeps the raw value that `describeFeedError()` understands.
    const streak = Number(feed.failCount) || 0;
    const message = describeFeedError(feed.lastError);
    const errDot = document.createElement('span');
    errDot.className = `feed-error-dot${streak >= 3 ? ' is-persistent' : ''}`;
    errDot.textContent = streak >= 2 ? String(streak) : '!';
    setLabel(errDot, streak >= 2 ? `${message} · ${t('feedFailStreak', { n: streak })}` : message);
    main.appendChild(errDot);
  }

  const right = document.createElement('div');
  right.className = 'feed-right';

  let badgeEl = null;
  if (unreadCount > 0) {
    badgeEl = document.createElement('span');
    badgeEl.className = 'badge';
    badgeEl.textContent = String(unreadCount);
    right.appendChild(badgeEl);
  }

  row.append(main, right);
  // Keyboard users reach the same menu with Shift+F10 / the context-menu key.
  row.tabIndex = 0;
  row.setAttribute('role', 'button');
  // Activation opens the feed; the menu is a secondary path, so this is a shortcut hint
  // rather than aria-haspopup (which would claim Enter opens a menu).
  row.setAttribute('aria-keyshortcuts', 'Shift+F10');
  row.setAttribute('aria-label', feedRowLabel(feed, unreadCount));
  feedRowEls.set(feed.id, { row, right, badge: badgeEl, name, count: unreadCount });
  return row;
}

function renderSidebar() {
  const counts = computeCounts();
  updateSidebarCounts(counts);
  updateActiveNavSelection();

  const signature = buildFeedSignature(
    state.feeds,
    getLanguage(),
    state.settings.showFavicons !== false
  );
  if (signature === feedSignature) return;
  feedSignature = signature;
  // Capture the focus *before* closing the menu: when the menu owns the focus the active
  // element is a menu item, not the row, so `activeElement` alone cannot say which row to put
  // focus back on — `feedMenuFeedId` is the row the menu was opened from.
  const active = document.activeElement;
  const focusedFeedId = feedMenuFeedId || (active && active.closest
    ? (active.closest('.feed-row[data-feed-id]')?.dataset.feedId || '')
    : '');
  // …and which control *inside* that row had it.
  //
  // The row's refresh affordance is a real `<button>`, and a successful refresh always moves
  // `lastFetched` — which is part of the sidebar signature — so the row is replaced while that
  // button has the focus. Restoring the row instead put the focus on the feed, and the Enter a
  // keyboard user pressed next then opened the feed view instead of refreshing again. The
  // attribute value is the feed id, so one comparison is enough.
  const focusedRefreshFeedId = !feedMenuFeedId && active && active.closest
    ? (active.closest('[data-feed-refresh]')?.dataset.feedRefresh || '')
    : '';
  // The rows are about to be replaced; a menu anchored to one of them would be orphaned.
  closeFeedMenu(true);

  const { unreadByFeed } = counts;
  feedRowEls.clear();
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
      try {
        groupEl.appendChild(buildFeedRow(feed, unreadByFeed.get(feed.id) || 0));
      } catch (err) {
        console.error('[Lumina RSS] skipped an unrenderable feed', feed && feed.id, err);
      }
    }

    frag.appendChild(groupEl);
  }

  const prevScroll = els.feedTree.scrollTop;
  // A rebuild replaces every row, which would drop keyboard focus to the document body.
  els.feedTree.replaceChildren(frag);
  if (focusedFeedId) {
    const row = feedRowEls.get(focusedFeedId)?.row;
    const refreshBtn = focusedRefreshFeedId === focusedFeedId
      ? row?.querySelector?.('[data-feed-refresh]')
      : null;
    (refreshBtn || row)?.focus?.({ preventScroll: true });
  }
  els.feedTree.scrollTop = prevScroll;
}

/** Selected state of a rendered card: the class paints it, `aria-current` announces it. */
function markCardSelected(card, selected) {
  if (!card) return;
  card.classList.toggle('selected', selected);
  card.setAttribute('aria-current', selected ? 'true' : 'false');
}

/**
 * One list card. Extracted so a single malformed article record cannot blank the
 * whole list (which also made every subsequent click report an error).
 */
function buildArticleCard(art, highlighted) {
  const card = document.createElement('div');
  const selected = art.id === ui.selectedArticleId;
  card.className = `article-card${art.read ? ' is-read' : ''}${selected ? ' selected' : ''}${highlighted ? ' is-highlighted' : ''}`;
  card.dataset.articleId = art.id;
  // The list also holds the "load more" button and the "hidden by rules" notice, so the
  // container cannot be a `role="list"`; the selected row is still announced by itself.
  card.setAttribute('aria-current', selected ? 'true' : 'false');
  // Reachable and operable without a mouse. A card is a button-like control (click selects it),
  // and every other interactive row in the app — feed rows, rule rows, popup items — already
  // sets `tabIndex = 0`. Cards were the one exception: they could only be reached by clicking,
  // or by knowing the J/K shortcuts, so a keyboard-only user could not get into an article at
  // all. `aria-label` gives the row a name (its text is title + feed + time run together).
  card.tabIndex = 0;
  card.setAttribute('role', 'button');
  card.setAttribute('aria-label', articleCardLabel(art));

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
  // Starred articles survive their feed being removed; label those explicitly.
  const sourceFeed = feedById.get(art.feedId);
  feedSpan.textContent = sourceFeed ? sourceFeed.title : t('unknownFeed');
  const timeSpan = document.createElement('span');
  // A data attribute rather than a class: reader.css styles it (and draws the "·" separator
  // before it), while keeping the card's class list free for state the script toggles.
  timeSpan.dataset.cardTime = '1';
  timeSpan.textContent = formatRelativeTime(art.publishedAt);
  timeSpan.title = formatFullDateTime(art.publishedAt);
  // An undated article gets an empty string, and the CSS-drawn "·" before it would then be a
  // stray separator with nothing after it. Hide the node instead of painting the dot.
  if (!timeSpan.textContent) timeSpan.hidden = true;
  trackCardTimeNode(timeSpan, art.id, art.publishedAt);
  // The "·" separator is drawn by CSS on the time element: one node fewer per card.
  meta.append(feedSpan, timeSpan);

  // An exempted article stays in the normal list; say so and make it undoable.
  if (art.filterExempt) {
    const exemptChip = document.createElement('button');
    exemptChip.type = 'button';
    exemptChip.className = 'card-exempt-chip';
    exemptChip.dataset.cardAction = 'refilter';
    exemptChip.textContent = t('cardExempt');
    // Named after the article for the same reason as the star button below: with a list of
    // cards every chip read "已免过滤" and a screen-reader user could not tell which article it
    // would re-filter. The hint stays in the name because the chip's only visible text is the
    // state, not the action.
    setLabel(exemptChip, `${t('cardExempt')}: ${art.title} — ${t('cardExemptHint')}`);
    meta.append(exemptChip);
  }

  const starBtn = document.createElement('button');
  // Explicit: a `<button>` defaults to `type="submit"`. The card is not inside a form today,
  // but every other button in this file sets it and a future wrapper would submit the page.
  starBtn.type = 'button';
  starBtn.className = `card-star-btn${art.starred ? ' starred' : ''}`;
  starBtn.dataset.cardAction = 'star';
  setIcon(starBtn, 'star');
  // Named after the article, not just the action: with 100 cards on screen every star button was
  // called "收藏", so a screen-reader user tabbing to one heard "收藏, button" with no idea which
  // article it belonged to — and starring shows no toast, so a mis-press was silent.
  setLabel(starBtn, `${art.starred ? t('unstar') : t('star')}: ${art.title}`);

  top.append(meta, starBtn);

  const title = document.createElement('div');
  title.className = 'card-title';
  title.textContent = art.title;

  card.append(top, title);
  // No excerpt means no empty box (and nothing to clamp) for that card.
  if (art.excerpt) {
    const excerpt = document.createElement('div');
    excerpt.className = 'card-excerpt';
    excerpt.textContent = art.excerpt;
    card.append(excerpt);
  }

  if (ui.view === 'hidden') {
    const bar = document.createElement('div');
    bar.className = 'card-hidden-bar';
    for (const rule of matchingHideRules(art, compiledRules).slice(0, 2)) {
      const chip = document.createElement('span');
      chip.className = 'card-rule-chip';
      chip.textContent = t('cardHiddenBy', { rule: filterRuleLabel(rule) });
      bar.appendChild(chip);
    }
    const keepBtn = document.createElement('button');
    keepBtn.type = 'button';
    keepBtn.className = 'card-keep-btn';
    keepBtn.dataset.cardAction = 'keep';
    setIcon(keepBtn, 'check');
    const keepLabel = document.createElement('span');
    keepLabel.textContent = t('cardKeep');
    keepBtn.appendChild(keepLabel);
    // Same rule as the star button: "保留" alone names the action, not the article, so every row
    // of the 被过滤 list announced an identical button.
    setLabel(keepBtn, `${t('cardKeep')}: ${art.title}`);
    bar.appendChild(keepBtn);
    card.append(bar);
  }
  return card;
}

function renderArticleList() {
  if (ui.view === 'all') els.currentViewTitle.textContent = t('allArticles');
  else if (ui.view === 'unread') els.currentViewTitle.textContent = t('unreadArticles');
  else if (ui.view === 'starred') els.currentViewTitle.textContent = t('starredArticles');
  else if (ui.view === 'hidden') els.currentViewTitle.textContent = t('hiddenArticles');
  else if (ui.view.startsWith('feed:')) {
    const f = feedById.get(ui.view.slice(5));
    els.currentViewTitle.textContent = f ? f.title : t('allArticles');
  }

  // "Mark all read" only touches the rows that are listed. Saying "全部" while a search shows
  // 3 of 120 is the same kind of over-claim as a counter that does not add up.
  els.markAllReadBtn.textContent = queryNarrowsList()
    ? t('markAllReadFiltered')
    : t('markAllRead');

  for (const pill of filterPills) {
    const active = pill.dataset.filter === ui.filter;
    pill.classList.toggle('active', active);
    pill.setAttribute('aria-pressed', String(active));
  }
  updateListSummary();

  const { items: filtered, hiddenCount } = getFilteredArticlesWithStats();
  const counts = currentCounts();
  const sectionSize = sectionTotal(ui, counts, articleById.get(ui.stickyArticleId), compiledRules);
  // The "N hidden by rules" notice opens the *global* hidden list, so it prints the global count
  // rather than this view's. It is computed here, before the signature comparison, because the
  // count is not otherwise part of either signature: keeping an article in another tab (or a
  // flags-only echo) moved the 被过滤 badge from 2 to 1 while the notice beside it still read
  // "2 hidden", and the unchanged-signature early return below had no way to repaint it.
  const globalHidden = counts.hiddenCount || 0;
  const listCount = describeListCount(filtered.length, sectionSize);
  // Only assign when the value differs.
  //
  // `#listCount` is a `role="status" aria-live="polite"` region, and every `textContent` write
  // is a childList mutation even when the string is identical. This runs on every render — every
  // storage echo, every flag write, every `j`/`k` — so an unchanged count was re-announcing
  // itself (or at least re-mutating the region) dozens of times a minute.
  if (els.listCount.textContent !== listCount.text) els.listCount.textContent = listCount.text;
  els.listCount.title = listCount.hint;
  if (listCount.hint) els.listCount.setAttribute('aria-label', listCount.hint);
  else els.listCount.removeAttribute('aria-label');
  // Bounded: "load more" used to page the whole library into live cards.
  //
  // Named `page`, not `window`: this used to shadow the global `window` for the rest of the
  // function, so any later use of the real one (`matchMedia`, `innerWidth`, `open`) would have hit
  // a `{shown, hidden, capped}` object instead. Nothing here touches it today, which is exactly
  // why the shadow survived — a name that has to stay unused is not a good name.
  const page = listWindow(ui.visibleLimit, filtered.length);
  const visible = filtered.slice(0, page.shown);
  // Evaluate highlight rules once per visible article and reuse the result for both
  // the change signature and the cards themselves.
  const highlightIds = highlightIdsFor(visible, compiledRules);
  // Two signatures, in increasing cost.
  //
  // `structureSignature` covers everything that decides *which* cards exist; when it matches,
  // the only thing that can still differ is a card's own read/star/kept state — and that is
  // patched in place below instead of replacing the whole window. The full signature is built
  // only after that, so a read toggle on a 1000-card window no longer rebuilds 1000 cards
  // (about 10 000 nodes) to change one class name.
  const structureSignature = buildListSignature({
    lang: getLanguage(),
    ui,
    visible,
    highlightIds,
    total: filtered.length,
    sectionSize,
    hiddenCount,
    globalHidden,
    // The selection is deliberately *not* part of the structure signature.
    //
    // `selectArticle()` already repaints the two affected cards itself ("O(1) incremental DOM
    // update"), and the selection changes on every single click and every `j`/`k`. Including it
    // here meant the next `renderArticleList()` — guaranteed ~800 ms later by the auto-read flush
    // and its `articleFlags` echo — saw a different structure signature and rebuilt the whole
    // window: up to 1 000 cards and ~10 000 nodes to move one highlight, on the most common
    // interaction in the app. The full signature below still carries it, so the cheap patch path
    // runs (and paints `selected` / `aria-current`) when only the selection moved.
    selectedId: '',
    feedTitleOf: (feedId) => feedById.get(feedId)?.title || '',
    rulesKey: String(rulesGeneration),
    structureOnly: true,
  });
  const fullSignature = () => buildListSignature({
    lang: getLanguage(),
    ui,
    visible,
    highlightIds,
    total: filtered.length,
    sectionSize,
    hiddenCount,
    globalHidden,
    selectedId: ui.selectedArticleId,
    feedTitleOf: (feedId) => feedById.get(feedId)?.title || '',
    rulesKey: String(rulesGeneration),
  });
  if (structureSignature === listStructureSignature) {
    const nextSignature = fullSignature();
    if (nextSignature === listSignature) return;
    listSignature = nextSignature;
    patchRenderedCardFlags(visible);
    return;
  }
  listStructureSignature = structureSignature;
  listSignature = fullSignature();

  const contextKey = listContextKey(ui);
  const keepScroll = contextKey === lastListContextKey;
  lastListContextKey = contextKey;
  const prevScroll = els.articleList.scrollTop;

  const frag = document.createDocumentFragment();
  resetCardTimeNodes();

  if (filtered.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'list-empty';
    // "No matching articles" is wrong when the section itself is empty: with the unread view as
    // the opening default, that is the first thing a caught-up reader would see.
    empty.textContent = emptyListMessage();
    frag.appendChild(empty);
    // …and a caught-up reader would otherwise be looking at a dead end: the whole library is
    // one click away, so offer it instead of making them find the sidebar.
    if (ui.view === 'unread' && !queryNarrowsList()) {
      const showAll = document.createElement('button');
      showAll.type = 'button';
      showAll.className = 'btn btn-sm list-empty-action';
      showAll.dataset.listAction = 'show-all';
      showAll.textContent = t('emptyUnreadAction');
      frag.appendChild(showAll);
    }
  } else {
    for (const art of visible) {
      try {
        frag.appendChild(buildArticleCard(art, highlightIds.has(art.id)));
      } catch (err) {
        console.error('[Lumina RSS] skipped an unrenderable article', art && art.id, err);
      }
    }

    if (page.hidden > 0) {
      if (page.capped) {
        // Past the cap the button would be a lie: it cannot load more. Say what to do instead.
        const capped = document.createElement('div');
        capped.className = 'list-capped';
        capped.textContent = t('listCapped', { shown: page.shown, total: filtered.length });
        frag.appendChild(capped);
      } else {
        const moreBtn = document.createElement('button');
        moreBtn.className = 'btn btn-sm load-more-btn';
        moreBtn.dataset.listAction = 'load-more';
        moreBtn.textContent = t('loadMore', { n: page.hidden });
        frag.appendChild(moreBtn);
      }
    }
  }

  // In the hidden view the notice would just describe the list itself.
  //
  // The number comes from the *global* hidden count, not this view's, because the notice opens
  // the global hidden list: "2 hidden · view" over a feed view that hid 2 while the list it
  // opened showed 40 reads as a broken counter. The view-scoped count is what decides whether
  // to show the notice at all (nothing in this view was hidden -> nothing to explain).
  if (hiddenCount > 0 && ui.view !== 'hidden' && globalHidden > 0) {
    const notice = document.createElement('button');
    notice.type = 'button';
    notice.className = 'hidden-notice';
    notice.dataset.listAction = 'show-hidden';
    notice.textContent = t('filterHiddenNotice', { n: globalHidden });
    frag.appendChild(notice);
  }

  // A rebuild replaces every card, which drops keyboard focus onto the document body. The list
  // repaints on any change to a card's read/star/kept state, so merely *opening* an article made
  // a keyboard or screen-reader user lose their place in the list. Mirror what `renderSidebar`
  // already does: remember the focused card and put focus back on the rebuilt one.
  // The list also contains non-card buttons ("load more", "show all", the hidden notice), and
  // they are the ones a keyboard user presses repeatedly. Restoring only card focus dropped
  // focus onto <body> after every page of "load more", so Tab restarted from the top of the
  // page. Remember whichever control had focus and put it back by its stable identity.
  const active = document.activeElement;
  const focusedArticleId = active && active.closest
    ? (active.closest('.article-card[data-article-id]')?.dataset.articleId || '')
    : '';
  const focusedAction = active && active.closest
    ? (active.closest('[data-list-action]')?.dataset.listAction || '')
    : '';
  const focusedCardAction = active && active.closest
    ? (active.closest('.article-card[data-article-id] [data-card-action]')?.dataset.cardAction || '')
    : '';
  els.articleList.replaceChildren(frag);
  // Both fallbacks below assume the new window still holds at least one card, and the operation
  // that empties the list is exactly the one that takes the focus: un-starring the only card in
  // 我的收藏, keeping the only filtered article, or 重新过滤 on it. Both `querySelector`s then
  // return null, `?.` swallows the call, and focus stays on `<body>` — where the next Tab
  // restarts at the top of the page and Enter lands on 全部刷新. `#searchInput` is the one
  // list-level control that always exists, and it is where "the list is empty" points anyway.
  const listFallbackFocus = () => {
    (els.articleList.querySelector('.article-card[data-article-id]') || els.searchInput)
      ?.focus?.({ preventScroll: true });
  };
  if (focusedArticleId) {
    const card = els.articleList
      .querySelector(`[data-article-id="${CSS.escape(focusedArticleId)}"]`);
    if (card) {
      const inner = focusedCardAction
        ? card.querySelector(`[data-card-action="${CSS.escape(focusedCardAction)}"]`)
        : null;
      (inner || card).focus?.({ preventScroll: true });
    } else {
      // The card itself can disappear by doing its job, exactly like the list-level controls
      // below: un-starring in 我的收藏, keeping a filtered article in 被过滤, or a rule change that
      // hides the row removes the node the user just activated. Nothing was focused, so focus
      // fell to `<body>` and the next Tab restarted at the top of the page (Enter then landed on
      // 全部刷新). Hand focus to the first card of the new window instead.
      listFallbackFocus();
    }
  } else if (focusedAction) {
    const restored = els.articleList
      .querySelector(`[data-list-action="${CSS.escape(focusedAction)}"]`);
    // The control that was activated may have *disappeared* by doing its job: "load more" on the
    // last page, the "N hidden" notice (which switches view), and "查看全部" (whose place is taken
    // by cards) all remove themselves. Focus then fell to `<body>`, and the next Tab landed on
    // 全部刷新 in the sidebar — pressing Enter there refreshed every feed. Land on the first card
    // of the new window instead, which is where the user's attention just moved.
    if (restored) restored.focus?.({ preventScroll: true });
    else listFallbackFocus();
  }
  if (keepScroll) els.articleList.scrollTop = prevScroll;
  else els.articleList.scrollTop = 0;
}

/**
 * Bring the already-rendered cards in line with `visible` without rebuilding them.
 *
 * Only reached when the list's structure is unchanged, so every card in `visible` has a node in
 * the same place; the differences can only be the flags a card paints.
 */
function patchRenderedCardFlags(visible) {
  // One pass over the rendered cards, in painted order.
  //
  // This used to run a `querySelector` per article (and another inside `refreshCardLabel`, and
  // one for the star button) — about four full subtree scans per card, so a 1 000-card window
  // paid ~4 000 scans for a single flag change. The structure signature has already proved the
  // card set and its order are unchanged, so the nodes can be read once and zipped with
  // `visible` positionally.
  const cards = els.articleList.querySelectorAll('.article-card[data-article-id]');
  const count = Math.min(cards.length, visible.length);
  for (let i = 0; i < count; i += 1) {
    const card = cards[i];
    const art = visible[i];
    // A defensive check only: a mismatch means the assumption above was wrong, and patching the
    // wrong card would paint one article's state onto another's row.
    if (card.dataset.articleId !== art.id) continue;

    const wasRead = card.classList.contains('is-read');
    const isRead = Boolean(art.read);
    if (wasRead !== isRead) {
      card.classList.toggle('is-read', isRead);
      const dot = card.querySelector('.unread-dot');
      if (isRead && dot) dot.remove();
      else if (!isRead && !dot) {
        const meta = card.querySelector('.card-meta');
        if (meta) {
          const next = document.createElement('span');
          next.className = 'unread-dot';
          meta.prepend(next);
        }
      }
    }

    const starBtn = card.querySelector('[data-card-action="star"]');
    const isStarred = Boolean(art.starred);
    const starMoved = Boolean(starBtn) && starBtn.classList.contains('starred') !== isStarred;
    if (starBtn && starMoved) {
      starBtn.classList.toggle('starred', isStarred);
      setLabel(starBtn, `${isStarred ? t('unstar') : t('star')}: ${art.title}`);
    }

    const selected = art.id === ui.selectedArticleId;
    // `markCardSelected()` also writes `aria-current`; toggling only the class left a stale
    // `aria-current="true"` on the previously selected card, so a screen reader announced two.
    if (card.classList.contains('selected') !== selected) markCardSelected(card, selected);

    // Only rebuild the accessible name when something it *says* actually moved. It names the
    // read state, the star state and the kept state, so all three have to be considered — a
    // star toggle that skipped this left a card announcing the opposite of what it showed.
    if (wasRead !== isRead || starMoved) card.setAttribute('aria-label', articleCardLabel(art));
  }
}

async function renderReaderPane(forceBodyRefresh = false) {
  const art = articleById.get(ui.selectedArticleId);
  if (!art) {
    // The reading pane is empty, so nothing is "being read": the next list render may hide the
    // previously stuck row (see `stickyArticleId`).
    ui.stickyArticleId = null;
    // Invalidate a body render that may still be awaiting storage: it would otherwise mount
    // into a pane that has just been emptied.
    renderBodyToken += 1;
    syncDocumentTitle();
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
  els.toggleStarBtn.replaceChildren(
    createIcon('star'),
    document.createTextNode(art.starred ? t('unstar') : t('star'))
  );

  const hasSafeLink = isSafeHttpUrl(art.link);
  if (hasSafeLink) {
    els.openOriginalLink.href = art.link;
    els.openOriginalLink.hidden = false;
    els.copyLinkBtn.hidden = false;
  } else {
    els.openOriginalLink.removeAttribute('href');
    els.openOriginalLink.hidden = true;
    els.copyLinkBtn.hidden = true;
  }

  if (feed && feed.title) {
    // Guarded like the siblings below: `#articleReader` is an `aria-live="polite"` region, so an
    // identical assignment still removes and re-inserts the text node — a childList mutation on
    // every render pass (roughly every 800 ms while reading) that a screen reader may announce
    // again. Only a real change is written.
    if (els.readerFeedName.textContent !== feed.title) els.readerFeedName.textContent = feed.title;
    els.readerFeedName.hidden = false;
    setLabel(els.readerFeedName, `${t('filterByFeed')} · ${feed.title}`);
  } else {
    // A removed feed must not leave the previous name (or its accessible label) behind.
    els.readerFeedName.textContent = '';
    els.readerFeedName.hidden = true;
    els.readerFeedName.removeAttribute('title');
    els.readerFeedName.removeAttribute('aria-label');
  }
  // `#articleReader` is an `aria-live="polite"` region, and `renderReaderPane` runs on every
  // storage echo (a star toggle in another tab is enough). Assigning identical text re-inserts
  // the child node and so mutates the live region for no reason; only a real change is written.
  const author = art.author || '';
  if (els.readerAuthor.textContent !== author) els.readerAuthor.textContent = author;
  els.readerAuthor.hidden = !author;
  const date = formatFullDateTime(art.publishedAt);
  if (els.readerDate.textContent !== date) els.readerDate.textContent = date;
  if (els.readerTitle.textContent !== art.title) els.readerTitle.textContent = art.title;
  syncDocumentTitle();

  if (forceBodyRefresh || ui.renderedArticleId !== art.id) {
    // A background refresh that re-wrote this article's body must not throw the reader back
    // to the first line: only a *different* article starts at the top.
    const sameArticle = ui.renderedArticleId === art.id;
    const token = ++renderBodyToken;
    let rawBody = '';
    let bodyFailed = false;
    try {
      rawBody = await fetchBodyCached(art.id);
    } catch (_) {
      // Recorded only after a successful read: a failed one must be retried the next time
      // this article is rendered instead of leaving the excerpt on screen for good.
      bodyFailed = true;
      rawBody = '';
    }
    if (token !== renderBodyToken) return;
    ui.renderedArticleId = bodyFailed ? null : art.id;
    // Only an http(s) base resolves relative links/images; otherwise fall back to the
    // feed's site URL instead of leaving broken relative hrefs behind.
    const baseUrl = hasSafeLink ? art.link : (feed?.siteUrl || '');
    const safeHtml = sanitizeHtml(rawBody, baseUrl);
    mountSafeArticleHtml(els.readerBody, safeHtml, art.excerpt || '');
    if (!sameArticle) els.articleReader.scrollTop = 0;
  }
}

/** Rewrite "3 minutes ago" labels in place after the tab was in the background. */
/**
 * The timestamp spans of the cards currently in the list.
 *
 * Rebuilt with the list instead of being queried per minute: the old pass ran a subtree
 * `querySelector` for every rendered card, so a 1000-card window paid 1000 queries and 2000
 * `Intl` formats every single minute, even with the reader scrolled away from them.
 */
let cardTimeNodes = [];

function resetCardTimeNodes() {
  cardTimeNodes = [];
}

function trackCardTimeNode(el, articleId, publishedAt) {
  cardTimeNodes.push({ el, articleId, publishedAt });
}

/**
 * Repaint the relative time of every rendered card, once a minute.
 *
 * Both properties are guarded, for the same reason `#listCount` and the reading-pane header are:
 * assigning an identical string still replaces the child node, so an unguarded pass over 300
 * cards did 600 attribute/text writes a minute for a string that changes at most once. The
 * granularity is a minute, so on the overwhelming majority of passes neither value differs.
 *
 * `hidden` is maintained here too, so this function and `buildArticleCard()` — which decides
 * `hidden` from the same formatted string at build time — cannot drift: an article whose stored
 * timestamp is invalid formats to `''`, and leaving the node visible would draw the CSS "·"
 * separator in front of nothing.
 */
function refreshRelativeTimes() {
  for (const entry of cardTimeNodes) {
    const art = articleById.get(entry.articleId);
    if (!art) continue;
    const text = formatRelativeTime(art.publishedAt);
    if (entry.el.textContent !== text) entry.el.textContent = text;
    const title = formatFullDateTime(art.publishedAt);
    if (entry.el.title !== title) entry.el.title = title;
    if (entry.el.hidden !== !text) entry.el.hidden = !text;
  }
}

/**
 * Full repaint. A rendering failure must never bubble into every click handler (each
 * one would surface a generic error toast), so it is logged once and swallowed.
 */
function renderAll(forceBodyRefresh = false) {
  try {
    renderAllUnsafe(forceBodyRefresh);
  } catch (err) {
    console.error('[Lumina RSS] render failed', err);
  }
}

function renderAllUnsafe(forceBodyRefresh) {
  applyI18nIfNeeded();
  syncDocumentTitle();
  els.langQuickBtn.textContent = languageSwitchLabel();
  // The name is re-derived here, not just in `applyI18nToDOM`, so it always describes the label
  // this line just wrote. `applyI18nToDOM` runs first and names the button from
  // `languageSwitchLabel()` too, which is already correct — but only because the shared pass
  // special-cases this one key; a reader that left it to the generic rules would announce the
  // previous language's label. The popup does the same two lines, so the two pages cannot drift.
  els.langQuickBtn.setAttribute('aria-label', languageSwitchAccessibleName());
  applyTheme(state.settings.theme);
  updateThemeButton();
  updateSortButton();
  updateFilterRuleBadge();
  // The two settings the dialog previews live are skipped while it is open: choosing 大号 in the
  // form applies the class without touching `state.settings`, so re-applying the *stored* value
  // on the next render (any storage echo — a background refresh, the auto-read flush) silently
  // undid the preview and left the control and the pane disagreeing until the dialog closed.
  if (els.settingsModal?.hidden !== false) {
    applyFontSize(state.settings.fontSize);
    applyContentWidth(state.settings.contentWidth);
  }
  applyListCollapsed(state.settings.listCollapsed);
  if (!resizing) applyColumnWidths(state.settings.columnWidths);
  renderSidebar();
  renderArticleList();
  renderReaderPane(forceBodyRefresh).catch(() => {});
  refreshRulePanels();
}

/**
 * Would a full render drop the row of the article the selection just left?
 *
 * `selectArticle()` repaints exactly the two cards whose selection moved and leaves list
 * membership to `renderArticleList()` — which is what lets the article *being read* keep its row
 * after it has been marked read (`ui.stickyArticleId`, see `isInScope` in lib/view.js). Moving
 * the selection retires that exemption, but nothing re-decides membership until something else
 * happens to render the list: with auto-mark-read off, "open an article → press `m` → open
 * another" left the read article on screen while `selectArticles()` no longer returned it, and
 * `#listCount` — computed from that same call — described a list one row shorter than the one on
 * screen. An unrelated render some seconds later finally dropped it.
 *
 * `selectArticles()` is the source of truth (reading it is what stops this from drifting away
 * from the scope rules), but it is a full O(n) pass — measured 0.8–1.0 ms at 20 000 rows — and
 * taking the exemption away can only change the verdict in the two read/star-scoped sections.
 * Every other dimension (feed view, time range, search, hidden-by-rules) is only changed by
 * paths that render the list themselves. So the pass runs only where the exemption could have
 * been the deciding input, and only while the card is actually on screen.
 */
function departedRowLeavesList(departingId) {
  if (!departingId) return false;
  const card = els.articleList
    .querySelector(`[data-article-id="${CSS.escape(departingId)}"]`);
  if (!card) return false;
  const art = articleById.get(departingId);
  const unreadScoped = ui.view === 'unread' || ui.filter === 'unread';
  const starredScoped = ui.view === 'starred' || ui.filter === 'starred';
  const exemptionCouldDecide = !art
    || (unreadScoped && art.read)
    || (starredScoped && !art.starred);
  if (!exemptionCouldDecide) return false;
  return !getFilteredArticlesWithStats().items.some((item) => item.id === departingId);
}

async function selectArticle(articleId) {
  // An id that is not in the store (a card removed by a refresh that landed mid-click, a deep
  // link to an article that has since been deleted) used to be adopted anyway: the reading pane
  // emptied, and `m`/`s`/`o` then did nothing at all — silently, until another article was
  // picked. Refusing it keeps the previous selection and leaves the shortcuts working.
  if (!articleById.has(articleId)) return;
  const prevId = ui.selectedArticleId;
  // Whose sticky exemption this selection is about to retire: its row is the one that may have
  // just fallen out of the list (see `departedRowLeavesList`).
  const departingStickyId = ui.stickyArticleId;
  ui.selectedArticleId = articleId;
  // Keep this row listed while it is being read, even once it is marked read (see isInScope).
  ui.stickyArticleId = articleId;
  const art = articleById.get(articleId);
  let mutated = false;
  if (art && !art.read && state.settings.autoMarkRead) {
    art.read = true;
    mutated = true;
  }

  // O(1) incremental DOM update on article list (preserves scroll & keeps item visible in Unread view)
  if (prevId && prevId !== articleId) {
    markCardSelected(els.articleList.querySelector(`[data-article-id="${CSS.escape(prevId)}"]`), false);
  }
  const card = els.articleList.querySelector(`[data-article-id="${CSS.escape(articleId)}"]`);
  if (card) {
    markCardSelected(card, true);
    if (art?.read) paintReadState(articleId, true);
    card.scrollIntoView({ block: 'nearest' });
  }

  if (mutated) updateSidebarCounts();
  // The row that just lost the exemption may no longer belong to the list. Re-rendering is what
  // re-decides membership; the structure signature inside it then differs only when a card really
  // has to go, so an unrelated render is still cheap.
  if (departingStickyId
    && departingStickyId !== articleId
    && departedRowLeavesList(departingStickyId)) {
    renderArticleList();
  }
  // Queued *before* the await: `renderReaderPane` reads storage, and a `reloadState` that lands
  // during that window replaces `state.articles` with the stored snapshot. An id that is only
  // in memory (not yet in `pendingReadIds`/`optimisticFlags`) is not covered by the overlay, so
  // the article came back with its unread dot for the ~800 ms until the flush finished.
  if (mutated) queueAutoRead(articleId);
  await renderReaderPane();
}

/**
 * Write a preference the UI has already applied.
 *
 * Nothing is rolled back — reverting a theme or a pane width under the cursor is worse than
 * the stale value — but a refused write is reported instead of leaving the user with a
 * setting that will silently revert on the next reload.
 */
async function persistPreference(patch) {
  const res = await sendMessage({ type: 'UPDATE_SETTINGS', settings: patch });
  if (!res?.ok) showToast(isExtensionAlive() ? t('genericError') : t('contextInvalidated'));
  return res;
}

/** "Kept" is presence, not a boolean, so the shape matches what the store hydrates. */
function applyFlag(art, key, value) {
  if (key === 'filterExempt') {
    if (value) art.filterExempt = true;
    else delete art.filterExempt;
    return;
  }
  art[key] = value;
}

/**
 * Persist a flag change that the UI has already painted.
 *
 * Returns false when the write was rejected (a reloaded extension or a restarting worker):
 * the caller puts the previous value back, so the reader never keeps a state the store does
 * not have. The overlay is dropped as soon as the write settles, whether it succeeded or not.
 */
async function persistArticleFlags(articleId, patch) {
  optimisticFlags.set(articleId, { ...(optimisticFlags.get(articleId) || {}), ...patch });
  const res = await sendMessage({ type: 'SET_ARTICLE_FLAGS', articleId, ...patch });
  const outstanding = { ...(optimisticFlags.get(articleId) || {}) };
  for (const key of Object.keys(patch)) delete outstanding[key];
  if (Object.keys(outstanding).length === 0) optimisticFlags.delete(articleId);
  else optimisticFlags.set(articleId, outstanding);
  // `ok: true` with `changed: false` means the store does not hold this article at all (the
  // feed was deleted, or a refresh evicted the row, between the click and the write). Treating
  // that as success painted the star and toasted nothing, then the value silently reverted on
  // the next reload — the exact divergence this function exists to prevent.
  // `changed: false` on its own is *not* a failure: `setArticleFlags` reports it both when the
  // article is gone and when the store already holds the requested value. Only `found: false`
  // is a real refusal — treating the no-op as one rolled the star back and toasted an error for
  // a write that had taken effect, leaving the UI permanently opposite to the store.
  if (res?.ok && res.found !== false) return true;
  showToast(isExtensionAlive() ? t('genericError') : t('contextInvalidated'));
  return false;
}

/**
 * Report a refused bulk write and resync.
 *
 * The actions below paint their result before the write settles (a list that lags a click
 * feels broken). When the write is refused — the extension was updated, the worker is
 * restarting — the optimistic result has to be undone, and the authoritative snapshot is the
 * cheapest way to put every affected row back at once.
 */
async function reportWriteFailure() {
  const alive = isExtensionAlive();
  showToast(alive ? t('genericError') : t('contextInvalidated'));
  if (!alive) return;
  try {
    await reloadState();
  } catch (_) {
    // The toast above already told the user; a failing read means the page is unusable anyway.
  }
}

/** Read/unread state of one rendered card, without touching the article record. */
function paintReadState(articleId, read) {
  const card = els.articleList.querySelector(`[data-article-id="${CSS.escape(articleId)}"]`);
  if (!card) return;
  card.classList.toggle('is-read', read);
  const meta = card.querySelector('.card-meta');
  const existingDot = meta?.querySelector('.unread-dot');
  if (read && existingDot) {
    existingDot.remove();
  } else if (!read && !existingDot && meta) {
    const dot = document.createElement('span');
    dot.className = 'unread-dot';
    meta.prepend(dot);
  }
  // The flag this paints is part of the card's accessible name.
  refreshCardLabel(articleId);
}

/** Star state of one rendered card, without touching the article record. */
function paintStarState(articleId, starred) {
  const card = els.articleList.querySelector(`[data-article-id="${CSS.escape(articleId)}"]`);
  const starBtn = card?.querySelector('[data-card-action="star"]');
  if (!starBtn) return;
  starBtn.classList.toggle('starred', starred);
  const art = articleById.get(articleId);
  setLabel(starBtn, `${starred ? t('unstar') : t('star')}: ${art ? art.title : ''}`);
  // Same as the read flag: the name says whether the article is in 我的收藏.
  refreshCardLabel(articleId);
}

async function toggleArticleRead(articleId) {
  const art = articleById.get(articleId);
  if (!art) return;
  // An explicit toggle must win over a still-queued auto-mark-read for the same article.
  pendingReadIds.delete(articleId);
  // …including one that is already in flight: the write it carries was sent before this toggle,
  // so this toggle is what lands last, and the overlay must not resurrect the earlier mark.
  inflightReadIds.delete(articleId);
  // A failed auto-read batch is re-queued wholesale (`flushPendingReads`), and that used to
  // include this id — so pressing `m` to undo an auto-mark was silently overridden by the retry
  // a few seconds later, and the overlay made the UI agree with it.
  explicitlyUnreadIds.add(articleId);
  const next = !art.read;
  art.read = next;
  paintReadState(articleId, next);
  updateSidebarCounts();
  renderReaderPane(false).catch(() => {});
  // The guard lives exactly as long as a batch that could re-queue this id.
  //
  // Releasing it as soon as *this* write succeeded left the window the guard exists for: the
  // auto-read batch that was already in flight (its reply lands later — the shape a restarting
  // worker produces, because the first message waits for the worker while this one reaches it
  // booted) then re-queued the id and re-marked the article read in the store, silently undoing
  // the 标为未读 the user had just pressed. Releasing it only from `flushPendingReads` was the
  // other extreme: with no batch in flight at all, the id stayed in the set for the rest of the
  // session, so a later auto-read of that article that hit a restarting worker was silently
  // dropped — the UI showed it read while the store said unread.
  //
  // So: keep it while anything is queued or a flush batch is in flight, drop it once nothing is.
  //
  // `inflightFlushIds` and not `inflightReadIds`: only a flush re-queues an id, while a bulk
  // 全部已读 / 整源已读 batch merely rolls back on failure and never calls `releaseStaleGuards`
  // itself — blocking the release on one of those leaked the guard with no timer, no queue and
  // no bulk handler left to clear it (measured: 1 attempt, card read, store unread).
  const releaseGuardIfIdle = () => {
    if (pendingReadIds.size === 0 && inflightFlushIds.size === 0 && !readFlushTimer) {
      explicitlyUnreadIds.delete(articleId);
    }
  };
  if (await persistArticleFlags(articleId, { read: next })) {
    releaseGuardIfIdle();
    return;
  }
  releaseGuardIfIdle();
  // 回滚要写在**当前**记录上，而不是 `await` 之前捕获的那个对象。
  //
  // 写请求在飞的时候落地的 `storage.onChanged` → `reloadState()` 会把 `state.articles`
  // 整个替换掉并重建 `articleById`，而 `persistArticleFlags` 在 `finally` 之前已经把这个
  // key 从 `optimisticFlags` 删掉了，于是 reload 快照里这一行仍是「未改」的值。旧代码回滚
  // 写进的是孤儿对象，活对象保留 reload 带来的旧值，与「回滚」意图正好相反：实测写延迟
  // 200 ms、第 5 ms 触发一次 `articles` 变更后拒绝 → live model read = true（应为 false）、
  // store read = false、card is-read = false、sidebar unread = 19（应为 20）。
  const liveArt = articleById.get(articleId) || art;
  liveArt.read = !next;
  paintReadState(articleId, !next);
  updateSidebarCounts();
  renderReaderPane(false).catch(() => {});
}

async function toggleArticleStar(articleId) {
  const art = articleById.get(articleId);
  if (!art) return;
  const next = !art.starred;
  art.starred = next;
  paintStarState(articleId, next);
  updateSidebarCounts();
  renderReaderPane(false).catch(() => {});
  if (await persistArticleFlags(articleId, { starred: next })) return;
  // 与 `toggleArticleRead` 同理：回滚必须落在 reload 之后仍然活着的那个记录上。
  const liveArt = articleById.get(articleId) || art;
  liveArt.starred = !next;
  paintStarState(articleId, !next);
  updateSidebarCounts();
  renderReaderPane(false).catch(() => {});
}

/**
 * Re-apply the read/star/kept changes this tab has made but the store may not reflect yet.
 * One pass over booleans, called right after every snapshot of the store (`reloadState`) and
 * on the flags-only fast path, which applies another context's table in place.
 */
function overlayOptimisticMarks(articles) {
  const hasQueuedReads = pendingReadIds.size > 0 || inflightReadIds.size > 0;
  if (!hasQueuedReads && optimisticFlags.size === 0) return;
  for (const art of articles) {
    if (hasQueuedReads && !art.read
      && (pendingReadIds.has(art.id) || inflightReadIds.has(art.id))) {
      art.read = true;
    }
    const patch = optimisticFlags.get(art.id);
    if (!patch) continue;
    for (const [key, value] of Object.entries(patch)) applyFlag(art, key, value);
  }
}

/**
 * Honour `settings.openUnread` on the very first load only: it decides which section the
 * reader starts on, not where a reload puts the user afterwards.
 */
let openingViewApplied = false;

function applyOpeningView() {
  if (openingViewApplied) return;
  openingViewApplied = true;
  if (state.settings.openUnread === true) ui.view = 'unread';
}

/**
 * Apply the "start on unread" preference to an *already open* reader.
 *
 * `applyOpeningView` is one-shot, so it only fires when the page loads. A reader tab that was
 * already open never sees it again — which meant "打开完整阅读器" from the popup focused that
 * tab and left it wherever the user had last navigated, so the setting appeared to do nothing
 * once a reader tab existed. The popup now asks for this when it reuses a tab.
 *
 * Deliberately does nothing when the preference is off: a user who is reading on the All view
 * must not be yanked to another section just because a popup clicked "open reader".
 *
 * @returns {{ok: true, view: string, switched: boolean}}
 */
function showOpeningView() {
  const wanted = state.settings.openUnread === true ? 'unread' : '';
  if (!wanted || ui.view === wanted) return { ok: true, view: ui.view, switched: false };
  setView(wanted);
  return { ok: true, view: ui.view, switched: true };
}

function reloadState() {
  if (reloadInFlight) {
    // A storage change landed mid-read: guarantee one more pass so it is not lost.
    reloadDirty = true;
    return reloadInFlight;
  }
  const run = async () => {
    do {
      reloadDirty = false;
      state = await getStorageState({ graves: false });
      applyOpeningView();
      // Keep optimistic marks that are still queued for (or in flight to) the background, so
      // a snapshot taken before their write cannot visibly revert them.
      overlayOptimisticMarks(state.articles);
      rebuildIndexes();
      setLanguage(state.settings.lang);
      renderAll(false);
    } while (reloadDirty);
  };
  reloadInFlight = run().finally(() => {
    reloadInFlight = null;
  });
  return reloadInFlight;
}

/**
 * A settings-only change (theme, language, font, pane widths) needs a repaint, not a reload of
 * the article store: reading them all back would clone and hydrate thousands of rows for a
 * property that affects none of them.
 */
async function reloadSettingsOnly() {
  state.settings = await getSettings();
  setLanguage(state.settings.lang);
  // Settings decide which filter rules are active (the built-in pack, per-rule switches and
  // edits), so the compiled set has to be rebuilt here — otherwise switching the pack off in
  // the settings panel left every article it hid exactly where it was.
  rebuildIndexes();
  renderAll(false);
}

// The debounce shares one timer, so it has to remember which kind of reload is owed: a
// settings write landing right after a data write must not downgrade the pending full
// reload (the article change would silently never be applied).
let pendingReloadKind = '';
function scheduleReload(kind) {
  pendingReloadKind = kind === 'full' || pendingReloadKind === 'full' ? 'full' : 'settings';
  clearTimeout(reloadTimer);
  reloadTimer = setTimeout(() => {
    const full = pendingReloadKind === 'full';
    pendingReloadKind = '';
    (full ? reloadState() : reloadSettingsOnly()).catch((err) => console.error('[Lumina RSS]', err));
  }, RELOAD_DEBOUNCE_MS);
}

const scheduleReloadState = () => scheduleReload('full');
const scheduleSettingsReload = () => scheduleReload('settings');

/**
 * Reload the store at the end of an explicit refresh.
 *
 * The background's write also fires `storage.onChanged`, which schedules another full read a
 * moment later — and a refresh is the one write that changes the article array, so that is a
 * second deserialisation and hydration of the whole library. The read below already contains
 * the write that event is about, so the pending debounce is dropped first.
 */
async function reloadAfterRefresh() {
  clearTimeout(reloadTimer);
  reloadTimer = null;
  pendingReloadKind = '';
  await reloadState();
}

/**
 * Remember where focus came from, so closing a dialog returns the user to the control that
 * opened it instead of dropping focus onto the document body (which loses the keyboard
 * position entirely for anyone not using a mouse).
 */
function rememberFocus() {
  const active = document.activeElement;
  modalReturnFocus = active && active !== document.body ? active : null;
}

let modalReturnFocus = null;
/**
 * What the feed edit dialog showed when it was opened (`null` in "add" mode).
 *
 * The title comparison in the submit handler has to be against *this*, not against the live
 * `feed` record: `state.feeds` is replaced by every feeds echo, so a background refresh that
 * renamed the feed while the dialog was open made the untouched prefill look like a user edit.
 */
let feedFormSnapshot = null;

function openFeedModal(editFeed = null) {
  rememberFocus();
  const frag = document.createDocumentFragment();
  const folders = [...new Set(state.feeds.map((f) => (f.folder || '').trim()).filter(Boolean))];
  for (const folder of folders) {
    const opt = document.createElement('option');
    opt.value = folder;
    frag.appendChild(opt);
  }
  els.folderSuggestions.replaceChildren(frag);

  if (editFeed) {
    els.editFeedId.value = editFeed.id;
    els.feedUrlInput.value = editFeed.url;
    els.feedUrlInput.disabled = true;
    els.feedTitleInput.value = editFeed.title;
    els.feedFolderInput.value = editFeed.folder || '';
    // 打开时的表单快照，与设置面板的 `settingsFormSnapshot` 同一个道理。
    //
    // 提交时比的是 `feed.title`（实时对象，每次 feeds 回显都会被替换），而输入框里是**打开
    // 那一刻**预填的值。对话框开着期间后台刷新若更新了该源标题，一次只改分组的保存会把过期
    // 的旧标题当成「用户改过」发出去并置 `customTitle: true` → 永久钉死这个名字。实测
    // `UPDATE_FEED = {feedId:"f1", title:"A 订阅源", folder:"新分组"}` 存成
    // `customTitle: true`，站点的新名字被覆盖。基线必须是打开时的快照。
    feedFormSnapshot = { title: editFeed.title, folder: editFeed.folder || '' };
  } else {
    els.editFeedId.value = '';
    els.feedUrlInput.value = '';
    els.feedUrlInput.disabled = false;
    els.feedTitleInput.value = '';
    els.feedFolderInput.value = '';
    feedFormSnapshot = null;
  }
  updateFeedFormMode();
  els.feedModal.hidden = false;
  (editFeed ? els.feedTitleInput : els.feedUrlInput).focus();
}

/**
 * The add/edit wording, derived from `editFeedId` rather than from a flag.
 *
 * Both nodes carry `data-i18n`, so a language switch rewrites them to the *add* wording
 * (`applyI18nToDOM` has no idea the dialog is in edit mode). That left a dialog titled
 * "添加订阅源" with a "订阅" button that actually submitted `UPDATE_FEED` over an existing
 * subscription — the user believed they were adding one. Deriving the labels from the hidden
 * id makes the pass idempotent: it can run at any time and lands on the right wording.
 */
function updateFeedFormMode() {
  const editing = Boolean(els.editFeedId.value);
  els.feedModalTitle.textContent = editing ? t('editFeedTitle') : t('addFeedTitle');
  els.feedSubmitBtn.textContent = editing ? t('save') : t('subscribe');
}

function filterFieldLabel(field) {
  if (field === 'title') return t('filterFieldTitle');
  if (field === 'author') return t('filterFieldAuthor');
  return t('filterFieldAll');
}

/** Human label for a compiled rule: built-ins carry a translated name, user rules their regex. */
function filterRuleLabel(rule) {
  if (rule.builtin && rule.nameKey) return t(rule.nameKey);
  return rule.pattern || rule.id;
}

function filterActionLabel(action) {
  if (action === 'markRead') return t('filterActionMarkRead');
  if (action === 'star') return t('filterActionStar');
  if (action === 'highlight') return t('filterActionHighlight');
  return t('filterActionHide');
}

/**
 * Show/hide the built-in group and keep its header in sync.
 *
 * Reachable from a cross-tab echo, not only from the toggle button: `refreshRulePanels()` runs
 * from `renderAll`, which a `settings` storage event triggers. If the keyboard focus was inside
 * the group when another tab collapsed it, hiding the subtree dropped `activeElement` to `<body>`
 * — and the dialog's Tab trap never sees a keydown that starts there, so the next Tab walked out
 * behind the backdrop. The toggle button is where the group used to be and its meaning is exactly
 * "expand again", so it is the replacement; the `hidden` write has to come first because the
 * browser blurs the focused node at that assignment.
 *
 * `isInside`, not `contains`: the same question, and it also works in `tests/dom-shim.mjs`.
 */
function applyBuiltinExpanded(expanded) {
  const open = expanded === true;
  const active = document.activeElement;
  const losingFocus = !open
    && active
    && active !== document.body
    && isInside(els.filterBuiltinList, active);
  els.filterBuiltinList.hidden = !open;
  els.filterBuiltinToggle.setAttribute('aria-expanded', String(open));
  if (losingFocus) els.filterBuiltinToggle.focus();
}

async function setBuiltinExpanded(expanded) {
  state.settings = { ...state.settings, builtinRulesExpanded: expanded };
  applyBuiltinExpanded(expanded);
  renderBuiltinRulesList();
  const res = await sendMessage({ type: 'UPDATE_SETTINGS', settings: { builtinRulesExpanded: expanded } });
  if (res?.ok) {
    state.settings = res.settings;
    return;
  }
  // Do not leave the panel in a state storage never accepted.
  state.settings = { ...state.settings, builtinRulesExpanded: !expanded };
  applyBuiltinExpanded(!expanded);
  showToast(t('genericError'));
}

/**
 * Built-in rule hit counts, memoised per (article array, pack configuration).
 *
 * Only shown while the group is expanded, but every storage change re-renders an open rule
 * panel, and each render walked every stored article once per rule. The article array and
 * the settings values are replaced (not mutated) whenever they change, so identity and a
 * small settings key are sound cache keys; a flag overlay invalidates it explicitly.
 */
let builtinHitsCache = null;

/**
 * Fingerprint of the `filterExempt` dimension: how many rows are 已免过滤, plus an order-sensitive
 * hash of their ids.
 *
 * The hit counts depend on this dimension and on nothing else a flags echo can move — a kept
 * article is never counted as hidden by a `hide` rule — so it belongs in the cache key. It is the
 * only part of the key that a *flag* write can change: read/star cannot, which is why they must
 * not invalidate anything.
 *
 * A bare count would be cheaper but wrong: keeping B and un-keeping A in the same echo leaves the
 * count at 1 while every number on screen changes. The rolling hash over just the exempt ids is
 * still one pass over booleans plus a few short strings, and it closes that hole.
 *
 * This is a *key*, not an invalidation: the echo path below mutates `state.articles` in place
 * (`applyFlagsTable`), so the array identity that used to be the whole story never changes.
 */
function exemptFingerprint(articles) {
  let count = 0;
  let hash = 0;
  for (const art of articles) {
    if (!art || !art.filterExempt) continue;
    count += 1;
    const id = String(art.id);
    for (let i = 0; i < id.length; i += 1) hash = (hash * 31 + id.charCodeAt(i)) | 0;
  }
  return `${count}:${hash}`;
}

function builtinRuleHits() {
  const key = JSON.stringify([
    state.settings.builtinRuleState,
    state.settings.builtinRuleEdits,
    exemptFingerprint(state.articles),
  ]);
  if (builtinHitsCache
    && builtinHitsCache.articles === state.articles
    && builtinHitsCache.key === key) {
    return builtinHitsCache.hits;
  }
  const hits = countBuiltinRuleMatches(state.articles, state.settings);
  builtinHitsCache = { articles: state.articles, key, hits };
  return hits;
}

/**
 * Remember which rule control has focus, and put it back after the list is rebuilt.
 *
 * Both rule lists are rebuilt with `replaceChildren`, which destroys the focused checkbox or
 * row. Focus then falls to `<body>`, and the dialog's Tab trap only wraps when the active element
 * *is* the first/last control inside the dialog — so the next Tab walked out into the page behind
 * the backdrop, where a feed row or a resizer still reacts to Enter and the arrow keys. Toggling
 * a rule with the keyboard therefore lost the user's place and put them on the wrong surface.
 *
 * `renderSidebar` and `renderArticleList` already solve exactly this for their own lists; this is
 * the same idea keyed on the rule id.
 *
 * @param {HTMLElement} list container about to be replaced
 * @returns {{ruleId: string, control: string}|null}
 */
/**
 * Is `node` inside `root`? A `parentNode` walk instead of `root.contains(node)`.
 *
 * Same answer in a browser (this *is* what `contains` does), but it also works in
 * `tests/dom-shim.mjs`, which implements the handful of DOM methods this page calls and does not
 * have `contains`. That mattered only after the focus fix below: `captureRuleFocus()` used to
 * return early on `<body>` and never reached this test, so the missing method was invisible until
 * the path it guards started running.
 */
function isInside(root, node) {
  let cursor = node;
  while (cursor) {
    if (cursor === root) return true;
    cursor = cursor.parentNode;
  }
  return false;
}

function captureRuleFocus(list) {
  const active = document.activeElement;
  if (!list || !active || !active.closest) return null;
  const row = active.closest('.filter-rule-item[data-rule-id]');
  if (!row || !isInside(list, row)) return null;
  const control = active.matches('input[type="checkbox"]')
    ? 'input[type="checkbox"]'
    : (active.matches('button[data-rule-action="delete"]') ? 'button[data-rule-action="delete"]' : '');
  return { ruleId: row.dataset.ruleId, control };
}

/** Re-focus the control `captureRuleFocus` remembered, once its row has been rebuilt. */
function restoreRuleFocus(list, saved) {
  if (!list || !saved || !saved.ruleId) return;
  const row = list.querySelector(`.filter-rule-item[data-rule-id="${CSS.escape(saved.ruleId)}"]`);
  if (row) {
    const target = saved.control ? row.querySelector(saved.control) : row;
    (target || row).focus?.({ preventScroll: true });
    return;
  }
  // The row is gone because the user deleted it. Focus fell to `<body>`, and a keydown there never
  // reaches the dialog's Tab trap — so the next Tab walked out behind the backdrop, where Enter
  // on 全部刷新 refetched every feed with the dialog still open. Move to a neighbour instead.
  (list.querySelector('.filter-rule-item[data-rule-id]') || els.filterPatternInput)
    ?.focus?.({ preventScroll: true });
}

/** The i18n key that explains one `compiledRules.problems` reason. */
function ruleProblemKey(reason) {
  if (reason === 'unsafe') return 'ruleProblemUnsafe';
  if (reason === 'flags') return 'ruleProblemFlags';
  return 'ruleProblemSyntax';
}

/**
 * Append the "this pattern cannot run as written" tag to a rule row.
 *
 * Shared by both rule lists: the compiler has always reported these in `compiledRules.problems`,
 * but only the *user* rule renderer displayed them. A built-in rule edited into something the
 * engine refuses therefore looked exactly like a healthy rule with no hits — for refused flags it
 * did nothing at all, and for an unsafe pattern it had been quietly downgraded to a literal search
 * that can never match what the user wrote.
 */
function appendRuleProblemTag(tags, reason) {
  if (!reason) return;
  const key = ruleProblemKey(reason);
  const tag = document.createElement('span');
  tag.className = 'rule-tag rule-tag-problem';
  tag.textContent = t(key);
  // Same text in the tooltip: the tag is only a few words long and truncated in a narrow panel.
  tag.title = t(key);
  tags.append(tag);
}

/**
 * One sample title, cut to a tooltip-sized string.
 *
 * `countBuiltinRuleMatches` hands over raw stored titles (512 chars each by the parser's limit),
 * and three of those make a tooltip nobody can read: the longest reproduced case was 1 751
 * characters for one rule. 40 code points is enough to recognise which article matched; the
 * ellipsis says it was cut instead of pretending the title ends there.
 *
 * `Array.from` iterates code points, not UTF-16 units: slicing a surrogate pair in half renders
 * U+FFFD and makes the tooltip look like an encoding bug.
 */
function truncateSampleTitle(raw) {
  const chars = Array.from(String(raw ?? ''));
  if (chars.length <= 40) return chars.join('');
  return `${chars.slice(0, 40).join('')}…`;
}

/** Built-in pack: collapsed by default, individually switchable, editable, never deletable. */
function renderBuiltinRulesList() {
  const rules = getBuiltinFilterRules(state.settings);
  const expanded = state.settings.builtinRulesExpanded === true;
  // Measure the pack against the stored articles so a rule that misfires on these
  // feeds is visible (12 hits) instead of invisible until something disappears.
  // Only worth paying for while the group is open.
  const hitsByRule = expanded ? builtinRuleHits() : new Map();
  // Keyed by rule id, exactly like the user list below: the compiler reports problems for the
  // whole resolved set (built-ins first), so one map serves both lists.
  const problemsByRule = new Map();
  for (const problem of compiledRules.problems || []) {
    if (problem && problem.id) problemsByRule.set(problem.id, problem.reason);
  }
  const frag = document.createDocumentFragment();

  for (const rule of rules) {
    const hits = hitsByRule.get(rule.id);
    const item = document.createElement('div');
    item.className = `filter-rule-item is-builtin is-editable${rule.enabled ? '' : ' is-disabled'}`;
    item.dataset.ruleId = rule.id;
    // Rows are the edit affordance: the whole card is clickable and keyboard reachable.
    item.tabIndex = 0;
    item.setAttribute('role', 'button');
    // The pattern is the rule's real contract: show it on hover, with an example title
    // when there is one, so "why did this disappear" has an answer.
    //
    // 样本标题进 tooltip 之前必须截断。`countBuiltinRuleMatches` 推的是
    // `String(article.title || '')`，而标题的存储上限是 512 字（解析器），一篇 CJK 长标题就
    // 足以把 tooltip 撑成几千字符：实测一条规则 3 个样本时 tooltip 长度 1751 字符、samples 4
    // 个。tooltip 是给「这条规则为什么命中」看的，不是给标题看的——40 个码点足够认出是哪篇。
    // 用 `Array.from` 按码点截，别按 UTF-16 码元切（那会把代理对劈成半个字符）。
    const sampleText = hits && hits.samples.length > 0
      ? t('ruleSampleHint', { list: hits.samples.map(truncateSampleTitle).join(' / ') })
      : '';
    item.title = [
      rule.pattern,
      sampleText,
      t('ruleClickToEdit'),
    ].filter(Boolean).join('\n');

    const toggle = document.createElement('input');
    toggle.type = 'checkbox';
    toggle.checked = rule.enabled;
    toggle.dataset.builtinAction = 'toggle';
    // The row is a `role="button"` edit affordance, so the checkbox has no <label> of its own:
    // without a name a screen reader announces "checkbox, checked" with no way to tell which
    // rule it belongs to.
    toggle.setAttribute('aria-label', t('ruleToggleLabel', { pattern: rule.pattern }));

    const info = document.createElement('div');
    info.className = 'filter-rule-info';

    const nameEl = document.createElement('div');
    nameEl.className = 'filter-rule-pattern';
    nameEl.textContent = t(rule.nameKey);

    const tags = document.createElement('div');
    tags.className = 'filter-rule-tags';

    const actionTag = document.createElement('span');
    actionTag.className = `rule-tag rule-tag-${rule.action}`;
    actionTag.textContent = filterActionLabel(rule.action);

    const builtinTag = document.createElement('span');
    builtinTag.className = 'rule-tag rule-tag-builtin';
    builtinTag.textContent = t('builtinRuleTag');

    tags.append(actionTag, builtinTag);

    if (rule.edited) {
      const editedTag = document.createElement('span');
      editedTag.className = 'rule-tag rule-tag-edited';
      editedTag.textContent = t('ruleEditedTag');
      tags.append(editedTag);
    }

    // A switched-off rule is not compiled at all, so it has no problem to report — the same
    // guard the user-rule list uses.
    appendRuleProblemTag(tags, rule.enabled === false ? null : problemsByRule.get(rule.id));

    if (hits && hits.count > 0) {
      const countTag = document.createElement('span');
      countTag.className = `rule-tag rule-tag-count${rule.enabled ? '' : ' is-muted'}`;
      countTag.textContent = rule.enabled
        ? t('ruleHitCount', { n: hits.count })
        : t('ruleHitCountOff', { n: hits.count });
      tags.append(countTag);
    }
    info.append(nameEl, tags);
    item.append(toggle, info);
    frag.appendChild(item);
  }

  const savedFocus = captureRuleFocus(els.filterBuiltinList);
  els.filterBuiltinList.replaceChildren(frag);
  restoreRuleFocus(els.filterBuiltinList, savedFocus);

  const enabledCount = rules.filter((rule) => rule.enabled).length;
  els.filterBuiltinHint.textContent = t('builtinRuleSummary', { on: enabledCount, total: rules.length });
  els.filterBuiltinHint.hidden = false;
  applyBuiltinExpanded(expanded);
}

/**
 * Keep the form's submit label and banner consistent with "create" vs "edit".
 *
 * Both controls it hides can be the one that was just activated, and a browser blurs a focused
 * element the moment it becomes `hidden`: `#filterCancelEditBtn` lives inside the edit banner that
 * leaving edit mode hides, and `#filterResetBtn` hides *itself* once 恢复默认 has dropped the
 * override it existed for. `activeElement` then falls to `<body>`, and the dialog's Tab trap only
 * sees keydowns that bubble to the modal — the next Tab walked out behind the backdrop, where
 * Enter on 全部刷新 refetched every feed with the dialog still open. Neither button is inside the
 * two rule lists, so `captureRuleFocus`/`restoreRuleFocus` never covered this path.
 *
 * The replacement has to be assigned *after* the `hidden` writes: the browser drops focus at the
 * assignment itself, so focusing first would be undone by the very next line.
 */
function updateFilterFormMode() {
  const editing = ui.editingRule;
  const active = document.activeElement;
  els.filterSubmitBtn.textContent = editing ? t('filterSaveEdit') : t('filterAddBtn');
  const hideBanner = !editing;
  const hideReset = !(editing && editing.builtin && editing.edited);
  // Only while the panel is on screen: `applyI18nIfNeeded` calls this from every render, and a
  // closed dialog must not pull focus into a control nobody can see.
  const losingFocus = els.filterModal?.hidden === false
    && ((hideBanner && active === els.filterCancelEditBtn)
      || (hideReset && active === els.filterResetBtn));
  els.filterEditBanner.hidden = hideBanner;
  els.filterResetBtn.hidden = hideReset;
  if (losingFocus) els.filterPatternInput.focus();
  if (!editing) {
    els.filterEditLabel.textContent = '';
    return;
  }
  els.filterEditLabel.textContent = editing.builtin
    ? t('filterEditingBuiltin', { name: t(editing.nameKey) })
    : t('filterEditingRule', { pattern: editing.pattern });
}

/** The scope list is rebuilt on open; a rule pointing at a removed feed still needs an option. */
function syncScopeOption(feedId) {
  const value = typeof feedId === 'string' ? feedId : '';
  if (!value) return;
  const exists = Array.from(els.filterScopeSelect.options).some((opt) => opt.value === value);
  if (exists) return;
  const opt = document.createElement('option');
  opt.value = value;
  opt.textContent = t('unknownFeed');
  opt.dataset.ephemeral = '1';
  els.filterScopeSelect.appendChild(opt);
}

function startRuleEdit(rule, isBuiltin) {
  ui.editingRule = {
    id: rule.id,
    builtin: isBuiltin,
    edited: isBuiltin ? rule.edited === true : false,
    nameKey: rule.nameKey || '',
    pattern: (rule.pattern || '').slice(0, 40),
  };
  els.filterPatternInput.value = rule.pattern || '';
  els.filterFieldSelect.value = rule.field || 'all';
  els.filterActionSelect.value = rule.action || 'hide';
  syncScopeOption(rule.feedId);
  els.filterScopeSelect.value = rule.feedId || '';
  updateFilterFormMode();
  els.filterPatternInput.focus();
}

/**
 * Leave "edit this rule" mode and blank the form.
 *
 * @param {boolean} [resetScope=false] also reset the feed scope. `startRuleEdit` writes the
 *   edited rule's `feedId` into that control, and the cancel paths used to reset the other
 *   three fields but not this one — so "cancel edit → type a new keyword → 添加规则" silently
 *   created a rule scoped to the *previous* rule's feed, which then never matched anything
 *   else and showed no hint about why. The modal *opening* path must not pass `true`: it seeds
 *   the scope from the current view right before calling this.
 */
function cancelRuleEdit(resetScope = false) {
  const wasEditing = ui.editingRule !== null;
  ui.editingRule = null;
  if (!wasEditing) {
    if (resetScope) els.filterScopeSelect.value = '';
    updateFilterFormMode();
    return;
  }
  els.filterPatternInput.value = '';
  els.filterFieldSelect.value = 'all';
  els.filterActionSelect.value = 'hide';
  if (resetScope) els.filterScopeSelect.value = '';
  updateFilterFormMode();
}

/**
 * Both rule lists, rebuilt only while the rules modal is on screen. Rule saves arrive from
 * the background in the background too, and `countBuiltinRuleMatches` walks every stored
 * article per rule, so rendering a closed panel is pure waste.
 */
function refreshRulePanels() {
  if (!els.filterModal || els.filterModal.hidden) return;
  renderFilterRulesList();
  renderBuiltinRulesList();
}

function renderFilterRulesList() {
  // 捕获必须在**任何** `replaceChildren` 之前，空状态分支也不例外。
  //
  // 删掉最后一条规则走的就是空状态分支：被删除的那个删除按钮正持有焦点，`replaceChildren`
  // 把它移出文档，浏览器按 focus fixup 规则把 `activeElement` 修回 `<body>`。而
  // `trapTabKey` 绑在 `#filterModal` 上——焦点在 `<body>` 时 `keydown` 根本不派发到 modal，
  // 下一次 Tab 直接走出对话框落到背景页面的「全部刷新」上。所以 `savedFocus` 在函数开头就
  // 取，空状态分支也要走一遍 `restoreRuleFocus`（它在行不存在时落到 `filterPatternInput`，
  // 正是「列表空了」该去的地方）。
  const savedFocus = captureRuleFocus(els.filterRulesList);
  if (state.filterRules.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'filter-rules-empty';
    empty.textContent = t('filterEmptyList');
    els.filterRulesList.replaceChildren(empty);
    restoreRuleFocus(els.filterRulesList, savedFocus);
    return;
  }

  // A rule the engine could not run as written (catastrophic backtracking, bad syntax, an
  // unsupported flag) is reported on its own row. The compiler has always collected these in
  // `compiledRules.problems`, but nothing displayed them: a downgraded rule looked exactly like
  // a rule with no hits, and "my rule does nothing" had no explanation anywhere in the UI.
  const problemsByRule = new Map();
  for (const problem of compiledRules.problems || []) {
    if (problem && problem.id) problemsByRule.set(problem.id, problem.reason);
  }

  const frag = document.createDocumentFragment();
  for (const rule of state.filterRules) {
    const item = document.createElement('div');
    item.className = `filter-rule-item is-editable${rule.enabled === false ? ' is-disabled' : ''}`;
    item.dataset.ruleId = rule.id;
    item.tabIndex = 0;
    item.setAttribute('role', 'button');
    item.title = `${rule.pattern}\n${t('ruleClickToEdit')}`;

    const toggle = document.createElement('input');
    toggle.type = 'checkbox';
    toggle.checked = rule.enabled !== false;
    toggle.dataset.ruleAction = 'toggle';
    // Same reason as the built-in rows above: the checkbox needs its own accessible name.
    toggle.setAttribute('aria-label', t('ruleToggleLabel', { pattern: rule.pattern }));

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

    appendRuleProblemTag(tags, rule.enabled === false ? null : problemsByRule.get(rule.id));
    info.append(patternEl, tags);

    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'mini-btn';
    delBtn.dataset.ruleAction = 'delete';
    setIcon(delBtn, 'close');
    // 名字里带上规则本身，不只是动作。
    //
    // 10 条规则时屏幕阅读器听到的是 10 个完全同名的「删除, 按钮」，而删除既没有 toast 也没有
    // 撤销——按错了没有任何反馈。这与卡片星标按钮的无障碍名称是同一个写法：动作 + 冒号 +
    // 它作用的那一条。
    //
    // 只改 aria-label，**不动**行上的 `role="button"`：`captureRuleFocus` / `restoreRuleFocus`
    // 按 `.filter-rule-item[data-rule-id]` 找行、`ruleRowFromEvent` 靠 `closest()` 判断点在
    // 哪一行，两者都不看 role；但行本身是「点行=编辑」的键盘入口（Enter/空格），把它改成
    // 普通容器需要新增一个显式「编辑」按钮，那是一次真正的交互重设计——收益（嵌套交互的
    // 语义瑕疵）远小于把一个已经有测试守着的键盘路径改坏的风险。
    setLabel(delBtn, `${t('delete')}: ${rule.pattern}`);

    item.append(toggle, info, delBtn);
    frag.appendChild(item);
  }
  // `savedFocus` was taken at the top of the function: the empty-state branch above needs it too,
  // and a second `captureRuleFocus()` here would read `<body>` after the first one had already been
  // invalidated by nothing — one capture, one restore per render.
  els.filterRulesList.replaceChildren(frag);
  restoreRuleFocus(els.filterRulesList, savedFocus);
}

/**
 * Rebuild the rule form's feed-scope options.
 *
 * Split out of `openFilterModal` because the option labels are translated by JS: a language
 * switch left them in the previous language while every other node on the page changed. Also
 * re-run by `applyI18nIfNeeded`, which makes it idempotent (the current selection is preserved).
 */
function renderFilterScopeOptions() {
  const previous = els.filterScopeSelect.value;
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
  // 重建之后必须把临时 option 也重建回来，否则规则会静默扩大到全库。
  //
  // `syncScopeOption` 会给「指向已删除订阅源」的规则注入一个 `data-ephemeral` 选项，而
  // 这里无条件 `replaceChildren` 只重建 `state.feeds` 里有的源。`applyI18nIfNeeded()` 会调用
  // 本函数，于是：编辑一条 scope 指向已删源 f_gone 的规则 → 另一个标签页切语言 → 下拉框
  // 回落成 `""`（全部）→ 保存后 `feedId: ""`，规则的生效范围从那个源**静默扩大**到全库，
  // 一次切语言就能让过滤规则开始吃掉别的源的文章。实测 `scope value = "f_gone"` →
  // 切语言后 `""`。
  //
  // 先重建临时项再设值：`value` 的赋值必须在选项存在之后，否则浏览器会把它当成不存在的值
  // 而回落。
  if (previous) syncScopeOption(previous);
  els.filterScopeSelect.value = previous;
}

function openFilterModal() {
  rememberFocus();
  renderFilterScopeOptions();
  if (ui.view.startsWith('feed:') && feedById.has(ui.view.slice(5))) {
    els.filterScopeSelect.value = ui.view.slice(5);
  } else {
    els.filterScopeSelect.value = '';
  }
  // Every open starts in "create" mode with the built-in group at its remembered state.
  cancelRuleEdit();
  renderBuiltinRulesList();
  renderFilterRulesList();
  els.filterModal.hidden = false;
  els.filterPatternInput.focus();
}

/** Keep a non-standard stored interval visible (and re-savable) instead of silently resetting it. */
function syncIntervalOptions(minutes) {
  const value = String(minutes);
  // Drop a previously injected custom option so it cannot linger as a dead entry.
  for (const opt of Array.from(els.settingInterval.options)) {
    if (opt.dataset.custom === '1' && opt.value !== value) opt.remove();
  }
  // 已存在的自定义选项也要重写文案：它由 `t('intervalCustom', …)` 生成，语言一换就得跟着
  // 换，而这个函数是唯一知道「哪个 option 是自定义的」的地方。
  const existing = Array.from(els.settingInterval.options).find((opt) => opt.value === value);
  if (existing) {
    if (existing.dataset.custom === '1') {
      existing.textContent = t('intervalCustom', { n: minutes });
    }
  } else {
    const opt = document.createElement('option');
    opt.value = value;
    opt.dataset.custom = '1';
    opt.textContent = t('intervalCustom', { n: minutes });
    els.settingInterval.appendChild(opt);
  }
  els.settingInterval.value = value;
}

/** Re-apply the persisted visual settings (used when the modal is dismissed). */
function restoreSettingsPreview() {
  applyContentWidth(state.settings.contentWidth);
  applyFontSize(state.settings.fontSize);
}

/**
 * Hide a dialog and hand focus back to whatever opened it. Kept separate from `closeModal`
 * because the save handlers close their own dialog after a successful write.
 */
function hideModal(id) {
  const target = MODALS[id];
  if (!target) return;
  target.hidden = true;
  const back = modalReturnFocus;
  modalReturnFocus = null;
  if (back && back.isConnected !== false && typeof back.focus === 'function') {
    try {
      back.focus();
    } catch (_) {
      // The opener is gone (row rebuilt while the dialog was open); focus stays put.
    }
  }
}

/**
 * True while a subscribe request is in flight.
 *
 * That write cannot be cancelled, and its reply lands later: Esc, the × button, 取消 or a
 * backdrop click used to dismiss the dialog during the fetch, after which the held reply
 * reported "已成功订阅" for a form the user believed they had abandoned. The dialog now stays
 * on screen until the reply is in (the success/failure paths below close it themselves).
 */
let submittingFeed = false;

/**
 * True while a settings write is in flight.
 *
 * Same shape as `submittingFeed`, and for the same reason: the write cannot be cancelled and its
 * reply lands later, applying the values it carries. Closing the dialog meanwhile ran
 * `restoreSettingsPreview()` — which puts the *stored* font size and content width back — and then
 * the reply applied the new ones, so "取消 after 保存" left the settings changed anyway (reproduced:
 * click 保存 then immediately 取消 → the preview reverts, the reply re-applies it, the store keeps
 * the new value). The dialog now stays on screen until the reply is in; the save handler closes it
 * itself.
 */
let savingSettings = false;

/** Close a modal by id, undoing any live preview the settings modal applied. */
function closeModal(id) {
  const target = MODALS[id];
  if (!target) return;
  if (id === 'feedModal' && submittingFeed) return;
  // 写进行中不许关：规则面板同理（`savingRules` 期间 Esc 会关掉对话框，而那次
  // `UPDATE_SETTINGS` 还没落地）。`feedModal` 的守卫在上面，这里补上另外两个。
  if (id === 'settingsModal' && savingSettings) return;
  if (id === 'filterModal' && savingRules) return;
  hideModal(id);
  if (id === 'settingsModal') restoreSettingsPreview();
  if (id === 'filterModal') cancelRuleEdit(true);
}

/**
 * Storage readout in the maintenance row: how much the store holds, so "clean up read
 * articles" is a decision instead of a guess.
 */
async function updateStorageSummary() {
  if (!els.storageSummary) return;
  try {
    const bytes = await getStorageUsage();
    els.storageSummary.textContent = t('storageUsage', {
      articles: state.articles.length,
      feeds: state.feeds.length,
      size: formatFileSize(bytes),
    });
  } catch (err) {
    // A missing/broken storage API must not turn opening the settings into an error toast.
    console.warn('[Lumina RSS] storage summary unavailable', err);
  }
}

/**
 * The retention limit as the settings dialog normalises it.
 *
 * The number input takes free text, so the snapshot taken when the dialog opens and the patch
 * built when it is saved have to agree on the same clamp — otherwise one typed value could count
 * as "changed" on one side and unchanged on the other.
 */
function formRetentionLimit(rawValue) {
  return Math.max(
    ARTICLE_RETENTION_LIMITS.min,
    Math.min(
      ARTICLE_RETENTION_LIMITS.max,
      Number(rawValue) || DEFAULT_MAX_ARTICLES_PER_FEED
    )
  );
}

/**
 * What the settings dialog showed when it was opened.
 *
 * 保存 posts only the keys that differ — but it used to diff against `state.settings` as it
 * stands *at the click*, and that object is replaced by every settings echo. A key the dialog
 * never touched but another context changed while it was open therefore looked "different", and
 * the stale form value was written back over that change (reproduced: open on 中号 → another tab
 * stores 大号 → click 保存 without touching anything → `[{ fontSize: 'medium' }]` goes out and
 * the stored value is 中号 again). The baseline has to be the form as it opened, so a field
 * nobody edited is never written no matter what happened to `state.settings` meanwhile.
 */
let settingsFormSnapshot = null;

async function openSettingsModal() {
  rememberFocus();
  els.settingFontSize.value = state.settings.fontSize;
  els.settingShowFavicons.checked = state.settings.showFavicons !== false;
  els.settingContentWidth.value = state.settings.contentWidth || 'medium';
  els.settingClickAction.value = state.settings.clickAction || 'popup';
  syncIntervalOptions(state.settings.refreshInterval);
  els.settingMaxArticles.value = String(
    state.settings.maxArticlesPerFeed || DEFAULT_MAX_ARTICLES_PER_FEED
  );
  els.settingAutoPrune.value = String(state.settings.autoPruneDays || 0);
  els.settingOpenUnread.checked = state.settings.openUnread === true;
  els.settingAutoMarkRead.checked = Boolean(state.settings.autoMarkRead);
  els.settingNotifyNew.checked = Boolean(state.settings.notifyNew);
  // Read the baseline back *from the form* rather than copying `state.settings`: the two differ
  // wherever a control cannot represent the stored value (an absent `showFavicons` shows as a
  // checked box, a missing `autoPruneDays` as 不清理), and a copy would then report those fields as
  // edited on the very first save. `tests/extension.test.mjs` asserts that every `setting…`
  // control is both loaded here and written back in the save handler, so this list and the one in
  // `saveSettingsBtn` are already tied together.
  settingsFormSnapshot = {
    fontSize: els.settingFontSize.value,
    contentWidth: els.settingContentWidth.value,
    showFavicons: els.settingShowFavicons.checked,
    clickAction: els.settingClickAction.value,
    refreshInterval: Number(els.settingInterval.value) || 0,
    maxArticlesPerFeed: formRetentionLimit(els.settingMaxArticles.value),
    autoPruneDays: Number(els.settingAutoPrune.value) || 0,
    openUnread: els.settingOpenUnread.checked,
    autoMarkRead: els.settingAutoMarkRead.checked,
    notifyNew: els.settingNotifyNew.checked,
  };
  els.settingsModal.hidden = false;
  updateStorageSummary();
  // The other dialogs focus their first field; this one has no obvious input, so land on
  // the first control and let Tab/arrow keys take over from there.
  els.settingFontSize.focus();
}

// The tooltip carries the last refresh time, which advances without any other change to the
// sidebar. Rebuilding it for the row under the pointer costs one lookup instead of a repaint.
let hoveredFeedId = null;
on(els.feedTree, 'mouseover', (e) => {
  const row = e.target && e.target.closest ? e.target.closest('.feed-row[data-feed-id]') : null;
  const feedId = row ? row.dataset.feedId : '';
  if (!feedId || feedId === hoveredFeedId) return;
  hoveredFeedId = feedId;
  const name = row.querySelector('.feed-name');
  const badge = feedRowEls.get(feedId)?.badge;
  if (name) name.title = feedTooltip(feedById.get(feedId), badge ? Number(badge.textContent) || 0 : 0);
});
on(els.feedTree, 'mouseleave', () => { hoveredFeedId = null; });

/**
 * Refresh one feed and report the outcome. Shared by the sidebar icon, the feed title on an
 * article card and the right-click menu.
 */
const refreshingFeedIds = new Set();

async function refreshFeed(feedId) {
  // Icon, card title, header and menu can all point at the same feed: a double click must
  // not turn into two fetches (and two "up to date" toasts).
  if (!feedById.has(feedId) || refreshingFeedIds.has(feedId)) return;
  refreshingFeedIds.add(feedId);
  try {
    showToast(t('refreshing'));
    const res = await sendMessage({ type: 'REFRESH_FEEDS', feedId });
    showToast(refreshSummary(res, 1));
    await reloadAfterRefresh();
  } finally {
    refreshingFeedIds.delete(feedId);
  }
}

/** Unsubscribe, updating the local view before the background confirms. */
async function deleteFeedFromReader(feedId) {
  const feed = feedById.get(feedId);
  if (!feed) return;
  if (!window.confirm(t('confirmDeleteFeed', { title: feed.title }))) {
    // 取消 = 什么都没发生，但焦点已经没了：菜单项在 `closeFeedMenu()` 里被隐藏，浏览器随即
    // 把它 blur 掉，`document.activeElement` 变成 `<body>`。`runFeedMenuAction` 对 delete 传
    // 的是 `closeFeedMenu(false)`（删除成功时行会消失，不该还原焦点），于是取消路径也没人
    // 补这一步——实测 `menu hidden: true`、`feed kept: true`、`focus after 取消: <body>`，
    // 下一次 Tab 从文档顶端重来。对照「刷新」动作（`closeFeedMenu(true)`）焦点正确回到行。
    //
    // 只在**取消**时补：确认删除时行本来就要消失，把焦点放到一个即将被删掉的行上是错的。
    // （浏览器行为：`confirm()` 期间焦点由浏览器接管，返回后仍是 `<body>`；测试里用显式
    // `blur()` 模拟。）
    feedRowEls.get(feedId)?.row?.focus?.();
    return;
  }
  state.feeds = state.feeds.filter((f) => f.id !== feedId);
  state.articles = state.articles.filter((a) => a.feedId !== feedId || isPinnedArticle(a));
  state.filterRules = state.filterRules.filter((r) => r.feedId !== feedId);
  rebuildIndexes();
  if (ui.selectedArticleId && !articleById.has(ui.selectedArticleId)) {
    ui.selectedArticleId = null;
    ui.renderedArticleId = null;
  }
  clearBodyCache();
  renderAll();
  const res = await sendMessage({ type: 'DELETE_FEED', feedId });
  if (!res?.ok) await reportWriteFailure();
}

/**
 * Bulk "read" for one subscription, reached from its context menu. The ids are sent as one
 * batch so the background performs a single flags write and one badge recompute.
 */
async function markFeedRead(feedId) {
  const targets = state.articles.filter((art) => art.feedId === feedId && !art.read);
  if (targets.length === 0) {
    showToast(t('markFeedReadEmpty'));
    return;
  }
  for (const art of targets) art.read = true;
  const ids = targets.map((art) => art.id);
  // Register the ids as in flight before painting. `overlayOptimisticMarks` only protects ids
  // in these two sets, so without this a `articleFlags` echo landing in the window between the
  // repaint and the reply (another reader tab, a finishing refresh) put every row straight back
  // to unread — the sidebar badge and the list then contradicted each other.
  for (const id of ids) inflightReadIds.add(id);
  const release = () => { for (const id of ids) inflightReadIds.delete(id); };
  updateSidebarCounts();
  renderArticleList();
  renderReaderPane(false).catch(() => {});
  let res;
  try {
    res = await sendMessage({ type: 'MARK_ARTICLES_READ', articleIds: ids });
  } finally {
    // Released *before* any rollback: `reportWriteFailure` reloads the store, and the overlay
    // would otherwise re-apply the marks this write just failed to save.
    release();
  }
  if (!res?.ok) {
    await reportWriteFailure();
    return;
  }
  showToast(t('markFeedReadDone', { count: targets.length }));
}

/** Copy the (canonical) feed address, for pasting into another reader. */
async function copyFeedUrl(feedId) {
  const feed = feedById.get(feedId);
  if (!feed || !isSafeHttpUrl(feed.url)) return;
  try {
    await navigator.clipboard.writeText(feed.url);
    showToast(t('feedUrlCopied'));
  } catch (_) {
    // Clipboard permission denied: nothing was copied, so say so instead of lying.
    showToast(t('genericError'));
  }
}

function editFeedFromReader(feedId) {
  const feed = feedById.get(feedId);
  if (!feed) return;
  // The menu button that had focus is hidden by `closeFeedMenu()`, so `openFeedModal` would
  // remember `<body>` as the return target. Hand it the row instead.
  const row = feedRowEls.get(feedId)?.row || null;
  openFeedModal(feed);
  if (row) modalReturnFocus = row;
}

function openFeedView(feedId) {
  if (feedById.has(feedId)) setView(`feed:${feedId}`);
}

/* ------------------------------------------------------------------ feed menu */
/**
 * Subscriptions expose refresh / edit / delete through a right-click menu (Shift+F10 or the
 * context-menu key from the keyboard). The row itself carries no hover buttons any more, so
 * a row click always means "open this feed" and its icon means "refresh it".
 */
let feedMenuFeedId = null;

function closeFeedMenu(restoreFocus = false) {
  if (!els.feedMenu || els.feedMenu.hidden) return;
  els.feedMenu.hidden = true;
  const feedId = feedMenuFeedId;
  feedMenuFeedId = null;
  if (restoreFocus && feedId) feedRowEls.get(feedId)?.row?.focus?.();
}

function openFeedMenu(feedId, x, y, anchorRow = null) {
  if (!els.feedMenu || !feedById.has(feedId)) return;
  feedMenuFeedId = feedId;
  els.feedMenu.hidden = false;
  // Measure after showing so the clamp uses the real size; the fallbacks cover the first
  // paint and headless runs where layout is unavailable.
  const box = els.feedMenu.getBoundingClientRect?.() || { width: 0, height: 0 };
  const width = box.width || 184;
  const height = box.height || 196;
  const viewportW = window.innerWidth || 1024;
  const viewportH = window.innerHeight || 768;
  const margin = 8;
  let left = x;
  let top = y;
  if (anchorRow && !x && !y) {
    // Shift+F10 reports (0,0): anchor the menu to the row instead of the viewport corner.
    const rowBox = anchorRow.getBoundingClientRect();
    left = rowBox.left + 12;
    top = rowBox.bottom - 2;
  }
  els.feedMenu.style.left = `${Math.max(margin, Math.min(left, viewportW - width - margin))}px`;
  els.feedMenu.style.top = `${Math.max(margin, Math.min(top, viewportH - height - margin))}px`;
  els.feedMenu.querySelector('[data-menu-action]')?.focus?.();
}

/**
 * Dispatch one menu item. Async and awaited by the click handler on purpose: the actions
 * below hit the network and rewrite the store, and a rejection that nobody awaits would
 * surface as an unhandled promise instead of the error toast every other path shows.
 */
async function runFeedMenuAction(action) {
  const feedId = feedMenuFeedId;
  // Restore focus for the actions that keep the row, and only for those: the focused menu item
  // is inside the popup that is about to be hidden, so the browser blurs it and
  // `document.activeElement` becomes `<body>` — the next Tab then restarts at the top of the
  // document. Edit opens a dialog (which takes focus) and delete removes the row, so neither
  // wants the row focused underneath.
  closeFeedMenu(action !== 'edit' && action !== 'delete');
  if (!feedId || !action) return;
  if (action === 'refresh') await refreshFeed(feedId);
  else if (action === 'markRead') await markFeedRead(feedId);
  else if (action === 'copyUrl') await copyFeedUrl(feedId);
  else if (action === 'edit') editFeedFromReader(feedId);
  else if (action === 'delete') await deleteFeedFromReader(feedId);
}

on(els.feedTree, 'contextmenu', (e) => {
  const row = e.target && e.target.closest ? e.target.closest('.feed-row[data-feed-id]') : null;
  if (!row) return;
  e.preventDefault();
  const byKeyboard = e.clientX === 0 && e.clientY === 0;
  openFeedMenu(row.dataset.feedId, byKeyboard ? 0 : e.clientX, byKeyboard ? 0 : e.clientY, row);
});

on(els.feedMenu, 'click', async (e) => {
  const item = e.target && e.target.closest ? e.target.closest('[data-menu-action]') : null;
  if (item) await runFeedMenuAction(item.dataset.menuAction);
});

on(els.feedMenu, 'keydown', (e) => {
  const items = Array.from(els.feedMenu.querySelectorAll('[data-menu-action]'));
  if (items.length === 0) return;
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault();
    const index = items.indexOf(document.activeElement);
    const step = e.key === 'ArrowDown' ? 1 : -1;
    items[(index + step + items.length) % items.length]?.focus?.();
  }
});

on(els.feedMenu, 'focusout', (e) => {
  // Focus leaving the menu (Tab past the last item, or a click elsewhere) closes it.
  const next = e.relatedTarget;
  if (!next || !els.feedMenu.contains || !els.feedMenu.contains(next)) closeFeedMenu();
});

on(document, 'pointerdown', (e) => {
  if (!els.feedMenu || els.feedMenu.hidden) return;
  if (e.target && e.target.closest && e.target.closest('#feedMenu')) return;
  closeFeedMenu();
});

on(els.feedTree, 'scroll', () => closeFeedMenu());

// Event delegation for feed sidebar
on(els.feedTree, 'click', async (e) => {
  const row = e.target && e.target.closest ? e.target.closest('.feed-row[data-feed-id]') : null;
  if (!row) return;
  const feedId = row.dataset.feedId;
  // The icon refreshes; anywhere else in the row opens the feed.
  if (e.target.closest('[data-feed-refresh]')) {
    await refreshFeed(feedId);
    return;
  }
  openFeedView(feedId);
});

on(els.feedTree, 'keydown', (e) => {
  if (e.key !== 'Enter' && e.key !== ' ') return;
  const row = e.target && e.target.closest ? e.target.closest('.feed-row[data-feed-id]') : null;
  if (!row) return;
  // Enter / Space on the row's own button belongs to the button (it is a real <button> that
  // refreshes the feed); claiming the key here would open the feed view instead.
  if (e.target.closest('[data-feed-refresh]')) return;
  e.preventDefault();
  openFeedView(row.dataset.feedId);
});

/**
 * Enter / Space on a focused card opens it, exactly like a click.
 *
 * The card is a `role="button"`, so it has to answer the two keys a button answers. Arrow keys
 * are deliberately left alone: the document-level handler already moves the selection with
 * J/K and the arrows, and stopping them here would fight it.
 */
on(els.articleList, 'keydown', async (e) => {
  if (e.key !== 'Enter' && e.key !== ' ') return;
  const card = e.target && e.target.closest ? e.target.closest('.article-card[data-article-id]') : null;
  if (!card) return;
  // A star / keep / refilter button inside the card handles its own activation.
  if (e.target.closest('button')) return;
  e.preventDefault();
  await selectArticle(card.dataset.articleId);
});

// Event delegation for article list
on(els.articleList, 'click', async (e) => {
  if (e.target.closest('[data-list-action="load-more"]')) {
    ui.visibleLimit += PAGE_SIZE;
    renderArticleList();
    return;
  }
  if (e.target.closest('[data-list-action="show-hidden"]')) {
    setView('hidden');
    return;
  }
  if (e.target.closest('[data-list-action="show-all"]')) {
    setView('all');
    return;
  }
  const card = e.target.closest('.article-card[data-article-id]');
  if (!card) return;
  const articleId = card.dataset.articleId;
  if (e.target.closest('[data-card-action="star"]')) {
    await toggleArticleStar(articleId);
    return;
  }
  if (e.target.closest('[data-card-action="keep"]')) {
    await setFilterExempt(articleId, true);
    return;
  }
  if (e.target.closest('[data-card-action="refilter"]')) {
    await setFilterExempt(articleId, false);
    return;
  }
  await selectArticle(articleId);
});

for (const btn of navItems) {
  on(btn, 'click', () => setView(btn.dataset.view));
}

for (const pill of filterPills) {
  on(pill, 'click', () => {
    ui.filter = pill.dataset.filter;
    ui.visibleLimit = PAGE_SIZE;
    renderArticleList();
  });
}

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

/** Re-derive everything that depends on the rule set, after a rule was added/edited/removed. */
async function afterRuleChange(articlesChanged) {
  if (articlesChanged) {
    await reloadState(); // repaints the rule panels too, when the modal is open
    return;
  }
  rebuildIndexes();
  updateFilterRuleBadge();
  updateSidebarCounts();
  renderArticleList();
  renderReaderPane(false).catch(() => {});
  refreshRulePanels();
}

/** Persist an edit: built-ins become an override, user rules are rewritten in place. */
async function saveRuleEdit(values) {
  const editing = ui.editingRule;
  if (!editing) return;

  if (editing.builtin) {
    const edit = buildBuiltinRuleEdit(editing.id, values);
    const nextEdits = { ...state.settings.builtinRuleEdits };
    // Only the fields that actually differ are stored, so "click then save" is a no-op.
    //
    // A *removal* has to be expressed as an explicit `null`, not by deleting the key:
    // `saveSettings` reconciles the patch into the stored map entry by entry (a `null` means
    // "drop this rule's edit", an absent key means "leave it alone"), so deleting the key sent
    // nothing at all. Saving the shipped pattern back therefore looked like it worked — the
    // toast said the rule was restored — while the override stayed in storage and the row kept
    // its 已修改 tag.
    nextEdits[editing.id] = edit || null;
    const res = await sendMessage({ type: 'UPDATE_SETTINGS', settings: { builtinRuleEdits: nextEdits } });
    if (!res?.ok) {
      showToast(t('genericError'));
      return;
    }
    state.settings = res.settings;
    // `true` clears the feed scope, exactly like the cancel button: this is a "done editing"
    // path, and leaving the scope behind meant the *next* rule created from the form was silently
    // bound to the feed the previous rule was edited for.
    cancelRuleEdit(true);
    await afterRuleChange(res.articlesChanged);
    showToast(t('builtinRuleSaved'));
    return;
  }

  const nextRules = state.filterRules.map((rule) => (rule.id === editing.id ? { ...rule, ...values } : rule));
  const res = await sendMessage({
    type: 'SAVE_FILTER_RULES',
    rules: nextRules,
    applyToExisting: values.action === 'markRead' || values.action === 'star',
  });
  if (!res?.ok) {
    showToast(t('genericError'));
    return;
  }
  state.filterRules = res.filterRules;
  // `true`: see the builtin save above — a finished edit must not leave its feed scope behind.
  cancelRuleEdit(true);
  await afterRuleChange(res.articlesChanged);
  showToast(t('ruleUpdated'));
}

/**
 * Serialise rule writes, and take the controls out of play while one is in flight.
 *
 * Every path below posts the *whole* rule array, built from the snapshot in `state.filterRules`
 * (the store keeps one array, not a per-rule patch). Two writes that overlap therefore both
 * carry the pre-click snapshot, and whichever reply lands last wins — the other rule is gone.
 * A write in flight now disables the form's submit button and the row controls instead of
 * letting a second one start from a stale array.
 */
let savingRules = false;

/**
 * Serialises the built-in rule switches without dropping any of them.
 *
 * `withRuleWrite` is the wrong tool here: it *discards* a second call while busy, and two
 * switches a few milliseconds apart must both land (README「内置规则的开关只提交变化的那一个键」,
 * pinned by `tests/reader.dom.test.mjs`). They write one key each and `saveSettings` deep-merges,
 * so order does not matter — what F8 is about is that they used to be *in flight at the same
 * time*, two overlapping `UPDATE_SETTINGS` writes. Chaining folds them into a sequence, so at most
 * one is ever open, and neither is lost.
 */
let builtinToggleChain = Promise.resolve();

function setRuleControlsBusy(busy) {
  els.filterSubmitBtn.disabled = busy;
  // 表单区的另外两个按钮也要跟着走：它们不在两个规则列表里，旧代码从来没碰过它们。
  //
  // `filterResetBtn`（恢复默认）与 `filterCancelEditBtn`（取消编辑）都能在写进行中被点到：
  // 前者会在 `withRuleWrite` 的重入早退里拿到 `undefined`，被当成失败弹泛化错误（实测点
  // 「恢复默认」→ `withRuleWrite` 返回 `undefined` → `genericError`）；后者会在一次
  // `UPDATE_SETTINGS` 还没落地时把表单清空。`filterResetBtn` 只在实际可见时才 disable，
  // 否则 `updateFilterFormMode()` 下一次会把它重新显示成一个禁用按钮。
  if (els.filterResetBtn) els.filterResetBtn.disabled = busy;
  if (els.filterCancelEditBtn) els.filterCancelEditBtn.disabled = busy;
  // Every row control follows the busy flag directly. The built-in pack used to be gated on a
  // master switch as well (so un-busying could not re-enable a switch inside a disabled pack);
  // that switch is gone, so `busy` is now the only reason a row control is disabled.
  //
  // …except the control that currently holds the keyboard focus.
  //
  // 在浏览器里给一个持有焦点的控件设 `disabled` 会立刻把它 blur 掉，`document.activeElement`
  // 变成 `<body>`；`captureRuleFocus()` 随后读到 `<body>` 就返回 null，`restoreRuleFocus()`
  // 直接 return，而 `trapTabKey` 绑在 modal 上——焦点在 `<body>` 时 keydown 根本不派发到
  // modal，下一次 Tab 就走出对话框落到背景里的「全部刷新」上。实测（浏览器行为，测试里用
  // 显式 `el.blur()` 模拟）：`before toggle: focus = INPUT@r_b` → `after toggle: focus =
  // <body>`、`rebuilt checkbox is focused? false`、`the dialog Tab trap fired? false`、
  // `first Tab stop inside <body>: refreshAllBtn | in the dialog? false`。删除按钮同理。
  //
  // 保留焦点控件是安全的：所有行内处理器在动手之前都先查 `savingRules`，所以它不可能
  // 触发第二次写入——disable 在这里的作用只是"别让人误以为还能点"，而不是互斥本身。
  for (const list of [els.filterRulesList, els.filterBuiltinList]) {
    if (!list) continue;
    for (const el of list.querySelectorAll('button, input[type="checkbox"]')) {
      if (busy && el === document.activeElement) continue;
      el.disabled = busy;
    }
    // 行本身也是编辑入口，而 `disabled` 对 `<div role="button">` 无效——上面那个选择器从来
    // 没碰到过它。状态改用 `aria-disabled` 表达（对辅助技术可见），行为上的互斥由
    // `editRuleFromRow` 里的 `savingRules` 守卫保证。不改成真 `<button disabled>`：那会在
    // 赋值那一刻 blur 掉持有焦点的行，正是第 14 轮 F6 的教训。
    for (const row of list.querySelectorAll('.filter-rule-item[data-rule-id]')) {
      if (busy) row.setAttribute('aria-disabled', 'true');
      else row.removeAttribute('aria-disabled');
    }
  }
}

/**
 * Run one rule write with the guard held; a second call while busy is a no-op.
 *
 * Returns `null` — not `undefined` — for the ignored call, and callers must treat that as
 * "nothing happened", not as a failed write. `undefined` used to be indistinguishable from
 * `sendMessage` failing without a reply, so 恢复默认 during an in-flight write toasted
 * 操作失败 even though the click had simply been ignored (reproduced: click 保存 then 恢复默认
 * → `genericError` over a form that was still in edit mode). The ignored call now says so
 * explicitly.
 */
async function withRuleWrite(task) {
  if (savingRules) return null;
  savingRules = true;
  setRuleControlsBusy(true);
  try {
    return await task();
  } finally {
    savingRules = false;
    setRuleControlsBusy(false);
  }
}

on(els.filterRuleForm, 'submit', async (e) => {
  e.preventDefault();
  // A second submit during a held write would post the same snapshot again; see withRuleWrite.
  if (savingRules) return;
  const pattern = els.filterPatternInput.value.trim();
  if (!pattern) return;

  const values = {
    pattern,
    field: els.filterFieldSelect.value || 'all',
    feedId: els.filterScopeSelect.value || '',
    action: els.filterActionSelect.value || 'hide',
  };
  if (ui.editingRule) {
    await withRuleWrite(() => saveRuleEdit(values));
    return;
  }

  const newRule = {
    id: `rule_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
    ...values,
    enabled: true,
  };
  const nextRules = [newRule, ...state.filterRules];
  const applyExisting = newRule.action === 'markRead' || newRule.action === 'star';

  await withRuleWrite(async () => {
    const res = await sendMessage({
      type: 'SAVE_FILTER_RULES',
      rules: nextRules,
      applyToExisting: applyExisting,
    });
    if (res?.ok) {
      els.filterPatternInput.value = '';
      state.filterRules = res.filterRules;
      await afterRuleChange(res.articlesChanged);
      showToast(t('filterRuleAdded'));
    } else {
      showToast(t('genericError'));
    }
  });
});

on(els.filterRulesList, 'click', async (e) => {
  const delBtn = e.target.closest('[data-rule-action="delete"]');
  if (!delBtn || savingRules) return;
  const row = delBtn.closest('.filter-rule-item[data-rule-id]');
  if (!row) return;
  const ruleId = row.dataset.ruleId;
  const nextRules = state.filterRules.filter((r) => r.id !== ruleId);
  await withRuleWrite(async () => {
    const res = await sendMessage({ type: 'SAVE_FILTER_RULES', rules: nextRules });
    if (res?.ok) {
      state.filterRules = res.filterRules;
      await afterRuleChange(false);
      showToast(t('filterRuleDeleted'));
    } else {
      showToast(t('genericError'));
    }
  });
});

on(els.filterRulesList, 'change', async (e) => {
  const checkbox = e.target.closest('input[data-rule-action="toggle"]');
  if (!checkbox || savingRules) return;
  const row = checkbox.closest('.filter-rule-item[data-rule-id]');
  if (!row) return;
  const ruleId = row.dataset.ruleId;
  const nextRules = state.filterRules.map((r) => (
    r.id === ruleId ? { ...r, enabled: checkbox.checked } : r
  ));
  await withRuleWrite(async () => {
    const res = await sendMessage({
      type: 'SAVE_FILTER_RULES',
      rules: nextRules,
      applyToExisting: checkbox.checked,
    });
    if (res?.ok) {
      state.filterRules = res.filterRules;
      await afterRuleChange(res.articlesChanged);
    } else {
      showToast(t('genericError'));
    }
  });
});

/** The row — not its checkbox or delete button — is the edit affordance. */
function ruleRowFromEvent(e) {
  if (e.target.closest('input') || e.target.closest('button')) return null;
  return e.target.closest('.filter-rule-item[data-rule-id]');
}

function editRuleFromRow(row, builtin) {
  if (!row) return;
  // Same guard the submit and delete paths already carry, and it is load-bearing here.
  //
  // Entering edit mode is a *form* change, and a rule write in flight will finish by calling
  // `cancelRuleEdit(true)` — which blanks the form and leaves edit mode. Without this guard the
  // sequence "edit A → 保存 (write in flight) → click B's row" ended with A's reply wiping the form
  // the user had just pointed at B, and the next 保存 went down the *create* branch: a rule
  // appeared in the store that the user never meant to add (measured: 3 rules where 2 existed).
  //
  // A guard rather than `disabled`: a row is a `<div role="button">`, where `disabled` does
  // nothing, and making it a real disabled button would blur the focus it holds — the exact
  // regression round 14's F6 was about. `aria-disabled` carries the state without moving focus.
  if (savingRules) return;
  const rule = builtin
    ? getBuiltinFilterRules(state.settings).find((r) => r.id === row.dataset.ruleId)
    : state.filterRules.find((r) => r.id === row.dataset.ruleId);
  if (rule) startRuleEdit(rule, builtin);
}

on(els.filterBuiltinList, 'click', (e) => editRuleFromRow(ruleRowFromEvent(e), true));
on(els.filterRulesList, 'click', (e) => editRuleFromRow(ruleRowFromEvent(e), false));

for (const [list, builtin] of [[els.filterBuiltinList, true], [els.filterRulesList, false]]) {
  on(list, 'keydown', (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    const row = ruleRowFromEvent(e);
    if (!row) return;
    e.preventDefault();
    editRuleFromRow(row, builtin);
  });
}

on(els.filterBuiltinToggle, 'click', () => {
  setBuiltinExpanded(state.settings.builtinRulesExpanded !== true).catch(() => {});
});

on(els.filterCancelEditBtn, 'click', () => cancelRuleEdit(true));

on(els.filterResetBtn, 'click', async () => {
  const editing = ui.editingRule;
  if (!editing || !editing.builtin) return;
  // `builtinRuleEdits` is now reconciled by `saveSettings` (see `mergeBuiltinRuleEdits`), so a
  // concurrent write to a *different* rule survives instead of being dropped by a stale snapshot.
  // A removal is expressed as an explicit `null`, not by deleting the key: the merge treats an
  // absent key as "leave this rule's edit alone", so `delete` + send wrote nothing and the
  // 恢复默认 button silently did nothing at all (the row kept its 已修改 tag while the toast
  // claimed otherwise). The in-flight guard keeps two overlapping writes of the same map from
  // interleaving.
  const res = await withRuleWrite(async () => {
    const nextEdits = { ...state.settings.builtinRuleEdits };
    nextEdits[editing.id] = null;
    return sendMessage({ type: 'UPDATE_SETTINGS', settings: { builtinRuleEdits: nextEdits } });
  });
  // `null` = the click landed while another rule write was in flight and was ignored on purpose.
  // That is not a failure: the row is unchanged and the button is still there to press again.
  if (res === null) return;
  if (!res?.ok) {
    showToast(t('genericError'));
    return;
  }
  state.settings = res.settings;
  cancelRuleEdit(true);
  await afterRuleChange(res.articlesChanged);
  showToast(t('builtinRuleReset'));
});

/**
 * "Keep this article" / "filter it again". The per-article hidden verdict is cached
 * against the compiled rule set, so a fresh compile is what actually invalidates it.
 */
async function setFilterExempt(articleId, exempt) {
  const art = articleById.get(articleId);
  if (!art) return;
  if (Boolean(art.filterExempt) === exempt) return;

  // Captured *before* the await: the rollback has to restore what the user actually had, and by
  // the time the reply arrives `art` may already be a different object (see below).
  const previous = Boolean(art.filterExempt);
  // Registered as an optimistic mark: a reload that snapshots the store before this write
  // lands would otherwise re-hide an article the user just asked to keep.
  if (!await persistArticleFlags(articleId, { filterExempt: exempt })) {
    // This was the only flag write with no rollback, and the one whose absence is most visible:
    // `persistArticleFlags` puts the mark into `optimisticFlags` *before* awaiting, so a
    // `storage.onChanged` echo landing in that window makes `reloadState()` → `overlayOptimisticMarks()`
    // paint `filterExempt: true` onto the freshly loaded rows. When the write is then refused,
    // `persistArticleFlags` has already dropped the key from `optimisticFlags` — nothing will
    // overlay it again and nothing undoes it — so the reader kept believing "kept" while the store
    // still had the rule hiding the article: the card showed 已免过滤, the article appeared in
    // 全部文章, it vanished from 被过滤, and `#countHidden` dropped to 0, until some unrelated
    // full reload happened to correct it.
    //
    // The rollback goes on the **live** record, for the same reason as `toggleArticleRead` /
    // `toggleArticleStar`: a reload during the await replaced `state.articles` and rebuilt
    // `articleById`, so `art` may be an orphan and writing to it changes nothing the UI reads.
    const liveArt = articleById.get(articleId) || art;
    applyFlag(liveArt, 'filterExempt', previous);
    // `filterExempt` decides `isArticleHidden()`, so the card has to re-decide whether it belongs
    // in this view at all and `#countHidden` has to go back — a repaint, not a flag patch.
    builtinHitsCache = null;
    rebuildIndexes();
    renderAll(false);
    return;
  }
  applyFlag(art, 'filterExempt', exempt);
  // The only flag that changes a built-in rule's hit count: a kept article is never counted.
  builtinHitsCache = null;
  rebuildIndexes();
  renderAll(false);
  showToast(exempt ? t('articleKept') : t('articleRefiltered'));
}

on(els.filterBuiltinList, 'change', async (e) => {
  const checkbox = e.target.closest('input[data-builtin-action="toggle"]');
  if (!checkbox) return;
  const row = checkbox.closest('.filter-rule-item[data-rule-id]');
  if (!row) return;
  const ruleId = row.dataset.ruleId;
  // Only the key that changed.
  //
  // This used to post the whole `builtinRuleState` map, built from `state.settings` as it was
  // when the click was handled. Two toggles a moment apart therefore both carried the pre-click
  // snapshot, `saveSettings()`'s deep merge let the second one win wholesale, and the first
  // rule's switch silently reverted (its checkbox flipped back on the next render). Sending one
  // key makes concurrent writes to different rules order-independent.
  //
  // 这里用一条**自己的串行链**，而不是 `withRuleWrite`。
  //
  // 任务给的修法是「把这条分支也纳入 `withRuleWrite`」，但那样会破坏一条有意为之的保证：
  // `withRuleWrite` 在忙时**丢弃**后来的调用，而「两次相隔几十毫秒的内置规则开关都要落地」
  // 是 README「内置规则的开关只提交变化的那一个键」写明的语义，`tests/reader.dom.test.mjs`
  // 也直接钉住它（两条 `change` 不 await 一起发，两条都必须进库）。实测把这里塞进
  // `withRuleWrite` 后该断言立刻失败（`the second toggle landed too: true !== false`）。
  //
  // 而 F8 真正要消除的「重叠的 UPDATE_SETTINGS」用串行链就能消除，不必牺牲那条保证：
  // 这条链把并发折成先后，于是任何时刻只有一条 `UPDATE_SETTINGS` 在飞（实测重叠数 2 → 1），
  // 两条开关仍然都落地。串行化在这里也是安全的：内置开关只写一个键，`saveSettings` 深合并，
  // 与顺序无关——需要"整份快照互斥"的是用户规则那条（它发的是整个 `state.filterRules`），
  // 那条仍然走 `withRuleWrite`。
  const run = async () => {
    const res = await sendMessage({
      type: 'UPDATE_SETTINGS',
      settings: { builtinRuleState: { [ruleId]: checkbox.checked } },
    });
    if (!res?.ok) {
      checkbox.checked = !checkbox.checked;
      showToast(t('genericError'));
      return;
    }
    state.settings = res.settings;
    await afterRuleChange(res.articlesChanged);
  };
  builtinToggleChain = builtinToggleChain.then(run, run);
  await builtinToggleChain;
});

// Resolve close targets once: article content could otherwise inject an element with
// the same id and shadow getElementById().
const MODALS = {
  feedModal: els.feedModal,
  filterModal: els.filterModal,
  settingsModal: els.settingsModal,
};

document.querySelectorAll('[data-close]').forEach((btn) => {
  on(btn, 'click', () => closeModal(btn.dataset.close));
});

const FOCUSABLE_SELECTOR = 'button, [href], input, select, textarea, [tabindex]';

/** Controls a Tab press can reach inside `root`, in document order. */
function focusableItems(root) {
  return Array.from(root.querySelectorAll(FOCUSABLE_SELECTOR)).filter((el) => {
    if (el.disabled || el.hidden) return false;
    if (el.getAttribute('tabindex') === '-1') return false;
    if ((el.getAttribute('type') || '').toLowerCase() === 'hidden') return false;
    return !el.closest('[hidden]');
  });
}

/**
 * Keep Tab inside an open dialog. Without this the tab order walks out into the page behind
 * the backdrop, where a feed row or a resizer still reacts to Enter and arrow keys — the user
 * then closes the dialog onto a different list than the one they were looking at.
 */
function trapTabKey(modal, event) {
  if (event.key !== 'Tab') return;
  const items = focusableItems(modal);
  if (items.length === 0) return;
  const first = items[0];
  const last = items[items.length - 1];
  if (event.shiftKey && document.activeElement === first) {
    event.preventDefault();
    last.focus();
  } else if (!event.shiftKey && document.activeElement === last) {
    event.preventDefault();
    first.focus();
  }
}

[['feedModal', els.feedModal], ['filterModal', els.filterModal], ['settingsModal', els.settingsModal]]
  .forEach(([id, modal]) => {
    // Only a press that both starts and ends on the backdrop closes the dialog: dragging a
    // text selection out of an input and releasing outside used to discard the whole form.
    let pressedBackdrop = false;
    on(modal, 'pointerdown', (e) => {
      pressedBackdrop = e.target === modal;
    });
    on(modal, 'click', (e) => {
      const wasBackdrop = pressedBackdrop;
      pressedBackdrop = false;
      if (e.target === modal && wasBackdrop) closeModal(id);
    });
    on(modal, 'keydown', (e) => trapTabKey(modal, e));
  });

on(els.searchInput, 'input', () => {
  clearTimeout(searchDebounce);
  searchDebounce = setTimeout(() => {
    const next = els.searchInput.value;
    ui.search = next;
    ui.visibleLimit = PAGE_SIZE;
    // Leaving the search behind releases the haystack it materialised (see the helper).
    maybeReleaseDerivedText();
    renderArticleList();
  }, 120);
});

on(els.addFeedBtn, 'click', () => openFeedModal(null));
on(els.onboardAddBtn, 'click', () => openFeedModal(null));
on(els.onboardOpmlBtn, 'click', () => els.opmlFileInput.click());

on(els.refreshAllBtn, 'click', async () => {
  els.refreshAllBtn.disabled = true;
  showToast(t('refreshing'));
  let res;
  try {
    res = await sendMessage({ type: 'REFRESH_FEEDS' });
  } finally {
    els.refreshAllBtn.disabled = false;
  }
  showToast(refreshSummary(res, state.feeds.length));
  if (res?.ok) await reloadAfterRefresh();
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
    // Same in-flight registration as `markFeedRead`: this repaint happens before the reply, and
    // a flags echo in that window would otherwise revert every row it just marked.
    for (const id of unreadIds) inflightReadIds.add(id);
    updateSidebarCounts();
    renderArticleList();
    renderReaderPane(false).catch(() => {});
    let res;
    try {
      res = await sendMessage({ type: 'MARK_ARTICLES_READ', articleIds: unreadIds });
    } finally {
      // Released before the rollback below, or the overlay re-applies the failed marks.
      for (const id of unreadIds) inflightReadIds.delete(id);
    }
    // `changed: 0` alone is not a failure — it also means every one of those rows was already
    // read, which is a no-op, not a refusal. Only "none of the ids exist any more" leaves the
    // optimistic repaint above showing a state the store does not have.
    if (!res?.ok || res.found === 0) {
      await reportWriteFailure();
      return;
    }
    // Announced **after** the write is confirmed, not before it was sent.
    //
    // The reason it used to be announced early is still valid: in the unread view this empties the
    // list, and `#listCount` is written as an empty string in an empty section — so the only live
    // region goes silent and a screen reader user gets no confirmation that the action happened.
    // What was wrong was the *order*. `#toast` is `role="status" aria-live="polite"`, so two
    // `textContent` writes are two separate announcements, and a refused write produced "已把 5 篇
    // 标为已读" followed by "操作失败，请稍后重试" — a screen reader user was told it succeeded and
    // then told it failed, for one click. A sighted user never saw the first one (the second
    // replaced it), which is exactly why it survived: the defect only exists for the audience that
    // cannot see the toast being overwritten.
    showToast(t('markAllReadDone', { n: unreadIds.length }));
  }
});

on(els.toggleReadBtn, 'click', async () => {
  if (ui.selectedArticleId) await toggleArticleRead(ui.selectedArticleId);
});

on(els.toggleStarBtn, 'click', async () => {
  if (ui.selectedArticleId) await toggleArticleStar(ui.selectedArticleId);
});

on(els.readerFeedName, 'click', async () => {
  const art = articleById.get(ui.selectedArticleId);
  if (!art || !feedById.has(art.feedId)) return;
  // 走 `setView()`，不直接写 `ui.view`。
  //
  // `setView()` 还会把 `ui.stickyArticleId` 退休——这是「正在读的那篇在未读栏里原地保留」
  // 的例外，只在用户没有换列表时成立。绕过它之后两条路径对同一个源给出不同结果：实测
  // A) 源名点击：sticky = a0、已读行仍列出、cards 40；B) 侧栏点击：sticky = null、不列出、
  // cards 39。同一个视图不该有两个样子。
  setView(`feed:${art.feedId}`);
});

// Image errors do not bubble, so listen once on the container in the capture phase.
els.readerBody.addEventListener('error', (event) => {
  const target = event.target;
  if (target && target.tagName === 'IMG') target.classList.add('is-broken');
}, true);

on(els.copyLinkBtn, 'click', async () => {
  const art = articleById.get(ui.selectedArticleId);
  if (!isSafeHttpUrl(art?.link)) return;
  try {
    await navigator.clipboard.writeText(art.link);
    showToast(t('linkCopied'));
  } catch (_) {
    // Clipboard permission denied: nothing was copied. Say so, the way the sibling
    // "copy feed address" action does, instead of leaving the button silently dead.
    showToast(t('genericError'));
  }
});

on(els.fontCycleBtn, 'click', async () => {
  const order = ['small', 'medium', 'large'];
  const idx = order.indexOf(state.settings.fontSize || 'medium');
  const nextSize = order[(idx + 1) % order.length];
  state.settings.fontSize = nextSize;
  applyFontSize(nextSize);
  await persistPreference({ fontSize: nextSize });
});

on(els.themeQuickBtn, 'click', async () => {
  const next = nextTheme(state.settings.theme);
  state.settings.theme = next;
  applyTheme(next);
  updateThemeButton();
  showToast(t('themeSwitched', { mode: t(getThemeI18nKey(next)) }));
  await persistPreference({ theme: next });
});

on(els.langQuickBtn, 'click', async () => {
  const nextLang = getLanguage() === 'zh_CN' ? 'en' : 'zh_CN';
  setLanguage(nextLang);
  state.settings.lang = nextLang;
  renderAll(false);
  await persistPreference({ lang: nextLang });
});

on(els.settingsBtn, 'click', openSettingsModal);

on(els.controlsToggle, 'click', async () => {
  await setListCollapsed(state.settings.listCollapsed !== false ? false : true);
});

on(els.listSummary, 'click', async () => {
  await setListCollapsed(false);
  // The chip that was just activated is hidden by expanding the row it summarises, which drops
  // focus to <body> and sends the next Tab back to the top of the page. Hand it to the toggle
  // that now occupies the same place and does the inverse action.
  els.controlsToggle?.focus?.();
});

setupResizers();

// Timestamps are recomputed lazily: a visible tab that slept through hours should not
// keep claiming "3 minutes ago" until the next interaction.
on(document, 'visibilitychange', () => {
  if (document.visibilityState !== 'visible') return;
  // A tab left open across an extension update is dead: say so instead of failing quietly.
  if (!isExtensionAlive()) {
    showToast(t('contextInvalidated'));
    return;
  }
  // 补一次装载：`pagehide` 清掉定时器，而 bfcache 恢复**不一定**先发 `pageshow` 再变可见
  // （标签页可能先在后台被恢复，之后才切到前台），此时 `pageshow` 的
  // `visibilityState === 'visible'` 守卫会直接返回，定时器就永久丢失了。实测原版
  // `load=1 → pagehide=0 → pageshow(hidden)=0 → visible=0`，修复后最后一步为 1。
  // `armRelativeTimeTimer()` 是幂等的，这里多调一次没有代价。
  armRelativeTimeTimer();
  refreshRelativeTimes();
});

/**
 * Arm the once-a-minute relative-time pass.
 *
 * A reader left open on screen ages too ("3 分钟前" after an hour). One text-only pass a minute
 * over the rendered cards is cheap; it is skipped entirely while the tab is hidden.
 * `unref` is a no-op in the browser and keeps a headless run of this page from hanging.
 *
 * Idempotent, because the timer is armed from two places now: at load, and again on `pageshow`
 * (see the handler at the bottom of this file — `pagehide` clears the timer and a tab restored
 * from the back/forward cache used to come back with none at all, so every "3 分钟前" label
 * stayed frozen for the rest of the session).
 */
let relativeTimeTimer = null;

function armRelativeTimeTimer() {
  if (relativeTimeTimer) return;
  relativeTimeTimer = setInterval(() => {
    if (document.visibilityState === 'visible') refreshRelativeTimes();
  }, 60_000);
  relativeTimeTimer.unref?.();
}

armRelativeTimeTimer();

// Re-clamp on window resize so the reading pane never collapses on a small window.
let resizeFrame = null;
window.addEventListener('resize', () => {
  closeFeedMenu();
  if (resizing || resizeFrame) return;
  resizeFrame = requestAnimationFrame(() => {
    resizeFrame = null;
    if (!resizing) applyColumnWidths(state.settings.columnWidths);
  });
});

on(els.feedForm, 'submit', async (e) => {
  e.preventDefault();
  const editId = els.editFeedId.value;
  if (editId) {
    const liveFeed = feedById.get(editId);
    if (liveFeed) {
      const nextTitle = els.feedTitleInput.value.trim();
      const nextFolder = els.feedFolderInput.value.trim();
      // Only claim the title as a custom name when the user actually changed it.
      //
      // The edit form is prefilled with the *current* title — which, for a feed the user never
      // renamed, is the feed's own. Posting it back made `updateFeedMeta` see "a title was
      // supplied" and pin it (`customTitle: true`), so renaming *only the folder* silently froze
      // the feed's name: the site's later renames never reached the sidebar again, with nothing
      // on screen to explain why. `customTitle` stays as it was unless the text really moved — and
      // the key is then left out of the payload (see below), because `''` there means "clear the
      // custom name".
      //
      // 比较的基线是**打开对话框时**的快照，所以 `feed` 是"实时记录 + 打开时的标题"，
      // 而不是 `feedById` 里的那个对象：`state.feeds` 每次回显都会被整个替换，于是对话框
      // 开着期间后台刷新改了标题，就会让没动过的预填值看起来像「用户改过」——实测只改分组
      // 的一次保存发出 `title:"A 订阅源"` 并把 `customTitle` 置真，站点的新名字从此被覆盖。
      // 真正的写入落在 `liveFeed` 上；没有快照时（旧路径）两者是同一个对象。
      const feed = feedFormSnapshot ? { ...liveFeed, title: feedFormSnapshot.title } : liveFeed;
      const titleChanged = nextTitle !== feed.title;
      if (titleChanged && nextTitle) {
        liveFeed.title = nextTitle;
        liveFeed.customTitle = true;
      }
      liveFeed.folder = nextFolder;
      hideModal('feedModal');
      renderSidebar();
      renderArticleList();
      renderReaderPane(false).catch(() => {});
      const res = await sendMessage({
        type: 'UPDATE_FEED',
        feedId: editId,
        // Sent only when it changed: `''` means "clear the custom name" (the worker then re-fetches
        // the feed's own), so a folder-only edit that posted one dropped the user's rename.
        ...(titleChanged ? { title: nextTitle } : {}),
        folder: nextFolder,
      });
      if (!res?.ok) await reportWriteFailure();
      return;
    }
    // 源在对话框开着的时候被别处删掉了。
    //
    // 旧代码在这里静默 `return`：对话框留在屏幕上、没有任何提示，用户点「保存」看不出发生
    // 了什么（实测 `messages = [] | modal open = true | toast = ""`）。关掉它并说明原因。
    //
    // 文案是 `feedGone`（「这个订阅源已被删除」/「This feed has been deleted」），不是
    // `unknownFeed`（「已取消订阅」）：后者是**卡片上**给一篇源已不存在的文章标注的名字，
    // 用来当对话框的提示会把「被别处删掉」说成「你取消订阅了」——而用户此刻并没有取消任何
    // 东西，只是点了个保存。
    hideModal('feedModal');
    showToast(t('feedGone'));
    return;
  }

  // Accepts `feed://` / `feed:https://` spellings as well, which older readers export.
  const url = normalizeFeedInputUrl(els.feedUrlInput.value);
  if (!/^https?:\/\//i.test(url)) {
    showToast(t('errorInvalidUrl'));
    return;
  }
  els.feedSubmitBtn.disabled = true;
  els.feedSubmitBtn.textContent = t('subscribing');
  // Every dismissal path (Esc, ×, 取消, backdrop) is a no-op while this is set; see closeModal.
  submittingFeed = true;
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
    submittingFeed = false;
    els.feedSubmitBtn.disabled = false;
    els.feedSubmitBtn.textContent = t('subscribe');
  }
  // `FEED_LIMIT` may carry how many slots dead subscriptions hold (`FEED_LIMIT:12`).
  const limitMessage = feedLimitMessage(res?.error, MAX_FEEDS);
  if (res?.ok) {
    hideModal('feedModal');
    showToast(t('feedAddedSuccess', { title: res.feed?.title || url }));
    await reloadState();
  } else if (res?.error === 'ALREADY_EXISTS') {
    showToast(t('feedAlreadyExists'));
  } else if (limitMessage) {
    showToast(limitMessage);
  } else {
    showToast(t('feedFetchFailed', { error: describeFeedError(res?.error) }));
  }
});

// Live preview: the reading pane updates while the user picks a value, and cancel
// restores the saved one (closeModal → restoreSettingsPreview).
on(els.settingContentWidth, 'change', () => {
  applyContentWidth(els.settingContentWidth.value);
});
on(els.settingFontSize, 'change', () => {
  applyFontSize(els.settingFontSize.value);
});

/**
 * Show the retention clamp in the field itself, as soon as the user leaves it.
 *
 * `formRetentionLimit` silently maps anything outside `[20, 200]` onto the nearest bound, and the
 * save path then diffs that clamped number against the *already clamped* baseline. So when the
 * stored value sits on a bound, typing a value beyond it clamps back to the same number, the patch
 * comes out empty, and the dialog closed reporting success while the typed number was dropped
 * without a word (measured: stored 200, typed 999, nothing sent, field back to 200 on reopen).
 * Writing the clamp back at `change` time makes the correction visible where it happens, and needs
 * no new message key — the number input already carries `min`/`max`.
 */
on(els.settingMaxArticles, 'change', () => {
  const raw = els.settingMaxArticles.value;
  const clamped = String(formRetentionLimit(raw));
  if (raw.trim() !== clamped) els.settingMaxArticles.value = clamped;
});

on(els.saveSettingsBtn, 'click', async () => {
  const nextSettings = {
    fontSize: els.settingFontSize.value,
    contentWidth: els.settingContentWidth.value,
    showFavicons: els.settingShowFavicons.checked,
    clickAction: els.settingClickAction.value,
    refreshInterval: Number(els.settingInterval.value) || 0,
    maxArticlesPerFeed: formRetentionLimit(els.settingMaxArticles.value),
    autoPruneDays: Number(els.settingAutoPrune.value) || 0,
    openUnread: els.settingOpenUnread.checked,
    autoMarkRead: els.settingAutoMarkRead.checked,
    notifyNew: els.settingNotifyNew.checked,
  };
  // Send only what this dialog actually changed.
  //
  // `saveSettings` merges a patch key by key, but it cannot tell "unchanged" from "stale": the
  // form posts all ten fields as they were when the dialog *opened*, so a change made in another
  // tab while it was open was reverted wholesale — including `refreshInterval`, whose new value
  // the background had already applied to the alarm. Sending only the differing keys makes two
  // overlapping saves order-independent, which is the same rule the rule panels already follow.
  //
  // …and "changed" has to mean "the user changed it", so the comparison is against
  // `settingsFormSnapshot` (the values the form opened with), not against `state.settings`.
  // `state.settings` is replaced by every settings echo, so diffing against it made an untouched
  // field look edited as soon as another context wrote it, and the stale form value then
  // overwrote that write. Falls back to the live settings only if the dialog was opened before
  // this snapshot existed — which cannot happen in one page load, but keeps the handler total.
  //
  // 写进行中把「保存」和「关闭」都按住：否则点保存后立刻取消，`restoreSettingsPreview()` 先
  // 回滚预览，写回复到达又把新值应用回去——「取消」之后设置还是变了。
  if (savingSettings) return;
  const baseline = settingsFormSnapshot || state.settings;
  const patch = {};
  for (const [key, value] of Object.entries(nextSettings)) {
    if (value !== baseline[key]) patch[key] = value;
  }
  if (Object.keys(patch).length === 0) {
    // Nothing to save: close without a write, so an idle "保存" cannot clobber anything.
    hideModal('settingsModal');
    // …but closing has a second job, exactly like `closeModal()`: while this dialog is open
    // `renderAllUnsafe` deliberately skips re-applying the stored font size and content width, so
    // the pane is showing the *preview*. If another context changed one of them meanwhile, nothing
    // else will ever paint it: the dialog closed on the stored value while the pane kept the old
    // one until some unrelated render happened. (Measured: stored `large`, reader class
    // `font-medium`, and it stayed that way.) Same call as the Esc / 取消 / backdrop path.
    restoreSettingsPreview();
    return;
  }
  savingSettings = true;
  els.saveSettingsBtn.disabled = true;
  let res;
  try {
    res = await sendMessage({ type: 'UPDATE_SETTINGS', settings: patch });
  } finally {
    savingSettings = false;
    els.saveSettingsBtn.disabled = false;
  }
  if (res?.ok) {
    state.settings = res.settings;
    setLanguage(state.settings.lang);
    rebuildIndexes();
    hideModal('settingsModal');
    // Turning the cleanup on, or lowering the retention limit, can remove articles right
    // away: reload instead of repainting the stale list.
    const pruned = Number(res.pruned) || 0;
    const trimmed = Number(res.trimmed) || 0;
    if (pruned > 0 || trimmed > 0) {
      await reloadState();
      showToast(pruned > 0
        ? t('autoPruneDone', { count: pruned })
        : t('retentionTrimmed', { count: trimmed }));
    } else {
      renderAll(false);
    }
  } else {
    // Previously silent: the modal closed on nothing and the setting looked unsaved.
    restoreSettingsPreview();
    showToast(t('genericError'));
  }
});

on(els.clearReadBtn, 'click', async () => {
  // This is the only irreversible bulk delete in the reader, so it gets the same second look
  // 取消订阅 already gets — and 取消订阅 is the *recoverable* one of the two (subscribe again).
  //
  // `clearReadArticles()` writes a tombstone for every row it drops, which is exactly what makes
  // the cleanup stick: the next refresh will not re-fetch them. There is no undo, the button is
  // `btn-danger` and sits next to 保存, and one stray click is permanent data loss.
  //
  // The count goes into the prompt because it is the one thing the user needs before deciding, and
  // it is computed from the same predicate the worker uses (`!read || pinned` in
  // `clearReadArticles`, `isPinnedArticle` here), so the number shown is the number that will go.
  // A zero count returns early: a confirm dialog asking about "0 articles" is noise, and it also
  // avoids the pointless "已清理 0 篇" toast afterwards.
  const removable = state.articles.filter((a) => a.read && !isPinnedArticle(a)).length;
  if (removable === 0) {
    showToast(t('clearReadNone'));
    return;
  }
  if (!window.confirm(t('confirmClearRead', { n: removable }))) return;
  const res = await sendMessage({ type: 'CLEAR_READ_ARTICLES' });
  if (!res?.ok) {
    await reportWriteFailure();
    return;
  }
  const removed = res.removed || 0;
  if (removed > 0) {
    state.articles = state.articles.filter((a) => !a.read || isPinnedArticle(a));
    rebuildIndexes();
    clearBodyCache();
    if (ui.selectedArticleId && !articleById.has(ui.selectedArticleId)) {
      ui.selectedArticleId = null;
      ui.renderedArticleId = null;
      ui.stickyArticleId = null;
    }
    renderAll(false);
    updateStorageSummary();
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
    // No folder argument: an entry that sits outside an outline group stays ungrouped, which
    // is what the exporter wrote. Giving it the UI label here made every export/import round
    // trip invent a folder.
    const entries = parseOpml(text);
    if (entries.length === 0) {
      showToast(t('opmlImportEmpty'));
    } else {
      const res = await sendMessage({ type: 'IMPORT_FEEDS', entries });
      if (res?.ok) {
        showToast(importResultMessage(res));
        if (res.added > 0) await reloadState();
      } else {
        // Previously silent: a failed import looked like nothing happened.
        showToast(t('opmlImportFailed', { error: describeFeedError(res?.error) }));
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
  // The anchor has to be *in* the document: Firefox (and older Chromium) ignore a `download`
  // click on a detached element, so the export silently did nothing there.
  document.body.appendChild(a);
  try {
    a.click();
  } finally {
    a.remove();
  }
  setTimeout(() => URL.revokeObjectURL(url), 1000);
});

/** Id of the dialog currently on screen, or '' when none is open. */
function openModalId() {
  if (!els.feedModal.hidden) return 'feedModal';
  if (!els.filterModal.hidden) return 'filterModal';
  if (!els.settingsModal.hidden) return 'settingsModal';
  return '';
}

on(document, 'keydown', (e) => {
  if (e.ctrlKey || e.metaKey || e.altKey) return;
  // While the feed menu is open it owns the keyboard (its own handler moves between items).
  if (els.feedMenu && !els.feedMenu.hidden) {
    if (e.key === 'Escape') {
      e.preventDefault();
      closeFeedMenu(true);
    }
    return;
  }
  const active = document.activeElement;
  const openDialog = openModalId();
  if (active && (['INPUT', 'TEXTAREA', 'SELECT'].includes(active.tagName) || active.isContentEditable)) {
    if (e.key === 'Escape') {
      // First Esc clears an active search, a second one leaves the field.
      if (active === els.searchInput && els.searchInput.value) {
        els.searchInput.value = '';
        ui.search = '';
        ui.visibleLimit = PAGE_SIZE;
        // Before the repaint, or the rebuild re-materialises what this just released.
        maybeReleaseDerivedText();
        renderArticleList();
        return;
      }
      // Inside a dialog, Esc closes the dialog instead of only dropping focus: one press
      // is what every other dialog on the desktop does.
      if (openDialog) {
        closeModal(openDialog);
        return;
      }
      active.blur();
    }
    return;
  }
  if (openDialog) {
    if (e.key === 'Escape') closeModal(openDialog);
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
    const targetId = nextArticleId(
      renderedIds,
      ui.selectedArticleId,
      forward,
      (id) => articleById.get(id)?.publishedAt || 0,
      // The date fallback has to know which way the list is painted: 最早优先 reverses it.
      ui.sortOrder !== 'oldest'
    );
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
    // The search box lives in the collapsible row: open it first, then focus.
    if (state.settings.listCollapsed !== false) setListCollapsed(false);
    els.searchInput.focus();
  }
});

/**
 * Bring an article into view from outside the list (deep link `?article=…` or a popup
 * click): reset the query state, make sure its card is actually rendered, then select it.
 * Returns false when the article no longer exists.
 */
async function jumpToArticle(articleId) {
  if (!articleId || !articleById.has(articleId)) return false;
  const target = articleById.get(articleId);
  const hidden = isArticleHidden(target, compiledRules);
  // An article the rules hide has no card in the normal list, so the reader would open it with
  // nothing selected and no hint why. Its section is the one that shows it — and says which
  // rule hid it.
  if (hidden) {
    ui.view = 'hidden';
  } else if (!viewShowsArticle(ui.view, target)) {
    // Keep the section the user is already reading *when it contains the target*. The popup's
    // "open this unread article" used to jump straight to All Articles, so a reader parked on
    // Unread (the `openUnread` default) lost that section on every popup click — the sidebar
    // selection moved and the list suddenly listed read articles the user had just filtered
    // away. Only a target that the current section genuinely cannot show forces a switch.
    //
    // The `ui.view !== 'hidden'` guard that used to sit in this condition was the bug: it
    // short-circuited before `viewShowsArticle` was ever asked, so a jump out of 被过滤 kept
    // that section for a *visible* target — the pane opened the article, the list still held
    // only hidden rows, nothing was selected, the header still described the hidden section,
    // and the reply said `ok: true` so the caller did not even navigate. `viewShowsArticle` now
    // answers "the hidden list can only show hidden articles", which is exactly this test.
    ui.view = 'all';
  }
  // The remaining query state is reset either way: the article has to be findable, and a
  // search/time-range/filter left over from earlier would hide it.
  ui.filter = 'all';
  ui.timeRange = 'all';
  ui.sortOrder = 'newest';
  ui.search = '';
  els.searchInput.value = '';
  els.timeFilterSelect.value = 'all';
  // A deep link / popup jump also empties the query, so it has to return the haystack the same
  // way Esc and the input handler do.
  maybeReleaseDerivedText();
  updateSortButton();
  updateActiveNavSelection();
  // The target may sit past the current page window (or behind the search we just cleared).
  const { items } = getFilteredArticlesWithStats();
  const index = items.findIndex((article) => article.id === articleId);
  if (index >= MAX_RENDERED_ARTICLES) {
    // Beyond the render ceiling no `visibleLimit` can bring the card on screen (the list stops
    // at MAX_RENDERED_ARTICLES). Reporting success anyway showed the article in the reading
    // pane with nothing highlighted in a list that still said "showing the first 1000", and
    // `j`/`k` then fell back to date order.
    //
    // Narrowing to the article's own feed puts it inside the window *when that feed is small
    // enough*; a single feed can hold more than the ceiling too. Either way the reader now
    // says what happened instead of leaving the user to wonder why nothing is highlighted.
    const art = articleById.get(articleId);
    if (art && art.feedId) {
      ui.view = `feed:${art.feedId}`;
      updateActiveNavSelection();
      const narrowed = getFilteredArticlesWithStats();
      const narrowedIndex = narrowed.items.findIndex((item) => item.id === articleId);
      if (narrowedIndex >= 0 && narrowedIndex < MAX_RENDERED_ARTICLES) {
        ui.visibleLimit = Math.max(PAGE_SIZE, Math.ceil((narrowedIndex + 1) / PAGE_SIZE) * PAGE_SIZE);
        renderArticleList();
        await selectArticle(articleId);
        return true;
      }
      // The feed alone still exceeds the ceiling: the article is genuinely unreachable in the
      // list, so open it and say so rather than implying it is selected somewhere below.
      ui.view = 'all';
      updateActiveNavSelection();
      ui.visibleLimit = MAX_RENDERED_ARTICLES;
      renderArticleList();
      await selectArticle(articleId);
      showToast(t('jumpBeyondCap', { shown: MAX_RENDERED_ARTICLES }));
      return true;
    }
  }
  ui.visibleLimit = index >= 0
    ? Math.max(PAGE_SIZE, Math.ceil((index + 1) / PAGE_SIZE) * PAGE_SIZE)
    : PAGE_SIZE;
  renderArticleList();
  await selectArticle(articleId);
  return true;
}

/**
 * Can `view` list this article at all?
 *
 * Mirrors the scope rules of `selectArticles` (`unread` hides read rows, `starred` hides
 * unstarred ones, `feed:<id>` is one subscription, `hidden` is the rule-suppressed set).
 * The filter/time-range/search dimensions are reset by the caller, so they are not considered
 * here. Keeping this in one place means `jumpToArticle` cannot drift from what the list does.
 */
function viewShowsArticle(view, article) {
  if (!article) return false;
  // The hidden list shows exactly what the rules suppress, so it cannot show anything else.
  //
  // Answering `true` here was read as "this view can list it", and `jumpToArticle` therefore
  // kept the 被过滤 section when a popup jump targeted a *visible* article: the pane opened it
  // while the list still held only hidden rows, nothing was selected, `#listCount` kept
  // describing the hidden section, and the reply said `ok: true` so the caller did not even
  // navigate. The next `j` then selected a hidden article the pane was not showing. The
  // hidden-target case is decided two lines above in `jumpToArticle`, so reaching this function
  // with `view === 'hidden'` always means "this target does not belong here".
  if (view === 'hidden') return false;
  if (view === 'unread') return !article.read;
  if (view === 'starred') return Boolean(article.starred);
  if (view === 'all') return true;
  if (typeof view === 'string' && view.startsWith('feed:')) {
    return article.feedId === view.slice(5);
  }
  return true;
}

// Handle instant article switching from Popup without reloading reader.html
extApi.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  // A popup that reused an existing reader tab asks for the "start on unread" preference to be
  // applied now; a fresh load already got it from `applyOpeningView`.
  if (message?.type === 'SHOW_OPENING_VIEW') {
    try {
      sendResponse(showOpeningView());
    } catch (err) {
      console.error('[Lumina RSS]', err);
      sendResponse({ ok: false });
    }
    return false;
  }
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
        const opened = await jumpToArticle(message.articleId);
        sendResponse({ ok: opened });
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

  // A flag-only write (read / star / kept) is the most frequent change by far, and the
  // background always sends the whole flags table with it. Overlaying that table on the
  // rows already in memory is a single pass over booleans; re-reading the store instead
  // meant deserialising and re-hydrating every article just because one was opened.
  const flagOnly = Boolean(changes.articleFlags)
    && !STORAGE_DATA_KEYS.some((key) => key !== 'articleFlags' && changes[key]);
  if (flagOnly) {
    // A missing `newValue` means the key was removed, i.e. every flag was cleared.
    applyFlagsTable(state.articles, changes.articleFlags.newValue || {});
    // Marks this tab has queued or in flight must survive another context's write, otherwise
    // an article the user just opened (or starred) flips back until the write lands.
    overlayOptimisticMarks(state.articles);
    // `changed` only reports "some row differs from the incoming table", which the overlay may
    // have just undone. It is deliberately NOT used to skip the render: this tab's own write
    // echoes back with the flags already applied in memory (`changed === false`), and in the
    // Unread view the article the user just opened has to leave the list. Returning early here
    // left it listed for the rest of the session while the sidebar badge counted it as read, so
    // the two counters on screen contradicted each other. Rendering is cheap: the list repaint
    // is skipped on an unchanged signature, while the counts are recomputed from the
    // post-overlay state.
    // `builtinHitsCache` is deliberately NOT dropped here.
    //
    // The counts depend only on the rule set and on `filterExempt` — a read or star toggle cannot
    // move them. Clearing it on every flag echo (the most frequent write there is) made an open,
    // expanded rule panel re-walk the whole library once per toggle: 11.7 ms per 20 000 rows, per
    // echo. It is invalidated where it can actually change instead: `setFilterExempt`, and
    // wherever `state.articles` is replaced.
    rebuildIndexes();
    renderAll(false);
    return;
  }

  // Always reconcile: a refresh finishing behind our own write must not be dropped.
  if (STORAGE_DATA_KEYS.some((key) => changes[key])) {
    scheduleReloadState();
  } else if (changes.settings) {
    scheduleSettingsReload();
  }
});

window.addEventListener('pagehide', () => {
  clearInterval(relativeTimeTimer);
  relativeTimeTimer = null;
  if (pendingReadIds.size > 0) flushPendingReads();
});

// A tab restored from the back/forward cache comes back with no relative-time timer: `pagehide`
// cleared it and nothing re-armed it, so the labels ("3 分钟前") froze for the rest of the
// session — `visibilitychange` only fires when the visibility really changed, and going Back to a
// cached page does not change it. Re-arm here, with the same "a hidden tab does no work" guard the
// interval itself carries: a page restored into a background tab has nothing to paint.
window.addEventListener('pageshow', () => {
  if (document.visibilityState !== 'visible') return;
  armRelativeTimeTimer();
});

(async () => {
  try {
    await reloadState();
    const targetArt = new URLSearchParams(window.location.search).get('article');
    if (targetArt) await jumpToArticle(targetArt);
  } catch (err) {
    console.error('[Lumina RSS]', err);
    showToast(isExtensionAlive() ? t('genericError') : t('contextInvalidated'));
  }
})();
