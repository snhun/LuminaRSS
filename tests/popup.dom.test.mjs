/**
 * Popup smoke test: executes src/popup.js against the minimal DOM shim so its render
 * pass and click handlers are covered too. Any handler rejection fails the run.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { installGlobals } from './dom-shim.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const html = fs.readFileSync(path.join(ROOT, 'src/popup.html'), 'utf8');

const failures = [];
process.on('unhandledRejection', (err) => failures.push(err));

const store = new Map([
  ['settings', { lang: 'zh_CN', theme: 'system', refreshInterval: 30, maxArticlesPerFeed: 50 }],
  ['feeds', [{ id: 'f1', url: 'https://a.test/rss', title: 'A 订阅源', folder: '', icon: '' }]],
  ['articles', [
    { id: 'a1', feedId: 'f1', title: '未读一', read: false, starred: false, publishedAt: Date.now() - 60_000 },
    { id: 'a2', feedId: 'f1', title: '未读二', read: false, starred: false, publishedAt: Date.now() - 120_000 },
    { id: 'a3', feedId: 'f1', title: '已读', read: true, starred: false, publishedAt: Date.now() - 180_000 },
  ]],
  ['filterRules', []],
]);

const sent = [];
// Every `tabs.update` is recorded: the reuse path must focus an open reader without
// navigating it away from the article it is showing.
const tabUpdates = [];
let createdTabs = 0;
globalThis.chrome = {
  runtime: {
    id: 'test-extension',
    getURL: (p) => `chrome-extension://test/${p}`,
    sendMessage: async (message) => {
      sent.push(message);
      if (message?.type === 'ADD_FEED') return { ok: true, feed: { title: '新订阅源' } };
      if (message?.type === 'REFRESH_FEEDS') return { ok: true, newCount: 0, errors: [], skipped: 0 };
      return { ok: true, settings: store.get('settings') };
    },
    onMessage: { addListener() {} },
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
      async set(obj) { for (const [k, v] of Object.entries(obj)) store.set(k, v); },
      async remove(keys) { for (const key of Array.isArray(keys) ? keys : [keys]) store.delete(key); },
      async getKeys() { return [...store.keys()]; },
      async getBytesInUse() { return 512; },
    },
    onChanged: { addListener() {} },
  },
  action: {
    setBadgeText: async () => {},
    setBadgeBackgroundColor: async () => {},
    setBadgeTextColor: async () => {},
    setPopup: async () => {},
  },
  tabs: {
    // The popup runs on this tab, which advertises one feed (see `scripting` below).
    query: async () => ([{ id: 11, url: 'https://blog.test/post', active: true, currentWindow: true }]),
    update: async (id, props) => { tabUpdates.push({ id, props }); return {}; },
    create: async () => { createdTabs += 1; return { id: 7 }; },
    sendMessage: async () => ({ ok: true }),
  },
  windows: { update: async () => ({}) },
  scripting: {
    executeScript: async () => ([{
      frameId: 0,
      result: [{ url: 'https://blog.test/feed.xml', title: 'Blog feed', type: 'application/rss+xml' }],
    }]),
  },
};

const { doc } = installGlobals({ html, url: 'chrome-extension://test/popup.html' });
const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

await import('../src/popup.js');
await tick(30);

const byId = (id) => doc.getElementById(id);
const toast = byId('toast');
// The literal used to be pinned as a Chinese string. Rewording `genericError` then turned this
// assertion permanently true, silently retiring the "a failure path must not show the generic
// error" guard. Compare against the dictionary the UI actually uses.
const { t } = await import('../src/lib/i18n.js');
const expectNoError = (label) => {
  assert.notEqual(toast.textContent, t('genericError'), `${label} must not surface an error toast`);
  assert.equal(failures.length, 0, `${label} rejected: ${failures.map(String).join(' | ')}`);
};

// initial render
assert.equal(byId('unreadBadge').textContent, '2');
assert.equal(byId('unreadBadge').hidden, false);
assert.equal(byId('articleList').querySelectorAll('.article-item[data-article-id]').length, 2);
assert.equal(byId('emptyState').hidden, true);
// Feed discovery: the page's <link rel="alternate"> shows up with a one-click subscribe button
assert.equal(byId('detectedSection').hidden, false, 'the detected feeds panel is shown');
assert.equal(byId('detectedTitle').textContent, '当前页面发现的订阅源');
const detectedRows = byId('detectedList').querySelectorAll('.detected-item');
assert.equal(detectedRows.length, 1, 'the page feed is listed once');
assert.ok(detectedRows[0].textContent.includes('https://blog.test/feed.xml'));
const detectedBtn = detectedRows[0].querySelector('button');
assert.equal(detectedBtn.textContent, '订阅');
detectedBtn.dispatchEvent({ type: 'click', target: detectedBtn });
await tick(20);
const detectedAdd = sent.find((m) => m.type === 'ADD_FEED' && m.payload?.url === 'https://blog.test/feed.xml');
assert.ok(detectedAdd, 'the detected feed is subscribed with one click');
assert.equal(
  detectedAdd.payload.title,
  '',
  'the page title is not pinned as a custom feed name (the feed keeps its own title)'
);
expectNoError('subscribe from detected feed');
for (const id of ['themeToggleBtn', 'refreshBtn']) {
  assert.ok(byId(id).querySelector('svg'), `${id} renders an SVG icon`);
  assert.equal(byId(id).textContent.trim(), '', `${id} carries no text glyph`);
}
expectNoError('initial render');

byId('themeToggleBtn').dispatchEvent({ type: 'click' });
await tick(10);
assert.notEqual(toast.textContent, '');
expectNoError('theme toggle');

byId('langToggleBtn').dispatchEvent({ type: 'click' });
await tick(10);
assert.equal(byId('langToggleBtn').textContent, '中文', 'language toggle flips its label');
expectNoError('language toggle');

byId('refreshBtn').dispatchEvent({ type: 'click' });
await tick(20);
assert.ok(sent.some((m) => m.type === 'REFRESH_FEEDS'), 'refresh asks the background');
expectNoError('refresh');

byId('quickAddInput').value = 'https://new.example.com/feed.xml';
// Dispatched as a real browser would: the submit event is cancelable, and the handler must
// cancel it. Without `preventDefault()` the browser performs a GET of the popup's own URL, the
// document reloads, and the in-flight ADD_FEED feedback and its toast are lost.
const quickAddEvent = byId('quickAddForm').dispatchEvent({ type: 'submit', cancelable: true });
await tick(20);
assert.ok(sent.some((m) => m.type === 'ADD_FEED'), 'quick add sends ADD_FEED');
assert.equal(quickAddEvent.defaultPrevented, true, 'quick add cancels the form default action');
expectNoError('quick add');

const item = byId('articleList').querySelector('.article-item[data-article-id]');
item.dispatchEvent({ type: 'click', target: item });
await tick(20);
assert.equal(createdTabs, 1, 'opening an article must create the reader tab');
expectNoError('open reader from an article');

// The list is operable from the keyboard (Enter/Space), not only by clicking
globalThis.chrome.tabs.query = async () => ([]);
const keyboardItem = byId('articleList').querySelector('.article-item[data-article-id]');
assert.equal(keyboardItem.getAttribute('tabindex'), '0', 'unread items are keyboard reachable');
assert.equal(keyboardItem.getAttribute('role'), 'button');
keyboardItem.dispatchEvent({ type: 'keydown', key: 'Enter', target: keyboardItem });
await tick(20);
assert.equal(createdTabs, 2, 'Enter opens the article like a click');
expectNoError('open reader from the keyboard');

// Reuse path: an already-open reader tab must be focused instead of duplicated
globalThis.chrome.tabs.query = async () => ([
  { id: 9, url: 'chrome-extension://test/reader.html', windowId: 1 },
]);
const tabsBeforeReuse = createdTabs;
// Record what the popup asks the reused tab to do.
const tabMessages = [];
globalThis.chrome.tabs.sendMessage = async (id, msg) => { tabMessages.push({ id, msg }); return { ok: true }; };
byId('openReaderBtn').dispatchEvent({ type: 'click' });
await tick(20);
// A reused tab already ran `applyOpeningView` at its own first load, so the "start on unread"
// preference has to be re-applied now — otherwise the setting silently stopped working as soon
// as a reader tab existed (the popup merely focused it).
assert.ok(
  tabMessages.some((m) => m.msg?.type === 'SHOW_OPENING_VIEW'),
  'reusing a reader tab asks it to apply the opening view'
);
assert.equal(createdTabs, tabsBeforeReuse, 'an existing reader tab must be reused, not duplicated');
const reuseCall = tabUpdates.filter((call) => call.id === 9).pop();
assert.ok(reuseCall, 'the open reader tab is the one that gets focused');
assert.equal(
  reuseCall.props.url,
  undefined,
  'focusing an open reader must not navigate it: a bare reader.html URL reloaded the page and closed the article being read'
);
expectNoError('open reader (reuse)');

// Deep link into a reader that cannot take the jump yet (still booting) has to navigate.
globalThis.chrome.tabs.sendMessage = async () => ({ ok: false });
const deepTarget = byId('articleList').querySelector('.article-item[data-article-id]');
const updatesBeforeDeepLink = tabUpdates.length;
deepTarget.dispatchEvent({ type: 'click', target: deepTarget });
await tick(20);
const deepCall = tabUpdates.slice(updatesBeforeDeepLink).find((call) => call.props.url);
assert.ok(deepCall, 'a reader that did not confirm the jump is navigated to the deep link');
assert.match(deepCall.props.url, /reader\.html\?article=/, 'the deep link carries the article id');
assert.equal(createdTabs, tabsBeforeReuse, 'the jump still happens in the existing tab');

console.log(`POPUP DOM SMOKE PASSED: render, theme/language toggles, refresh, quick add, opening-view request on tab reuse (${sent.length} background messages).`);
