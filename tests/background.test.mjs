/**
 * Background service-worker integration test.
 *
 * The worker owns everything that can silently corrupt a subscription list (dedupe,
 * conditional requests, redirect adoption, per-feed retention, deletion) and was
 * previously only syntax-checked. This exercises it against a mocked `chrome` API and a
 * mocked `fetch`, through the real message entry point the UI uses.
 */
import assert from 'node:assert/strict';

// ---------------------------------------------------------------- chrome mock
const store = new Map();
let storageWrites = 0;
// Ordered log of which top-level key each write touched, so a test can assert write *order*
// (a delete that removes the feed before clearing its tombstones loses data if the worker is
// evicted in between — MV3 does that routinely).
const writeLog = [];
const alarms = new Map();
const notifications = [];
const clearedNotifications = [];
const badge = { text: '' };
const listeners = { message: [], installed: [], startup: [], alarm: [], clicked: [] };

function emit(list, ...args) {
  for (const fn of list) fn(...args);
}

globalThis.chrome = {
  runtime: {
    id: 'test-extension',
    getURL: (p) => `chrome-extension://test/${p}`,
    getPlatformInfo: async () => ({ os: 'linux' }),
    sendMessage: async () => ({ ok: true }),
    onMessage: { addListener: (fn) => listeners.message.push(fn) },
    onInstalled: { addListener: (fn) => listeners.installed.push(fn) },
    onStartup: { addListener: (fn) => listeners.startup.push(fn) },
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
        storageWrites += 1;
        writeLog.push(Object.keys(obj));
        for (const [key, value] of Object.entries(obj)) store.set(key, value);
      },
      async remove(keys) {
        for (const key of Array.isArray(keys) ? keys : [keys]) store.delete(key);
      },
      async getKeys() { return [...store.keys()]; },
      async getBytesInUse() { return 0; },
    },
  },
  action: {
    async setPopup() {},
    async setBadgeText({ text }) { badge.text = text; },
    async setBadgeBackgroundColor() {},
    async setBadgeTextColor() {},
    onClicked: { addListener: (fn) => listeners.clicked.push(fn) },
  },
  alarms: {
    async get(name) { return alarms.get(name); },
    async create(name, info) { alarms.set(name, { name, ...info }); },
    async clear(name) { return alarms.delete(name); },
    onAlarm: { addListener: (fn) => listeners.alarm.push(fn) },
  },
  notifications: {
    async create(id, options) { notifications.push({ id, options }); },
    async clear(id) { clearedNotifications.push(id); return true; },
    onClicked: { addListener: (fn) => listeners.clicked.push(fn) },
  },
  tabs: { async query() { return []; } },
  windows: { async update() {} },
};

// ---------------------------------------------------------------- fetch mock
/** url -> { status, body, headers, finalUrl } — a function may be used for dynamic cases. */
const routes = new Map();
let fetchCount = 0;

function feedResponse(body, { status = 200, headers = {}, url = null } = {}) {
  return { status, body, headers, finalUrl: url };
}

class MockHeaders {
  constructor(map) { this.map = map; }
  get(name) { return this.map[String(name).toLowerCase()] ?? null; }
}

globalThis.fetch = async (url) => {
  fetchCount += 1;
  const route = routes.get(String(url));
  if (!route) return new Response('not found', { status: 404 });
  const resolved = typeof route === 'function' ? route() : route;
  const body = resolved.body ?? '';
  const bytes = new TextEncoder().encode(body);
  let sent = false;
  return {
    status: resolved.status,
    ok: resolved.status >= 200 && resolved.status < 300,
    url: resolved.finalUrl || String(url),
    headers: new MockHeaders({ 'content-type': 'application/xml; charset=utf-8', ...(resolved.headers || {}) }),
    body: {
      getReader: () => ({
        async read() {
          if (sent) return { done: true, value: undefined };
          sent = true;
          return { done: false, value: bytes };
        },
        cancel: async () => {},
        releaseLock() {},
      }),
    },
  };
};

// ---------------------------------------------------------------- module under test
await import('../src/background.js');
await new Promise((r) => setTimeout(r, 10));

function send(message) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (value) => { if (!settled) { settled = true; resolve(value); } };
    const handled = listeners.message[0](message, { id: 'test-extension' }, done);
    if (handled !== true) done(undefined);
  });
}

/** Poll until `predicate()` holds (used for fire-and-forget work the worker starts itself). */
async function waitFor(predicate, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((r) => setTimeout(r, 10));
  }
  return false;
}

/** Stored rows plus the flags table, merged the way the extension reads them back. */
function readArticles() {
  const rows = store.get('articles') || [];
  const flags = store.get('articleFlags') || {};
  return rows.map((row) => {
    const bits = Number(flags[row.id]) || 0;
    return { ...row, read: (bits & 1) !== 0, starred: (bits & 2) !== 0 };
  });
}

/** Snapshot of the raw store, with articles hydrated (flags live in their own key). */
function snapshot() {
  return { ...Object.fromEntries(store), articles: readArticles() };
}

const rss = (title, items) => `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0"><channel>
  <title>${title}</title>
  <link>https://blog.example/</link>
  ${items.map((item) => `<item>
    <title>${item.title}</title>
    <link>${item.link}</link>
    <guid>${item.guid}</guid>
    <pubDate>${item.date}</pubDate>
    <description><![CDATA[<p>${item.title} body</p>]]></description>
  </item>`).join('')}
</channel></rss>`;

const twoItems = [
  { title: 'One', link: 'https://blog.example/1', guid: 'g1', date: 'Mon, 02 Nov 2026 10:00:00 GMT' },
  { title: 'Two', link: 'https://blog.example/2', guid: 'g2', date: 'Sun, 01 Nov 2026 10:00:00 GMT' },
];
const threeItems = [
  ...twoItems,
  { title: 'Three', link: 'https://blog.example/3', guid: 'g3', date: 'Tue, 03 Nov 2026 10:00:00 GMT' },
];

routes.set('https://blog.example/rss', feedResponse(rss('Blog', twoItems)));

// ---------------------------------------------------------------- 1. subscribe
let res = await send({ type: 'ADD_FEED', payload: { url: 'https://blog.example/rss', folder: '科技' } });
assert.equal(res.ok, true, 'ADD_FEED succeeds');
assert.equal(res.feed.title, 'Blog');
assert.equal(res.feed.idBase, 'https://blog.example/rss', 'the id salt is stored on the feed');
assert.equal(res.feed.folder, '科技');
assert.equal(res.newCount, 2);

let state = snapshot();
assert.equal(state.feeds.length, 1);
assert.equal(state.articles.length, 2);
assert.ok(store.has(`body:${state.articles[0].id}`), 'the article body is cached under its own key');
assert.equal(badge.text, '2', 'the unread badge reflects the new articles');

// ---------------------------------------------------------------- 2. duplicate + invalid
assert.equal((await send({ type: 'ADD_FEED', payload: { url: 'https://blog.example/rss' } })).error, 'ALREADY_EXISTS');
assert.equal(
  (await send({ type: 'ADD_FEED', payload: { url: ' HTTPS://Blog.Example/rss#top ' } })).error,
  'ALREADY_EXISTS',
  'scheme/host case, surrounding whitespace and a fragment must not create a second subscription'
);
assert.equal((await send({ type: 'ADD_FEED', payload: { url: 'ftp://nope' } })).error, 'INVALID_URL');

// ---------------------------------------------------------------- 3. HTML discovery
routes.set('https://site.example/', feedResponse(
  '<html><head><link rel="alternate" type="application/rss+xml" href="/feed.xml" title="Site"></head><body>hi</body></html>',
  { headers: { 'content-type': 'text/html' } }
));
routes.set('https://site.example/feed.xml', feedResponse(rss('Discovered', [twoItems[0]])));
res = await send({ type: 'ADD_FEED', payload: { url: 'https://site.example/' } });
assert.equal(res.ok, true, 'an HTML page is resolved to its advertised feed');
assert.equal(res.feed.url, 'https://site.example/feed.xml');
state = snapshot();
assert.equal(state.feeds.length, 2);

// ---------------------------------------------------------------- 4. refresh adds only new items
routes.set('https://blog.example/rss', feedResponse(rss('Blog', threeItems)));
res = await send({ type: 'REFRESH_FEEDS' });
assert.equal(res.ok, true);
assert.equal(res.newCount, 1, 'only the new item is counted');
state = snapshot();
assert.equal(state.articles.length, 4, 'two for the blog feed, one discovered, one new');

// Read/star flags survive the merge
const blogFeed = state.feeds.find((f) => f.url === 'https://blog.example/rss');
const one = state.articles.find((a) => a.title === 'One');
await send({ type: 'SET_ARTICLE_FLAGS', articleId: one.id, read: true, starred: true });
await send({ type: 'REFRESH_FEEDS', feedId: blogFeed.id });
state = snapshot();
const oneAfter = state.articles.find((a) => a.id === one.id);
assert.equal(oneAfter.read, true, 'a refresh keeps the read flag');
assert.equal(oneAfter.starred, true, 'a refresh keeps the star');

// ---------------------------------------------------------------- 5. 304 fast path writes nothing
// No new/changed headers, so the refresh has nothing to persist.
routes.set('https://blog.example/rss', feedResponse('', { status: 304 }));
const writesBefore = storageWrites;
res = await send({ type: 'REFRESH_FEEDS', feedId: blogFeed.id });
assert.equal(res.ok, true);
assert.equal(res.newCount, 0);
assert.equal(storageWrites, writesBefore, 'a not-modified response must not rewrite the store');

// ---------------------------------------------------------------- 6. redirect adoption keeps ids
const blogIdsBefore = snapshot().articles
  .filter((a) => a.feedId === blogFeed.id)
  .map((a) => a.id)
  .sort();
routes.set('https://blog.example/rss', feedResponse(rss('Blog', threeItems), { url: 'https://moved.example/rss' }));
routes.set('https://moved.example/rss', feedResponse(rss('Blog', threeItems)));
res = await send({ type: 'REFRESH_FEEDS', feedId: blogFeed.id });
assert.equal(res.ok, true);
assert.equal(res.newCount, 0, 'a redirect must not look like brand new articles');
state = snapshot();
const movedFeed = state.feeds.find((f) => f.id === blogFeed.id);
assert.equal(movedFeed.url, 'https://moved.example/rss', 'the feed adopts the canonical URL');
assert.equal(movedFeed.idBase, 'https://blog.example/rss', 'the id salt never moves');
assert.deepEqual(
  state.articles.filter((a) => a.feedId === blogFeed.id).map((a) => a.id).sort(),
  blogIdsBefore,
  'every article keeps its id across the redirect'
);

// ---------------------------------------------------------------- 7. failures are recorded, not lost
// The feed now lives at its canonical (post-redirect) URL.
routes.set('https://moved.example/rss', feedResponse('boom', { status: 500 }));
res = await send({ type: 'REFRESH_FEEDS', feedId: blogFeed.id });
assert.equal(res.ok, true, 'a failing feed does not fail the whole refresh');
assert.equal(res.errors.length, 1);
assert.match(res.errors[0].error, /HTTP 500/);
state = snapshot();
const failedFeed = state.feeds.find((f) => f.id === blogFeed.id);
assert.equal(failedFeed.failCount, 1);
assert.equal(failedFeed.lastError, 'HTTP 500');
assert.ok(failedFeed.lastFetched > 0);

// A later success clears the error state
routes.set('https://moved.example/rss', feedResponse(rss('Blog', threeItems)));
res = await send({ type: 'REFRESH_FEEDS', feedId: blogFeed.id });
assert.equal(res.errors.length, 0);
state = snapshot();
assert.equal(state.feeds.find((f) => f.id === blogFeed.id).lastError, '');
assert.equal(state.feeds.find((f) => f.id === blogFeed.id).failCount, 0);

// ---------------------------------------------------------------- 8. import + cap reporting
res = await send({ type: 'IMPORT_FEEDS', entries: [
  { url: 'https://a.example/rss', title: 'A' },
  { url: 'https://b.example/rss', title: 'B' },
  { url: 'https://BLOG.example/rss#again', title: 'dup variant' },
  { url: 'not-a-url', title: 'bad' },
] });
// The import kicks off a refresh on its own; wait for those feeds to be visited so the
// assertions below cannot interleave with it.
await waitFor(() => Object.fromEntries(store).feeds
  .filter((f) => /^https:\/\/(a|b)\.example/.test(f.url))
  .every((f) => f.lastFetched > 0));
assert.equal(res.ok, true);
assert.equal(res.added, 2, 'only new, valid URLs are imported');
assert.equal(res.limitSkipped, 0);
assert.equal(res.max, 100, 'the import reports the subscription cap');
state = snapshot();
assert.equal(state.feeds.length, 4);

// A hole in the outline list must not abort the import. The OPML parser is user-supplied input;
// a `null` where an object was expected used to throw on `entry.url`, lose every feed after the
// bad row, and surface the raw "Cannot read properties of null" string in the UI.
routes.set('https://junk-a.example/rss', feedResponse(rss('Junk A', [twoItems[0]])));
routes.set('https://junk-b.example/rss', feedResponse(rss('Junk B', [twoItems[0]])));
const beforeJunkImport = snapshot().feeds.length;
res = await send({ type: 'IMPORT_FEEDS', entries: [
  null,
  { url: 'https://junk-a.example/rss', title: 'Junk A' },
  'not an object',
  undefined,
  { url: 'https://junk-b.example/rss', title: 'Junk B' },
] });
assert.equal(res.ok, true, 'an import with holes in it still succeeds');
assert.equal(res.added, 2, 'and keeps every usable entry');
assert.equal(snapshot().feeds.length, beforeJunkImport + 2);
await waitFor(() => Object.fromEntries(store).feeds
  .filter((f) => /^https:\/\/junk-[ab]\.example/.test(f.url))
  .every((f) => f.lastFetched > 0));

// `/rss` and `/rss/` are one subscription. The OPML parser has always collapsed them, but the
// importer used to re-expand them into two feeds — two fetches of one address, every article
// stored twice under two feed ids, and no later pass able to merge them.
routes.set('https://slash.example/rss', feedResponse(rss('Slash', [twoItems[0]])));
routes.set('https://slash.example/rss/', feedResponse(rss('Slash', [twoItems[0]])));
const feedsBeforeSlash = snapshot().feeds.length;
res = await send({ type: 'IMPORT_FEEDS', entries: [
  { url: 'https://slash.example/rss' },
  { url: 'https://slash.example/rss/' },
  { url: 'https://SLASH.example/rss' },
] });
assert.equal(res.added, 1, 'a trailing slash is the same subscription, not a second one');
assert.equal(snapshot().feeds.length, feedsBeforeSlash + 1);
assert.equal(
  snapshot().feeds.filter((f) => /^https:\/\/slash\.example\/rss\/?$/.test(f.url)).length,
  1,
  'and only one row is stored'
);
// The add box agrees, so the same address cannot be added again by hand either.
res = await send({ type: 'ADD_FEED', payload: { url: 'https://slash.example/rss/' } });
assert.equal(res.ok, false);
assert.equal(res.error, 'ALREADY_EXISTS');
await waitFor(() => Object.fromEntries(store).feeds
  .filter((f) => /^https:\/\/slash\.example/.test(f.url))
  .every((f) => f.lastFetched > 0));

// Five concurrent adds of one URL: a double-click, or the popup racing the reader. Exactly one
// may claim the subscription — but the other four used to fetch the same feed first (the
// existence check runs before the fetch, and the write is only serialised afterwards), so a
// stray double-click cost five downloads. One fetch, one success, four honest refusals.
routes.set('https://race.example/rss', feedResponse(rss('Race', [twoItems[0]])));
const fetchesBeforeRace = fetchCount;
const raceResults = await Promise.all(Array.from({ length: 5 }, () =>
  send({ type: 'ADD_FEED', payload: { url: 'https://race.example/rss' } })));
assert.equal(fetchesBeforeRace + 1, fetchCount, 'five concurrent adds share one fetch');
assert.equal(raceResults.filter((r) => r.ok).length, 1, 'exactly one of them subscribes');
assert.equal(
  raceResults.filter((r) => !r.ok && r.error === 'ALREADY_EXISTS').length,
  4,
  'the others say "already subscribed" instead of claiming a second subscription'
);
assert.equal(
  snapshot().feeds.filter((f) => /^https:\/\/race\.example/.test(f.url)).length,
  1,
  'and only one row is stored'
);
await waitFor(() => Object.fromEntries(store).feeds
  .filter((f) => /^https:\/\/race\.example/.test(f.url))
  .every((f) => f.lastFetched > 0));

// ---------------------------------------------------------------- 9. read + delete semantics
const blogArticles = state.articles.filter((a) => a.feedId === blogFeed.id);
const starredId = blogArticles.find((a) => a.starred).id;
const removableIds = blogArticles.filter((a) => !a.starred).map((a) => a.id);
res = await send({ type: 'MARK_ARTICLES_READ', articleIds: removableIds.slice(0, 1) });
assert.equal(res.changed, 1);
state = snapshot();
assert.equal(state.articles.find((a) => a.id === removableIds[0]).read, true);

res = await send({ type: 'DELETE_FEED', feedId: blogFeed.id });
assert.equal(res.deleted, true);
state = snapshot();
assert.equal(state.feeds.some((f) => f.id === blogFeed.id), false);
assert.ok(state.articles.some((a) => a.id === starredId), 'starred articles survive unsubscribing');
assert.equal(state.articles.some((a) => a.feedId === blogFeed.id && !a.starred), false,
  'unstarred articles of the removed feed are gone');
assert.equal([...store.keys()].some((k) => k.startsWith('body:') && removableIds.includes(k.slice(5))), false,
  'orphaned bodies are pruned');

// ---------------------------------------------------------------- 10. settings -> alarm
res = await send({ type: 'UPDATE_SETTINGS', settings: { refreshInterval: 15, notifyNew: false } });
assert.equal(res.ok, true);
assert.equal(res.settings.refreshInterval, 15);
assert.equal(alarms.get('lumina_rss_refresh')?.periodInMinutes, 15, 'the alarm follows the setting');

res = await send({ type: 'UPDATE_SETTINGS', settings: { refreshInterval: 0 } });
assert.equal(alarms.has('lumina_rss_refresh'), false, 'manual mode clears the alarm');

// ---------------------------------------------------------------- 11. unknown message
res = await send({ type: 'NOPE' });
assert.equal(res.ok, false);
assert.match(res.error, /Unknown message type/);

// ---------------------------------------------------------------- 12. scheduled refresh notifies once
await send({ type: 'UPDATE_SETTINGS', settings: { refreshInterval: 30, notifyNew: true } });
routes.set('https://a.example/rss', feedResponse(rss('A feed', [twoItems[0], twoItems[1]])));
routes.set('https://b.example/rss', feedResponse(rss('B feed', [{ ...twoItems[0], title: 'B item', guid: 'b1', link: 'https://b.example/1' }])));
await new Promise((r) => setTimeout(r, 10));
emit(listeners.alarm, { name: 'lumina_rss_refresh' });
const notified = await waitFor(() => notifications.length > 0);
assert.equal(notified, true, 'a background refresh with new articles raises one notification');
assert.equal(notifications[0].id, 'lumina_new_articles', 'the notification reuses a stable id');
assert.match(notifications[0].options.message, /\d+/);
// Clicking the banner opens the reader and clears the one-shot notification.
for (const fn of listeners.clicked) fn('lumina_new_articles');
await new Promise((r) => setTimeout(r, 20));
assert.deepEqual(clearedNotifications, ['lumina_new_articles'], 'clicking the banner clears it');

// ---------------------------------------------------------------- 13. an edited item refreshes its cached body
const aItem = { ...twoItems[0], title: 'A one', guid: 'a1', link: 'https://a.example/1' };
routes.set('https://a.example/rss', feedResponse(rss('A feed', [aItem, twoItems[1]])));
res = await send({ type: 'REFRESH_FEEDS' });
assert.equal(res.errors.length, 0);
state = snapshot();
const aFeed = state.feeds.find((f) => /^https:\/\/a\.example/.test(f.url));
const aOne = state.articles.find((art) => art.feedId === aFeed.id && art.title === 'A one');
assert.ok(aOne, 'the item is stored');
assert.match(store.get(`body:${aOne.id}`) || '', /A one body/);

// Same guid, edited text: the article keeps its id and the cached HTML follows the content.
routes.set('https://a.example/rss', feedResponse(
  rss('A feed', [aItem, twoItems[1]]).replace('A one body', 'A one body rewritten')
));
res = await send({ type: 'REFRESH_FEEDS', feedId: aFeed.id });
assert.equal(res.newCount, 0, 'an edit is not a new article');
state = snapshot();
assert.ok(state.articles.some((art) => art.id === aOne.id), 'the article keeps its id');
assert.match(store.get(`body:${aOne.id}`) || '', /rewritten/, 'a changed body is re-cached');

// ---------------------------------------------------------------- 14. big feeds keep the newest bodies
await send({ type: 'UPDATE_SETTINGS', settings: { maxArticlesPerFeed: 20 } });
const bigItems = Array.from({ length: 40 }, (_v, i) => ({
  title: `Big ${i}`,
  link: `https://big.example/${i}`,
  guid: `big-${i}`,
  // Oldest-first document order on purpose: a "first N items" shortcut would keep the
  // bodies of the items that retention then throws away.
  date: new Date(Date.UTC(2026, 4, 1) + i * 3_600_000).toUTCString(),
}));
routes.set('https://big.example/rss', feedResponse(rss('Big', bigItems.slice(0, 20))));
res = await send({ type: 'ADD_FEED', payload: { url: 'https://big.example/rss' } });
assert.equal(res.ok, true);
assert.equal(res.newCount, 20);
const bigFeedId = res.feed.id;

routes.set('https://big.example/rss', feedResponse(rss('Big', bigItems)));
res = await send({ type: 'REFRESH_FEEDS', feedId: bigFeedId });
assert.equal(res.newCount, 20, 'only the newly appeared items count as new');
state = snapshot();
const bigArticles = state.articles.filter((a) => a.feedId === bigFeedId);
assert.equal(bigArticles.length, 20, 'retention keeps maxArticlesPerFeed');
assert.deepEqual(
  bigArticles.map((a) => a.title).sort(),
  bigItems.slice(20).map((item) => item.title).sort(),
  'the newest items are the ones retained'
);
for (const art of bigArticles) {
  assert.ok(art.excerpt.includes('body'), `${art.title} keeps an excerpt`);
  assert.match(store.get(`body:${art.id}`) || '', /Big \d+ body/, `${art.title} keeps its body`);
}

// The 20 items retention threw away are still published by the feed. Re-fetching must not
// report them as news (and must not notify about them) on every single refresh.
res = await send({ type: 'REFRESH_FEEDS', feedId: bigFeedId });
assert.equal(res.newCount, 0, 'trimmed overflow is not re-announced as new');
assert.equal(res.errors.length, 0);

// ---------------------------------------------------------------- 15. bootstrap is idempotent
emit(listeners.installed);
emit(listeners.startup);
await new Promise((r) => setTimeout(r, 20));
state = snapshot();
assert.equal(state.settings.refreshInterval, 30, 'bootstrap normalises settings without resetting them');

// ---------------------------------------------------------------- 16. a long list refreshes in bounded batches
const bulkUrls = Array.from({ length: 51 }, (_v, i) => `https://bulk${i}.example/rss`);
for (const [i, url] of bulkUrls.entries()) {
  routes.set(url, feedResponse(rss(`Bulk feed ${i}`, [
    { ...twoItems[0], title: `Bulk ${i} one`, guid: `bulk-${i}-1`, link: `https://bulk${i}.example/1` },
  ])));
}
res = await send({ type: 'IMPORT_FEEDS', entries: bulkUrls.map((url, i) => ({ url, title: `Bulk ${i}` })) });
assert.equal(res.added, 51, 'the import accepts the whole list');
await waitFor(() => snapshot().feeds
  .filter((f) => f.url.includes('bulk'))
  .every((f) => f.lastFetched > 0));

// One more item per feed: the refresh has to walk all 51 across two batches (50 + 1).
for (const [i, url] of bulkUrls.entries()) {
  routes.set(url, feedResponse(rss(`Bulk feed ${i}`, [
    { ...twoItems[0], title: `Bulk ${i} two`, guid: `bulk-${i}-2`, link: `https://bulk${i}.example/2` },
    { ...twoItems[0], title: `Bulk ${i} one`, guid: `bulk-${i}-1`, link: `https://bulk${i}.example/1` },
  ])));
}
const writesBeforeBulk = storageWrites;
res = await send({ type: 'REFRESH_FEEDS' });
assert.equal(res.errors.length, 0);
assert.equal(res.skipped, 0, 'every due feed is visited across the batches');
assert.equal(res.newCount, 51, 'all 51 feeds contributed through both batches');
assert.ok(
  storageWrites - writesBeforeBulk >= 2,
  `the batch boundary must commit more than once (wrote ${storageWrites - writesBeforeBulk}×)`
);
state = snapshot();
const bulkFeedIds = new Set(state.feeds.filter((f) => f.url.includes('bulk')).map((f) => f.id));
assert.equal(bulkFeedIds.size, 51);
assert.equal(state.articles.filter((a) => bulkFeedIds.has(a.feedId)).length, 102, '51 feeds × 2 articles');
const unreadTotal = state.articles.filter((a) => !a.read).length;
assert.equal(badge.text, unreadTotal > 999 ? '999+' : String(unreadTotal), 'the badge is recomputed once at the end');

// An import must fetch what it added through the *batched* pipeline, not as one independent
// refresh per feed. The per-feed path skips `fetchFeedBatch`, so a 30-feed OPML used to open
// 30 concurrent requests and rewrite the whole store 30 times (49 MB written for a 1.5 MB
// library). Batching makes the number of commits a function of the batch size, not the feed
// count — so an import larger than one batch still commits only a handful of times.
const importUrls = Array.from({ length: 30 }, (_v, i) => `https://imp${i}.example/rss`);
for (const [i, url] of importUrls.entries()) {
  routes.set(url, feedResponse(rss(`Import feed ${i}`, [
    { ...twoItems[0], title: `Imp ${i}`, guid: `imp-${i}-1`, link: `https://imp${i}.example/1` },
  ])));
}
const writesBeforeImport = storageWrites;
res = await send({ type: 'IMPORT_FEEDS', entries: importUrls.map((url, i) => ({ url, title: `Imp ${i}` })) });
assert.equal(res.added, 30, 'the import accepts all 30 feeds');
await waitFor(() => snapshot().feeds.filter((f) => f.url.includes('imp')).every((f) => f.lastFetched > 0));
const importWrites = storageWrites - writesBeforeImport;
assert.ok(
  importWrites <= 4,
  `a 30-feed import must commit in batches, not once per feed (wrote ${importWrites}×)`
);
const importFeedIds = new Set(snapshot().feeds.filter((f) => f.url.includes('imp')).map((f) => f.id));
assert.equal(importFeedIds.size, 30, 'and every imported feed is stored');
assert.equal(
  snapshot().articles.filter((a) => importFeedIds.has(a.feedId)).length,
  30,
  'and each one contributed its article'
);

// ---------------------------------------------------------------- 17. age-based cleanup
state = snapshot();
const anchorFeedId = state.feeds[0].id;
const dayMs2 = 24 * 60 * 60 * 1000;
const seedOld = (id, extra = {}) => ({
  id,
  feedId: anchorFeedId,
  title: `Ancient ${id}`,
  link: `https://old.example/${id}`,
  excerpt: '',
  author: '',
  publishedAt: Date.now() - 30 * dayMs2,
  ...extra,
});
const articleCountBefore = snapshot().articles.length;
store.set('articles', [...store.get('articles'), seedOld('art_old_plain'), seedOld('art_old_starred')]);
store.set('body:art_old_plain', '<p>ancient body</p>');
store.set('articleFlags', { ...store.get('articleFlags'), art_old_starred: 2 });
res = await send({ type: 'UPDATE_SETTINGS', settings: { autoPruneDays: 7 } });
assert.equal(res.ok, true);
// The fixture corpus is dated a few weeks back, so the 7-day window legitimately sweeps a
// lot; what matters is that the rule ran now rather than at the next scheduled refresh.
assert.ok(res.pruned > 0, `enabling the 7-day rule cleans up immediately (pruned ${res.pruned})`);
state = snapshot();
assert.equal(state.settings.autoPruneDays, 7);
assert.equal(state.articles.some((a) => a.id === 'art_old_plain'), false, 'the plain 30-day-old article is gone');
assert.equal(state.articles.some((a) => a.id === 'art_old_starred'), true, 'a starred article is never cleaned');
assert.equal(store.has('body:art_old_plain'), false, 'its cached body went with it');
assert.ok(state.articles.length < articleCountBefore, 'the store actually shrank');

// A refresh enforces it too (the last batch prunes inside its own write).
store.set('articles', [...store.get('articles'), seedOld('art_old_refresh', { publishedAt: Date.now() - 45 * dayMs2 })]);
res = await send({ type: 'REFRESH_FEEDS', feedId: anchorFeedId });
assert.equal(res.errors.length, 0);
state = snapshot();
assert.equal(state.articles.some((a) => a.id === 'art_old_refresh'), false, 'a refresh prunes expired articles');

// Turning it off keeps everything, including the next old article that arrives
res = await send({ type: 'UPDATE_SETTINGS', settings: { autoPruneDays: 0 } });
assert.equal(res.ok, true);
assert.equal(res.pruned, 0, 'nothing is removed while the rule is off');
store.set('articles', [...store.get('articles'), seedOld('art_old_keep', { publishedAt: Date.now() - 60 * dayMs2 })]);
res = await send({ type: 'REFRESH_FEEDS', feedId: anchorFeedId });
state = snapshot();
assert.equal(state.articles.some((a) => a.id === 'art_old_keep'), true, 'switching the rule off stops the cleanup');

// ---------------------------------------------------------------- 18. batch read/unread
state = snapshot();
const batchIds = state.articles.slice(0, 3).map((a) => a.id);
res = await send({ type: 'MARK_ARTICLES_READ', articleIds: batchIds });
assert.equal(res.ok, true);
assert.equal(
  snapshot().articles.filter((a) => batchIds.includes(a.id) && !a.read).length,
  0,
  'MARK_ARTICLES_READ marks the whole batch read'
);
res = await send({ type: 'MARK_ARTICLES_READ', articleIds: batchIds, read: false });
assert.equal(res.changed, 3, 'the same batch can be undone');
assert.equal(
  snapshot().articles.filter((a) => batchIds.includes(a.id) && a.read).length,
  0,
  'and the undo really clears the flags'
);

// ---------------------------------------------------------------- 19. retention applies immediately
// Seed one feed with far more articles than the new limit, so the trim has work to do.
const trimFeed = snapshot().feeds[0];
store.set('articles', [
  ...Array.from({ length: 30 }, (_v, i) => ({
    id: `art_trim_${i}`,
    feedId: trimFeed.id,
    title: `Trim ${i}`,
    link: `https://trim.example/${i}`,
    excerpt: '',
    author: '',
    publishedAt: Date.now() - i * 60_000,
  })),
  ...store.get('articles'),
]);
res = await send({ type: 'UPDATE_SETTINGS', settings: { maxArticlesPerFeed: 20 } });
assert.equal(res.ok, true);
assert.ok(res.trimmed > 0, `lowering the limit trims straight away (trimmed ${res.trimmed})`);
const perFeedKept = new Map();
for (const art of snapshot().articles) {
  if (art.starred || art.filterExempt) continue;
  perFeedKept.set(art.feedId, (perFeedKept.get(art.feedId) || 0) + 1);
}
assert.ok(
  [...perFeedKept.values()].every((count) => count <= 20),
  'no feed keeps more than the configured number of unpinned articles'
);

// ---------------------------------------------------------------- 20. a pinned ("kept") article outlives its feed
const anchorFeed = snapshot().feeds[0];
const keptId = 'art_kept_forever';
store.set('articles', [...store.get('articles'), {
  id: keptId,
  feedId: anchorFeed.id,
  title: 'Kept by the user',
  link: 'https://kept.example/1',
  excerpt: '',
  author: '',
  publishedAt: Date.now() - 90 * 24 * 60 * 60 * 1000,
}]);
store.set('articleFlags', { ...store.get('articleFlags'), [keptId]: 4 });
res = await send({ type: 'DELETE_FEED', feedId: anchorFeed.id });
assert.equal(res.deleted, true);
assert.equal(
  snapshot().articles.some((a) => a.id === keptId),
  true,
  'a "kept" article survives the deletion of its subscription, like a starred one'
);

// ---------------------------------------------------------------- 21. message hardening
const rulesBeforeHarden = store.get('filterRules') || [];
res = await send({ type: 'SAVE_FILTER_RULES' });
assert.equal(res.ok, false, 'a message without `rules` is rejected');
assert.deepEqual(store.get('filterRules') || [], rulesBeforeHarden, 'and cannot wipe the stored rules');

const hardenedFeed = snapshot().feeds[0];
res = await send({ type: 'UPDATE_FEED', feedId: hardenedFeed.id, title: hardenedFeed.title, folder: '保留分组' });
assert.equal(res.ok, true);
res = await send({ type: 'UPDATE_FEED', feedId: hardenedFeed.id, title: hardenedFeed.title });
assert.equal(res.ok, true);
assert.equal(
  snapshot().feeds.find((f) => f.id === hardenedFeed.id).folder,
  '保留分组',
  'a message without a folder keeps the stored one'
);

// A settings payload that is not an object used to reach `'builtinFilters' in patch` and throw;
// the catch-all then handed the raw JS message ("Cannot use 'in' operator…") to the UI as the
// error text. It has to be treated as "nothing to change" instead.
const settingsBeforeJunk = snapshot().settings;
for (const junk of ['dark', 42, null, undefined, []]) {
  res = await send({ type: 'UPDATE_SETTINGS', settings: junk });
  assert.equal(res.ok, true, `a ${JSON.stringify(junk)} settings payload is accepted as a no-op`);
  assert.equal(
    /Cannot use|is not a function|undefined/.test(String(res.error || '')),
    false,
    'and never surfaces an internal JS error'
  );
}
assert.deepEqual(snapshot().settings, settingsBeforeJunk, 'a junk settings payload changes nothing');

// ---------------------------------------------------------------- 22. one feed, one fetch
const dedupeTarget = snapshot().feeds.find((f) => f.id !== hardenedFeed.id) || snapshot().feeds[0];
const fetchesBeforeDedupe = fetchCount;
await Promise.all([
  send({ type: 'REFRESH_FEEDS', feedId: dedupeTarget.id }),
  send({ type: 'REFRESH_FEEDS', feedId: dedupeTarget.id }),
]);
assert.equal(fetchCount - fetchesBeforeDedupe, 1, 'two concurrent refreshes of one feed share one fetch');

// ---------------------------------------------------------------- 23. a cold start hydrates flags
// Rows are stored without `read`/`starred`; a bootstrap that reads them raw would count every
// article as unread and paint the total count in the badge.
const allIds = snapshot().articles.map((a) => a.id);
res = await send({ type: 'MARK_ARTICLES_READ', articleIds: allIds });
assert.equal(res.ok, true);
assert.equal(badge.text, '', 'marking everything read clears the badge');
// Leave one unread so the last badge text ("1") differs from what a correct bootstrap computes.
await send({ type: 'SET_ARTICLE_FLAGS', articleId: allIds[0], read: false });
assert.equal(badge.text, '1', 'one unread article shows as 1');
// Now make every article read in the store *without* going through the badge.
const allReadTable = {};
for (const row of store.get('articles')) allReadTable[row.id] = 1;
for (const id of Object.keys(store.get('articleFlags') || {})) allReadTable[id] = allReadTable[id] || 1;
store.set('articleFlags', allReadTable);
badge.text = 'stale';
emit(listeners.installed);
await waitFor(() => badge.text !== 'stale');
assert.equal(
  badge.text,
  '',
  'a cold start recomputes the badge from hydrated flags, not from raw rows with no read bit'
);

// ---------------------------------------------------------------- 24. a cleanup stays done
// Deleting an article only removes our copy; the feed keeps publishing the item. Without a
// tombstone the next refresh re-created it — unread again — so "clean up" looked like it did
// nothing at all.
const daysAgo = (n) => new Date(Date.now() - n * 24 * 60 * 60 * 1000).toUTCString();
const resurrectUrl = 'https://resurrect.example/rss';
const resurrectItems = [
  { title: 'Fresh', link: 'https://resurrect.example/fresh', guid: 'res-fresh', date: daysAgo(0) },
  { title: 'Ancient', link: 'https://resurrect.example/ancient', guid: 'res-old', date: daysAgo(40) },
];
routes.set(resurrectUrl, feedResponse(rss('Resurrect', resurrectItems)));
res = await send({ type: 'ADD_FEED', payload: { url: resurrectUrl } });
assert.equal(res.ok, true);
const resurrectFeed = snapshot().feeds.find((f) => f.url === resurrectUrl);
const titlesOf = (feedId) => snapshot().articles
  .filter((a) => a.feedId === feedId)
  .map((a) => a.title)
  .sort();
assert.deepEqual(titlesOf(resurrectFeed.id), ['Ancient', 'Fresh']);

// Age-based cleanup: the 40-day-old item is dropped …
res = await send({ type: 'UPDATE_SETTINGS', settings: { autoPruneDays: 7 } });
assert.ok(res.pruned >= 1, 'the age cleanup ran');
assert.deepEqual(titlesOf(resurrectFeed.id), ['Fresh'], 'the expired item is gone');
// … and a refresh that sees it again must not bring it back.
res = await send({ type: 'REFRESH_FEEDS', feedId: resurrectFeed.id });
assert.equal(res.errors.length, 0);
assert.deepEqual(titlesOf(resurrectFeed.id), ['Fresh'], 'the pruned article does not come back');
assert.equal(res.newCount, 0, 'and it is not reported as new either');
assert.ok(
  snapshot().articleGraves && Object.keys(snapshot().articleGraves).length > 0,
  'the deletion was remembered as a tombstone'
);
await send({ type: 'UPDATE_SETTINGS', settings: { autoPruneDays: 0 } });

// "Clean up read articles" is the same story: it used to return unread on the next refresh.
const freshId = snapshot().articles.find((a) => a.feedId === resurrectFeed.id && a.title === 'Fresh').id;
await send({ type: 'MARK_ARTICLES_READ', articleIds: [freshId] });
res = await send({ type: 'CLEAR_READ_ARTICLES' });
assert.ok(res.removed >= 1, 'the read article was cleaned up');
assert.deepEqual(titlesOf(resurrectFeed.id), [], 'nothing is left for that feed');
res = await send({ type: 'REFRESH_FEEDS', feedId: resurrectFeed.id });
assert.deepEqual(titlesOf(resurrectFeed.id), [], 'the cleaned article does not come back');
res = await send({ type: 'REFRESH_FEEDS' });
assert.deepEqual(titlesOf(resurrectFeed.id), [], 'nor on a full refresh');

// A genuinely new item still arrives — tombstones only cover what was deleted.
routes.set(resurrectUrl, feedResponse(rss('Resurrect', [
  ...resurrectItems,
  { title: 'Brand new', link: 'https://resurrect.example/new', guid: 'res-new', date: daysAgo(0) },
])));
res = await send({ type: 'REFRESH_FEEDS', feedId: resurrectFeed.id });
assert.equal(res.newCount, 1, 'new content is unaffected by the tombstone list');
assert.deepEqual(titlesOf(resurrectFeed.id), ['Brand new']);

// Unsubscribing forgets the feed's tombstones, so a later re-subscribe shows the full list.
const writesBeforeDelete = storageWrites;
await send({ type: 'DELETE_FEED', feedId: resurrectFeed.id });
const deleteWrites = storageWrites - writesBeforeDelete;
assert.equal(
  Object.values(snapshot().articleGraves || {}).includes(resurrectFeed.id),
  false,
  'the feed\'s tombstones are dropped with it'
);
// …and the tombstones must be cleared *before* the feed record is removed. Both are separate
// writes, and MV3 can evict the worker between them; writing the removal first left a feed that
// was gone while its tombstones stayed, so re-subscribing showed an almost-empty feed and
// nothing ever cleared them.
{
  // Only the writes this DELETE made: the log spans the whole suite.
  const since = writeLog.length - deleteWrites;
  const window = writeLog.slice(since);
  const gravesAt = window.findIndex((keys) => keys.includes('articleGraves'));
  const feedsAt = window.findIndex((keys) => keys.includes('feeds'));
  assert.ok(gravesAt !== -1, 'the delete wrote the tombstone map');
  assert.ok(feedsAt !== -1, 'the delete wrote the feed list');
  assert.ok(
    gravesAt < feedsAt,
    `tombstones are cleared before the feed is dropped (graves@${gravesAt}, feeds@${feedsAt})`
  );
}
routes.set(resurrectUrl, feedResponse(rss('Resurrect', resurrectItems)));
res = await send({ type: 'ADD_FEED', payload: { url: resurrectUrl } });
assert.equal(res.newCount, 2, 're-subscribing starts from a clean slate');

// ---------------------------------------------------------------- 25. "new" means "stored"
// A feed that lists items older than the age-cleanup window was counted as new and then
// deleted before the write: the toast announced "2 new articles" while the list stayed empty
// — exactly what a cleanup followed by a refresh looked like.
const staleUrl = 'https://stale.example/rss';
const staleItems = [
  { title: 'Stale one', link: 'https://stale.example/1', guid: 'stale-1', date: daysAgo(40) },
  { title: 'Stale two', link: 'https://stale.example/2', guid: 'stale-2', date: daysAgo(41) },
];
routes.set(staleUrl, feedResponse(rss('Stale', staleItems)));
res = await send({ type: 'ADD_FEED', payload: { url: staleUrl } });
const staleFeed = snapshot().feeds.find((f) => f.url === staleUrl);
assert.deepEqual(titlesOf(staleFeed.id).sort(), ['Stale one', 'Stale two']);
res = await send({ type: 'UPDATE_SETTINGS', settings: { autoPruneDays: 7 } });
assert.deepEqual(titlesOf(staleFeed.id), [], 'the 40-day-old items are cleaned up');
// Simulate the cleanup having left no tombstone (an older build, or a sweep that could not
// write one): the refresh still must not announce articles it is about to delete.
store.set('articleGraves', {});
res = await send({ type: 'REFRESH_FEEDS', feedId: staleFeed.id });
assert.equal(res.newCount, 0, 'items the age cleanup would delete are not "new"');
assert.deepEqual(titlesOf(staleFeed.id), [], 'and they are not stored either');

// Subscribing to a feed whose whole catalogue is older than the window reports nothing new.
const staleOnlyUrl = 'https://stale-only.example/rss';
routes.set(staleOnlyUrl, feedResponse(rss('Stale only', staleItems)));
res = await send({ type: 'ADD_FEED', payload: { url: staleOnlyUrl } });
assert.equal(res.newCount, 0, 'a catalogue older than the window is not announced as new');
assert.deepEqual(titlesOf(snapshot().feeds.find((f) => f.url === staleOnlyUrl).id), []);

// A fresh item in the same feed is still counted and stored.
routes.set(staleUrl, feedResponse(rss('Stale', [
  ...staleItems,
  { title: 'Fresh one', link: 'https://stale.example/new', guid: 'stale-new', date: daysAgo(0) },
])));
res = await send({ type: 'REFRESH_FEEDS', feedId: staleFeed.id });
assert.equal(res.newCount, 1, 'a genuinely new item still counts');
assert.deepEqual(titlesOf(staleFeed.id), ['Fresh one']);
await send({ type: 'UPDATE_SETTINGS', settings: { autoPruneDays: 0 } });

// ---------------------------------------------------------------- 26. a merge-time cleanup tombstones too
// An article that ages past the window *between* refreshes is removed by the merge's own
// cleanup. That path has to write the tombstone as well: otherwise widening the window later
// re-downloads it as a brand-new unread article.
const agingUrl = 'https://aging.example/rss';
const agingItems = [
  { title: 'Still fresh', link: 'https://aging.example/1', guid: 'age-fresh', date: daysAgo(0) },
  { title: 'Aged out', link: 'https://aging.example/2', guid: 'age-old', date: daysAgo(40) },
];
routes.set(agingUrl, feedResponse(rss('Aging', agingItems)));
res = await send({ type: 'ADD_FEED', payload: { url: agingUrl } });
const agingFeed = snapshot().feeds.find((f) => f.url === agingUrl);
assert.deepEqual(titlesOf(agingFeed.id).sort(), ['Aged out', 'Still fresh']);
// Turn the cleanup on without going through UPDATE_SETTINGS, so the *merge* is what prunes.
store.set('settings', { ...store.get('settings'), autoPruneDays: 7 });
res = await send({ type: 'REFRESH_FEEDS', feedId: agingFeed.id });
assert.equal(res.errors.length, 0);
assert.deepEqual(titlesOf(agingFeed.id), ['Still fresh'], 'the expired article is removed by the refresh');
const agedRow = (store.get('articles') || []).find((a) => a.title === 'Aged out');
assert.equal(agedRow, undefined, 'and it is really gone from the store');
assert.equal(
  Object.keys(store.get('articleGraves') || {}).some((id) => snapshot().articleGraves[id] === agingFeed.id),
  true,
  'the refresh left a tombstone for the feed'
);
// Widening the window must not resurrect it.
store.set('settings', { ...store.get('settings'), autoPruneDays: 0 });
res = await send({ type: 'REFRESH_FEEDS', feedId: agingFeed.id });
assert.deepEqual(
  titlesOf(agingFeed.id),
  ['Still fresh'],
  'turning the cleanup off does not bring back an article the cleanup deleted'
);

// ---------------------------------------------------------------- 22. `found` distinguishes a no-op from a lost row
// `changed: false` used to mean two very different things: the store already holds the requested
// value (a successful no-op — another tab got there first) and the article is gone (a real
// refusal). The reader treated both as failure, so it rolled the star back and toasted an error
// for a write that had taken effect.
{
  const target = snapshot().articles.find((a) => a.read) || snapshot().articles[0];
  // Already in this state: `changed: false`, but the row exists.
  const noop = await send({ type: 'SET_ARTICLE_FLAGS', articleId: target.id, read: Boolean(target.read) });
  assert.equal(noop.ok, true, 'setting the value a row already has succeeds');
  assert.equal(noop.changed, false, 'and reports no change');
  assert.equal(noop.found, true, 'but says the article was found, so the caller must not roll back');

  const missing = await send({ type: 'SET_ARTICLE_FLAGS', articleId: 'art_does-not-exist', read: true });
  assert.equal(missing.ok, true, 'the message itself is valid');
  assert.equal(missing.found, false, 'an unknown id is reported as not found');

  // Same contract for the batched path: all-already-read is a no-op, not a refusal.
  const readIds = snapshot().articles.filter((a) => a.read).map((a) => a.id).slice(0, 3);
  if (readIds.length > 0) {
    const batchNoop = await send({ type: 'MARK_ARTICLES_READ', articleIds: readIds });
    assert.equal(batchNoop.changed, 0, 'already-read ids change nothing');
    assert.equal(batchNoop.found, readIds.length, 'but every one of them was found');
  }
  const batchMissing = await send({ type: 'MARK_ARTICLES_READ', articleIds: ['art_nope_1', 'art_nope_2'] });
  assert.equal(batchMissing.found, 0, 'ids that are all gone report found: 0');
}

// ---------------------------------------------------------------- 23. untrusted titles never throw
// `(title || '').trim()` threw `"(title || \"\").trim is not a function"` on a non-string payload,
// and on the import path one bad row aborted the whole file — losing every other subscription.
{
  const before = snapshot().feeds.length;
  routes.set('https://blog.example/rss2', feedResponse(rss('Blog Two', twoItems)));
  const weird = await send({ type: 'ADD_FEED', payload: { url: 'https://blog.example/rss2', title: 42, folder: 7 } });
  assert.equal(weird.ok, true, 'a numeric title is ignored rather than thrown');
  assert.equal(typeof weird.feed.title, 'string', 'the stored title is a string');
  assert.equal(weird.feed.folder, '', 'and a numeric folder becomes empty');
  assert.equal(snapshot().feeds.length, before + 1, 'the subscription is created');

  const imported = await send({
    type: 'IMPORT_FEEDS',
    entries: [
      { url: 'https://import.test/a', title: 7, folder: {} },
      { url: 'https://import.test/b', title: 'B' },
    ],
  });
  assert.equal(imported.ok, true, 'one malformed row does not abort the import');
  assert.equal(imported.added, 2, 'and every valid feed in the file is still imported');
}

// ---------------------------------------------------------------- 24. import replies distinguish duplicates from an empty file
// Re-importing your own OPML used to answer `added: 0`, which the UI reported as "no feeds in
// this file".
{
  const again = await send({
    type: 'IMPORT_FEEDS',
    entries: [{ url: 'https://import.test/a' }, { url: 'https://import.test/b' }],
  });
  assert.equal(again.added, 0, 'nothing new is added');
  assert.equal(again.skippedDuplicates, 2, 'and the duplicates are counted, not silently dropped');

  const empty = await send({ type: 'IMPORT_FEEDS', entries: [] });
  assert.equal(empty.added, 0);
  assert.equal(empty.skippedDuplicates, 0, 'an empty file reports no duplicates either');
}

// ---------------------------------------------------------------- 25. deleting a feed that is already gone writes nothing
{
  const before = snapshot().feeds.length;
  const snapshotBefore = JSON.stringify(store.get('articles') || []);
  const gone = await send({ type: 'DELETE_FEED', feedId: 'feed_never_existed' });
  assert.equal(gone.ok, true, 'the message is accepted');
  assert.equal(gone.deleted, false, 'but nothing was deleted');
  assert.equal(snapshot().feeds.length, before, 'the feed list is untouched');
  assert.equal(JSON.stringify(store.get('articles') || []), snapshotBefore, 'and the article array is not rewritten');
}

console.log(`BACKGROUND TEST PASSED: subscribe, dedupe, HTML discovery, incremental refresh, 304 fast path, redirect id stability, failure bookkeeping, import, read/delete semantics, batched read/unread, immediate retention, pinned-article survival, cleanups that stay done, honest new-article counts, merge-time cleanup tombstones, hardened messages (including non-string titles), found-vs-changed flag replies, duplicate-aware import replies, no-op deletes that write nothing, single-fetch de-duplication, cold-start hydration, alarm settings and background notification (${fetchCount} fetches).`);
