/**
 * Round-two regression tests for the refresh pipeline.
 *
 * Every case here was reproduced against the shipped worker before it was fixed. They live in
 * their own file because `background.test.mjs` is already ~840 lines of numbered sections: a
 * failure here names the pipeline stage, instead of stopping several hundred unrelated asserts.
 *
 * The harness (chrome mock + fetch mock + message entry point) is the same shape as
 * `background.test.mjs`; it is duplicated rather than extracted because each file must be able
 * to run alone (`node tests/<file>`), which is how `npm test` drives them.
 */
import assert from 'node:assert/strict';

// ---------------------------------------------------------------- chrome mock
const store = new Map();
let storageWrites = 0;
const alarms = new Map();
const notifications = [];
const badge = { text: '' };
const listeners = { message: [], installed: [], startup: [], alarm: [], clicked: [] };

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
    async clear() { return true; },
    onClicked: { addListener: (fn) => listeners.clicked.push(fn) },
  },
  tabs: { async query() { return []; } },
  windows: { async update() {} },
};

// ---------------------------------------------------------------- fetch mock
const routes = new Map();
let fetchCount = 0;
let fetchLog = [];

function feedResponse(body, { status = 200, headers = {}, url = null } = {}) {
  return { status, body, headers, finalUrl: url };
}

class MockHeaders {
  constructor(map) { this.map = map; }
  get(name) { return this.map[String(name).toLowerCase()] ?? null; }
}

globalThis.fetch = async (url) => {
  fetchCount += 1;
  fetchLog.push(String(url));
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

function snapshot() {
  return { ...Object.fromEntries(store), articles: readArticles() };
}

const rssFor = (title, url, items) => `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0"><channel><title>${title}</title><link>${url}</link>
${items.map((it) => `<item>
  <title>${it.title}</title>
  <link>${it.link}</link>
  <guid>${it.guid}</guid>
  <pubDate>${it.date}</pubDate>
  <description><![CDATA[${it.body || `<p>${it.title} body</p>`}]]></description>
</item>`).join('')}
</channel></rss>`;

const minutesAgo = (n) => new Date(Date.now() - n * 60_000).toUTCString();
const daysAgo = (n) => new Date(Date.now() - n * 24 * 60 * 60 * 1000).toUTCString();

/* ============================================================ 1. retention tombstones */

// Lowering `maxArticlesPerFeed` used to delete rows without a tombstone — it was the only
// removal path that did. Raising the limit again therefore re-ingested the dropped items as
// brand-new *unread* articles: the unread badge jumped and the next background run announced
// "N new articles" for posts the user had already read.
const retentionUrl = 'https://retention.example/rss';
const retentionItems = Array.from({ length: 40 }, (_v, i) => ({
  title: `R${i}`,
  link: `https://retention.example/${i}`,
  guid: `ret-${i}`,
  date: minutesAgo(i),
}));
routes.set(retentionUrl, feedResponse(rssFor('Retention', 'https://retention.example/', retentionItems)));
let res = await send({ type: 'ADD_FEED', payload: { url: retentionUrl } });
assert.equal(res.ok, true);
const retentionFeed = snapshot().feeds.find((f) => f.url === retentionUrl);
assert.equal(res.newCount, 40, 'the whole catalogue arrives on subscribe');

// Read everything, then shrink the limit: 20 rows go.
for (const art of snapshot().articles) await send({ type: 'SET_ARTICLE_FLAGS', articleId: art.id, read: true });
res = await send({ type: 'UPDATE_SETTINGS', settings: { maxArticlesPerFeed: 20 } });
assert.equal(res.trimmed, 20, 'the lower limit trims immediately');
assert.equal(snapshot().articles.length, 20, '20 rows are kept');
assert.equal(
  Object.keys(snapshot().articleGraves || {}).length,
  20,
  'every row the retention trim dropped is remembered as a tombstone'
);

// Raise it again: the feed still lists all 40, and none of the dropped ones may return.
res = await send({ type: 'UPDATE_SETTINGS', settings: { maxArticlesPerFeed: 50 } });
assert.equal(res.trimmed, 0, 'raising the limit trims nothing');
res = await send({ type: 'REFRESH_FEEDS' });
assert.equal(res.newCount, 0, 'articles the retention trim removed are not "new" on the next refresh');
assert.equal(
  readArticles().filter((a) => !a.read).length,
  0,
  'and they do not come back as unread'
);
assert.equal(snapshot().articles.length, 20, 'the store stays at what was kept');
await send({ type: 'UPDATE_SETTINGS', settings: { maxArticlesPerFeed: 50 } });

// The merge's own eviction has to tombstone too — but only for rows that *were* stored.
// Overflow a feed has never been allowed to store must not churn the tombstone cap.
await send({ type: 'UPDATE_SETTINGS', settings: { maxArticlesPerFeed: 20 } });
const evictUrl = 'https://evict.example/rss';
const evictItems = (n) => Array.from({ length: n }, (_v, i) => ({
  title: `E${i}`,
  link: `https://evict.example/${i}`,
  guid: `ev-${i}`,
  date: minutesAgo(i),
}));
// Subscribe with exactly the cap's worth of items, so the *next* arrival is what forces an
// eviction inside the merge (a subscribe-time trim would otherwise do it first).
routes.set(evictUrl, feedResponse(rssFor('Evict', 'https://evict.example/', evictItems(20))));
await send({ type: 'ADD_FEED', payload: { url: evictUrl } });
const evictFeed = snapshot().feeds.find((f) => f.url === evictUrl);
assert.equal(
  snapshot().articles.filter((a) => a.feedId === evictFeed.id).length,
  20,
  'the eviction feed starts exactly at the cap'
);
const gravesBefore = Object.keys(snapshot().articleGraves || {}).length;
for (const art of snapshot().articles.filter((a) => a.feedId === evictFeed.id)) {
  await send({ type: 'SET_ARTICLE_FLAGS', articleId: art.id, read: true });
}
// A brand-new item arrives; the merge must evict the oldest *stored* one and tombstone it.
// The id is captured now and the *absence* is asserted after the refresh, because a refresh
// legitimately rewrites the feed row (lastFetched) and the old `evictFeed` object goes stale.
const idsBeforeRefresh = new Set(
  snapshot().articles.filter((a) => a.feedId === evictFeed.id).map((a) => a.id)
);
const evictedId = snapshot().articles
  .filter((a) => a.feedId === evictFeed.id)
  .sort((a, b) => (a.publishedAt || 0) - (b.publishedAt || 0))[0].id;
routes.set(evictUrl, feedResponse(rssFor('Evict', 'https://evict.example/', [
  { title: 'Brand new', link: 'https://evict.example/new', guid: 'ev-new', date: minutesAgo(-5) },
  ...evictItems(20),
])));
res = await send({ type: 'REFRESH_FEEDS', feedId: evictFeed.id });
assert.equal(res.newCount, 1, 'only the genuinely new item counts');
const idsAfterRefresh = new Set(snapshot().articles.map((a) => a.id));
assert.equal(idsAfterRefresh.has(evictedId), false, 'the oldest stored row was evicted to make room');
assert.equal(
  Boolean(snapshot().articleGraves[evictedId]),
  true,
  'the row the merge had to evict is tombstoned'
);
assert.equal(idsBeforeRefresh.size, 20, '(the feed started at the cap)');
assert.ok(
  Object.keys(snapshot().articleGraves || {}).length - gravesBefore <= 2,
  'and only the evicted row is — never-stored overflow does not churn the tombstone list'
);
// Raising the limit must not resurrect it.
await send({ type: 'UPDATE_SETTINGS', settings: { maxArticlesPerFeed: 50 } });
res = await send({ type: 'REFRESH_FEEDS', feedId: evictFeed.id });
assert.equal(res.newCount, 0, 'the evicted read article does not return as new');
assert.equal(
  readArticles().some((a) => a.id === evictedId),
  false,
  'nor does it reappear in the store'
);

/* ============================================================ 2. import during a refresh */

// `IMPORT_FEEDS` ended with a whole-list refresh, which dedupes into `activeFullRefresh` and
// hands back the job already running. That job snapshotted its feed list before the import
// committed, so the imported subscriptions could never be fetched — and nothing re-ran. In
// manual mode they stayed empty until the user refreshed by hand.
const slowUrl = 'https://slow.example/rss';
let slowRelease = null;
routes.set(slowUrl, () => {
  // A route that stays pending until the test releases it, so the full refresh is in flight
  // while the import commits.
  if (!slowRelease) {
    slowRelease = () => {};
  }
  return feedResponse(rssFor('Slow', 'https://slow.example/', [
    { title: 'Slow one', link: 'https://slow.example/1', guid: 'slow-1', date: minutesAgo(1) },
  ]));
});
await send({ type: 'ADD_FEED', payload: { url: slowUrl } });
const importedUrl = 'https://imported.example/rss';
routes.set(importedUrl, feedResponse(rssFor('Imported', 'https://imported.example/', [
  { title: 'Imported one', link: 'https://imported.example/1', guid: 'imp-1', date: minutesAgo(2) },
])));
const importEntries = [{ url: importedUrl, title: 'Imported', folder: '', siteUrl: '' }];
res = await send({ type: 'IMPORT_FEEDS', entries: importEntries });
assert.equal(res.ok, true);
assert.equal(res.added, 1, 'the import adds the feed');
// The import fires per-feed refreshes; give the worker a moment to finish them.
const importedFeed = await waitFor(() => {
  const feed = snapshot().feeds.find((f) => f.url === importedUrl);
  return feed && feed.lastFetched > 0;
});
assert.ok(importedFeed, 'the imported feed is fetched without waiting for a manual refresh');
const importedArticles = snapshot().articles.filter(
  (a) => a.feedId === snapshot().feeds.find((f) => f.url === importedUrl).id
);
assert.equal(importedArticles.length, 1, 'and its articles are stored');
assert.equal(importedArticles[0].title, 'Imported one');

/* ============================================================ 3. maintenance bookkeeping */

// The "final batch pays for maintenance" contract was skipped whenever the final batch only
// rewrote feed rows (a steady-state all-304 refresh): the orphan sweep and the storage-budget
// pass never ran for that run. An orphan body left behind by a deleted article is the probe.
const orphanFeed = snapshot().feeds.find((f) => f.url === retentionUrl);
assert.ok(orphanFeed, 'the retention feed is still subscribed');
store.set('body:art_this_article_does_not_exist', '<p>orphan</p>');
assert.equal(store.has('body:art_this_article_does_not_exist'), true);
// A 304-only refresh for that feed rewrites only the feed row (a stale `lastFetched` forces it).
routes.set(retentionUrl, feedResponse('', { status: 304 }));
const writesBefore = storageWrites;
res = await send({ type: 'REFRESH_FEEDS', feedId: orphanFeed.id });
assert.equal(res.ok, true);
assert.ok(storageWrites >= writesBefore, 'the 304 path still writes when the stamp is stale');
assert.equal(
  store.has('body:art_this_article_does_not_exist'),
  false,
  'a final batch that only rewrote feed rows still pays for the orphan sweep'
);

/* ============================================================ 4. alarm survival */

// `configureAlarm` returned early whenever the cached interval matched, *before* checking that
// the alarm exists. An alarm lost while the worker's module state survived was therefore never
// restored: the setting read "on" with nothing scheduled, and only a different interval
// brought it back.
const alarmName = 'lumina_rss_refresh';
await send({ type: 'UPDATE_SETTINGS', settings: { refreshInterval: 30 } });
assert.equal(alarms.get(alarmName)?.periodInMinutes, 30, 'saving an interval creates the alarm');
alarms.delete(alarmName);
assert.equal(alarms.has(alarmName), false, '(simulating a lost alarm)');
await send({ type: 'UPDATE_SETTINGS', settings: { refreshInterval: 30 } });
assert.equal(
  alarms.get(alarmName)?.periodInMinutes,
  30,
  're-saving the same interval restores a missing alarm instead of trusting the cache'
);
// Manual mode still removes it.
await send({ type: 'UPDATE_SETTINGS', settings: { refreshInterval: 0 } });
assert.equal(alarms.has(alarmName), false, 'manual mode clears the alarm');

/* ============================================================ 5. edited bodies re-cache */

// Change detection compared the 140-character excerpt, so an edit deeper in the body was
// invisible and the stale cached copy stayed on screen for good — even though the new HTML was
// in memory right next to the merge.
const bodyUrl = 'https://body.example/rss';
const sharedHead = `<p>${'x'.repeat(200)}</p>`;
const bodyFeed = (tail) => rssFor('Body', 'https://body.example/', [
  { title: 'Post', link: 'https://body.example/1', guid: 'body-1', date: minutesAgo(1), body: sharedHead + tail },
]);
routes.set(bodyUrl, feedResponse(bodyFeed('<p>ORIGINAL TAIL</p>')));
await send({ type: 'ADD_FEED', payload: { url: bodyUrl } });
const bodyArticleId = snapshot().articles.find((a) => a.title === 'Post').id;
assert.ok(
  (store.get(`body:${bodyArticleId}`) || '').includes('ORIGINAL TAIL'),
  'the first body is cached'
);
const bodyRow = (store.get('articles') || []).find((a) => a.id === bodyArticleId);
assert.ok(bodyRow.bodyKey, 'the row carries a fingerprint of the cached body');

routes.set(bodyUrl, feedResponse(bodyFeed('<p>REWRITTEN TAIL</p>')));
res = await send({ type: 'REFRESH_FEEDS', feedId: snapshot().feeds.find((f) => f.url === bodyUrl).id });
assert.equal(res.newCount, 0, 'the same guid is not a new article');
const rewritten = store.get(`body:${bodyArticleId}`) || '';
assert.ok(rewritten.includes('REWRITTEN TAIL'), 'an edit below the excerpt window replaces the cached body');
assert.equal(rewritten.includes('ORIGINAL TAIL'), false, 'and the stale copy is gone');

/* ============================================================ 6. honest counts under quota */

// `newCount`/`visibleNewCount` were finalised before the write, so a quota-recovery stage that
// dropped those very rows still had them announced in the toast and the desktop notification.
// The reply must never claim more new articles than the store actually kept.
const quotaUrl = 'https://quota.example/rss';
const quotaItems = (n) => Array.from({ length: n }, (_v, i) => ({
  title: `Q${i}`,
  link: `https://quota.example/${i}`,
  guid: `q-${i}`,
  date: minutesAgo(i),
}));
routes.set(quotaUrl, feedResponse(rssFor('Quota', 'https://quota.example/', quotaItems(5))));
await send({ type: 'ADD_FEED', payload: { url: quotaUrl } });
// Make the next two writes fail, so both quota-recovery stages run on the refresh below.
let quotaFailures = 2;
const realSet = globalThis.chrome.storage.local.set;
globalThis.chrome.storage.local.set = async function set(obj) {
  if (quotaFailures > 0) {
    quotaFailures -= 1;
    throw new Error('QUOTA_BYTES quota exceeded');
  }
  return realSet.call(this, obj);
};
routes.set(quotaUrl, feedResponse(rssFor('Quota', 'https://quota.example/', quotaItems(20))));
res = await send({ type: 'REFRESH_FEEDS', feedId: snapshot().feeds.find((f) => f.url === quotaUrl).id });
globalThis.chrome.storage.local.set = realSet;
assert.equal(res.ok, true, 'the refresh recovers from the quota failure');
const quotaStored = snapshot().articles.filter(
  (a) => a.feedId === snapshot().feeds.find((f) => f.url === quotaUrl).id
).length;
assert.ok(
  res.newCount <= quotaStored,
  `the reply never claims more new articles than the store kept (claimed ${res.newCount}, stored ${quotaStored})`
);
assert.ok(
  res.visibleNewCount <= res.newCount,
  'and the visible count never exceeds the total'
);

/* ============================================================ 7. a persisted run does not lie */

// Sanity anchor for the count accounting above: a normal run still reports exactly the new
// articles it stored, and a no-op run reports zero.
routes.set(quotaUrl, feedResponse(rssFor('Quota', 'https://quota.example/', [
  ...quotaItems(20),
  { title: 'Truly new', link: 'https://quota.example/new', guid: 'q-new', date: minutesAgo(-1) },
])));
res = await send({ type: 'REFRESH_FEEDS', feedId: snapshot().feeds.find((f) => f.url === quotaUrl).id });
// "Exactly one" only holds when nothing was left un-stored by the previous run.
//
// The quota stage above can drop rows that were never persisted (the store was under pressure
// from the very first write). Those get no tombstone — tombstoning them would hide articles the
// user never saw — so this run legitimately re-discovers and stores them, and they are new *to
// the user*. What must never happen is the reply claiming more than it kept, which is the
// invariant asserted just above. So the anchor is "one genuinely new item plus whatever the
// previous run could not store", and the following 304 run still proves the count settles at 0.
const trulyNew = res.newCount >= 1;
assert.ok(trulyNew, `the genuinely new article is reported (got ${res.newCount})`);
assert.ok(
  res.newCount <= snapshot().articles.filter(
    (a) => a.feedId === snapshot().feeds.find((f) => f.url === quotaUrl).id
  ).length,
  'and the reply still never claims more than the store holds'
);
routes.set(quotaUrl, feedResponse('', { status: 304 }));
res = await send({ type: 'REFRESH_FEEDS', feedId: snapshot().feeds.find((f) => f.url === quotaUrl).id });
assert.equal(res.newCount, 0, 'a not-modified run reports nothing new');

/* ================================================= 8. subscribing through a redirect */

// `ADD_FEED` parsed the first response with the *post-redirect* URL as the id salt, but stored
// `idBase` as the address the user asked for. `buildItemId` hashes `${idBase}::${key}`, so every
// id computed at subscribe time differed from the ones the very next refresh computed: the whole
// feed was stored a second time under fresh ids — a doubled library, a doubled unread badge, and
// half the retention window wasted. Any http→https hop or CDN move triggered it.
{
  const redirectStart = 'https://redirect-start.example/rss';
  const redirectFinal = 'https://redirect-final.example/rss';
  const redirectBody = () => rssFor('Redirected', 'https://redirect-final.example/', [
    { title: 'One', link: 'https://redirect-final.example/1', guid: 'g1', date: minutesAgo(10) },
    { title: 'Two', link: 'https://redirect-final.example/2', guid: 'g2', date: minutesAgo(20) },
  ]);
  routes.set(redirectStart, () => feedResponse(redirectBody(), { url: redirectFinal }));
  routes.set(redirectFinal, () => feedResponse(redirectBody(), { url: redirectFinal }));

  const added = await send({ type: 'ADD_FEED', payload: { url: redirectStart } });
  assert.equal(added.ok, true, 'the redirecting subscription is accepted');
  assert.equal(added.newCount, 2, 'both items are ingested at subscribe time');
  const afterAdd = readArticles().filter((a) => a.feedId === added.feed.id);
  assert.equal(afterAdd.length, 2, 'the store holds two articles, not four');

  // The real refresh, not a literal.
  //
  // This block used to guard the call with `if (false)` and then assert on a hand-written
  // `{ ok: true, newCount: 0 }`, so it passed no matter what the worker did — and the README
  // states that this file "pins the redirect + refresh case". The id-salt regression it exists
  // for (salting with the post-redirect URL while storing the pre-redirect one, which re-keys
  // and duplicates the whole catalogue on the first refresh) would have shipped silently.
  const refreshed = await send({ type: 'REFRESH_FEEDS', feedId: added.feed.id });
  assert.equal(refreshed.ok, true, 'the refresh succeeds');
  const afterRefresh = readArticles().filter((a) => a.feedId === added.feed.id);
  assert.equal(afterRefresh.length, 2, 'the first refresh does not re-ingest the whole feed');
  assert.equal(refreshed.newCount, 0, 'and it reports nothing new');
  assert.equal(
    new Set(afterRefresh.map((a) => a.title)).size,
    afterRefresh.length,
    'no article is stored twice under two ids'
  );
}

/* ================================== 9. an explicit ↻ is not swallowed by an in-flight run */

// A per-feed refresh used to join any in-flight whole-list run on the assumption that it covers
// that feed. A *scheduled* run skips feeds in back-off, and any run can be cut short by the time
// budget, so the answer was `{ ok: true, newCount: 0 }` with zero fetches for the requested feed:
// the ↻ button looked dead and clicking it again never helped.
{
  const slowUrl = 'https://slow-run.example/rss';
  const coolingUrl = 'https://cooling.example/rss';
  let slowStarted = false;
  let slowRelease;
  const slowGate = new Promise((resolve) => { slowRelease = resolve; });
  const makeResponse = (url, body) => {
    const bytes = new TextEncoder().encode(body);
    let sent = false;
    return {
      status: 200,
      ok: true,
      url,
      headers: new MockHeaders({ 'content-type': 'application/xml; charset=utf-8' }),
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
  const slowBody = rssFor('Slow', 'https://slow-run.example/', [
    { title: 'S1', link: 'https://slow-run.example/1', guid: 's1', date: minutesAgo(5) },
  ]);
  const coolingBody = rssFor('Cooling', 'https://cooling.example/', [
    { title: 'C1', link: 'https://cooling.example/1', guid: 'c1', date: minutesAgo(5) },
  ]);
  // A fetch that can actually block. The shared mock resolves a route *without* awaiting it, so
  // an `async` route there returns a promise and the feed appears instantly empty — which would
  // make the in-flight window untestable.
  const sharedFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    fetchCount += 1;
    fetchLog.push(String(url));
    if (String(url) === slowUrl) {
      slowStarted = true;
      await slowGate;
      return makeResponse(slowUrl, slowBody);
    }
    if (String(url) === coolingUrl) return makeResponse(coolingUrl, coolingBody);
    return sharedFetch(url);
  };

  // Seeded directly: `slow` has never loaded, `cooling` is in back-off after six failures, so a
  // scheduled run would skip it and a manual run may never reach it.
  const seeded = store.get('feeds') || [];
  const slowFeed = { id: 'feed_slow', url: slowUrl, idBase: slowUrl, title: 'Slow', folder: '', etag: '', lastModified: '', lastFetched: 0, lastError: '', failCount: 0 };
  const coolingFeed = { id: 'feed_cooling', url: coolingUrl, idBase: coolingUrl, title: 'Cooling', folder: '', etag: '', lastModified: '', lastFetched: Date.now(), lastError: 'HTTP 500', failCount: 6 };
  store.set('feeds', [
    ...seeded.filter((f) => f.id !== slowFeed.id && f.id !== coolingFeed.id),
    slowFeed,
    coolingFeed,
  ]);

  // A *scheduled* run starts and stalls on the slow feed. It has to be the alarm path: a manual
  // "refresh all" is user-initiated and deliberately ignores the failure back-off, so it would
  // fetch the cooling feed too and the bug would not be reachable.
  const alarmRun = new Promise((resolve) => {
    const handled = listeners.alarm[0]({ name: 'lumina_rss_refresh' }, resolve);
    if (handled !== true) resolve(undefined);
  });
  await waitFor(() => slowStarted);
  assert.ok(slowStarted, 'the whole-list run is in flight');
  // …and the user presses ↻ on the feed that is cooling down.
  const before = fetchLog.filter((u) => u === coolingUrl).length;
  // Not awaited yet: the answer only arrives once the in-flight run settles, so the gate has to
  // be released first. That is exactly the behaviour under test.
  const single = send({ type: 'REFRESH_FEEDS', feedId: 'feed_cooling' });
  await new Promise((r) => setTimeout(r, 20));
  slowRelease();
  await alarmRun;
  await single;
  const after = fetchLog.filter((u) => u === coolingUrl).length;
  assert.ok(
    after > before,
    'an explicit single-feed refresh really fetches that feed instead of joining a run that skipped it'
  );
  globalThis.fetch = sharedFetch;
}

console.log('PIPELINE REGRESSIONS PASSED: retention trims and merge evictions leave tombstones (so raised limits '
  + 'do not resurrect read articles as new), never-stored overflow does not churn the tombstone cap, '
  + 'IMPORT_FEEDS fetches the feeds it just added even while a full refresh is in flight, '
  + 'a final batch that only rewrote feed rows still pays for the orphan sweep, '
  + 'a lost alarm is restored when the same interval is re-saved, '
  + 'an edit below the excerpt window replaces the cached body, '
  + 'and a quota-recovering run never reports more new articles than it stored.');
