/**
 * Deep links into the reader.
 *
 * `reader.html?article=<id>` (the popup's "open in reader", a bookmark) and the
 * `SELECT_ARTICLE` message (a second popup click while the reader is already open) go through
 * the same `jumpToArticle()`. Both have to cope with an article the filter rules hide: it has
 * no card in the normal list, so the reader used to open it with nothing selected and no hint.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { installGlobals } from './dom-shim.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const html = fs.readFileSync(path.join(ROOT, 'src/reader.html'), 'utf8');
const now = Date.now();

const store = new Map(Object.entries({
  settings: {
    lang: 'zh_CN', theme: 'system', refreshInterval: 30, maxArticlesPerFeed: 50,
    autoMarkRead: true,
  },
  feeds: [{ id: 'f1', url: 'https://a.test/rss', title: 'A 订阅源', folder: '', icon: '', lastFetched: 0 }],
  articles: [
    { id: 'vis', feedId: 'f1', title: '看得见的文章', link: 'https://a.test/vis', excerpt: '正文摘要', author: '作者', publishedAt: now - 1000, read: false, starred: false },
    { id: 'hid', feedId: 'f1', title: '被隐藏的文章', link: 'https://a.test/hid', excerpt: '隐藏摘要', author: '', publishedAt: now - 2000, read: true, starred: false },
    { id: 'other', feedId: 'f1', title: '另一篇', link: 'https://a.test/other', excerpt: '', author: '', publishedAt: now - 3000, read: false, starred: false },
  ],
  // `hid` is hidden by this rule, the other two are not.
  filterRules: [{ id: 'r1', pattern: '隐藏', field: 'title', action: 'hide', enabled: true }],
}));

const sent = [];
const storageListeners = [];
const messageListeners = [];
globalThis.chrome = {
  runtime: {
    id: 'test-extension',
    getURL: (p) => `chrome-extension://test/${p}`,
    sendMessage: async (message) => {
      sent.push(message);
      if (message?.type === 'UPDATE_SETTINGS') {
        const next = { ...store.get('settings'), ...(message.settings || {}) };
        store.set('settings', next);
        return { ok: true, settings: next };
      }
      return { ok: true };
    },
    onMessage: { addListener: (fn) => messageListeners.push(fn) },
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
      async getBytesInUse() { return 4096; },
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

// Boot straight from a deep link, which is what the popup's "open in reader" produces.
const { doc } = installGlobals({ html, url: 'chrome-extension://test/reader.html?article=vis' });
const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

await import('../src/reader.js');
await tick(60);

const byId = (id) => doc.getElementById(id);
const cards = () => byId('articleList').querySelectorAll('.article-card');
const selectedId = () => cards().filter((card) => card.classList.contains('selected')).map((c) => c.dataset.articleId);
const activeView = () => byId('appShell').querySelectorAll('.nav-item.active').map((n) => n.dataset.view).join(',');

// ---------------------------------------------------------------- the ?article= path
assert.equal(byId('currentViewTitle').textContent, '全部文章', 'a visible deep link lands in All Articles');
assert.equal(activeView(), 'all');
assert.deepEqual(selectedId(), ['vis'], 'the linked article is the selected card');
assert.equal(cards().length, 2, 'the hidden article is not one of the cards');
assert.equal(byId('listCount').textContent, '2', 'the header counts the visible section');
assert.equal(byId('readerTitle').textContent, '看得见的文章', 'and it is open in the reading pane');
assert.equal(byId('readerBody').textContent, '正文摘要', 'with its excerpt as the body');

// ---------------------------------------------------------------- SELECT_ARTICLE
/** Deliver a message the way the background does and resolve with the reply. */
const deliver = (message) => new Promise((resolve) => {
  let replied = false;
  for (const fn of messageListeners) {
    const result = fn(message, { id: 'test-extension' }, (payload) => { replied = true; resolve(payload); });
    if (result === true) return;
  }
  if (!replied) resolve(undefined);
});

const visibleJump = await deliver({ type: 'SELECT_ARTICLE', articleId: 'other' });
await tick(20);
assert.deepEqual(visibleJump, { ok: true });
assert.deepEqual(selectedId(), ['other'], 'a message jump selects the article too');

// The interesting case: the rules hide this one, so it has no card in the normal list.
const hiddenJump = await deliver({ type: 'SELECT_ARTICLE', articleId: 'hid' });
await tick(20);
assert.deepEqual(hiddenJump, { ok: true });
assert.equal(byId('currentViewTitle').textContent, '被过滤', 'a hidden article opens in the Filtered section');
assert.equal(activeView(), 'hidden', 'and that is the section the sidebar marks as current');
assert.deepEqual(selectedId(), ['hid'], 'with its card rendered and selected, so J/K and the counts agree');
assert.equal(byId('articleList').querySelector('.card-rule-chip').textContent, '被「隐藏」过滤', 'which also explains why it is missing elsewhere');
assert.equal(byId('readerTitle').textContent, '被隐藏的文章');

// An id that no longer exists must not move the view or throw.
const before = byId('currentViewTitle').textContent;
const missing = await deliver({ type: 'SELECT_ARTICLE', articleId: 'gone-forever' });
await tick(20);
assert.deepEqual(missing, { ok: false }, 'an unknown id is reported, not swallowed');
assert.equal(byId('currentViewTitle').textContent, before, 'and the current section stays put');

// ---------------------------------------------------------------- opening view on a reused tab
// `applyOpeningView` is one-shot: it runs at the page's first load and never again. A reader tab
// that was already open therefore ignored the "start on unread" preference, so the popup's
// "打开完整阅读器" only focused it and left it wherever the user had navigated — the setting
// looked broken as soon as a reader tab existed. The popup now sends SHOW_OPENING_VIEW when it
// reuses a tab; a fresh tab still gets the view from its own first load.
{
  const setOpenUnread = async (on) => {
    store.set('settings', { ...store.get('settings'), openUnread: on });
    for (const fn of storageListeners) fn({ settings: { newValue: store.get('settings') } }, 'local');
    await tick(150);
  };
  // Earlier sections moved the reader around, so compare against whatever it shows now rather
  // than assuming a starting section.
  const beforeEnable = byId('currentViewTitle').textContent;
  await setOpenUnread(true);
  assert.equal(
    byId('currentViewTitle').textContent,
    beforeEnable,
    'enabling the preference does not yank an already-open tab'
  );

  const applied = await deliver({ type: 'SHOW_OPENING_VIEW' });
  await tick(60);
  assert.deepEqual(applied, { ok: true, view: 'unread', switched: true }, 'the reused tab switches');
  assert.equal(byId('currentViewTitle').textContent, '未读文章', 'and lands on the unread section');

  // Already there: reported as a no-op rather than repainted.
  const again = await deliver({ type: 'SHOW_OPENING_VIEW' });
  assert.equal(again.switched, false, 'a second request is a no-op');

  // With the preference OFF the request must not move the user at all.
  await setOpenUnread(false);
  const before = byId('currentViewTitle').textContent;
  const off = await deliver({ type: 'SHOW_OPENING_VIEW' });
  await tick(60);
  assert.equal(off.switched, false, 'an off preference never switches the view');
  assert.equal(byId('currentViewTitle').textContent, before, 'and the user stays where they were');
}

console.log('DEEP LINK SMOKE PASSED: ?article= boot, SELECT_ARTICLE jumps (visible + rule-hidden), unknown ids, opening view on a reused tab.');
