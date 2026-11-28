/**
 * Persistent storage manager backed by chrome.storage.local / browser.storage.local.
 * Stores lightweight article metadata in `articles` and each article's HTML body
 * under its own key `body:<id>` so opening an article reads only that single entry
 * instead of deserializing all stored bodies.
 */
import { extApi } from './browser-api.js';
import { DEFAULT_LANG } from './i18n.js';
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
const STORAGE_BUDGET_BYTES = 200 * 1024 * 1024;
const STORAGE_TARGET_RATIO = 0.8;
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
 * Articles eligible for the age-based cleanup.
 *
 * Starred and "kept" (filter-exempt) articles are never removed — both are an explicit
 * "I want this one". An article with no usable timestamp (0) is also kept: there is no
 * evidence that it is old, and deleting it would be irreversible.
 *
 * @param {Array<object>} articles
 * @param {number} days 0 disables the cleanup
 * @param {number} [now]
 * @returns {{kept: Array<object>, removed: number}}
 */
export function pruneExpiredArticles(articles, days, now = Date.now()) {
  if (!Array.isArray(articles)) return { kept: [], removed: 0 };
  const windowDays = Number(days);
  if (!Number.isFinite(windowDays) || windowDays <= 0) return { kept: articles, removed: 0 };
  const cutoff = now - windowDays * 24 * 60 * 60 * 1000;
  const kept = [];
  let removed = 0;
  for (const article of articles) {
    const publishedAt = Number(article && article.publishedAt) || 0;
    const keptByUser = Boolean(article && (article.starred || article.filterExempt));
    if (!keptByUser && publishedAt > 0 && publishedAt < cutoff) {
      removed += 1;
      continue;
    }
    kept.push(article);
  }
  return removed > 0 ? { kept, removed } : { kept: articles, removed: 0 };
}

/** Default and allowed range for the per-feed article retention setting. */
export const DEFAULT_MAX_ARTICLES_PER_FEED = 50;
export const ARTICLE_RETENTION_LIMITS = Object.freeze({ min: 20, max: 200 });
// Retention default shipped before this version; installs still carrying that untouched
// value are moved to the new default once (see sanitizeSettings).
const LEGACY_MAX_ARTICLES_DEFAULT = 80;
// Stamped into the settings so the migration above runs exactly once per install: a value
// the user picks *after* upgrading must never be overwritten by it again.
const SETTINGS_DEFAULTS_VERSION = 2;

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

export const DEFAULT_SETTINGS = {
  lang: DEFAULT_LANG, // Default Chinese ('zh_CN'), supports 'en'
  theme: 'system',    // 'system' | 'light' | 'dark'
  fontSize: 'medium', // 'small' | 'medium' | 'large'
  contentWidth: 'medium', // 'narrow' | 'medium' | 'wide' — article column width
  clickAction: 'popup',   // 'popup' | 'reader' — what the toolbar icon opens
  listCollapsed: true,    // second pane starts with its filter rows collapsed
  showFavicons: true,     // false = every feed uses the neutral RSS glyph
  builtinFilters: true,   // built-in ad/promo rule pack (see filters.js)
  builtinRuleState: {},   // per-rule switches: { builtinAd: false }
  builtinRuleEdits: {},   // per-rule edits: { builtinAd: { pattern, field, action, feedId } }
  builtinRulesExpanded: false, // the built-in group starts collapsed in the rule panel
  rightClickOriginal: true,   // right-clicking an article title opens the original page
  columnWidths: { ...DEFAULT_COLUMNS },
  refreshInterval: 30, // minutes (0 = manual)
  notifyNew: false,
  autoMarkRead: true,
  maxArticlesPerFeed: DEFAULT_MAX_ARTICLES_PER_FEED,
  autoPruneDays: 0,       // 0 = never; otherwise drop articles older than N days
  defaultsVersion: SETTINGS_DEFAULTS_VERSION,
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
  const maxArt = Number(merged.maxArticlesPerFeed);
  const pruneDays = Number(merged.autoPruneDays);
  const defaultsVersion = Number((raw && raw.defaultsVersion) || 0);
  const next = {
    lang: merged.lang === 'en' ? 'en' : 'zh_CN',
    theme: VALID_THEMES.has(merged.theme) ? merged.theme : 'system',
    fontSize: VALID_FONT_SIZES.has(merged.fontSize) ? merged.fontSize : 'medium',
    contentWidth: VALID_CONTENT_WIDTHS.has(merged.contentWidth) ? merged.contentWidth : 'medium',
    clickAction: VALID_CLICK_ACTIONS.has(merged.clickAction) ? merged.clickAction : 'popup',
    listCollapsed: merged.listCollapsed !== false,
    showFavicons: merged.showFavicons !== false,
    builtinFilters: merged.builtinFilters !== false,
    builtinRuleState: sanitizeBuiltinRuleState(merged.builtinRuleState),
    builtinRuleEdits: sanitizeBuiltinRuleEdits(merged.builtinRuleEdits),
    builtinRulesExpanded: merged.builtinRulesExpanded === true,
    rightClickOriginal: merged.rightClickOriginal !== false,
    columnWidths: sanitizeColumnWidths(merged.columnWidths),
    refreshInterval: Number.isFinite(interval) && interval >= 5 ? Math.round(interval) : 0,
    notifyNew: Boolean(merged.notifyNew),
    autoMarkRead: Boolean(merged.autoMarkRead),
    maxArticlesPerFeed: Number.isFinite(maxArt)
      ? Math.max(
        ARTICLE_RETENTION_LIMITS.min,
        Math.min(ARTICLE_RETENTION_LIMITS.max, Math.round(maxArt))
      )
      : DEFAULT_SETTINGS.maxArticlesPerFeed,
    autoPruneDays: AUTO_PRUNE_DAYS.includes(pruneDays) ? pruneDays : 0,
    defaultsVersion: SETTINGS_DEFAULTS_VERSION,
  };

  // One-time upgrade: an install that never left the old shipped default follows the new
  // one. Anything else (the user chose a value) is left untouched, forever.
  if (defaultsVersion < SETTINGS_DEFAULTS_VERSION
    && next.maxArticlesPerFeed === LEGACY_MAX_ARTICLES_DEFAULT) {
    next.maxArticlesPerFeed = DEFAULT_MAX_ARTICLES_PER_FEED;
  }
  return next;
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
  for (const feed of raw) {
    if (!feed || typeof feed !== 'object' || !isNonEmptyString(feed.id) || !isNonEmptyString(feed.url)) {
      changed = true;
      continue;
    }
    out.push(feed);
  }
  return changed ? out : raw;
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
  for (const row of raw) {
    if (!row || typeof row !== 'object' || !isNonEmptyString(row.id) || !isNonEmptyString(row.feedId)) {
      continue;
    }
    const flags = hasTable ? Number(flagsTable[row.id]) || 0 : flagsOf(row);
    out.push(hydrateArticle(row, flags));
  }
  return out;
}

/**
 * Load lightweight state (feeds, article metadata, settings, filterRules).
 */
export async function getStorageState() {
  const data = await extApi.storage.local.get([
    'feeds', 'articles', 'articleFlags', 'settings', 'filterRules',
  ]);
  const settings = sanitizeSettings(data.settings);
  return {
    feeds: normalizeFeeds(data.feeds),
    articles: normalizeArticles(data.articles, data.articleFlags),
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
  return sanitizeSettings(data.settings);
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
    });
    await extApi.storage.local.set({ settings: next });
    return next;
  });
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

async function getAllStorageKeys() {
  if (typeof extApi.storage.local.getKeys === 'function') {
    return await extApi.storage.local.getKeys();
  }
  const all = await extApi.storage.local.get(null);
  return Object.keys(all || {});
}

/**
 * Remove orphaned `body:<id>` entries (and any legacy `articleBodies` key).
 */
async function pruneOrphanBodies(articles) {
  const validKeys = new Set(articles.map((a) => bodyKey(a.id)));
  const allKeys = await getAllStorageKeys();
  const stale = allKeys.filter(
    (k) => (k.startsWith(BODY_KEY_PREFIX) && !validKeys.has(k)) || k === 'articleBodies'
  );
  if (stale.length > 0) {
    await extApi.storage.local.remove(stale);
  }
  return stale.length;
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

  // Iterating `articles` (newest first) instead of the body map means a tight budget
  // keeps the freshest bodies and simply skips the rest.
  let budget = totalBodyBudget;
  for (const article of articles) {
    if (budget <= 0) break;
    const html = newBodies[article.id];
    if (!html) continue;
    const body = capBody(html, bodyLimit);
    payload[bodyKey(article.id)] = body;
    budget -= body.length;
  }
  return payload;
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
    let prunedAlready = false;

    try {
      await extApi.storage.local.set(buildPayload(feeds, savedArticles, newBodies, MAX_BODY_CHARS));
    } catch (err) {
      if (!/quota/i.test(String(err?.message || err))) throw err;

      // Stage 1: drop read unstarred articles + prune orphan bodies + tighter body cap
      savedArticles = articles.filter((a) => !a.read || a.starred);
      await pruneOrphanBodies(savedArticles);
      prunedAlready = true;

      try {
        await extApi.storage.local.set(
          buildPayload(feeds, savedArticles, newBodies, QUOTA_BODY_CHARS, QUOTA_BODY_CHARS_PER_SAVE)
        );
      } catch (err2) {
        if (!/quota/i.test(String(err2?.message || err2))) throw err2;

        // Stage 2: keep all starred + newest half of unread unstarred, skip new bodies
        const starred = savedArticles.filter((a) => a.starred);
        const unread = savedArticles.filter((a) => !a.starred);
        savedArticles = [...starred, ...unread.slice(0, Math.max(20, Math.floor(unread.length / 2)))]
          .sort((a, b) => (b.publishedAt || 0) - (a.publishedAt || 0));
        await pruneOrphanBodies(savedArticles);
        await extApi.storage.local.set(buildPayload(feeds, savedArticles, null));
      }
    }

    if (deferMaintenance) return savedArticles;
    if (prune && !prunedAlready) {
      await pruneOrphanBodies(savedArticles);
    }
    // Only a body-bearing save can meaningfully grow the store.
    if (newBodies && typeof newBodies === 'object' && Object.keys(newBodies).length > 0) {
      await trimBodyStorage(savedArticles);
    }
    await updateUnreadBadge(savedArticles, filterRules);
    return savedArticles;
  });
}

let lastBadgeText = null;

export async function updateUnreadBadge(articlesArg = null, filterRulesArg = null) {
  try {
    let articles = articlesArg;
    let filterRules = filterRulesArg;
    let settings = null;
    if (!articles || !filterRules) {
      const state = await getStorageState();
      if (!articles) articles = state.articles;
      if (!filterRules) filterRules = state.filterRules;
      settings = state.settings;
    }
    const compiled = compileFilterRules(filterRules, settings || await getSettings());
    let unread = 0;
    for (const a of articles) {
      if (!a.read && !isArticleHidden(a, compiled)) unread += 1;
    }
    const text = unread > 999 ? '999+' : unread > 0 ? String(unread) : '';
    if (text === lastBadgeText) return;
    await extApi.action.setBadgeText({ text });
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
 * Evict the oldest cached article bodies when local storage exceeds the global budget.
 * Starred and unread articles are never touched; eviction stops after a bounded number
 * of passes so a single refresh cannot stall on storage accounting.
 *
 * @param {Array<object>} articles current article metadata
 * @returns {Promise<number>} number of body entries removed
 */
export async function trimBodyStorage(articles) {
  // Keep the method bound to its namespace: a detached `getBytesInUse` throws in Firefox
  // and the budget sweep would then silently never run.
  const area = extApi.storage ? extApi.storage.local : null;
  if (!area || typeof area.getBytesInUse !== 'function' || !Array.isArray(articles) || articles.length === 0) {
    return 0;
  }
  const evictable = articles
    .filter((a) => a.read && !a.starred)
    .sort((a, b) => (a.publishedAt || 0) - (b.publishedAt || 0));
  if (evictable.length === 0) return 0;

  const target = Math.floor(STORAGE_BUDGET_BYTES * STORAGE_TARGET_RATIO);
  const batchSize = Math.max(50, Math.ceil(evictable.length / 10));
  let removed = 0;
  let cursor = 0;

  for (let pass = 0; pass < TRIM_MAX_PASSES; pass += 1) {
    let used = 0;
    try {
      used = await area.getBytesInUse(null);
    } catch (_) {
      return removed;
    }
    if (!Number.isFinite(used) || used <= target) return removed;
    if (cursor >= evictable.length) return removed;
    const keys = evictable.slice(cursor, cursor + batchSize).map((a) => bodyKey(a.id));
    cursor += batchSize;
    try {
      await extApi.storage.local.remove(keys);
      removed += keys.length;
    } catch (_) {
      return removed;
    }
  }
  return removed;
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
 * Bytes used by the extension's local store, or 0 when the browser cannot report it.
 * Used by the settings panel so the storage budget is visible before it becomes a problem.
 */
export async function getStorageUsage() {
  // Bound call on purpose: the storage namespace must stay `this` (Firefox injects the
  // API through a proxy that rejects detached calls).
  const area = extApi.storage ? extApi.storage.local : null;
  if (!area || typeof area.getBytesInUse !== 'function') return 0;
  try {
    const bytes = await area.getBytesInUse(null);
    return Number.isFinite(bytes) && bytes > 0 ? bytes : 0;
  } catch (_) {
    return 0;
  }
}

/**
 * Canonical form of a feed address: trimmed, fragment dropped, scheme/host normalised by the
 * URL parser. `https://Example.com/rss` and `https://example.com/rss#top` are the same
 * subscription as `https://example.com/rss`, and the store must not hold both.
 */
export function normalizeFeedUrl(raw) {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) return '';
  try {
    const url = new URL(trimmed);
    // A fragment is never sent to the server, so it cannot select a different feed.
    url.hash = '';
    return url.href;
  } catch (_) {
    return trimmed;
  }
}

export function makeFeedId(url) {
  let hash = 2166136261;
  for (let i = 0; i < url.length; i++) {
    hash ^= url.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return `feed_${(hash >>> 0).toString(36)}`;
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
