/**
 * Background Service Worker (Chromium MV3) / Event Page (Firefox MV3).
 * Features:
 * - Periodic feed refresh via Alarms API (restored on install & startup)
 * - Serialized refresh queue to eliminate concurrent sync races
 * - Atomic read/star state merge so user actions during fetch are never overwritten
 * - Conditional HTTP requests (ETag / Last-Modified -> 304 Not Modified)
 * - Automatic charset detection (UTF-8 / GBK / GB18030 / Big5 / ISO-8859-1)
 * - Automatic HTML <link rel="alternate"> feed discovery when a website URL is pasted
 * - Per-article body storage & automatic orphan pruning
 */
import { extApi, openReaderPage } from './lib/browser-api.js';
import { parseFeed, discoverFeedsFromHtml } from './lib/parser.js';
import { makeExcerpt } from './lib/sanitizer.js';
import { setLanguage, t } from './lib/i18n.js';
import {
  DEFAULT_SETTINGS,
  STARTER_FEEDS,
  getStorageState,
  saveSettings,
  saveFeedsAndArticles,
  updateUnreadBadge,
  makeFeedId,
  getFaviconUrl,
} from './lib/storage.js';

const ALARM_NAME = 'lumina_rss_refresh';
const FETCH_TIMEOUT_MS = 15_000;
const MAX_FEED_BYTES = 5 * 1024 * 1024;
const MAX_CONCURRENCY = 4;

let refreshQueue = Promise.resolve();
let activeFullRefresh = null;

async function configureAlarm(intervalMinutes) {
  await extApi.alarms.clear(ALARM_NAME);
  const mins = Number(intervalMinutes);
  if (Number.isFinite(mins) && mins >= 5) {
    await extApi.alarms.create(ALARM_NAME, { periodInMinutes: mins });
  }
}

/**
 * Decode an ArrayBuffer using HTTP Content-Type charset or XML prolog encoding,
 * falling back to UTF-8. Prevents mojibake on GBK/GB2312/Big5/Shift_JIS feeds.
 */
function decodeResponseBuffer(buf, contentType = '') {
  let charset = '';
  const ctMatch = contentType.match(/charset\s*=\s*["']?([^"';\s]+)/i);
  if (ctMatch) charset = ctMatch[1].trim();

  if (!charset) {
    const headAscii = new TextDecoder('ascii', { fatal: false }).decode(buf.slice(0, 256));
    const xmlEnc = headAscii.match(/<\?xml[^>]+encoding\s*=\s*["']([^"']+)["']/i);
    if (xmlEnc) charset = xmlEnc[1].trim();
  }

  if (charset) {
    try {
      return new TextDecoder(charset).decode(buf);
    } catch (_) {
      // Unsupported charset label -> fall back to UTF-8
    }
  }
  return new TextDecoder('utf-8').decode(buf);
}

async function fetchFeedRaw(url, { etag, lastModified } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const headers = {
      Accept: 'application/rss+xml, application/atom+xml, application/feed+json, application/xml, text/xml;q=0.9, text/html;q=0.5, */*;q=0.4',
    };
    if (etag) headers['If-None-Match'] = etag;
    if (lastModified) headers['If-Modified-Since'] = lastModified;

    const res = await fetch(url, { signal: controller.signal, headers });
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
      throw new Error('Feed too large (>5MB)');
    }
    const buf = await res.arrayBuffer();
    if (buf.byteLength > MAX_FEED_BYTES) {
      throw new Error('Feed too large (>5MB)');
    }
    const text = decodeResponseBuffer(buf, res.headers.get('content-type') || '');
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

async function fetchAndParseFeed(feed, useConditionalHeaders = true) {
  const res = await fetchFeedRaw(
    feed.url,
    useConditionalHeaders ? { etag: feed.etag, lastModified: feed.lastModified } : {}
  );
  if (res.notModified) {
    return {
      notModified: true,
      etag: res.etag,
      lastModified: res.lastModified,
    };
  }
  const parsed = parseFeed(res.text, res.finalUrl || feed.url);
  return {
    notModified: false,
    parsed,
    etag: res.etag,
    lastModified: res.lastModified,
  };
}

async function addFeed({ url, title, folder }) {
  let cleanUrl = (url || '').trim();
  if (!/^https?:\/\//i.test(cleanUrl)) {
    throw new Error('INVALID_URL');
  }
  const initialState = await getStorageState();
  if (initialState.feeds.some((f) => f.url.toLowerCase() === cleanUrl.toLowerCase())) {
    throw new Error('ALREADY_EXISTS');
  }

  let res = await fetchFeedRaw(cleanUrl);
  let parsed;
  try {
    parsed = parseFeed(res.text, res.finalUrl || cleanUrl);
  } catch (parseErr) {
    const discovered = discoverFeedsFromHtml(res.text, res.finalUrl || cleanUrl);
    if (discovered.length === 0) throw parseErr;
    cleanUrl = discovered[0].url;
    res = await fetchFeedRaw(cleanUrl);
    parsed = parseFeed(res.text, res.finalUrl || cleanUrl);
  }

  const freshState = await getStorageState();
  if (freshState.feeds.some((f) => f.url.toLowerCase() === cleanUrl.toLowerCase())) {
    throw new Error('ALREADY_EXISTS');
  }

  const feedId = makeFeedId(cleanUrl);
  const feedObj = {
    id: feedId,
    url: cleanUrl,
    title: (title || '').trim() || parsed.title || cleanUrl,
    customTitle: Boolean((title || '').trim()),
    siteUrl: parsed.siteUrl || '',
    folder: (folder || '').trim(),
    icon: getFaviconUrl(parsed.siteUrl, cleanUrl, parsed.icon),
    etag: res.etag || '',
    lastModified: res.lastModified || '',
    lastFetched: Date.now(),
    lastError: '',
  };

  const maxPerFeed = freshState.settings.maxArticlesPerFeed || 80;
  const newBodies = {};
  const newArticles = parsed.items.slice(0, maxPerFeed).map((item) => {
    if (item.content) newBodies[item.id] = item.content;
    return {
      id: item.id,
      feedId,
      title: item.title,
      link: item.link,
      excerpt: makeExcerpt(item.summary || item.content),
      author: item.author || '',
      publishedAt: item.publishedAt || Date.now(),
      image: item.image || '',
      read: false,
      starred: false,
    };
  });

  const feeds = [...freshState.feeds, feedObj];
  const articles = [...newArticles, ...freshState.articles].sort(
    (a, b) => (b.publishedAt || 0) - (a.publishedAt || 0)
  );
  await saveFeedsAndArticles(feeds, articles, newBodies, false);
  return { feed: feedObj, newCount: newArticles.length };
}

async function runRefreshFeeds(targetFeedId = null, isBackground = false) {
  const initialState = await getStorageState();
  setLanguage(initialState.settings.lang);

  const targetFeeds = targetFeedId
    ? initialState.feeds.filter((f) => f.id === targetFeedId)
    : initialState.feeds;

  if (targetFeeds.length === 0) {
    return { newCount: 0, errors: [] };
  }

  const articleCountByFeed = new Map();
  for (const a of initialState.articles) {
    articleCountByFeed.set(a.feedId, (articleCountByFeed.get(a.feedId) || 0) + 1);
  }

  const fetchResults = new Map();
  const errors = [];
  const queue = [...targetFeeds];

  const workers = Array.from({ length: Math.min(MAX_CONCURRENCY, queue.length) }, async () => {
    while (queue.length > 0) {
      const feed = queue.shift();
      const hasExisting = (articleCountByFeed.get(feed.id) || 0) > 0;
      try {
        const result = await fetchAndParseFeed(feed, hasExisting);
        fetchResults.set(feed.id, { ok: true, ...result });
      } catch (err) {
        const msg = err?.name === 'AbortError' ? 'Timeout' : (err?.message || 'Fetch error');
        fetchResults.set(feed.id, { ok: false, error: msg });
        errors.push({ feedId: feed.id, title: feed.title, error: msg });
      }
    }
  });
  await Promise.all(workers);

  const freshState = await getStorageState();
  const maxPerFeed = freshState.settings.maxArticlesPerFeed || 80;
  const freshArticlesByFeed = new Map();

  for (const art of freshState.articles) {
    if (!freshArticlesByFeed.has(art.feedId)) freshArticlesByFeed.set(art.feedId, []);
    freshArticlesByFeed.get(art.feedId).push(art);
  }

  let totalNew = 0;
  const newBodies = {};
  const finalFeeds = [];
  const finalArticles = [];

  for (const feed of freshState.feeds) {
    const existingForFeed = freshArticlesByFeed.get(feed.id) || [];
    const res = fetchResults.get(feed.id);

    if (!res) {
      finalFeeds.push(feed);
      finalArticles.push(...existingForFeed);
      continue;
    }

    if (!res.ok) {
      finalFeeds.push({ ...feed, lastError: res.error });
      finalArticles.push(...existingForFeed);
      continue;
    }

    if (res.notModified) {
      finalFeeds.push({
        ...feed,
        etag: res.etag || feed.etag || '',
        lastModified: res.lastModified || feed.lastModified || '',
        lastFetched: Date.now(),
        lastError: '',
      });
      finalArticles.push(...existingForFeed);
      continue;
    }

    const parsed = res.parsed;
    finalFeeds.push({
      ...feed,
      title: feed.customTitle ? feed.title : (parsed.title || feed.title || feed.url),
      siteUrl: parsed.siteUrl || feed.siteUrl || '',
      icon: getFaviconUrl(parsed.siteUrl || feed.siteUrl, feed.url, parsed.icon || feed.icon),
      etag: res.etag || '',
      lastModified: res.lastModified || '',
      lastFetched: Date.now(),
      lastError: '',
    });

    const existingById = new Map(existingForFeed.map((a) => [a.id, a]));
    const seenIds = new Set();
    const mergedForFeed = [];

    for (const item of parsed.items) {
      if (seenIds.has(item.id)) continue;
      seenIds.add(item.id);
      if (item.content) newBodies[item.id] = item.content;

      const prev = existingById.get(item.id);
      if (prev) {
        mergedForFeed.push({
          ...prev,
          title: item.title || prev.title,
          excerpt: makeExcerpt(item.summary || item.content) || prev.excerpt,
          author: item.author || prev.author,
          image: item.image || prev.image,
        });
      } else {
        totalNew += 1;
        mergedForFeed.push({
          id: item.id,
          feedId: feed.id,
          title: item.title,
          link: item.link,
          excerpt: makeExcerpt(item.summary || item.content),
          author: item.author || '',
          publishedAt: item.publishedAt || Date.now(),
          image: item.image || '',
          read: false,
          starred: false,
        });
      }
    }

    for (const old of existingForFeed) {
      if (!seenIds.has(old.id)) {
        mergedForFeed.push(old);
      }
    }

    mergedForFeed.sort((a, b) => (b.publishedAt || 0) - (a.publishedAt || 0));
    const starred = mergedForFeed.filter((a) => a.starred);
    const nonStarred = mergedForFeed.filter((a) => !a.starred).slice(0, maxPerFeed);
    finalArticles.push(...starred, ...nonStarred);
  }

  const activeFeedIds = new Set(finalFeeds.map((f) => f.id));
  for (const art of freshState.articles) {
    if (!activeFeedIds.has(art.feedId) && art.starred) {
      finalArticles.push(art);
    }
  }

  finalArticles.sort((a, b) => (b.publishedAt || 0) - (a.publishedAt || 0));
  await saveFeedsAndArticles(finalFeeds, finalArticles, newBodies, true);

  if (isBackground && totalNew > 0 && freshState.settings.notifyNew) {
    try {
      await extApi.notifications.create({
        type: 'basic',
        iconUrl: extApi.runtime.getURL('icons/icon128.png'),
        title: t('newArticlesNotifTitle'),
        message: t('newArticlesNotifBody', { count: totalNew }),
      });
    } catch (_) {
      // Ignore notification permission errors
    }
  }

  return { newCount: totalNew, errors };
}

function refreshFeeds(targetFeedId = null, isBackground = false) {
  if (!targetFeedId && activeFullRefresh) {
    return activeFullRefresh;
  }
  const job = refreshQueue.then(
    () => runRefreshFeeds(targetFeedId, isBackground),
    () => runRefreshFeeds(targetFeedId, isBackground)
  );
  refreshQueue = job.catch(() => {});
  if (!targetFeedId) {
    activeFullRefresh = job.finally(() => {
      activeFullRefresh = null;
    });
    return activeFullRefresh;
  }
  return job;
}

async function importFeedList(entries) {
  const state = await getStorageState();
  const existingUrls = new Set(state.feeds.map((f) => f.url.toLowerCase()));
  let added = 0;

  for (const entry of entries) {
    const cleanUrl = (entry.url || '').trim();
    if (!cleanUrl || !/^https?:\/\//i.test(cleanUrl)) continue;
    if (existingUrls.has(cleanUrl.toLowerCase())) continue;
    existingUrls.add(cleanUrl.toLowerCase());

    state.feeds.push({
      id: makeFeedId(cleanUrl),
      url: cleanUrl,
      title: (entry.title || cleanUrl).trim(),
      customTitle: Boolean(entry.title),
      siteUrl: entry.siteUrl || '',
      folder: (entry.folder || '').trim(),
      icon: getFaviconUrl(entry.siteUrl, cleanUrl, ''),
      etag: '',
      lastModified: '',
      lastFetched: 0,
      lastError: '',
    });
    added += 1;
  }

  if (added > 0) {
    await saveFeedsAndArticles(state.feeds, state.articles);
    refreshFeeds(null, false).catch(() => {});
  }
  return { added };
}

async function initBackground() {
  const raw = await extApi.storage.local.get(['settings', 'articles']);
  const mergedSettings = { ...DEFAULT_SETTINGS, ...(raw.settings || {}) };
  if (!raw.settings || Object.keys(raw.settings).length < Object.keys(DEFAULT_SETTINGS).length) {
    await extApi.storage.local.set({ settings: mergedSettings });
  }
  await configureAlarm(mergedSettings.refreshInterval);
  await updateUnreadBadge(Array.isArray(raw.articles) ? raw.articles : []);
}

extApi.runtime.onInstalled.addListener(initBackground);
extApi.runtime.onStartup?.addListener(initBackground);

extApi.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name === ALARM_NAME) {
    await refreshFeeds(null, true);
  }
});

extApi.notifications?.onClicked?.addListener(async () => {
  await openReaderPage();
});

extApi.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  (async () => {
    try {
      switch (message?.type) {
        case 'ADD_FEED': {
          const res = await addFeed(message.payload);
          sendResponse({ ok: true, ...res });
          break;
        }
        case 'REFRESH_FEEDS': {
          const res = await refreshFeeds(message.feedId || null, false);
          sendResponse({ ok: true, ...res });
          break;
        }
        case 'IMPORT_FEEDS': {
          const res = await importFeedList(message.entries || []);
          sendResponse({ ok: true, ...res });
          break;
        }
        case 'LOAD_STARTER_FEEDS': {
          const res = await importFeedList(STARTER_FEEDS);
          sendResponse({ ok: true, ...res });
          break;
        }
        case 'UPDATE_SETTINGS': {
          const next = await saveSettings(message.settings || {});
          await configureAlarm(next.refreshInterval);
          sendResponse({ ok: true, settings: next });
          break;
        }
        default:
          sendResponse({ ok: false, error: 'Unknown message type' });
      }
    } catch (err) {
      sendResponse({ ok: false, error: err?.message || String(err) });
    }
  })();
  return true;
});
