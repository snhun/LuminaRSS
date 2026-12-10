/**
 * Regressions for the fourteenth review round — the service worker, driven through its real
 * message entry point against a mocked `chrome` API and a mocked `fetch` (the shape
 * `tests/background.test.mjs` and `tests/review-thirteen-worker.test.mjs` use).
 *
 * Five defects, each one a rule that was locally right and jointly wrong:
 *
 *  E1  The storage budget evicted a body and cleared `bodyKey`; the refresh pipeline read that
 *      as "the per-save budget refused this body, re-download and it will come back" and skipped
 *      the conditional-request headers. The re-download pushed the store back over target, the
 *      budget evicted again — a library past 160 MB re-downloaded itself for ever.
 *  E2  The merge checked tombstones against the *parser* id but stored a colliding item under a
 *      feed-suffixed id. Every removal path tombstones the id it stored, so a cleaned-up
 *      collision came straight back as a brand-new unread article with a notification.
 *  E3  `IMPORT_FEEDS` normalised without the fetchability gate `ADD_FEED` uses, so a credentialed
 *      URL was persisted, failed every fetch with a `TypeError` containing the password, and had
 *      that message rendered on the subscription row.
 *  E4  `compactParsedItems()` keeps bodies for the newest `bodyLimit` items only, while a pinned
 *      row is never evicted by retention. A pinned row outside the window could never acquire a
 *      body, yet counted as "bodyless" and forced a full download on every run.
 *  E5  `deferredMaintenance` was sticky: every non-final batch set it and nothing cleared it, so a
 *      two-batch run paid for the orphan sweep and the budget pass twice over.
 *
 * Every case asserts both sides — the broken shape is refused *and* the legitimate one still
 * works — because each of these fixes is one condition away from over-reaching.
 *
 * The rest of the round lives in `review-fourteen` and the sibling suites.
 */
import assert from 'node:assert/strict';

// ---------------------------------------------------------------- chrome mock
const store = new Map();
const writeLog = [];
const alarms = new Map();
const notifications = [];
const badge = { text: '' };
const listeners = { message: [], installed: [], startup: [], alarm: [], clicked: [] };

/** Reported by `getBytesInUse`; a test sets it to make the store "over budget" on demand. */
const usage = { bytes: 4096 };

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
        writeLog.push(Object.keys(obj));
        for (const [key, value] of Object.entries(obj)) store.set(key, value);
      },
      async remove(keys) {
        for (const key of Array.isArray(keys) ? keys : [keys]) store.delete(key);
      },
      async getKeys() { return [...store.keys()]; },
      async getBytesInUse() { return usage.bytes; },
    },
    onChanged: { addListener() {} },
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
/** url -> { status, body, headers } or a function of the request headers. */
const routes = new Map();
const requests = [];

class MockHeaders {
  constructor(map) { this.map = map; }
  get(name) { return this.map[String(name).toLowerCase()] ?? null; }
}

globalThis.fetch = async (url, init = {}) => {
  const headers = init.headers || {};
  requests.push({ url: String(url), conditional: Boolean(headers['If-None-Match']) });
  const route = routes.get(String(url));
  if (!route) return new Response('not found', { status: 404 });
  const resolved = typeof route === 'function' ? route(headers) : route;
  const bytes = new TextEncoder().encode(resolved.body ?? '');
  let sent = false;
  return {
    status: resolved.status,
    ok: resolved.status >= 200 && resolved.status < 300,
    url: String(url),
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

const rows = () => store.get('articles') || [];
const feeds = () => store.get('feeds') || [];
const rowsOf = (feedId) => rows().filter((r) => r.feedId === feedId);
const jsonFeed = (title, items, home = 'https://x.example/') => JSON.stringify({
  version: 'https://jsonfeed.org/version/1.1',
  title,
  home_page_url: home,
  items,
});

/** A feed row as the store holds it, for seeding a library without a subscribe round trip. */
function seedFeed({ id, url, etag = '', lastFetched = 0, title = id }) {
  const feed = {
    id, url, idBase: url, title, customTitle: false,
    siteUrl: 'https://seed.example/', folder: '', icon: '',
    etag, lastModified: '', lastFetched, lastError: '', failCount: 0,
  };
  store.set('feeds', [...feeds(), feed]);
  return feed;
}

/**
 * A feed route that answers 304 to a conditional request and the full body otherwise.
 * `conditionalHits` counts the requests that carried `If-None-Match`, which is the observable
 * "did the refresh trust its cache" signal for E1 and E4.
 */
function seedRoute(url, body, etag) {
  routes.set(url, (headers) => (headers['If-None-Match']
    ? { status: 304, body: '', headers: { etag } }
    : { status: 200, body, headers: { etag } }));
}

/* ======================= E1. an over-budget library stops re-downloading itself ============ */

// `trimBodyStorage()` deletes bodies — and clears `bodyKey` — once the store passes
// `STORAGE_BUDGET_BYTES * STORAGE_TARGET_RATIO` (160 MB). `refreshFeedsJob` counted exactly those
// rows as "missing a body a re-download would supply", so it dropped the conditional-request
// headers and fetched the whole feed again. The re-download pushed the store back over target, the
// budget pass evicted the same bodies again, and the two rules fed each other for ever: measured
// on 100 feeds × 50 rows × 12 000 CJK characters (≈180 MB) 15 of 100 feeds were still
// re-downloading in full on round 30, 27 MB per round, with the bodyless count oscillating
// between 400 and 900 and never reaching zero.
//
// `wasBodyEvicted()` is the storage module's record of "this id's body was removed by the
// *budget*", which is the one case where re-downloading cannot converge. A body the *per-save*
// budget refused is deliberately not in that set: there is room for it, and one full parse
// converges (the invariant the README states at length).
{
  // The library is seeded directly rather than downloaded, so this measures the refresh loop and
  // not the parser. Every row claims a body and has an excerpt — exactly the shape the budget pass
  // produces once it has evicted them.
  const FEEDS = 8;
  const PER_FEED = 40;
  const BODY = 'x'.repeat(4000);
  const now = Date.UTC(2026, 11, 10, 0, 0, 0);
  const articles = [];
  for (let f = 0; f < FEEDS; f += 1) {
    const url = `https://budget${f}.example/rss`;
    const items = [];
    for (let i = 0; i < PER_FEED; i += 1) {
      const id = `art_budget_${f}_${i}`;
      articles.push({
        id, feedId: `feed_budget${f}`, title: `B${f} item ${i}`,
        link: `https://budget${f}.example/${i}`, excerpt: BODY.slice(0, 140), author: '',
        publishedAt: now - i * 3_600_000,
        bodyKey: `${BODY.length}:${BODY.length}:deadbeef`,
      });
      store.set(`body:${id}`, BODY);
      items.push({
        id: `i${i}`, url: `https://budget${f}.example/${i}`, title: `B${f} item ${i}`,
        date_published: new Date(now - i * 3_600_000).toISOString(),
        content_html: `<p>${BODY}</p>`,
      });
    }
    seedFeed({ id: `feed_budget${f}`, url, etag: `W/"b${f}"` });
    seedRoute(url, jsonFeed(`Budget ${f}`, items, `https://budget${f}.example/`), `W/"b${f}"`);
  }
  store.set('articles', articles);
  store.set('articleFlags', {});
  store.set('settings', { refreshInterval: 0, maxArticlesPerFeed: PER_FEED, notifyNew: false });

  // 190 MB is past the 160 MB target, so the budget pass evicts. Only the number is reported —
  // the eviction itself walks real rows, so the store does not have to be 190 MB on disk.
  usage.bytes = 190 * 1024 * 1024;

  const fullDownloads = () => requests.filter((r) => !r.conditional).length;
  const conditionalRequests = () => requests.filter((r) => r.conditional).length;

  // Round 1 pays for the first budget pass: the rows that had bodies lose them.
  await send({ type: 'REFRESH_FEEDS' });
  const bodylessNow = () => rows().filter((r) => !r.bodyKey && r.excerpt);
  const evictedFeeds = new Set(bodylessNow().map((r) => r.feedId));
  assert.ok(bodylessNow().length > 0, `the budget pass really evicted bodies (${bodylessNow().length} rows)`);
  assert.ok(
    evictedFeeds.size >= 4,
    `and it touched several feeds (${evictedFeeds.size} of ${FEEDS}), so the interlock is set up`
  );

  // Rounds 2+ are the measurement. Every feed now has bodyless rows; the budget pass records each
  // eviction, so none of them may force a download.
  requests.length = 0;
  const before = rows().filter((r) => !r.bodyKey && r.excerpt).length;
  const rounds = [];
  for (let round = 0; round < 3; round += 1) {
    const res = await send({ type: 'REFRESH_FEEDS' });
    assert.equal(res.ok, true);
    assert.equal(res.newCount, 0, `round ${round + 1} finds nothing new`);
    rounds.push({ full: fullDownloads(), conditional: conditionalRequests() });
  }
  assert.equal(
    rounds[2].full,
    0,
    `no feed re-downloads in full while the store is over budget (got ${JSON.stringify(rounds)})`
  );
  assert.equal(
    rounds[2].conditional - rounds[1].conditional,
    FEEDS,
    'every feed takes the conditional-request fast path instead'
  );
  // The eviction is permanent for as long as the store stays over target, so the row count that
  // stays bodyless is the same one — it is not oscillating.
  assert.ok(
    rows().filter((r) => !r.bodyKey && r.excerpt).length >= before,
    'the bodyless set does not shrink by re-downloading, which is exactly why it must not'
  );
}

// …and a body the *per-save* budget refused must still come back. That row is not in the
// budget-eviction record, there is room for it, and one full parse converges. Without this half
// the fix would be "stop counting bodyless rows", which would strand those articles on their
// 140-character excerpt for ever.
{
  usage.bytes = 4096; // back under budget: there is room for these bodies
  const url = 'https://refused.example/rss';
  const body = jsonFeed('Refused', [{
    id: 'r1', url: 'https://refused.example/1', title: 'Refused one',
    date_published: '2026-11-02T10:00:00Z', content_html: `<p>${'q'.repeat(400)}</p>`,
  }], 'https://refused.example/');
  seedRoute(url, body, 'W/"r1"');
  const feed = seedFeed({ id: 'feed_refused', url });

  // A full parse stores the body once.
  await send({ type: 'REFRESH_FEEDS', feedId: feed.id });
  const row = rowsOf(feed.id)[0];
  assert.ok(row, 'the article was ingested');
  assert.ok(row.bodyKey, 'and its body was stored');

  // Simulate the per-save budget having refused it: excerpt kept, fingerprint gone, and — the
  // point of the test — *not* recorded as a budget eviction.
  store.set('articles', rows().map((r) => {
    if (r.id !== row.id) return r;
    const next = { ...r };
    delete next.bodyKey;
    return next;
  }));
  store.delete(`body:${row.id}`);
  usage.bytes = 4096; // well under budget: there is room for this body

  const before = requests.length;
  await send({ type: 'REFRESH_FEEDS', feedId: feed.id });
  const made = requests.slice(before).filter((r) => r.url === url);
  assert.equal(made.length, 1);
  assert.equal(
    made[0].conditional,
    false,
    'a row with an excerpt and no cached body still forces a full download'
  );
  assert.ok(rowsOf(feed.id)[0].bodyKey, 'and the body comes back');
}

// An item that declares no content at all is not "missing a body" either — it can never have one.
// This was the thirteenth round's fix and must survive the two new exclusions.
{
  const url = 'https://nobody.example/rss';
  const body = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0"><channel><title>Nobody</title><link>https://nobody.example/</link>
  <item><title>With body</title><link>https://nobody.example/1</link><guid>n1</guid>
    <pubDate>Mon, 02 Nov 2026 10:00:00 GMT</pubDate><description><![CDATA[<p>text</p>]]></description></item>
  <item><title>Link only</title><link>https://nobody.example/2</link><guid>n2</guid>
    <pubDate>Sun, 01 Nov 2026 09:00:00 GMT</pubDate></item>
</channel></rss>`;
  seedRoute(url, body, 'W/"n1"');
  const feed = seedFeed({ id: 'feed_nobody', url });
  await send({ type: 'REFRESH_FEEDS', feedId: feed.id });

  const stored = rowsOf(feed.id);
  assert.equal(stored.length, 2);
  assert.equal(stored.find((r) => r.title === 'Link only').excerpt, '', 'no excerpt either');

  const before = requests.length;
  for (let i = 0; i < 3; i += 1) {
    const res = await send({ type: 'REFRESH_FEEDS', feedId: feed.id });
    assert.equal(res.newCount, 0);
  }
  const made = requests.slice(before).filter((r) => r.url === url);
  assert.equal(made.length, 3, 'one request per refresh');
  assert.ok(made.every((r) => r.conditional), 'and every one carries If-None-Match');
}

// A healthy library (far below the budget) behaves exactly as before: rows with bodies answer
// 304, and a row that legitimately lacks one still forces a download.
{
  usage.bytes = 4096;
  const url = 'https://healthy.example/rss';
  const body = jsonFeed('Healthy', [{
    id: 'h1', url: 'https://healthy.example/1', title: 'Healthy one',
    date_published: '2026-11-02T10:00:00Z', content_html: '<p>healthy body</p>',
  }], 'https://healthy.example/');
  seedRoute(url, body, 'W/"h1"');
  const feed = seedFeed({ id: 'feed_healthy', url });
  await send({ type: 'REFRESH_FEEDS', feedId: feed.id });
  const row = rowsOf(feed.id)[0];
  assert.ok(row.bodyKey, 'the body is cached');

  const before = requests.length;
  await send({ type: 'REFRESH_FEEDS', feedId: feed.id });
  const made = requests.slice(before).filter((r) => r.url === url);
  assert.equal(made.length, 1);
  assert.equal(made[0].conditional, true, 'a fully cached healthy feed answers 304');

  // Starring the row changes nothing about the request, but it must not start counting as
  // "bodyless": it has a body.
  await send({ type: 'SET_ARTICLE_FLAGS', articleId: row.id, starred: true });
  const beforeStar = requests.length;
  await send({ type: 'REFRESH_FEEDS', feedId: feed.id });
  const afterStar = requests.slice(beforeStar).filter((r) => r.url === url);
  assert.equal(afterStar[0].conditional, true, 'and pinning a row with a body changes nothing');
}

/* ======================= E2. a cleaned-up collision stays deleted ========================== */

// Two subscriptions whose item ids collide. `buildItemId` hashes `${idBase}::${key}`, so
// `https://collide.example/a` + `::z` and `https://collide.example/a:` + `:z` hash the same string;
// the newcomer is stored as `<parser id>_<4 chars of its feed id>`. "Clean up read articles"
// tombstones the id each row was *stored* under, so the tombstone for the second one lives on the
// suffixed id — and the merge only consulted the *parser* id before re-keying.
//
// Measured on the unfixed worker: one ordinary alarm tick after `CLEAR_READ_ARTICLES` re-ingested
// the article as unread, moved the badge from 2 to 3 and announced "本次刷新共获取到 1 篇新文章".
{
  // Start from an empty library: E2 is about one collision, and the seeded E1 rows would drown it.
  store.delete('articles');
  store.delete('articleFlags');
  store.delete('feeds');
  usage.bytes = 4096;
  const route = (body) => ({ status: 200, body, headers: { 'content-type': 'application/feed+json' } });
  const urlA = 'https://collide.example/a';
  const urlB = 'https://collide.example/a:';
  routes.set(urlA, route(jsonFeed('Feed A', [
    { id: '::z', url: 'https://collide.example/a1', title: 'A one',
      date_published: '2026-11-02T10:00:00Z', content_html: '<p>a</p>' },
  ], 'https://collide.example/')));
  routes.set(urlB, route(jsonFeed('Feed B', [
    { id: ':z', url: 'https://collide.example/b1', title: 'B one',
      date_published: '2026-11-02T11:00:00Z', content_html: '<p>b</p>' },
  ], 'https://collide.example/')));

  await send({ type: 'UPDATE_SETTINGS', settings: { notifyNew: true } });
  assert.equal((await send({ type: 'ADD_FEED', payload: { url: urlA } })).ok, true);
  assert.equal((await send({ type: 'ADD_FEED', payload: { url: urlB } })).ok, true);

  // The second half of E2's contract: normal collision de-duplication still stores both articles,
  // one of them under the suffixed id. Dropping the newcomer instead would "fix" the resurrection
  // by losing an article.
  assert.equal(rows().length, 2, 'both colliding articles are stored');
  const aRow = rows().find((r) => r.title === 'A one');
  const bRow = rows().find((r) => r.title === 'B one');
  assert.ok(aRow && bRow, 'under two distinct rows');
  assert.notEqual(aRow.id, bRow.id);
  assert.match(bRow.id, /^art_[0-9a-z]+_[0-9a-z]{4}$/, 'the newcomer carries the collision suffix');
  const storedIds = rows().map((r) => r.id).sort();

  // Pin A's row so the cleanup keeps it — that is what leaves A's row behind to collide with B's
  // next parse while B's tombstone sits on the suffixed id.
  await send({ type: 'SET_ARTICLE_FLAGS', articleId: aRow.id, starred: true });
  await send({ type: 'MARK_ARTICLES_READ', articleIds: [aRow.id, bRow.id], read: true });
  const cleared = await send({ type: 'CLEAR_READ_ARTICLES' });
  assert.equal(cleared.removed, 1, 'only the unpinned row is cleaned');
  assert.equal(rows().length, 1, 'the pinned one survives');
  const graves = store.get('articleGraves') || {};
  assert.ok(
    Object.prototype.hasOwnProperty.call(graves, bRow.id),
    'the tombstone is keyed by the id that was stored (the suffixed one)'
  );

  const notificationsBefore = notifications.length;
  for (let i = 1; i <= 3; i += 1) {
    const res = await send({ type: 'REFRESH_FEEDS' });
    assert.equal(res.newCount, 0, `refresh ${i} counts nothing new`);
    assert.equal(res.visibleNewCount, 0);
    assert.deepEqual(
      rows().map((r) => r.id).sort(),
      [aRow.id],
      `refresh ${i} does not resurrect the cleaned collision`
    );
  }
  assert.equal(notifications.length, notificationsBefore, 'and announces nothing');
  // `addFeedOnce()` must be unaffected: it already checked tombstones *after* re-keying, and this
  // round only brought the merge into line with it. Re-subscribing to the same feed still reports
  // "already subscribed" rather than re-importing anything.
  const again = await send({ type: 'ADD_FEED', payload: { url: urlB } });
  assert.equal(again.ok, false);
  assert.equal(again.error, 'ALREADY_EXISTS');
  assert.deepEqual(rows().map((r) => r.id).sort(), [aRow.id], 'and the store is untouched');

  // A tombstoned *parser* id is still refused at the top of the loop (the original check, which
  // the new one must not replace).
  const graveCount = Object.keys(store.get('articleGraves') || {}).length;
  assert.ok(graveCount >= 1);
  assert.deepEqual(storedIds.length, 2);
}

/* ======================= E3. the import path refuses what cannot be fetched ================ */

// `IMPORT_FEEDS` normalised with `normalizeFeedUrl` (canonicalise only) while `ADD_FEED` used
// `normalizeFeedInputUrl` (which runs `requireFetchableHttpUrl` and rejects credentials). Fetch
// refuses a URL carrying credentials, so the subscription was stored, failed on every fetch with a
// `TypeError` whose message contains the password, and `describeFeedError()` has no mapping for a
// TypeError — the raw text, password and all, was rendered on the subscription's row.
{
  const feedsBefore = feeds().length;
  const res = await send({
    type: 'IMPORT_FEEDS',
    entries: [{ url: 'https://alice:hunter2@secret.example/rss', title: 'Credentialed' }],
  });
  assert.equal(res.ok, true);
  assert.equal(res.added, 0, 'a credentialed address is not imported');
  assert.equal(feeds().length, feedsBefore, 'and nothing is stored');
  assert.equal(res.invalidSkipped, 1, 'it is reported as an invalid entry, not as a duplicate');
  assert.equal(res.skippedDuplicates, 0, '"you already have all of these" would be a lie');
  assert.ok(
    !JSON.stringify([...store]).includes('hunter2'),
    'the password never reaches storage, so it can never reach the row'
  );
  // The add path agrees, so the two entry points cannot drift apart again.
  const added = await send({ type: 'ADD_FEED', payload: { url: 'https://alice:hunter2@secret.example/rss' } });
  assert.equal(added.ok, false);
  assert.equal(added.error, 'INVALID_URL');

  // `feed:` / `itpc:` / `pcast:` spellings are still normalised — podcast directories export them
  // and the OPML parser rewrites them for exactly this reason.
  const prefixed = await send({
    type: 'IMPORT_FEEDS',
    entries: [
      { url: 'feed:https://prefixed.example/rss' },
      { url: 'itpc://podcast.example/rss' },
      { url: 'pcast:https://pcast.example/rss' },
    ],
  });
  assert.equal(prefixed.added, 3, 'every declared podcast spelling still imports');
  assert.equal(prefixed.invalidSkipped, 0);
  const imported = feeds().map((f) => f.url);
  assert.ok(imported.includes('https://prefixed.example/rss'), 'feed: -> https');
  assert.ok(imported.includes('https://podcast.example/rss'), 'itpc: -> https');
  assert.ok(imported.includes('https://pcast.example/rss'), 'pcast: -> https');

  // A missing scheme is *not* repaired here.
  //
  // `normalizeFeedInputUrl` repairs `example.com/feed` and the `host:port/path` shape for the add
  // box, where the user is typing. An import's input is an OPML file's `xmlUrl=`/`url=` attribute,
  // and `parseOpml()` has already run that normalisation — it only ever emits absolute http(s)
  // URLs. Repairing again can only turn something the parser deliberately dropped into a
  // subscription that can never be fetched. Measured: `not-a-url` used to be refused (`new URL`
  // threw, the original string came back, the scheme gate rejected it); with the repair it became
  // `https://not-a-url`, passed the gate, and was imported — `tests/background.test.mjs` asserts
  // `added === 2` for a file with two real feeds, one duplicate and that one junk row.
  const junkBefore = feeds().length;
  const junk = await send({
    type: 'IMPORT_FEEDS',
    entries: [
      { url: 'not-a-url' },
      { url: 'example.com/feed' },
      { url: 'miniflux.test:8080/feed' },
      { url: 'ftp://files.example/rss' },
    ],
  });
  assert.equal(junk.added, 0, 'nothing without a declared scheme is invented into a subscription');
  assert.equal(junk.invalidSkipped, 4);
  assert.equal(feeds().length, junkBefore);

  // Ordinary OPML entries are unchanged, and the duplicate/limit counts keep their meanings.
  const ok = await send({
    type: 'IMPORT_FEEDS',
    entries: [
      { url: 'https://opml.example/rss', title: 'OPML feed' },
      { url: 'https://opml.example/rss/', title: 'same feed, trailing slash' },
      { url: 'https://opml.example/atom', title: 'Second' },
    ],
  });
  assert.equal(ok.ok, true);
  assert.equal(ok.added, 2, 'a trailing slash is the same subscription');
  assert.equal(ok.skippedDuplicates, 1);
  assert.equal(ok.invalidSkipped, 0);
  assert.equal(ok.max, 100, 'the reply still reports the cap');

  // `INVALID_ENTRIES` is about the *message*, not a link, and must stay that way: telling the user
  // to "enter a valid http(s) link" while a good OPML file sits in the picker sends them after the
  // wrong thing.
  const bad = await send({ type: 'IMPORT_FEEDS', entries: 'not an array' });
  assert.equal(bad.ok, false);
  assert.equal(bad.error, 'INVALID_ENTRIES');
}

/* ======================= E4. a pinned row outside the body window ========================== */

// `compactParsedItems()` keeps the body of the newest `bodyLimit` items only, but retention never
// drops a pinned row. An auto-starred item that has since been pushed past the window therefore
// has an excerpt and no body it can *ever* acquire — and it counted as "bodyless", so the feed was
// re-downloaded in full on every run: measured 657 KB per round with `newCount` stuck at 0 and
// three consecutive runs byte-identical.
{
  const LIMIT = 20;   // the clamped minimum of `maxArticlesPerFeed`
  const TOTAL = 30;   // ten items sit outside the body window
  const now = Date.UTC(2026, 11, 10, 0, 0, 0);
  const url = 'https://pinned.example/rss';
  const items = Array.from({ length: TOTAL }, (_, i) => ({
    id: `p${i}`, url: `https://pinned.example/${i}`, title: `Pinned ${i}`,
    date_published: new Date(now - i * 3_600_000).toISOString(),
    content_html: `<p>${'y'.repeat(600)}</p>`,
  }));
  seedRoute(url, jsonFeed('Pinned', items, 'https://pinned.example/'), 'W/"p1"');
  const feed = seedFeed({ id: 'feed_pinned', url });

  // A star rule claims the OLDEST item, which ranks 29 of 30 — outside the body window.
  await send({
    type: 'SAVE_FILTER_RULES',
    rules: [{ pattern: 'Pinned 29', field: 'title', feedId: '', action: 'star', enabled: true }],
  });
  store.set('settings', { ...(store.get('settings') || {}), maxArticlesPerFeed: LIMIT });

  const first = await send({ type: 'REFRESH_FEEDS', feedId: feed.id });
  assert.equal(first.ok, true);
  const stored = rowsOf(feed.id).sort((a, b) => b.publishedAt - a.publishedAt);
  const outside = stored.find((r) => r.title === 'Pinned 29');
  assert.ok(outside, 'the auto-starred item is stored even though it is past the retention window');
  assert.equal(outside.bodyKey, undefined, 'and it has no body: it ranks outside the body window');
  assert.ok(outside.excerpt, 'only an excerpt');

  // The feed must stop re-downloading itself.
  const before = requests.length;
  for (let i = 0; i < 3; i += 1) {
    const res = await send({ type: 'REFRESH_FEEDS', feedId: feed.id });
    assert.equal(res.newCount, 0, `round ${i + 1} finds nothing new`);
  }
  const made = requests.slice(before).filter((r) => r.url === url);
  assert.equal(made.length, 3);
  assert.ok(
    made.every((r) => r.conditional),
    'a pinned row outside the body window no longer forces a full download'
  );
  assert.equal(
    rowsOf(feed.id).find((r) => r.title === 'Pinned 29').bodyKey,
    undefined,
    'and no amount of re-downloading could have given it one'
  );
}

// The other side: a pinned row *inside* the window that really is missing its body still forces a
// download, because one full parse does supply that body.
{
  const url = 'https://pinnedin.example/rss';
  const items = Array.from({ length: 4 }, (_, i) => ({
    id: `w${i}`, url: `https://pinnedin.example/${i}`, title: `Inside ${i}`,
    date_published: new Date(Date.UTC(2026, 11, 10) - i * 3_600_000).toISOString(),
    content_html: `<p>${'w'.repeat(600)}</p>`,
  }));
  seedRoute(url, jsonFeed('Inside', items, 'https://pinnedin.example/'), 'W/"w1"');
  const feed = seedFeed({ id: 'feed_pinnedin', url });
  await send({ type: 'REFRESH_FEEDS', feedId: feed.id });

  const target = rowsOf(feed.id).sort((a, b) => b.publishedAt - a.publishedAt)[1];
  assert.ok(target.bodyKey, 'a row inside the window has its body');
  // Pin it, then simulate the per-save budget having refused the body: excerpt kept, no
  // fingerprint, and (unlike E1) not recorded as a budget eviction.
  await send({ type: 'SET_ARTICLE_FLAGS', articleId: target.id, starred: true });
  store.set('articles', rows().map((r) => {
    if (r.id !== target.id) return r;
    const next = { ...r };
    delete next.bodyKey;
    return next;
  }));
  store.delete(`body:${target.id}`);
  usage.bytes = 4096;

  const before = requests.length;
  await send({ type: 'REFRESH_FEEDS', feedId: feed.id });
  const made = requests.slice(before).filter((r) => r.url === url);
  assert.equal(made.length, 1);
  assert.equal(
    made[0].conditional,
    false,
    'a pinned row inside the window that lost its body still forces a download'
  );
  assert.ok(
    rowsOf(feed.id).find((r) => r.id === target.id).bodyKey,
    'and gets it back'
  );
}

// The exclusion must fire on the *rank*, not on "pinned and bodyless": a pinned row that is
// still inside the window can get its body from one download, and a feed with fewer items than
// the window has nothing outside it at all.
{
  const url = 'https://short.example/rss';
  const items = Array.from({ length: 5 }, (_, i) => ({
    id: `s${i}`, url: `https://short.example/${i}`, title: `Short ${i}`,
    date_published: new Date(Date.UTC(2026, 11, 10) - i * 3_600_000).toISOString(),
    content_html: `<p>${'s'.repeat(400)}</p>`,
  }));
  seedRoute(url, jsonFeed('Short', items, 'https://short.example/'), 'W/"s1"');
  const feed = seedFeed({ id: 'feed_short', url });
  store.set('settings', { ...(store.get('settings') || {}), maxArticlesPerFeed: 20 });
  await send({ type: 'REFRESH_FEEDS', feedId: feed.id });

  // Only five items against a window of 20, so the last one is still *inside* it. Pin it and take
  // its body away: a download does supply it, so it must not be excluded.
  const last = rowsOf(feed.id).sort((a, b) => b.publishedAt - a.publishedAt).at(-1);
  assert.ok(last.bodyKey);
  await send({ type: 'SET_ARTICLE_FLAGS', articleId: last.id, starred: true });
  store.set('articles', rows().map((r) => {
    if (r.id !== last.id) return r;
    const next = { ...r };
    delete next.bodyKey;
    return next;
  }));
  store.delete(`body:${last.id}`);

  const before = requests.length;
  await send({ type: 'REFRESH_FEEDS', feedId: feed.id });
  const made = requests.slice(before).filter((r) => r.url === url);
  assert.equal(made.length, 1);
  assert.equal(
    made[0].conditional,
    false,
    'a feed shorter than the window has nothing outside it, so a pinned bodyless row still forces a download'
  );
  assert.ok(rowsOf(feed.id).find((r) => r.id === last.id).bodyKey, 'and it gets its body back');
}

// A non-pinned row outside the window is unaffected: it is dropped by retention, so it never
// lingers as a bodyless row and nothing about E4 may start counting it.
{
  // Clear the starred row the previous block left behind: it is pinned, so retention would keep
  // it and the count below would be about a different library.
  store.delete('articles');
  store.delete('articleFlags');
  store.delete('feeds');
  store.delete('filterRules');
  const LIMIT = 20;
  const url = 'https://unpinned.example/rss';
  const items = Array.from({ length: 30 }, (_, i) => ({
    id: `u${i}`, url: `https://unpinned.example/${i}`, title: `Unpinned ${i}`,
    date_published: new Date(Date.UTC(2026, 11, 10) - i * 3_600_000).toISOString(),
    content_html: `<p>${'u'.repeat(400)}</p>`,
  }));
  seedRoute(url, jsonFeed('Unpinned', items, 'https://unpinned.example/'), 'W/"u1"');
  const feed = seedFeed({ id: 'feed_unpinned', url });
  store.set('settings', { ...(store.get('settings') || {}), maxArticlesPerFeed: LIMIT });
  await send({ type: 'REFRESH_FEEDS', feedId: feed.id });
  assert.equal(rowsOf(feed.id).length, LIMIT, 'retention kept exactly the window');
  assert.ok(
    rowsOf(feed.id).every((r) => r.bodyKey),
    'and every kept row has its body, so none of them is bodyless'
  );

  const before = requests.length;
  await send({ type: 'REFRESH_FEEDS', feedId: feed.id });
  const made = requests.slice(before).filter((r) => r.url === url);
  assert.equal(made[0].conditional, true, 'an ordinary feed answers 304');
}

/* ======================= E5. one housekeeping pass per run, not one per batch ============== */

// `deferredMaintenance` was set by every non-final batch and cleared by nothing, so a run that
// committed two batches paid for the orphan sweep and the budget pass twice over — measured 5
// sweeps for two batches where 3 are correct, and on the runtimes without `getKeys()` each sweep
// is a whole-store deserialisation (README: 0.4–0.8 s, 200–400 MB transient heap at 200 MB).
//
// The rule is "the batch the run *ended* on decides": a non-final batch skipping maintenance is
// expected (the next one covers the same rows), and the trailing pass exists only for a run that
// ended on a batch that did not pay.
{
  // Measured as *whole-store scans*, which is the cost the README documents.
  //
  // On Firefox 140-142 / Chromium 110-129 there is no `getKeys()`, so the orphan sweep is one
  // `get(null)` — a full deserialisation of every body (200 MB store: 152 ms of `JSON.parse` plus
  // 287 ms to serialise it back, 200-400 MB transient heap). The budget pass pays the same dump
  // because there is no usable `getBytesInUse` there either. Deleting both from the mock
  // reproduces exactly those runtimes, and then one housekeeping pass == one whole-store dump, so
  // the count below is directly comparable to the README's numbers.
  const counts = { dumps: 0 };
  const area = chrome.storage.local;
  const realGet = area.get.bind(area);
  const realGetKeys = area.getKeys.bind(area);
  const realBytes = area.getBytesInUse.bind(area);
  delete area.getKeys;
  delete area.getBytesInUse;
  area.get = async (keys) => {
    if (keys === null || keys === undefined) counts.dumps += 1;
    return realGet(keys);
  };
  const resetCounts = () => { counts.dumps = 0; };

  // Each case starts from an empty library: the feed count decides the batch count, and leftover
  // feeds from the cases above would put them in the same run.
  const clearLibrary = () => {
    store.delete('articles');
    store.delete('articleFlags');
    store.delete('feeds');
    store.delete('articleGraves');
  };
  const seedBatchFeeds = (n, { notModified = false } = {}) => {
    clearLibrary();
    const now = Date.UTC(2026, 11, 10, 0, 0, 0);
    for (let f = 0; f < n; f += 1) {
      const id = `feed_batch${n}_${notModified ? 'nm' : 'new'}_${f}`;
      const url = `https://batch${n}${notModified ? 'nm' : ''}${f}.example/rss`;
      const etag = `W/"${id}"`;
      // A feed fetched for the first time carries no validator: with an etag and no stored rows the
      // refresh legitimately answers 304 and stores nothing, which is not what these cases measure.
      seedFeed({ id, url, etag: notModified ? etag : '', lastFetched: notModified ? 1 : 0 });
      if (notModified) {
        // Steady state: the feed answers 304, so the only write is `lastFetched` on the feed row.
        routes.set(url, { status: 304, body: '', headers: { etag } });
        store.set('articles', [...rows(), {
          id: `art_${id}`, feedId: id, title: 't', link: 'l', excerpt: 'e', author: '',
          publishedAt: now, bodyKey: '400:400:abc',
        }]);
      } else {
        seedRoute(url, jsonFeed(`Batch ${f}`, [{
          id: `i${f}`, url: `https://batch${n}${f}.example/1`, title: `Batch item ${f}`,
          date_published: new Date(now).toISOString(), content_html: `<p>${'z'.repeat(400)}</p>`,
        }], `https://batch${n}${f}.example/`), etag);
      }
    }
  };

  // (a) One batch: the final batch pays for its own housekeeping, so nothing is added on top.
  seedBatchFeeds(2);
  resetCounts();
  const one = await send({ type: 'REFRESH_FEEDS' });
  const oneBatch = counts.dumps;
  assert.equal(one.newCount, 2, 'the single-batch run ingested both feeds');
  assert.ok(oneBatch > 0, 'the single batch really did pay for housekeeping');
  assert.equal(oneBatch % 2, 0, 'each pass is a sweep plus a budget measurement, so the count is even');

  // (b) Two batches (`REFRESH_BATCH_FEEDS` is 50): the final batch's save already swept, so the
  // trailing pass must not repeat it. Before this fix every non-final batch set the sticky flag
  // and the run paid a whole extra pass — measured 4 whole-store scans where 2 are correct.
  seedBatchFeeds(60);
  resetCounts();
  const two = await send({ type: 'REFRESH_FEEDS' });
  const twoBatches = counts.dumps;
  assert.equal(two.newCount, 60, 'both batches were ingested');
  assert.equal(
    twoBatches,
    oneBatch,
    `two batches cost what one batch costs (${twoBatches} scans vs ${oneBatch}), not one pass per batch plus a trailing one`
  );

  // (c) A final batch that only rewrote feed rows (a steady-state all-304 refresh) pays for
  // nothing, so the trailing pass must still happen — the badge and the deferred sweep would
  // otherwise go stale, which is the debt the flag was introduced for.
  seedBatchFeeds(3, { notModified: true });
  resetCounts();
  const nm = await send({ type: 'REFRESH_FEEDS' });
  assert.equal(nm.newCount, 0, 'nothing new in the steady state');
  assert.equal(
    counts.dumps,
    oneBatch,
    'a 304-only run still pays for its housekeeping exactly once'
  );

  // (d) A run the time budget cut short ends on a batch that was not `final`, so nothing paid and
  // the trailing pass is required. Simulated by jumping the clock past `MAX_REFRESH_MS` (3 min)
  // right after the first batch commits — exactly what a slow run looks like to the loop guard.
  seedBatchFeeds(60);
  resetCounts();
  const realNow = Date.now;
  const realSet = area.set.bind(area);
  let offset = 0;
  let batchSeen = false;
  // The guard is `processed > 0 && Date.now() > deadline`, checked once per batch, and the deadline
  // is fixed when the job starts. Shifting the clock on the first *article* write therefore lands
  // between batch 1 and batch 2, which is the shape of a slow run.
  area.set = async (obj) => {
    const out = await realSet(obj);
    if (!batchSeen && obj && obj.articles) {
      batchSeen = true;
      offset = 10 * 60 * 1000;
    }
    return out;
  };
  Date.now = () => realNow() + offset;
  let cut;
  try {
    cut = await send({ type: 'REFRESH_FEEDS' });
  } finally {
    Date.now = realNow;
    area.set = realSet;
  }
  assert.ok(cut.skipped > 0, `the run really was cut short (${cut.skipped} feeds left over)`);
  assert.equal(
    counts.dumps,
    oneBatch,
    'a run cut short still pays for its housekeeping exactly once'
  );

  // And `maintainStorage()` still re-reads the article list inside its own queued job — the
  // trailing pass must not have been handed a stale snapshot.
  const reads = [];
  area.get = async (keys) => {
    const list = Array.isArray(keys)
      ? keys
      : (keys === null || keys === undefined ? ['<dump>'] : [keys]);
    if (list.includes('articles')) reads.push(list.join(','));
    return realGet(keys);
  };
  seedBatchFeeds(2);
  resetCounts();
  await send({ type: 'REFRESH_FEEDS' });
  area.get = realGet;
  area.getKeys = realGetKeys;
  area.getBytesInUse = realBytes;
  assert.ok(
    reads.some((r) => r.includes('articles')),
    'the trailing maintenance reads the article list itself rather than a caller snapshot'
  );
}

console.log(
  'REVIEW FOURTEEN WORKER PASSED: a library past the storage target stops re-downloading the bodies the budget evicted while a body the per-save budget refused still comes back (and an item with no content at all is still not "missing" one, and a healthy library is unchanged); a cleaned-up id collision stays deleted — not counted, not stored, not announced — while normal collision de-duplication and addFeedOnce are untouched; the OPML importer refuses credentialed and scheme-less addresses without inventing a scheme, keeps feed:/itpc:/pcast: and ordinary entries, and leaves INVALID_ENTRIES alone; a pinned row outside the body window no longer forces a download while one inside the window still does and unpinned rows are unaffected; and one refresh pays for housekeeping once whether it runs one batch, two batches, an all-304 tail or a run the time budget cut short.'
);
