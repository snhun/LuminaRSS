/**
 * Persistent storage manager backed by chrome.storage.local / browser.storage.local.
 * Stores lightweight article metadata in `articles` and each article's HTML body
 * under its own key `body:<id>` so opening an article reads only that single entry
 * instead of deserializing all stored bodies.
 */
import { extApi } from './browser-api.js';
import { fnv1a } from './hash.js';
import { DEFAULT_LANG } from './i18n.js';
import { formatBadgeCount } from './view.js';
import {
  sanitizeFilterRules,
  sanitizeBuiltinRuleState,
  sanitizeBuiltinRuleEdits,
  compileFilterRules,
  isArticleHidden,
} from './filters.js';

const MAX_BODY_CHARS = 150_000;
const QUOTA_BODY_CHARS = 40_000;
// Total article-body characters written in a single storage.set(). Bodies are written
// newest-first, so an oversized refresh degrades to "older articles show their excerpt"
// instead of serialising tens of megabytes at once.
const MAX_BODY_CHARS_PER_SAVE = 4_000_000;
const QUOTA_BODY_CHARS_PER_SAVE = 1_000_000;

/** Upper bound on subscriptions, so a huge OPML import cannot turn into 10k fetches. */
export const MAX_FEEDS = 100;

// Global ceiling for the whole extension store. Article bodies are a cache, so once the
// store grows past this the oldest read-and-unstarred bodies are evicted instead of
// letting a long-lived install keep filling the disk.
//
// Exported because the refresh pipeline has to ask the same question from the other side: a row
// whose body the budget pass evicted is indistinguishable from one the per-save budget refused,
// and both look "bodyless" to `refreshFeedsJob` — which then skips the conditional-request
// headers and re-downloads the whole feed on every run. That is the right answer only while the
// store has room to keep the body; above the target the budget pass would evict it again, so the
// two rules fed each other and a library past the target re-downloaded 20–30 MB per round for
// ever. Sharing the two numbers (instead of re-declaring them in `background.js`) is what keeps
// "over budget" one definition.
export const STORAGE_BUDGET_BYTES = 200 * 1024 * 1024;
export const STORAGE_TARGET_RATIO = 0.8;
const TRIM_MAX_PASSES = 5;
/** Prefix of the per-article body cache keys (`body:<articleId>`). */
export const BODY_KEY_PREFIX = 'body:';
const VALID_THEMES = new Set(['system', 'light', 'dark']);
const VALID_FONT_SIZES = new Set(['small', 'medium', 'large']);
const VALID_CLICK_ACTIONS = new Set(['popup', 'reader']);
const VALID_CONTENT_WIDTHS = new Set(['narrow', 'medium', 'wide']);

/** Age windows offered for the automatic cleanup (0 = never). */
export const AUTO_PRUNE_DAYS = Object.freeze([0, 7, 30, 90, 180, 365]);

/**
 * Split the stored articles into "still valid" and "expired" for the age-based cleanup.
 *
 * Starred and "kept" (filter-exempt) articles never expire — both are an explicit "I want
 * this one". An article with no usable timestamp (0) is kept too: there is no evidence that
 * it is old, and deleting it would be irreversible.
 *
 * The expired rows themselves are returned, not just a count: a cleanup has to remember
 * *which* articles it dropped (see `addArticleGraves`), or the next refresh downloads them
 * again.
 *
 * @param {Array<object>} articles
 * @param {number} days 0 disables the cleanup
 * @param {number} [now]
 * @returns {{kept: Array<object>, expired: Array<object>}}
 */
export function partitionExpiredArticles(articles, days, now = Date.now()) {
  if (!Array.isArray(articles)) return { kept: [], expired: [] };
  const windowDays = Number(days);
  if (!Number.isFinite(windowDays) || windowDays <= 0) return { kept: articles, expired: [] };
  const cutoff = now - windowDays * 24 * 60 * 60 * 1000;
  const kept = [];
  const expired = [];
  for (const article of articles) {
    const publishedAt = Number(article && article.publishedAt) || 0;
    const keptByUser = Boolean(article && (article.starred || article.filterExempt));
    if (!keptByUser && publishedAt > 0 && publishedAt < cutoff) expired.push(article);
    else kept.push(article);
  }
  return { kept, expired };
}

/**
 * Tombstones for deleted articles: `{ [articleId]: feedId }`.
 *
 * Dropping an article only removes *our* copy — the feed keeps publishing the item, so the
 * next refresh re-created it, with a fresh unread state and a notification. That made
 * "clean up old articles" and "clean up read articles" look like they did nothing at all.
 * The ids of everything a cleanup removed are remembered here and skipped at ingestion.
 *
 * Bounded by insertion order (= deletion order): once the newest `MAX_ARTICLE_GRAVES` are
 * kept, the oldest tombstones are forgotten. The only consequence is that an item which is
 * still inside its feed's window after thousands of later deletions can come back once.
 *
 * The cap covers a full library at its largest allowed size (`MAX_FEEDS` × the 200-article
 * retention ceiling): a single "clean up read articles" can legitimately delete that many,
 * and keeping only the first 6000 of them would resurrect the newest — i.e. exactly the ones
 * still in the feed window.
 */
export const MAX_ARTICLE_GRAVES = 20000;
const GRAVE_UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/** Validate a stored tombstone map; anything unrecognisable is dropped. */
export function sanitizeArticleGraves(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const ids = Object.keys(raw);
  // This runs on every storage read, so the common case (an intact map) is scanned once and
  // handed back as-is instead of being rebuilt into a second 20k-key object per read.
  let dirty = false;
  for (const id of ids) {
    if (!id || GRAVE_UNSAFE_KEYS.has(id) || typeof raw[id] !== 'string') {
      dirty = true;
      break;
    }
  }
  // Insertion order is deletion order: if a store somehow exceeds the cap, keep the newest.
  const kept = ids.length > MAX_ARTICLE_GRAVES ? ids.slice(ids.length - MAX_ARTICLE_GRAVES) : ids;
  if (!dirty && kept.length === ids.length) return raw;
  const out = {};
  for (const id of kept) {
    if (!id || GRAVE_UNSAFE_KEYS.has(id)) continue;
    out[id] = typeof raw[id] === 'string' ? raw[id] : '';
  }
  return out;
}

/** Keep the most recently recorded tombstones. */
export function capArticleGraves(graves, limit = MAX_ARTICLE_GRAVES) {
  const source = graves && typeof graves === 'object' ? graves : {};
  const ids = Object.keys(source);
  if (ids.length <= limit) return source;
  const out = {};
  for (const id of ids.slice(ids.length - limit)) out[id] = source[id];
  return out;
}

/** Is this article one the user deleted on purpose? */
export function isGraveArticle(articleId, graves) {
  return Boolean(articleId && graves && Object.prototype.hasOwnProperty.call(graves, articleId));
}

/**
 * Persist tombstones for articles that are being deleted.
 *
 * `lowPriority` marks tombstones this extension generated on its own (age cleanup, retention
 * overflow) as opposed to ones standing for a decision the user made (deleting a feed, "clean
 * up read articles"). Both share the one capped map, and the cap evicts oldest-first, so
 * without this distinction a busy install's routine churn would push the user's own
 * tombstones out — and the articles those stood for would come back as brand-new unread
 * items, which is the exact regression the tombstones exist to prevent. Low-priority entries
 * are inserted at the *front* of the map so the cap discards them first.
 *
 * @param {Array<object>} articles rows about to be removed
 * @param {{lowPriority?: boolean}} [options]
 */
export function addArticleGraves(articles, { lowPriority = false } = {}) {
  const rows = (Array.isArray(articles) ? articles : [])
    .filter((article) => article && isNonEmptyString(article.id))
    .map((article) => [article.id, isNonEmptyString(article.feedId) ? article.feedId : '']);
  if (rows.length === 0) return Promise.resolve({});
  return enqueueStorageWrite(async () => {
    const data = await extApi.storage.local.get('articleGraves');
    const graves = sanitizeArticleGraves(data.articleGraves);
    const capped = capArticleGraves(mergeGraves(graves, rows, { lowPriority }));
    await extApi.storage.local.set({ articleGraves: capped });
    return capped;
  });
}

/**
 * Merge freshly recorded tombstones into the stored map, newest-aware.
 *
 * Extracted because `graveDroppedRows()` had a hand-copied second implementation: the recency
 * rule (a user's own deletion outlives a machine-generated one) has to hold in both places, and
 * a fix to one copy would have silently diverged from the other.
 *
 * @param {object} graves sanitised stored map, mutated when `lowPriority` is false
 * @param {Array<[string, string]>} rows `[articleId, feedId]`, newest first
 * @param {{lowPriority?: boolean}} options
 * @returns {object} the merged map, uncapped
 */
function mergeGraves(graves, rows, { lowPriority = false } = {}) {
  // Oldest first, so that after the cap the *newest* deletions are the ones remembered — they
  // are the articles most likely to still be inside their feed's window. (Callers hand us
  // newest-first arrays, which is the order the store keeps.)
  const added = {};
  for (const [id, feedId] of [...rows].reverse()) {
    delete graves[id];
    added[id] = feedId;
  }
  if (!lowPriority) {
    // Re-inserting moves the id to the end, so the map stays ordered by recency.
    for (const [id, feedId] of Object.entries(added)) graves[id] = feedId;
    return graves;
  }
  // Front of the map: `capArticleGraves` keeps the tail, so these go first. At the cap this
  // means a machine-generated tombstone can itself be discarded immediately — which is the
  // intended trade: the user's own deletions are the ones that must survive, and the worst case
  // for a dropped one is that the article reappears once.
  const next = { ...added };
  for (const [id, feedId] of Object.entries(graves)) {
    // `hasOwnProperty`, not `in`: an id spelled `toString` would otherwise be treated as already
    // present and silently dropped (the same prototype-chain hazard `GRAVE_UNSAFE_KEYS` guards
    // on the read side).
    if (!Object.prototype.hasOwnProperty.call(next, id)) next[id] = feedId;
  }
  return next;
}

/**
 * Forget a feed's tombstones. Re-subscribing to a feed the user once cleaned up should show
 * the full current list, not the leftovers of an earlier decision.
 *
 * @param {string} feedId
 * @param {{keep?: boolean}} [options] `keep: true` returns the rows this call *removed* instead of
 *   the cleared map, so a caller whose follow-up write can still fail can put them back.
 *   `DELETE_FEED` clears before writing the removal (an MV3 eviction between the two writes must
 *   not leave a feed that is gone while its tombstones stay), and if that removal then rejects the
 *   store still has the feed — so the tombstones have to come back or the next refresh re-ingests
 *   everything the user cleaned up. Only that restore needs the removed rows; every other caller
 *   reads the result as "what the store holds now", which is what the default keeps returning.
 * @returns {Promise<object>} the cleared map (default), or the removed rows with `keep: true`
 */
export function forgetFeedGraves(feedId, { keep = false } = {}) {
  if (!isNonEmptyString(feedId)) return Promise.resolve({});
  return enqueueStorageWrite(async () => {
    const data = await extApi.storage.local.get('articleGraves');
    const graves = sanitizeArticleGraves(data.articleGraves);
    const removed = {};
    for (const [id, owner] of Object.entries(graves)) {
      if (owner === feedId) {
        removed[id] = owner;
        delete graves[id];
      }
    }
    if (Object.keys(removed).length === 0) return keep ? removed : graves;
    await extApi.storage.local.set({ articleGraves: graves });
    return keep ? removed : graves;
  });
}

/**
 * Articles the user explicitly asked to keep: starred, or "kept" (filter-exempt) in the
 * filtered view. Both are an explicit "I want this one", so every retention path — the
 * per-feed limit, the age cleanup, quota recovery and "clean up read articles" — has to
 * honour them the same way.
 */
export function isPinnedArticle(article) {
  return Boolean(article && (article.starred || article.filterExempt));
}

/**
 * Enforce the per-feed retention limit over the stored articles.
 *
 * Mirrors what a refresh does when it merges a feed (pinned articles are never dropped, the
 * newest `maxPerFeed` of the rest are kept), so lowering the limit in the settings panel
 * takes effect immediately instead of waiting for the next scheduled refresh — a manual-only
 * setup would otherwise keep the old, higher limit forever.
 *
 * The array is expected newest-first, which is how every save writes it.
 *
 * The dropped rows are returned, not just a count, for the same reason
 * `partitionExpiredArticles` returns them: a cleanup has to remember *which* articles it
 * removed, or the feed's next refresh re-ingests them as brand-new unread articles and
 * announces them in a notification. Retention was the one removal path that could not do
 * that, because it only reported a number.
 *
 * @param {Array<object>} articles
 * @param {number} maxPerFeed
 * @returns {{kept: Array<object>, dropped: Array<object>, removed: number}}
 */
export function trimToRetentionLimit(articles, maxPerFeed) {
  if (!Array.isArray(articles)) return { kept: [], dropped: [], removed: 0 };
  const limit = Number(maxPerFeed);
  if (!Number.isFinite(limit) || limit <= 0) return { kept: articles, dropped: [], removed: 0 };
  const cap = Math.floor(limit);
  const perFeed = new Map();
  const kept = [];
  const dropped = [];

  // A structurally broken row is dropped from the store but is not a tombstone candidate
  // (there is no id to remember), so it is counted separately from the retention overflow.
  let malformed = 0;
  for (const article of articles) {
    if (!article || typeof article !== 'object') {
      malformed += 1;
      continue;
    }
    if (isPinnedArticle(article)) {
      kept.push(article);
      continue;
    }
    const feedId = article.feedId || '';
    const used = perFeed.get(feedId) || 0;
    if (used >= cap) {
      dropped.push(article);
      continue;
    }
    perFeed.set(feedId, used + 1);
    kept.push(article);
  }
  return dropped.length > 0 || malformed > 0
    ? { kept, dropped, removed: dropped.length + malformed }
    : { kept: articles, dropped: [], removed: 0 };
}

/** Default and allowed range for the per-feed article retention setting. */
export const DEFAULT_MAX_ARTICLES_PER_FEED = 50;
export const ARTICLE_RETENTION_LIMITS = Object.freeze({ min: 20, max: 200 });
/**
 * Ceilings on the two free-text fields a subscription row keeps.
 *
 * The parser clamps a feed's own title at 512 characters for the same reason it clamps an
 * article title: it is stored once per subscription, rendered in the sidebar and written back
 * out by the OPML export. A title the *user* or an OPML file supplies never went through the
 * parser, so a file with a 2 MB `text` attribute put 2 MB into `feeds` — an array that is
 * rewritten in full on every refresh. `repairFeedRow` clamps on read as well, so a store that
 * already holds one heals itself.
 */
export const MAX_FEED_TITLE_CHARS = 512;
export const MAX_FEED_FOLDER_CHARS = 256;

/** Trim to `limit` on a code-point boundary, marking the cut. */
export function clampFeedText(value, limit) {
  const str = typeof value === 'string' ? value : '';
  if (str.length <= limit) return str;
  const cut = str.slice(0, limit - 1);
  return `${cut.replace(/[\uD800-\uDBFF]$/, '')}…`;
}
/**
 * Allowed range for the auto-refresh interval, in minutes. `0` means manual only.
 *
 * The upper bound is not cosmetic: `chrome.alarms` takes any positive number, so a stored
 * `1e12` minutes creates an alarm that will never fire again — the setting looks on, the
 * reader stops refreshing, and nothing reports it. Two weeks is the longest interval the UI
 * offers, so the cap is a week past that and can never bite a legitimate choice.
 */
export const REFRESH_INTERVAL_LIMITS = Object.freeze({ min: 5, max: 20160 });
/** Default split of the three reader panes (sidebar / article list / content). */
export const DEFAULT_COLUMNS = Object.freeze({ sidebar: 260, list: 340 });
/** Drag limits for the same panes, shared with the reader's resize handles. */
export const COLUMN_LIMITS = Object.freeze({
  sidebar: Object.freeze({ min: 200, max: 420 }),
  list: Object.freeze({ min: 260, max: 560 }),
});

let writeQueue = Promise.resolve();

function enqueueStorageWrite(fn) {
  const next = writeQueue.then(fn, fn);
  writeQueue = next.catch(() => {});
  return next;
}

/**
 * Storage keys whose change means "the article set or its metadata moved".
 * Shared with the two UI pages so a new key cannot be added to one listener and forgotten
 * in the other (which silently froze read/star state in the second tab).
 */
export const STORAGE_DATA_KEYS = Object.freeze(['feeds', 'articles', 'articleFlags', 'filterRules']);

/**
 * Last settings object this context read or wrote.
 *
 * Only the background worker writes settings, so within it this stays authoritative; it
 * spares the unread-badge pass (which runs after every single read/star toggle) a fresh
 * `storage.local.get('settings')` round trip.
 */
let settingsCache = null;

function rememberSettings(settings) {
  if (settings && typeof settings === 'object') settingsCache = settings;
  return settings;
}

/** The shipped defaults. Not exported: `sanitizeSettings()` is the only way in, so a caller
 * cannot build a settings object that skipped validation. */
const DEFAULT_SETTINGS = {
  lang: DEFAULT_LANG, // Default Chinese ('zh_CN'), supports 'en'
  theme: 'system',    // 'system' | 'light' | 'dark'
  fontSize: 'medium', // 'small' | 'medium' | 'large'
  contentWidth: 'medium', // 'narrow' | 'medium' | 'wide' — article column width
  clickAction: 'popup',   // 'popup' | 'reader' — what the toolbar icon opens
  listCollapsed: true,    // second pane starts with its filter rows collapsed
  showFavicons: true,     // false = every feed uses the neutral RSS glyph
  builtinRuleState: {},   // per-rule switches: { builtinAd: false }
  builtinRuleEdits: {},   // per-rule edits: { builtinAd: { pattern, field, action, feedId } }
  builtinRulesExpanded: false, // the built-in group starts collapsed in the rule panel
  columnWidths: { ...DEFAULT_COLUMNS },
  refreshInterval: 30, // minutes (0 = manual)
  notifyNew: false,
  openUnread: false,      // the reader opens on the unread view
  autoMarkRead: true,
  maxArticlesPerFeed: DEFAULT_MAX_ARTICLES_PER_FEED,
  autoPruneDays: 0,       // 0 = never; otherwise drop articles older than N days
};

function clampColumn(value, { min, max }, fallback) {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(min, Math.min(max, Math.round(num)));
}

/** Validate a stored pane split; a partially corrupt object still yields usable widths. */
export function sanitizeColumnWidths(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  return {
    sidebar: clampColumn(src.sidebar, COLUMN_LIMITS.sidebar, DEFAULT_COLUMNS.sidebar),
    list: clampColumn(src.list, COLUMN_LIMITS.list, DEFAULT_COLUMNS.list),
  };
}

export function sanitizeSettings(raw) {
  const merged = { ...DEFAULT_SETTINGS, ...(raw || {}) };
  const interval = Number(merged.refreshInterval);
  // Only a number or a numeric string is a retention limit. `Number(null)`, `Number('')`,
  // `Number(false)` and `Number([])` are all 0 — finite, so they passed the guard below and were
  // clamped to the *minimum* retention: the most destructive legal value, applied immediately
  // and with tombstones, while a merely unparsable value ('lots') fell back to the default. An
  // unreadable setting must fall back to the shipped default, never to the floor.
  const maxArtRaw = merged.maxArticlesPerFeed;
  const maxArt = typeof maxArtRaw === 'number' || (typeof maxArtRaw === 'string' && maxArtRaw.trim() !== '')
    ? Number(maxArtRaw)
    : NaN;
  const pruneDays = Number(merged.autoPruneDays);
  const next = {
    lang: merged.lang === 'en' ? 'en' : 'zh_CN',
    theme: VALID_THEMES.has(merged.theme) ? merged.theme : 'system',
    fontSize: VALID_FONT_SIZES.has(merged.fontSize) ? merged.fontSize : 'medium',
    contentWidth: VALID_CONTENT_WIDTHS.has(merged.contentWidth) ? merged.contentWidth : 'medium',
    clickAction: VALID_CLICK_ACTIONS.has(merged.clickAction) ? merged.clickAction : 'popup',
    listCollapsed: merged.listCollapsed !== false,
    showFavicons: merged.showFavicons !== false,
    builtinRuleState: sanitizeBuiltinRuleState(merged.builtinRuleState),
    builtinRuleEdits: sanitizeBuiltinRuleEdits(merged.builtinRuleEdits),
    builtinRulesExpanded: merged.builtinRulesExpanded === true,
    columnWidths: sanitizeColumnWidths(merged.columnWidths),
    // Out of range (including a value too large for the alarm to ever fire) means "manual":
    // reporting it as enabled while nothing refreshes is worse than saying it is off. The
    // `alarms` API accepts any positive period, so an out-of-range value would create an alarm
    // that never fires — a silent stop that looks like a working setting.
    refreshInterval: Number.isFinite(interval)
      && interval >= REFRESH_INTERVAL_LIMITS.min
      && interval <= REFRESH_INTERVAL_LIMITS.max
      ? Math.round(interval)
      : 0,
    notifyNew: Boolean(merged.notifyNew),
    openUnread: merged.openUnread === true,
    autoMarkRead: Boolean(merged.autoMarkRead),
    maxArticlesPerFeed: Number.isFinite(maxArt)
      ? Math.max(
        ARTICLE_RETENTION_LIMITS.min,
        Math.min(ARTICLE_RETENTION_LIMITS.max, Math.round(maxArt))
      )
      : DEFAULT_SETTINGS.maxArticlesPerFeed,
    autoPruneDays: AUTO_PRUNE_DAYS.includes(pruneDays) ? pruneDays : 0,
  };
  return next;
}

/**
 * A tiny fingerprint of an article body, stored on the row.
 *
 * Change detection used to compare the 140-character *excerpt*, so an edit deeper in the body
 * was invisible: the feed's new HTML sat in memory next to the merge and the old cached copy
 * stayed on screen forever. Comparing the whole body is not an option (it is up to 150k chars
 * and would be read back for every article on every refresh), so the length plus a 32-bit hash
 * of what is actually cached is recorded at write time instead. Two different bodies colliding
 * on both length and hash is possible but harmless — the failure mode is exactly today's
 * behaviour, a stale body for one article.
 *
 * The middle field is the body's **UTF-8 byte length**, and it exists for the storage budget.
 * The first field is `String.length` (UTF-16 code units), which is what the fingerprint compares;
 * charging it as `length * 2` bytes against a budget measured in UTF-8 made the eviction pass
 * stop at the wrong point in both directions — a CJK body was under-charged by a third (so the
 * pass ran 33% too deep and permanently evicted bodies it did not need to), an ASCII body was
 * over-charged 2× (so a 400 MB store stopped after three of its five passes, still 80 MB over
 * target). The byte count cannot be recovered from the character count, so it is recorded here.
 *
 * @param {string} html body as it will be stored
 * @returns {string} `length:bytes:hash`, or '' for an empty body
 */
export function bodyFingerprint(html) {
  const str = typeof html === 'string' ? html : '';
  if (!str) return '';
  return `${str.length}:${utf8Length(str)}:${fnv1a(str)}`;
}

/**
 * Hard-cap an article body. Truncation lands on a tag boundary when possible so the
 * stored HTML never ends mid-`<tag attr="...` (which would render as stray text).
 */
export function capBody(html, limit = MAX_BODY_CHARS) {
  if (!html) return '';
  const str = String(html);
  if (str.length <= limit) return str;
  const window = str.slice(0, limit);
  const lastGt = window.lastIndexOf('>');
  // Only trust the boundary if it keeps at least the last 10% of the payload.
  if (lastGt > 0 && lastGt >= limit * 0.9) return window.slice(0, lastGt + 1);
  return window;
}

function bodyKey(articleId) {
  return `${BODY_KEY_PREFIX}${articleId}`;
}

/**
 * Body ids this module has deleted since the current save started.
 *
 * `reconcileBodyKeys()` exists because a save can carry a `bodyKey` whose body a *concurrent*
 * budget pass has already evicted. Proving that used to mean dumping the whole store on every
 * save — a 200 MB deserialisation per write on Chromium 110–129 / Firefox 140–142, where
 * `getKeys()` does not exist yet, and the dump is only affordable when it is not.
 *
 * The evictions all happen inside this module (`trimBodyStorage`, `pruneOrphanBodies`), so the
 * answer is already known here. The set is small (bounded by one trim's eviction cap), it is
 * cleared when a save consumes it, and it is keyed by article id rather than by storage key.
 */
let evictedBodyIds = new Set();

/**
 * Ids whose cached body the **global budget** pass removed, for the lifetime of this worker.
 *
 * `evictedBodyIds` above answers a different question and is wiped by every save: it exists so a
 * snapshot that is already in flight cannot write a fingerprint back for a body this module just
 * deleted. This set answers the refresh pipeline's question — "can this row's body still be
 * fetched, or would the budget pass delete it again?" — and a budget eviction is permanent for as
 * long as the store stays over target, so the answer must not expire with the next save.
 *
 * Without it the two rules fed each other. A budget-evicted row has an excerpt and no `bodyKey`,
 * which is exactly the shape `refreshFeedsJob` reads as "a body the per-save budget refused", so
 * it skipped the conditional-request headers and re-downloaded the whole feed on every run; the
 * re-download pushed the store back over target, the budget pass evicted again, and a library
 * past the target re-fetched 20–30 MB per round for ever. A row the per-save budget refused is
 * *not* recorded here: there is room for it, and one full parse does converge.
 *
 * Bounded by insertion order (oldest first out) so a long-lived worker cannot grow it without
 * limit; the ceiling matches the largest library the store allows.
 */
const BUDGET_EVICTED_LIMIT = 20_000;
const budgetEvictedIds = new Map();

function rememberBudgetEviction(articleId) {
  if (!isNonEmptyString(articleId)) return;
  // Re-insert so the map stays ordered by recency.
  budgetEvictedIds.delete(articleId);
  budgetEvictedIds.set(articleId, true);
  if (budgetEvictedIds.size > BUDGET_EVICTED_LIMIT) {
    const oldest = budgetEvictedIds.keys().next().value;
    budgetEvictedIds.delete(oldest);
  }
}

/**
 * Was this row's body removed by the storage budget (as opposed to never written)?
 *
 * The refresh pipeline uses it to leave such a row out of its "this feed is missing bodies, so a
 * `304` would strand it" count: re-downloading cannot help while the store is over budget.
 *
 * @param {string} articleId
 * @returns {boolean}
 */
export function wasBodyEvicted(articleId) {
  return isNonEmptyString(articleId) && budgetEvictedIds.has(articleId);
}

/**
 * Bytes a row's cached body is charged, read from its `bodyKey` (`length:bytes:hash`), or 0.
 *
 * The budget pass has to know how much a body it just deleted was worth, and re-reading the body
 * to find out would defeat the point. The number is already on the row.
 *
 * Rows written before the byte field existed carry `length:hash`, so the UTF-16 estimate is kept
 * as the fallback rather than reporting 0 (which would make those bodies look free and the pass
 * would never converge).
 *
 * @param {object} article
 * @returns {number}
 */
function bodyBytesOf(article) {
  const key = article && article.bodyKey;
  if (typeof key !== 'string') return 0;
  const parts = key.split(':');
  if (parts.length >= 3) {
    const bytes = Number(parts[1]);
    if (Number.isFinite(bytes) && bytes > 0) return bytes;
  }
  const chars = Number(parts[0]);
  return Number.isFinite(chars) && chars > 0 ? chars * 2 : 0;
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.length > 0;
}

/**
 * Drop structurally broken rows (legacy or partially written records) so a single bad
 * entry can never produce `undefined` map keys or a crashing render pass.
 * Returns the original array untouched when every row is valid (avoids needless copies
 * that would defeat the WeakMap caches used by the filter engine).
 */
function normalizeFeeds(raw) {
  if (!Array.isArray(raw)) return [];
  let changed = false;
  const out = [];
  // The feed id is the primary key for articles, filter scopes and sidebar rows, so a stored
  // duplicate would make every one of those ambiguous (two rows for one feed, one badge that
  // silently belongs to the last of them). A store can only get one through corruption, and
  // the first row is the one every other record already points at.
  const seenIds = new Set();
  for (const feed of raw) {
    if (!feed || typeof feed !== 'object' || !isNonEmptyString(feed.id) || !isNonEmptyString(feed.url)) {
      changed = true;
      continue;
    }
    if (seenIds.has(feed.id)) {
      changed = true;
      continue;
    }
    seenIds.add(feed.id);
    // Coerce the fields the UI calls string methods on. `(feed.folder || '').trim()` threw on a
    // stored number and the whole sidebar render aborted, leaving an empty feed list and every
    // click erroring — one corrupt field took the page down. The row is repaired, not dropped:
    // its id, url and articles are still perfectly good.
    const repaired = repairFeedRow(feed);
    if (repaired !== feed) changed = true;
    out.push(repaired);
  }
  return changed ? out : raw;
}

/**
 * Return `feed` itself when every field already has the right type, or a repaired copy.
 *
 * Returning the original object keeps the common case allocation-free — `getStorageState()` runs
 * on every reload, and the reader compares array identity to decide whether cached derivations
 * are still valid.
 */
function repairFeedRow(feed) {
  const title = clampFeedText(
    typeof feed.title === 'string' ? feed.title : String(feed.title ?? feed.url),
    MAX_FEED_TITLE_CHARS
  );
  const folder = clampFeedText(typeof feed.folder === 'string' ? feed.folder : '', MAX_FEED_FOLDER_CHARS);
  const icon = typeof feed.icon === 'string' ? feed.icon : '';
  const siteUrl = typeof feed.siteUrl === 'string' ? feed.siteUrl : '';
  const lastError = typeof feed.lastError === 'string' ? feed.lastError : '';
  const failCount = Number(feed.failCount);
  const lastFetched = Number(feed.lastFetched);
  const nextFailCount = Number.isFinite(failCount) ? failCount : 0;
  const nextLastFetched = Number.isFinite(lastFetched) ? lastFetched : 0;
  // A field that is *absent* is already in the shape this function would write, so it is not a
  // repair.
  //
  // Comparing the coerced value against the raw one treated every missing field as a mismatch:
  // `'' === undefined` is false and `0 === undefined` is false, so a row written before
  // `folder`/`failCount`/`lastFetched` existed was rebuilt into a fresh object on *every* read —
  // defeating the array-identity contract this function exists to keep (the reader compares
  // array identity to decide whether its cached derivations are still valid).
  const unchanged = (raw, next) => raw === undefined || raw === next;
  if (
    unchanged(feed.title, title)
    && unchanged(feed.folder, folder)
    && unchanged(feed.icon, icon)
    && unchanged(feed.siteUrl, siteUrl)
    && unchanged(feed.lastError, lastError)
    && unchanged(feed.failCount, nextFailCount)
    && unchanged(feed.lastFetched, nextLastFetched)
  ) {
    return feed;
  }
  return {
    ...feed,
    title,
    folder,
    icon,
    siteUrl,
    lastError,
    failCount: nextFailCount,
    lastFetched: nextLastFetched,
  };
}

/*
 * Read/star/kept flags live in their own key (`articleFlags: { [id]: bitfield }`).
 *
 * Toggling a flag is by far the most frequent write (every article opened, every star), and
 * rewriting the whole article array for it cost a JSON serialise of up to tens of thousands
 * of rows per click. With the flags split out, that write is a small table; the rows only
 * change when the article list itself does. `articles` therefore stores the immutable half
 * and every read hydrates the two back together, so nothing else in the code base needs to
 * know about the split.
 */
const FLAG_READ = 1;
const FLAG_STARRED = 2;
const FLAG_EXEMPT = 4;

function flagsOf(article) {
  let flags = 0;
  if (article.read) flags |= FLAG_READ;
  if (article.starred) flags |= FLAG_STARRED;
  if (article.filterExempt) flags |= FLAG_EXEMPT;
  return flags;
}

/** id -> bitfield, skipping the (majority) untouched rows so the table stays small. */
function buildFlagsTable(articles) {
  const table = {};
  for (const article of articles) {
    const flags = flagsOf(article);
    if (flags) table[article.id] = flags;
  }
  return table;
}

/** The stored half of an article: everything that does not change while reading. */
function toArticleRow(article) {
  return {
    id: article.id,
    feedId: article.feedId,
    title: article.title,
    link: article.link,
    excerpt: article.excerpt,
    author: article.author,
    publishedAt: article.publishedAt,
    // Only present for articles whose body is cached; absent otherwise so the row stays small.
    ...(article.bodyKey ? { bodyKey: article.bodyKey } : {}),
  };
}

/**
 * Rebuild the in-memory article from its row plus its flags. Malformed rows are repaired on
 * the way (a string timestamp makes Intl.format throw, a non-string title leaks
 * "[object Object]" into the list).
 */
function hydrateArticle(row, flags) {
  const publishedAt = Number(row.publishedAt);
  const article = {
    ...row,
    title: typeof row.title === 'string' ? row.title : String(row.title ?? ''),
    excerpt: typeof row.excerpt === 'string' ? row.excerpt : String(row.excerpt ?? ''),
    author: typeof row.author === 'string' ? row.author : String(row.author ?? ''),
    link: typeof row.link === 'string' ? row.link : String(row.link ?? ''),
    // Unknown timestamps sort last instead of throwing inside Intl.format().
    publishedAt: Number.isFinite(publishedAt) ? publishedAt : 0,
    read: (flags & FLAG_READ) !== 0,
    starred: (flags & FLAG_STARRED) !== 0,
  };
  // Only carry the key when the article is exempt: most rows never have it, and the filter
  // engine tests `filterExempt !== undefined` as "present".
  if (flags & FLAG_EXEMPT) article.filterExempt = true;
  else delete article.filterExempt;
  return article;
}

/**
 * @param {Array<object>} raw stored rows
 * @param {object|null|undefined} flagsTable `articleFlags`, absent on stores written by
 *   versions that kept the flags inside the rows.
 */
function normalizeArticles(raw, flagsTable) {
  if (!Array.isArray(raw)) return [];
  const hasTable = Boolean(flagsTable) && typeof flagsTable === 'object';
  const out = [];
  // Article ids are a 32-bit FNV hash, so a collision is not hypothetical: at the 20 000-row
  // ceiling (100 feeds x the 200-article maximum) the birthday bound puts it near 5%. Two rows
  // sharing an id share one `articleFlags` entry and one `body:<id>` slot, so unrelated
  // articles silently inherit each other's read/star state and cached body. Keeping the first row and
  // dropping the rest is the same trade the store already makes for malformed rows, and it
  // stops the crossover at the read path — the row that survives is the one that was stored
  // first (newest-first ordering), which is the one whose body is actually under that key.
  const seenIds = new Set();
  for (const row of raw) {
    if (!row || typeof row !== 'object' || !isNonEmptyString(row.id) || !isNonEmptyString(row.feedId)) {
      continue;
    }
    if (seenIds.has(row.id)) continue;
    seenIds.add(row.id);
    const flags = hasTable ? Number(flagsTable[row.id]) || 0 : flagsOf(row);
    out.push(hydrateArticle(row, flags));
  }
  return out;
}

/**
 * Load lightweight state (feeds, article metadata, settings, filterRules).
 *
 * @param {{graves?: boolean}} [options] `graves: false` leaves the tombstone map out of the read.
 *   Only the worker consults it (ingestion); the reader and the popup used to deserialise and
 *   re-validate up to 20 000 ids (~0.9 MB of JSON) on every open and on every storage echo for
 *   a value they never read.
 */
export async function getStorageState({ graves = true } = {}) {
  const data = await extApi.storage.local.get([
    'feeds', 'articles', 'articleFlags', 'settings', 'filterRules',
    ...(graves ? ['articleGraves'] : []),
  ]);
  const settings = rememberSettings(sanitizeSettings(data.settings));
  return {
    feeds: normalizeFeeds(data.feeds),
    articles: normalizeArticles(data.articles, data.articleFlags),
    // Ids the user deleted on purpose; ingestion skips them so a cleanup stays done.
    articleGraves: graves ? sanitizeArticleGraves(data.articleGraves) : {},
    settings,
    filterRules: sanitizeFilterRules(data.filterRules),
  };
}

/**
 * Read only the article list plus the rules needed for the unread badge.
 * Used by the read/star hot path, which must not rewrite feeds or article bodies.
 */
export async function getArticlesOnly() {
  const data = await extApi.storage.local.get(['articles', 'articleFlags', 'filterRules']);
  return {
    articles: normalizeArticles(data.articles, data.articleFlags),
    filterRules: sanitizeFilterRules(data.filterRules),
  };
}

/**
 * Load a single article's HTML body on demand (O(1) key lookup).
 */
export async function getArticleBody(articleId) {
  if (!articleId) return '';
  const key = bodyKey(articleId);
  const data = await extApi.storage.local.get(key);
  return typeof data[key] === 'string' ? data[key] : '';
}

/**
 * Read just the settings object. Callers that need the built-in rule switches but must
 * not pull feeds and article bodies use this instead of the full state.
 */
export async function getSettings() {
  const data = await extApi.storage.local.get('settings');
  return rememberSettings(sanitizeSettings(data.settings));
}

export function saveSettings(partial) {
  return enqueueStorageWrite(async () => {
    // Settings are toggled often (theme / font / language): never pull the article list for this.
    const data = await extApi.storage.local.get('settings');
    const current = sanitizeSettings(data.settings);
    const patch = partial && typeof partial === 'object' ? partial : {};
    // Nested values merge field-by-field so a partial update cannot reset the other
    // pane's width, or drop a built-in rule override, back to its default.
    const next = sanitizeSettings({
      ...current,
      ...patch,
      columnWidths: { ...current.columnWidths, ...(patch.columnWidths || {}) },
      builtinRuleState: { ...current.builtinRuleState, ...(patch.builtinRuleState || {}) },
      builtinRuleEdits: mergeBuiltinRuleEdits(current.builtinRuleEdits, patch.builtinRuleEdits),
    });
    await extApi.storage.local.set({ settings: next });
    return rememberSettings(next);
  });
}

/**
 * Merge a `builtinRuleEdits` patch into the stored map, honouring deletions.
 *
 * `builtinRuleState` can be deep-merged blindly because a switch is never removed. An edit *can*
 * be: "恢复默认" deletes one, so a plain spread could never express it. And replacing the whole
 * map — which is what happened before, since `builtinRuleEdits` was not merged at all — made two
 * overlapping writers (a reader tab plus a second tab, or a save racing `DELETE_FEED`, which
 * rebuilds the map from its own snapshot) silently drop each other's rule edit.
 *
 * The patch therefore carries the *whole* map it intends to produce, and this function only
 * reconciles it with what is stored: a `null` value means "remove this rule's edit", anything
 * else replaces it. Passing no `builtinRuleEdits` at all leaves the stored map untouched.
 *
 * @param {object|undefined} stored the map currently in settings
 * @param {object|undefined} patch `{ [ruleId]: edit | null }`, or undefined to keep as-is
 * @returns {object} the merged map (unvalidated; `sanitizeSettings` runs next)
 */
function mergeBuiltinRuleEdits(stored, patch) {
  if (!patch || typeof patch !== 'object') return stored || {};
  const out = { ...(stored && typeof stored === 'object' ? stored : {}) };
  for (const [ruleId, edit] of Object.entries(patch)) {
    if (edit === null) delete out[ruleId];
    else if (edit && typeof edit === 'object') out[ruleId] = edit;
  }
  return out;
}

export function saveFilterRules(rules) {
  return enqueueStorageWrite(async () => {
    const cleaned = sanitizeFilterRules(rules);
    await extApi.storage.local.set({ filterRules: cleaned });
    return cleaned;
  });
}

/**
 * Persist feed metadata only (avoids rewriting the full articles array when articles did not change).
 */
export function saveFeedsOnly(feeds) {
  return enqueueStorageWrite(async () => {
    await extApi.storage.local.set({ feeds });
  });
}

// `storage.local.getKeys()` (Chromium 130+, **Firefox 143**) answers from the key index. It is
// missing on the whole Firefox 140–142 range the manifest still allows, where the only way to
// enumerate keys is `get(null)` — which deserialises *every* body into the worker's heap at
// once. A size guard used to skip the sweep above 8 MB, which is ≈27 full bodies: on any real
// store the orphan sweep silently did nothing at all, and orphan keys are exactly what the
// budget pass cannot reclaim (it only removes bodies whose article row still exists).
//
// So the fallback is the dump itself, and the list it hands back is **complete**. The dump is
// unavoidable on those runtimes and its keys are already in memory, so truncating the list
// afterwards only throws away work that has already been paid for.
//
// It used to keep the *newest* 4 000 keys (`keys.slice(-ORPHAN_SCAN_MAX_KEYS)`) on the theory
// that "bodies are written newest-first, so that is where an orphan lives". The paths that
// orphan a body are the retention cap and the age cleanup, and those delete the **oldest** rows
// — whose `body:<id>` keys were written longest ago and therefore sit at the *front* of the key
// list. The window excluded exactly the keys it existed to find, so the sweep deleted nothing
// and the slice was pure self-harm. Measured on a 100-source × 200-row store with 2 000-character
// bodies churning 1 000 rows per round: orphans grew 10 000 → 20 000 → 30 000 over 30 rounds with
// zero `remove()` calls, while the same run with `getKeys()` reclaimed every one of them. The
// harm is not only space — an orphan-inflated store crosses the 200 MB budget, and from then on
// the budget pass can only reclaim *live* bodies to get back under it.
//
// The dump's cost is unchanged: one whole-store deserialisation (measured on a 200 MB store:
// 152 ms of `JSON.parse` plus 287 ms to serialise it back, and a 200–400 MB transient heap inside
// the worker), once per final refresh batch. Chromium 110–129 has `getBytesInUse` but not
// `getKeys`, so it pays the same dump here. Removing it entirely needs a persisted index of body
// keys, which is deliberately not built: an index that ever drifts low turns into an orphan that
// is never reclaimed, and the store's ability to repair itself is worth more than one sweep on
// runtimes that are long past their end of life.

/**
 * Every stored key, or `null` when the store cannot be enumerated.
 *
 * The list is always **complete**, and both callers depend on that. `reconcileBodyKeys()` deletes
 * a row's fingerprint when its body is missing from the list, so a truncated window reads as
 * "the body is gone" — that once stripped `bodyKey` from 16 002 of 20 000 rows whose bodies were
 * all still on disk, and a stripped row makes the refresh path treat the feed as bodyless, which
 * disables conditional requests and turns into a permanent re-download/re-truncate loop. A caller
 * that only wants a subset filters this list itself, so "not listed" keeps meaning "not stored".
 *
 * @param {{cheapOnly?: boolean}} [options] `cheapOnly` refuses the dump (see below)
 * @returns {Promise<string[]|null>}
 */
async function getAllStorageKeys({ cheapOnly = false } = {}) {
  const area = extApi.storage ? extApi.storage.local : null;
  if (!area) return null;
  if (typeof area.getKeys === 'function') {
    try {
      // `getKeys()` (Chromium 130+ / Firefox 143+) is a cheap, complete listing — no dump at all.
      return await area.getKeys();
    } catch (_) {
      // Fall through to the dump below.
    }
  }
  // `cheapOnly` refuses the dump. Used by callers that are merely *repairing* an inconsistency
  // and must not pay a whole-store deserialisation on a write path.
  if (cheapOnly) return null;
  try {
    // Exactly one dump. Asking `getStorageUsage()` first paid for a *second* whole-store
    // deserialisation just to decide whether the first was affordable, and measuring the dump
    // here would walk every body a third time for a number no caller uses.
    const all = await area.get(null);
    if (!all || typeof all !== 'object') return null;
    return Object.keys(all);
  } catch (_) {
    return null;
  }
}

/**
 * Remove orphaned `body:<id>` entries (and any legacy `articleBodies` key).
 *
 * @returns {Promise<Set<string>>} the storage keys that were removed, so a caller that prunes
 *   before writing can clear the matching `bodyKey` in the same payload. (Returning a count left
 *   the rows pointing at bodies that no longer exist.)
 */
async function pruneOrphanBodies(articles, pendingBodyIds = null) {
  // "Valid" is a body some row actually *claims*, not merely a body whose article row exists.
  //
  // `buildPayload()` deliberately drops `bodyKey` from a row whose new body the per-save budget
  // skipped, so it degrades honestly to the excerpt — but the *previous* body is still stored
  // under the same `body:<id>` key, and this sweep used to consider it valid purely because the
  // article row existed. `trimBodyStorage()` only evicts bodies a row still claims, so a
  // budget-refused body became invisible, unbudgeted residue: measured, a save whose 40 changed
  // bodies exceeded the per-save budget left 6 un-keyed bodies (~540 k chars) that no later sweep
  // could ever remove, while the budget pass went on evicting live bodies to stay under the cap.
  const validKeys = new Set(
    articles.filter((a) => a && a.bodyKey).map((a) => bodyKey(a.id))
  );
  // A body this save is *about to write* is not an orphan, even though no row claims it yet.
  // The quota-recovery stages prune before their own `set()`, so without this a recovery stage
  // deleted the very bodies it was about to store and the article lost its body for good.
  if (pendingBodyIds) {
    for (const id of pendingBodyIds) validKeys.add(bodyKey(id));
  }
  // 全量列表，不截窗口。截断的那一版取的是 `slice(-4000)`（最新 4000 个键），而制造孤儿的
  // 路径是保留上限与年龄清理——它们删的是**最老**的行，那些行的 `body:<id>` 键写在最老一端。
  // 窗口恰好把要删的全排除在外：实测 100 源 × 200 行 × 2 000 字符正文、每轮churn 1 000 行，
  // 30 轮里 orphans 从 10 000 线性涨到 30 000 且一次 `remove()` 都没发生，而同样的跑法在
  // 有 `getKeys()` 的运行时上一条孤儿都不剩。`get(null)` 这份转储本来就必须付（旧运行时上
  // 没有别的枚举手段），键列表已经在内存里，截断只是把已经付过的钱再扔掉一次。
  const keys = await getAllStorageKeys();
  if (!keys) return new Set();
  const stale = keys.filter(
    (k) => (k.startsWith(BODY_KEY_PREFIX) && !validKeys.has(k)) || k === 'articleBodies'
  );
  if (stale.length > 0) {
    await extApi.storage.local.remove(stale);
    // Record the ids so a concurrent save's snapshot cannot write a fingerprint back for a body
    // this sweep just deleted (see `evictedBodyIds`).
    for (const key of stale) {
      if (key.startsWith(BODY_KEY_PREFIX)) evictedBodyIds.add(key.slice(BODY_KEY_PREFIX.length));
    }
  }
  return new Set(stale);
}

function buildPayload(
  feeds,
  articles,
  newBodies,
  bodyLimit = MAX_BODY_CHARS,
  totalBodyBudget = MAX_BODY_CHARS_PER_SAVE
) {
  // Rows and flags are always written together, so they cannot drift apart.
  const payload = {
    feeds,
    articles: articles.map(toArticleRow),
    articleFlags: buildFlagsTable(articles),
  };
  if (!newBodies || typeof newBodies !== 'object') return payload;

  // The fingerprint has to describe the body that is *actually stored* (after `capBody`), so
  // it is computed here, from the same string that goes into the payload, and written onto the
  // matching row. Iterating `articles` (newest first) instead of the body map means a tight
  // budget keeps the freshest bodies and simply skips the rest.
  // The *first* row wins the body key, because it is the first row `normalizeArticles()` keeps.
  //
  // `new Map(...)` kept the last duplicate, so when two feeds' 32-bit item ids collided (the
  // birthday bound at the 20 000-row ceiling is ~5%, as `normalizeArticles` itself notes) the
  // surviving row was the *first* one while the cached body belonged to the *last*: the article
  // that stayed on screen rendered the other feed's text, the second article never appeared, and
  // both shared one `articleFlags` entry.
  const rowsById = new Map();
  for (const row of payload.articles) {
    if (!rowsById.has(row.id)) rowsById.set(row.id, row);
  }
  let budget = totalBodyBudget;
  const written = new Set();
  for (const article of articles) {
    if (budget <= 0) break;
    const html = newBodies[article.id];
    if (!html) continue;
    // A duplicate id must not overwrite the body that the surviving row points at.
    if (written.has(article.id)) continue;
    const body = capBody(html, bodyLimit);
    payload[bodyKey(article.id)] = body;
    const row = rowsById.get(article.id);
    const fingerprint = bodyFingerprint(body);
    if (row) row.bodyKey = fingerprint;
    // …and on the object the caller handed in, which `payloadFor()` snapshots into
    // `fingerprintRows` and `commitFingerprints()` applies to the caller's array once the write
    // has landed. Setting it only on the row (the `toArticleRow()` output) left the snapshot
    // holding the *pre-save* value, so the caller's array never learned which bodies this save
    // wrote: the budget pass could not see them as eviction candidates, and its write-back of
    // that array stripped their fingerprints from disk — after which the trailing orphan sweep
    // deleted the bodies it had just stored, in the same call.
    article.bodyKey = fingerprint;
    written.add(article.id);
    budget -= body.length;
  }

  // A body the budget skipped keeps whatever `bodyKey` it had. That is a permanent staleness:
  // the merge compares the *new* content's fingerprint with the stored one, so it re-queues the
  // body on every refresh, and the budget — consumed newest-first every run — skips it again.
  // The article would show its old cached body forever while each refresh re-attempted the same
  // write. Dropping the key makes it degrade honestly to the excerpt and converge once there is
  // room, which is what the budget's "newest first" policy is meant to express.
  for (const article of articles) {
    if (!newBodies[article.id] || written.has(article.id)) continue;
    const row = rowsById.get(article.id);
    if (row) delete row.bodyKey;
    // Same reason as above: the caller must be told the body was refused, or its array keeps
    // advertising a fingerprint the store no longer honours.
    delete article.bodyKey;
  }
  return payload;
}

/**
 * Best-effort tombstones for rows a quota-recovery stage had to drop.
 *
 * Called from inside a queued write, so it talks to storage directly — enqueuing another job
 * there would wait for the job that is running it. Failures are swallowed: the store is
 * already under pressure, and the worst case is that those articles come back next refresh.
 */
async function graveDroppedRows(rows) {
  if (!Array.isArray(rows) || rows.length === 0) return;
  try {
    const data = await extApi.storage.local.get('articleGraves');
    const graves = sanitizeArticleGraves(data.articleGraves);
    // These tombstones are machine-generated (a quota stage dropped the rows), so they go to the
    // *front* of the map exactly like the retention/cleanup ones in `addArticleGraves`. Appending
    // them at the tail made a quota event evict the oldest entries — which are the user's own
    // deletions — and those articles came back as brand-new unread items with notifications.
    const pairs = rows
      .filter((row) => row && isNonEmptyString(row.id))
      .map((row) => [row.id, isNonEmptyString(row.feedId) ? row.feedId : '']);
    const next = mergeGraves(graves, pairs, { lowPriority: true });
    await extApi.storage.local.set({ articleGraves: capArticleGraves(next) });
  } catch (_) {
    // Out of quota again — nothing more can be done from here.
  }
}

/**
 * Persist feeds, article metadata, and optional newly fetched body entries (`{ [articleId]: html }`).
 * Serialized and automatically recovers from QuotaExceededError in progressive stages.
 */
export function saveFeedsAndArticles(
  feeds,
  articles,
  newBodies = null,
  prune = false,
  filterRules = null,
  options = {}
) {
  // `deferMaintenance` is used by a batched refresh: intermediate batches skip the orphan
  // sweep, the storage budget pass and the badge recompute, and the last batch does them
  // once over the final state.
  const deferMaintenance = options.deferMaintenance === true;
  return enqueueStorageWrite(async () => {
    let savedArticles = articles;
    // Ids that were already on disk when this save started.
    //
    // Tombstones exist for articles the user *had* and lost; recording one for a row that was
    // never stored suppresses an article they never saw, permanently — ingestion skips a
    // tombstoned id forever. Measured: 30 brand-new rows dropped by a quota stage produced 30
    // tombstones and zero stored rows, so those articles could never arrive. Read lazily, once,
    // and only when a recovery stage actually dropped something.
    let storedIdsBefore = null;
    const idsOnDisk = async () => {
      if (storedIdsBefore) return storedIdsBefore;
      storedIdsBefore = new Set();
      try {
        const rows = (await extApi.storage.local.get('articles')).articles;
        for (const row of Array.isArray(rows) ? rows : []) {
          if (row && isNonEmptyString(row.id)) storedIdsBefore.add(row.id);
        }
      } catch (_) {
        // Unknown: treat nothing as previously stored rather than tombstoning by guesswork.
      }
      return storedIdsBefore;
    };
    // Read lazily, from the `catch` below — see the comment on `idsOnDisk`.
    //
    // It used to be awaited here, unconditionally, which defeated the laziness the comment
    // promised: *every* save paid a `storage.local.get('articles')` plus a `Set` of up to
    // 20 000 ids over a row array the caller had already deserialised — every refresh batch,
    // every delete, every retention save. The only consumer is the tombstone pass at the bottom,
    // which runs solely when a recovery stage dropped rows, and a rejected `set` writes nothing,
    // so the store is still "what was on disk" when the catch runs.
    let onDiskAtStart = null;
    let prunedAlready = false;

    // The payload is built from a per-attempt *copy* of the article objects.
    //
    // `buildPayload()` records each body's fingerprint on the row it is about to write, and
    // `trimBodyStorage()` (run after this) clears a `bodyKey` only on rows that still carry one
    // in memory. Writing that fingerprint straight onto the caller's objects was therefore wrong
    // in both directions: a body this save wrote and the budget pass then evicted kept its
    // fingerprint on disk (permanent excerpt-only article), and a body that survived could have
    // its fresh fingerprint thrown away by the trim's rewrite from the pre-save snapshot. A copy
    // keeps the caller's array untouched until a write has actually landed, so a recovery stage
    // that fails leaves the old state — and the retry — exactly as it found them.
    const fingerprintRows = new Map();
    const payloadFor = (list, ...args) => {
      const copies = list.map((article) => ({ ...article }));
      const payload = buildPayload(feeds, copies, ...args);
      for (const copy of copies) fingerprintRows.set(copy.id, copy.bodyKey);
      return payload;
    };
    /**
     * Ids whose body this payload is about to write.
     *
     * The prune that runs before a write must not delete them: `buildPayload()` only puts the
     * bodies it had budget for into the payload, and the previous body for a skipped id stays on
     * disk. Taking the set from the payload itself (rather than from `newBodies`) is what makes
     * each stage precise — stage 2 writes no bodies at all, so it must not protect any.
     *
     * @param {object} payload
     * @returns {string[]}
     */
    const pendingBodyIdsOf = (payload) => Object.keys(payload)
      .filter((key) => key.startsWith(BODY_KEY_PREFIX))
      .map((key) => key.slice(BODY_KEY_PREFIX.length));
    /**
     * Drop `bodyKey` from every row whose body is not actually in storage.
     *
     * A mutation reads the store, awaits something, and then writes its snapshot back — and the
     * maintenance pass is not under the mutation lock, so a trim can evict bodies in between. The
     * snapshot still carries the pre-eviction fingerprints, and writing them back re-created rows
     * that claim a cached body which no longer exists. The merge treats a matching fingerprint as
     * "the cached body is current", so those articles showed an empty body forever. Measured: a
     * 40-row snapshot written after a full trim left 40 rows claiming a body, 0 of which existed.
     *
     * `newBodies` is what this save is about to write, so those ids are exempt. Everything else is
     * answered from the eviction set this module keeps — see `evictedBodyIds`.
     *
     * It used to enumerate the store instead. The `claiming.length === 0` guard does *not* fire
     * for a metadata-only save (every row carries a fingerprint), so a prune, a delete or a
     * retention pass paid a full deserialisation of every cached body: measured 22.6 MB dumped
     * per save at 20 000 rows, and twice that for a save that also carries bodies — against a
     * 200 MB budget, on a worker MV3 kills for long runs. Only this module removes bodies, so the
     * answer is already in memory.
     *
     * @param {object} payload the payload about to be written, mutated in place
     * @param {object|null} newBodies bodies this save writes
     */
    const reconcileBodyKeys = async (payload, newBodies) => {
      const written = newBodies && typeof newBodies === 'object' ? newBodies : null;
      const rows = payload.articles;
      if (!Array.isArray(rows)) return;
      const claiming = rows.filter((row) => row && row.bodyKey && !(written && written[row.id]));
      if (claiming.length === 0) return;
      // 删掉 payload 副本上的指纹还不够，必须同时把 `fingerprintRows` 里那条记录也降级。
      //
      // 那个 map 存的是**本 payload 构建时**（也就是回收前）的快照，`commitFingerprints()`
      // 随后无条件拿它覆盖调用方的数组，于是刚在副本上删掉的 `bodyKey` 又回到调用方的行上
      // ——「正文已不在」这个结论只活了几行代码。同一次保存若还带新正文，`trimBodyStorage()`
      // 会把这份数组整份 `set({ articles })` 写回盘，盘上就重新出现指向不存在正文的指纹。
      // 合并把「指纹一致」当成「正文已缓存」（`background.js` 的 `bodyChanged`），那篇文章
      // 于是永远只显示 140 字摘要，而且不会重取。
      //
      // 实测：1700 行已读 × 100 000 字符 = 170 MB，越过 160 MB 目标；`art_victim` 的行上有
      // `bodyKey` 而 `body:art_victim` 不在盘上。修复前 `getKeys()` 可用与不可用两条路径都
      // 把 `"50000:50000:10yhpfc"` 写回了盘（`getKeys` 不可用时更纯粹——正文从来没存在过，
      // 属于凭空写回）。`commitFingerprints()` 里 `if (fingerprint) … else delete` 已经能正确
      // 处理 `undefined`，所以这里只要把值置空，不需要第二个提交通道。
      const dropClaim = (row) => {
        delete row.bodyKey;
        fingerprintRows.set(row.id, undefined);
      };
      // Fast path: the rows whose body *this module* evicted. No I/O at all, and it is the only
      // way a fingerprint can go stale while a snapshot is in flight.
      if (evictedBodyIds.size > 0) {
        for (const row of claiming) {
          if (evictedBodyIds.has(row.id)) dropClaim(row);
        }
        return;
      }
      // Slow path, and only when it is genuinely cheap.
      //
      // `evictedBodyIds` only knows about evictions this module performed, so it cannot see a
      // store that a *killed worker* left inconsistent — a `remove()` that landed without its
      // following `set()` leaves a row claiming a body that is gone, and the merge reads a
      // matching fingerprint as "cached", so the article never re-fetches. Repairing that is
      // worth a listing, but not a whole-store dump: `cheapOnly` limits the fallback to
      // `getKeys()`, which is what Chromium 130+ / Firefox 143+ provide.
      //
      // On the older runtimes the dump path returns `null` and nothing happens. That is the
      // deliberate trade: this used to dump 22.6 MB on *every* save at 20 000 rows, and worse,
      // the dump was truncated to the newest 4 000 keys — so "not in the window" was read as
      // "body gone" and 16 002 of 20 000 live fingerprints were stripped, which makes the refresh
      // path treat the feed as bodyless, disable conditional requests, and re-download it forever.
      let keys = null;
      try {
        keys = await getAllStorageKeys({ cheapOnly: true });
      } catch (_) {
        return;
      }
      // `complete` is no longer a field to check: the helper only ever returns a complete list
      // (or `null`), so "not present" always means "not stored". Truncating here was the bug
      // behind the 16 002 stripped fingerprints quoted above.
      if (!keys) return;
      const present = new Set(keys);
      for (const row of claiming) {
        if (!present.has(bodyKey(row.id))) dropClaim(row);
      }
    };
    // Apply the fingerprints of a payload that has been written successfully.
    const commitFingerprints = () => {
      for (const article of savedArticles) {
        if (!fingerprintRows.has(article.id)) continue;
        const fingerprint = fingerprintRows.get(article.id);
        if (fingerprint) article.bodyKey = fingerprint;
        else delete article.bodyKey;
      }
      fingerprintRows.clear();
      // The save has now observed these evictions, so the next one must not re-apply them.
      evictedBodyIds = new Set();
    };

    try {
      const payload = payloadFor(savedArticles, newBodies, MAX_BODY_CHARS);
      await reconcileBodyKeys(payload, newBodies);
      await extApi.storage.local.set(payload);
      commitFingerprints();
    } catch (err) {
      if (!/quota/i.test(String(err?.message || err))) throw err;

      // The rejected `set` wrote nothing, so this is the last moment the store still holds
      // "what was on disk" — exactly what the tombstone pass at the bottom has to compare
      // against. Reading it there instead would see this save's own narrowed payload and every
      // genuinely dropped row would look like it had never been stored, losing its tombstone
      // (and so re-downloading the article as brand new on the next refresh).
      onDiskAtStart = await idsOnDisk();

      // Stage 1: drop read, unpinned articles + prune orphan bodies + tighter body cap
      savedArticles = articles.filter((a) => !a.read || isPinnedArticle(a));
      // Protect exactly the bodies stage 1 is going to write (see `pendingBodyIdsOf`): the tighter
      // per-save budget may skip some, and those must still be reclaimable.
      await pruneOrphanBodies(
        savedArticles,
        pendingBodyIdsOf(payloadFor(savedArticles, newBodies, QUOTA_BODY_CHARS, QUOTA_BODY_CHARS_PER_SAVE))
      );
      prunedAlready = true;

      try {
        // Reconciled exactly like the first attempt: a recovery stage rebuilds its payload from
        // the caller's snapshot, and that snapshot can carry a `bodyKey` whose body a concurrent
        // `maintainStorage()` (a write-queue job, not under the mutation lock) has just evicted.
        // Writing it back re-created the row that claims a cached body which does not exist, and
        // the merge reads a matching fingerprint as "the cached body is current" — so the
        // article showed its 140-character excerpt for good, and the repair below could not see
        // it (it only clears keys the *second* prune removed, and that prune only removes keys
        // whose ids are absent from the rows it is given).
        const stage1 = payloadFor(savedArticles, newBodies, QUOTA_BODY_CHARS, QUOTA_BODY_CHARS_PER_SAVE);
        await reconcileBodyKeys(stage1, newBodies);
        await extApi.storage.local.set(stage1);
        commitFingerprints();
      } catch (err2) {
        if (!/quota/i.test(String(err2?.message || err2))) throw err2;

        // Stage 2: keep everything pinned + newest half of the rest, skip new bodies
        const pinned = savedArticles.filter(isPinnedArticle);
        const unread = savedArticles.filter((a) => !isPinnedArticle(a));
        savedArticles = [...pinned, ...unread.slice(0, Math.max(20, Math.floor(unread.length / 2)))]
          .sort((a, b) => (b.publishedAt || 0) - (a.publishedAt || 0));
        // Stage 2 writes no bodies (`payloadFor(savedArticles, null)`), so it protects none: the
        // bodies it drops must go, or the narrowed payload would not actually narrow the store.
        await pruneOrphanBodies(savedArticles, null);
        const stage2 = payloadFor(savedArticles, null);
        await reconcileBodyKeys(stage2, null);
        await extApi.storage.local.set(stage2);
        commitFingerprints();
      }
    }

    // Clear the `bodyKey` of every row whose cached body this recovery deleted, *after* the
    // write that stored those rows has succeeded. Clearing it before would be wrong when that
    // write then fails (the old rows, with their keys, are still on disk); never clearing it
    // leaves the row claiming a body that no longer exists, and the merge treats a matching
    // fingerprint as "cached", so the article is never re-fetched. This second write is cheap
    // next to the bodies it just freed, and it is skipped entirely when nothing was pruned.
    // Prune again, now that the surviving row set is known, and drop any `bodyKey` that the
    // second pass reports as gone.
    //
    // This used to filter `savedArticles` by `prunedBodies` — the keys the *first* prune removed
    // — but that prune only removes `body:<id>` for ids that are **not** in `savedArticles`, so
    // the two sets are disjoint by construction and the repair could never fire. It was dead
    // code standing in for a real guarantee: when a recovery stage failed outright, the rows
    // left on disk still pointed at bodies the earlier prune had deleted, and a matching
    // fingerprint is how the merge decides "the cached body is current", so those articles were
    // never re-fetched. Pruning after the write is the version that can actually see the
    // mismatch.
    if (prunedAlready) {
      // The bodies this save just wrote are *not* orphans, even though the surviving rows may no
      // longer claim them: a recovery stage rebuilds its payload from the caller's snapshot, and
      // `buildPayload()` un-keys a row whose body the tighter per-save budget skipped. Without the
      // pending set this repair deleted the body it had just stored — the article kept a fresh
      // `bodyKey` on disk pointing at nothing, which the merge then read as "cached" forever.
      //
      // The protected set is what the *stored* rows claim, not what `savedArticles` holds.
      //
      // `payloadFor()` builds its payload from copies, so a body written by stage 1 leaves
      // `savedArticles`' own row un-keyed (`buildPayload` set the fingerprint on the copy, and
      // `commitFingerprints()` only applies entries present in `fingerprintRows`). Pruning against
      // the caller's array therefore deleted the body stage 1 had just stored — the row on disk
      // kept a fingerprint pointing at nothing, and the merge read that as "cached" forever. The
      // store is the authority here, and one articles read is cheap next to that corruption.
      let claimed = savedArticles;
      try {
        claimed = (await getArticlesOnly()).articles;
      } catch (_) {
        // Fall back to the caller's array; a failed read must not skip the repair entirely.
      }
      const gone = await pruneOrphanBodies(
        claimed,
        claimed.filter((a) => a && a.bodyKey).map((a) => a.id)
      );
      if (gone.size > 0) {
        const cleared = savedArticles.filter(
          (article) => article && article.bodyKey && gone.has(bodyKey(article.id))
        );
        if (cleared.length > 0) {
          for (const article of cleared) delete article.bodyKey;
          try {
            await extApi.storage.local.set({ articles: savedArticles.map(toArticleRow) });
          } catch (_) {
            // Best effort: the bodies are gone either way, and the next merge re-fetches them
            // once the fingerprints no longer match.
          }
        }
      }
    }

    // Whatever a recovery stage had to drop *from the store* is gone as far as the user is
    // concerned; without a tombstone the next refresh would re-download it as a brand-new unread
    // article. Rows that were never stored are deliberately excluded: tombstoning those hides
    // articles the user has never seen (the same rule the merge path documents for retention
    // overflow that was never kept).
    if (savedArticles !== articles) {
      const keptIds = new Set(savedArticles.map((a) => a.id));
      const dropped = articles.filter((a) => a && !keptIds.has(a.id));
      if (dropped.length > 0) {
        // Captured at the top of the quota catch; empty when no recovery ran, which is also the
        // only case where `savedArticles !== articles` cannot be true.
        const previouslyStored = dropped.filter((a) => onDiskAtStart && onDiskAtStart.has(a.id));
        if (previouslyStored.length > 0) await graveDroppedRows(previouslyStored);
      }
    }

    if (deferMaintenance) return savedArticles;
    // Only a body-bearing save can meaningfully grow the store.
    if (newBodies && typeof newBodies === 'object' && Object.keys(newBodies).length > 0) {
      await trimBodyStorage(savedArticles);
    }
    if (prune && !prunedAlready) {
      // The trailing prune runs *after* the write and after the budget pass, and it reads the
      // store rather than `savedArticles`.
      //
      // `savedArticles` is the caller's array: `payloadFor()` writes fingerprints onto copies, so
      // a body this save just stored leaves the caller's row un-keyed. Pruning from that array
      // deleted the body the write had just made, and the row on disk kept a fingerprint pointing
      // at nothing — the merge reads a matching fingerprint as "cached", so the article rendered
      // its excerpt forever. Running after the trim also keeps the two passes from fighting: the
      // trim's write-back is the last word on which rows claim what.
      let claimed = savedArticles;
      try {
        claimed = (await getArticlesOnly()).articles;
      } catch (_) {
        // A failed read must not skip the sweep; the caller's array is the best fallback.
      }
      await pruneOrphanBodies(
        claimed,
        claimed.filter((a) => a && a.bodyKey).map((a) => a.id)
      );
    }
    await updateUnreadBadge(savedArticles, filterRules);
    return savedArticles;
  });
}

let lastBadgeText = null;

/**
 * Recompute the toolbar unread badge.
 *
 * @param {Array<object>|null} articlesArg hydrated articles, when the caller already has them
 * @param {Array<object>|null} filterRulesArg active user rules, when already loaded
 * @param {object|null} settingsArg settings the caller already holds (saves a storage read)
 */
export async function updateUnreadBadge(articlesArg = null, filterRulesArg = null, settingsArg = null) {
  try {
    let articles = articlesArg;
    let filterRules = filterRulesArg;
    let settings = settingsArg && typeof settingsArg === 'object' ? settingsArg : null;
    // Read only what is missing. Pulling the whole store for a missing `filterRules` (the shape
    // `maintainStorage`'s caller has) deserialised and re-hydrated every article row and the
    // tombstone map once per refresh — the exact read this function's callers were trying to
    // avoid by handing their rows over.
    // One read for whichever of the two is missing: `getArticlesOnly()` already returns the
    // rules, and asking for them again was a second whole-key read on the path the comment above
    // says it exists to avoid.
    if (!articles || !filterRules) {
      const only = await getArticlesOnly();
      if (!articles) articles = only.articles;
      if (!filterRules) filterRules = only.filterRules;
    }
    const compiled = compileFilterRules(filterRules, settings || settingsCache || await getSettings());
    let unread = 0;
    for (const a of articles) {
      if (!a.read && !isArticleHidden(a, compiled)) unread += 1;
    }
    const text = formatBadgeCount(unread);
    if (text === lastBadgeText) return;
    await extApi.action.setBadgeText({ text });
    // Recorded only once the paint actually landed. Assigning before the await left the cache
    // describing a badge that was never painted whenever `setBadgeText` rejected — and the next
    // recompute then compared equal and returned early, so the badge stayed on a stale count
    // until some *other* change moved the number. A worker restart mid-call is exactly the
    // hazard this file's keep-alive exists for, so it is not hypothetical.
    lastBadgeText = text;
    if (text) {
      await extApi.action.setBadgeBackgroundColor({ color: '#EA580C' });
      await extApi.action.setBadgeTextColor?.({ color: '#FFFFFF' });
    }
  } catch (_) {
    // Ignore badge errors in restricted environments
  }
}

/**
 * Evict cached article bodies when local storage exceeds the global budget.
 *
 * Starred and "kept" (filter-exempt) articles are never touched — their full text is exactly
 * what the user asked to keep. Everything else goes oldest-first, read bodies before unread
 * ones, so a library nobody reads still cannot fill the disk. Eviction stops after a bounded
 * number of passes so a single refresh cannot stall on storage accounting.
 *
 * @param {Array<object>} articles current article metadata
 * @returns {Promise<number>} number of body entries removed
 */
export async function trimBodyStorage(articles) {
  // No capability check on `getBytesInUse` here any more: it only exists from Firefox 144, so
  // gating the whole sweep on it meant the 200 MB budget never ran on the 140–143 range the
  // manifest still allows. `getStorageUsage` falls back to an estimate, which is all this needs.
  const area = extApi.storage ? extApi.storage.local : null;
  if (!area || !Array.isArray(articles) || articles.length === 0) {
    return 0;
  }
  // Read articles first (cheapest to lose), then the oldest unread ones: a library nobody
  // reads must not be able to fill the disk either. Pinned articles are never touched — their
  // full text is exactly what the user asked to keep, and an unchanged item is never fetched
  // again, so an evicted body would be gone for good.
  //
  // Batches never cross the tier boundary, so the unread bodies are only reached once the
  // read ones are gone.
  const byAge = (a, b) => (a.publishedAt || 0) - (b.publishedAt || 0);
  // Only rows that still claim a cached body are candidates.
  //
  // Without this filter every call rebuilt the same oldest-first list, and the rows it kept
  // selecting had already had their body deleted by the *previous* call: `storage.local.remove`
  // succeeds on a missing key, the measured usage never moved, and each subsequent call burned
  // its whole pass budget deleting nothing. Measured: a 500 MB store trimmed to 328 MB on the
  // first call and then reported "600 removed" on every call after it while 600 evictable bodies
  // stayed on disk. The reported count was wrong too, because it counted keys that were not
  // there.
  const evictable = (a) => a && a.bodyKey && !isPinnedArticle(a);
  const batches = [];
  for (const tier of [
    articles.filter((a) => evictable(a) && a.read).sort(byAge),
    articles.filter((a) => evictable(a) && !a.read).sort(byAge),
  ]) {
    const size = Math.max(50, Math.ceil(tier.length / 10));
    for (let i = 0; i < tier.length; i += size) batches.push(tier.slice(i, i + size));
  }
  if (batches.length === 0) return 0;

  const target = Math.floor(STORAGE_BUDGET_BYTES * STORAGE_TARGET_RATIO);
  let removed = 0;
  // An evicted row's `bodyKey` has to go too: the merge treats a matching fingerprint as "the
  // cached body is current", so a row that keeps its key after the body is deleted never
  // re-downloads — the article degrades to its 140-character excerpt permanently, and starring
  // it later does not help (pinning is not retroactive).

  // One measurement up front, then arithmetic.
  //
  // `getStorageUsage()` on a runtime without `getBytesInUse` (the whole Firefox 140–143 range the
  // manifest allows) deserialises *every body* to measure them, and this loop used to call it
  // once per pass: 4 000 bodies × 50 KB measured 5 full-store reads per trim, i.e. ~2 GB of
  // transient allocation to free a few megabytes. The pass already knows what it deleted, and a
  // stored body is charged as `length * 2` (see `estimateBytes`), so the running total only has
  // to be decremented. A `getBytesInUse`-backed runtime is still asked per pass, because there
  // the call is cheap and its answer is exact.
  //
  // "Cheap" is decided by what the first call actually did, not by whether the method exists: a
  // `getBytesInUse` stub that answers 0 makes `getStorageUsage` fall back to the same whole-store
  // dump, so trusting the mere presence of the method put the per-pass dump straight back.
  const hasBytesApi = typeof area.getBytesInUse === 'function';
  // 这次测量顺手拿到的键列表，用来判断「行声称的正文是不是真的还在」。
  //
  // 估算分支（没有 `getBytesInUse` 的 Firefox 140–143，以及 `getBytesInUse` 恒返回 0 的桩）
  // 本身就是一次整库 `get(null)`，键已经在内存里了——`measureStore()` 把它一起交回来，
  // 所以这里**不多付一次转储**。精确分支（`getBytesInUse` 可用）不转储，`keys` 为 null；
  // 那种运行时上如果还有 `getKeys()`（Chromium 130+ / Firefox 143+），补一次廉价的键列表，
  // 否则就是真的没有枚举手段，`presentKeys` 保持 null 走保守分支。
  //
  // 否决过的方案：为 `trimBodyStorage` 无条件付一次整库转储去拿键——那等于在旧运行时上把
  // 「每次回收」都变成一次整库反序列化，而这正是 `getStorageUsage()` 一次测量复用所避免的。
  const measured = await measureStore();
  let used = measured.bytes;
  let presentKeys = measured.keys ? new Set(measured.keys) : null;
  // The key listing is bought only once the pass is going to run.
  //
  // `getKeysCheaply()` used to sit above this early return, so a store comfortably under target —
  // the steady state of every install that is not over budget — paid a key listing per refresh
  // for a pass that then returned 0 without touching a row. The listing is only read inside the
  // loop below, and the loop cannot start when the store is already at or under target, so
  // moving it past the return changes no decision and no deletion.
  if (!Number.isFinite(used) || used <= 0 || used <= target) return 0;
  if (!presentKeys) presentKeys = await getKeysCheaply();
  // One probe tells us whether the API is real: an exact reading is stable and cheap to re-ask,
  // an estimate means we measured the whole store once and must not do it again per pass.
  let exact = false;
  if (hasBytesApi) {
    try {
      const probe = await area.getBytesInUse(null);
      exact = Number.isFinite(probe) && probe > 0;
    } catch (_) {
      exact = false;
    }
  }
  // Bytes this pass believes it has freed, charged the way `estimateBytes` charges a string.
  let freedBytes = 0;

  for (let pass = 0; pass < TRIM_MAX_PASSES && batches.length > 0; pass += 1) {
    if (exact) {
      used = await getStorageUsage();
      if (!Number.isFinite(used) || used <= target) break;
    } else if (used - freedBytes <= target) {
      break;
    }
    const batch = batches.shift();
    // Clear the rows' claims *first*, then delete the bodies. The other order — remove, then
    // write the cleared fingerprints at the very end — left a window in which a killed worker
    // (or a `set` that rejects for any reason other than quota) left rows on disk that claim a
    // body which is gone. The merge reads a matching fingerprint as "the cached body is
    // current", so those articles showed their 140-character excerpt for good, and on the
    // runtimes without `getKeys()` nothing ever repaired it. In this order the same
    // interruption leaves only an *unclaimed* body, which the next orphan sweep removes.
    //
    // The eviction is only *recorded* once the rewrite below has landed. Recording it up front
    // meant a rejected `set` (quota is exactly when that happens) left the ids in
    // `evictedBodyIds` although nothing was deleted: the rows still claimed their bodies and
    // every body was still on disk. The next save's `reconcileBodyKeys()` then took its fast
    // path and stripped the fingerprints of 200 perfectly intact bodies, which the merge reads
    // as "body evicted" — the articles degraded to their excerpts for good, with no body to
    // re-fetch. Measured: one rejected rewrite, 0 bodies removed, 200 live claims lost.
    const claimedKeys = new Map();
    for (const article of batch) {
      if (article && article.bodyKey) claimedKeys.set(article.id, article.bodyKey);
    }
    // 只把「键确实在库里」的正文计入已释放字节。
    //
    // `bodyBytesOf()` 只读行上的 `bodyKey`，并不验证正文还在；而 `remove()` 对不存在的键
    // 也成功，`removed += batch.length` 照样加。于是「行声称有正文、正文已不在」（被杀的
    // worker 留下的形态）被算成释放了字节——在没有 `getBytesInUse` 的运行时上，估算分支据此
    // 认为账面已经降到目标，其实一个字节都没动。实测：180 MB 真实正文 + 500 行 phantom claim
    // （声称 150 000 字符），目标 160 MB，修复前报告 removed=160、真实删除 0 个键、库仍是
    // 180 MB；因为账面「达标」，它连一轮都没跑完就停了。
    //
    // `presentKeys` 来自上面那次测量：估算分支的整库转储顺带拿到了全部键，零额外 I/O；
    // 精确分支为 null，而那种运行时每轮都用 `getBytesInUse` 重新问真实用量（`exact` 分支），
    // 账面估算不参与判定，所以不累加也不会误导。否决过的方案：为 `trimBodyStorage` 单独付
    // 一次转储去拿键——那等于在旧运行时上把「每次回收」都变成一次整库反序列化，而这正是
    // `getStorageUsage()` 一次测量复用所避免的开销。
    let claimedBytes = 0;
    for (const article of batch) {
      if (!article) continue;
      const key = bodyKey(article.id);
      if (presentKeys && !presentKeys.has(key)) continue;
      claimedBytes += bodyBytesOf(article);
    }
    for (const article of batch) {
      // Every evicted row is recorded, not only the ones that already carried a fingerprint.
      // A body written by the save that is running this pass has its fingerprint on the
      // *stored* row, which the caller's array may not reflect; clearing only rows that
      // already had one left that fingerprint on disk with no body behind it.
      if (!article) continue;
      // `bodyKey` records the body's real UTF-8 byte length, which is the unit the budget is
      // measured in — see `bodyFingerprint`.
      delete article.bodyKey;
    }
    freedBytes += claimedBytes;
    try {
      // Rewriting `articles` is cheap next to the bodies it frees, and it is the only way the
      // next merge can tell a body is missing.
      await extApi.storage.local.set({ articles: articles.map(toArticleRow) });
    } catch (_) {
      // Nothing was deleted: the rows still claim their bodies and the bodies are still there.
      // Put the in-memory claims back, or this caller's own next save would look like it had
      // evicted them.
      for (const article of batch) {
        if (article && claimedKeys.has(article.id)) article.bodyKey = claimedKeys.get(article.id);
      }
      freedBytes = 0;
      break;
    }
    for (const article of batch) {
      if (!article) continue;
      // Remember the eviction so an in-flight save's snapshot cannot write the fingerprint
      // back for a body that is now gone (see `evictedBodyIds`).
      evictedBodyIds.add(article.id);
      // …and, for the refresh pipeline, that this row's body was removed by the *budget* and
      // must not be counted as "missing" (see `wasBodyEvicted`).
      rememberBudgetEviction(article.id);
    }
    try {
      const keys = batch.map((a) => bodyKey(a.id));
      await extApi.storage.local.remove(keys);
      // 返回值也照实计：`remove()` 对不存在的键同样成功，把整批 `length` 加进去会让调用方
      // 以为回收了 160 条，其实一条真实正文都没动。有键列表时按「确实存在」数，否则只能照旧。
      removed += presentKeys ? keys.filter((k) => presentKeys.has(k)).length : batch.length;
    } catch (_) {
      // The rows no longer claim these bodies; what is left behind is an orphan the next sweep
      // reclaims. Stop: the store is not in a state where further passes are worth the risk.
      break;
    }
  }

  return removed;
}

/**
 * Housekeeping a normal save performs for its own payload: drop body entries whose article is
 * gone, then enforce the global storage budget.
 *
 * Exposed so a refresh that never reached its final batch (time budget exhausted, or a tail
 * of 304s that wrote no articles) can still pay for it once, instead of leaving orphans and
 * an unbounded cache behind.
 *
 * @param {Array<object>} articles current article metadata
 * @returns {Promise<{orphans: number, evicted: number}>}
 */
export function maintainStorage(articles = null) {
  return enqueueStorageWrite(async () => {
    let orphans = 0;
    let evicted = 0;
    // The article list this pass actually read, handed back so the caller's badge recompute
    // does not deserialise and re-hydrate the whole store a second time for the same rows.
    let seen = null;
    let rules = null;
    try {
      // The article list is re-read *inside* the queued job when the caller does not hold a
      // trustworthy one. `pruneOrphanBodies` deletes every `body:<id>` whose article is not in
      // the list it is given, so pruning against a snapshot taken outside this queue deleted
      // bodies a concurrent mutation had just written — permanently, because an unchanged item
      // is never fetched again. Re-reading here means the prune sees exactly the state the
      // write queue sees.
      const list = Array.isArray(articles) ? articles : (await getArticlesOnly()).articles;
      seen = list;
      orphans = (await pruneOrphanBodies(list)).size;
      evicted = await trimBodyStorage(list);
      // Handed back so the caller's badge recompute does not read the store a third time just
      // to find the rules: `updateUnreadBadge` used to re-read *everything* whenever either
      // argument was missing, which is exactly what passing `articles` was meant to avoid.
      //
      // `[]` when the key is absent, not `undefined`. `sanitizeFilterRules(undefined)` is already
      // `[]` — "no stored rules" and "an empty rule table" compile to the same thing — but the raw
      // `get()` reports the two differently, and the caller forwards whatever it gets. An
      // `undefined` there made `updateUnreadBadge`'s `if (!articles || !filterRules)` fire and pay
      // a second whole-store read of the article array for rules that are provably empty: measured
      // on a freshly installed store (the `filterRules` key does not exist until the first save),
      // an idle refresh did 4 whole-store reads and 5 `get()`s instead of 3 and 4.
      const storedRules = (await extApi.storage.local.get('filterRules')).filterRules;
      rules = sanitizeFilterRules(storedRules);
    } catch (_) {
      // Housekeeping must never break the caller.
    }
    return { orphans, evicted, articles: seen, filterRules: rules };
  });
}

/**
 * Overlay a stored flags table onto already-hydrated articles, in place.
 *
 * The bit layout stays private to this module, so a page that receives the flags table from
 * a storage event can update its rows without re-reading (and re-hydrating) the whole store.
 *
 * @param {Array<object>} articles hydrated article objects, mutated in place
 * @param {object|null|undefined} table `articleFlags`
 * @returns {boolean} whether any flag actually changed
 */
export function applyFlagsTable(articles, table) {
  if (!Array.isArray(articles) || !table || typeof table !== 'object') return false;
  let changed = false;
  for (const article of articles) {
    if (!article || typeof article !== 'object') continue;
    const flags = Number(table[article.id]) || 0;
    const read = (flags & FLAG_READ) !== 0;
    const starred = (flags & FLAG_STARRED) !== 0;
    const exempt = (flags & FLAG_EXEMPT) !== 0;
    if (
      article.read !== read
      || article.starred !== starred
      || Boolean(article.filterExempt) !== exempt
    ) {
      changed = true;
    }
    article.read = read;
    article.starred = starred;
    if (exempt) article.filterExempt = true;
    else delete article.filterExempt;
  }
  return changed;
}

/**
 * Persist only the read/star/kept flags. This is the hot write (every article opened, every
 * star), and it must never serialise the article rows: on a large library that array is
 * megabytes, while this table is a few hundred kilobytes.
 */
export function saveArticleFlags(articles, filterRules = null) {
  return enqueueStorageWrite(async () => {
    const table = buildFlagsTable(articles);
    try {
      await extApi.storage.local.set({ articleFlags: table });
    } catch (err) {
      if (!/quota/i.test(String(err?.message || err))) throw err;
      // Flags themselves are tiny; a quota failure means cached bodies filled the store.
      await trimBodyStorage(articles);
      await extApi.storage.local.set({ articleFlags: table });
    }
    await updateUnreadBadge(articles, filterRules);
    return articles;
  });
}

/**
 * The stored key list when the runtime can produce it without a whole-store dump.
 *
 * Returns `null` — meaning "no enumeration available, decide conservatively" — on the runtimes
 * where the only way is `get(null)` (Firefox 140–142, Chromium 110–129). Paying that dump from
 * `trimBodyStorage()` would turn every budget pass into a whole-store deserialisation, which is
 * exactly the cost the single up-front measurement exists to avoid.
 *
 * @returns {Promise<Set<string>|null>}
 */
async function getKeysCheaply() {
  const area = extApi.storage ? extApi.storage.local : null;
  if (!area || typeof area.getKeys !== 'function') return null;
  try {
    return new Set(await area.getKeys());
  } catch (_) {
    return null;
  }
}

/**
 * Bytes used by the extension's local store, plus the key list when the measurement had to dump
 * it anyway.
 *
 * The two come from the same walk on purpose. On a runtime without `getBytesInUse` the estimate
 * path is a whole-store `get(null)` whose keys are already in memory — handing them back lets
 * `trimBodyStorage()` tell "this row claims a body that is actually there" from "this row claims
 * a body a killed worker removed" without paying a second dump. Callers that only want the number
 * go through `getStorageUsage()`.
 *
 * @returns {Promise<{bytes: number, keys: string[]|null}>} `keys` is null when the number came
 *   from `getBytesInUse` (no dump happened, so no keys were seen)
 */
async function measureStore() {
  // Bound call on purpose: the storage namespace must stay `this` (Firefox injects the
  // API through a proxy that rejects detached calls).
  const area = extApi.storage ? extApi.storage.local : null;
  if (!area) return { bytes: 0, keys: null };
  if (typeof area.getBytesInUse === 'function') {
    try {
      const bytes = await area.getBytesInUse(null);
      if (Number.isFinite(bytes) && bytes > 0) return { bytes, keys: null };
      // A genuine 0 means an empty store — but a stubbed method that always answers 0 looks
      // identical, and returning it there silently disabled the 200 MB budget (the cache grew
      // until the quota broke). Only trust the 0 when there really is nothing stored; otherwise
      // fall through to the estimate below.
      if (bytes === 0) {
        const probe = await area.get('articles');
        if (!probe || !probe.articles || probe.articles.length === 0) return { bytes: 0, keys: null };
      }
    } catch (_) {
      // Fall through to the estimate below.
    }
  }
  // `storage.local.getBytesInUse` only reached Firefox in 144, and the manifest floor is 140.
  // Without it the 200 MB body budget never fired at all on those versions: the cache grew
  // until the quota broke, and the settings panel claimed "0 KB" used. Estimate from the
  // serialised size instead — same number to within the JSON overhead the store already pays.
  try {
    const all = await area.get(null);
    if (!all || typeof all !== 'object') return { bytes: 0, keys: null };
    return { bytes: estimateBytes(all), keys: Object.keys(all) };
  } catch (_) {
    return { bytes: 0, keys: null };
  }
}

/**
 * Bytes used by the extension's local store, or 0 when the browser cannot report it.
 * Used by the settings panel so the storage budget is visible before it becomes a problem.
 */
export async function getStorageUsage() {
  return (await measureStore()).bytes;
}

/**
 * Rough byte size of a stored object graph, counting UTF-16 as 2 bytes per code unit.
 *
 * `JSON.stringify().length` would materialise the whole store as one more string (megabytes of
 * HTML) just to measure it. This walks the structure instead, measuring the same strings the
 * payload already holds.
 */
/**
 * UTF-8 byte length of a string, without allocating an encoder buffer.
 *
 * The estimate used to charge every UTF-16 code unit as two bytes. That is not the unit the
 * browsers charge: `storage.local` quotas are in UTF-8 bytes. A CJK-heavy body was therefore
 * under-counted by a third (60 000 CJK characters: 120 024 "bytes" estimated, 180 019 real), so
 * the 200 MB budget did not start evicting until the store was around 300 MB; an ASCII HTML body
 * was over-counted 2×, so eviction began at roughly 100 MB. This only affects the runtimes that
 * use the estimate (Firefox 140–143, and any `getBytesInUse` that answers 0), which is exactly
 * why it has to be right.
 *
 * A surrogate pair is one 4-byte sequence, a unit below 0x80 is one byte, below 0x800 two, and
 * the rest three.
 *
 * @param {string} str
 * @returns {number}
 */
function utf8Length(str) {
  let bytes = 0;
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff && i + 1 < str.length) {
      const next = str.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i += 1;
      } else {
        bytes += 3;
      }
    } else bytes += 3;
  }
  return bytes;
}

function estimateBytes(value) {
  if (typeof value === 'string') return utf8Length(value);
  if (typeof value === 'number') return 8;
  if (typeof value === 'boolean') return 4;
  if (!value || typeof value !== 'object') return 0;
  let total = 0;
  if (Array.isArray(value)) {
    for (const item of value) total += estimateBytes(item);
    return total;
  }
  for (const [key, item] of Object.entries(value)) {
    total += key.length * 2 + estimateBytes(item);
  }
  return total;
}

/** Canonical feed addresses live in `url.js`; re-exported so callers keep one import site. */
export { normalizeFeedUrl, normalizeFeedInputUrl, feedDedupeKey, httpSiteUrl } from './url.js';

export function makeFeedId(url) {
  return `feed_${fnv1a(String(url || ''))}`;
}

/**
 * A feed id no stored subscription uses yet.
 *
 * `makeFeedId` is a 32-bit hash, so two unrelated addresses can land on the same id. Articles,
 * filter scopes and the sidebar all key on the feed id: a collision would silently fuse two
 * subscriptions into one row and drop one of the two article lists on the next merge. The
 * suffix keeps them apart; the overwhelmingly common no-collision case stays deterministic.
 *
 * @param {string} url canonical feed URL
 * @param {Array<object>} feeds subscriptions already stored
 */
export function uniqueFeedId(url, feeds) {
  const base = makeFeedId(String(url || ''));
  const taken = new Set();
  for (const feed of Array.isArray(feeds) ? feeds : []) {
    if (feed && isNonEmptyString(feed.id)) taken.add(feed.id);
  }
  if (!taken.has(base)) return base;
  let suffix = 2;
  while (taken.has(`${base}_${suffix}`)) suffix += 1;
  return `${base}_${suffix}`;
}

export function getFaviconUrl(siteUrl, feedUrl, explicitIcon) {
  if (explicitIcon && /^https?:\/\//i.test(explicitIcon)) return explicitIcon;
  const target = siteUrl || feedUrl;
  try {
    const u = new URL(target);
    if (u.protocol === 'http:' || u.protocol === 'https:') {
      return `${u.origin}/favicon.ico`;
    }
    return '';
  } catch (_) {
    return '';
  }
}
