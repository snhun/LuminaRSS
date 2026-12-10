/**
 * Review fifteen — the first half of the reader (`src/reader.js` lines 1–2250).
 *
 * Two defects live in that range, and each section below asserts **both** directions: the shape
 * that used to leak is now retried and lands, *and* the behaviour the fix must not disturb still
 * holds (the guard still protects an explicit 标为未读, a normal auto-read still happens once).
 * Where the number is the point, the measurement from the reproduction is quoted in the comment
 * so a later regression is recognisable.
 *
 * The defects:
 *
 *   A2 — `explicitlyUnreadIds` leaked whenever a *different* read batch was in flight when the
 *        user pressed `m`. The guard exists to stop a failed auto-read batch from re-marking an
 *        article the user just marked unread, so its lifetime has to be tied to "a flush could
 *        still re-queue this id". Measured on the original: one attempt, card `is-read`, store
 *        `read = false`, no retry and no toast. Three doors reach it, all exercised below.
 *
 *   A4 — `refreshRelativeTimes()` wrote `textContent` and `title` on every rendered card once a
 *        minute whether or not the string had changed. Measured on the original at 300 cards:
 *        300 + 300 writes per pass, and the same 600 again on a second pass where nothing had
 *        changed at all.
 *
 * One process, one page: `src/lib/browser-api.js` captures `extApi` at module-eval time, so the
 * mock has to be installed before `reader.js` is imported and every section shares one page.
 * Sections therefore restore the fixture instead of re-booting, and each one says what it owns.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { installGlobals, Element } from './dom-shim.mjs';
import { t } from '../src/lib/i18n.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const readerHtml = fs.readFileSync(path.join(ROOT, 'src/reader.html'), 'utf8');

const FLAG_READ = 1;
const now = Date.now();
const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

/* =========================================================== storage fixture ==== */
const store = new Map();
const BASE_FEEDS = [
  {
    id: 'f1', url: 'https://a.test/rss', title: 'A 订阅源', folder: '科技',
    icon: '', etag: '', lastModified: '', lastFetched: 1000, lastError: '', failCount: 0,
  },
];
const BASE_ARTICLES = [
  { id: 'base1', feedId: 'f1', title: '基准一', link: 'https://a.test/b1', excerpt: '', author: '', publishedAt: now - 60_000 },
  { id: 'base2', feedId: 'f1', title: '基准二', link: 'https://a.test/b2', excerpt: '', author: '', publishedAt: now - 120_000 },
];

store.set('settings', {
  lang: 'zh_CN',
  theme: 'system',
  fontSize: 'medium',
  contentWidth: 'medium',
  clickAction: 'popup',
  listCollapsed: true,
  columnWidths: { sidebar: 260, list: 340 },
  refreshInterval: 30,
  notifyNew: false,
  // Off by default: a section that only opens an article must not produce a write of its own.
  // The auto-read sections turn it on explicitly.
  autoMarkRead: false,
  maxArticlesPerFeed: 80,
  autoPruneDays: 0,
  openUnread: false,
});
store.set('feeds', BASE_FEEDS.map((feed) => ({ ...feed })));
store.set('articles', BASE_ARTICLES.map((art) => ({ ...art })));
store.set('articleFlags', {});
store.set('filterRules', []);

/* ============================================================== chrome mock ==== */
const sent = [];
const storageListeners = [];
const heldReplies = new Map();
const failCounts = new Map();

/**
 * Hold every reply of `type` open until the returned function runs.
 *
 * Registered on `process.on('exit')` as well: a failing assertion throws out of the section that
 * opened the gate, and a message whose reply never resolves leaves the page's own promise pending
 * with its timers keeping the loop alive — the run would hang instead of reporting the failure.
 */
function holdReplies(type) {
  const queue = [];
  heldReplies.set(type, queue);
  const release = () => {
    heldReplies.delete(type);
    for (const fn of queue) fn();
  };
  process.on('exit', release);
  return release;
}

function failNext(type, times = 1) {
  failCounts.set(type, (failCounts.get(type) || 0) + times);
}

/**
 * Write to the mock store the way the real background does: the write lands, and *then*
 * `storage.onChanged` fires asynchronously. A mock that only answers the message hides the whole
 * flags-echo → `reloadState()` path the page really runs, and that path is exactly what makes the
 * guard-leak shapes reachable.
 */
function writeStore(obj) {
  for (const [key, value] of Object.entries(obj)) store.set(key, value);
  setTimeout(() => {
    for (const fn of storageListeners) {
      fn(Object.fromEntries(Object.keys(obj).map((k) => [k, { newValue: obj[k] }])), 'local');
    }
  }, 0);
}

function replyFor(message) {
  const type = message?.type;
  if (type === 'UPDATE_SETTINGS') {
    const patch = message.settings || {};
    const stored = store.get('settings') || {};
    const next = {
      ...stored,
      ...patch,
      columnWidths: { ...(stored.columnWidths || {}), ...(patch.columnWidths || {}) },
      builtinRuleState: { ...(stored.builtinRuleState || {}), ...(patch.builtinRuleState || {}) },
    };
    writeStore({ settings: next });
    return { ok: true, settings: next };
  }
  if (type === 'SET_ARTICLE_FLAGS') {
    const table = { ...(store.get('articleFlags') || {}) };
    let flags = Number(table[message.articleId]) || 0;
    const before = flags;
    if (message.read === true) flags |= FLAG_READ;
    if (message.read === false) flags &= ~FLAG_READ;
    if (message.starred === true) flags |= 2;
    if (message.starred === false) flags &= ~2;
    table[message.articleId] = flags;
    const exists = (store.get('articles') || []).some((art) => art.id === message.articleId);
    writeStore({ articleFlags: table });
    return { ok: true, found: exists, changed: flags !== before, flags };
  }
  if (type === 'MARK_ARTICLES_READ') {
    const table = { ...(store.get('articleFlags') || {}) };
    let found = 0;
    for (const id of message.articleIds || []) {
      if (!(store.get('articles') || []).some((art) => art.id === id)) continue;
      found += 1;
      table[id] = (Number(table[id]) || 0) | FLAG_READ;
    }
    writeStore({ articleFlags: table });
    return { ok: true, changed: found, found };
  }
  if (type === 'REFRESH_FEEDS') {
    writeStore({ feeds: (store.get('feeds') || []).map((feed) => ({ ...feed, lastFetched: Date.now() })) });
    return { ok: true, newCount: 0, errors: [], skipped: 0 };
  }
  return { ok: true };
}

globalThis.chrome = {
  runtime: {
    id: 'test-extension',
    getURL: (p) => `chrome-extension://test/${p}`,
    /**
     * Deliver one message the way the real worker does: the store effect happens on arrival, and
     * a held reply only delays the *receipt*. Holding must not reorder the write, or the mock
     * invents races the real background (which serialises every mutation) cannot produce.
     */
    sendMessage: async (message) => {
      sent.push(message);
      const type = message?.type;
      const failures = failCounts.get(type) || 0;
      let reply;
      if (failures > 0) {
        failCounts.set(type, failures - 1);
        reply = { ok: false, error: 'WORKER_RESTARTING' };
      } else {
        reply = replyFor(message);
      }
      const gate = heldReplies.get(type);
      if (gate) await new Promise((resolve) => { gate.push(resolve); });
      return reply;
    },
    onMessage: { addListener() {} },
    onInstalled: { addListener() {} },
    onStartup: { addListener() {} },
  },
  storage: {
    local: {
      async get(keys) {
        const list = keys === null || keys === undefined
          ? [...store.keys()]
          : (Array.isArray(keys) ? keys : [keys]);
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

/* ==================================================================== boot ==== */
const { doc } = installGlobals({
  html: readerHtml,
  url: 'chrome-extension://test/reader.html',
  windowExtras: {
    confirm: () => true,
    matchMedia: () => ({ matches: false, addEventListener() {} }),
  },
});
const byId = (id) => doc.getElementById(id);

const handlerErrors = [];
const originalError = console.error;
console.error = (...args) => {
  if (String(args[0]).includes('[Lumina RSS]')) handlerErrors.push(args[1]);
  originalError(...args);
};
process.on('unhandledRejection', (err) => handlerErrors.push(err));

await import('../src/reader.js');
await tick(60);

const cardIds = () => byId('articleList')
  .querySelectorAll('.article-card[data-article-id]')
  .map((card) => card.dataset.articleId);
const cardFor = (id) => byId('articleList')
  .querySelector(`.article-card[data-article-id="${CSS.escape(id)}"]`);
const navItem = (view) => byId('appShell').querySelectorAll(`.nav-item[data-view="${view}"]`)[0];
const flagsOf = (id) => Number((store.get('articleFlags') || {})[id]) || 0;
const flagsRead = (id) => (flagsOf(id) & FLAG_READ) !== 0;
const cardRead = (id) => Boolean(cardFor(id)?.classList.contains('is-read'));
const batchesCarrying = (id) => sent
  .filter((m) => m.type === 'MARK_ARTICLES_READ' && (m.articleIds || []).includes(id)).length;

/** Publish a storage change the way another context's write does. */
async function publish(changes, ms = 240) {
  for (const [key, value] of Object.entries(changes)) store.set(key, value);
  for (const fn of storageListeners) {
    fn(Object.fromEntries(Object.entries(changes).map(([k, v]) => [k, { newValue: v }])), 'local');
  }
  await tick(ms);
}

/**
 * Put the page back to a known state between sections.
 *
 * `autoMarkRead` is off, nothing is read and nothing is kept, and one nav click resets the list.
 * The trailing wait is longer than the flush timer plus one retry window, so a guard or a batch a
 * previous section left behind has settled before the next section measures anything.
 */
async function resetFixture({ articles, autoMarkRead = false, rules = [] } = {}) {
  store.set('feeds', BASE_FEEDS.map((feed) => ({ ...feed })));
  store.set('articles', (articles || BASE_ARTICLES).map((art) => ({ ...art })));
  store.set('articleFlags', {});
  store.set('filterRules', rules.map((rule) => ({ ...rule })));
  store.set('settings', {
    ...store.get('settings'),
    autoMarkRead,
    builtinRuleEdits: {},
    builtinRuleState: {},
  });
  await publish({ feeds: store.get('feeds') }, 120);
  await publish({ articles: store.get('articles') }, 200);
  await publish({ articleFlags: {} }, 160);
  await publish({ settings: store.get('settings') }, 160);
  navItem('all').dispatchEvent({ type: 'click' });
  await tick(200);
  // AUTO_READ_FLUSH_MS (800) + one retry window (2400) + slack.
  await tick(3400);
  // A section that armed a refusal but never reached the message that consumes it would leave
  // the failure queued for the *next* section's batch, which then looks like a product defect.
  // Failing here instead names the real cause.
  for (const [type, count] of failCounts) {
    assert.equal(count, 0, `the previous section left ${count} refused ${type} reply(s) unused`);
  }
}

/* ================================================================ A2 — door 1 ===
 *
 * The root-cause shape: a flush batch for article B is in flight (so `readFlushTimer` is already
 * `null`), the user opens A and presses `m` within the window, and the flush that was armed for A
 * then runs with an empty queue. `toggleArticleRead` had already removed A from `inflightReadIds`
 * before asking to be released, so the "something is in flight" test failed on *B* and the guard
 * stayed; B's success branch then deleted only its own ids, and with no timer and no queue left
 * nothing ever ran a flush again.
 *
 * Measured on the original: `MARK` carrying A attempted once, then silence — card `is-read`,
 * store `read = false`. After the fix: attempted twice, the retry lands, and both agree.
 */
{
  const articles = [
    { id: 'kA', feedId: 'f1', title: '甲文章', link: 'https://a.test/A', excerpt: '', author: '', publishedAt: now - 60_000 },
    { id: 'kB', feedId: 'f1', title: '乙文章', link: 'https://a.test/B', excerpt: '', author: '', publishedAt: now - 120_000 },
  ];
  await resetFixture({ articles, autoMarkRead: true });

  // 1. B's auto-read batch goes out and its reply is held: the timer is now cleared while the
  //    batch is still in flight — the exact precondition.
  const gate = holdReplies('MARK_ARTICLES_READ');
  cardFor('kB').click();
  await tick(1000);

  // 2. Open A (this arms a timer for A) and undo it with `m`, which leaves a guard behind that
  //    `releaseGuardIfIdle` refuses to drop because B is in flight.
  cardFor('kA').click();
  await tick(120);
  cardFor('kA').focus();
  doc.dispatchEvent({ type: 'keydown', key: 'm' });
  await tick(200);
  assert.equal(flagsRead('kA'), false, 'premise: `m` undid the auto-mark in the store');

  // 3. A's armed timer fires with an empty queue — the branch that has to release the guard.
  await tick(1000);
  // …and B's batch then settles successfully, which is the point at which nothing is left to
  // clear A's guard in the original.
  gate();
  await tick(1400);

  // 4. Reopen A and refuse exactly one batch. The retry is the only way the id comes back, and it
  //    only exists if the guard was released.
  const before = batchesCarrying('kA');
  failNext('MARK_ARTICLES_READ', 1);
  cardFor('kA').click();
  await tick(1200);
  const first = batchesCarrying('kA') - before;
  await tick(3200); // one retry window
  const total = batchesCarrying('kA') - before;

  assert.equal(first, 1, 'premise: the first attempt was sent (and refused)');
  assert.ok(total >= 2,
    `the refused auto-read is retried instead of being dropped (measured ${total} attempt(s)); `
    + 'a leaked guard blocks the re-queue, the queue stays empty and the next flush returns silently');
  assert.equal(flagsRead('kA'), true, 'and the retry really wrote it: the store agrees with the card');
  assert.equal(cardRead('kA'), true, 'the card still shows read — the two never contradict each other');
}

/* ================================================================ A2 — door 2 ===
 *
 * The same leak reached through the give-up branch: article A's guard is added while a *different*
 * article's batch is the one that exhausts its retry budget. The give-up branch deletes only its
 * own batch's ids and returns, and with no timer left nothing else ever runs.
 *
 * Measured on the original: after the give-up, reopening A produced one attempt and then nothing.
 * After the fix: the give-up releases the guard, so A is retried and lands.
 */
{
  const articles = [
    { id: 'gA', feedId: 'f1', title: '甲文章', link: 'https://a.test/GA', excerpt: '', author: '', publishedAt: now - 60_000 },
    { id: 'gB', feedId: 'f1', title: '乙文章', link: 'https://a.test/GB', excerpt: '', author: '', publishedAt: now - 120_000 },
  ];
  await resetFixture({ articles, autoMarkRead: true });

  // 1. Open A and press `m` inside the 800 ms window: the queue empties but the timer is still
  //    armed, so `releaseGuardIfIdle` keeps the guard (that is its documented job).
  cardFor('gA').click();
  await tick(80);
  cardFor('gA').focus();
  doc.dispatchEvent({ type: 'keydown', key: 'm' });
  await tick(80);

  // 2. Open B before A's timer fires: B joins the same batch, and because a timer is already
  //    armed the retry budget is *not* reset for it.
  cardFor('gB').click();
  await tick(60);

  // 3. B's batch fails until the retry budget is exhausted (three attempts).
  failNext('MARK_ARTICLES_READ', 3);
  await tick(800 + 2400 + 2400 + 1200);

  // 4. Reopen A with one transient failure: the guard must be gone, or the re-queue is skipped.
  const before = batchesCarrying('gA');
  failNext('MARK_ARTICLES_READ', 1);
  cardFor('gA').click();
  await tick(1200);
  const first = batchesCarrying('gA') - before;
  await tick(3200);
  const total = batchesCarrying('gA') - before;

  assert.equal(first, 1, 'premise: the first attempt after the give-up was sent');
  assert.ok(total >= 2,
    `a guard added before an unrelated batch gave up is released (measured ${total} attempt(s)); `
    + 'the give-up branch deletes only its own ids and leaves no timer behind');
  assert.equal(flagsRead('gA'), true, 'the retried write landed');
  assert.equal(cardRead('gA'), true, 'and the card agrees with the store');
}

/* ================================================================ A2 — door 3 ===
 *
 * The third door, found while fixing the first two: a *bulk* read (全部已读 / 整源已读) registers
 * its ids in `inflightReadIds` too, but a bulk batch never re-queues anything and none of its
 * handlers runs the release. Blocking the guard on that shared set therefore kept it alive with
 * no timer, no queue and no bulk handler left to clear it.
 *
 * Measured before this part of the fix: one attempt, card `is-read`, store `read = false`.
 */
{
  const articles = [
    { id: 'xA', feedId: 'f1', title: '甲文章', link: 'https://a.test/XA', excerpt: '', author: '', publishedAt: now - 60_000 },
    { id: 'xB', feedId: 'f1', title: '乙文章', link: 'https://a.test/XB', excerpt: '', author: '', publishedAt: now - 120_000 },
  ];
  await resetFixture({ articles, autoMarkRead: true });

  // 1. 全部已读 is in flight and held: its ids sit in `inflightReadIds` for the whole window.
  const gate = holdReplies('MARK_ARTICLES_READ');
  byId('markAllReadBtn').click();
  await tick(120);

  // 2. Open A and undo it. `releaseGuardIfIdle` sees the bulk batch in flight and refuses.
  cardFor('xA').click();
  await tick(120);
  cardFor('xA').focus();
  doc.dispatchEvent({ type: 'keydown', key: 'm' });
  await tick(200);

  // 3. A's flush timer fires with an empty queue while the bulk batch is still in flight, then the
  //    bulk batch settles. Neither used to release the guard.
  await tick(1000);
  gate();
  await tick(1400);

  // 4. Reopen A with one transient failure.
  const before = batchesCarrying('xA');
  failNext('MARK_ARTICLES_READ', 1);
  cardFor('xA').click();
  await tick(1200);
  const first = batchesCarrying('xA') - before;
  await tick(3200);
  const total = batchesCarrying('xA') - before;

  assert.equal(first, 1, 'premise: the first attempt was sent');
  assert.ok(total >= 2,
    `a bulk batch in flight no longer pins the guard (measured ${total} attempt(s)); `
    + 'only a flush batch can re-queue an id, and no bulk handler ever releases the guard');
  assert.equal(flagsRead('xA'), true, 'the retried write landed');
  assert.equal(cardRead('xA'), true, 'and the card agrees with the store');
}

/* ============================================== A2 — the guard still protects ====
 *
 * The other direction, and the reason the guard exists at all: an auto-read batch that is already
 * in flight must not re-mark an article the user just pressed `m` on. The batch fails, the
 * re-queue loop must skip that id, and the store must stay unread — otherwise the explicit undo
 * is silently overridden seconds later.
 */
{
  const articles = [
    { id: 'p1', feedId: 'f1', title: '保护一', link: 'https://a.test/p1', excerpt: '', author: '', publishedAt: now - 60_000 },
  ];
  await resetFixture({ articles, autoMarkRead: true });

  // Open the article; its batch is *refused* and its reply held, so the failure is already
  // decided when the user undoes it. The refusal is what reaches the re-queue loop.
  failNext('MARK_ARTICLES_READ', 1);
  const gate = holdReplies('MARK_ARTICLES_READ');
  cardFor('p1').click();
  await tick(1000);
  cardFor('p1').focus();
  doc.dispatchEvent({ type: 'keydown', key: 'm' });
  await tick(200);
  assert.equal(flagsRead('p1'), false, 'premise: the toggle wrote read = false');

  // The in-flight batch settles as refused: its re-queue loop must skip this id, because the
  // user has since said the article is unread.
  gate();
  await tick(2400 + 2400 + 800);

  assert.equal(flagsRead('p1'), false,
    'an explicit 标为未读 is never overwritten by a refused batch that is re-queued for a retry');
  assert.equal(cardRead('p1'), false, 'and the card still shows unread, like the store');
}

/* ============================================ A2 — a normal auto-read is untouched ===
 *
 * No failure, no toggle: opening an unread article marks it read exactly once, in one batch. This
 * is the behaviour every other section's timing depends on, so it is asserted on its own.
 */
{
  const articles = [
    { id: 'n1', feedId: 'f1', title: '正常一', link: 'https://a.test/n1', excerpt: '', author: '', publishedAt: now - 60_000 },
    { id: 'n2', feedId: 'f1', title: '正常二', link: 'https://a.test/n2', excerpt: '', author: '', publishedAt: now - 120_000 },
  ];
  await resetFixture({ articles, autoMarkRead: true });

  const before = batchesCarrying('n1');
  cardFor('n1').click();
  await tick(1200);
  const attempts = batchesCarrying('n1') - before;

  assert.equal(attempts, 1, 'an auto-read that is never refused is sent exactly once — no spurious retry');
  assert.equal(flagsRead('n1'), true, 'and it landed');
  assert.equal(cardRead('n1'), true, 'the card agrees');
  assert.equal(flagsRead('n2'), false, 'an article that was never opened stays unread');
}

/* ================================================== A4 — the minute pass is guarded ===
 *
 * `refreshRelativeTimes()` runs once a minute over every rendered card. `[data-card-time]` is not
 * a live region, so the defect was pure cost — but assigning an identical string still replaces
 * the child node, and the page already guards its other two per-render writes for that reason.
 *
 * Measured on the original at 300 cards: 300 `textContent` + 300 `setAttribute` writes per pass,
 * and the same 600 again on a pass where nothing had changed. After the fix: 0 and 0.
 */
{
  // One page: `PAGE_SIZE` cards is the largest set a single render paints without paging, and
  // the pass is linear in rendered cards, so this is the shape that matters.
  const CARD_COUNT = 100;
  const articles = Array.from({ length: CARD_COUNT }, (_v, i) => ({
    id: `t${i}`, feedId: 'f1', title: `文章 ${i}`, link: `https://a.test/t${i}`,
    excerpt: '', author: '', publishedAt: now - i * 60_000,
  }));
  await resetFixture({ articles, autoMarkRead: false });

  // Instrument the two property writes the pass can make. `setAttribute` is the setter both
  // `title` and `hidden` go through in this DOM, so the count covers them together.
  const counters = { text: 0, attr: 0 };
  const textDesc = Object.getOwnPropertyDescriptor(Element.prototype, 'textContent');
  const realSetAttribute = Element.prototype.setAttribute;
  Object.defineProperty(Element.prototype, 'textContent', {
    get: textDesc.get,
    set(value) {
      counters.text += 1;
      textDesc.set.call(this, value);
    },
    configurable: true,
  });
  Element.prototype.setAttribute = function counted(name, value) {
    counters.attr += 1;
    return realSetAttribute.call(this, name, value);
  };
  const resetCounters = () => { counters.text = 0; counters.attr = 0; };
  /** Run one minute pass with the clock exactly as it is. */
  const minutePass = () => { doc.dispatchEvent({ type: 'visibilitychange' }); };

  try {
    const timeNodes = () => byId('articleList').querySelectorAll('[data-card-time]');
    assert.equal(timeNodes().length, CARD_COUNT, 'premise: every rendered card tracks a time node');

    // --- direction 1: nothing changed, so nothing is written -------------------
    minutePass(); // settle: the first pass may legitimately write (the clock moved since boot)
    await tick(60);
    resetCounters();
    minutePass();
    assert.equal(counters.text, 0,
      'a minute pass with an unchanged clock writes no textContent at all '
      + `(measured ${counters.text} for ${CARD_COUNT} cards; the original wrote ${CARD_COUNT})`);
    assert.equal(counters.attr, 0,
      `…and no title/hidden attribute either (measured ${counters.attr}; the original wrote ${CARD_COUNT})`);

    // --- direction 2: the clock really crosses a minute, so it must write ------
    // `formatRelativeTime` is minute-granular and reads `Date.now()`. Advancing the clock inside
    // the synchronous dispatch is the only way to test "the value really changed" without waiting
    // a real minute, and it keeps the rest of the page on the real clock.
    const realNow = Date.now;
    resetCounters();
    Date.now = () => realNow() + 3 * 60_000;
    try {
      minutePass();
    } finally {
      Date.now = realNow;
    }
    await tick(60);
    assert.ok(counters.text > 0,
      'a pass whose relative time really changed still writes (the guard must not freeze the labels)');
    assert.equal(counters.attr, 0,
      'only the text changed: the absolute title did not, so its write is still skipped');
    const sample = timeNodes()[0];
    assert.match(sample.textContent, /\d/, 'the label now shows the advanced time');

    // --- direction 3: an invalid timestamp keeps the node hidden ---------------
    const invalid = articles.map((art, i) => (
      i === 0 ? { ...art, publishedAt: 0 } : { ...art }
    ));
    await publish({ articles: invalid }, 300);
    const invalidNode = cardFor('t0')?.querySelector('[data-card-time]');
    assert.ok(invalidNode, 'premise: the card for the invalid article is rendered');
    assert.equal(invalidNode.textContent, '', 'an invalid timestamp formats to the empty string');
    assert.equal(invalidNode.hidden, true,
      'and the node is hidden, so the CSS-drawn "·" separator is not left dangling');
    resetCounters();
    minutePass();
    assert.equal(counters.text, 0, 'a pass over an unchanged invalid timestamp writes nothing');
    assert.equal(counters.attr, 0, 'and does not flip `hidden` back and forth');
    assert.equal(invalidNode.hidden, true, 'the node is still hidden');
    assert.equal(
      cardFor('t1')?.querySelector('[data-card-time]')?.hidden, false,
      'a dated article in the same pass stays visible — the hidden flag is per node, not global'
    );
  } finally {
    Object.defineProperty(Element.prototype, 'textContent', textDesc);
    Element.prototype.setAttribute = realSetAttribute;
  }
}

/* =================================================================== summary ==== */
assert.deepEqual(handlerErrors, [], `no render/handler errors were logged: ${handlerErrors.length}`);

console.log(
  'REVIEW FIFTEEN READER (first half) PASSED: a guard left behind by a toggle is released when '
  + 'its flush, the give-up branch, or an unrelated bulk batch settles (three doors, each retried '
  + 'and written), the guard still protects an explicit 标为未读 from an in-flight batch, a normal '
  + 'auto-read is still sent exactly once, and the minute relative-time pass writes nothing when '
  + `nothing changed while a real minute boundary still repaints (${sent.length} background messages).`
);
