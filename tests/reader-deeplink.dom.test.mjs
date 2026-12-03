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
/** Is the article flagged read in the store (the bit table the background writes)? */
const articleRead = (id) => Boolean((store.get('articleFlags') || {})[id] & 1);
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

// ---------------------------------------------------------------- a jump out of the Filtered section
// `viewShowsArticle('hidden', …)` answered `true` for *any* article, which `jumpToArticle` read as
// "this section can list it" — so a popup click on a visible article while the reader sat on
// 被过滤 kept that section: the pane opened the article, the list still held only hidden rows,
// nothing was selected, the header still described the hidden section, and the reply said
// `ok: true` so the caller did not even navigate. The next `j` then selected a hidden article the
// pane was not showing.
{
  // Park the reader on the Filtered section first.
  const hiddenNav = byId('appShell').querySelector('.nav-item[data-view="hidden"]');
  hiddenNav.dispatchEvent({ type: 'click' });
  await tick(30);
  assert.equal(activeView(), 'hidden', 'premise: the reader is on the Filtered section');
  // Whatever is selected there now (an earlier section left `hid` open), the target below is a
  // *visible* article, which this section can never list.
  assert.deepEqual(selectedId(), ['hid'], 'premise: the Filtered card is the one selected');

  const jump = await deliver({ type: 'SELECT_ARTICLE', articleId: 'other' });
  await tick(30);
  assert.deepEqual(jump, { ok: true }, 'the jump reports success');
  assert.equal(activeView(), 'all', 'and it leaves the Filtered section, which cannot show a visible article');
  assert.equal(byId('currentViewTitle').textContent, '全部文章');
  assert.deepEqual(selectedId(), ['other'], 'with the target actually selected in the list');
  assert.equal(byId('readerTitle').textContent, '另一篇', 'and open in the pane');
  // The header must describe the list that is on screen, not the section left behind.
  assert.equal(
    byId('listCount').textContent,
    '2',
    'the header counts the section the list is actually showing'
  );
}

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

// ---------------------------------------------------------------- the current section is kept
// `jumpToArticle` used to force `ui.view = 'all'` for any non-hidden article. The popup's
// "open this unread article" therefore threw a reader parked on Unread (the `openUnread`
// default) back to All Articles on every click: the sidebar selection moved and the list
// suddenly listed read articles the user had just filtered away. Only a target the current
// section genuinely cannot show may switch the section.
{
  const jump = async (articleId) => {
    const res = await deliver({ type: 'SELECT_ARTICLE', articleId });
    await tick(40);
    return res;
  };
  // Land on the unread section. `openUnread` was turned off by the block above, so turn it
  // back on and *ask* for the view rather than assuming where the reader ended up: the earlier
  // sections navigate it around, and `SHOW_OPENING_VIEW` is the supported way to place it.
  store.set('settings', { ...store.get('settings'), openUnread: true });
  for (const fn of storageListeners) fn({ settings: { newValue: store.get('settings') } }, 'local');
  await tick(150);
  await deliver({ type: 'SHOW_OPENING_VIEW' });
  await tick(80);
  assert.equal(activeView(), 'unread', 'premise: the reader is on the unread section');

  // Reset the fixture deterministically. Earlier sections auto-marked `vis` and `other` read
  // (`autoMarkRead: true`), and this block needs an article that is definitely unread — in the
  // store *and* in the flags table, since that is what a reload reads.
  store.set('articleFlags', { hid: 1 });
  // Publish both keys so the reader takes the full-reload path: a flags-only change overlays
  // the table onto rows whose `read` the earlier sections already mutated in memory, and that
  // overlay is not the point of this test.
  for (const fn of storageListeners) {
    fn({ articles: { newValue: store.get('articles') }, articleFlags: { newValue: store.get('articleFlags') } }, 'local');
  }
  await tick(200);
  await deliver({ type: 'SHOW_OPENING_VIEW' });
  await tick(80);
  assert.equal(activeView(), 'unread', 'premise: still on the unread section');
  assert.ok(cards().length >= 2, `premise: the unread section lists the unread articles (got ${cards().length})`);

  // An unread article is in this section, so jumping to it must not move the reader.
  assert.deepEqual(await jump('vis'), { ok: true });
  assert.equal(activeView(), 'unread', 'jumping to an unread article keeps the unread section');
  assert.equal(byId('currentViewTitle').textContent, '未读文章', 'the header still says 未读文章');
  assert.deepEqual(selectedId(), ['vis'], 'and the article is selected inside that section');

  // A read article is *not* in the unread section, so the jump has to leave it. `hid` is also
  // rule-hidden, and that takes precedence (the Filtered section is the only one that can show
  // it and explain why), so this pins the rule-hidden branch rather than the unread fallback.
  assert.equal(articleRead('hid'), true, 'premise: hid is read');
  assert.deepEqual(await jump('hid'), { ok: true });
  assert.equal(activeView(), 'hidden', 'a rule-hidden article always lands in the Filtered section');
  assert.deepEqual(selectedId(), ['hid'], 'and the target is selected there');

  // Back to unread, then jump to a *read, visible* article: nothing in the unread section can
  // list it, so this is the case that must fall back to All Articles.
  await deliver({ type: 'SHOW_OPENING_VIEW' });
  await tick(80);
  assert.equal(activeView(), 'unread', 'premise: back on the unread section');
  store.set('articleFlags', { hid: 1, other: 1 });
  for (const fn of storageListeners) {
    fn({ articles: { newValue: store.get('articles') }, articleFlags: { newValue: store.get('articleFlags') } }, 'local');
  }
  await tick(200);
  await deliver({ type: 'SHOW_OPENING_VIEW' });
  await tick(80);
  assert.equal(activeView(), 'unread', 'premise: still on the unread section');
  assert.deepEqual(await jump('other'), { ok: true });
  assert.equal(activeView(), 'all', 'a read article cannot be shown in the unread section, so it switches');
  assert.deepEqual(selectedId(), ['other'], 'and the target is selected in the new section');
}

console.log('DEEP LINK SMOKE PASSED: ?article= boot, SELECT_ARTICLE jumps (visible + rule-hidden), the current section is kept when it can show the target and left for All Articles when it cannot (including out of 被过滤), unknown ids, opening view on a reused tab.');
