/**
 * The rendered list is bounded.
 *
 * "Load more" had no ceiling: a 20 000-article library could be paged all the way into 20 000
 * live cards (~200k DOM nodes). The list now stops at `MAX_RENDERED_ARTICLES` and says so.
 * A separate file because it needs a big store, which would slow every other reader test down.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { installGlobals } from './dom-shim.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const html = fs.readFileSync(path.join(ROOT, 'src/reader.html'), 'utf8');
const { MAX_RENDERED_ARTICLES, PAGE_SIZE } = await import('../src/lib/view.js');

const now = Date.now();
const TOTAL = MAX_RENDERED_ARTICLES + 500;
const articles = Array.from({ length: TOTAL }, (_, i) => ({
  id: `a${i}`,
  feedId: 'f1',
  title: `Post ${i}`,
  link: `https://a.test/${i}`,
  excerpt: 'x'.repeat(80),
  author: '',
  publishedAt: now - i * 1000,
  read: false,
  starred: false,
}));

const store = new Map(Object.entries({
  settings: { lang: 'zh_CN', theme: 'system', refreshInterval: 30, maxArticlesPerFeed: 200, autoMarkRead: false },
  feeds: [{ id: 'f1', url: 'https://a.test/rss', title: 'A', folder: '', icon: '', lastFetched: 0 }],
  articles,
  filterRules: [],
}));

const storageListeners = [];
// `SELECT_ARTICLE` (a popup click on an already-open reader) arrives through this listener.
const messageListeners = [];
globalThis.chrome = {
  runtime: {
    id: 'test-extension',
    getURL: (p) => `chrome-extension://test/${p}`,
    sendMessage: async (message) => {
      if (message?.type === 'UPDATE_SETTINGS') {
        const next = { ...store.get('settings'), ...(message.settings || {}) };
        store.set('settings', next);
        return { ok: true, settings: next };
      }
      return { ok: true };
    },
    onMessage: { addListener(fn) { messageListeners.push(fn); } },
    onInstalled: { addListener() {} },
    onStartup: { addListener() {} },
    getPlatformInfo: async () => ({}),
  },
  storage: {
    local: {
      async get(keys) {
        if (keys === null || keys === undefined) return Object.fromEntries(store);
        const list = Array.isArray(keys) ? keys : [keys];
        const out = {};
        for (const key of list) if (store.has(key)) out[key] = store.get(key);
        return out;
      },
      async set(obj) {
        for (const [key, value] of Object.entries(obj)) store.set(key, value);
        for (const fn of storageListeners) {
          fn(Object.fromEntries(Object.keys(obj).map((k) => [k, { newValue: obj[k] }])), 'local');
        }
      },
      async remove(keys) { for (const key of Array.isArray(keys) ? keys : [keys]) store.delete(key); },
      async getKeys() { return [...store.keys()]; },
      async getBytesInUse() { return 8192; },
    },
    onChanged: { addListener(fn) { storageListeners.push(fn); } },
  },
  action: {
    setBadgeText: async () => {},
    setBadgeBackgroundColor: async () => {},
    setBadgeTextColor: async () => {},
    setPopup: async () => {},
    onClicked: { addListener() {} },
  },
  alarms: { get: async () => undefined, create: async () => {}, clear: async () => {}, onAlarm: { addListener() {} } },
  notifications: { create: async () => {}, onClicked: { addListener() {} } },
  tabs: { query: async () => [], update: async () => ({}), create: async () => ({ id: 1 }), sendMessage: async () => ({ ok: true }) },
  windows: { update: async () => ({}) },
  scripting: { executeScript: async () => [] },
};

const { doc } = installGlobals({ html, url: 'chrome-extension://test/reader.html' });
const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

await import('../src/reader.js');
await tick(40);

const byId = (id) => doc.getElementById(id);
const cards = () => byId('articleList').querySelectorAll('.article-card');
const moreButton = () => byId('articleList').querySelector('[data-list-action="load-more"]');
const cappedHint = () => byId('articleList').querySelector('.list-capped');

// ---------------------------------------------------------------- first page
assert.equal(cards().length, PAGE_SIZE, 'the first page renders one page of cards');
assert.equal(byId('listCount').textContent, String(TOTAL), 'the header still counts every match');
assert.ok(moreButton(), 'a big library still offers "load more"');
assert.equal(moreButton().textContent, `加载更多（剩余 ${TOTAL - PAGE_SIZE} 篇）`);

// ---------------------------------------------------------------- page up to the cap
for (let i = 0; i < Math.ceil((MAX_RENDERED_ARTICLES - PAGE_SIZE) / PAGE_SIZE); i += 1) {
  const button = moreButton();
  assert.ok(button, `the button is still there after ${i} pages`);
  button.dispatchEvent({ type: 'click', target: button });
  await tick(0);
}
assert.equal(cards().length, MAX_RENDERED_ARTICLES, 'the list stops at the ceiling, not at the library size');
assert.equal(moreButton(), null, 'and the "load more" button is gone: there is nothing more to load');
assert.equal(
  cappedHint().textContent,
  `已显示前 ${MAX_RENDERED_ARTICLES} 篇（共 ${TOTAL} 篇），用搜索或筛选缩小范围`,
  'the list explains how to reach the rest'
);
assert.equal(byId('listCount').textContent, String(TOTAL), 'the header still reports the full match count');

// ---------------------------------------------------------------- a new section starts over
byId('appShell').querySelectorAll('.nav-item[data-view="unread"]')[0].dispatchEvent({ type: 'click' });
await tick(20);
assert.equal(cards().length, PAGE_SIZE, 'switching section resets the window instead of re-rendering 1000 cards');

// ---------------------------------------------------------------- a jump past the ceiling
// A deep link (or a popup click) for an article past `MAX_RENDERED_ARTICLES` used to report
// success while no `visibleLimit` could bring its card on screen: the reading pane showed the
// article, the list still showed the first 1000 with nothing highlighted, and `j`/`k` fell
// back to date order. The reader now narrows to the article's own feed so the target is inside
// the window it paints.
const deliver = (message) => new Promise((resolve) => {
  let replied = false;
  for (const fn of messageListeners) {
    const result = fn(message, { id: 'test-extension' }, (payload) => { replied = true; resolve(payload); });
    if (result === true) return;
  }
  if (!replied) resolve(undefined);
});
const farId = `a${MAX_RENDERED_ARTICLES + 200}`;
const toast = byId('toast');
toast.textContent = '';
const farReply = await deliver({ type: 'SELECT_ARTICLE', articleId: farId });
await tick(40);
assert.equal(farReply?.ok, true, 'the jump reports success');
// This fixture has one feed holding everything, so narrowing to that feed cannot help — the
// article is genuinely past the ceiling. The contract is then: open it, and *say* it is not
// in the rendered window, instead of implying a highlighted card somewhere below.
assert.equal(
  byId('articleList').querySelector(`.article-card[data-article-id="${farId}"]`),
  null,
  'the unreachable card is not faked into the list'
);
assert.equal(
  toast.textContent,
  `这篇太旧，不在前 ${MAX_RENDERED_ARTICLES} 篇之内；已打开正文，可用搜索找到它`,
  'and the reader explains why nothing is highlighted'
);

// A *second* feed small enough to fit under the ceiling is the case the narrowing is for.
const smallFeedArticles = Array.from({ length: 5 }, (_, i) => ({
  id: `s${i}`,
  feedId: 'f2',
  title: `Small ${i}`,
  link: `https://b.test/${i}`,
  excerpt: '',
  author: '',
  publishedAt: now - 500_000 - i * 1000,
  read: false,
  starred: false,
}));
store.set('feeds', [...store.get('feeds'), { id: 'f2', url: 'https://b.test/rss', title: 'B', folder: '', icon: '', lastFetched: 0 }]);
store.set('articles', [...store.get('articles'), ...smallFeedArticles]);
for (const fn of storageListeners) fn({ articles: {}, feeds: {} }, 'local');
await tick(200);
const smallReply = await deliver({ type: 'SELECT_ARTICLE', articleId: 's3' });
await tick(60);
assert.equal(smallReply?.ok, true, 'the small-feed jump succeeds');
const smallCard = byId('articleList').querySelector('.article-card[data-article-id="s3"]');
assert.ok(smallCard, 'and its card is rendered');
assert.equal(smallCard.classList.contains('selected'), true, 'and selected');

console.log(`LIST CAP SMOKE PASSED: ${TOTAL} articles page to ${MAX_RENDERED_ARTICLES} cards, then explain themselves; a jump past the ceiling narrows the view instead of lying.`);
