/**
 * Pure derivations behind the reader UI: which articles are visible, how they are
 * counted, and the change signatures that decide whether a render can be skipped.
 *
 * Deliberately DOM-free so the rules that drive the UI (filtering semantics, badge
 * counts, "did anything I paint actually change?") are unit-tested directly instead
 * of through a browser.
 */
import {
  isArticleHidden,
  isArticleHighlighted,
  getTimeRangeCutoff,
  getArticleSearchText,
} from './filters.js';
import { t } from './i18n.js';

/** Articles rendered per page before the "load more" button appears. */
export const PAGE_SIZE = 100;
/**
 * Hard ceiling on cards in the list.
 *
 * "Load more" had no upper bound: a 20 000-article library could be paged all the way into
 * 20 000 live cards (~200k DOM nodes), which janks the page long before the user gets there.
 * The cap keeps the list responsive and points at search/filters instead — which is how a
 * library that large is meant to be navigated.
 */
export const MAX_RENDERED_ARTICLES = 1000;

/**
 * The slice of a filtered list the renderer should draw.
 *
 * @param {number} visibleLimit user-visible page window (`ui.visibleLimit`)
 * @param {number} matched rows the current query matched
 * @returns {{shown: number, hidden: number, capped: boolean}} `hidden` rows are past the window;
 *   `capped` is true only once the window itself has reached the ceiling, i.e. when "load more"
 *   can no longer add anything (a large library still pages up to the cap first)
 */
export function listWindow(visibleLimit, matched) {
  const total = Math.max(0, Number(matched) || 0);
  const window = Math.max(0, Number(visibleLimit) || 0);
  const shown = Math.min(window, MAX_RENDERED_ARTICLES, total);
  return {
    shown,
    hidden: total - shown,
    capped: window >= MAX_RENDERED_ARTICLES && total > MAX_RENDERED_ARTICLES,
  };
}

/** The reading pane never gets narrower than this, whatever the window or the stored split. */
export const MIN_CONTENT_WIDTH = 360;
/** Width of the two draggable dividers together (2 × the 10px grid track in reader.css). */
export const RESIZER_TOTAL = 20;
/** Below this a side pane stops being usable; only a window too narrow for the reading column
 *  pushes a pane this far, and never as a stored value. */
export const PANE_DISPLAY_FLOOR = 120;

// Signatures are compared by string equality; a control character keeps field
// boundaries unambiguous (titles legitimately contain spaces, pipes and newlines).
const SIGNATURE_SEP = '\u0001';

/** Feed id addressed by a `feed:<id>` view, or null for the global views. */
export function viewFeedId(view) {
  return typeof view === 'string' && view.startsWith('feed:') ? view.slice(5) : null;
}

function isInScope(article, ui, feedId) {
  // An article the user is reading right now stays listed in the unread section even after it
  // has been marked read. Marking it read is what opening it *does* (`autoMarkRead`), so without
  // this exception the row vanished from under the reading pane the instant it was clicked —
  // the selection moved to nothing, `j`/`k` lost their anchor, and the list scrolled. It is
  // hidden on the next view change or when the reader closes (see `stickyArticleId`).
  const pinned = Boolean(ui.stickyArticleId) && article.id === ui.stickyArticleId;
  if (ui.view === 'unread' && article.read && !pinned) return false;
  if (ui.view === 'starred' && !article.starred && !pinned) return false;
  if (feedId && article.feedId !== feedId) return false;
  if (ui.filter === 'unread' && article.read && !pinned) return false;
  if (ui.filter === 'starred' && !article.starred && !pinned) return false;
  return true;
}

/**
 * Apply view / filter / time-range / search to the article list (newest first,
 * reversed for `oldest`), and report how many rows filter rules suppressed.
 *
 * `ui.stickyArticleId` names the article currently open in the reading pane. It is exempt from
 * the unread/starred exclusions so that opening an article (which marks it read) does not delete
 * its own row from the list underneath the reader.
 *
 * @param {Array<object>} articles article metadata, already newest-first
 * @param {{view:string, filter:string, timeRange:string, sortOrder:string, search:string}} ui
 * @param {object|null} compiledRules result of compileFilterRules()
 * @param {number} [now] injectable clock, for deterministic tests
 */
export function selectArticles(articles, ui, compiledRules, now = Date.now()) {
  // Collapsed the same way as the haystack (`getArticleSearchText`): what the user sees in the
  // list is single-spaced, so typing it that way has to match.
  const query = (ui.search || '').replace(/\s+/g, ' ').trim().toLowerCase();
  const feedId = viewFeedId(ui.view);
  const cutoff = getTimeRangeCutoff(ui.timeRange, now);
  // The hidden view inverts the visibility test instead of adding a parallel code path.
  const wantHidden = ui.view === 'hidden';
  const items = [];
  let hiddenCount = 0;

  for (const article of articles) {
    if (!isInScope(article, ui, feedId)) continue;
    if (cutoff > 0 && (article.publishedAt || 0) < cutoff) continue;
    // Counted before the text search so the "hidden by rules" hint stays stable
    // while the user types.
    const hidden = isArticleHidden(article, compiledRules);
    if (hidden) hiddenCount += 1;
    if (hidden !== wantHidden) continue;
    if (query && !getArticleSearchText(article).includes(query)) continue;
    items.push(article);
  }

  if (ui.sortOrder === 'oldest') items.reverse();
  return { items, hiddenCount };
}

/**
 * Sidebar counters, computed over every article that filter rules do not hide.
 *
 * `visibleByFeed` is the total per subscription the sidebar row *badges* do not show (they
 * show unread only); the list header needs it so a feed view can say "3 / 57" instead of
 * comparing against a number from another section.
 */
export function countArticles(articles, compiledRules) {
  let visibleTotal = 0;
  let unreadCount = 0;
  let starredCount = 0;
  let hiddenCount = 0;
  const unreadByFeed = new Map();
  const visibleByFeed = new Map();

  for (const article of articles) {
    if (isArticleHidden(article, compiledRules)) {
      hiddenCount += 1;
      continue;
    }
    visibleTotal += 1;
    visibleByFeed.set(article.feedId, (visibleByFeed.get(article.feedId) || 0) + 1);
    if (!article.read) {
      unreadCount += 1;
      unreadByFeed.set(article.feedId, (unreadByFeed.get(article.feedId) || 0) + 1);
    }
    if (article.starred) starredCount += 1;
  }
  return { visibleTotal, unreadCount, starredCount, hiddenCount, unreadByFeed, visibleByFeed };
}

/**
 * How many articles the current section holds *before* the query (filter pills, time range,
 * search). This is exactly the number the sidebar paints for the same section, which is what
 * makes the list header's "matched / total" pair impossible to read as a contradiction.
 *
 * @param {{view: string}} ui
 * @param {ReturnType<typeof countArticles>} counts
 */
export function sectionTotal(ui, counts, stickyArticle = null, compiledRules = null) {
  if (!counts) return 0;
  const view = (ui && ui.view) || 'all';
  const feedId = viewFeedId(view);
  // `visibleByFeed` is spelled out defensively: a render path that received counters from an
  // older shape must fall back to zero rather than throw and blank the whole list.
  let total;
  if (feedId) total = (counts.visibleByFeed && counts.visibleByFeed.get(feedId)) || 0;
  else if (view === 'unread') total = counts.unreadCount || 0;
  else if (view === 'starred') total = counts.starredCount || 0;
  else if (view === 'hidden') total = counts.hiddenCount || 0;
  else total = counts.visibleTotal || 0;

  // The counters are built from stored flags, so the article being read has already left the
  // unread total — but it is still listed (`isInScope` exempts it). Without this the header
  // would say "2 / 1", i.e. more rows than the section claims to hold.
  if (
    stickyArticle
    && (view === 'unread' || view === 'starred')
    && isInScope(stickyArticle, { ...ui, view }, feedId)
    && (view === 'unread' ? stickyArticle.read : !stickyArticle.starred)
    // A rule added while the article is open takes it out of the section: `countArticles` stops
    // counting it and `selectArticles` stops listing it, but this `+1` did neither — so the
    // header read "1 / 2" over a single row, with the sidebar and the list both saying 1. That
    // is the "more in the denominator than the section holds" shape this function exists to
    // prevent, from the other side.
    && !isArticleHidden(stickyArticle, compiledRules)
  ) {
    total += 1;
  }
  return total;
}

/**
 * The number next to the list title.
 *
 * Two different questions were sharing one slot: the sidebar badge answers "how much is in
 * this section", the list header answered "how many rows does my query produce". They were
 * painted the same way, so an active filter made the header look like a stale duplicate of
 * the badge. The header now states the pair whenever they differ — `12` for an unfiltered
 * section, `3 / 12` once a filter, time range or search narrows it — with the long form in
 * the tooltip.
 *
 * @returns {{text: string, hint: string}} empty strings when the section has nothing at all
 */
export function describeListCount(matched, total) {
  const sectionSize = Math.max(0, Number(total) || 0);
  // An empty section still says something.
  //
  // `''` was returned here, and `#listCount` is the list pane's only live region: clearing it is
  // not an "addition", so switching to a view with nothing in it (a caught-up unread list, a
  // filter that matched nothing) announced *nothing at all* — the user heard the view title
  // change and then silence, with no way to tell an empty list from a broken one.
  if (sectionSize === 0) return { text: '0', hint: t('listCountTotal', { total: 0 }) };
  const hits = Math.max(0, Math.min(Number(matched) || 0, sectionSize));
  if (hits >= sectionSize) {
    return { text: String(sectionSize), hint: t('listCountTotal', { total: sectionSize }) };
  }
  return {
    text: `${hits} / ${sectionSize}`,
    hint: t('listCountFiltered', { matched: hits, total: sectionSize }),
  };
}

/**
 * The unread count as it appears on a badge: a number, `999+` past the ceiling, `''` at zero.
 *
 * Shared by the toolbar badge (`updateUnreadBadge`) and the popup header. They used to cap at
 * different points (999+ vs 99+), so the same library read "150" on the toolbar and "99+" in the
 * popup; one function means they cannot drift again.
 *
 * @param {number} count unread articles
 * @returns {string} '' when there is nothing to show
 */
export function formatBadgeCount(count) {
  const n = Number(count) || 0;
  if (n <= 0) return '';
  return n > 999 ? '999+' : String(n);
}

/**
 * Unread counter plus the newest `limit` unread rows, for the popup preview.
 * Shares the hidden-rule handling with `countArticles` so badge and popup agree.
 */
export function collectUnread(articles, compiledRules, limit = 8) {
  const top = [];
  let unreadCount = 0;
  for (const article of articles) {
    if (article.read || isArticleHidden(article, compiledRules)) continue;
    unreadCount += 1;
    if (top.length < limit) top.push(article);
  }
  return { unreadCount, top };
}

const TIME_RANGE_LABEL_KEYS = { today: 'timeToday', '7d': 'time7d', '30d': 'time30d' };

/**
 * Compact description of the active query state, shown when the list controls are
 * collapsed (otherwise the user cannot tell why the list looks filtered).
 * Returns an empty array when everything is at its default.
 */
export function describeActiveFilters(ui) {
  const parts = [];
  if (ui.filter === 'unread') parts.push(t('filterUnread'));
  else if (ui.filter === 'starred') parts.push(t('filterStarred'));
  if (ui.timeRange !== 'all' && TIME_RANGE_LABEL_KEYS[ui.timeRange]) {
    parts.push(t(TIME_RANGE_LABEL_KEYS[ui.timeRange]));
  }
  if (ui.sortOrder === 'oldest') parts.push(t('sortOldest'));
  const query = String(ui.search || '').trim();
  if (query) {
    // Cut by code point, not by UTF-16 unit: `slice(0, 18)` splits a surrogate pair (emoji) or
    // a combining cluster, and the half-surrogate renders as a replacement glyph — corrupting
    // the user's own query in the summary line.
    const chars = [...query];
    const short = chars.length > 18 ? `${chars.slice(0, 18).join('')}…` : query;
    parts.push(t('activeSearch', { q: short }));
  }
  return parts;
}

/**
 * Query state whose change means "this is a different list" (scroll resets).
 *
 * The search text is folded the same way `selectArticles` folds it, so adding a redundant space
 * — which matches exactly the same articles — does not reset the scroll position.
 */
export function listContextKey(ui) {
  const search = String(ui.search ?? '').replace(/\s+/g, ' ').trim();
  return [ui.view, ui.filter, ui.timeRange, ui.sortOrder, search].join(SIGNATURE_SEP);
}

/** Everything a feed row paints; an unchanged key means the DOM can be kept as-is. */
export function buildFeedSignature(feeds, lang, showFavicons = true) {
  const parts = [lang, showFavicons ? 'icons' : 'no-icons'];
  for (const feed of feeds) {
    parts.push(
      feed.id,
      feed.title || '',
      feed.folder || '',
      // The row tooltip shows the URL: adopting a redirect would otherwise leave a stale
      // address on screen until something else forced a repaint.
      feed.url || '',
      feed.icon || '',
      feed.lastError || '',
      String(feed.failCount || 0),
      // The row's tooltip prints "上次刷新：…". Leaving it out meant a refresh that changed
      // nothing else produced an identical signature, `renderSidebar` returned early, and the
      // stale time stayed on screen — the `mouseover` repair could not help either, because the
      // pointer was already on that row.
      String(feed.lastFetched || 0)
    );
  }
  return parts.join(SIGNATURE_SEP);
}

/** Ids of the visible articles matched by a `highlight` rule. */
export function highlightIdsFor(visible, compiledRules) {
  const ids = new Set();
  if (!compiledRules || !compiledRules.hasHighlight) return ids;
  for (const article of visible) {
    if (isArticleHighlighted(article, compiledRules)) ids.add(article.id);
  }
  return ids;
}

/**
 * Which card `j` / `k` should move to.
 *
 * The selection is not always one of the rendered cards: in the unread view the article you
 * are reading leaves the list as soon as its read flag lands, and switching views keeps the
 * selection. Treating that as "no selection" made `k` jump to the very last card (the oldest
 * article, possibly pages away). Instead the neighbour is chosen by date.
 *
 * @param {string[]} renderedIds ids of the cards currently on screen, in painted order
 * @param {string|null} currentId
 * @param {boolean} forward true for `j` / ArrowDown (one step down the painted list)
 * @param {(id: string) => number} publishedAtOf
 * @param {boolean} [descending] true while the list is painted newest-first (the default), i.e.
 *   while "down the list" means "older". With 最早优先 the painted order is reversed and the
 *   step goes towards *newer* articles, so the date fallback below has to compare the other way.
 * @returns {string|null}
 */
export function nextArticleId(
  renderedIds,
  currentId,
  forward,
  publishedAtOf = () => 0,
  descending = true
) {
  if (!Array.isArray(renderedIds) || renderedIds.length === 0) return null;
  const last = renderedIds.length - 1;
  const index = currentId ? renderedIds.indexOf(currentId) : -1;
  if (index >= 0) return renderedIds[forward ? Math.min(last, index + 1) : Math.max(0, index - 1)];

  const currentAt = Number(publishedAtOf(currentId)) || 0;
  if (!currentId) return forward ? renderedIds[0] : renderedIds[last];

  // Down the list is towards older articles only while the list is newest-first. Without this
  // the fallback sent `j` *up* the list whenever 最早优先 was active and the selection had left
  // the rendered window (its card is gone, e.g. after the read flag landed in the unread view).
  const towardOlder = forward === descending;
  let best = null;
  let bestAt = towardOlder ? -Infinity : Infinity;
  for (const id of renderedIds) {
    const at = Number(publishedAtOf(id)) || 0;
    const better = towardOlder
      ? at < currentAt && at > bestAt
      : at > currentAt && at < bestAt;
    if (better) {
      best = id;
      bestAt = at;
    }
  }
  // Nothing further in that direction on screen: stay at the edge instead of jumping across
  // the list.
  return best ?? renderedIds[forward ? last : 0];
}

/**
 * Shrink a pane split that does not fit the window.
 *
 * Display only: the stored layout is never rewritten by this, otherwise a briefly narrow window
 * would permanently squash the panes. The list gives width up first (it is the most elastic),
 * then the sidebar, and both may go below their *drag* floors (which exist to keep a stored
 * choice usable) so that the reading column keeps `MIN_CONTENT_WIDTH`. Without that last step a
 * 700px window left the article column at ~230px, and below ~470px it collapsed to nothing.
 *
 * @param {{sidebar: number, list: number}} widths already sanitised split
 * @param {number} viewport window.innerWidth
 * @param {{sidebar: {min: number}, list: {min: number}}} limits drag limits, `COLUMN_LIMITS`
 * @returns {{sidebar: number, list: number}}
 */
export function fitColumnsToViewport(widths, viewport, limits) {
  const fitted = { ...widths };
  const width = Number(viewport) || 1280;
  const overflow = fitted.sidebar + fitted.list + MIN_CONTENT_WIDTH + RESIZER_TOTAL - width;
  if (overflow <= 0) return fitted;
  // Give up list width first (it is the most elastic), then sidebar width — down to their drag
  // floors, which is as far as a stored choice is allowed to be squeezed.
  const listShrink = Math.min(overflow, fitted.list - limits.list.min);
  fitted.list -= listShrink;
  const remaining = overflow - listShrink;
  if (remaining > 0) fitted.sidebar -= Math.min(remaining, fitted.sidebar - limits.sidebar.min);
  const stillOver = fitted.sidebar + fitted.list + MIN_CONTENT_WIDTH + RESIZER_TOTAL - width;
  if (stillOver <= 0) return fitted;
  // The window is narrower than two side panes at their floors plus a readable column: take the
  // rest from both panes proportionally, never going below the hard display floor.
  const flexible = (fitted.sidebar - PANE_DISPLAY_FLOOR) + (fitted.list - PANE_DISPLAY_FLOOR);
  if (flexible <= 0) return fitted;
  const take = Math.min(stillOver, flexible);
  const sidebarShare = (fitted.sidebar - PANE_DISPLAY_FLOOR) / flexible;
  const sidebarTake = Math.round(take * sidebarShare);
  fitted.sidebar = Math.max(PANE_DISPLAY_FLOOR, fitted.sidebar - sidebarTake);
  fitted.list = Math.max(PANE_DISPLAY_FLOOR, fitted.list - (take - sidebarTake));
  return fitted;
}

/**
 * Everything the rendered cards paint. Any change forces a re-render; an unchanged
 * signature lets the caller skip DOM work entirely (keeping scroll and focus).
 *
 * @param {object} input
 * @param {string} input.lang current UI language
 * @param {object} input.ui reader query state
 * @param {Array<object>} input.visible cards that would be rendered
 * @param {Set<string>} input.highlightIds ids matched by highlight rules
 * @param {number} input.total total matches (drives the "load more" button)
 * @param {number} input.sectionSize size of the whole section, the denominator of the header
 *   counter: an article arriving outside the current query changes it without changing `total`
 * @param {number} input.hiddenCount rows suppressed by filter rules
 * @param {string|null} input.selectedId currently selected article
 * @param {(feedId: string) => string} input.feedTitleOf feed title lookup
 * @param {string} [input.rulesKey] fingerprint of the active rule set: the hidden view paints
 *   which rule hid each card, so an edited rule has to repaint even when the counts match
 * @param {boolean} [input.structureOnly] cover only what decides *which* cards exist, leaving
 *   out the per-card flags. Two calls whose structure signature matches can be reconciled by
 *   patching those flags in place instead of rebuilding every card.
 */
export function buildListSignature({
  lang,
  ui,
  visible,
  highlightIds,
  total,
  sectionSize = 0,
  hiddenCount,
  globalHidden = null,
  selectedId,
  feedTitleOf,
  rulesKey = '',
  structureOnly = false,
}) {
  const parts = [
    lang,
    rulesKey,
    listContextKey(ui),
    String(ui.visibleLimit),
    String(total),
    // 分节总数只在**完整**签名里。
    //
    // 它唯一的消费者是 `describeListCount`（`#listCount` 的文本），而 `#listCount` 的写入
    // 在 `renderArticleList` 里发生在结构签名比较**之前**——也就是说这个数字该不该变，
    // 与「哪些卡片存在」无关。任何一篇文章入库都会改它，包括被当前搜索/时间范围排除在
    // 窗口外、一张卡片都不影响的文章：实测 20000 行库、搜索命中 11111、窗口 1000 张，每次
    // 追加一篇**不匹配**的文章都让结构签名变化 → 原版 5 次到达 5 次重建（1001 卡片），去掉
    // 后 0 次；表头两版都正确（`11111 / 20005`）。匹配的文章到达时仍然会重建（`total` 与
    // `visible` 都变了），所以这不是"少重建一次正确重建"。
    structureOnly ? '' : String(sectionSize),
    String(hiddenCount),
    // The "N hidden by rules" notice prints the *global* hidden count while the list is a view,
    // so a change to it has to repaint even when nothing else moved (keeping an article in
    // another tab moved the 被过滤 badge and left the notice stale).
    globalHidden === null ? '' : String(globalHidden),
    // The selection belongs to the *full* signature only.
    //
    // It is not part of what decides which cards exist: `selectArticle()` repaints the two
    // affected cards itself, and the selection changes on every click and every `j`/`k`.
    // Including it here made the next render (guaranteed ~800 ms later by the auto-read flush and
    // its `articleFlags` echo) see a different *structure* and rebuild the whole window — up to
    // 1000 cards and ~10 000 nodes to move one highlight, on the most common interaction there
    // is. Keeping it in the full signature still makes the cheap patch pass run.
    structureOnly ? '' : (selectedId || ''),
  ];
  for (const article of visible) {
    parts.push(
      article.id,
      String(article.publishedAt || 0),
      article.title || '',
      article.excerpt || '',
      feedTitleOf(article.feedId) || '',
      highlightIds.has(article.id) ? '1' : '0'
    );
    // `filterExempt` changes *which controls a card has* (the "已免过滤" chip is inserted or
    // removed), not just a class the patch pass can toggle. Leaving it out of the structure
    // signature meant un-keeping an article whose rule no longer matched took the patch path,
    // which has no way to remove the chip: the button stayed on screen with its old label while
    // the accessible name already said otherwise.
    parts.push(article.filterExempt ? '1' : '0');
    // The remaining flags are appended as one more field per card, so a structure signature and
    // a full one still share a prefix and the separator layout cannot drift.
    if (!structureOnly) {
      parts.push(
        article.read ? '1' : '0',
        article.starred ? '1' : '0'
      );
    }
  }
  return parts.join(SIGNATURE_SEP);
}
