/**
 * Popup regression suite for the defects fixed in this round.
 *
 * Same bootstrap as `popup.dom.test.mjs`: `src/popup.js` is executed against the minimal DOM
 * shim with a `chrome` mock, so the assertions see what a real popup would paint and what it
 * would post to the background. Each scenario boots a *fresh* page — a new document plus a new
 * copy of the module (the import query makes Node evaluate it again), which is what opening the
 * popup again does; a single shared module instance would leak state between scenarios.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { installGlobals } from './dom-shim.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const popupHtml = fs.readFileSync(path.join(ROOT, 'src/popup.html'), 'utf8');
// Same module instance the popup imports, so the copy the assertions name is the copy it renders
// (the error/retry strings are shared keys, and pinning their literal text here would just
// duplicate the i18n table).
const { t } = await import('../src/lib/i18n.js');

const failures = [];
process.on('unhandledRejection', (err) => failures.push(err));

const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

// Identity checks are written as boolean comparisons on purpose: a shim `Element` is a cyclic
// object graph (every node reaches the whole document through `ownerDocument`), and when an
// `assert.equal` fails on two of them Node inspects both without a depth limit. The failure then
// allocates gigabytes instead of reporting, which is a hang, not a red test.

// Several scenarios break the store on purpose, and the popup logs a failed read with
// console.error. Capture those lines instead of printing a dozen stack traces: the popup's own
// console report is part of the fix (the failure is logged, not swallowed) and any line that is
// *not* one of these deliberate failures has to fail the run.
const logged = [];
console.error = (...args) => { logged.push(args.map(String).join(' ')); };

// ---------------------------------------------------------------- background mock
// `articleFlags` bit layout is private to storage.js; bit 0 is "read" (FLAG_READ).
const FLAG_READ = 1;
const now = Date.now();
const DETECTED = { url: 'https://blog.test/feed.xml', title: 'Blog feed', type: 'application/rss+xml' };

const sent = [];
const changeListeners = [];
let store = new Map();
// Every read of the store fails. This is the state that used to render as "you have no feeds".
let readsFail = false;
let replyFor = () => ({ ok: true, feed: { title: '新订阅源' } });
// Feeds the active tab advertises; `null` = the page cannot be inspected at all.
let pageFeeds = [{ ...DETECTED }];

globalThis.chrome = {
  runtime: {
    id: 'test-extension',
    getURL: (p) => `chrome-extension://test/${p}`,
    sendMessage: async (message) => {
      sent.push(message);
      return replyFor(message);
    },
    onMessage: { addListener() {} },
  },
  storage: {
    local: {
      async get(keys) {
        if (readsFail) throw new Error('storage unavailable');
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
    onChanged: { addListener: (fn) => changeListeners.push(fn) },
  },
  action: {
    setBadgeText: async () => {},
    setBadgeBackgroundColor: async () => {},
    setBadgeTextColor: async () => {},
    setPopup: async () => {},
  },
  tabs: {
    query: async () => ([{ id: 11, url: 'https://blog.test/post', active: true, currentWindow: true }]),
    update: async () => ({}),
    create: async () => ({ id: 7 }),
    sendMessage: async () => ({ ok: true }),
  },
  windows: { update: async () => ({}) },
  scripting: {
    executeScript: async () => {
      if (pageFeeds === null) throw new Error('cannot inspect this page');
      return [{ frameId: 0, result: pageFeeds }];
    },
  },
};

const feedRow = (id, url, extra = {}) => ({
  id, url, title: id.toUpperCase(), folder: '', icon: '', ...extra,
});

let articleSeq = 0;
const article = (feedId, extra = {}) => {
  articleSeq += 1;
  return {
    id: `a${articleSeq}`,
    feedId,
    title: `未读 ${articleSeq}`,
    read: false,
    starred: false,
    publishedAt: now - articleSeq * 60_000,
    ...extra,
  };
};

const baseSettings = { lang: 'zh_CN', theme: 'system', refreshInterval: 30, maxArticlesPerFeed: 50 };

let pageCount = 0;
/**
 * Boot one popup page with the given store contents and page feeds, and return its document.
 * `readFails` makes the very first read fail, which is the only way to reach the error state.
 */
async function bootPopup({
  feeds = [],
  articles = [],
  filterRules = [],
  detected = [{ ...DETECTED }],
  readFails = false,
} = {}) {
  store = new Map([
    ['settings', baseSettings],
    ['feeds', feeds],
    ['articles', articles],
    ['filterRules', filterRules],
  ]);
  changeListeners.length = 0;
  sent.length = 0;
  pageFeeds = detected;
  readsFail = readFails;
  replyFor = () => ({ ok: true, feed: { title: '新订阅源' } });
  const { doc } = installGlobals({ html: popupHtml, url: 'chrome-extension://test/popup.html' });
  await import(`../src/popup.js?page=${++pageCount}`);
  await tick(30);
  return doc;
}

const byId = (doc, id) => doc.getElementById(id);
const articleRows = (doc) => doc.querySelectorAll('#articleList .article-item[data-article-id]');
const detectedButtons = (doc) => doc.querySelectorAll('#detectedList button[data-detected-index]');
const addFeedMessages = () => sent.filter((m) => m.type === 'ADD_FEED');
function detectedButton(doc) {
  const btn = detectedButtons(doc)[0];
  assert.ok(btn, 'premise: the page feed is listed with a subscribe button');
  return btn;
}

// ---------------------------------------------------------------- 1. store dedupe rule
// The popup compared `normalizeFeedUrl(url).toLowerCase()`, but the store dedupes on
// `feedDedupeKey()`: a trailing slash is dropped and **only the host** is lower-cased. The two
// rules disagreed in both directions, which is what these four scenarios pin down.
{
  // "…/feed.xml/" in the store vs "…/feed.xml" advertised: the store says these are one feed, so
  // the popup must not offer a 订阅 button. It used to, and every click only re-toasted
  // "该订阅源已在列表中" while the button stayed enabled — an endless click loop.
  const doc = await bootPopup({ feeds: [feedRow('f1', 'https://blog.test/feed.xml/')] });
  const btn = detectedButton(doc);
  assert.equal(btn.disabled, true,
    'a stored "…/feed.xml/" is the same subscription as the advertised "…/feed.xml" (the store drops the trailing slash)');
  assert.equal(btn.textContent, '已订阅',
    'and the row says 已订阅 instead of offering a 订阅 that can only re-toast 该订阅源已在列表中');
  assert.equal(btn.classList.contains('btn-primary'), false,
    'a subscribed row keeps no primary-action emphasis, because there is nothing left to do');
  const addsBefore = addFeedMessages().length;
  btn.dispatchEvent({ type: 'click', target: btn });
  await tick(20);
  assert.equal(addFeedMessages().length, addsBefore,
    'clicking a subscribed row sends no ADD_FEED, so the click loop is gone');
}

{
  // "…/RSS" in the store vs "…/rss" advertised: only the host is case-insensitive, so these are
  // two different feeds. The old popup folded the whole URL and called the second one 已订阅,
  // making it impossible to subscribe at all.
  const doc = await bootPopup({
    feeds: [feedRow('f1', 'https://other.test/RSS')],
    detected: [{ url: 'https://other.test/rss', title: 'Other feed', type: '' }],
  });
  const btn = detectedButton(doc);
  assert.equal(btn.disabled, false,
    'a stored "…/RSS" is a different feed from an advertised "…/rss" (paths are case-sensitive), so the row stays subscribable');
  assert.equal(btn.textContent, '订阅',
    'and it offers 订阅 instead of claiming 已订阅 for a feed the store does not have');
}

{
  // `idBase` is the identity a feed was subscribed with and survives redirects; the background's
  // `isSameFeedUrl` compares it, so an advertised address that only matches `idBase` is subscribed.
  const doc = await bootPopup({
    feeds: [feedRow('f1', 'https://cdn.test/moved-feed', { idBase: 'https://blog.test/feed.xml' })],
  });
  const btn = detectedButton(doc);
  assert.equal(btn.disabled, true,
    'a stored feed whose idBase matches the advertised address counts as subscribed (the background checks idBase too)');
  assert.equal(btn.textContent, '已订阅',
    'so the row reports 已订阅 rather than offering a second subscription for the same identity');
}

{
  // The other half of the same rule: the host *is* case-insensitive (both sides run it through the
  // URL parser), so a differently-cased host is still one subscription.
  const doc = await bootPopup({ feeds: [feedRow('f1', 'https://BLOG.TEST/feed.xml')] });
  assert.equal(detectedButton(doc).disabled, true,
    'host case is folded on both sides, so "Blog.Test/feed.xml" and "blog.test/feed.xml" are one subscription');
}

// ---------------------------------------------------------------- 2. ALREADY_EXISTS converges
// The reply is the store's verdict: it holds the feed no matter how the local comparison went
// (a redirect target or an idBase the popup cannot see). The row has to end up 已订阅 even when
// the follow-up read fails and cannot repaint.
{
  const doc = await bootPopup({
    feeds: [feedRow('f1', 'https://blog.test/home')],
    articles: [article('f1', { id: 'a1' })],
  });
  const btn = detectedButton(doc);
  assert.equal(btn.disabled, false, 'premise: the local comparison does not match the advertised address');
  replyFor = (message) => (message.type === 'ADD_FEED' ? { ok: false, error: 'ALREADY_EXISTS' } : { ok: true });
  readsFail = true; // the store has it, but this popup cannot read it back
  btn.dispatchEvent({ type: 'click', target: btn });
  await tick(30);
  assert.equal(byId(doc, 'toast').textContent, '该订阅源已在列表中',
    'premise: the duplicate reply is reported to the user');
  assert.equal(btn.disabled, true,
    'an ALREADY_EXISTS reply converges the row to 已订阅 even though the local comparison found nothing');
  assert.equal(btn.textContent, '已订阅',
    'and the label follows it, instead of staying on 正在订阅 or reverting to a clickable 订阅');

  // A repaint that cannot re-read the store (the flags fast path) must keep that confirmation.
  readsFail = false;
  for (const fn of changeListeners) fn({ articleFlags: { newValue: { a1: FLAG_READ } } }, 'local');
  await tick(20);
  const rebuilt = detectedButton(doc);
  assert.ok(rebuilt !== btn, 'premise: the flags change rebuilt the detected list');
  assert.equal(rebuilt.disabled, true,
    'the confirmed duplicate stays subscribed across a repaint that did not re-read the store');
}

// ---------------------------------------------------------------- 3. failed load ≠ empty account
// A store that cannot be read used to be rendered from the initial, empty state: "还没有订阅源…"
// plus a silently missing unread badge. It has to be an error state with a way back instead.
{
  const doc = await bootPopup({
    feeds: [feedRow('f1', 'https://a.test/rss')],
    articles: [article('f1', { id: 'a1' })],
    detected: null,
    readFails: true,
  });
  const emptyText = byId(doc, 'emptyText');
  assert.equal(byId(doc, 'emptyState').hidden, false, 'premise: the empty panel is what an unreadable store paints into');
  assert.equal(emptyText.textContent, t('loadFailed'),
    'a store that cannot be read is reported as a load failure, not as a generic one');
  assert.notEqual(emptyText.textContent, t('noFeedsPopup'),
    'and never as "you have no subscriptions", which is what the initial empty state used to say');
  assert.equal(byId(doc, 'unreadBadge').hidden, true,
    'the unread count is unknown while no read has succeeded, and the error copy is what replaces its silent disappearance');
  const retry = byId(doc, 'retryLoadBtn');
  assert.equal(retry.hidden, false, 'the error state offers a retry affordance');
  assert.equal(retry.textContent, t('retry'), 'and it is labelled as a retry');

  readsFail = false;
  retry.dispatchEvent({ type: 'click' });
  await tick(40);
  assert.equal(retry.hidden, true, 'a successful retry removes the retry affordance together with the error state');
  assert.equal(byId(doc, 'emptyState').hidden, true, 'and the real state is painted instead of an empty panel');
  assert.equal(articleRows(doc).length, 1,
    'the unread article that was invisible during the failure is listed');
  assert.equal(byId(doc, 'unreadBadge').textContent, '1', 'and the unread badge comes back');
}

// ---------------------------------------------------------------- 4. a good render survives a bad read
// Once a snapshot is on screen, a failing read must not replace it: the rows are the only copy of
// the data the user is looking at, and the write that just succeeded must keep its own report.
{
  const doc = await bootPopup({
    feeds: [feedRow('f1', 'https://a.test/rss')],
    articles: [article('f1', { id: 'a1' }), article('f1', { id: 'a2' })],
    detected: null,
  });
  assert.equal(articleRows(doc).length, 2, 'premise: two unread articles are rendered');
  readsFail = true;
  for (const fn of changeListeners) fn({ feeds: { newValue: [] } }, 'local');
  await tick(30);
  assert.equal(articleRows(doc).length, 2,
    'a failed reread keeps the rows already on screen instead of replacing them with an error state');
  assert.equal(byId(doc, 'emptyState').hidden, true, 'and the panel does not turn into the error state');
  assert.equal(byId(doc, 'unreadBadge').textContent, '2', 'the badge keeps the last known count');
  assert.notEqual(byId(doc, 'toast').textContent, t('genericError'),
    'and no failure toast overrides what the last successful action reported');
  readsFail = false;
  for (const fn of changeListeners) fn({ feeds: { newValue: store.get('feeds') } }, 'local');
  await tick(30);
  assert.equal(articleRows(doc).length, 2, 'the next readable event still paints normally (the failure was not sticky)');
}

// ---------------------------------------------------------------- 5. badge cap matches the toolbar
// `updateUnreadBadge` (src/lib/storage.js) caps at 999+; the popup stopped at 99+, so one state
// produced two different numbers depending on where it was shown.
{
  const bulk = Array.from({ length: 1200 }, (_unused, i) => ({
    id: `bulk-${i}`,
    feedId: 'f1',
    title: `未读 ${i}`,
    read: false,
    starred: false,
    publishedAt: now - i * 1000,
  }));
  const doc = await bootPopup({ feeds: [feedRow('f1', 'https://a.test/rss')], articles: bulk, detected: null });
  assert.equal(byId(doc, 'unreadBadge').textContent, '999+',
    'the popup badge caps at 999+ like the toolbar badge, not at the old 99+');
  assert.equal(articleRows(doc).length, 8, 'premise: only the newest eight articles are painted');
}

// ---------------------------------------------------------------- 6. keyboard focus survives a repaint
// Every repaint runs `replaceChildren()` over both lists, and a storage change triggers one; a
// keyboard user tabbed to a row had the focus moved to <body> whenever anything was written.
{
  const doc = await bootPopup({
    feeds: [feedRow('f1', 'https://a.test/rss')],
    articles: [article('f1', { id: 'a1' }), article('f1', { id: 'a2' })],
  });
  const rows = articleRows(doc);
  assert.equal(rows.length, 2, 'premise: two article rows');
  const focusedRow = rows[1];
  focusedRow.focus();
  assert.ok(doc.activeElement === focusedRow, 'premise: the second article row holds the focus');

  // Another tab marking the *other* article read is enough to rebuild the whole list.
  for (const fn of changeListeners) fn({ articleFlags: { newValue: { a1: FLAG_READ } } }, 'local');
  await tick(20);
  const rebuiltRow = doc.querySelector('#articleList .article-item[data-article-id="a2"]');
  assert.ok(rebuiltRow && rebuiltRow !== focusedRow, 'premise: the list was rebuilt from scratch');
  assert.ok(doc.activeElement === rebuiltRow,
    'focus follows the rebuilt row of the same article instead of dropping to <body>');

  const focusedBtn = detectedButton(doc);
  focusedBtn.focus();
  assert.ok(doc.activeElement === focusedBtn, 'premise: the detected-feed button holds the focus');
  for (const fn of changeListeners) fn({ feeds: { newValue: store.get('feeds') } }, 'local');
  await tick(30);
  const rebuiltBtn = detectedButtons(doc)[0];
  assert.ok(rebuiltBtn && rebuiltBtn !== focusedBtn, 'premise: the detected list was rebuilt');
  assert.ok(doc.activeElement === rebuiltBtn,
    'focus follows the rebuilt detected-feed button, so subscribing by keyboard does not lose the position');
}

// ---------------------------------------------------------------- 7. quick-add lifecycle
// The submit button is the only feedback the form has: every path has to leave it in a usable
// state, and a success whose follow-up read fails must not strand it on 正在订阅.
{
  const doc = await bootPopup({ feeds: [], articles: [], detected: null });
  const form = byId(doc, 'quickAddForm');
  const input = byId(doc, 'quickAddInput');
  const btn = byId(doc, 'quickAddBtn');
  const submit = async (value) => {
    input.value = value;
    form.dispatchEvent({ type: 'submit' });
    await tick(25);
  };

  await submit('not a feed');
  assert.equal(addFeedMessages().length, 0, 'an invalid URL is rejected before ADD_FEED is sent');
  assert.equal(btn.disabled, false, 'premise: the button is still clickable after the local rejection');
  assert.equal(btn.textContent, '订阅', 'and keeps its 订阅 label');
  assert.equal(byId(doc, 'toast').textContent, '请输入有效的 http:// 或 https:// 订阅源链接',
    'premise: the invalid address is reported');

  replyFor = () => ({ ok: false, error: 'HTTP 500' });
  await submit('https://fail.test/feed.xml');
  assert.equal(btn.disabled, false, 'a failed fetch restores the quick-add button');
  assert.equal(btn.textContent, '订阅', 'with its 订阅 label, never stuck on 正在订阅');
  assert.equal(byId(doc, 'toast').textContent, '获取订阅源失败：服务器返回 500',
    'premise: the fetch failure is reported');

  replyFor = () => ({ ok: false, error: 'FEED_LIMIT' });
  await submit('https://limit.test/feed.xml');
  assert.equal(btn.disabled, false, 'a feed-limit refusal restores the quick-add button');
  assert.match(byId(doc, 'toast').textContent, /订阅源数量已达上限/,
    'premise: the limit is reported');

  // The write succeeds but the popup cannot read the store back: the button must still work, and
  // the user must still be told the subscription was created.
  replyFor = (message) => {
    if (message.type !== 'ADD_FEED') return { ok: true };
    readsFail = true;
    return { ok: true, feed: { title: '新订阅源' } };
  };
  await submit('https://ok.test/feed.xml');
  assert.equal(btn.disabled, false,
    'a success whose following reload fails must not leave the button disabled');
  assert.equal(btn.textContent, '订阅', 'nor stuck on 正在订阅');
  assert.equal(input.value, '', 'the accepted address is cleared from the field');
  assert.equal(byId(doc, 'toast').textContent, '已成功订阅「新订阅源」',
    'the success stays the message the user sees, not a generic failure produced by the failed read-back');
  readsFail = false;

  // Enter held down (or a double click) must not post the same address twice: the reply is held
  // here so both submits really do overlap.
  let releaseReply = null;
  replyFor = (message) => {
    if (message.type !== 'ADD_FEED') return { ok: true };
    return new Promise((resolve) => {
      releaseReply = () => resolve({ ok: true, feed: { title: '新订阅源' } });
    });
  };
  const addsBeforeRace = addFeedMessages().length;
  input.value = 'https://double.test/feed.xml';
  form.dispatchEvent({ type: 'submit' });
  form.dispatchEvent({ type: 'submit' });
  await tick(10);
  assert.equal(addFeedMessages().length, addsBeforeRace + 1,
    'a second submit while the first ADD_FEED is in flight is dropped instead of posting the address twice');
  releaseReply?.();
  await tick(30);
}

// ---------------------------------------------------------------- 8. detected-button lifecycle
// The one-click subscribe button carries its own state through three idle looks; a failure has to
// come back to 订阅 + primary emphasis, and a success must never stay on 正在订阅.
{
  const doc = await bootPopup({ feeds: [], articles: [], detected: [{ ...DETECTED }] });
  const btn = detectedButton(doc);

  replyFor = () => ({ ok: false, error: 'HTTP 503' });
  btn.dispatchEvent({ type: 'click', target: btn });
  await tick(25);
  assert.equal(btn.disabled, false, 'a failed fetch re-enables the detected-feed button');
  assert.equal(btn.textContent, '订阅', 'and restores its 订阅 label');
  assert.equal(btn.classList.contains('btn-primary'), true,
    'the primary emphasis comes back with the idle state, not a bare secondary button');
  assert.equal(byId(doc, 'toast').textContent, '获取订阅源失败：服务器返回 503',
    'premise: the failure is reported');

  replyFor = () => ({ ok: false, error: 'FEED_LIMIT' });
  btn.dispatchEvent({ type: 'click', target: btn });
  await tick(25);
  assert.equal(btn.disabled, false, 'a feed-limit refusal re-enables the detected-feed button too');
  assert.equal(btn.textContent, '订阅', 'and leaves no 正在订阅 behind');

  replyFor = (message) => {
    if (message.type !== 'ADD_FEED') return { ok: true };
    readsFail = true; // the subscription was created, the repaint cannot happen
    return { ok: true, feed: { title: '新订阅源' } };
  };
  btn.dispatchEvent({ type: 'click', target: btn });
  await tick(40);
  assert.equal(btn.disabled, true,
    'after a success the row really is subscribed, so disabled is the truthful state even though no repaint followed');
  assert.equal(btn.textContent, '已订阅', 'and it is never left on 正在订阅');
  readsFail = false;
}

// ---------------------------------------------------------------- settings-only change
// `POPUP_CHANGE_KEYS` included `settings`, so a theme/language/font write pulled the whole library
// back through `getStorageState()` — every article row, the flags table and the tombstone map —
// for a property that affects none of them. The reader has had the same split for a while.
{
  const doc = await bootPopup({
    feeds: [feedRow('f1', 'https://blog.test/rss')],
    articles: [article('f1'), article('f1')],
  });
  // Count how many article-bearing reads happen after the change.
  const realGet = globalThis.chrome.storage.local.get;
  const readKeys = [];
  globalThis.chrome.storage.local.get = async (keys) => {
    readKeys.push(keys === null || keys === undefined ? '*' : (Array.isArray(keys) ? keys.join(',') : keys));
    return realGet(keys);
  };
  store.set('settings', { ...baseSettings, theme: 'dark' });
  for (const fn of changeListeners) fn({ settings: { newValue: store.get('settings') } }, 'local');
  await tick(40);
  globalThis.chrome.storage.local.get = realGet;
  assert.equal(
    readKeys.some((keys) => keys === '*' || String(keys).includes('articles')),
    false,
    `a settings-only change must not re-read the article library (reads: ${readKeys.join(' | ')})`
  );
  assert.ok(readKeys.length > 0, 'premise: the change did trigger a read of the settings');
}

// ---------------------------------------------------------------- in-flight subscribe state
// `renderAll()` rebuilds the detected list from the store, so a repaint during an ADD_FEED repainted
// the row as a clickable 订阅 while its request was still running; a second click then posted a
// duplicate ADD_FEED and the user saw "该订阅源已在列表中" right after "已成功订阅".
{
  const doc = await bootPopup({ detected: [{ url: 'https://slow.test/feed', title: 'Slow', type: '' }] });
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  replyFor = async (message) => {
    if (message.type === 'ADD_FEED') {
      await gate;
      return { ok: true, feed: { title: '慢订阅源' } };
    }
    return { ok: true };
  };
  const btn = detectedButton(doc);
  btn.dispatchEvent({ type: 'click', target: btn });
  await tick(20);
  assert.equal(btn.disabled, true, 'premise: the row is disabled while the request is in flight');
  // Any unrelated repaint while the request is still running.
  for (const fn of changeListeners) {
    fn({ articleFlags: { newValue: {} } }, 'local');
  }
  await tick(20);
  const repainted = detectedButton(doc);
  assert.equal(repainted.disabled, true,
    'a repaint during an in-flight subscribe keeps the row disabled');
  assert.match(repainted.textContent, /正在订阅/,
    'and keeps it on 正在订阅 instead of offering a second 订阅 click');
  release();
  await tick(40);
  assert.equal(addFeedMessages().length, 1, 'exactly one ADD_FEED was sent');
}

assert.deepEqual(failures, [], `no popup handler may reject: ${failures.map(String).join(' | ')}`);
assert.ok(logged.length > 0, 'a failed store read is still logged to the console, not swallowed');
assert.deepEqual(
  logged.filter((line) => !line.includes('storage unavailable')),
  [],
  `only the deliberate storage failures may reach console.error (got: ${logged.join(' | ')})`
);

console.log(
  'POPUP REGRESSIONS PASSED: store dedupe rule in both directions (+ idBase, host case), '
  + 'ALREADY_EXISTS convergence without a repaint, failed-load error state with retry, '
  + 'last good render kept on a failed reread, 999+ badge cap, focus restoration for both lists, '
  + `quick-add and detected-button lifecycles on every path (${sent.length} background messages in the last page).`
);
