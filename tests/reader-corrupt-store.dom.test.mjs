/**
 * Reader against a corrupted store.
 *
 * A store can end up with rows written by an older version, by a half-finished migration, or by
 * a hand-edit; it is the one input the reader cannot choose. The rule is that one bad row must
 * never take the page down: the sidebar and the list still render, every surviving row is still
 * clickable, and no handler throws.
 *
 * This is not hypothetical — a feed whose `folder` had been stored as a number made
 * `(feed.folder || '').trim()` throw inside `renderSidebar`, which aborted the whole render: an
 * empty feed list, an empty article list, and every later click erroring.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { installGlobals } from './dom-shim.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const html = fs.readFileSync(path.join(ROOT, 'src/reader.html'), 'utf8');

const store = new Map();
const now = Date.now();
store.set('settings', {
  lang: 'zh_CN', theme: 'system', fontSize: 'medium', contentWidth: 'medium',
  clickAction: 'popup', listCollapsed: true, columnWidths: { sidebar: 260, list: 340 },
  refreshInterval: 30, notifyNew: false, autoMarkRead: true, maxArticlesPerFeed: 80,
});
store.set('feeds', [
  { id: 'f1', url: 'https://a.test/rss', title: 'A 订阅源', folder: '科技', icon: '', lastFetched: 0, lastError: '', failCount: 0 },
  // Wrong types everywhere a string method is called.
  { id: 'f2', url: 'https://b.test/rss', title: null, folder: 42, icon: 'javascript:alert(1)', lastFetched: 'x', lastError: 7, failCount: 'NaN' },
  // A duplicate id and two rows that cannot be used at all.
  { id: 'f1', url: 'https://dup.test/rss', title: 'DUP', folder: '', icon: '', lastFetched: 0, lastError: '', failCount: 0 },
  { id: '', url: 'https://noid.test/rss', title: 'NOID' },
  { id: 'f3', url: '', title: 'NOURL' },
  null,
  'garbage',
]);
store.set('articles', [
  { id: 'a1', feedId: 'f1', title: 'Good', link: 'https://a.test/1', excerpt: 'ok', author: '', publishedAt: now, read: false, starred: false },
  // Coercible but wrong: a numeric title, an object excerpt, a string date, a truthy read.
  { id: 'a2', feedId: 'f1', title: 12345, link: 42, excerpt: { nested: true }, author: null, publishedAt: 'not-a-date', read: 'yes', starred: 1 },
  // Points at a feed that is not in the store.
  { id: 'a3', feedId: 'missing-feed', title: 'Orphan', link: '', excerpt: '', author: '', publishedAt: 0, read: false, starred: false },
  { id: 'a4', feedId: 'f1', title: null, link: null, excerpt: null, author: null, publishedAt: null },
  { id: '', feedId: 'f1', title: 'empty id' },
  { feedId: 'f1', title: 'no id at all' },
  null,
  'garbage',
]);
// A rule with an invalid regex and one with no pattern at all.
store.set('filterRules', [{ id: 'r1', pattern: '/(/', field: 'title', action: 'hide' }, { pattern: '', action: 'bogus' }, null]);

const storageListeners = [];
globalThis.chrome = {
  runtime: {
    id: 'test-extension',
    getURL: (p) => `chrome-extension://test/${p}`,
    sendMessage: async () => ({ ok: true, settings: store.get('settings') }),
    onMessage: { addListener() {} }, onInstalled: { addListener() {} }, onStartup: { addListener() {} },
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
      async remove(keys) {
        for (const key of Array.isArray(keys) ? keys : [keys]) store.delete(key);
      },
      async getKeys() { return [...store.keys()]; },
      async getBytesInUse() { return 1024; },
    },
    onChanged: { addListener(fn) { storageListeners.push(fn); } },
  },
  action: {
    setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {},
    setBadgeTextColor: async () => {}, setPopup: async () => {}, onClicked: { addListener() {} },
  },
  alarms: { get: async () => undefined, create: async () => {}, clear: async () => {}, onAlarm: { addListener() {} } },
  notifications: { create: async () => {}, onClicked: { addListener() {} } },
  tabs: { query: async () => [], update: async () => ({}), create: async () => ({ id: 1 }), sendMessage: async () => ({ ok: true }) },
  windows: { update: async () => ({}) },
  scripting: { executeScript: async () => [] },
};

const { doc } = installGlobals({ html, url: 'chrome-extension://test/reader.html' });

const handlerErrors = [];
const originalError = console.error;
console.error = (...args) => {
  if (String(args[0]).includes('[Lumina RSS]')) handlerErrors.push(args[1]);
  originalError(...args);
};

const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

await import('../src/reader.js');
await tick(40);

const byId = (id) => doc.getElementById(id);
const cards = [...byId('articleList').querySelectorAll('.article-card[data-article-id]')];

// The two usable subscriptions still render, and the duplicate / unusable rows are gone.
const feedRows = [...byId('feedTree').querySelectorAll('.feed-row[data-feed-id]')];
assert.deepEqual(
  feedRows.map((el) => el.dataset.feedId),
  ['f1', 'f2'],
  'usable feeds render; a duplicate id and rows without id/url are dropped'
);
assert.ok(cards.length >= 3, `the usable articles render (got ${cards.length})`);
assert.equal(byId('countAll').textContent, String(cards.length), 'the counter matches what rendered');

// The repaired feed row is usable: its folder is a string, so it groups under 默认分组 and the
// tooltip does not contain a thrown-away value.
const f2Row = byId('feedTree').querySelector('[data-feed-id="f2"]');
assert.ok(f2Row, 'the feed with wrong field types is still rendered');
assert.ok(f2Row.getAttribute('aria-label'), 'and still has an accessible name');

// Every card opens without throwing — including the one whose feed is missing and the ones with
// coerced fields.
for (const card of cards) {
  card.click();
  await tick(2);
}
assert.equal(
  handlerErrors.length,
  0,
  `clicking a card from a corrupted store threw: ${handlerErrors.map(String).join(' | ')}`
);
// The last card clicked is the one with a null title, which hydrates to ''. What matters is
// that the pane switched to an article at all (the empty-state block is hidden).
assert.equal(byId('articleReader').hidden, false, 'the reading pane opened an article');

// The reader still works normally afterwards: a filter pill and a nav switch must not throw.
byId('articleList').querySelector('.article-card[data-article-id]')?.click();
await tick(5);
for (const pill of doc.querySelectorAll('.pill[data-filter]')) {
  pill.click();
  await tick(2);
}
for (const nav of doc.querySelectorAll('.nav-item[data-view]')) {
  nav.click();
  await tick(2);
}
assert.equal(handlerErrors.length, 0, `UI switching threw: ${handlerErrors.map(String).join(' | ')}`);

console.log('CORRUPT STORE PASSED: wrong field types, duplicate ids, orphan rows, invalid rules');
