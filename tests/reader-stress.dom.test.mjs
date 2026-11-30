/**
 * Reader stress test: rapid, interleaved storage changes.
 *
 * The reader debounces storage events and collapses overlapping reloads (`reloadDirty`), and
 * the flags-only fast path applies another context's table in place. Those two mechanisms are
 * the ones that can silently drop an update under load — a debounce that fires while a reload
 * is in flight used to lose the later change, and a flag overlay that runs before its own write
 * lands used to be undone by the next snapshot. Neither is reachable from a single-event test.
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
  { id: 'f1', url: 'https://a.test/rss', title: 'A 订阅源', folder: '', icon: '', etag: '', lastModified: '', lastFetched: 0, lastError: '', failCount: 0 },
]);
store.set('articles', Array.from({ length: 200 }, (_v, i) => ({
  id: `a${i}`, feedId: 'f1', title: `文章 ${i}`, link: `https://a.test/${i}`,
  excerpt: `摘要 ${i}`, author: '', publishedAt: now - i * 60_000, read: i % 2 === 0, starred: false,
})));
store.set('filterRules', []);

const sent = [];
const storageListeners = [];
let storageReads = 0;
let writeDelay = 0;

globalThis.chrome = {
  runtime: {
    id: 'test-extension',
    getURL: (p) => `chrome-extension://test/${p}`,
    sendMessage: async (message) => {
      sent.push(message);
      if (writeDelay) await new Promise((r) => setTimeout(r, writeDelay));
      if (message?.type === 'UPDATE_SETTINGS') {
        const next = { ...store.get('settings'), ...(message.settings || {}) };
        store.set('settings', next);
        return { ok: true, settings: next };
      }
      return { ok: true };
    },
    onMessage: { addListener() {} },
    onInstalled: { addListener() {} },
    onStartup: { addListener() {} },
  },
  storage: {
    local: {
      async get(keys) {
        storageReads += 1;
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
await tick(30);

const byId = (id) => doc.getElementById(id);
const toast = byId('toast');
const cardIds = () => [...byId('articleList').querySelectorAll('.article-card[data-article-id]')]
  .map((el) => el.dataset.articleId);

// The list pages at PAGE_SIZE (100), so the first window is the first page, not the library.
assert.equal(cardIds().length, 100, 'the first page of articles renders');
assert.equal(byId('countUnread').textContent, '100', 'half of them are unread');

// ---------------------------------------------------------------- 1. burst of flag writes
// Ten flags-only writes back to back, as another context would produce by marking a feed read.
// Every article marked read — including the 100 still on page two.
const burst = {};
for (let i = 0; i < 200; i += 1) burst[`a${i}`] = 1;
const flagsKey = 'articleFlags';
for (let round = 0; round < 10; round += 1) {
  store.set(flagsKey, { ...burst });
  for (const fn of storageListeners) fn({ [flagsKey]: { newValue: { ...burst } } }, 'local');
}
await tick(250);
assert.equal(byId('countUnread').textContent, '0', 'every mark landed despite the burst');
assert.equal(cardIds().length, 100, 'and the first page is still intact');
assert.equal(toast.textContent, '', 'a burst of flag writes raises no toast');
assert.equal(handlerErrors.length, 0, `the burst threw: ${handlerErrors.map(String).join(' | ')}`);

// ---------------------------------------------------------------- 2. data change during a slow reload
// Make the store read slow, then land another change while the first reload is still running:
// the debounce has to remember that a second pass is owed.
writeDelay = 0;
const slowGet = globalThis.chrome.storage.local.get;
let slow = true;
globalThis.chrome.storage.local.get = async (keys) => {
  if (slow) await new Promise((r) => setTimeout(r, 30));
  return slowGet(keys);
};

// The store keeps articles newest-first, so a new one goes at the head (as a refresh writes it).
const extra = [{
  id: 'a-new', feedId: 'f1', title: '新文章', link: 'https://a.test/new',
  excerpt: '新的摘要', author: '', publishedAt: now + 1000, read: false, starred: false,
}, ...store.get('articles')];
store.set('articles', extra);
for (const fn of storageListeners) fn({ articles: { newValue: extra } }, 'local');
await tick(20);
// A second change arrives mid-reload.
const extra2 = [{
  id: 'a-newer', feedId: 'f1', title: '更新的一篇', link: 'https://a.test/newer',
  excerpt: '摘要', author: '', publishedAt: now + 2000, read: false, starred: false,
}, ...extra];
store.set('articles', extra2);
for (const fn of storageListeners) fn({ articles: { newValue: extra2 } }, 'local');
slow = false;
await tick(400);

assert.ok(cardIds().includes('a-new'), 'the change that landed during a reload is not lost');
assert.ok(cardIds().includes('a-newer'), 'nor the one that landed right after it');
assert.equal(handlerErrors.length, 0, `slow reload threw: ${handlerErrors.map(String).join(' | ')}`);

// ---------------------------------------------------------------- 3. a refused write rolls back
// The background refuses a write (extension updated underneath the tab): the card must not
// keep a state the store does not have.
const starBefore = store.get('articles').find((a) => a.id === 'a-new').starred;
const realSend = globalThis.chrome.runtime.sendMessage;
globalThis.chrome.runtime.sendMessage = async (message) => {
  if (message?.type === 'SET_ARTICLE_FLAGS') return { ok: false, error: 'Connection failed' };
  return realSend(message);
};
const card = byId('articleList').querySelector('[data-article-id="a-new"]');
const starBtn = card.querySelector('[data-card-action="star"]');
starBtn.click();
await tick(60);
const starAfter = store.get('articles').find((a) => a.id === 'a-new').starred;
assert.equal(starAfter, starBefore, 'a refused write does not change the store');
assert.equal(
  card.querySelector('[data-card-action="star"]').classList.contains('starred'),
  starBefore,
  'and the card goes back to the stored state'
);
assert.ok(toast.textContent, 'a refused write is reported instead of failing silently');
globalThis.chrome.runtime.sendMessage = realSend;

// ---------------------------------------------------------------- 4. settings-only churn
// A burst of settings writes must not trigger full store reloads.
const readsBefore = storageReads;
for (let i = 0; i < 20; i += 1) {
  store.set('settings', { ...store.get('settings'), fontSize: i % 2 ? 'large' : 'small' });
  for (const fn of storageListeners) fn({ settings: { newValue: store.get('settings') } }, 'local');
}
await tick(300);
const readsDuringSettings = storageReads - readsBefore;
assert.ok(
  readsDuringSettings <= 40,
  `a settings burst must not re-read the whole store per event (did ${readsDuringSettings} reads)`
);
assert.equal(handlerErrors.length, 0, `settings churn threw: ${handlerErrors.map(String).join(' | ')}`);

console.log('READER STRESS PASSED: flag bursts, change-during-reload, refused writes, settings churn');
