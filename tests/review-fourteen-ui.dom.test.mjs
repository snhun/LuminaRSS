/**
 * Review fourteen — the UI half.
 *
 * Seventeen defects that live *between* two renders of the real page, plus one contrast failure
 * in the stylesheet. Each was reproduced first by driving `src/reader.js` / `src/lib/view.js`
 * against `tests/dom-shim.mjs`, against a pristine copy of the tree, and then re-measured after
 * the fix; every section below asserts **both** directions — the defect is gone *and* the
 * behaviour the fix must not disturb still holds. Where the measured number is the point, the
 * number from the reproduction is quoted in the comment so a later regression is recognisable.
 *
 * The shim is not a browser. Two of its differences matter here and are handled explicitly at
 * the point where they matter:
 *   * `focus()` on a *disabled* element succeeds. A browser blurs the focused control the moment
 *     it becomes disabled, and that blur is the entire cause of F6 — so section 6 calls
 *     `el.blur()` at exactly the moment a browser would, and says so.
 *   * hiding a popup does not blur the focused item inside it. Section 9 blurs explicitly for
 *     the same reason.
 * Neither workaround weakens the assertion: what is tested is what the page does *after* the
 * browser has done its part.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { installGlobals } from './dom-shim.mjs';
import { t } from '../src/lib/i18n.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const readerHtml = fs.readFileSync(path.join(ROOT, 'src/reader.html'), 'utf8');
const readerCss = fs.readFileSync(path.join(ROOT, 'src/reader.css'), 'utf8');
const themeCss = fs.readFileSync(path.join(ROOT, 'src/styles/theme.css'), 'utf8');
const readerSource = fs.readFileSync(path.join(ROOT, 'src/reader.js'), 'utf8');
const viewSource = fs.readFileSync(path.join(ROOT, 'src/lib/view.js'), 'utf8');

const FLAG_READ = 1;
const FLAG_EXEMPT = 4;
const now = Date.now();

/* =========================================================== storage fixture ==== */
const store = new Map();
/** The feeds the fixture starts with; a section that deletes one gets them back. */
const BASE_FEEDS = [
  {
    id: 'f1', url: 'https://a.test/rss', title: 'A 订阅源', folder: '科技',
    icon: '', etag: '', lastModified: '', lastFetched: 1000, lastError: '', failCount: 0,
  },
  {
    id: 'f2', url: 'https://b.test/rss', title: 'B 订阅源', folder: '科技',
    icon: '', etag: '', lastModified: '', lastFetched: 2000, lastError: '', failCount: 0,
  },
];
const BASE_ARTICLES = [
  { id: 'u1', feedId: 'f1', title: '未读一', link: 'https://a.test/1', excerpt: '摘要一', author: '作者', publishedAt: now - 60_000 },
  { id: 'u2', feedId: 'f1', title: '未读二', link: 'https://a.test/2', excerpt: '摘要二', author: '', publishedAt: now - 120_000 },
  { id: 'u3', feedId: 'f1', title: '未读三', link: 'https://a.test/3', excerpt: '', author: '', publishedAt: now - 180_000 },
  { id: 'u4', feedId: 'f2', title: '未读四', link: 'https://b.test/4', excerpt: '', author: '', publishedAt: now - 240_000 },
  { id: 'u5', feedId: 'f2', title: '未读五', link: 'https://b.test/5', excerpt: '', author: '', publishedAt: now - 300_000 },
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
  // Off by default so a section can open an article without producing a write of its own; the
  // auto-read sections turn it on.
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
/** Per-type concurrency high-water mark: how many writes of one type were open at once. */
const inflight = new Map();
const maxInflight = new Map();
/** Types whose next replies are held open, so "a write in flight" is a real window. */
const heldReplies = new Map();
/** Types refused for the next N calls, to exercise the retry/rollback paths. */
const failCounts = new Map();

/**
 * Hold every reply of `type` open until the returned function is called.
 *
 * The release is also registered for `process.on('exit')`: a *failing* assertion throws out of the
 * section that opened the gate, and the held message would then never resolve — the page's own
 * promise stays pending, its timers keep the loop alive, and the whole run hangs instead of
 * reporting the failure. A test that cannot fail cleanly is worse than no test, so the gate always
 * lets go. (This is what made the first baseline run of this suite hang.)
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

function flagsReply(message) {
  const table = { ...(store.get('articleFlags') || {}) };
  let flags = Number(table[message.articleId]) || 0;
  if (message.read === true) flags |= 1;
  if (message.read === false) flags &= ~1;
  if (message.starred === true) flags |= 2;
  if (message.starred === false) flags &= ~2;
  if (message.filterExempt === true) flags |= 4;
  if (message.filterExempt === false) flags &= ~4;
  table[message.articleId] = flags;
  store.set('articleFlags', table);
  return { ok: true, found: true, changed: true, flags };
}

function replyFor(message) {
  const type = message?.type;
  if (type === 'UPDATE_SETTINGS') {
    // Deep-merge the two nested fields the way `saveSettings()` does: a shallow spread here would
    // replace the whole `builtinRuleState` map and hide the very race section 8 is about.
    const patch = message.settings || {};
    const stored = store.get('settings') || {};
    const edits = { ...(stored.builtinRuleEdits || {}) };
    for (const [ruleId, edit] of Object.entries(patch.builtinRuleEdits || {})) {
      if (edit === null) delete edits[ruleId];
      else if (edit && typeof edit === 'object') edits[ruleId] = edit;
    }
    const next = {
      ...stored,
      ...patch,
      columnWidths: { ...(stored.columnWidths || {}), ...(patch.columnWidths || {}) },
      builtinRuleState: { ...(stored.builtinRuleState || {}), ...(patch.builtinRuleState || {}) },
      builtinRuleEdits: edits,
    };
    store.set('settings', next);
    return { ok: true, settings: next };
  }
  if (type === 'SAVE_FILTER_RULES') {
    const rules = message.rules || [];
    store.set('filterRules', rules);
    return { ok: true, filterRules: rules, articlesChanged: false };
  }
  if (type === 'SET_ARTICLE_FLAGS') return flagsReply(message);
  if (type === 'MARK_ARTICLES_READ') {
    const table = { ...(store.get('articleFlags') || {}) };
    for (const id of message.articleIds || []) table[id] = (Number(table[id]) || 0) | FLAG_READ;
    store.set('articleFlags', table);
    return { ok: true, changed: true };
  }
  if (type === 'UPDATE_FEED') {
    const feed = (store.get('feeds') || []).find((f) => f.id === message.feedId);
    if (feed) {
      // The worker's rule: a `title` key means "the user supplied this name"; `''` clears it.
      if (Object.hasOwn(message, 'title')) {
        feed.title = message.title;
        if (message.title) feed.customTitle = true;
        else delete feed.customTitle;
      }
      feed.folder = message.folder;
    }
    return { ok: true };
  }
  if (type === 'DELETE_FEED') {
    store.set('feeds', (store.get('feeds') || []).filter((f) => f.id !== message.feedId));
    return { ok: true };
  }
  if (type === 'REFRESH_FEEDS') {
    store.set('feeds', (store.get('feeds') || []).map((feed) => (
      message.feedId && feed.id !== message.feedId ? feed : { ...feed, lastFetched: Date.now() }
    )));
    return { ok: true, newCount: 0, errors: [], skipped: 0 };
  }
  return { ok: true };
}

globalThis.chrome = {
  runtime: {
    id: 'test-extension',
    getURL: (p) => `chrome-extension://test/${p}`,
    sendMessage: async (message) => {
      sent.push(message);
      const type = message?.type;
      const open = (inflight.get(type) || 0) + 1;
      inflight.set(type, open);
      maxInflight.set(type, Math.max(maxInflight.get(type) || 0, open));
      try {
        const gate = heldReplies.get(type);
        if (gate) await new Promise((resolve) => { gate.push(resolve); });
        const failures = failCounts.get(type) || 0;
        if (failures > 0) {
          failCounts.set(type, failures - 1);
          return { ok: false, error: 'WORKER_RESTARTING' };
        }
        return replyFor(message);
      } finally {
        inflight.set(type, (inflight.get(type) || 1) - 1);
      }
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
  alarms: {
    get: async () => undefined,
    create: async () => {},
    clear: async () => {},
    onAlarm: { addListener() {} },
  },
  notifications: { create: async () => {}, onClicked: { addListener() {} } },
  tabs: {
    query: async () => [],
    update: async () => ({}),
    create: async () => ({ id: 1 }),
    sendMessage: async () => ({ ok: true }),
  },
  windows: { update: async () => ({}) },
  scripting: { executeScript: async () => [] },
};

/* ====================================================== the interval registry ==
 *
 * F4 is about a `setInterval` the page arms and a `pagehide` that clears it. The shim has no
 * timer registry, so the real pair is wrapped *before* `reader.js` is imported. The real
 * `Timeout` object is returned (not a wrapper) because the page calls `.unref?.()` on it.
 */
const liveIntervals = [];
const realSetInterval = globalThis.setInterval;
const realClearInterval = globalThis.clearInterval;
globalThis.setInterval = (fn, ms, ...rest) => {
  const timer = realSetInterval(fn, ms, ...rest);
  liveIntervals.push({ timer, ms });
  return timer;
};
globalThis.clearInterval = (timer) => {
  const index = liveIntervals.findIndex((entry) => entry.timer === timer);
  if (index >= 0) liveIntervals.splice(index, 1);
  return realClearInterval(timer);
};
const armedIntervals = () => liveIntervals.filter((entry) => entry.ms === 60_000);

/* ==================================================================== boot ==== */
// The shim has no layout engine; a browser blurs a control when it becomes disabled, and hides a
// popup by blurring its focused item. Neither is simulated by the shim, so the two sections that
// depend on it do it by hand at the exact moment a browser would — see sections 6 and 9.
const confirmAnswer = { value: true };
const { doc, win } = installGlobals({
  html: readerHtml,
  url: 'chrome-extension://test/reader.html',
  windowExtras: {
    confirm: () => confirmAnswer.value,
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

const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

await import('../src/reader.js');
await tick(60);

const cardIds = () => byId('articleList')
  .querySelectorAll('.article-card[data-article-id]')
  .map((card) => card.dataset.articleId);
const cardFor = (id) => byId('articleList')
  .querySelector(`.article-card[data-article-id="${CSS.escape(id)}"]`);
const feedRowFor = (id) => byId('feedTree')
  .querySelector(`.feed-row[data-feed-id="${CSS.escape(id)}"]`);
const navItem = (view) => byId('appShell').querySelectorAll(`.nav-item[data-view="${view}"]`)[0];
const pill = (filter) => byId('appShell').querySelectorAll(`.pill[data-filter="${filter}"]`)[0];
const settingsWrites = () => sent.filter((m) => m.type === 'UPDATE_SETTINGS');
const flagsRead = (id) => ((Number((store.get('articleFlags') || {})[id]) || 0) & FLAG_READ) !== 0;

/** Publish a storage change the way another context's write does. */
async function publish(changes, ms = 240) {
  for (const [key, value] of Object.entries(changes)) store.set(key, value);
  for (const fn of storageListeners) {
    fn(Object.fromEntries(Object.entries(changes).map(([k, v]) => [k, { newValue: v }])), 'local');
  }
  await tick(ms);
}

/** The flags table that says "nothing is read and nothing is kept". */
const clearFlags = () => Object.fromEntries((store.get('articles') || []).map((art) => [art.id, 0]));

/** Restore the shared fixture between sections, so one section's writes cannot leak into another. */
async function resetFixture() {
  // Feeds and articles too: section 9 deletes a feed on purpose, and a later section that expects
  // it back must not be reading the previous section's leftovers.
  store.set('feeds', BASE_FEEDS.map((feed) => ({ ...feed })));
  store.set('articles', BASE_ARTICLES.map((art) => ({ ...art })));
  store.set('articleFlags', clearFlags());
  store.set('filterRules', []);
  store.set('settings', {
    ...store.get('settings'),
    autoMarkRead: false,
    builtinRulesExpanded: false,
    builtinRuleEdits: {},
    builtinRuleState: {},
    refreshInterval: 30,
    fontSize: 'medium',
    lang: 'zh_CN',
  });
  await publish({ feeds: store.get('feeds') }, 200);
  await publish({ articles: store.get('articles') }, 260);
  await publish({ articleFlags: store.get('articleFlags') }, 160);
  await publish({ settings: store.get('settings') }, 200);
  await tick(200);
}

/* ============================================ 1. the auto-read guard is released ==
 *
 * `explicitlyUnreadIds` protects an article the user pressed `m` on from a still-queued auto-read
 * batch. `flushPendingReads()` released it only from the retry/give-up branches — and the
 * early return for "the queue is empty" happens *after* the flush timer is cleared, so nothing
 * ever released it. The most natural sequence in the app leaks it: open an article (which queues
 * an auto-read), press `m` within 800 ms to undo (which removes the id from the queue, leaving it
 * empty while the timer is still armed), and wait. The guard then blocks the id from ever being
 * re-queued, so one transient failure ends in the give-up branch: card says read, store says
 * unread.
 *
 * Measured on the original: `MARK` attempted once, card `is-read`, `articleFlags` unread.
 * After the fix: attempted twice (the retry succeeds), and both agree.
 */
{
  await resetFixture();
  store.set('articles', [
    { id: 'g1', feedId: 'f1', title: '守卫一', link: 'https://a.test/g1', excerpt: '', author: '', publishedAt: now - 10_000 },
    { id: 'g2', feedId: 'f1', title: '守卫二', link: 'https://a.test/g2', excerpt: '', author: '', publishedAt: now - 20_000 },
  ]);
  await publish({ articles: store.get('articles') }, 260);
  await publish({ settings: { ...store.get('settings'), autoMarkRead: true } }, 260);
  await publish({ articleFlags: clearFlags() }, 200);

  // Open g1 (queues an auto-read), then undo it inside the 800 ms window.
  cardFor('g1').click();
  await tick(80);
  cardFor('g1').focus();
  doc.dispatchEvent({ type: 'keydown', key: 'm' });
  await tick(80);
  assert.equal(flagsRead('g1'), false, 'premise: `m` undid the auto-mark in the store too');
  // The flush timer fires here with an empty queue — the branch the fix is about.
  await tick(1000);

  // One transient failure, then reopen the article: the retry is the only way the id can come
  // back, and it only exists if the guard was released.
  failNext('MARK_ARTICLES_READ', 1);
  const attemptsBefore = sent.filter((m) => m.type === 'MARK_ARTICLES_READ').length;
  cardFor('g1').click();
  await tick(1200);
  await tick(2800); // AUTO_READ_FLUSH_MS * 3 retry window
  const attempts = sent.filter((m) => m.type === 'MARK_ARTICLES_READ').length - attemptsBefore;

  assert.ok(attempts >= 2,
    `a transient failure is retried instead of being dropped (measured ${attempts} attempt(s)); `
    + 'a leaked guard in explicitlyUnreadIds blocks the re-queue and gives up after one');
  assert.equal(flagsRead('g1'), true,
    'and the retry really wrote it: the store agrees with the card');
  assert.equal(cardFor('g1')?.classList.contains('is-read'), true,
    'the card still shows read — the two never contradict each other');

  // The guard is still doing its job in the other direction: `m` right after opening an article
  // keeps it unread even though an auto-read batch was queued for it.
  await tick(400);
  store.set('articles', [
    { id: 'g3', feedId: 'f1', title: '守卫三', link: 'https://a.test/g3', excerpt: '', author: '', publishedAt: now - 30_000 },
  ]);
  await publish({ articles: store.get('articles') }, 260);
  await publish({ articleFlags: {} }, 200);
  cardFor('g3').click();
  await tick(60);
  cardFor('g3').focus();
  doc.dispatchEvent({ type: 'keydown', key: 'm' });
  await tick(2400);
  assert.equal(flagsRead('g3'), false,
    'an explicit 标为未读 still wins over the auto-read batch queued for the same article');
  await publish({ settings: { ...store.get('settings'), autoMarkRead: false } }, 240);
}

/* ================================== 2. the rollback lands on the live record ====
 *
 * `toggleArticleRead` / `toggleArticleStar` captured `articleById.get(id)` *before* awaiting the
 * write. A `storage.onChanged` that lands during that await runs `reloadState()`, which replaces
 * `state.articles` and rebuilds `articleById`; `persistArticleFlags` has already dropped its
 * optimistic entry by then, so the fresh snapshot holds the un-toggled value. The rollback wrote
 * into the orphaned object, and the live record kept the value reload had just restored — the
 * opposite of a rollback. Measured on the original: after a refused write the card went back to
 * unread but the sidebar count stayed at the optimistic number.
 */
{
  await resetFixture();
  store.set('articles', [
    { id: 'h1', feedId: 'f1', title: '回滚一', link: 'https://a.test/h1', excerpt: '', author: '', publishedAt: now - 10_000 },
    { id: 'h2', feedId: 'f1', title: '回滚二', link: 'https://a.test/h2', excerpt: '', author: '', publishedAt: now - 20_000 },
  ]);
  await publish({ articles: store.get('articles') }, 260);
  await publish({ articleFlags: clearFlags() }, 200);
  navItem('all').dispatchEvent({ type: 'click' });
  await tick(120);
  const unreadBefore = byId('countUnread').textContent;
  assert.equal(unreadBefore, '2', 'premise: two unread articles');

  // A refused flags write, with an `articles` change landing in the middle of the await. That is
  // what replaces `state.articles` under the in-flight toggle.
  const gate = holdReplies('SET_ARTICLE_FLAGS');
  cardFor('h2').click();
  await tick(60);
  cardFor('h2').focus();
  doc.dispatchEvent({ type: 'keydown', key: 'm' });
  await tick(40);
  assert.equal(cardFor('h2')?.classList.contains('is-read'), true,
    'premise: the toggle painted read before the write settled');
  await publish({ articles: (store.get('articles') || []).map((a) => ({ ...a })) }, 120);
  failNext('SET_ARTICLE_FLAGS', 1);
  gate();
  await tick(400);

  assert.equal(cardFor('h2')?.classList.contains('is-read'), false,
    'the refused write is rolled back on the card');
  assert.equal(byId('countUnread').textContent, unreadBefore,
    'and the sidebar count goes back with it — the rollback reached the live record, not an orphan');
  assert.equal(flagsRead('h2'), false, 'premise: the store never held the value being rolled back');

  // The same rule for the star toggle, which is the other half of the defect.
  const gate2 = holdReplies('SET_ARTICLE_FLAGS');
  const starBtn = cardFor('h1').querySelector('[data-card-action="star"]');
  starBtn.click();
  await tick(40);
  assert.equal(starBtn.classList.contains('starred') || cardFor('h1').querySelector('[data-card-action="star"]').classList.contains('starred'), true,
    'premise: the star painted before the write settled');
  await publish({ articles: (store.get('articles') || []).map((a) => ({ ...a })) }, 120);
  failNext('SET_ARTICLE_FLAGS', 1);
  gate2();
  await tick(400);
  assert.equal(
    cardFor('h1').querySelector('[data-card-action="star"]').classList.contains('starred'),
    false,
    'a refused star write is rolled back on the live card too'
  );

  // …and a *successful* write is not rolled back: the neighbour that must keep working.
  cardFor('h1').querySelector('[data-card-action="star"]').click();
  await tick(200);
  assert.equal(cardFor('h1').querySelector('[data-card-action="star"]').classList.contains('starred'), true,
    'a successful star write stays starred');
  assert.equal(((Number((store.get('articleFlags') || {})['h1']) || 0) & 2) !== 0, true,
    'and the store holds it');
  await publish({ articleFlags: {} }, 200);
}

/* ============================ 3. sectionSize stays out of the structure signature ==
 *
 * The structure signature decides whether the whole window is rebuilt. It carried
 * `String(sectionSize)`, whose only consumer is `#listCount` — a value written *before* the
 * signature comparison, and one that moves every time any article is stored, including articles
 * the current search excludes and that therefore change no card at all. Measured on the
 * original: five non-matching arrivals, five rebuilds of the 1000-card window; the header text
 * was correct on both sides. A matching arrival still rebuilds.
 */
{
  assert.match(
    viewSource,
    /structureOnly\s*\?\s*''\s*:\s*String\(sectionSize\)/,
    'sectionSize is part of the full signature only'
  );
  assert.match(viewSource, /String\(total\)/, 'the matched total stays in both: it moves which cards exist');
  assert.match(viewSource, /structureOnly\s*\?\s*''\s*:\s*\(selectedId \|\| ''\)/,
    'the selection is still excluded from the structure signature (the older decision)');

  // The same question end to end: append articles the search excludes and count real rebuilds.
  await resetFixture();
  store.set('articles', Array.from({ length: 300 }, (_, i) => ({
    id: `s${i}`, feedId: 'f1', title: `${i % 3 === 0 ? '其他' : '命中'} ${i}`,
    link: `https://a.test/s${i}`, excerpt: '', author: '', publishedAt: now - i * 1000,
  })));
  await publish({ articles: store.get('articles') }, 400);
  byId('searchInput').value = '命中';
  byId('searchInput').dispatchEvent({ type: 'input' });
  await tick(400);
  assert.ok(cardIds().length > 0, 'premise: the search lists something');

  const list = byId('articleList');
  const realReplace = list.replaceChildren.bind(list);
  let rebuilds = 0;
  list.replaceChildren = (...nodes) => { rebuilds += 1; return realReplace(...nodes); };
  const headerBefore = byId('listCount').textContent;
  const cardsBefore = cardIds().join(',');

  for (let k = 1; k <= 3; k += 1) {
    const next = (store.get('articles') || []).concat([{
      id: `sx${k}`, feedId: 'f1', title: `其他 新 ${k}`, link: `https://a.test/sx${k}`,
      excerpt: '', author: '', publishedAt: now + k,
    }]);
    await publish({ articles: next }, 300);
  }
  assert.equal(rebuilds, 0,
    'three arrivals that the search excludes rebuild nothing — none of them can change a card');
  assert.equal(cardIds().join(','), cardsBefore, 'the window is literally the same cards');
  assert.notEqual(byId('listCount').textContent, headerBefore,
    'while the header count did move: that is the number the old signature was reacting to');

  // A matching arrival must still rebuild: `total` and the window both change.
  rebuilds = 0;
  await publish({ articles: (store.get('articles') || []).concat([{
    id: 'sh1', feedId: 'f1', title: '命中 新的一篇', link: 'https://a.test/sh1',
    excerpt: '', author: '', publishedAt: now + 99,
  }]) }, 400);
  assert.ok(rebuilds >= 1, 'a matching arrival still rebuilds the window');
  list.replaceChildren = realReplace;
  byId('searchInput').value = '';
  byId('searchInput').dispatchEvent({ type: 'input' });
  await tick(300);
}

/* ========================== 4. the relative-time timer survives a bfcache restore ==
 *
 * `pagehide` clears the 60 s relative-time interval and `pageshow` re-armed it — but only when
 * the document was already visible at that moment. A tab restored from the back/forward cache
 * into a *background* tab fires `pageshow` with `visibilityState === 'hidden'`, the handler
 * returns, and the later `visibilitychange` only repainted the labels: no timer. Measured on the
 * original `load=1 → pagehide=0 → pageshow(hidden)=0 → visible=0`; after the fix the last step
 * is 1.
 */
{
  assert.equal(armedIntervals().length, 1, 'premise: exactly one 60s timer is armed at boot');

  doc.dispatchEvent({ type: 'pagehide' });
  assert.equal(armedIntervals().length, 0, 'pagehide clears the timer (unchanged)');

  doc.visibilityState = 'hidden';
  doc.dispatchEvent({ type: 'pageshow' });
  assert.equal(armedIntervals().length, 0,
    'a restore into a background tab does not arm it — a hidden tab has nothing to paint');

  doc.visibilityState = 'visible';
  doc.dispatchEvent({ type: 'visibilitychange' });
  assert.equal(armedIntervals().length, 1,
    'becoming visible re-arms it, which is the only chance left after a hidden pageshow');

  // Idempotent, and the ordinary pageshow path still works.
  doc.dispatchEvent({ type: 'visibilitychange' });
  assert.equal(armedIntervals().length, 1, 'a second visibilitychange does not arm a second timer');
  doc.dispatchEvent({ type: 'pagehide' });
  doc.dispatchEvent({ type: 'pageshow' });
  assert.equal(armedIntervals().length, 1, 'a visible pageshow still re-arms it (unchanged)');
}

/* ================== 5. the feed name in the reading pane goes through setView() ====
 *
 * `readerFeedName` wrote `ui.view = 'feed:' + feedId` by hand, skipping `setView()` — which is
 * what retires `ui.stickyArticleId`. The sticky exemption is why the article being read keeps its
 * row in 未读; not retiring it meant the feed-name link and the sidebar row for the *same* feed
 * listed different things. Measured on the original: feed-name click 40 cards with the read row
 * still there, sidebar click 39 without it.
 */
{
  await resetFixture();
  store.set('articles', [
    ...Array.from({ length: 40 }, (_, i) => ({
      id: `v${i}`, feedId: 'f1', title: `A ${i}`, link: `https://a.test/v${i}`,
      excerpt: '', author: '', publishedAt: now - i * 1000,
    })),
    { id: 'vb', feedId: 'f2', title: 'B 0', link: 'https://b.test/0', excerpt: '', author: '', publishedAt: now - 90_000 },
  ]);
  await publish({ articles: store.get('articles') }, 300);
  await publish({ settings: { ...store.get('settings'), autoMarkRead: true } }, 300);
  await publish({ articleFlags: {} }, 200);

  // 未读 pill on: the article being read is pinned into the list by the sticky exemption.
  pill('unread').dispatchEvent({ type: 'click' });
  await tick(200);
  navItem('unread').dispatchEvent({ type: 'click' });
  await tick(300);
  cardFor('v0').click();
  await tick(150);
  await tick(900);
  assert.equal(cardFor('v0')?.classList.contains('is-read'), true,
    'premise: opening it marked it read');
  assert.equal(cardIds().includes('v0'), true,
    'premise: and it is still listed, on the documented sticky exemption');

  byId('readerFeedName').dispatchEvent({ type: 'click' });
  await tick(300);
  const viaFeedName = { cards: cardIds().length, listsReadRow: cardIds().includes('v0') };

  // The control: the identical destination, reached from the sidebar.
  navItem('all').dispatchEvent({ type: 'click' });
  await tick(250);
  pill('unread').dispatchEvent({ type: 'click' });
  await tick(200);
  feedRowFor('f1').dispatchEvent({ type: 'click' });
  await tick(300);
  const viaSidebar = { cards: cardIds().length, listsReadRow: cardIds().includes('v0') };

  assert.equal(viaFeedName.cards, viaSidebar.cards,
    'both ways of opening the same feed list the same number of rows');
  assert.equal(viaFeedName.listsReadRow, viaSidebar.listsReadRow,
    'and agree about the read row: a view switch retires the sticky exemption');
  assert.equal(viaFeedName.listsReadRow, false, 'the read row is gone, as on the sidebar path');

  // The other direction: the exemption is still in force *while* the article is open, which is
  // the behaviour the whole sticky mechanism exists for.
  assert.match(
    readerSource.slice(
      readerSource.indexOf("on(els.readerFeedName, 'click'"),
      readerSource.indexOf("on(els.readerFeedName, 'click'") + 900
    ),
    /setView\(/,
    'the handler delegates to setView() instead of assigning ui.view directly'
  );
  pill('all').dispatchEvent({ type: 'click' });
  await tick(200);
  await publish({ settings: { ...store.get('settings'), autoMarkRead: false } }, 240);
}

/* ================================== 6. a keyboard rule toggle keeps the focus ====
 *
 * `withRuleWrite()` disables every row control *before* the write goes out. A browser blurs a
 * control that becomes disabled, so the focused checkbox lost focus; `captureRuleFocus()` then
 * read `<body>`, returned null, and `restoreRuleFocus()` did nothing. The dialog's Tab trap is
 * bound to the modal, and a keydown on `<body>` never reaches it — the next Tab walked out behind
 * the backdrop onto 全部刷新.
 *
 * The shim does NOT blur on disable (`focus()` even accepts a disabled element), so the blur a
 * browser performs is applied explicitly at the moment it would happen. That is the documented
 * browser behaviour, and everything asserted here happens *after* it.
 */
{
  await resetFixture();
  store.set('filterRules', [
    { id: 'r_a', pattern: '广告', field: 'all', action: 'hide', enabled: true },
    { id: 'r_b', pattern: '促销', field: 'all', action: 'hide', enabled: true },
  ]);
  await publish({ filterRules: store.get('filterRules') }, 200);
  byId('filterRulesBtn').dispatchEvent({ type: 'click' });
  await tick(80);
  assert.equal(byId('filterModal').hidden, false, 'premise: the rule dialog is open');

  const rowOf = (id) => byId('filterRulesList')
    .querySelectorAll('.filter-rule-item[data-rule-id]')
    .find((row) => row.dataset.ruleId === id);
  const box = rowOf('r_b').querySelector('input[data-rule-action="toggle"]');
  box.focus();
  assert.equal(doc.activeElement, box, 'premise: the keyboard is on the r_b checkbox');

  const gate = holdReplies('SAVE_FILTER_RULES');
  box.checked = false;
  box.dispatchEvent({ type: 'change' });
  await tick(60);
  // A browser blurs the control when it becomes disabled. The fix keeps the *focused* control
  // enabled, so this line is a no-op on the fixed tree — which is exactly the assertion below.
  if (box.disabled && doc.activeElement === box) box.blur();
  assert.equal(box.disabled, false,
    'the control holding the focus is left enabled, so the browser never blurs it');
  assert.equal(doc.activeElement, box, 'and the focus is still on it');

  gate();
  await tick(300);
  const rebuiltBox = rowOf('r_b')?.querySelector('input[data-rule-action="toggle"]');
  assert.ok(rebuiltBox, 'premise: the row was rebuilt');
  assert.notEqual(rebuiltBox, box, 'premise: it is a new node');
  assert.equal(doc.activeElement, rebuiltBox,
    'after the rebuild the focus is back on the same rule\'s checkbox');

  // The consequence that matters: Tab still reaches the dialog's trap.
  let trapped = false;
  const last = Array.from(byId('filterModal').querySelectorAll('button, [href], input, select, textarea, [tabindex]'))
    .filter((el) => !el.disabled && !el.hidden && el.getAttribute('tabindex') !== '-1')
    .filter((el) => !el.closest('[hidden]'))
    .pop();
  if (last) last.focus();
  byId('filterModal').dispatchEvent({ type: 'keydown', key: 'Tab' });
  trapped = Boolean(doc.activeElement) && (() => {
    let node = doc.activeElement;
    while (node) { if (node === byId('filterModal')) return true; node = node.parentNode; }
    return false;
  })();
  assert.equal(trapped, true, 'Tab wraps inside the dialog instead of escaping to the page behind it');

  // The other direction: every *other* row control still goes out of play while the write is in
  // flight, which is what the busy state is for.
  const gate2 = holdReplies('SAVE_FILTER_RULES');
  const other = rowOf('r_a').querySelector('input[data-rule-action="toggle"]');
  other.focus();
  other.checked = false;
  other.dispatchEvent({ type: 'change' });
  await tick(60);
  const untouchedRow = rowOf('r_b');
  assert.equal(other.disabled, false, 'the focused control stays enabled');
  assert.equal(untouchedRow.querySelector('input[data-rule-action="toggle"]').disabled, true,
    'a control nobody is on is disabled, so a second write cannot start from a stale array');
  assert.equal(byId('filterSubmitBtn').disabled, true, 'and so is the form submit');
  gate2();
  await tick(300);

  byId('filterModal').querySelector('[data-close="filterModal"]').dispatchEvent({ type: 'click' });
  await tick(80);
  assert.equal(byId('filterModal').hidden, true, 'the dialog closes again');
  store.set('filterRules', []);
  await publish({ filterRules: [] }, 200);
}

/* ================= 7. the hit count follows a cross-context "keep this article" ====
 *
 * `builtinRuleHits()` is keyed on the identity of `state.articles`. The flags-only echo path
 * applies another context's table with `applyFlagsTable`, which mutates that same array in place
 * — identity unchanged, so the cache kept answering with the pre-change count. A kept article is
 * never counted as hidden by a `hide` rule, so "keep" in another tab moved 被过滤 from 2 to 1
 * while the panel still said 已命中 2 篇.
 *
 * The invalidation is deliberately narrow: only the `filterExempt` dimension can move these
 * counts, and the whole point of the cache is that a read/star echo does not re-walk the library.
 */
{
  await resetFixture();
  store.set('articles', [
    { id: 'k1', feedId: 'f1', title: '【广告】买一送一', link: 'https://a.test/k1', excerpt: '', author: '', publishedAt: now - 1000 },
    { id: 'k2', feedId: 'f1', title: '【广告】限时抢购', link: 'https://a.test/k2', excerpt: '', author: '', publishedAt: now - 2000 },
    { id: 'k3', feedId: 'f1', title: '普通文章', link: 'https://a.test/k3', excerpt: '', author: '', publishedAt: now - 3000 },
  ]);
  await publish({ articles: store.get('articles') }, 300);
  await publish({ settings: { ...store.get('settings'), builtinRulesExpanded: true } }, 300);
  await publish({ articleFlags: {} }, 200);

  byId('filterRulesBtn').dispatchEvent({ type: 'click' });
  await tick(120);
  const adRow = () => byId('filterBuiltinList').querySelector('[data-rule-id="builtinAd"]');
  const hitCount = () => adRow()?.querySelector('.rule-tag-count')?.textContent || '';
  assert.equal(hitCount(), t('ruleHitCount', { n: 2 }), 'premise: two articles match the ads rule');
  assert.equal(byId('countHidden').textContent, '2', 'premise: and the sidebar says two are hidden');

  // Another tab keeps k1. The background echoes the whole flags table; the page applies it in
  // place, which is the shape the cache missed.
  await publish({ articleFlags: { k1: FLAG_EXEMPT } }, 300);
  assert.equal(byId('countHidden').textContent, '1', 'premise: the sidebar now says one is hidden');
  assert.equal(hitCount(), t('ruleHitCount', { n: 1 }),
    'and the panel agrees instead of showing the stale 2');

  // The other direction — the reason the cache exists at all: a read/star echo must NOT drop it,
  // because those flags cannot change a hit count. Two renders from the same article array must
  // reuse the memoised map.
  const before = adRow()?.title;
  await publish({ articleFlags: { k1: FLAG_EXEMPT, k3: FLAG_READ } }, 300);
  assert.equal(hitCount(), t('ruleHitCount', { n: 1 }), 'a read echo does not change the count');
  assert.equal(adRow()?.title, before, 'nor anything else about the row');

  // …and the direct path still invalidates: keeping from *this* tab.
  byId('filterModal').querySelector('[data-close="filterModal"]').dispatchEvent({ type: 'click' });
  await tick(80);
  navItem('hidden').dispatchEvent({ type: 'click' });
  await tick(200);
  byId('filterRulesBtn').dispatchEvent({ type: 'click' });
  await tick(120);
  assert.equal(hitCount(), t('ruleHitCount', { n: 1 }), 'premise: the kept article is not counted');
  byId('filterModal').querySelector('[data-close="filterModal"]').dispatchEvent({ type: 'click' });
  await tick(80);
  await publish({ articleFlags: {} }, 260);
  navItem('all').dispatchEvent({ type: 'click' });
  await tick(120);
}

/* ============ 8. the built-in switch is serialised, and 恢复默认 is not a failure ====
 *
 * Two defects with one cause. (a) The built-in rule switch did not go through `withRuleWrite`, so
 * two switches a moment apart put two `UPDATE_SETTINGS` writes in flight together (measured: 2
 * open at once). (b) 恢复默认 *does* go through it, and the reentrancy early return handed back
 * `undefined` — indistinguishable from a write that failed without a reply, so the click toasted
 * 操作失败 over a form nobody had changed.
 *
 * The fix keeps the shipped guarantee that both switches land (README「内置规则的开关只提交变化的
 * 那一个键」, pinned by `tests/reader.dom.test.mjs`): they are chained into a sequence instead of
 * the second one being dropped. Only one write is ever open; neither is lost.
 */
{
  await resetFixture();
  store.set('settings', {
    ...store.get('settings'),
    builtinRulesExpanded: true,
    builtinRuleEdits: { builtinAd: { pattern: '推广' } },
  });
  await publish({ settings: store.get('settings') }, 300);
  byId('filterRulesBtn').dispatchEvent({ type: 'click' });
  await tick(120);

  const builtinBox = (id) => byId('filterBuiltinList')
    .querySelector(`[data-rule-id="${id}"]`)
    .querySelector('input[data-builtin-action="toggle"]');

  maxInflight.set('UPDATE_SETTINGS', 0);
  const gate = holdReplies('UPDATE_SETTINGS');
  builtinBox('builtinAd').checked = false;
  builtinBox('builtinAd').dispatchEvent({ type: 'change' });
  await tick(40);
  builtinBox('builtinPromo').checked = false;
  builtinBox('builtinPromo').dispatchEvent({ type: 'change' });
  await tick(80);
  const concurrent = maxInflight.get('UPDATE_SETTINGS') || 0;
  assert.equal(concurrent, 1,
    `never two settings writes in flight at once (measured ${concurrent}); `
    + 'the two switches are chained, not overlapped');
  heldReplies.delete('UPDATE_SETTINGS');
  gate();
  await tick(500);

  const state = store.get('settings').builtinRuleState || {};
  assert.equal(state.builtinAd, false, 'the first switch is not lost by the chaining');
  assert.equal(state.builtinPromo, false, 'and the second one landed too');

  // (b) 恢复默认 during a held write: no generic error, and the button is out of play.
  const row = byId('filterBuiltinList').querySelector('[data-rule-id="builtinAd"]');
  row.dispatchEvent({ type: 'click', target: row });
  await tick(80);
  assert.equal(byId('filterResetBtn').hidden, false, 'premise: 恢复默认 is offered for an edited rule');

  const gate2 = holdReplies('UPDATE_SETTINGS');
  byId('filterRuleForm').dispatchEvent({ type: 'submit' });
  await tick(60);
  assert.equal(byId('filterResetBtn').disabled, true,
    '恢复默认 is out of play while a rule write is in flight');
  byId('filterResetBtn').dispatchEvent({ type: 'click' });
  await tick(120);
  assert.doesNotMatch(byId('toast').textContent, /操作失败|Something went wrong/,
    'an ignored click is silent, not a reported failure');
  heldReplies.delete('UPDATE_SETTINGS');
  gate2();
  await tick(400);
  assert.equal(byId('filterResetBtn').disabled, false,
    'and it comes back once the write settles');

  byId('filterModal').querySelector('[data-close="filterModal"]').dispatchEvent({ type: 'click' });
  await tick(100);
  await publish({ articleFlags: {} }, 200);
}

/* ============ 9. cancelling the unsubscribe confirm hands the focus back ====
 *
 * `runFeedMenuAction` passes `closeFeedMenu(false)` for delete (correct: the row disappears on
 * success), so the cancel path never restored focus. The focused menu item is inside the popup
 * that is about to be hidden, so a browser blurs it and `document.activeElement` becomes
 * `<body>` — the next Tab restarts at the top of the document, where Enter lands on 全部刷新.
 *
 * The shim does not blur when a popup is hidden, so the blur is applied explicitly, exactly as a
 * browser does it. The refresh action, which already passed `true`, is the control.
 */
{
  await resetFixture();
  confirmAnswer.value = false;   // the user cancels
  const row = feedRowFor('f1');
  byId('feedTree').dispatchEvent({ type: 'contextmenu', target: row, clientX: 40, clientY: 60 });
  await tick(60);
  assert.equal(byId('feedMenu').hidden, false, 'premise: the feed menu is open');
  const delItem = byId('feedMenu').querySelector('[data-menu-action="delete"]');
  delItem.focus();
  delItem.dispatchEvent({ type: 'click' });
  await tick(160);

  assert.equal(byId('feedMenu').hidden, true, 'premise: the menu closed');
  assert.equal((store.get('feeds') || []).some((f) => f.id === 'f1'), true,
    'premise: the feed was kept, because the user cancelled');
  assert.equal(doc.activeElement, feedRowFor('f1'),
    'focus is back on the row the menu was opened from, not on <body>');
  assert.notEqual(doc.activeElement, doc.body, 'and never on <body>');

  // The control: 刷新 already restored focus, and still does.
  confirmAnswer.value = true;
  byId('feedTree').dispatchEvent({ type: 'contextmenu', target: feedRowFor('f1'), clientX: 40, clientY: 60 });
  await tick(60);
  byId('feedMenu').querySelector('[data-menu-action="refresh"]').dispatchEvent({ type: 'click' });
  await tick(240);
  assert.equal(doc.activeElement, feedRowFor('f1'),
    'the refresh action still restores focus to its row (unchanged)');

  // …and a *confirmed* delete does not try to focus the row it just removed.
  byId('feedTree').dispatchEvent({ type: 'contextmenu', target: feedRowFor('f2'), clientX: 40, clientY: 60 });
  await tick(60);
  byId('feedMenu').querySelector('[data-menu-action="delete"]').dispatchEvent({ type: 'click' });
  await tick(300);
  assert.equal((store.get('feeds') || []).some((f) => f.id === 'f2'), false,
    'premise: the confirmed delete removed the feed');
  assert.notEqual(doc.activeElement, doc.body,
    'a confirmed delete does not leave focus on <body> either');
}

/* ====== 10. a folder-only feed edit does not pin the title to a stale snapshot ======
 *
 * The edit dialog is prefilled with the title it showed when it opened, but the "did the user
 * change the title" test compared against `feed.title` — a live object replaced by every feeds
 * echo. A background refresh that renamed the feed while the dialog was open therefore made the
 * untouched prefill look like an edit: a folder-only save posted the old title and set
 * `customTitle`, permanently pinning the feed to the name the site had already changed.
 */
{
  await resetFixture();
  const openEdit = async (id) => {
    byId('feedTree').dispatchEvent({
      type: 'contextmenu', target: feedRowFor(id), clientX: 40, clientY: 60,
    });
    await tick(60);
    byId('feedMenu').querySelector('[data-menu-action="edit"]').dispatchEvent({ type: 'click' });
    await tick(80);
    assert.equal(byId('feedModal').hidden, false, 'premise: the edit dialog is open');
  };
  const feedOf = (id) => (store.get('feeds') || []).find((f) => f.id === id);

  await openEdit('f1');
  const prefilled = byId('feedTitleInput').value;
  assert.equal(prefilled, 'A 订阅源', 'premise: the form shows the name the dialog opened with');

  // The other context renamed the feed while this dialog was open.
  await publish({ feeds: (store.get('feeds') || []).map((f) => (
    f.id === 'f1' ? { ...f, title: 'A 订阅源（站点改名）' } : f)) }, 300);
  assert.equal(feedOf('f1').title, 'A 订阅源（站点改名）', 'premise: the stored name really moved');

  byId('feedFolderInput').value = '新分组';
  const before = sent.filter((m) => m.type === 'UPDATE_FEED').length;
  byId('feedForm').dispatchEvent({ type: 'submit' });
  await tick(240);
  const posted = sent.filter((m) => m.type === 'UPDATE_FEED')[before] || {};
  assert.equal(Object.hasOwn(posted, 'title'), false,
    'the payload carries no title at all: `\'\'` there means "clear the custom name"');
  assert.equal(posted.folder, '新分组', 'it carries the folder the user actually changed');
  assert.equal(feedOf('f1').title, 'A 订阅源（站点改名）',
    'and the name the site published survives');
  assert.equal(feedOf('f1').customTitle, undefined,
    'nothing was pinned as a custom name');

  // The other direction: a title the user really edits is still sent, and pins the name.
  await openEdit('f1');
  byId('feedTitleInput').value = '我起的名';
  const before2 = sent.filter((m) => m.type === 'UPDATE_FEED').length;
  byId('feedForm').dispatchEvent({ type: 'submit' });
  await tick(240);
  const posted2 = sent.filter((m) => m.type === 'UPDATE_FEED')[before2] || {};
  assert.equal(posted2.title, '我起的名', 'a real edit still posts the new title');
  assert.equal(feedOf('f1').customTitle, true, 'and it is recorded as a custom name');

  store.set('feeds', (store.get('feeds') || []).map((f) => (
    f.id === 'f1' ? { ...f, title: 'A 订阅源', customTitle: undefined } : f)));
  await publish({ feeds: store.get('feeds') }, 240);
}

/* ============ 11. saving a feed that was deleted while its dialog was open ========
 *
 * `if (feed) { … } return;` — the else path was a silent `return`. The dialog stayed on screen,
 * nothing was posted and no message appeared, so 保存 looked broken.
 */
{
  await resetFixture();
  byId('feedTree').dispatchEvent({
    type: 'contextmenu', target: feedRowFor('f2'), clientX: 40, clientY: 60,
  });
  await tick(60);
  byId('feedMenu').querySelector('[data-menu-action="edit"]').dispatchEvent({ type: 'click' });
  await tick(80);
  assert.equal(byId('feedModal').hidden, false, 'premise: the edit dialog is open');

  // Another context deletes the feed underneath the dialog.
  store.set('feeds', (store.get('feeds') || []).filter((f) => f.id !== 'f2'));
  await publish({ feeds: store.get('feeds') }, 300);
  byId('feedFolderInput').value = '另一组';
  const before = sent.filter((m) => m.type === 'UPDATE_FEED').length;
  byId('feedForm').dispatchEvent({ type: 'submit' });
  await tick(240);

  assert.equal(sent.filter((m) => m.type === 'UPDATE_FEED').length, before,
    'nothing is posted for a feed that no longer exists');
  assert.equal(byId('feedModal').hidden, true,
    'the dialog closes instead of sitting there looking unsaved');
  assert.notEqual(byId('toast').textContent, '',
    'and it says something instead of failing silently');

  // The control: the normal path still posts and closes.
  store.set('feeds', [...(store.get('feeds') || []), {
    id: 'f3', url: 'https://c.test/rss', title: 'C 订阅源', folder: '',
    icon: '', etag: '', lastModified: '', lastFetched: 0, lastError: '', failCount: 0,
  }]);
  await publish({ feeds: store.get('feeds') }, 300);
  byId('feedTree').dispatchEvent({
    type: 'contextmenu', target: feedRowFor('f3'), clientX: 40, clientY: 60,
  });
  await tick(60);
  byId('feedMenu').querySelector('[data-menu-action="edit"]').dispatchEvent({ type: 'click' });
  await tick(80);
  byId('feedFolderInput').value = '正常分组';
  const before3 = sent.filter((m) => m.type === 'UPDATE_FEED').length;
  byId('feedForm').dispatchEvent({ type: 'submit' });
  await tick(240);
  assert.equal(sent.filter((m) => m.type === 'UPDATE_FEED').length, before3 + 1,
    'an existing feed still posts its edit');
  assert.equal(byId('feedModal').hidden, true, 'and the dialog closes');
  store.set('feeds', (store.get('feeds') || []).filter((f) => f.id !== 'f3'));
  await publish({ feeds: store.get('feeds') }, 240);
}

/* ======= 12. a rule scoped to a deleted feed keeps its scope across a relabel ======
 *
 * `syncScopeOption()` injects a `data-ephemeral` option for a rule pointing at a feed that is no
 * longer in `state.feeds`. `renderFilterScopeOptions()` rebuilt the list from `state.feeds` only,
 * so the ephemeral option vanished — and `applyI18nIfNeeded()` calls it. Switching the language
 * in another tab therefore dropped the scope to 全部, and saving the rule afterwards silently
 * widened it from one feed to the whole library.
 */
{
  await resetFixture();
  store.set('filterRules', [
    { id: 'r_gone', pattern: '广告', field: 'all', action: 'hide', enabled: true, feedId: 'f_gone' },
  ]);
  await publish({ filterRules: store.get('filterRules') }, 240);
  byId('filterRulesBtn').dispatchEvent({ type: 'click' });
  await tick(120);
  const row = byId('filterRulesList').querySelector('[data-rule-id="r_gone"]');
  row.dispatchEvent({ type: 'click', target: row });
  await tick(80);

  const scope = byId('filterScopeSelect');
  const ephemeral = () => Array.from(scope.options)
    .filter((opt) => opt.getAttribute('data-ephemeral') === '1')
    .map((opt) => opt.value);
  assert.equal(scope.value, 'f_gone', 'premise: the form shows the rule\'s own scope');
  assert.deepEqual(ephemeral(), ['f_gone'], 'premise: an ephemeral option stands in for the dead feed');

  // Another tab switches the language: `applyI18nIfNeeded` rebuilds the scope options.
  await publish({ settings: { ...store.get('settings'), lang: 'en' } }, 340);
  assert.deepEqual(ephemeral(), ['f_gone'],
    'the ephemeral option is rebuilt, so the select still has something to select');
  assert.equal(scope.value, 'f_gone', 'and the scope is unchanged');

  // Saving now must not widen the rule.
  const before = sent.filter((m) => m.type === 'SAVE_FILTER_RULES').length;
  byId('filterRuleForm').dispatchEvent({ type: 'submit' });
  await tick(240);
  const saved = (store.get('filterRules') || []).find((r) => r.id === 'r_gone');
  assert.ok(sent.filter((m) => m.type === 'SAVE_FILTER_RULES').length > before,
    'premise: the save posted the rule array');
  assert.equal(saved.feedId, 'f_gone',
    'the rule keeps its scope instead of silently widening to the whole library');

  // The other direction: the rebuild still reflects the real feeds — it is a *rebuild*, not a
  // "keep whatever was there" shortcut. A feed added meanwhile is offered under its own id after
  // the next relabel.
  store.set('feeds', [...(store.get('feeds') || []), {
    id: 'f_new', url: 'https://new.test/rss', title: '新订阅源', folder: '',
    icon: '', etag: '', lastModified: '', lastFetched: 0, lastError: '', failCount: 0,
  }]);
  await publish({ feeds: store.get('feeds') }, 300);
  await publish({ settings: { ...store.get('settings'), lang: 'zh_CN' } }, 340);
  assert.ok(Array.from(scope.options).some((opt) => opt.value === 'f_new'),
    'a feed that exists is offered under its own id');
  // The save left edit mode (which resets the form's scope on purpose), so re-enter it: the dead
  // feed's scope must still be selectable next to the live ones.
  const savedRow = byId('filterRulesList').querySelector('[data-rule-id="r_gone"]');
  savedRow.dispatchEvent({ type: 'click', target: savedRow });
  await tick(80);
  assert.equal(scope.value, 'f_gone',
    'and the dead feed\'s scope is still selectable next to the live ones');
  byId('filterCancelEditBtn').dispatchEvent({ type: 'click' });
  await tick(60);
  byId('filterModal').querySelector('[data-close="filterModal"]').dispatchEvent({ type: 'click' });
  await tick(80);
  await publish({ settings: { ...store.get('settings'), lang: 'zh_CN' } }, 300);
  store.set('filterRules', []);
  store.set('feeds', (store.get('feeds') || []).filter((f) => f.id !== 'f_new'));
  await publish({ filterRules: [] }, 200);
  await publish({ feeds: store.get('feeds') }, 200);
}

/* ========== 13. the custom refresh interval follows a language switch =============
 *
 * The injected "every N minutes" `<option>` was relabelled only inside
 * `if (settingsModal && !settingsModal.hidden)`. A language switch with the dialog closed left it
 * in the previous language: measured, `每 45 分钟` sitting inside an otherwise English list.
 */
{
  await resetFixture();
  store.set('settings', { ...store.get('settings'), refreshInterval: 45 });
  await publish({ settings: store.get('settings') }, 300);
  const customOption = () => Array.from(byId('settingInterval').options)
    .find((opt) => opt.value === '45');

  byId('settingsBtn').dispatchEvent({ type: 'click' });
  await tick(120);
  assert.equal(customOption()?.textContent, t('intervalCustom', { n: 45 }),
    'premise: the non-standard interval is labelled in the current language');
  assert.equal(byId('settingInterval').value, '45', 'premise: and it is the selected value');
  byId('settingsModal').querySelector('[data-close="settingsModal"]').dispatchEvent({ type: 'click' });
  await tick(100);

  // Switch to EN while the dialog is closed, then reopen.
  await publish({ settings: { ...store.get('settings'), lang: 'en' } }, 340);
  assert.match(customOption()?.textContent || '', /45/,
    'premise: the custom option still exists');
  assert.doesNotMatch(customOption()?.textContent || '', /分钟/,
    'its label was rewritten even though the dialog was closed');
  assert.match(customOption()?.textContent || '', /minutes/i,
    'and it is in the language the page is now in');

  byId('settingsBtn').dispatchEvent({ type: 'click' });
  await tick(120);
  assert.equal(byId('settingInterval').value, '45',
    'reopening keeps the stored interval selected');
  assert.match(customOption()?.textContent || '', /minutes/i,
    'and the label is still the current language');
  assert.equal(byId('settingInterval').value, '45', 'the value survives the relabel');

  // The other direction: a standard interval is still labelled from the markup, not injected.
  byId('settingsModal').querySelector('[data-close="settingsModal"]').dispatchEvent({ type: 'click' });
  await tick(100);
  await publish({ settings: { ...store.get('settings'), lang: 'zh_CN', refreshInterval: 30 } }, 340);
  byId('settingsBtn').dispatchEvent({ type: 'click' });
  await tick(120);
  assert.equal(Array.from(byId('settingInterval').options)
    .filter((opt) => opt.getAttribute('data-custom') === '1').length, 0,
    'a standard interval leaves no injected option behind');
  byId('settingsModal').querySelector('[data-close="settingsModal"]').dispatchEvent({ type: 'click' });
  await tick(100);
}

/* ============ 14. the "hidden by rule" chip reaches AA on a selected card ==========
 *
 * In the dark theme `--danger-soft` is a translucent red, so the chip's background is the
 * composite of that over whatever is behind it. On a normal card the composite is `#362633` and
 * `--danger-ink` reaches 5.11:1. On a *selected* card the chip sits on `--bg-active`
 * (`rgba(234, 88, 12, 0.16)` over `#111827`), the layers stack, the composite becomes `#532f2f`
 * and the same 11px label falls to 4.18:1 — below the 4.5 AA floor. That state is reachable: the
 * chip only renders in 被过滤, and a deep link or a popup jump selects the card it opens.
 *
 * The assertions are exact WCAG arithmetic on the stylesheet text, in both directions: the normal
 * card stays above the floor, and the selected card does too. The light theme is measured as
 * well, so a fix that only moves the dark numbers cannot pass.
 */
{
  const srgbToLinear = (channel) => {
    const c = channel / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  const luminance = ([r, g, b]) => 0.2126 * srgbToLinear(r) + 0.7152 * srgbToLinear(g) + 0.0722 * srgbToLinear(b);
  const contrast = (a, b) => {
    const la = luminance(a);
    const lb = luminance(b);
    return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
  };
  const hex = (value) => {
    const body = value.replace('#', '');
    assert.equal(body.length, 6, `premise: ${value} is a six-digit hex colour`);
    return [0, 2, 4].map((i) => Number.parseInt(body.slice(i, i + 2), 16));
  };
  /** `fg` at `alpha` composited over `bg` — the browser's own arithmetic for a translucent fill. */
  const composite = (fg, alpha, bg) => fg.map((channel, i) => Math.round(channel * alpha + bg[i] * (1 - alpha)));

  /**
   * Every declaration block whose selector list has an entry *ending in* `selector`, in source
   * order. Ending-in rather than equal, because the dark overrides are compound
   * (`:root[data-theme="dark"] .card-rule-chip`, and the `prefers-color-scheme` copy under
   * `:root:not([data-theme="light"])`) — an exact match sees only the base rule and the whole
   * assertion would compare the wrong block.
   *
   * Comments are stripped first: the override sits behind a long explanatory comment, and a
   * "selector must follow a `}`" regex silently skipped it. `selector` is compared as text, not
   * compiled into a pattern, so the leading dot is literal rather than "any character".
   */
  const declarations = (selector) => {
    const stripped = readerCss.replace(/\/\*[\s\S]*?\*\//g, '');
    const out = [];
    const pattern = /([^{}]+)\{([^{}]*)\}/g;
    let match;
    while ((match = pattern.exec(stripped)) !== null) {
      const selectors = match[1].split(',').map((part) => part.trim());
      if (selectors.some((part) => part === selector || part.endsWith(` ${selector}`))) {
        out.push(match[2]);
      }
    }
    return out;
  };

  // The tokens the arithmetic depends on, read out of the shared palette.
  const token = (name, block) => {
    const found = block.match(new RegExp(`${name}:\\s*([^;]+);`));
    assert.ok(found, `premise: ${name} is declared`);
    return found[1].trim();
  };
  const darkBlock = themeCss.slice(
    themeCss.indexOf(':root[data-theme="dark"]'),
    themeCss.indexOf('/* Automatic Browser / OS dark mode')
  );
  const lightBlock = themeCss.slice(0, themeCss.indexOf('/* Explicit dark override.'));
  const rgba = (value) => {
    const m = value.match(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*(?:,\s*([\d.]+)\s*)?\)/);
    assert.ok(m, `premise: ${value} is an rgb()/rgba() colour`);
    return { rgb: [Number(m[1]), Number(m[2]), Number(m[3])], alpha: m[4] === undefined ? 1 : Number(m[4]) };
  };

  const darkSurface = hex(token('--bg-surface', darkBlock));
  const darkActive = rgba(token('--bg-active', darkBlock));
  const darkDangerSoft = rgba(token('--danger-soft', darkBlock));
  const darkDangerInk = hex(token('--danger-ink', darkBlock));

  // The chip's own declarations, in order, plus the dark-theme overrides that follow them.
  const chipDecls = declarations('.card-rule-chip');
  assert.ok(chipDecls.length > 0, 'premise: .card-rule-chip is styled');
  const chipBackground = (() => {
    // The last `background` that applies in the dark theme: the base rule, or a dark override.
    const darkOverrides = chipDecls.filter((body) => /#[0-9a-f]{6}/i.test(body));
    const base = chipDecls[0];
    const chosen = darkOverrides.length > 0 ? darkOverrides[darkOverrides.length - 1] : base;
    return chosen.match(/background:\s*([^;]+);/)[1].trim();
  })();

  const darkTintedCard = composite(darkActive.rgb, darkActive.alpha, darkSurface);
  const chipOverNormal = /^#/.test(chipBackground)
    ? hex(chipBackground)
    : composite(darkDangerSoft.rgb, darkDangerSoft.alpha, darkSurface);
  const chipOverSelected = /^#/.test(chipBackground)
    ? hex(chipBackground)
    : composite(darkDangerSoft.rgb, darkDangerSoft.alpha, darkTintedCard);

  const normalRatio = contrast(darkDangerInk, chipOverNormal);
  const selectedRatio = contrast(darkDangerInk, chipOverSelected);
  assert.ok(normalRatio >= 4.5,
    `the chip on a normal dark card is ${normalRatio.toFixed(2)}:1 — it must stay at or above 4.5:1`);
  assert.ok(selectedRatio >= 4.5,
    `the chip on a selected dark card is ${selectedRatio.toFixed(2)}:1 — 11px text needs 4.5:1, `
    + 'and the tinted card used to take it to 4.18:1');

  // An opaque fill is what makes both numbers equal: a translucent one would stack with the tint.
  assert.match(chipBackground, /^#[0-9a-f]{6}$/i,
    'the dark chip fill is opaque, so the selected card\'s tint cannot change the result');
  assert.equal(
    normalRatio.toFixed(2),
    selectedRatio.toFixed(2),
    'normal and selected cards render the same chip colour'
  );

  // The light theme, which the same rule must not disturb: `--danger-soft` is opaque there, so
  // the composite is the token itself on both card states.
  const lightDangerSoft = hex(token('--danger-soft', lightBlock));
  const lightDangerInk = hex(token('--danger-ink', lightBlock));
  const lightBase = declarations('.card-rule-chip')[0].match(/background:\s*([^;]+);/)[1].trim();
  assert.equal(lightBase, 'var(--danger-soft)', 'the base rule still uses the token');
  const lightRatio = contrast(lightDangerInk, lightDangerSoft);
  assert.ok(lightRatio >= 4.5,
    `the light-theme chip is ${lightRatio.toFixed(2)}:1 — it passes without a dark override`);
  // Opaque is the reason the light chip does not care which card it sits on. The token is a plain
  // hex there (unlike the dark theme's `rgba(...)`), so opacity is "it parses as six hex digits".
  assert.match(token('--danger-soft', lightBlock), /^#[0-9a-f]{6}$/i,
    'the light `--danger-soft` is opaque, which is why the tinted card cannot change the result');

  // The neighbouring decision this must not regress: the selected-card text fix still covers the
  // elements it always did.
  assert.match(
    readerCss,
    /\.article-card\.selected \.card-meta,[\s\S]{0,600}?color: var\(--text-secondary\)/,
    'the selected-card contrast list is still in place'
  );
}

/* ========================== 15. every rule delete button names its rule ==========
 *
 * Ten rules meant ten buttons announced as exactly 删除 — and deleting has no toast and no undo,
 * so a mis-press was silent. The star button already carries the article's title; this is the
 * same treatment.
 *
 * The row keeps `role="button"` on purpose. Changing it to a plain container would need a new
 * explicit 编辑 button, and `captureRuleFocus` / `restoreRuleFocus` / the Enter/Space path through
 * `ruleRowFromEvent` all ride on the row as it is; the nesting complaint is real but the fix is a
 * redesign, not a label change, and the label is what a screen-reader user actually hears.
 */
{
  await resetFixture();
  store.set('filterRules', Array.from({ length: 10 }, (_, i) => ({
    id: `r${i}`, pattern: `关键词${i}`, field: 'all', action: 'hide', enabled: true,
  })));
  await publish({ filterRules: store.get('filterRules') }, 260);
  byId('filterRulesBtn').dispatchEvent({ type: 'click' });
  await tick(140);

  const labels = byId('filterRulesList')
    .querySelectorAll('button[data-rule-action="delete"]')
    .map((btn) => btn.getAttribute('aria-label'));
  assert.equal(labels.length, 10, 'premise: ten rules, ten delete buttons');
  assert.equal(new Set(labels).size, 10, 'every delete button has a distinct accessible name');
  for (const label of labels) {
    assert.match(label, /^删除: 关键词\d$/, `the name carries the action and the rule (got "${label}")`);
  }

  // The keyboard path the row provides is unchanged.
  const row = byId('filterRulesList').querySelectorAll('.filter-rule-item[data-rule-id]')[2];
  assert.equal(row.getAttribute('role'), 'button', 'the row is still the edit affordance');
  assert.equal(row.tabIndex, 0, 'and still reachable by Tab');
  row.focus();
  byId('filterRulesList').dispatchEvent({ type: 'keydown', key: 'Enter', target: row });
  await tick(80);
  assert.equal(byId('filterEditBanner').hidden, false,
    'Enter on a rule row still enters edit mode');
  assert.match(byId('filterEditLabel').textContent, /关键词2/,
    'for the row the keyboard was actually on');

  byId('filterCancelEditBtn').dispatchEvent({ type: 'click' });
  await tick(60);
  byId('filterModal').querySelector('[data-close="filterModal"]').dispatchEvent({ type: 'click' });
  await tick(80);
  store.set('filterRules', []);
  await publish({ filterRules: [] }, 200);
}

/* ========= 16. a dialog cannot be dismissed while its write is in flight ==========
 *
 * 保存 posted the patch and closed the dialog on the reply. Clicking 取消 in between ran
 * `restoreSettingsPreview()` — which puts the *stored* values back — and then the reply applied
 * the new ones, so "cancel after save" left the settings changed. Esc did the same, and the rule
 * dialog had the same hole.
 */
{
  await resetFixture();
  byId('settingsBtn').dispatchEvent({ type: 'click' });
  await tick(120);
  assert.equal(byId('settingsModal').hidden, false, 'premise: the settings dialog is open');
  byId('settingFontSize').value = 'large';

  const gate = holdReplies('UPDATE_SETTINGS');
  byId('saveSettingsBtn').dispatchEvent({ type: 'click' });
  await tick(80);
  assert.equal(byId('saveSettingsBtn').disabled, true, 'the save button is out of play while it writes');

  byId('settingsModal').querySelector('[data-close="settingsModal"]').dispatchEvent({ type: 'click' });
  await tick(80);
  assert.equal(byId('settingsModal').hidden, false,
    '× does not dismiss the dialog while the write is in flight');

  doc.dispatchEvent({ type: 'keydown', key: 'Escape' });
  await tick(80);
  assert.equal(byId('settingsModal').hidden, false, 'and neither does Esc');

  heldReplies.delete('UPDATE_SETTINGS');
  gate();
  await tick(400);
  assert.equal(byId('settingsModal').hidden, true,
    'the reply lands and the save handler closes the dialog itself');
  assert.equal(store.get('settings').fontSize, 'large', 'the value the user picked was saved');
  assert.equal(byId('saveSettingsBtn').disabled, false, 'and the button comes back');

  // The rule dialog gets the same guard.
  store.set('filterRules', [{ id: 'r_x', pattern: '广告', field: 'all', action: 'hide', enabled: true }]);
  await publish({ filterRules: store.get('filterRules') }, 240);
  byId('filterRulesBtn').dispatchEvent({ type: 'click' });
  await tick(120);
  const row = byId('filterRulesList').querySelector('[data-rule-id="r_x"]');
  row.dispatchEvent({ type: 'click', target: row });
  await tick(80);
  const gate2 = holdReplies('SAVE_FILTER_RULES');
  byId('filterRuleForm').dispatchEvent({ type: 'submit' });
  await tick(80);
  byId('filterModal').querySelector('[data-close="filterModal"]').dispatchEvent({ type: 'click' });
  await tick(80);
  assert.equal(byId('filterModal').hidden, false,
    'the rule dialog stays open while its write is in flight');
  doc.dispatchEvent({ type: 'keydown', key: 'Escape' });
  await tick(80);
  assert.equal(byId('filterModal').hidden, false, 'Esc does not dismiss it either');
  heldReplies.delete('SAVE_FILTER_RULES');
  gate2();
  await tick(400);
  byId('filterModal').querySelector('[data-close="filterModal"]').dispatchEvent({ type: 'click' });
  await tick(80);
  assert.equal(byId('filterModal').hidden, true, 'and it closes normally once the write is done');

  // The other direction: an idle dialog still closes on ×, Esc and the cancel button.
  byId('settingsBtn').dispatchEvent({ type: 'click' });
  await tick(120);
  doc.dispatchEvent({ type: 'keydown', key: 'Escape' });
  await tick(80);
  assert.equal(byId('settingsModal').hidden, true, 'an idle settings dialog still closes on Esc');
  store.set('filterRules', []);
  await publish({ filterRules: [] }, 200);
  await publish({ settings: { ...store.get('settings'), fontSize: 'medium' } }, 240);
}

/* ============= 17. the hit-count tooltip does not carry whole article titles ======
 *
 * `countBuiltinRuleMatches` pushes `String(article.title || '')` with no length limit, and titles
 * may be 512 characters by the parser's own cap. Three of those made a tooltip nobody can read —
 * measured 2 015 characters for one rule on the original. The reader is the side that has to cut
 * them: `filters.js` is not this file's to change.
 */
{
  await resetFixture();
  const longTitle = '这是一篇非常长的标题'.repeat(60);
  store.set('articles', [
    { id: 't1', feedId: 'f1', title: `【广告】${longTitle}`, link: 'https://a.test/t1', excerpt: '', author: '', publishedAt: now - 1000 },
    { id: 't2', feedId: 'f1', title: `【广告】${longTitle}`, link: 'https://a.test/t2', excerpt: '', author: '', publishedAt: now - 2000 },
    { id: 't3', feedId: 'f1', title: `【广告】${longTitle}`, link: 'https://a.test/t3', excerpt: '', author: '', publishedAt: now - 3000 },
  ]);
  await publish({ articles: store.get('articles') }, 300);
  await publish({ settings: { ...store.get('settings'), builtinRulesExpanded: true } }, 300);
  byId('filterRulesBtn').dispatchEvent({ type: 'click' });
  await tick(140);

  const tip = byId('filterBuiltinList').querySelector('[data-rule-id="builtinAd"]').title;
  assert.ok(tip.length < 600,
    `the tooltip stays readable (measured ${tip.length} chars; three raw 600-char titles made it 2 015)`);
  assert.match(tip, /…/, 'the cut is marked, instead of pretending the title ends there');
  assert.ok(tip.includes('【广告】'), 'the beginning of the sample is still recognisable');

  // The other direction: a short title is passed through whole — no gratuitous ellipsis.
  store.set('articles', [
    { id: 't4', feedId: 'f1', title: '【广告】短标题', link: 'https://a.test/t4', excerpt: '', author: '', publishedAt: now - 1000 },
  ]);
  await publish({ articles: store.get('articles') }, 320);
  const shortTip = byId('filterBuiltinList').querySelector('[data-rule-id="builtinAd"]').title;
  assert.match(shortTip, /【广告】短标题/, 'a short sample appears in full');
  assert.doesNotMatch(shortTip, /…/, 'and is not given an ellipsis it does not need');

  // Code-point truncation, not UTF-16 slicing: a title made of astral characters must not end in
  // half a surrogate pair (which renders as U+FFFD).
  const astral = '𝔸𝔹ℂ𝔻𝔼𝔽𝔾ℍ'.repeat(20);
  store.set('articles', [
    { id: 't5', feedId: 'f1', title: `【广告】${astral}`, link: 'https://a.test/t5', excerpt: '', author: '', publishedAt: now - 1000 },
  ]);
  await publish({ articles: store.get('articles') }, 320);
  const astralTip = byId('filterBuiltinList').querySelector('[data-rule-id="builtinAd"]').title;
  assert.doesNotMatch(astralTip, /\uFFFD/, 'the sample is cut on a code-point boundary');
  for (const char of astralTip) {
    const code = char.codePointAt(0);
    assert.ok(!(code >= 0xd800 && code <= 0xdfff),
      'no lone surrogate survives the truncation');
  }

  byId('filterModal').querySelector('[data-close="filterModal"]').dispatchEvent({ type: 'click' });
  await tick(80);
  store.set('articles', []);
  await publish({ articles: [] }, 200);
  await publish({ settings: { ...store.get('settings'), builtinRulesExpanded: false } }, 240);
}

assert.equal(
  handlerErrors.length,
  0,
  `no reader handler may throw (got: ${handlerErrors.map(String).join(' | ')})`
);

console.log(
  'REVIEW FOURTEEN UI PASSED: the auto-read guard is released when the queue empties (and still '
  + 'protects an explicit 标为未读), a refused toggle rolls back onto the live record, sectionSize '
  + 'stays out of the structure signature (non-matching arrivals rebuild nothing, matching ones '
  + 'still do), the 60s timer re-arms on visibilitychange after a hidden pageshow, the feed name '
  + 'in the reading pane agrees with the sidebar row, a keyboard rule toggle keeps focus and Tab '
  + 'stays inside the dialog, the hit count follows a cross-context 保留, the built-in switch is '
  + 'serialised (one write at a time, neither switch lost) and 恢复默认 is not reported as a '
  + 'failure, cancelling the unsubscribe confirm hands focus back, a folder-only feed edit never '
  + 'pins a stale title, saving a deleted feed closes the dialog and says so, a rule scoped to a '
  + 'deleted feed keeps its scope across a relabel, the custom interval follows the language, the '
  + 'hidden-by-rule chip clears AA on a selected dark card, every rule delete button names its '
  + 'rule, dialogs cannot be dismissed mid-write, and the hit tooltip truncates samples on a code-'
  + `point boundary (${sent.length} background messages).`
);
