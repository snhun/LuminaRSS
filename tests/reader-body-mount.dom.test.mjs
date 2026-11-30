/**
 * The reading pane's body mount.
 *
 * The reader sanitises article HTML twice: once as a string (`sanitizeHtml`, on the stored
 * body) and once on the parsed tree (`scrubDomSubtree`). The second pass only exists because
 * the regex pass cannot see everything a browser will — but nothing exercised it: the DOM
 * shim's `DOMParser` returned an empty body, so `mountSafeArticleHtml` scrubbed nothing and
 * every assertion about a mounted body was vacuous. This test seeds real `body:<id>` entries
 * and inspects what actually ends up in the pane.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { installGlobals } from './dom-shim.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const html = fs.readFileSync(path.join(ROOT, 'src/reader.html'), 'utf8');
const now = Date.now();

const store = new Map();
store.set('settings', {
  lang: 'zh_CN', theme: 'system', fontSize: 'medium', contentWidth: 'medium',
  clickAction: 'popup', listCollapsed: true, columnWidths: { sidebar: 260, list: 340 },
  refreshInterval: 30, notifyNew: false, autoMarkRead: false, maxArticlesPerFeed: 80,
});
store.set('feeds', [{ id: 'f1', url: 'https://a.test/rss', title: 'A 订阅源', folder: '', icon: '', lastFetched: 0, lastError: '', failCount: 0 }]);
store.set('articles', [
  { id: 'rich', feedId: 'f1', title: '富文本', link: 'https://a.test/rich', excerpt: '摘要', author: '', publishedAt: now, read: false, starred: false },
  { id: 'raw', feedId: 'f1', title: '裸文本标签', link: 'https://a.test/raw', excerpt: '摘要', author: '', publishedAt: now - 1000, read: false, starred: false },
  { id: 'relative', feedId: 'f1', title: '相对链接', link: 'https://a.test/post/1', excerpt: '摘要', author: '', publishedAt: now - 2000, read: false, starred: false },
]);
store.set('filterRules', []);
// Real bodies, as the background would have cached them.
store.set('body:rich', '<h2>Title</h2><p>Body with <b>bold</b> and <a href="https://x.example/">a link</a>.</p>'
  + '<ul><li>one</li><li>two</li></ul><pre><code>const a = 1;</code></pre>'
  + '<img src="https://cdn.example/a.jpg" alt="pic">');
// Raw-text elements: their content is not markup, and <plaintext> never closes.
store.set('body:raw', '<p>before</p><b>bold</b><p>after</p><plaintext><b>swallowed</b><xmp><i>x</i></xmp>'
  + '<listing><b>l</b></listing><noembed><b>n</b></noembed><noframes><b>f</b></noframes>');
// A relative href must be resolved against the article's own address, not the extension page.
store.set('body:relative', '<p><a href="/other">other</a> <img src="/pic.jpg" alt=""></p>');

const storageListeners = [];
globalThis.chrome = {
  runtime: {
    id: 'test-extension',
    getURL: (p) => `chrome-extension://test/${p}`,
    sendMessage: async () => ({ ok: true }),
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
const open = async (articleId) => {
  byId('articleList').querySelector(`[data-article-id="${articleId}"]`)?.click();
  await tick(60);
};
const tagsInPane = () => [...byId('readerBody').querySelectorAll('*')].map((el) => el.tagName.toLowerCase());

// ---------------------------------------------------------------- 1. rich text mounts
await open('rich');
assert.equal(byId('articleReader').hidden, false, 'the reading pane opened');
assert.ok(byId('readerBody').childNodes.length > 0, 'the stored body is mounted, not left empty');
const richTags = tagsInPane();
for (const expected of ['h2', 'p', 'b', 'a', 'ul', 'li', 'pre', 'code', 'img']) {
  assert.ok(richTags.includes(expected), `<${expected}> survives the two sanitising passes`);
}
// The link is rewritten to open safely in a new tab.
const link = byId('readerBody').querySelector('a');
assert.equal(link.getAttribute('target'), '_blank');
assert.match(link.getAttribute('rel'), /noopener/);

// ---------------------------------------------------------------- 2. raw-text elements gone
await open('raw');
const rawTags = tagsInPane();
for (const banned of ['plaintext', 'xmp', 'listing', 'noembed', 'noframes']) {
  assert.equal(rawTags.includes(banned), false, `<${banned}> is removed by the DOM pass`);
}
const rawText = byId('readerBody').textContent;
assert.ok(rawText.includes('before'), 'text before the raw-text element survives');
assert.ok(rawText.includes('after'), 'and so does text after it — <plaintext> no longer swallows the rest');

// ---------------------------------------------------------------- 3. relative URLs resolve
await open('relative');
const relLink = byId('readerBody').querySelector('a');
assert.equal(
  relLink.getAttribute('href'),
  'https://a.test/other',
  'a relative href is resolved against the article, not the extension page'
);
const relImg = byId('readerBody').querySelector('img');
assert.equal(relImg.getAttribute('src'), 'https://a.test/pic.jpg', 'and so is a relative image');

// ---------------------------------------------------------------- 4. body cache + invalidation
// Re-opening the same article must not re-read storage (the body is cached).
let reads = 0;
const realGet = globalThis.chrome.storage.local.get;
globalThis.chrome.storage.local.get = async (keys) => { reads += 1; return realGet(keys); };
await open('rich');
assert.equal(reads, 0, 're-opening a cached article reads nothing from storage');
globalThis.chrome.storage.local.get = realGet;

// A background rewrite of that body invalidates the cache and re-renders.
store.set('body:rich', '<p>rewritten body</p>');
for (const fn of storageListeners) fn({ 'body:rich': { newValue: '<p>rewritten body</p>' } }, 'local');
await tick(60);
assert.ok(
  byId('readerBody').textContent.includes('rewritten body'),
  'a body rewritten by a refresh is picked up without reopening the article'
);

assert.equal(handlerErrors.length, 0, `the body mount threw: ${handlerErrors.map(String).join(' | ')}`);

console.log('READER BODY MOUNT PASSED: rich text, raw-text stripping, relative URLs, body cache');
