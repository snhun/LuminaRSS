/**
 * Background Service Worker (Chromium MV3) / Event Page (Firefox MV3).
 * Features:
 * - Periodic feed refresh via Alarms API (restored on install & startup without resetting unchanged timers)
 * - Unified serialized state mutation queue to eliminate races between UI actions and background sync
 * - Streaming byte-cap enforcement & cookie-free fetches (credentials: 'omit')
 * - Conditional HTTP requests (ETag / Last-Modified -> 304 Not Modified) with zero-write fast path
 * - Automatic BOM / HTTP Content-Type / XML prolog / HTML meta charset detection
 * - Automatic HTML <link rel="alternate"> feed discovery (tries up to 3 candidates)
 * - Automatic article filter rules on ingestion (auto-read, auto-star, hide-aware notifications/badge)
 * - Selective per-article body writes & automatic orphan pruning
 */
import { extApi, openReaderPage, hasFeedAccess } from './lib/browser-api.js';
import { fnv1a } from './lib/hash.js';
import { parseFeed, discoverFeedsFromHtml } from './lib/parser.js';
import { decodeResponseBytes, readResponseWithLimit, MAX_FEED_BYTES } from './lib/http.js';
import { cooldownMsFor, selectFeedsForRefresh, FAIL_COOLDOWN_THRESHOLD } from './lib/schedule.js';
import { makeExcerpt } from './lib/sanitizer.js';
import { setLanguage, t } from './lib/i18n.js';
import {
  compileFilterRules,
  applyIngestionRules,
  sanitizeFilterRules,
  isArticleHidden,
} from './lib/filters.js';
import {
  MAX_FEEDS,
  DEFAULT_MAX_ARTICLES_PER_FEED,
  REFRESH_INTERVAL_LIMITS,
  partitionExpiredArticles,
  trimToRetentionLimit,
  bodyFingerprint,
  capBody,
  addArticleGraves,
  forgetFeedGraves,
  isGraveArticle,
  isPinnedArticle,
  sanitizeSettings,
  getStorageState,
  getArticlesOnly,
  getSettings,
  maintainStorage,
  saveSettings,
  saveFilterRules,
  saveFeedsOnly,
  saveFeedsAndArticles,
  saveArticleFlags,
  updateUnreadBadge,
  uniqueFeedId,
  getFaviconUrl,
  clampFeedText,
  MAX_FEED_TITLE_CHARS,
  MAX_FEED_FOLDER_CHARS,
  normalizeFeedUrl,
  normalizeFeedInputUrl,
  feedDedupeKey,
  httpSiteUrl,
  wasBodyEvicted,
} from './lib/storage.js';

const ALARM_NAME = 'lumina_rss_refresh';
// Headers must arrive quickly; the *body* may legitimately be 5 MB (`MAX_FEED_BYTES`) and takes
// far longer than 15 s on a slow link. One flat 15 s ceiling aborted those downloads mid-read,
// which surfaced as "Timeout", pushed `failCount` up and — after five cycles — put a perfectly
// healthy feed into a 90-minute cool-down.
const FETCH_CONNECT_TIMEOUT_MS = 15_000;
const FETCH_BODY_TIMEOUT_MS = 90_000;
const MAX_CONCURRENCY = 4;
const MAX_DISCOVER_CANDIDATES = 3;
// Stop starting new requests after this long so a huge subscription list can still
// commit what it fetched instead of being killed mid-flight by the worker watchdog.
const MAX_REFRESH_MS = 3 * 60 * 1000;
// A `304 Not Modified` response is a zero-write fast path, but a never-refreshed
// `lastFetched` would keep the same feeds at the head of the stalest-first queue.
const STALE_STAMP_MS = 10 * 60 * 1000;
// Ceiling on article bodies collected by one *merge*, i.e. per batch. Bodies are a cache (the
// excerpt is always kept), so a sync must not pin hundreds of megabytes of HTML in the worker
// before the write-side budget gets a chance to trim them. The run-level bound is this constant
// times the number of batches (each batch is at most `REFRESH_BATCH_FEEDS` feeds).
const MAX_REFRESH_BODY_CHARS = 8_000_000;
// A refresh fetches and merges in slices of this size, so peak memory stays proportional to
// one slice instead of to the whole subscription list.
const REFRESH_BATCH_FEEDS = 50;
// Measured in characters (`String.length`), the unit the parser already holds; UTF-16
// strings cost about two bytes per character, so this bounds the text a slice keeps.
const REFRESH_BATCH_CHARS = 32 * 1024 * 1024;
// MV3 workers are stopped after ~30s without extension-API activity; a long refresh must
// keep touching the runtime so a long run can finish instead of dying half-way.
const KEEPALIVE_INTERVAL_MS = 20_000;
const NOTIFICATION_ID = 'lumina_new_articles';

let mutationQueue = Promise.resolve();
let activeFullRefresh = null;
// Whether the run in `activeFullRefresh` is a scheduled one, i.e. whether it announces its own new
// articles. A caller that rides along needs this to know whether it owes the notification instead
// (see the `activeFullRefresh` branches in `refreshFeeds`).
let activeFullRefreshIsBackground = false;

function enqueueStateMutation(fn) {
  const job = mutationQueue.then(fn, fn);
  mutationQueue = job.catch(() => {});
  return job;
}

/**
 * The toolbar icon either opens the popup or goes straight to the reader.
 * Runtime setPopup() lets one manifest entry serve both modes: an empty popup makes
 * the click fall through to action.onClicked.
 */
let appliedClickAction = null;

async function applyClickAction(clickAction) {
  const next = clickAction === 'reader' ? 'reader' : 'popup';
  if (next === appliedClickAction) return; // layout-only settings writes land here a lot
  if (typeof extApi.action?.setPopup !== 'function') return;
  try {
    await extApi.action.setPopup({ popup: next === 'reader' ? '' : 'popup.html' });
    appliedClickAction = next;
  } catch (_) {
    // Older runtime: keep the manifest default (popup).
  }
}

async function configureAlarm(intervalMinutes) {
  const mins = Number(intervalMinutes);
  // Same range `sanitizeSettings` enforces: a period the alarm could never reach is treated as
  // "manual" rather than created, so the two cannot disagree about whether refreshing is on.
  const valid = Number.isFinite(mins)
    && mins >= REFRESH_INTERVAL_LIMITS.min
    && mins <= REFRESH_INTERVAL_LIMITS.max;
  const desired = valid ? Math.round(mins) : 0;
  // The stored alarm is the source of truth, never a module-level cache.
  //
  // A `desired === appliedAlarmMinutes` early return meant that once the cache matched, a
  // *missing* alarm was never restored: clearing it externally (or losing it while the worker's
  // module state survived) left the setting reading "on" with nothing scheduled, and only
  // changing the interval to a different number brought it back. `alarms.get` is cheap, and the
  // cache itself is gone so the shortcut cannot be reintroduced by accident.
  const existing = await extApi.alarms.get?.(ALARM_NAME);
  if (!valid) {
    if (existing) await extApi.alarms.clear(ALARM_NAME);
    return;
  }
  // Compare against the rounded value that is actually created: a stored `7.5` minute
  // interval used to never match the 8 minute alarm, so every worker boot cleared and
  // re-created it (and reset the countdown with it).
  if (existing && existing.periodInMinutes === desired) return;
  await extApi.alarms.clear(ALARM_NAME);
  await extApi.alarms.create(ALARM_NAME, { periodInMinutes: desired });
}

async function fetchFeedRaw(url, { etag, lastModified } = {}) {
  const controller = new AbortController();
  // Re-armed once the headers are in: see FETCH_BODY_TIMEOUT_MS.
  let timer = setTimeout(() => controller.abort(), FETCH_CONNECT_TIMEOUT_MS);
  const rearm = (ms) => {
    clearTimeout(timer);
    timer = setTimeout(() => controller.abort(), ms);
  };
  try {
    const headers = {
      Accept: 'application/rss+xml, application/atom+xml, application/feed+json, application/xml, text/xml;q=0.9, text/html;q=0.5, */*;q=0.4',
    };
    if (etag) headers['If-None-Match'] = etag;
    if (lastModified) headers['If-Modified-Since'] = lastModified;

    const res = await fetch(url, {
      signal: controller.signal,
      headers,
      credentials: 'omit',
      redirect: 'follow',
    });
    // Headers are in: the clock restarts for the body.
    const rearmBodyClock = () => rearm(FETCH_BODY_TIMEOUT_MS);
    rearmBodyClock();
    if (res.status === 304) {
      return {
        notModified: true,
        text: '',
        finalUrl: res.url || url,
        etag: res.headers.get('etag') || etag,
        lastModified: res.headers.get('last-modified') || lastModified,
      };
    }
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    const contentLength = Number(res.headers.get('content-length') || 0);
    if (contentLength > MAX_FEED_BYTES) {
      controller.abort();
      throw new Error('Feed too large (>5MB)');
    }
    // Re-armed on every chunk: the body budget is an idle timeout, not a total download time.
    const bytes = await readResponseWithLimit(res, controller, MAX_FEED_BYTES, rearmBodyClock);
    const text = decodeResponseBytes(bytes, res.headers.get('content-type') || '');
    return {
      notModified: false,
      text,
      finalUrl: res.url || url,
      etag: res.headers.get('etag') || '',
      lastModified: res.headers.get('last-modified') || '',
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Does a stored feed answer to `url`? Both its current download URL and the identity it
 * was subscribed with count, so re-adding an old URL that now redirects is recognised as
 * the same subscription instead of duplicating it.
 */
/**
 * The `FEED_LIMIT` error, carrying how many of the slots are held by subscriptions that have
 * been failing for a long time.
 *
 * The cap is 100 and nothing ever removes a dead subscription, so after a few years of feed rot
 * the user simply cannot subscribe to anything new — the only signal is a per-row tooltip they
 * have no reason to open. Reporting the count lets the UI say "40 of them have not loaded in a
 * long time; remove some", which is actionable. The code stays the same so existing callers keep
 * working; the detail rides along after a colon.
 */
function limitError(feeds) {
  const dead = (Array.isArray(feeds) ? feeds : [])
    .filter((feed) => (Number(feed.failCount) || 0) >= FAIL_COOLDOWN_THRESHOLD).length;
  return dead > 0 ? `FEED_LIMIT:${dead}` : 'FEED_LIMIT';
}

/**
 * `value.trim()` when `value` really is a string, `''` otherwise.
 *
 * A message payload is untrusted input: `{ title: 42 }` from a page, a script or a malformed
 * OPML entry reached `.trim()` and threw `"(title || \"\").trim is not a function"` — an English
 * engine error shown verbatim to the user. On the import path one bad row aborted the whole
 * file, losing every other subscription in it.
 */
function textOrEmpty(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function isSameFeedUrl(feed, url) {
  // `feedDedupeKey` is what the OPML parser and the importer use too, so a file declaring both
  // `/rss` and `/rss/` cannot slip through as two subscriptions.
  const needle = feedDedupeKey(url);
  if (!needle) return false;
  return feedDedupeKey(feed.url) === needle || feedDedupeKey(feed.idBase) === needle;
}

/**
 * Rows of one feed whose id carries that feed's collision suffix, keyed by the parser id the
 * item had before it was re-keyed.
 *
 * Two subscriptions can hash an item to the same 32-bit id. The newcomer is stored as
 * `<parser id>_<4 hex of the feed id><n>` so both articles survive with their own flags and body
 * — but the parser hands back the *original* id on every refresh, and a lookup by that id alone
 * never finds the row. Deriving the origin from the suffix is what lets a refresh recognise its
 * own re-keyed rows instead of storing a fresh duplicate each time.
 *
 * @param {Array<object>} rows stored rows belonging to this feed
 * @param {string} feedId
 * @returns {Map<string, object>} parser id -> the stored row (first one wins)
 */
function rekeyedRowsByOrigin(rows, feedId) {
  const hash = fnv1a(feedId).slice(0, 4);
  const out = new Map();
  for (const row of rows) {
    if (!row || typeof row.id !== 'string') continue;
    const at = row.id.lastIndexOf('_');
    if (at <= 0) continue;
    const tail = row.id.slice(at + 1);
    // `<4 chars of the feed hash><digits>` only: an item id is `art_` plus a base-36 hash and
    // never carries a suffix of its own, so this cannot be confused with a plain id that happens
    // to end in digits (its "origin" would be `art`, which the check below rejects).
    if (!tail.startsWith(hash) || !/^\d*$/.test(tail.slice(4))) continue;
    const origin = row.id.slice(0, at);
    if (!/^art_[0-9a-z]+$/.test(origin)) continue;
    if (!out.has(origin)) out.set(origin, row);
  }
  return out;
}

/** Absolute http(s) URL of the response after redirects, or the requested URL. */
function canonicalUrlOf(res, fallback) {
  const finalUrl = res && typeof res.finalUrl === 'string' ? res.finalUrl : '';
  return /^https?:\/\//i.test(finalUrl) ? finalUrl : fallback;
}

/**
 * Shrink a parsed feed to what the merge actually needs.
 *
 * Every parsed item is held in memory until the whole refresh is merged, so keeping the full
 * HTML of every item (a 5 MB feed can carry hundreds of KB each) is what made a large sync
 * expensive. The excerpt is computed now, and only the newest `bodyLimit` items keep their
 * body — retention keeps at most that many articles per feed anyway.
 */
function compactParsedItems(parsed, bodyLimit) {
  const limit = Number.isFinite(bodyLimit) && bodyLimit > 0
    ? Math.floor(bodyLimit)
    : DEFAULT_MAX_ARTICLES_PER_FEED;
  // Newest first, so the bodies that survive are the ones that will be retained.
  const sorted = [...parsed.items].sort((a, b) => (b.publishedAt || 0) - (a.publishedAt || 0));
  parsed.items = sorted.map((item, index) => ({
    id: item.id,
    title: item.title,
    link: item.link,
    author: item.author,
    publishedAt: item.publishedAt,
    summary: item.summary,
    excerpt: makeExcerpt(item.summary || item.content),
    content: index < limit ? item.content : '',
  }));
  return parsed;
}

/**
 * Download and parse one feed.
 *
 * `feed.idBase` (falling back to the URL for records written by older versions) is the
 * stable salt for item ids, so a feed that starts redirecting keeps its article ids.
 */
async function fetchAndParseFeed(feed, useConditionalHeaders = true, bodyLimit = DEFAULT_MAX_ARTICLES_PER_FEED) {
  const res = await fetchFeedRaw(
    feed.url,
    useConditionalHeaders ? { etag: feed.etag, lastModified: feed.lastModified } : {}
  );
  const finalUrl = canonicalUrlOf(res, feed.url);
  if (res.notModified) {
    return {
      notModified: true,
      finalUrl,
      bytes: 0,
      etag: res.etag,
      lastModified: res.lastModified,
    };
  }
  const parsed = compactParsedItems(
    parseFeed(res.text, finalUrl, undefined, feed.idBase || feed.url),
    bodyLimit
  );
  return {
    notModified: false,
    finalUrl,
    parsed,
    // Used by the batched refresh to stop filling a slice once it is big enough.
    bytes: res.text.length,
    etag: res.etag,
    lastModified: res.lastModified,
  };
}

/**
 * In-flight `ADD_FEED` calls, keyed by dedupe key.
 *
 * The existence check happens before the fetch (it has to: "already subscribed" is the more
 * useful answer, and it is free). But the write is only serialised *after* the network round
 * trip, so five concurrent adds of one URL — a double-click, or the popup racing the reader —
 * each fetched the same feed before the first of them could claim the slot. Sharing the
 * in-flight promise keeps one fetch. The followers report `ALREADY_EXISTS` rather than the
 * leader's success: they did not add anything, and telling a caller "subscribed to X" for all
 * five would be a lie.
 */
const activeFeedAdds = new Map();

function addFeed(payload) {
  const { url } = payload || {};
  // Type-checked before the dedupe key, not only inside `addFeedOnce`: `normalizeFeedInputUrl`
  // stringifies its argument, and a payload whose `toString` is not callable (`{toString: 1}`)
  // threw "Cannot convert object to primitive value" here — a raw engine message the handler's
  // catch-all forwarded to the user, while the `INVALID_URL` guard a few lines down never ran.
  if (typeof url !== 'string') return addFeedOnce(payload);
  const key = feedDedupeKey(normalizeFeedInputUrl(url));
  if (!key) return addFeedOnce(payload);
  const running = activeFeedAdds.get(key);
  if (running) {
    return running.then(
      () => { throw new Error('ALREADY_EXISTS'); },
      (err) => { throw err; }
    );
  }
  const job = addFeedOnce(payload).finally(() => {
    activeFeedAdds.delete(key);
  });
  activeFeedAdds.set(key, job);
  return job;
}

async function addFeedOnce({ url, title, folder }) {
  // `feed://` and the podcast spellings are accepted here too: the OPML importer has always
  // rewritten them, and a URL pasted from an older reader should not be rejected as invalid.
  //
  // The payload is untrusted: a non-string (`{url: {toString: 1}}`, a page script) reached
  // `String(raw)` inside `normalizeFeedUrl` and threw "Cannot convert object to primitive value",
  // which the handler's catch-all forwarded to the user as the error text. Anything that is not a
  // string is simply not a URL.
  if (typeof url !== 'string') throw new Error('INVALID_URL');
  let cleanUrl = normalizeFeedInputUrl(url);
  if (!/^https?:\/\//i.test(cleanUrl)) {
    throw new Error('INVALID_URL');
  }
  // A subscribe can outlive the MV3 idle timer on its own.
  //
  // The refresh path has kept a worker alive since it was written (`startWorkerKeepAlive`), but
  // this path did not: it touches an extension API for the state read below and then performs one
  // to four fetches (the URL, plus up to `MAX_DISCOVER_CANDIDATES` advertised feeds) with no API
  // activity at all. Chrome stops a service worker after ~30 s without one, and the per-fetch
  // budgets are 15 s for headers and 90 s for a body — so a slow site URL or one 5 MB feed on a
  // slow link was killed mid-add: nothing was stored, and the popup reported
  // `contextInvalidated` ("the extension was reloaded"), which invites a retry that repeats the
  // whole download.
  const stopKeepAlive = startWorkerKeepAlive();
  try {
    const initialState = await getStorageState();
    // Report the more specific outcome first: re-adding an existing feed at the cap is
    // "already subscribed", not "limit reached".
    if (initialState.feeds.some((f) => isSameFeedUrl(f, cleanUrl))) {
      throw new Error('ALREADY_EXISTS');
    }
    if (initialState.feeds.length >= MAX_FEEDS) {
      throw new Error(limitError(initialState.feeds));
    }

    let res = await fetchFeedRaw(cleanUrl);
    let parsed;
    try {
      // The response URL (after redirects) is the base for relative item links; the *requested*
      // address is the salt for item ids, because it is the value stored as `idBase` below.
      //
      // Those two must be the same string. Salting with the post-redirect URL while storing the
      // pre-redirect one made the very first refresh re-ingest the whole feed: `buildItemId` hashes
      // `${idBase}::${key}`, so every id computed at subscribe time (`final.example`) differed from
      // the ones the next refresh computed (`start.example`), and every article was stored a second
      // time under a fresh id — a doubled library, a doubled unread badge, and half the retention
      // window wasted. Any http→https hop or CDN move triggered it.
      const requestedUrl = canonicalUrlOf(res, cleanUrl);
      parsed = parseFeed(res.text, requestedUrl, undefined, cleanUrl);
    } catch (parseErr) {
      const discovered = discoverFeedsFromHtml(res.text, res.finalUrl || cleanUrl);
      if (discovered.length === 0) throw parseErr;

      let lastErr = parseErr;
      // How many advertised candidates were refused because they can never be fetched. Tracked
      // separately from `lastErr` so one bad `<link>` cannot become the error the user sees.
      let unfetchable = 0;
      for (const candidate of discovered.slice(0, MAX_DISCOVER_CANDIDATES)) {
        // The discovered address goes through the *same* gate as a typed one.
        //
        // `normalizeFeedUrl()` only canonicalises: it kept the credentials of an advertised
        // `https://alice:hunter2@cdn.example/feed.xml`, `fetchFeedRaw()` then threw Fetch's own
        // `TypeError: Request cannot be constructed from a URL that includes credentials: …`, and
        // `describeFeedError()` has no mapping for it — so the raw English text, password
        // included, was rendered in the UI. The typed path had already been refused as
        // `INVALID_URL` for exactly the same string, so the two paths disagreed about one address.
        // Reusing the typed path's normaliser is what keeps them from drifting apart again.
        const candidateUrl = normalizeFeedInputUrl(candidate.url);
        if (!candidateUrl || !/^https?:\/\//i.test(candidateUrl)) {
          unfetchable += 1;
          continue;
        }
        try {
          const candRes = await fetchFeedRaw(candidateUrl);
          const candUrl = canonicalUrlOf(candRes, candidateUrl);
          // Same rule as above, and in the same order: the address that will be stored as
          // `idBase` is fixed *before* the parse, so the salt and the stored identity agree.
          cleanUrl = candidateUrl;
          parsed = parseFeed(candRes.text, candUrl, undefined, cleanUrl);
          res = candRes;
          lastErr = null;
          break;
        } catch (err) {
          lastErr = err;
        }
      }
      if (lastErr) {
        // Every advertised candidate was refused *before* any request: that is not "this page
        // advertises a broken feed", it is "none of these addresses is fetchable", and the answer
        // a caller gets must be the one the typed path gives for the same address.
        if (unfetchable > 0 && unfetchable === discovered.slice(0, MAX_DISCOVER_CANDIDATES).length) {
          throw new Error('INVALID_URL');
        }
        throw lastErr;
      }
    }

    return await enqueueStateMutation(async () => {
      const freshState = await getStorageState();
      const canonicalUrl = canonicalUrlOf(res, cleanUrl);
      // No `.toLowerCase()` here: `feedDedupeKey` already lower-cases the *host* and deliberately
      // keeps the path's case, because `/RSS` and `/rss` are different addresses on a
      // case-sensitive server. Lower-casing the whole URL made a genuinely different feed look
      // like a duplicate and refused the subscription.
      if (freshState.feeds.some((f) => isSameFeedUrl(f, cleanUrl) || isSameFeedUrl(f, canonicalUrl))) {
        throw new Error('ALREADY_EXISTS');
      }
      if (freshState.feeds.length >= MAX_FEEDS) {
        throw new Error(limitError(freshState.feeds));
      }

      const feedId = uniqueFeedId(canonicalUrl, freshState.feeds);
      const feedObj = {
        id: feedId,
        url: canonicalUrl,
        // Item ids are salted with this and never rewritten, so a later redirect cannot
        // re-key (and duplicate) the whole back catalogue.
        //
        // It is the address the user *asked for*, not the post-redirect one. `url` follows the
        // redirect so later fetches go straight to the real location; `idBase` is an identity, and
        // storing the redirect target here meant the popup's "已订阅" comparison (which looks at
        // `url` and `idBase` only) could not see the address the page actually advertises — the
        // row offered 订阅 again, re-downloaded the feed and then answered "该订阅源已在列表中".
        // The OPML importer has always stored the requested address for the same reason.
        idBase: cleanUrl,
        title: clampFeedText(textOrEmpty(title) || parsed.title || cleanUrl, MAX_FEED_TITLE_CHARS),
        customTitle: Boolean(textOrEmpty(title)),
        siteUrl: parsed.siteUrl || '',
        folder: clampFeedText(textOrEmpty(folder), MAX_FEED_FOLDER_CHARS),
        icon: getFaviconUrl(parsed.siteUrl, canonicalUrl, parsed.icon),
        etag: res.etag || '',
        lastModified: res.lastModified || '',
        lastFetched: Date.now(),
        lastError: '',
        failCount: 0,
      };

      const maxPerFeed = freshState.settings.maxArticlesPerFeed || DEFAULT_MAX_ARTICLES_PER_FEED;
      const compiledRules = compileFilterRules(freshState.filterRules, freshState.settings);
      // A subscription whose whole catalogue is older than the cleanup window would otherwise
      // report every item as new and then lose all of them at the next cleanup.
      const addPruneDays = Number(freshState.settings.autoPruneDays) || 0;
      const addPruneCutoff = addPruneDays > 0
        ? Date.now() - addPruneDays * 24 * 60 * 60 * 1000
        : 0;
      const seenIds = new Set();
      // Ids already owned by another subscription (see `idOwners` in `mergeFeedResults`).
      const idOwners = new Map();
      for (const art of freshState.articles) {
        if (!idOwners.has(art.id)) idOwners.set(art.id, art.feedId);
      }
      // Rows already stored under the *same* id, so a re-subscribe can reuse them.
      //
      // `DELETE_FEED` deliberately keeps the pinned (starred or kept) rows of the subscription it
      // removes, and the feed still lists those items — so subscribing to the same address again
      // re-ingested them as brand-new rows. The collision check below only re-keys ids owned by a
      // *different* feed, so both rows were stored under one id: `normalizeArticles()` keeps the
      // first on read, but `updateUnreadBadge()` counted the array as stored and found the fresh
      // copy (`read: false`), so the toolbar badge said 1 while the reader — which reads the
      // deduped rows — said 0 unread. Two rows, one id, and the flags table only ever kept the
      // last one's.
      const storedById = new Map();
      for (const art of freshState.articles) {
        if (!storedById.has(art.id)) storedById.set(art.id, art);
      }
      // Rows this subscription already holds under a *re-keyed* id (see `rekeyedRowsByOrigin`).
      const rekeyedByOrigin = rekeyedRowsByOrigin(
        freshState.articles.filter((art) => art.feedId === feedId),
        feedId
      );
      const dedupedItems = [];
      for (const item of parsed.items) {
        if (seenIds.has(item.id)) continue;
        // A pinned row this subscription left behind under a re-keyed id is the same article:
        // adopt that id rather than minting a second one beside it.
        const rekeyed = rekeyedByOrigin.get(item.id);
        if (rekeyed) {
          item.id = rekeyed.id;
        } else {
          // A colliding id must not fuse two subscriptions into one row (see `idOwners` above).
          const owner = idOwners.get(item.id);
          if (owner && owner !== feedId) {
            let candidate = `${item.id}_${fnv1a(feedId).slice(0, 4)}`;
            let suffix = 2;
            while (idOwners.has(candidate) || seenIds.has(candidate)) {
              candidate = `${item.id}_${fnv1a(feedId).slice(0, 4)}${suffix}`;
              suffix += 1;
            }
            item.id = candidate;
          }
        }
        idOwners.set(item.id, feedId);
        seenIds.add(item.id);
        // A tombstone means this article was deleted on purpose earlier; the feed still lists
        // it, so adding it back would silently undo that.
        if (isGraveArticle(item.id, freshState.articleGraves)) continue;
        dedupedItems.push(item);
      }
      dedupedItems.sort((a, b) => (b.publishedAt || 0) - (a.publishedAt || 0));

      // Ingestion rules run *before* the age cutoff, for the same reason as in the refresh merge:
      // an `auto-star` rule pins the article, and the cleanup this cutoff mirrors keeps pinned
      // articles. Testing the cutoff first discarded exactly the items a rule had just claimed.
      const newBodies = {};
      const keptItems = [];
      for (const item of dedupedItems.slice(0, maxPerFeed)) {
        // A row this id already has on disk is *the same article*, not a new one.
        //
        // Reuse it verbatim — read/starred/kept flags, `bodyKey` and all — instead of
        // fabricating a fresh unread row beside it. That is the shape `mergeFeedResults()` uses
        // for the same situation (`prev`), and it is what keeps a re-subscribe from storing one
        // id twice and from resetting the flags the user had set.
        const prev = storedById.get(item.id);
        if (prev) {
          keptItems.push(prev);
          continue;
        }
        const art = {
          id: item.id,
          feedId,
          title: item.title,
          link: item.link,
          excerpt: makeExcerpt(item.summary || item.content),
          author: item.author || '',
          publishedAt: item.publishedAt || Date.now(),
          read: false,
          starred: false,
        };
        applyIngestionRules(art, compiledRules);
        if (addPruneCutoff > 0
          && Number(art.publishedAt) > 0
          && Number(art.publishedAt) < addPruneCutoff
          && !isPinnedArticle(art)) {
          continue;
        }
        if (item.content) newBodies[item.id] = item.content;
        keptItems.push(art);
      }
      const newArticles = keptItems;

      const feeds = [...freshState.feeds, feedObj];
      // One row per id: the reused rows are already in `freshState.articles`, so merging the two
      // lists as-is would store each of them twice (that was the re-subscribe duplicate).
      const reusedIds = new Set(newArticles.filter((a) => storedById.get(a.id) === a).map((a) => a.id));
      const carried = freshState.articles.filter((a) => !reusedIds.has(a.id));
      const articles = [...newArticles, ...carried].sort(
        (a, b) => (b.publishedAt || 0) - (a.publishedAt || 0)
      );
      const saved = await saveFeedsAndArticles(
        feeds, articles, newBodies, false, freshState.filterRules
      );
      // Count what the write actually kept, not what it was asked to store.
      //
      // A quota-recovery stage can drop rows, and it tombstones them so they can never be
      // re-ingested; reporting the pre-drop number then described articles that do not exist and
      // never will. `mergeFeedResults` has always done this check; the subscribe path was the one
      // place that answered from its own array. (`newCount` from ADD_FEED is not read by either UI
      // today, so this is an API-correctness fix rather than a wrong toast.)
      const savedIds = saved.length < articles.length ? new Set(saved.map((a) => a.id)) : null;
      // Only genuinely new rows count: a reused row was already stored and already counted once.
      const freshRows = newArticles.filter((a) => storedById.get(a.id) !== a);
      const keptNew = savedIds
        ? freshRows.filter((a) => savedIds.has(a.id)).length
        : freshRows.length;
      return { feed: feedObj, newCount: keptNew };
    });
  } finally {
    stopKeepAlive();
  }
}

/**
 * Touch an extension API on a slow timer while a refresh runs.
 * Returns an idempotent stop function.
 *
 * This runs for UI-triggered refreshes too, not just scheduled ones: the MV3 watchdog
 * stops a worker after ~30 s without extension-API activity, and a 100-feed refresh takes
 * longer than that. Without it the worker died mid-run and the caller only saw
 * "no response from background" after paying for half the fetches.
 */
function startWorkerKeepAlive() {
  const runtime = extApi.runtime;
  if (typeof runtime?.getPlatformInfo !== 'function') return () => {};
  const timer = setInterval(() => {
    try {
      Promise.resolve(runtime.getPlatformInfo()).catch(() => {});
    } catch (_) {
      // Runtime went away with the worker; nothing to keep alive.
    }
  }, KEEPALIVE_INTERVAL_MS);
  // No-op in the browser; keeps a Node test that triggers a refresh from hanging.
  timer.unref?.();
  return () => clearInterval(timer);
}

function runRefreshFeeds(targetFeedId = null, isBackground = false, options = {}) {
  const stopKeepAlive = startWorkerKeepAlive();
  return refreshFeedsJob(targetFeedId, isBackground, options).finally(stopKeepAlive);
}

/**
 * Fetch one bounded slice of the queue.
 *
 * The slice ends when it holds `REFRESH_BATCH_FEEDS` feeds or `REFRESH_BATCH_CHARS` of feed
 * text, so the parsed payload (and the bodies kept for the merge) never grows with the size
 * of the whole subscription list.
 */
async function fetchFeedBatch(feeds, start, { deadline, bodyLimit, articleCountByFeed, bodylessByFeed, errors, force }) {
  const results = new Map();
  let bytes = 0;
  let cursor = start;
  const workerCount = Math.min(MAX_CONCURRENCY, feeds.length - start);
  const workers = Array.from({ length: workerCount }, async () => {
    while (cursor < feeds.length) {
      if (results.size > 0 && Date.now() > deadline) break;
      if (results.size >= REFRESH_BATCH_FEEDS) break;
      if (bytes >= REFRESH_BATCH_CHARS) break;
      const feed = feeds[cursor++];
      // Conditional requests are decided by the *validators*, not by how many rows the feed
      // currently holds.
      //
      // `hasExisting` used to require at least one stored article, and every row-removal path
      // writes tombstones so the rows cannot come back: "clean up read articles" on a library the
      // user has fully read leaves *every* feed at zero rows, and the age cleanup can do the same
      // to one feed. From then on each alarm tick re-downloaded those feeds in full — a 2 MB feed
      // every 30 minutes, parsed and thrown away, with `newCount: 0` — because the stored `etag`
      // was never sent.
      //
      // The validators are stored on the feed row and stay valid regardless of what we kept, so
      // they are used whenever they exist. The unconditional fetch is kept for the one case that
      // genuinely needs it: a feed we have never seen content for (no rows *and* no tombstones),
      // where a `304` would leave us with nothing at all.
      const hasStoredRows = (articleCountByFeed.get(feed.id) || 0) > 0;
      const hasValidators = Boolean(feed.etag || feed.lastModified);
      // A feed that still has a retained article with no cached body forces a real download.
      //
      // Bodies are written newest-first under a per-save character budget, so a large first fetch
      // legitimately drops the tail — and the only thing that can ever re-queue a dropped body is
      // a *fresh parse* (the merge compares the new content's fingerprint with the stored one).
      // A `304` skips the parse entirely, so on a feed that always answers "not modified" those
      // articles showed their 140-character excerpt for good, while the store sat at 4 MB against
      // a 200 MB budget. Refetching until every retained row has its body converges in one run.
      const hasBodyless = bodylessByFeed ? (bodylessByFeed.get(feed.id) || 0) > 0 : false;
      const hasExisting = !force && !hasBodyless && (hasValidators || hasStoredRows);
      try {
        const result = await fetchAndParseFeed(feed, hasExisting, bodyLimit);
        results.set(feed.id, { ok: true, ...result });
        bytes += result.bytes || 0;
      } catch (err) {
        const msg = err?.name === 'AbortError' ? 'Timeout' : (err?.message || 'Network error');
        results.set(feed.id, { ok: false, error: msg });
        errors.push({ feedId: feed.id, title: feed.title, error: msg });
      }
    }
  });
  await Promise.all(workers);
  return { results, nextIndex: cursor };
}

/**
 * Merge one batch of fetch results into the store.
 *
 * Feeds without a result are carried over untouched, so a batch only rewrites the feeds it
 * actually fetched. `final` (the last batch of the run) is the one that pays for the orphan
 * sweep, the storage-budget pass and the badge recompute instead of every batch doing it.
 */
function mergeFeedResults(fetchResults, { final = true } = {}) {
  return enqueueStateMutation(async () => {
    const freshState = await getStorageState();
    const maxPerFeed = freshState.settings.maxArticlesPerFeed || DEFAULT_MAX_ARTICLES_PER_FEED;
    const compiledRules = compileFilterRules(freshState.filterRules, freshState.settings);
    const freshArticlesByFeed = new Map();

    const graves = freshState.articleGraves;
    // Same cutoff the final cleanup below uses: an item older than it can never survive this
    // run, so it must not be stored, counted as new, or announced.
    const pruneDays = Number(freshState.settings.autoPruneDays) || 0;
    const pruneNow = Date.now();
    const pruneCutoff = pruneDays > 0 ? pruneNow - pruneDays * 24 * 60 * 60 * 1000 : 0;
    for (const art of freshState.articles) {
      let list = freshArticlesByFeed.get(art.feedId);
      if (!list) {
        list = [];
        freshArticlesByFeed.set(art.feedId, list);
      }
      list.push(art);
    }

    // Dedupe key -> feed id, kept current while the loop below adopts redirects. `feedDedupeKey`
    // rather than a lower-cased URL: it is the rule the OPML parser, the importer and `addFeed`
    // all use, so two records cannot answer to the same address under one spelling here and a
    // different one there (`/rss` vs `/rss/` was exactly that gap).
    const urlOwners = new Map();
    for (const feed of freshState.feeds) {
      const key = feedDedupeKey(feed.url);
      if (key) urlOwners.set(key, feed.id);
    }

    /**
     * Adopt the post-redirect URL unless another subscription already answers to it.
     * Two records pointing at one address would fetch the same feed twice and store every
     * article under two ids (two feed ids), which no later pass can undo.
     */
    const adoptUrl = (feed, candidate) => {
      const next = candidate && candidate !== feed.url ? candidate : feed.url;
      if (next === feed.url) return feed.url;
      const nextKey = feedDedupeKey(next);
      if (!nextKey) return feed.url;
      const owner = urlOwners.get(nextKey);
      if (owner && owner !== feed.id) return feed.url;
      const currentKey = feedDedupeKey(feed.url);
      if (urlOwners.get(currentKey) === feed.id) urlOwners.delete(currentKey);
      urlOwners.set(nextKey, feed.id);
      return next;
    };

    // Which feed owns each stored article id, across *all* feeds.
    //
    // An item id is a 32-bit hash of `idBase::key`, so two unrelated feeds can land on the same
    // one — `normalizeArticles()` puts the birthday bound near 5% at the 20 000-row ceiling and
    // drops the later row. Dropping is the wrong repair at ingestion: the dropped article never
    // appears anywhere, shares the survivor's `articleFlags` entry, and is re-counted as "new"
    // (with a notification) on every refresh, because the merge sees its row missing and adds it
    // again. Re-keying the newcomer with a feed suffix keeps both articles, each with its own
    // read state, its own body key, and a stable id from then on.
    const idOwners = new Map();
    for (const art of freshState.articles) {
      if (!idOwners.has(art.id)) idOwners.set(art.id, art.feedId);
    }

    let newCount = 0;
    let visibleNewCount = 0;
    // Per-feed split of the two counts above.
    //
    // A single-feed ↻ that rides along with an in-flight whole-list run is answered with that
    // run's result, so a click on one row used to report the whole library's numbers — and, if
    // any *other* feed had failed, a failure toast naming a subscription the user never touched
    // (`refreshSummary(res, 1)` compares the error count against a total of 1). Keeping the
    // split here lets `refreshFeeds` project the reply down to the feed that was asked for.
    const newByFeed = new Map();
    const visibleNewByFeed = new Map();
    // Articles this merge considers new; turned into counts only once the write has settled.
    const newArticlesKept = [];
    let articlesMutated = false;
    let feedsMutated = false;
    const candidateBodies = {};
    // Article ids whose *new* body this merge actually carries (as opposed to the ones the
    // run-level budget refused, whose stale fingerprint has to be dropped).
    const bodiesKept = new Set();
    let bodyChars = 0;
    const finalFeeds = [];
    const finalArticles = [];
    // Stored articles this merge had to drop to stay inside the per-feed retention limit.
    // Tombstoned before the write, like every other removal path (see below).
    const retentionEvictions = [];

    for (const feed of freshState.feeds) {
      const existingForFeed = freshArticlesByFeed.get(feed.id) || [];
      const res = fetchResults.get(feed.id);

      if (!res) {
        finalFeeds.push(feed);
        finalArticles.push(...existingForFeed);
        continue;
      }

      if (!res.ok) {
        // Stamp lastFetched even on failure: the refresh queue is ordered stalest-first,
        // so without it a few dead feeds would sit at the front of every run and eat the
        // whole time budget, starving the healthy subscriptions behind them.
        feedsMutated = true;
        finalFeeds.push({
          ...feed,
          lastError: res.error,
          lastFetched: Date.now(),
          failCount: (Number(feed.failCount) || 0) + 1,
        });
        finalArticles.push(...existingForFeed);
        continue;
      }

      if (res.notModified) {
        const nextEtag = res.etag || feed.etag || '';
        const nextLm = res.lastModified || feed.lastModified || '';
        // A 304 normally costs no write at all. The exception is a stale `lastFetched`:
        // the queue is ordered stalest-first, so leaving it behind would keep the same
        // feeds at the head of every run and starve the rest of the rotation.
        const staleStamp = Date.now() - (Number(feed.lastFetched) || 0) > STALE_STAMP_MS;
        const nextUrl = adoptUrl(feed, res.finalUrl);
        if (
          feed.lastError
          || feed.failCount
          || nextEtag !== (feed.etag || '')
          || nextLm !== (feed.lastModified || '')
          || nextUrl !== feed.url
          || staleStamp
        ) {
          feedsMutated = true;
        }
        finalFeeds.push({
          ...feed,
          url: nextUrl,
          idBase: feed.idBase || feed.url,
          etag: nextEtag,
          lastModified: nextLm,
          lastFetched: Date.now(),
          lastError: '',
          failCount: 0,
        });
        finalArticles.push(...existingForFeed);
        continue;
      }

      feedsMutated = true;
      const parsed = res.parsed;
      // Adopt the post-redirect URL (http -> https, www moves) so the next fetch skips the
      // hop. `idBase` and the feed id stay untouched, so no article is re-keyed.
      const nextUrl = adoptUrl(feed, res.finalUrl);
      finalFeeds.push({
        ...feed,
        url: nextUrl,
        idBase: feed.idBase || feed.url,
        failCount: 0,
        title: feed.customTitle ? feed.title : (parsed.title || feed.title || feed.url),
        // Keep the stored value when the feed stops declaring a usable one.
        //
        // `parsed.siteUrl` is now http(s)-gated (see `httpSiteUrl`), so a feed that starts
        // advertising a malformed or `javascript:` channel link parses to `''` — and the plain
        // `||` chain then replaced a good stored site with the empty string, which silently
        // broke every relative link in that feed's bodies until the feed fixed itself.
        siteUrl: parsed.siteUrl || feed.siteUrl || '',
        icon: getFaviconUrl(parsed.siteUrl || feed.siteUrl, nextUrl, parsed.icon || feed.icon),
        etag: res.etag || '',
        lastModified: res.lastModified || '',
        lastFetched: Date.now(),
        lastError: '',
      });

      const existingById = new Map(existingForFeed.map((a) => [a.id, a]));
      // Rows this feed already stores under a *re-keyed* id, by the parser id they came from.
      const rekeyedByOrigin = rekeyedRowsByOrigin(existingForFeed, feed.id);
      const seenIds = new Set();
      const mergedForFeed = [];
      // Items that are new to us this round; they only count once retention keeps them.
      const newIds = new Set();
      // Held per feed and released below, so a huge feed cannot keep its whole payload
      // alive for the rest of the run.
      const pendingBodies = {};

      for (const item of parsed.items) {
        if (seenIds.has(item.id)) continue;
        seenIds.add(item.id);
        // The row a colliding item was given lives under a feed-suffixed id, so looking the item
        // up by its parser id alone missed its own row on every refresh: the item looked new,
        // took the next free suffix and was stored again — one duplicate per refresh, each
        // counted (and announced) as a new article, with retention evicting the oldest copy and
        // tombstoning an id nothing can produce again.
        const rekeyed = existingById.has(item.id) ? null : rekeyedByOrigin.get(item.id);
        // Deleted on purpose earlier: the feed still lists it, and re-adding it would undo
        // the cleanup and report it as a brand-new unread article.
        // The tombstone is keyed by the id we *stored*, which for a re-keyed row is the suffixed
        // one, so both spellings have to be consulted or a deleted article comes back.
        if (isGraveArticle(item.id, graves) || (rekeyed && isGraveArticle(rekeyed.id, graves))) continue;

        const prev = rekeyed || existingById.get(item.id);
        if (rekeyed) {
          item.id = rekeyed.id;
          // So the "rows the feed no longer lists" pass below does not re-add the row we just
          // matched, and so a later colliding item cannot be handed the same id.
          seenIds.add(rekeyed.id);
        }
        // A *never stored* item that the age cleanup would delete in this same run is not
        // worth a write, and must not be counted: it produced a "2 new articles" toast while
        // the list stayed empty (fetched, counted, then pruned before the write).
        //
        // A *stored* one has to go through the normal path even when it is expired: the final
        // cleanup removes it, and that is also the only place that writes its tombstone.
        // Dropping it here would delete the article silently — and the next refresh, or a
        // wider cleanup window, would bring it back as brand new.
        const nextExcerpt = item.excerpt || makeExcerpt(item.summary || item.content);
        if (prev) {
          const nextTitle = item.title || prev.title;
          const nextLink = item.link || prev.link;
          const nextAuthor = item.author || prev.author;
          const nextEx = nextExcerpt || prev.excerpt;
          // The excerpt only covers the first 140 characters, so an edit deeper in the body
          // was invisible and the stale cached copy stayed on screen for good. The row carries
          // a fingerprint of the body that is actually cached; compare against it instead.
          const bodyChanged = Boolean(item.content)
            && (!prev.bodyKey || prev.bodyKey !== bodyFingerprint(capBody(item.content)));
          const contentChanged = nextTitle !== prev.title || nextEx !== prev.excerpt;
          if (
            contentChanged
            || bodyChanged
            || nextLink !== prev.link
            || nextAuthor !== prev.author
          ) {
            articlesMutated = true;
          }
          if ((contentChanged || bodyChanged) && item.content) {
            pendingBodies[item.id] = item.content;
          }
          mergedForFeed.push({
            ...prev,
            title: nextTitle,
            link: nextLink,
            excerpt: nextEx,
            author: nextAuthor,
          });
        } else {
          // A different feed already owns this id: keep both articles by giving this one its own.
          const owner = idOwners.get(item.id);
          if (owner && owner !== feed.id) {
            let candidate = `${item.id}_${fnv1a(feed.id).slice(0, 4)}`;
            let suffix = 2;
            while (idOwners.has(candidate) || seenIds.has(candidate)) {
              candidate = `${item.id}_${fnv1a(feed.id).slice(0, 4)}${suffix}`;
              suffix += 1;
            }
            item.id = candidate;
            // The tombstone check has to run again on the id we are actually about to store.
            //
            // Every removal path tombstones the id it *stored*, and for a colliding item that is
            // the feed-suffixed one written here — not the parser id checked at the top of this
            // loop. `addFeedOnce()` already has the two steps in this order; the merge had them
            // reversed, so a cleaned-up collision came straight back: measured, one ordinary
            // alarm tick after `CLEAR_READ_ARTICLES` re-ingested the article as unread, moved the
            // badge from 2 to 3 and announced "本次刷新共获取到 1 篇新文章" — and the row it stored
            // was a duplicate of a row the user had asked to be rid of. Nothing else can catch it:
            // the top-of-loop check ran against an id no tombstone can carry, and the id is only
            // rewritten here.
            if (isGraveArticle(item.id, graves)) {
              continue;
            }
          }
          idOwners.set(item.id, feed.id);
          newIds.add(item.id);
          // `articlesMutated` is deliberately *not* set here. A feed that publishes more items
          // than `maxArticlesPerFeed` keeps producing items this merge will never store, and
          // retention is only applied further down — so marking the array dirty before that
          // decision made every single refresh of a high-volume feed (HN, Reddit, any news site)
          // re-serialise the whole article array plus the flags table, run the orphan sweep and
          // recompute the badge, while `newCount` stayed 0 and nothing had changed. The flag is
          // set below, from the rows retention actually kept.
          if (item.content) pendingBodies[item.id] = item.content;
          const nextArt = {
            id: item.id,
            feedId: feed.id,
            title: item.title,
            link: item.link,
            excerpt: nextExcerpt,
            author: item.author || '',
            publishedAt: item.publishedAt || Date.now(),
            read: false,
            starred: false,
          };
          applyIngestionRules(nextArt, compiledRules);
          // The age cutoff is applied *after* the ingestion rules, not before.
          //
          // `partitionExpiredArticles()` — the cleanup this cutoff mirrors — keeps anything the
          // user pinned, and a `star` rule pins an article exactly like clicking the star does.
          // Skipping the item earlier (which is where this check used to sit) meant an old
          // article an auto-star rule had just claimed was dropped here while the very same
          // article, stored one cycle earlier, was kept by the cleanup: the rule silently did
          // nothing for any item older than the window.
          if (pruneCutoff > 0
            && Number(nextArt.publishedAt) > 0
            && Number(nextArt.publishedAt) < pruneCutoff
            && !isPinnedArticle(nextArt)) {
            newIds.delete(item.id);
            delete pendingBodies[item.id];
            continue;
          }
          mergedForFeed.push(nextArt);
        }
      }

      for (const old of existingForFeed) {
        if (!seenIds.has(old.id)) {
          mergedForFeed.push(old);
        }
      }

      mergedForFeed.sort((a, b) => (b.publishedAt || 0) - (a.publishedAt || 0));
      const pinned = [];
      const rest = [];
      for (const a of mergedForFeed) {
        if (isPinnedArticle(a)) pinned.push(a);
        else if (rest.length < maxPerFeed) rest.push(a);
      }
      if (pinned.length + rest.length !== existingForFeed.length) {
        articlesMutated = true;
      }
      const retained = [...pinned, ...rest];
      const retainedIds = new Set(retained.map((a) => a.id));
      // A genuinely new article that survives retention is a real change to the store. Items
      // beyond the window are not: they are re-parsed as "unknown" on every run and would
      // otherwise keep the whole array dirty forever (see the `newIds.add` comment above).
      for (const art of retained) {
        if (newIds.has(art.id)) {
          articlesMutated = true;
          break;
        }
      }
      // Evicting an article that *was* stored has to leave a tombstone, exactly like the
      // cleanup paths do: otherwise raising the limit again re-ingests it as a brand-new unread
      // article and announces it in a notification. Overflow that was never stored is
      // deliberately not tombstoned — a high-volume feed would churn the 20k cap on every run
      // for items the user never saw.
      for (const art of mergedForFeed) {
        if (retainedIds.has(art.id) || !existingById.has(art.id)) continue;
        retentionEvictions.push(art);
      }

      // Only bodies of articles that survive retention are worth carrying: merging first and
      // filtering afterwards used to pull in every item the feed ever returned.
      //
      // A body the run-level budget refuses must also *lose its fingerprint*. The row keeps
      // `prev.bodyKey` otherwise, and a `bodyKey` that matches is how the merge says "the cached
      // body is current" — so the reader would show the old text while the row claimed a cache
      // that no longer describes it. `buildPayload` in storage.js deletes the key in exactly this
      // situation; this loop was the one place that did not.
      for (const art of mergedForFeed) {
        if (bodyChars >= MAX_REFRESH_BODY_CHARS) break;
        const html = pendingBodies[art.id];
        if (!html || !retainedIds.has(art.id)) continue;
        candidateBodies[art.id] = html;
        bodyChars += html.length;
        bodiesKept.add(art.id);
      }
      for (const art of mergedForFeed) {
        if (!pendingBodies[art.id] || bodiesKept.has(art.id)) continue;
        // The new body was dropped by the budget: degrade honestly to the excerpt so the next run
        // re-fetches it, instead of serving stale text behind a fresh-looking fingerprint.
        if (art.bodyKey) {
          delete art.bodyKey;
          articlesMutated = true;
        }
      }

      // Count "new" only for articles that are actually kept. A feed publishing more items
      // than `maxArticlesPerFeed` would otherwise report the same overflow as new on every
      // single refresh, and announce it in a notification that adds nothing.
      //
      // The count is finalised *after* the write, not here: quota recovery can drop rows this
      // very save was carrying, and reporting "20 new articles" for rows it then deleted (and
      // tombstoned, so they can never come back) is a lie in both the toast and the desktop
      // notification. Collecting the objects keeps that decision next to the save.
      for (const art of retained) {
        if (newIds.has(art.id)) newArticlesKept.push(art);
      }

      finalArticles.push(...retained);
    }

    const activeFeedIds = new Set(finalFeeds.map((f) => f.id));
    for (const art of freshState.articles) {
      // A pinned article outlives its subscription (the reader labels it "unsubscribed").
      if (!activeFeedIds.has(art.feedId) && isPinnedArticle(art)) {
        finalArticles.push(art);
      }
    }

    // Age-based cleanup rides along with the last write of the run instead of paying for a
    // second full-array write of its own.
    let expiredArticles = null;
    if (final && pruneDays > 0) {
      const { kept, expired } = partitionExpiredArticles(finalArticles, pruneDays, pruneNow);
      if (expired.length > 0) {
        expiredArticles = expired;
        finalArticles.length = 0;
        finalArticles.push(...kept);
        articlesMutated = true;
      }
    }

    // Recorded before the write: a tombstone for an article that is still stored is harmless
    // (the next merge simply drops it), while a deletion without one comes straight back.
    // Both are machine-generated: they stand for "this fell out of a window", not for a
    // decision the user made, so they are recorded at low priority and the cap discards them
    // before it would ever discard a tombstone that protects a deliberate deletion.
    if (expiredArticles) await addArticleGraves(expiredArticles, { lowPriority: true });
    // Same rule for the rows retention evicted while merging this batch.
    if (retentionEvictions.length > 0) {
      await addArticleGraves(retentionEvictions, { lowPriority: true });
    }

    // A non-deferred save pays for the orphan sweep, the storage-budget pass and the badge as
    // part of its own write; a deferred one does not. `maintained` reports which happened, so
    // the caller can tell a batch that already paid from one that skipped — the previous
    // `articlesMutated`/`feedsMutated` split meant a final batch that only rewrote feed rows
    // (a steady-state all-304 refresh) silently skipped all three.
    let maintained = false;
    if (articlesMutated) {
      finalArticles.sort((a, b) => (b.publishedAt || 0) - (a.publishedAt || 0));
      const saved = await saveFeedsAndArticles(
        finalFeeds,
        finalArticles,
        candidateBodies,
        final,
        freshState.filterRules,
        { deferMaintenance: !final }
      );
      // `saveFeedsAndArticles` returns what it actually persisted, which is fewer rows than it
      // was handed whenever a quota-recovery stage had to drop some.
      // Only worth building the id set when a recovery stage actually dropped rows: on the
      // normal path `saved` is the same array that was handed in.
      const savedIds = saved.length < finalArticles.length
        ? new Set(saved.map((a) => a.id))
        : null;
      for (const art of newArticlesKept) {
        if (savedIds && !savedIds.has(art.id)) continue;
        newCount += 1;
        newByFeed.set(art.feedId, (newByFeed.get(art.feedId) || 0) + 1);
        if (!art.read && !isArticleHidden(art, compiledRules)) {
          visibleNewCount += 1;
          visibleNewByFeed.set(art.feedId, (visibleNewByFeed.get(art.feedId) || 0) + 1);
        }
      }
      maintained = final;
    } else if (feedsMutated) {
      await saveFeedsOnly(finalFeeds);
      // `newArticlesKept` is filled from `newIds`, and every `newIds` insert also sets
      // `articlesMutated` — so by the time control reaches here the array is always empty. The
      // two loops that used to sit in this branch and in the `else` below could never run; they
      // were removed rather than left as a false impression that some articles are counted
      // without being stored.
    }

    return { totalNew: newCount, visibleNewCount, maintained, newByFeed, visibleNewByFeed };
  });
}

async function refreshFeedsJob(targetFeedId = null, isBackground = false, options = {}) {
  const initialState = await getStorageState();
  setLanguage(initialState.settings.lang);

  // A revoked host permission makes every fetch reject with the same wording a network outage
  // produces, so the whole list would read "网络连接失败" with no hint that the fix is to
  // re-grant access. Report it as its own condition instead.
  if (!(await hasFeedAccess(initialState.feeds))) {
    return {
      // `ok: false` so the reply cannot be read as a partial failure. `refreshSummary()` only
      // prints `errors[0]` when *every* feed failed, so with two or more subscriptions this
      // answer rendered as "刷新完成，新增 0 篇（1 个源失败）" — the actionable "re-grant access"
      // sentence only appeared on a one-feed install. The handler spreads this over its own
      // `ok: true`, so the flag wins.
      ok: false,
      error: 'NO_HOST_ACCESS',
      newCount: 0,
      visibleNewCount: 0,
      errors: [{ feedId: '', title: '', error: 'NO_HOST_ACCESS' }],
      skipped: 0,
      cooling: 0,
      notifyEnabled: false,
      fetchedIds: [],
    };
  }

  // An OPML import adds up to `MAX_FEEDS` subscriptions at once. Refreshing them one at a time
  // bypassed every bound the batch pipeline exists for: 30 imported feeds opened 30 sockets,
  // held 30 parsed payloads in the worker, and rewrote the whole store once per feed. A set of
  // ids therefore goes through the same batched, concurrency-limited path as a whole-list run.
  const onlyIds = Array.isArray(options.onlyFeedIds) && options.onlyFeedIds.length > 0
    ? new Set(options.onlyFeedIds)
    : null;

  // Stalest first, minus feeds that are backing off after repeated failures.
  const { due, cooling } = selectFeedsForRefresh(initialState.feeds, {
    targetFeedId,
    cooldownMs: cooldownMsFor(initialState.settings.refreshInterval),
    // A manual "refresh all" outranks the failure back-off; only the scheduled run backs off.
    userInitiated: !isBackground,
  });
  // Newly imported feeds are exempt from the back-off (they have never failed) and keep their
  // import order rather than being sorted stalest-first, which is all zero anyway.
  const targetFeeds = onlyIds
    ? initialState.feeds.filter((feed) => onlyIds.has(feed.id))
    : due;

  if (targetFeeds.length === 0) {
    return { newCount: 0, errors: [], skipped: 0, cooling, fetchedIds: [] };
  }

  const bodyLimit = Number(initialState.settings.maxArticlesPerFeed) || DEFAULT_MAX_ARTICLES_PER_FEED;
  const articleCountByFeed = new Map();
  // Rows that claim no cached body. See `hasBodyless` in `fetchFeedBatch`.
  //
  // Only a row that *should* have one counts. An item that declares no content at all (an RSS
  // `<item>` with no `<description>`, a JSON Feed entry with neither `content_html` nor
  // `content_text`) has no excerpt either, and it can never acquire a `bodyKey` — so counting it
  // left `hasBodyless` true for ever and that feed was re-downloaded and re-parsed in full on
  // every run, while its stored ETag was never sent. A row with an excerpt and no `bodyKey` is
  // the real case: a body the per-save budget refused, which the next full parse can supply.
  //
  // Two more shapes look identical to that "the per-save budget refused it" row and are *not*
  // missing a body a re-download could supply. Counting either one keeps `hasBodyless` true for
  // ever and turns the conditional-request fast path off for that feed permanently:
  //
  //  1. **A body the global budget pass evicted** (`wasBodyEvicted`). `trimBodyStorage()` deletes
  //     bodies — and clears `bodyKey` — once the store passes 160 MB, i.e. only while it is over
  //     budget. Re-downloading such a row puts the store back over target, so the very next trim
  //     evicts the same body again: "missing body → full download → budget evicts → missing body"
  //     fed itself. Measured on 100 feeds × 50 rows × 12 000 CJK characters (≈180 MB, just past
  //     the target): 15 of 100 feeds re-downloaded in full on round 30, 27 MB per round, with
  //     `bodyless` oscillating between 400 and 900 and never reaching zero; an extreme library
  //     settled at ~290 MB per round (3 183 MB over 10 rounds). A row the *per-save* budget
  //     refused is deliberately not in that set — there is room for it, and one full parse
  //     converges (README: "正文被单次写入预算拒收后，必须能再回来").
  //  2. **A retained row that sits outside the body window.** `compactParsedItems()` keeps the
  //     body of the newest `bodyLimit` *parsed* items only, while retention keeps pinned rows plus
  //     the newest `maxPerFeed` of the rest — and pinned rows do not compete for that second
  //     budget, so they hold the front of the window and push non-pinned rows past it. Neither
  //     kind can ever get its body back, however many times the feed is downloaded.
  //
  //     The exclusion used to cover only pinned rows, which left the non-pinned half of the same
  //     shape in place: with the factory default `maxArticlesPerFeed = 50`, one feed of 200 items
  //     with the newest 12 starred kept 62 rows, the 12 pushed past the window stayed bodyless,
  //     `hasBodyless` stayed true for ever — and the feed was re-downloaded in full (432 KB) on
  //     every single round with `newCount` stuck at 0. It is the same permanent loop, one row kind
  //     over, so the criterion is on the *rank*, not on how the row got retained.
  //
  //     The rank test is per feed and newest-first, the same order `compactParsedItems()` sorts by.
  //     Ranking the *stored* rows is a lower bound on the item's rank in the parsed list (anything
  //     newer that retention dropped ranks above it), so "stored rank ≥ bodyLimit" implies "parsed
  //     rank ≥ bodyLimit" — the exclusion can never hide a body that a download would have kept.
  //     The rank is the count of *strictly newer* rows rather than an array index, so two rows
  //     sharing a timestamp cannot be ordered differently here than in the parsed list (a stable
  //     sort preserves input order, and the stored array's order is not the feed's).
  const rankNeeded = new Set();
  for (const a of initialState.articles) {
    if (!a.bodyKey && a.excerpt && !wasBodyEvicted(a.id)) rankNeeded.add(a.feedId);
  }
  const rankInFeed = new Map();
  if (rankNeeded.size > 0) {
    const byFeed = new Map();
    for (const a of initialState.articles) {
      if (!rankNeeded.has(a.feedId)) continue;
      let list = byFeed.get(a.feedId);
      if (!list) {
        list = [];
        byFeed.set(a.feedId, list);
      }
      list.push(a);
    }
    for (const list of byFeed.values()) {
      list.sort((x, y) => (y.publishedAt || 0) - (x.publishedAt || 0));
      let groupStart = 0;
      for (let i = 0; i < list.length; i += 1) {
        if (i > 0 && (list[i].publishedAt || 0) !== (list[i - 1].publishedAt || 0)) groupStart = i;
        rankInFeed.set(list[i].id, groupStart);
      }
    }
  }
  const bodylessByFeed = new Map();
  for (const a of initialState.articles) {
    articleCountByFeed.set(a.feedId, (articleCountByFeed.get(a.feedId) || 0) + 1);
    if (a.bodyKey || !a.excerpt) continue;
    if (wasBodyEvicted(a.id)) continue;
    // Outside the body window: no download can ever give this row its body, so it must not
    // demand one. Not gated on `isPinnedArticle` — see the comment above on why the non-pinned
    // half of the same shape was the actual permanent loop.
    if ((rankInFeed.get(a.id) ?? 0) >= bodyLimit) continue;
    bodylessByFeed.set(a.feedId, (bodylessByFeed.get(a.feedId) || 0) + 1);
  }

  const errors = [];
  const deadline = Date.now() + MAX_REFRESH_MS;
  // `force` skips the conditional-request headers for an explicit single-feed refresh: the
  // caller wants fresh metadata (a cleared custom title, say), and a `304 Not Modified`
  // answers with no feed body at all.
  const context = { deadline, bodyLimit, articleCountByFeed, bodylessByFeed, errors, force: options.force === true };

  let cursor = 0;
  let processed = 0;
  let totalNew = 0;
  let notifyCount = 0;
  // Whether the batch this run *ended* on paid for the housekeeping itself.
  //
  // The previous bookkeeping was sticky in the wrong direction: every non-final batch set a
  // `deferredMaintenance` flag and nothing ever cleared it, so a run that committed two batches
  // paid for the orphan sweep and the budget pass three times over — the flag demanded a trailing
  // pass even though the final batch's own save had just done exactly that work. Measured on a
  // 100-feed store: one batch = 2 whole-store sweeps, two batches = 5 (the orphan sweep and the
  // budget pass each ran twice for the same rows).
  //
  // Only the last merged batch decides. A non-final batch skipping maintenance is *expected*, not
  // a debt: it wrote with `deferMaintenance` on purpose, and every merge rebuilds the full article
  // array, so the batch after it covers the same rows. The debt exists for exactly one situation —
  // the run ended on a batch that did not pay:
  //  - the time budget cut the run short, so the last batch processed was not `final` and wrote
  //    deferred;
  //  - the last batch was `final` but only rewrote feed rows (a steady-state all-304 refresh sets
  //    `lastFetched`, which is a feeds-only save and runs no sweep) or wrote nothing at all.
  let maintenancePaid = false;
  // Per-feed split of the run's counts, so a single-feed caller that rides along can be answered
  // with its own feed's numbers instead of the whole library's.
  const newByFeed = new Map();
  const visibleNewByFeed = new Map();
  // Which subscriptions this run actually fetched. A single-feed refresh that arrives while a
  // whole-list run is in flight rides along with it, and that is only correct when this run
  // really covers the feed — a scheduled run skips feeds in back-off and can be cut short by the
  // time budget before reaching them, so "a full refresh is running" is not the same as "your
  // feed was refreshed".
  const fetchedIds = [];

  // Fetch and merge in bounded batches: each batch's parsed payload (bodies included) is
  // released as soon as it is written, instead of every feed's payload being held until the
  // whole run finishes. A run cut short keeps the batches it already committed.
  while (cursor < targetFeeds.length) {
    if (processed > 0 && Date.now() > deadline) break;
    const { results, nextIndex } = await fetchFeedBatch(targetFeeds, cursor, context);
    // No `results.size === 0` guard: `fetchFeedBatch` always claims at least one feed (the worker
    // count is >= 1 and a worker's first iteration cannot break), so the branch could never fire
    // and read as a real exit path. If it ever did become reachable, an empty batch would mean the
    // batch loop made no progress, and silently breaking would hide that.
    if (results.size === 0) throw new Error('empty refresh batch');
    for (const id of results.keys()) fetchedIds.push(id);
    cursor = nextIndex;
    processed += results.size;
    const final = cursor >= targetFeeds.length;
    const merged = await mergeFeedResults(results, { final });
    totalNew += merged.totalNew;
    notifyCount += merged.visibleNewCount;
    for (const [feedId, n] of merged.newByFeed || []) {
      newByFeed.set(feedId, (newByFeed.get(feedId) || 0) + n);
    }
    for (const [feedId, n] of merged.visibleNewByFeed || []) {
      visibleNewByFeed.set(feedId, (visibleNewByFeed.get(feedId) || 0) + n);
    }
    // Assigned, never accumulated: whatever the last batch did is the answer for the run.
    maintenancePaid = merged.maintained;
  }

  // One trailing pass, and only when the batch this run ended on did not pay for it.
  //
  // This is the "the run ended on a batch that wrote deferred" case, which includes a run the
  // time budget cut short (its last batch was not `final`). The badge (and the deferred orphan
  // sweep) has to be recomputed here or it keeps a stale count.
  if (!maintenancePaid) {
    try {
      // `maintainStorage()` re-reads the article list inside its own queued job: passing a
      // snapshot taken here let a concurrent mutation (a per-feed refresh, an add, an import)
      // write a body that this sweep then deleted as an orphan, and painted a badge from rows
      // the store no longer had.
      const maintained = await maintainStorage();
      // Reuse *both* values `maintainStorage` already read. Passing only the rows still cost a
      // full `getStorageState()` inside `updateUnreadBadge` (it re-reads everything when either
      // argument is missing), which measured as 2 extra whole-store reads per idle refresh.
      await updateUnreadBadge(maintained.articles || undefined, maintained.filterRules || undefined);
    } catch (_) {
      // Housekeeping is best-effort; the next run tries again.
    }
  }

  if (isBackground) {
    await notifyNewArticles(notifyCount, initialState.settings.notifyNew);
  }

  return {
    newCount: totalNew,
    // New articles the user can actually see (not hidden, not auto-marked read): the toast
    // uses the difference to explain "2 new" on an unchanged list.
    visibleNewCount: notifyCount,
    errors,
    skipped: targetFeeds.length - processed,
    cooling,
    notifyEnabled: Boolean(initialState.settings.notifyNew),
    // Consumed by `refreshFeeds()` to decide whether a concurrent single-feed refresh can ride
    // along with this run or has to start its own — and, when it does, to answer with that
    // feed's own counts and errors instead of the run's.
    fetchedIds,
    newByFeed,
    visibleNewByFeed,
    errorsByFeed: new Map(errors.map((e) => [e.feedId, e])),
  };
}

/**
 * Desktop notification for a background run that produced visible new articles.
 * A stable id replaces the previous banner instead of stacking one per refresh.
 */
async function notifyNewArticles(count, enabled) {
  if (!enabled || !(count > 0)) return;
  try {
    await extApi.notifications.create(NOTIFICATION_ID, {
      type: 'basic',
      iconUrl: extApi.runtime.getURL('icons/icon128.png'),
      title: t('newArticlesNotifTitle'),
      message: t('newArticlesNotifBody', { count }),
    });
  } catch (_) {
    // Ignore notification permission errors
  }
}

// In-flight single-feed refreshes, so two tabs (or an icon click racing a menu action)
// cannot fetch — and merge — the same feed twice at the same time.
const activeFeedRefreshes = new Map();

function refreshFeeds(targetFeedId = null, isBackground = false, options = {}) {
  const force = options.force === true;
  // A targeted set of ids (an import) is a full-list-shaped job: it uses the batched pipeline
  // and must not be deduped per feed, but it also must not occupy the `activeFullRefresh` slot
  // and swallow a real whole-list run (or be swallowed by one that predates the import).
  //
  // The length check matters: `[]` is truthy, and without it an empty id list would take this
  // branch and then fall through to `due` inside the job — silently turning "refresh nothing"
  // into a full refresh.
  const onlyFeedIds = Array.isArray(options.onlyFeedIds) && options.onlyFeedIds.length > 0
    ? options.onlyFeedIds
    : null;
  if (onlyFeedIds) {
    return runRefreshFeeds(null, isBackground, { onlyFeedIds });
  }
  if (targetFeedId && !force) {
    const running = activeFeedRefreshes.get(targetFeedId);
    if (running) return running;
    // A whole-list run may already cover this feed, so starting a second job would download the
    // same URL twice and have the two merges race for the same rows (the loser reports
    // `newCount: 0` and rewrites the store for one feed). Ride along — but only when that run
    // really fetched this feed: a *scheduled* run skips feeds that are backing off after
    // repeated failures, and any run can be cut short by the time budget before it reaches the
    // end of the queue. Joining unconditionally answered the user's ↻ with
    // `{ ok: true, newCount: 0 }` and zero fetches, so the button looked dead and clicking it
    // again never helped — the per-feed path is exactly the one exempt from both limits.
    if (activeFullRefresh) {
      return activeFullRefresh.then((result) => {
        const covered = Array.isArray(result?.fetchedIds)
          && result.fetchedIds.includes(targetFeedId);
        // Projected down to the feed that was asked for.
        //
        // The run's object describes the whole library: `newCount` is every feed's new articles
        // and `errors` is every feed that failed. Handing it back verbatim made a click on one
        // row report another feed's numbers, and — because `refreshSummary(res, 1)` compares the
        // error count against a total of 1 — a failure toast naming a subscription the user
        // never touched whenever some *other* feed in the run had failed, or a "N new articles"
        // count the clicked feed did not contribute to.
        if (covered) {
          const only = (map) => (map instanceof Map ? (map.get(targetFeedId) || 0) : 0);
          const feedError = result?.errorsByFeed instanceof Map
            ? result.errorsByFeed.get(targetFeedId)
            : null;
          return {
            ...result,
            newCount: only(result.newByFeed),
            visibleNewCount: only(result.visibleNewByFeed),
            errors: feedError ? [feedError] : [],
            // A single-feed request is never skipped and is exempt from the back-off.
            skipped: 0,
            cooling: 0,
          };
        }
        // Re-enter `refreshFeeds`, not `runRefreshFeeds`.
        //
        // The fallback used to start the job directly, which skipped the `activeFeedRefreshes`
        // check *and* its registration below — so two clicks on the same ↻ while a whole-list run
        // was in flight (and had not reached that feed) both took this branch and both fetched it:
        // two downloads of one URL, and two merges racing for the same rows, the loser reporting
        // `newCount: 0` and rewriting the store for a single feed. Going back through the front
        // door lets the second caller find the first one's job in the map.
        return refreshFeeds(targetFeedId, isBackground, { force });
      });
    }
  } else if (!targetFeedId && activeFullRefresh) {
    if (!isBackground) return activeFullRefresh;
    // A scheduled run that lands on an in-flight *manual* run still owes its notification;
    // without this it silently inherited `isBackground: false` and never announced anything.
    //
    // A scheduled run that lands on another *scheduled* run owes nothing: that run announces its
    // own `visibleNewCount` at the end of `refreshFeedsJob`, and re-notifying here fired the same
    // banner a second time for the same articles (a stable notification id only replaces a banner
    // that is still on screen — it does not merge two `create()` calls, so both arrived: measured
    // on two overlapping alarm ticks, "本次刷新共获取到 2 篇新文章" appeared twice). Whether the run
    // we ride on announces for itself is exactly what `activeFullRefreshIsBackground` records.
    if (activeFullRefreshIsBackground) return activeFullRefresh;
    return activeFullRefresh.then((result) => {
      const pending = notifyNewArticles(result?.visibleNewCount, result?.notifyEnabled);
      return pending.then(() => result);
    });
  }

  const job = runRefreshFeeds(targetFeedId, isBackground, { force });
  if (!targetFeedId) {
    activeFullRefreshIsBackground = isBackground;
    activeFullRefresh = job.finally(() => {
      activeFullRefresh = null;
      activeFullRefreshIsBackground = false;
    });
    return activeFullRefresh;
  }
  // A forced refresh deliberately bypasses the de-duplication above, so it must not claim
  // the slot (its early cleanup would drop the entry of the run it overtook).
  if (force) return job;
  const tracked = job.finally(() => {
    activeFeedRefreshes.delete(targetFeedId);
  });
  activeFeedRefreshes.set(targetFeedId, tracked);
  return tracked;
}

async function importFeedList(entries) {
  const result = await enqueueStateMutation(async () => {
    const state = await getStorageState();
    const existingUrls = new Set();
    for (const feed of state.feeds) {
      const url = feedDedupeKey(feed.url);
      if (url) existingUrls.add(url);
      const idBase = feedDedupeKey(feed.idBase);
      if (idBase) existingUrls.add(idBase);
    }
    let count = 0;
    let limitSkipped = 0;
    // Entries that were valid but already subscribed. Counted separately so the UI can tell
    // "this file had nothing in it" apart from "you already have all of these" — the reply used
    // to be `added: 0` for both, and re-importing your own OPML was reported as an empty file.
    let skippedDuplicates = 0;
    // Entries whose address cannot be fetched at all (credentials, a non-http scheme, an
    // unusable host). Reported as a separate count rather than folded into `skippedDuplicates`:
    // the UI's sentence for duplicates is "你的订阅已经都在列表里了", which would be a lie for an
    // address that was never stored, and `importResultMessage` renders `skippedDuplicates` only
    // when `added` is 0 — an import that added nine feeds and dropped one credentialed one would
    // say nothing at all. Kept out of `limitSkipped` too: that count is tied to the "truncated
    // at the cap" sentence.
    let invalidSkipped = 0;
    // Ids of the subscriptions this import created, so they can be fetched individually.
    const addedFeedIds = [];

    for (const entry of entries) {
      // An OPML file is user-supplied: a hole in the outline list (`null` where an object was
      // expected) used to throw on `entry.url` and abort the whole import — every feed after
      // the bad row was lost, and the UI showed a raw "Cannot read properties of null" string.
      if (!entry || typeof entry !== 'object') continue;
      // …and the same holds for the *type* of the two string fields.
      //
      // `normalizeFeedUrl()` and `httpSiteUrl()` both do `String(raw ?? '')`, which throws
      // `TypeError: Cannot convert object to primitive value` for an object whose `toString` is
      // not callable (`{toString: 1}` — a shape a hand-edited or generated file can carry). The
      // throw escaped the loop, so *every* entry — the valid ones before it and after it — was
      // lost and the reply carried a raw engine message. The shipped OPML parser only ever
      // produces strings, so this is defence in depth, but the cost when a caller gets it wrong
      // is the whole import.
      if (typeof entry.url !== 'string') continue;
      // `normalizeFeedInputUrl`, not `normalizeFeedUrl`.
      //
      // `normalizeFeedUrl` only canonicalises; `normalizeFeedInputUrl` runs the address through
      // `requireFetchableHttpUrl`, which is the gate `addFeedOnce()` uses. The difference is not
      // cosmetic — it is the difference between `ADD_FEED` and `IMPORT_FEEDS` answering the same
      // way about the same string. `https://alice:hunter2@feed.example/rss` passes every scheme
      // check but Fetch refuses to build a Request from a URL carrying credentials, so the
      // subscription was stored and persisted, then failed on every fetch with a `TypeError`
      // whose message *contains the password*; that message became `lastError` and
      // `describeFeedError()` has no mapping for it, so the raw text — password and all — was
      // rendered on the subscription's row. The same address typed into the add box correctly
      // returned `INVALID_URL`. Rejecting it here turns a silent, leaking, unfetchable row into
      // the ordinary "skipped" answer.
      //
      // The prefix handling that comes with it is *not* what this path wants, though, so the
      // "did the caller declare a scheme" test is made against the raw string first (below).
      const raw = entry.url.trim();
      const declared = /^(?:https?:\/\/|feed:|itpc:|pcast:)/i.test(raw);
      const cleanUrl = normalizeFeedInputUrl(raw);
      // Only a *declared* address may be imported — never one this function repaired into shape.
      //
      // `normalizeFeedInputUrl()` repairs a missing scheme (`example.com/feed` → `https://…`),
      // which is right for the add box, where the user is typing. An import is not that: its
      // input is an OPML file's `xmlUrl=` / `url=` attribute, and `parseOpml()` has *already* run
      // exactly this normalisation — it only ever emits absolute http(s) URLs (see the
      // `/^https?:\/\//` test around its `results.push`). Repairing again here can only turn
      // something the parser deliberately dropped into a subscription that can never be fetched.
      // Measured: `not-a-url` used to be rejected (`new URL` threw, the original string came
      // back, the scheme gate refused it); with the repair it became `https://not-a-url`, passed
      // the gate, and was imported as a third subscription — `tests/background.test.mjs` asserts
      // `added === 2` for a file with two real feeds, one duplicate and that one junk row.
      //
      // Rejecting it here rather than teaching `normalizeFeedInputUrl` two modes keeps the repair
      // where it belongs: a caller that *knows* its input is user-typed uses the add path, and a
      // caller that knows its input is a document uses this one. `feed:`/`itpc:`/`pcast:` still
      // count as declared because podcast directories export those spellings, and the OPML parser
      // rewrites them for the same reason.
      if (!declared || !cleanUrl || !/^https?:\/\//i.test(cleanUrl)) {
        // A credentialed address, a `feed:` prefix that still yielded nothing, a non-http scheme
        // (`ftp:`), or something that is not a URL at all: this entry can never become a
        // subscription.
        invalidSkipped += 1;
        continue;
      }
      // One key per address: `/rss` and `/rss/` are the same subscription here as they already
      // are in the OPML parser, so a file that lists both imports once.
      const dedupeKey = feedDedupeKey(cleanUrl);
      if (!dedupeKey) continue;
      if (existingUrls.has(dedupeKey)) {
        skippedDuplicates += 1;
        continue;
      }
      // A 5 MB OPML can hold tens of thousands of outlines; stop at the cap and report it.
      if (state.feeds.length >= MAX_FEEDS) {
        limitSkipped += 1;
        continue;
      }
      existingUrls.add(dedupeKey);

      const newFeedId = uniqueFeedId(cleanUrl, state.feeds);
      addedFeedIds.push(newFeedId);
      // The item-id salt our own export records, when the file carries one.
      //
      // `cleanUrl` is the address the file declares, which is the *post-redirect* one for any
      // feed that ever moved — and `buildItemId()` hashes `${idBase}::${key}`, so salting with it
      // re-keyed every article of such a feed on re-import. Unsubscribing keeps the pinned
      // (starred) rows, so the visible result was a starred copy of an article sitting beside a
      // fresh unread duplicate of itself, plus a badge that counted both. Our own `generateOpml`
      // writes the original salt back as `luminaIdBase`, and `parseOpml` hands it over as
      // `entry.idBase`.
      //
      // Gated with `httpSiteUrl` rather than `normalizeFeedInputUrl`: this value is an identity,
      // not an address, and it must round-trip character for character — the repair and
      // canonicalisation `normalizeFeedInputUrl` performs (`feed:` prefixes, a missing scheme) are
      // precisely what would change the salt. A file from another reader carries no such
      // attribute, `parseOpml` reports `''`, and the salt stays `cleanUrl` — byte for byte the
      // behaviour every existing import has.
      const declaredIdBase = typeof entry.idBase === 'string' ? httpSiteUrl(entry.idBase) : '';
      state.feeds.push({
        id: newFeedId,
        url: cleanUrl,
        // Salt for item ids; pinned now so a later redirect cannot re-key the articles.
        idBase: declaredIdBase || cleanUrl,
        title: clampFeedText(textOrEmpty(entry.title) || cleanUrl, MAX_FEED_TITLE_CHARS),
        // A title the file explicitly marked as *the feed's own* stays unpinned, so a
        // round trip through our own OPML export cannot freeze every subscription's name.
        customTitle: entry.customTitle === false
          ? false
          : Boolean(textOrEmpty(entry.title)),
        // Gated like every other ingestion point (parser, OPML): this value becomes the base
        // every relative link in the body resolves against, so it must be http(s).
        // Same gate, and the same "not a string means no value" rule.
        siteUrl: typeof entry.siteUrl === 'string' ? httpSiteUrl(entry.siteUrl) : '',
        folder: clampFeedText(textOrEmpty(entry.folder), MAX_FEED_FOLDER_CHARS),
        icon: getFaviconUrl(entry.siteUrl, cleanUrl, ''),
        etag: '',
        lastModified: '',
        lastFetched: 0,
        lastError: '',
        failCount: 0,
      });
      count += 1;
    }

    if (count > 0) {
      await saveFeedsOnly(state.feeds);
    }
    return { added: count, limitSkipped, skippedDuplicates, invalidSkipped, addedFeedIds };
  });

  // Refresh the *imported* feeds, not the whole list.
  //
  // A whole-list run dedupes into `activeFullRefresh` and hands back the job that is already
  // running — but that job snapshotted its feed list before this import committed, so it can
  // never include the new subscriptions, and nothing re-runs afterwards. In manual mode
  // (`refreshInterval: 0`) they then stayed empty until the user refreshed by hand.
  //
  // One batched job for all of them, not one job per feed: the per-feed path skips
  // `fetchFeedBatch`, so importing a 100-feed OPML opened 100 concurrent requests, held every
  // parsed payload in the worker at once, and rewrote the whole store 100 times.
  const addedIds = result.addedFeedIds || [];
  if (addedIds.length > 0) {
    refreshFeeds(null, false, { onlyFeedIds: addedIds }).catch(() => {});
  }
  return {
    added: result.added,
    limitSkipped: result.limitSkipped,
    // Passed through so the UI can tell "the file was empty" from "you already have all of
    // these": both used to arrive as `added: 0` and were reported as an empty file.
    skippedDuplicates: result.skippedDuplicates,
    // Entries dropped because their address can never be fetched (see the gate in the loop).
    // A new field on the reply is backward-compatible: `importResultMessage` ignores keys it
    // does not know, and the two counts it does read keep their meaning exactly.
    invalidSkipped: result.invalidSkipped,
    max: MAX_FEEDS,
  };
}

/** Drop articles older than `days`; shared by the settings switch and the boot sweep. */
function pruneArticlesNow(days) {
  const windowDays = Number(days) || 0;
  if (windowDays <= 0) return Promise.resolve({ removed: 0 });
  return enqueueStateMutation(async () => {
    const state = await getStorageState();
    const { kept, expired } = partitionExpiredArticles(state.articles, windowDays);
    if (expired.length === 0) return { removed: 0 };
    await addArticleGraves(expired, { lowPriority: true });
    await saveFeedsAndArticles(state.feeds, kept, null, true, state.filterRules);
    return { removed: expired.length };
  });
}

/**
 * Apply the per-feed retention limit to the articles that are already stored.
 * Mirrors what a refresh does when it merges a feed, so lowering the limit in the settings
 * panel takes effect immediately instead of after the next scheduled refresh.
 */
function applyRetentionNow(maxPerFeed) {
  return enqueueStateMutation(async () => {
    const state = await getStorageState();
    const trimmed = trimToRetentionLimit(state.articles, maxPerFeed);
    if (trimmed.removed === 0) return { removed: 0 };
    // Retention used to be the only removal path that left no tombstone, so raising the limit
    // again (or a feed that simply keeps publishing) re-ingested the dropped items as brand-new
    // unread articles: the unread badge jumped and the next background run announced "N new
    // articles" for posts the user had already read. Every other path already does this.
    await addArticleGraves(trimmed.dropped, { lowPriority: true });
    await saveFeedsAndArticles(state.feeds, trimmed.kept, null, true, state.filterRules);
    return { removed: trimmed.removed };
  });
}

function setArticleFlags({ articleId, read, starred, filterExempt }) {
  return enqueueStateMutation(async () => {
    const { articles, filterRules } = await getArticlesOnly();
    const art = articles.find((a) => a.id === articleId);
    // `found` is what lets a caller tell the two `changed: false` cases apart. The store
    // already holding the requested value is a *successful* no-op (another tab, or a refresh,
    // got there first); the article being gone is not. Reporting both as one flag made the
    // reader roll its star back and toast an error for a write that had in fact taken effect.
    if (!art) return { changed: false, found: false };
    let changed = false;
    if (typeof read === 'boolean' && art.read !== read) {
      art.read = read;
      changed = true;
    }
    if (typeof starred === 'boolean' && art.starred !== starred) {
      art.starred = starred;
      changed = true;
    }
    // "Keep this article" survives every rule, including the built-in pack.
    if (typeof filterExempt === 'boolean' && Boolean(art.filterExempt) !== filterExempt) {
      // Removed rather than set to `false` so the in-memory shape matches what
      // `hydrateArticle()` hands back on the next read (the filter engine tests for presence).
      if (filterExempt) art.filterExempt = true;
      else delete art.filterExempt;
      changed = true;
    }
    if (changed) {
      await saveArticleFlags(articles, filterRules);
    }
    return { changed, found: true };
  });
}

/**
 * Batch read/unread switch. `read` defaults to true, which is the auto-mark-read and
 * "mark this feed read" path; `read: false` is the undo of those.
 */
function markArticlesRead(articleIds, read = true) {
  return enqueueStateMutation(async () => {
    const idSet = new Set(Array.isArray(articleIds) ? articleIds : []);
    if (idSet.size === 0) return { changed: 0 };
    const wantRead = read !== false;
    const { articles, filterRules } = await getArticlesOnly();
    let changed = 0;
    // How many of the requested ids are actually in the store: `changed: 0` alone cannot tell
    // "already read" (fine) from "those articles are gone" (worth reporting).
    let found = 0;
    for (const a of articles) {
      if (!idSet.has(a.id)) continue;
      found += 1;
      if (a.read !== wantRead) {
        a.read = wantRead;
        changed += 1;
      }
    }
    if (changed > 0) {
      await saveArticleFlags(articles, filterRules);
    }
    return { changed, found };
  });
}

function updateFeedMeta({ feedId, title, folder }) {
  return enqueueStateMutation(async () => {
    const state = await getStorageState();
    const feed = state.feeds.find((f) => f.id === feedId);
    if (!feed) return { updated: false };
    // `(title || '').trim()` threw on a non-string (`title: 5` → ".trim is not a function"),
    // and because the throw escaped the handler it also discarded the perfectly valid `folder`
    // sent alongside it.
    //
    // An absent (or non-string) `title` means "leave the naming alone"; an explicit `''` clears a
    // custom title and hands naming back to the feed. The edit form used to send `''` for a title
    // the user did not touch, which made a folder-only edit silently drop a renamed feed's custom
    // name and force a refresh to fetch the feed's own.
    const nextTitle = typeof title === 'string'
      ? clampFeedText(title.trim(), MAX_FEED_TITLE_CHARS)
      : null;
    // Clearing the custom title hands naming back to the feed itself.
    const resetTitle = nextTitle === '' && Boolean(feed.customTitle);
    // A submit that changes nothing must not write: `saveFeedsOnly` serialises the whole feeds
    // array, and the edit form always sends `folder`, so every "open, look, save" on a 100-feed
    // store rewrote all of it for no reason.
    let changed = false;
    if (nextTitle) {
      if (feed.title !== nextTitle || !feed.customTitle) changed = true;
      feed.title = nextTitle;
      feed.customTitle = true;
    } else if (resetTitle) {
      feed.customTitle = false;
      changed = true;
    }
    // Only a message that actually carries a folder may rewrite it.
    if (typeof folder === 'string') {
      const nextFolder = clampFeedText(folder.trim(), MAX_FEED_FOLDER_CHARS);
      if (feed.folder !== nextFolder) changed = true;
      feed.folder = nextFolder;
    }
    if (!changed) return { updated: false, resetTitle: false };
    await saveFeedsOnly(state.feeds);
    return { updated: true, resetTitle };
  }).then((result) => {
    // The published title is not stored separately, so ask the feed for it instead of
    // leaving the erased custom name on screen until the next scheduled refresh.
    if (result?.resetTitle) refreshFeeds(feedId, false, { force: true }).catch(() => {});
    return result;
  });
}

function deleteFeed(feedId) {
  return enqueueStateMutation(async () => {
    const state = await getStorageState();
    // A stale row (double-click on the same 删除, a UI that had not reloaded yet) used to fall
    // through to the unconditional save at the bottom: that serialises the whole article array,
    // rebuilds the flags table and runs the orphan sweep plus the badge pass to delete nothing.
    if (!state.feeds.some((feed) => feed.id === feedId)) {
      return { deleted: false, removedArticles: 0 };
    }
    const nextFeeds = state.feeds.filter((f) => f.id !== feedId);
    const nextArticles = state.articles.filter((a) => a.feedId !== feedId || isPinnedArticle(a));
    // A user rule scoped to the feed has nothing left to scope to.
    const nextRules = state.filterRules.filter((r) => r.feedId !== feedId);
    // A *built-in* rule's feed override outlives the feed otherwise: the edit still carries
    // the dead id, the rule matches nothing, and the panel relabels it "all feeds".
    const builtinEdits = state.settings.builtinRuleEdits;
    // Only the entries this delete actually rewrites are sent.
    //
    // `saveSettings` reconciles `builtinRuleEdits` entry by entry (see `mergeBuiltinRuleEdits`),
    // and posting the *whole* map — with this job's pre-click snapshot for every rule it did not
    // touch — is what made that merge useless: an `UPDATE_SETTINGS` from the reader landing
    // between this job's snapshot and its write was silently reverted by the stale copy. Sending
    // just the changed keys makes the two writes order-independent, exactly like the per-key
    // `builtinRuleState` patch the reader already sends.
    const builtinEditPatch = {};
    let settingsChanged = false;
    if (builtinEdits && typeof builtinEdits === 'object') {
      for (const [ruleId, edit] of Object.entries(builtinEdits)) {
        if (edit && edit.feedId === feedId) {
          builtinEditPatch[ruleId] = { ...edit, feedId: '' };
          settingsChanged = true;
        }
      }
    }

    // The tombstones are cleared *before* the feed is dropped, and in the same queued job.
    // The order matters because MV3 can evict the worker between two writes, and this file
    // ships keep-alives precisely because that happens: the old code wrote the feed removal
    // first and forgot the tombstones second, so an eviction in between left a feed that was
    // gone while its tombstones stayed — re-subscribing then showed an almost empty feed and
    // nothing ever cleared them (the second delete+re-add was the only way out).
    // Unconditional: the early return above already answered "not found", so reaching this line
    // means the row was really there and its tombstones have to go with it.
    //
    // `keep: true` asks for the rows it removed, because the save below can still fail and this
    // is the only place that knows what was there. This single call is the *first* clear; a
    // second call after the save used to follow it, and adding the restore beside that pair
    // instead of replacing it left the first call eating the tombstones before the `keep` call
    // could report them — the restore then had nothing to put back.
    const clearedGraves = await forgetFeedGraves(feedId, { keep: true });
    if (nextRules.length !== state.filterRules.length) {
      await saveFilterRules(nextRules);
    }
    if (settingsChanged) {
      await saveSettings({ builtinRuleEdits: builtinEditPatch });
    }
    // The second clear has to run whether the save succeeded or not, and the failure path has to
    // *put the tombstones back*.
    //
    // `finally` alone would not be enough: a rejected `saveFeedsAndArticles` (quota exhausted past
    // every recovery stage, an IO error, the worker being torn down) used to throw straight past
    // the trailing call, so the *first* clear had already removed the tombstones while the feed and
    // its articles were still stored — the exact half-closed window the double write exists to
    // close, mirrored. The next alarm tick then re-ingested everything the user had cleaned up as
    // brand-new unread articles and announced them: measured with the delete's write failing, the
    // library went 0 rows → 3 unread rows, the badge to 3, and one "本次刷新共获取到 3 篇新文章"
    // notification.
    //
    // So the failure path restores what the first clear removed. That is what makes the two
    // outcomes consistent instead of trading one half-closed window for the other: on success the
    // feed is gone and its tombstones with it (re-subscribing must start from a clean slate, or the
    // user gets an almost empty feed); on failure the feed, its articles *and* the tombstones are
    // all still there — the state before the click, with nothing re-ingested and nothing announced.
    try {
      await saveFeedsAndArticles(nextFeeds, nextArticles, null, true, nextRules);
    } catch (err) {
      // Best effort: if the restore itself fails the store is back to the shape this fix exists to
      // avoid, but the caller still gets the real error rather than a masking one.
      const restored = Object.entries(clearedGraves).map(([id, owner]) => ({ id, feedId: owner }));
      if (restored.length > 0) await addArticleGraves(restored).catch(() => {});
      throw err;
    }
    // Run again, now that the feed is really gone. `forgetFeedGraves` is idempotent and cheap
    // (it writes only when something matched), and the window between the two calls is exactly
    // the one the comment above documents.
    await forgetFeedGraves(feedId);
    return { deleted: true };
  });
}

function clearReadArticles() {
  return enqueueStateMutation(async () => {
    const state = await getStorageState();
    const nextArticles = state.articles.filter((a) => !a.read || isPinnedArticle(a));
    const removed = state.articles.length - nextArticles.length;
    if (removed > 0) {
      // Without tombstones the very next refresh re-downloaded every cleaned article and
      // marked it unread again, which is what "cleaning up" looked like it did nothing.
      await addArticleGraves(state.articles.filter((a) => a.read && !isPinnedArticle(a)));
      await saveFeedsAndArticles(state.feeds, nextArticles, null, true, state.filterRules);
    }
    return { removed };
  });
}

function updateFilterRules({ rules, applyToExisting = false }) {
  return enqueueStateMutation(async () => {
    const nextRules = await saveFilterRules(rules || []);
    const { articles } = await getArticlesOnly();
    let articlesChanged = false;

    if (applyToExisting) {
      const compiled = compileFilterRules(nextRules, await getSettings());
      if (compiled.hasIngestionRules) {
        for (const art of articles) {
          const outcome = applyIngestionRules(art, compiled);
          if (outcome.readChanged || outcome.starredChanged) {
            articlesChanged = true;
          }
        }
      }
    }

    if (articlesChanged) {
      await saveArticleFlags(articles, nextRules);
    } else {
      await updateUnreadBadge(articles, nextRules);
    }

    return { filterRules: nextRules, articlesChanged };
  });
}

/** Re-run the ingestion half (auto-mark-read / auto-star) of the built-in pack. */
function applyBuiltinRulesToExisting(settings) {
  return enqueueStateMutation(async () => {
    const { articles, filterRules } = await getArticlesOnly();
    const compiled = compileFilterRules(filterRules, settings);
    let articlesChanged = false;

    if (compiled.hasIngestionRules) {
      for (const art of articles) {
        const outcome = applyIngestionRules(art, compiled);
        if (outcome.readChanged || outcome.starredChanged) articlesChanged = true;
      }
    }

    if (articlesChanged) {
      await saveArticleFlags(articles, filterRules);
    } else {
      await updateUnreadBadge(articles, filterRules);
    }
    return { articlesChanged };
  });
}

/**
 * Repair settings or filter rules written by an older or corrupted version.
 *
 * Runs inside the mutation queue and re-reads the stored value there: writing the snapshot
 * taken when the worker started would clobber a change that landed in between (the UI had
 * already been told `ok: true`).
 */
function repairStoredSettings() {
  return enqueueStateMutation(async () => {
    const data = await extApi.storage.local.get('settings');
    const settings = sanitizeSettings(data.settings);
    if (JSON.stringify(settings) === JSON.stringify(data.settings)) return settings;
    return saveSettings({});
  });
}

function repairStoredFilterRules() {
  return enqueueStateMutation(async () => {
    const data = await extApi.storage.local.get('filterRules');
    const rules = sanitizeFilterRules(data.filterRules);
    if (JSON.stringify(rules) === JSON.stringify(data.filterRules)) return rules;
    return saveFilterRules(rules);
  });
}

async function initBackground() {
  try {
    const [settings, filterRules] = await Promise.all([
      repairStoredSettings(),
      repairStoredFilterRules(),
    ]);
    // Re-read the interval instead of using the boot snapshot.
    //
    // `configureAlarm` is careful to treat the stored alarm as the source of truth, but the
    // *period* it applies came from a snapshot taken before two queued reads. An
    // `UPDATE_SETTINGS` landing in that window was written to the store and then silently
    // undone on the alarm side: the settings panel read "every 60 minutes" while the worker kept
    // firing every 30, until the next boot or the next interval change. One single-key read
    // closes it, and this runs only on install/startup.
    const live = await getSettings();
    await configureAlarm(live.refreshInterval);
    await applyClickAction(settings.clickAction);
    // Body sweep and badge run against a fresh read taken *inside* the storage write queue.
    //
    // `trimBodyStorage` rewrites the article array, so it must not run against a snapshot
    // taken outside the queue: a queued `saveFeedsAndArticles` could interleave and have its
    // rows (or a just-written `bodyKey`) clobbered by this pass's older list. `maintainStorage()`
    // re-reads inside its own queued job and hands both the rows and the rules back, so the
    // badge needs no further read either.
    //
    // Note this is the *write* queue, not the mutation queue: the two are separate, and a
    // mutation job holds its lock across an `await` (tombstone writes). That window is narrow and
    // only matters on an over-budget store, but it is a real interleaving — the comment here used
    // to claim the stronger guarantee.
    const maintained = await maintainStorage();
    await enqueueStateMutation(async () => {
      // `settings` is handed over explicitly: the repair above may have validated the stored
      // object without writing it, and a badge computed from defaults would count articles
      // the user's built-in pack hides.
      await updateUnreadBadge(
        maintained.articles || undefined,
        maintained.filterRules || filterRules,
        settings
      );
    });
    if (settings.autoPruneDays > 0) {
      await pruneArticlesNow(settings.autoPruneDays).catch(() => {});
    }
  } catch (_) {
    // Prevent unhandled rejection during worker bootstrap
  }
}

// `onInstalled` and `onStartup` can both fire for the same wake-up; coalescing keeps the
// bootstrap (settings repair, body sweep, badge) from running twice over the same store.
let bootstrap = null;
function ensureInitialised() {
  if (!bootstrap) {
    bootstrap = initBackground().finally(() => {
      bootstrap = null;
    });
  }
  return bootstrap;
}

extApi.runtime.onInstalled.addListener(() => {
  ensureInitialised().catch(() => {});
});
extApi.runtime.onStartup?.addListener(() => {
  ensureInitialised().catch(() => {});
});

extApi.alarms.onAlarm.addListener((alarm) => {
  if (alarm?.name === ALARM_NAME) {
    refreshFeeds(null, true).catch(() => {});
  }
});

extApi.notifications?.onClicked?.addListener(() => {
  // The banner is a one-shot: a browser that parks it in the notification centre would
  // otherwise keep a stale "3 new articles" entry around after the user acted on it.
  try {
    const cleared = extApi.notifications.clear?.(NOTIFICATION_ID);
    if (cleared && typeof cleared.catch === 'function') cleared.catch(() => {});
  } catch (_) {
    // Nothing to clear on a runtime without `clear`.
  }
  openReaderPage().catch(() => {});
});

// Only fires when no popup is bound, i.e. when the user picked "open full reader".
extApi.action?.onClicked?.addListener(() => {
  openReaderPage().catch(() => {});
});

extApi.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (sender?.id && extApi.runtime?.id && sender.id !== extApi.runtime.id) {
    return false;
  }
  if (!message || message.type === 'SELECT_ARTICLE') {
    return false;
  }

  // The UI may close while a long operation runs; replying on a dead port must not throw.
  const reply = (payload) => {
    try {
      sendResponse(payload);
    } catch (_) {
      // Port already closed - nothing to deliver.
    }
  };

  (async () => {
    try {
      switch (message.type) {
        case 'ADD_FEED': {
          const res = await addFeed(message.payload || {});
          reply({ ok: true, ...res });
          break;
        }
        case 'REFRESH_FEEDS': {
          const res = await refreshFeeds(message.feedId || null, false);
          reply({ ok: true, ...res });
          break;
        }
        case 'IMPORT_FEEDS': {
          // A non-array used to reach the `for…of` inside the importer, which threw
          // "entries is not iterable" straight into the zh UI as the import error text (the
          // same raw-JS leak class the UPDATE_SETTINGS comment below describes). A string is
          // worse than a throw: `'ab'` iterates characters and reports a successful import of
          // zero feeds.
          if (!Array.isArray(message.entries)) {
            reply({ ok: false, error: 'INVALID_ENTRIES' });
            break;
          }
          const res = await importFeedList(message.entries);
          reply({ ok: true, ...res });
          break;
        }
        case 'UPDATE_SETTINGS': {
          // A non-object payload used to reach `'builtinFilters' in patch` and throw
          // "Cannot use 'in' operator…", which the catch-all then handed to the UI as the
          // error text — an internal JS message on screen. Only an object is a settings patch;
          // anything else means "nothing to change", which `saveSettings` already handles.
          const patch = message.settings && typeof message.settings === 'object' ? message.settings : {};
          const next = await saveSettings(patch);
          await configureAlarm(next.refreshInterval);
          await applyClickAction(next.clickAction);
          // Turning a built-in auto-mark-read/star rule back on must also affect articles
          // that are already stored, exactly like toggling a user rule does.
          let articlesChanged = false;
          if ('builtinRuleState' in patch || 'builtinRuleEdits' in patch) {
            articlesChanged = Boolean((await applyBuiltinRulesToExisting(next))?.articlesChanged);
          }
          // Shortening (or first enabling) the window should take effect now, not on the next
          // scheduled refresh — a manual-only setup would otherwise never clean anything.
          const pruned = 'autoPruneDays' in patch
            ? (await pruneArticlesNow(next.autoPruneDays))?.removed || 0
            : 0;
          // Same reasoning for the retention limit: a lower cap has to trim now, otherwise
          // "keep 20 per feed" only becomes true after the next successful refresh.
          const trimmed = 'maxArticlesPerFeed' in patch
            ? (await applyRetentionNow(next.maxArticlesPerFeed))?.removed || 0
            : 0;
          reply({ ok: true, settings: next, articlesChanged, pruned, trimmed });
          break;
        }
        case 'SAVE_FILTER_RULES': {
          // A message without `rules` used to be read as "delete every rule".
          //
          // `Array.isArray` alone was not enough: `sanitizeFilterRules` drops rows it cannot
          // use, so `rules: [null]` sanitised to `[]` and the reply said `ok: true` while the
          // user's whole rule set was gone. A payload whose elements are not rule objects is
          // a malformed message, not an instruction to delete everything.
          if (!Array.isArray(message.rules)) {
            reply({ ok: false, error: 'INVALID_RULES' });
            break;
          }
          if (!message.rules.every((rule) => rule && typeof rule === 'object' && !Array.isArray(rule))) {
            reply({ ok: false, error: 'INVALID_RULES' });
            break;
          }
          // Well-*shaped* rows that sanitise away are still a malformed message, not an
          // instruction to delete every rule.
          //
          // `sanitizeFilterRules` drops a row without a usable pattern, so `rules: [{foo: 1}]`
          // passed the shape check above, sanitised to `[]`, was written, and the reply said
          // `ok: true` — the user's whole rule set gone. This is the same hole the shape check
          // closed for `rules: [null]`; a payload that carries rows but yields none is that
          // hole one level down. Not reachable from the shipped UI (it refuses an empty pattern
          // and always posts the full array), but the cost when a caller gets it wrong is total.
          if (message.rules.length > 0 && sanitizeFilterRules(message.rules).length === 0) {
            reply({ ok: false, error: 'INVALID_RULES' });
            break;
          }
          const res = await updateFilterRules(message);
          reply({ ok: true, ...res });
          break;
        }
        case 'SET_ARTICLE_FLAGS': {
          const res = await setArticleFlags(message);
          reply({ ok: true, ...res });
          break;
        }
        case 'MARK_ARTICLES_READ': {
          const res = await markArticlesRead(message.articleIds, message.read !== false);
          reply({ ok: true, ...res });
          break;
        }
        case 'UPDATE_FEED': {
          const res = await updateFeedMeta(message);
          reply({ ok: true, ...res });
          break;
        }
        case 'DELETE_FEED': {
          const res = await deleteFeed(message.feedId);
          reply({ ok: true, ...res });
          break;
        }
        case 'CLEAR_READ_ARTICLES': {
          const res = await clearReadArticles();
          reply({ ok: true, ...res });
          break;
        }
        default:
          reply({ ok: false, error: 'Unknown message type' });
      }
    } catch (err) {
      reply({ ok: false, error: err?.message || String(err) });
    }
  })().catch(() => {});
  return true;
});
