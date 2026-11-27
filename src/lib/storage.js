/**
 * Persistent storage manager backed by chrome.storage.local / browser.storage.local.
 * Stores lightweight article metadata in `articles` and each article's HTML body
 * under its own key `body:<id>` so opening an article reads only that single entry
 * instead of deserializing all stored bodies.
 */
import { extApi } from './browser-api.js';
import { DEFAULT_LANG } from './i18n.js';

const MAX_BODY_CHARS = 150_000;
const BODY_KEY_PREFIX = 'body:';

export const DEFAULT_SETTINGS = {
  lang: DEFAULT_LANG, // Default Chinese ('zh_CN'), supports 'en'
  theme: 'system',    // 'system' | 'light' | 'dark'
  fontSize: 'medium', // 'small' | 'medium' | 'large'
  refreshInterval: 30, // minutes (0 = manual)
  notifyNew: false,
  autoMarkRead: true,
  maxArticlesPerFeed: 80,
};

export const STARTER_FEEDS = [
  {
    url: 'https://www.ruanyifeng.com/blog/atom.xml',
    title: '阮一峰的网络日志',
    folder: '中文科技',
  },
  {
    url: 'https://sspai.com/feed',
    title: '少数派',
    folder: '中文科技',
  },
  {
    url: 'https://hnrss.org/frontpage',
    title: 'Hacker News',
    folder: 'English Tech',
  },
  {
    url: 'https://blog.mozilla.org/en/feed/',
    title: 'Mozilla Blog',
    folder: 'English Tech',
  },
];

function capBody(html) {
  if (!html) return '';
  const str = String(html);
  return str.length > MAX_BODY_CHARS ? str.slice(0, MAX_BODY_CHARS) : str;
}

function bodyKey(articleId) {
  return `${BODY_KEY_PREFIX}${articleId}`;
}

/**
 * Load lightweight state (feeds, article metadata, settings).
 */
export async function getStorageState() {
  const data = await extApi.storage.local.get(['feeds', 'articles', 'settings']);
  return {
    feeds: Array.isArray(data.feeds) ? data.feeds : [],
    articles: Array.isArray(data.articles) ? data.articles : [],
    settings: { ...DEFAULT_SETTINGS, ...(data.settings || {}) },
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

export async function saveSettings(partial) {
  const { settings } = await getStorageState();
  const next = { ...settings, ...partial };
  await extApi.storage.local.set({ settings: next });
  return next;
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

/**
 * Persist feeds, article metadata, and optional newly fetched body entries (`{ [articleId]: html }`).
 * Automatically recovers from QuotaExceededError by pruning oldest read unstarred articles.
 */
export async function saveFeedsAndArticles(feeds, articles, newBodies = null, prune = false) {
  const payload = { feeds, articles };
  if (newBodies && typeof newBodies === 'object') {
    for (const [id, html] of Object.entries(newBodies)) {
      if (html) payload[bodyKey(id)] = capBody(html);
    }
  }

  try {
    await extApi.storage.local.set(payload);
  } catch (err) {
    if (!/quota/i.test(String(err?.message || err))) throw err;
    // Quota recovery: drop read unstarred articles first, then retry
    const trimmedArticles = articles.filter((a) => !a.read || a.starred);
    await pruneOrphanBodies(trimmedArticles);
    const retryPayload = { feeds, articles: trimmedArticles };
    if (newBodies && typeof newBodies === 'object') {
      const keptIds = new Set(trimmedArticles.map((a) => a.id));
      for (const [id, html] of Object.entries(newBodies)) {
        if (keptIds.has(id) && html) retryPayload[bodyKey(id)] = capBody(html);
      }
    }
    await extApi.storage.local.set(retryPayload);
    articles = trimmedArticles;
  }

  if (prune) {
    await pruneOrphanBodies(articles);
  }
  await updateUnreadBadge(articles);
}

export async function updateUnreadBadge(articlesArg = null) {
  try {
    const articles = articlesArg || (await getStorageState()).articles;
    const unread = articles.reduce((sum, a) => sum + (a.read ? 0 : 1), 0);
    const text = unread > 999 ? '999+' : unread > 0 ? String(unread) : '';
    await extApi.action.setBadgeText({ text });
    await extApi.action.setBadgeBackgroundColor({ color: '#EA580C' });
    await extApi.action.setBadgeTextColor?.({ color: '#FFFFFF' });
  } catch (_) {
    // Ignore badge errors in restricted environments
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
    return `${u.origin}/favicon.ico`;
  } catch (_) {
    return '';
  }
}
