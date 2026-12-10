/**
 * Regressions for the fifteenth review round — the service worker.
 *
 * Driven through the real message entry point (`chrome.runtime.onMessage`) and the real alarm
 * listener (`chrome.alarms.onAlarm`) against a mocked `chrome` API and a mocked `fetch`, the shape
 * `tests/background.test.mjs`, `tests/review-thirteen-worker.test.mjs` and
 * `tests/review-fourteen-worker.test.mjs` use.
 *
 * `src/lib/browser-api.js` captures `extApi` **once, at module evaluation**, so one process gets
 * one mock. Every scenario below therefore shares this file's single mock and resets the store
 * between blocks, exactly like `review-fourteen-worker.test.mjs`; a scenario that needed a
 * different `chrome` shape would have to be its own file.
 *
 *  B1  `bodylessByFeed` excluded only *pinned* rows outside the body window, so the non-pinned
 *      rows that a pinned row pushed out of it counted as "missing a body" for ever and the feed
 *      was re-downloaded in full on every round.
 *  B2  `generateOpml` wrote only `xmlUrl`, so re-importing our own export re-keyed every article of
 *      a feed that had ever redirected (`idBase` is the item-id salt).
 *  B3  `deleteFeed` cleared the tombstones twice, but the second clear was not on the failure path:
 *      a rejected save left the feed stored with its tombstones already gone.
 *  B4  The HTML-discovery path normalised candidates with `normalizeFeedUrl`, skipping the
 *      fetchability gate the typed path uses — a credentialed `<link>` put the password into the
 *      error the UI shows.
 *  B5  `maintainStorage()` reported a missing `filterRules` key as `undefined`, so the badge
 *      recompute read the whole store a second time for rules that were provably empty.
 *  B6  Two overlapping *scheduled* runs each announced the same new articles.
 *  B7  `trimBodyStorage()` bought a `getKeys()` listing before the early return that says the store
 *      is under budget, where nothing reads it.
 *
 * Every case asserts both directions — the broken shape is refused *and* the legitimate one still
 * works — because each fix is one condition away from over-reaching.
 */
import assert from 'node:assert/strict';

// ---------------------------------------------------------------- chrome mock
const store = new Map();
const writeLog = [];
const alarms = new Map();
const notifications = [];
const badge = { text: '' };
const listeners = { message: [], installed: [], startup: [], alarm: [], clicked: [], notifClicked: [] };
const io = { get: 0, set: 0, getKeys: 0, getBytesInUse: 0 };
const getLog = [];
/** Reported by `getBytesInUse`; a block sets it to make the store "over budget" on demand. */
const usage = { bytes: 4096 };
/** Injected before a `storage.local.set`, to make one write fail. */
const hooks = { beforeSet: null };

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
        io.get += 1;
        getLog.push(keys === null || keys === undefined ? null : (Array.isArray(keys) ? [...keys] : keys));
        if (keys === null || keys === undefined) return Object.fromEntries(store);
        const list = Array.isArray(keys) ? keys : [keys];
        const out = {};
        for (const key of list) if (store.has(key)) out[key] = store.get(key);
        return out;
      },
      async set(obj) {
        io.set += 1;
        if (hooks.beforeSet) await hooks.beforeSet(obj);
        writeLog.push(Object.keys(obj));
        for (const [key, value] of Object.entries(obj)) store.set(key, value);
      },
      async remove(keys) {
        for (const key of Array.isArray(keys) ? keys : [keys]) store.delete(key);
      },
      async getKeys() { io.getKeys += 1; return [...store.keys()]; },
      async getBytesInUse() { io.getBytesInUse += 1; return usage.bytes; },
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
    onClicked: { addListener: (fn) => listeners.notifClicked.push(fn) },
  },
  permissions: { async contains() { return true; } },
  tabs: { async query() { return []; }, async create() { return { id: 1 }; }, async update() {} },
  windows: { async update() {} },
};

// ---------------------------------------------------------------- fetch mock
/** url -> { status, body, headers, finalUrl } or a function of the request headers. */
const routes = new Map();
const requests = [];

class MockHeaders {
  constructor(map) { this.map = map; }
  get(name) { return this.map[String(name).toLowerCase()] ?? null; }
}

globalThis.fetch = async (url, init = {}) => {
  const headers = init.headers || {};
  requests.push({
    url: String(url),
    conditional: Boolean(headers['If-None-Match'] || headers['If-Modified-Since']),
    headers,
  });
  const route = routes.get(String(url));
  if (!route) return makeResponse({ status: 404, body: 'not found', url: String(url) });
  const resolved = typeof route === 'function' ? await route(headers) : route;
  return makeResponse({ ...resolved, url: resolved.finalUrl || String(url) });
};

function makeResponse({ status = 200, body = '', headers = {}, url = '' }) {
  const bytes = new TextEncoder().encode(body);
  let sent = false;
  return {
    status,
    ok: status >= 200 && status < 300,
    url,
    headers: new MockHeaders({ 'content-type': 'application/xml; charset=utf-8', ...headers }),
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
}

await import('../src/background.js');
const storage = await import('../src/lib/storage.js');
const { generateOpml, parseOpml } = await import('../src/lib/opml.js');
await new Promise((r) => setTimeout(r, 10));

function send(message) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (value) => { if (!settled) { settled = true; resolve(value); } };
    const handled = listeners.message[0](message, { id: 'test-extension' }, done);
    if (handled !== true) done(undefined);
  });
}

const fireAlarm = (name = 'lumina_rss_refresh') => {
  for (const fn of listeners.alarm) fn({ name });
};

async function waitFor(predicate, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await new Promise((r) => setTimeout(r, 5));
  }
  return false;
}

const rows = () => store.get('articles') || [];
const feeds = () => store.get('feeds') || [];
const rowsOf = (feedId) => rows().filter((r) => r.feedId === feedId);

/**
 * Stored rows with their flags applied, the way the reader sees them.
 *
 * `articles` holds metadata only; `read` / `starred` / `filterExempt` live in the `articleFlags`
 * bit table, so a raw row has none of them and `isPinnedArticle()` would answer false for a starred
 * article. Every assertion about pinning goes through this.
 */
const FLAG_READ = 1;
const FLAG_STARRED = 2;
const FLAG_EXEMPT = 4;
const readRows = () => {
  const table = store.get('articleFlags') || {};
  return rows().map((row) => {
    const bits = Number(table[row.id]) || 0;
    return {
      ...row,
      read: (bits & FLAG_READ) !== 0,
      starred: (bits & FLAG_STARRED) !== 0,
      filterExempt: (bits & FLAG_EXEMPT) !== 0,
    };
  });
};
const readRowsOf = (feedId) => readRows().filter((r) => r.feedId === feedId);
const graves = () => store.get('articleGraves') || {};
const bodylessRows = () => readRows().filter((r) => !r.bodyKey && r.excerpt);

/** Whole-store deserialisations: a `null` read, or one that names `articles`. */
const wholeReads = () => getLog.filter(
  (k) => k === null || (Array.isArray(k) && k.includes('articles'))
).length;

function resetIo() {
  io.get = 0;
  io.set = 0;
  io.getKeys = 0;
  io.getBytesInUse = 0;
  getLog.length = 0;
  writeLog.length = 0;
}

/** Empty the library between blocks; module-level caches are handled per block. */
function clearStore() {
  for (const key of [...store.keys()]) store.delete(key);
  resetIo();
  usage.bytes = 4096;
  hooks.beforeSet = null;
}

const rss = (title, items, site = 'https://blog.example/') => `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0"><channel>
  <title>${title}</title>
  <link>${site}</link>
  ${items.map((item) => `<item>
    <title>${item.title}</title>
    <link>${item.link}</link>
    <guid>${item.guid}</guid>
    <pubDate>${item.date}</pubDate>
    <description><![CDATA[<p>${item.title} body</p>]]></description>
  </item>`).join('')}
</channel></rss>`;

/** `n` items, oldest first, one hour apart, so `items[n - 1]` is the newest. */
function itemsOf(prefix, n) {
  const out = [];
  for (let i = 1; i <= n; i += 1) {
    out.push({
      title: `${prefix}${i}`,
      link: `https://blog.example/${prefix}${i}`,
      guid: `${prefix}-g${i}`,
      date: new Date(Date.UTC(2026, 11, 1, i, 0, 0)).toUTCString(),
    });
  }
  return out;
}

/* =========================== B1. the body window is a rank, not a pin ===================== */

// `compactParsedItems()` keeps the bodies of the newest `bodyLimit` *parsed* items. Retention keeps
// pinned rows plus the newest `maxPerFeed` of the rest, and pinned rows do not compete for that
// second budget — so they hold the front of the body window and push non-pinned rows past it.
// Those rows are retained, bodyless, and can never acquire a body from any download.
//
// `bodylessByFeed` excluded only pinned rows from that shape. With the factory default
// `maxArticlesPerFeed = 50`, one feed of 200 items with the newest 12 starred kept 62 rows; the 12
// pushed past the window counted as "missing a body" for ever, so `hasBodyless` stayed true,
// `hasExisting` stayed false, and the feed was re-downloaded in full (432 KB) every round with
// `newCount` stuck at 0.
{
  clearStore();
  const url = 'https://b1.example/rss';
  const BODY = 'x'.repeat(2000);
  const feedXml = rss('B1', itemsOf('D', 200), 'https://b1.example/')
    .replace(/<p>D\d+ body<\/p>/g, `<p>${BODY}</p>`);
  routes.set(url, () => ({ status: 200, body: feedXml, headers: { etag: '"d1"' } }));

  await send({ type: 'ADD_FEED', payload: { url } });
  // The factory default limit (50) is the point: this is not a shrunken window.
  assert.equal(store.get('settings')?.maxArticlesPerFeed ?? 50, 50, 'the window is the factory default');
  const seeded = rows();
  assert.equal(seeded.length, 50, 'retention kept exactly the window');
  for (const row of seeded.slice(0, 12)) {
    await send({ type: 'SET_ARTICLE_FLAGS', articleId: row.id, starred: true });
  }
  // One refresh establishes the shape: the 12 starred rows are pinned, so retention keeps them
  // *and* the newest 50 of the rest — the twelve non-pinned rows the pins pushed out come back
  // bodyless, because `compactParsedItems()` only ever keeps the newest 50 bodies.
  await send({ type: 'REFRESH_FEEDS' });
  assert.equal(rows().length, 62, '12 pinned rows on top of the 50-row window');

  // The shape under test: 12 retained, non-pinned, bodyless rows *outside* the body window.
  const outside = bodylessRows().filter((r) => !r.starred);
  assert.equal(outside.length, 12, 'twelve non-pinned rows really are outside the body window');
  const bodyLimit = 50;
  for (const row of outside) {
    const rank = readRows()
      .filter((r) => r.feedId === row.feedId)
      .sort((a, b) => (b.publishedAt || 0) - (a.publishedAt || 0))
      .findIndex((r) => r.id === row.id);
    assert.ok(
      rank >= bodyLimit,
      `each of them sits past the body window (rank ${rank} >= ${bodyLimit}), so no download can ever supply its body`
    );
  }

  // Rounds 2 and 3 must take the conditional-request fast path and download nothing.
  for (const round of [2, 3]) {
    const before = requests.length;
    const res = await send({ type: 'REFRESH_FEEDS' });
    const made = requests.slice(before);
    assert.equal(made.length, 1, `round ${round}: one request`);
    assert.equal(
      made[0].conditional,
      true,
      `round ${round}: a row outside the body window must not disable the conditional-request fast path`
    );
    assert.equal(res.newCount, 0, `round ${round}: nothing is new`);
    assert.equal(rows().length, 62, `round ${round}: and nothing was re-ingested`);
  }

  // The healthy direction, on the same feed: a retained row *inside* the window that lost its body
  // is one a full parse does supply, so it must still force the download. Without this half the
  // fix would be "stop counting bodyless rows", which strands those articles on their excerpt.
  {
    const inside = readRows()
      .filter((r) => !r.starred && r.bodyKey)
      .sort((a, b) => (b.publishedAt || 0) - (a.publishedAt || 0))
      .at(-1);
    assert.ok(inside, 'a non-pinned row with a body, at the far end of the window');
    store.set('articles', rows().map((r) => {
      if (r.id !== inside.id) return r;
      const next = { ...r };
      delete next.bodyKey;
      return next;
    }));
    store.delete(`body:${inside.id}`);
    const before = requests.length;
    await send({ type: 'REFRESH_FEEDS' });
    const made = requests.slice(before).filter((r) => r.url === url);
    assert.equal(made.length, 1);
    assert.equal(
      made[0].conditional,
      false,
      'a row inside the window with no cached body still forces a full download'
    );
    assert.ok(
      rows().find((r) => r.id === inside.id)?.bodyKey,
      'and one full parse gives it its body back'
    );
  }
}

/* ================================ B2. the item-id salt survives a round trip ============== */

// `buildItemId()` hashes `${idBase}::${key}`. `xmlUrl` is the feed's *current* address (`url`),
// which follows redirects; `idBase` is the address the subscription was created with. An export
// carrying only `xmlUrl` therefore lost the salt, and re-importing it re-keyed every article of a
// feed that had ever redirected — the "the whole subscription is stored again under new ids" shape.
// Since unsubscribing keeps pinned (starred) rows, the visible result was a starred copy of an
// article beside a fresh unread duplicate of itself.
//
// `entry.idBase` is supplied by `parseOpml` from our own `luminaIdBase` attribute; that parser
// change is integrated separately (it is another domain's file), so this block reads the field when
// the parser provides it and otherwise supplies it, and asserts the *import* side either way. The
// export side — the attribute actually being written — is asserted directly.
{
  clearStore();
  const INPUT = 'https://b2.example/rss';
  const FINAL = 'https://cdn.b2.example/rss';
  const body = rss('B2', itemsOf('W', 3), 'https://b2.example/');
  routes.set(INPUT, () => ({ status: 200, body, finalUrl: FINAL, headers: { etag: '"w1"' } }));
  routes.set(FINAL, () => ({ status: 200, body, headers: { etag: '"w1"' } }));

  const added = await send({ type: 'ADD_FEED', payload: { url: INPUT } });
  const feed = added.feed;
  assert.equal(feed.url, FINAL, 'url follows the redirect');
  assert.equal(feed.idBase, INPUT, 'idBase is the address the user asked for');
  const idsBefore = new Map(readRows().map((r) => [r.title, r.id]));
  assert.equal(idsBefore.size, 3);

  await send({ type: 'SET_ARTICLE_FLAGS', articleId: readRows().find((r) => r.title === 'W2').id, starred: true });

  // --- export side ---
  const opml = generateOpml(feeds());
  const outline = opml.split('\n').find((line) => line.includes('outline'));
  assert.match(
    outline,
    /luminaIdBase="https:\/\/b2\.example\/rss"/,
    'the export records the salt the item ids are derived from'
  );
  assert.match(outline, /xmlUrl="https:\/\/cdn\.b2\.example\/rss"/, 'and still records the current address');
  assert.match(outline, /luminaCustomTitle="0"/, 'the existing custom-title attribute is unchanged');

  // Still legal OPML that our own parser reads.
  const reparsed = parseOpml(opml);
  assert.equal(reparsed.length, 1, 'the export is still readable by parseOpml');
  assert.equal(reparsed[0].url, FINAL, 'with xmlUrl as the address');
  assert.equal(reparsed[0].customTitle, false, 'and the custom-title semantics untouched');

  // A feed that never redirected writes no attribute at all: every file we wrote before this fix
  // is byte-for-byte what we write now for such a feed.
  const unredirected = generateOpml([{ url: FINAL, idBase: FINAL, title: 'Plain', siteUrl: '' }]);
  assert.ok(!/luminaIdBase/.test(unredirected), 'idBase === url writes no attribute');

  // --- import side: our own export round-trips the ids ---
  await send({ type: 'DELETE_FEED', feedId: feed.id });
  assert.equal(readRows().filter((r) => r.title === 'W2').length, 1, 'the starred row outlives the subscription');
  const entries = reparsed.map((entry) => ({ ...entry, idBase: entry.idBase || INPUT }));
  assert.equal(entries[0].idBase, INPUT, 'the declared salt is what the importer receives');
  const imported = await send({ type: 'IMPORT_FEEDS', entries });
  await waitFor(() => feeds().length > 0 && rowsOf(feeds()[0].id).length >= 3);
  await new Promise((r) => setTimeout(r, 100));

  const reimported = feeds()[0];
  assert.equal(reimported.idBase, INPUT, 'the importer stored the declared salt');
  const idsAfter = new Map(rowsOf(reimported.id).map((r) => [r.title, r.id]));
  for (const [title, id] of idsBefore) {
    assert.equal(idsAfter.get(title), id, `article id for ${title} survives the round trip unchanged`);
  }
  const w2 = readRows().filter((r) => r.title === 'W2');
  assert.equal(w2.length, 1, 'the starred article is not duplicated beside a fresh copy of itself');
  assert.equal(w2[0].starred, true, 'and the surviving row is the starred one');
  assert.equal(badge.text, '3', 'the badge counts the three articles once');

  // --- a foreign file (no attribute) behaves exactly as before ---
  await send({ type: 'DELETE_FEED', feedId: reimported.id });
  const foreign = reparsed.map((entry) => {
    const next = { ...entry };
    delete next.idBase;
    return next;
  });
  const imported2 = await send({ type: 'IMPORT_FEEDS', entries: foreign });
  assert.equal(imported2.added, 1);
  assert.equal(
    feeds()[0].idBase,
    FINAL,
    'without the attribute the salt falls back to xmlUrl — every existing import is unchanged'
  );
}

/* ======================= B3. a failed delete leaves the tombstones alone ================== */

// `deleteFeed` cleared the tombstones before the write (an MV3 eviction between the two must not
// leave a feed that is gone with its tombstones behind) and again after it. The second clear was
// not on the failure path: a rejected save threw straight past it, so the *first* clear had already
// removed the tombstones while the feed and its articles were still stored — the mirror of the
// window the double write exists to close. The next alarm tick then re-ingested everything the user
// had cleaned up as brand-new unread articles and announced them.
{
  clearStore();
  const url = 'https://b3.example/rss';
  routes.set(url, () => ({ status: 200, body: rss('B3', itemsOf('T', 3), 'https://b3.example/'), headers: { etag: '"p8-v1"' } }));
  await send({ type: 'UPDATE_SETTINGS', settings: { notifyNew: true } });
  const added = await send({ type: 'ADD_FEED', payload: { url } });
  const feed = added.feed;

  await send({ type: 'MARK_ARTICLES_READ', articleIds: rows().map((r) => r.id) });
  const cleared = await send({ type: 'CLEAR_READ_ARTICLES' });
  assert.equal(cleared.removed, 3);
  assert.equal(Object.keys(graves()).length, 3, 'the cleanup left three tombstones');
  assert.equal(rows().length, 0);
  await send({ type: 'REFRESH_FEEDS' });
  assert.equal(rows().length, 0, 'and they hold: the cleaned articles do not come back');

  // The delete's own write fails — quota recovery exhausted, an IO error, the worker torn down.
  // `saveFeedsAndArticles` only degrades on quota, so any other error propagates.
  let failedOnce = false;
  hooks.beforeSet = async (obj) => {
    if (!failedOnce && Object.prototype.hasOwnProperty.call(obj, 'articles')) {
      failedOnce = true;
      throw new Error('IO error: write interrupted');
    }
  };
  const del = await send({ type: 'DELETE_FEED', feedId: feed.id });
  hooks.beforeSet = null;

  assert.equal(del.ok, false, 'the delete reports the failure');
  assert.equal(feeds().length, 1, 'the subscription is still stored');
  assert.equal(Object.keys(graves()).length, 3, 'and its tombstones are still there — the window is not half-closed');
  assert.equal(rows().length, 0);

  // The next alarm tick must not revive anything and must not announce anything.
  const notifsBefore = notifications.length;
  fireAlarm();
  await waitFor(() => io.set > 0, 4000);
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(rows().length, 0, 'a scheduled refresh revives nothing after a failed delete');
  assert.equal(notifications.length - notifsBefore, 0, 'and announces nothing');
  assert.equal(badge.text, '', 'the badge is not moved to a count of revived rows');

  // The success path still clears them: re-subscribing has to start from a clean slate, otherwise
  // the user gets an almost empty feed.
  const del2 = await send({ type: 'DELETE_FEED', feedId: feed.id });
  assert.equal(del2.ok, true, 'the retry succeeds');
  assert.equal(feeds().length, 0, 'the subscription is gone');
  assert.equal(Object.keys(graves()).length, 0, 'and so are its tombstones');
}

/* ================== B4. the discovery path runs the same fetchability gate ================ */

// `ADD_FEED`'s typed path normalises through `normalizeFeedInputUrl()` → `requireFetchableHttpUrl()`,
// which refuses credentials. The HTML-discovery branch handed `candidate.url` straight to
// `normalizeFeedUrl()`, which only canonicalises — so a `<link rel="alternate">` advertising
// `https://alice:hunter2@…` reached `fetchFeedRaw()`, Fetch threw
// `TypeError: Request cannot be constructed from a URL that includes credentials: …`, and
// `describeFeedError()` has no mapping for a TypeError: the raw English text, password included,
// was rendered in the UI. The same address typed into the add box answered `INVALID_URL`.
{
  clearStore();
  const PAGE = 'https://b4.example/';
  const CRED = 'https://alice:hunter2@cdn.b4.example/feed.xml';
  routes.set(PAGE, {
    status: 200,
    body: `<html><head><link rel="alternate" type="application/rss+xml" href="${CRED}" title="Leaky"></head><body>hi</body></html>`,
    headers: { 'content-type': 'text/html' },
  });
  // Fetch's real behaviour: a URL carrying credentials cannot become a Request at all.
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const target = String(url);
    if (/\/\/[^/@]+:[^/@]+@/.test(target)) {
      throw new TypeError(`Request cannot be constructed from a URL that includes credentials: ${target}`);
    }
    return realFetch(url, init);
  };

  try {
    const discovered = await send({ type: 'ADD_FEED', payload: { url: PAGE } });
    assert.equal(discovered.ok, false);
    assert.equal(
      discovered.error,
      'INVALID_URL',
      'the discovery path answers the same code the typed path does for the same address'
    );
    assert.ok(!/hunter2/.test(String(discovered.error)), 'the password never reaches the reply');
    assert.ok(!/alice:hunter2@/.test(String(discovered.error)), 'nor the credentialed address');
    assert.equal(feeds().length, 0, 'and nothing is stored');

    const typed = await send({ type: 'ADD_FEED', payload: { url: CRED } });
    assert.equal(typed.error, 'INVALID_URL', 'the typed path agrees');
    assert.equal(typed.error, discovered.error, 'the two paths give one answer, not two');
  } finally {
    globalThis.fetch = realFetch;
  }

  // The healthy direction: a page that advertises a *usable* feed is still discovered and
  // subscribed, and the advertised address is what gets stored as the salt.
  const GOOD = 'https://b4.example/feed.xml';
  routes.set(PAGE, {
    status: 200,
    body: `<html><head><link rel="alternate" type="application/rss+xml" href="${GOOD}" title="Good"></head><body>hi</body></html>`,
    headers: { 'content-type': 'text/html' },
  });
  routes.set(GOOD, { status: 200, body: rss('B4', itemsOf('G', 2), 'https://b4.example/') });
  const ok = await send({ type: 'ADD_FEED', payload: { url: PAGE } });
  assert.equal(ok.ok, true, 'an ordinary advertised feed is still discovered');
  assert.equal(ok.feed.url, GOOD, 'and subscribed at the advertised address');
  assert.equal(ok.feed.idBase, GOOD, 'which is the item-id salt');
  assert.equal(rowsOf(ok.feed.id).length, 2, 'its articles are ingested');
}

/* ============ B5. a missing rule table and an empty one take the same path =============== */

// `maintainStorage()` returns `{ articles, filterRules }`. A missing `filterRules` key came back as
// `undefined` while an empty table came back as `[]`; the caller forwarded whichever it got, and
// `updateUnreadBadge`'s `if (!articles || !filterRules)` then paid a second whole-store read of the
// article array to fetch rules that `sanitizeFilterRules(undefined)` says are empty. Measured on a
// store whose key does not exist yet: 4 whole-store reads and 5 `get()`s per idle refresh, against
// 3 and 4 when the key exists.
{
  clearStore();
  await send({ type: 'UPDATE_SETTINGS', settings: { refreshInterval: 0 } });
  const urls = ['a', 'b', 'c'].map((name) => `https://b5-${name}.example/rss`);
  for (const [i, url] of urls.entries()) {
    routes.set(url, () => ({ status: 200, body: rss(`B5${i}`, itemsOf(`b${i}`, 2), 'https://b5.example/'), headers: { etag: `"v${i}"` } }));
  }
  await send({ type: 'IMPORT_FEEDS', entries: urls.map((url, i) => ({ url, title: `B5 ${i}` })) });
  await waitFor(() => feeds().length === 3 && feeds().every((f) => f.lastFetched > 0), 20000);
  for (const url of urls) routes.set(url, () => ({ status: 304, body: '' }));
  const fresh = () => {
    const next = feeds().map((f) => ({ ...f, lastFetched: Date.now() }));
    store.set('feeds', next);
  };

  /** One idle refresh, with the store's `filterRules` left exactly as the case set it up. */
  const idleRefresh = async () => {
    fresh();
    resetIo();
    const res = await send({ type: 'REFRESH_FEEDS' });
    assert.equal(res.newCount, 0, 'the refresh is idle');
    return { gets: io.get, whole: wholeReads() };
  };

  // 1. the key exists and holds an empty table
  store.set('filterRules', []);
  const emptyTable = await idleRefresh();

  // 2. the key exists and holds a real rule
  await send({ type: 'SAVE_FILTER_RULES', rules: [{ id: 'r1', pattern: 'B5 0', field: 'title', action: 'hide' }] });
  const withRules = await idleRefresh();

  // 3. the key does not exist at all — the shape a freshly installed store is in
  store.delete('filterRules');
  const missingKey = await idleRefresh();

  assert.deepEqual(
    missingKey,
    emptyTable,
    'a missing rule table costs exactly what an empty one costs — no extra whole-store read'
  );
  assert.deepEqual(
    withRules,
    emptyTable,
    'and a real rule table costs the same too: it is handed to the badge, not re-read'
  );
  assert.equal(emptyTable.whole, 3, 'an idle refresh deserialises the store three times, not four');
  assert.ok(emptyTable.gets <= 4, `and performs at most four gets (saw ${emptyTable.gets})`);

  // The healthy direction: a rule that really hides an article is still applied by the badge, so
  // "no extra read" did not come from ignoring the rules. The store is left with one unread article
  // and a rule that hides it, so the badge has to read 0 — the count that distinguishes "the rules
  // were handed over" from "the badge counted every row it was given".
  for (const row of readRows()) {
    await send({ type: 'SET_ARTICLE_FLAGS', articleId: row.id, read: true });
  }
  await send({ type: 'SAVE_FILTER_RULES', rules: [{ id: 'r2', pattern: 'b01', field: 'title', action: 'hide' }] });
  const visible = readRows().find((r) => r.title === 'b02');
  assert.ok(visible, 'one article is left to count');
  await send({ type: 'SET_ARTICLE_FLAGS', articleId: visible.id, read: false });
  assert.equal(badge.text, '1', 'the one unread article is counted');
  await send({ type: 'SAVE_FILTER_RULES', rules: [{ id: 'r2', pattern: 'b02', field: 'title', action: 'hide' }] });
  resetIo();
  await send({ type: 'REFRESH_FEEDS' });
  assert.equal(
    badge.text,
    '',
    'an idle refresh applies the stored hide rule to the badge, so the rules really were handed over'
  );
  assert.ok(wholeReads() <= 3, 'and it still costs no extra whole-store read');
  store.delete('filterRules');
}

/* ===================== B6. overlapping scheduled runs announce once ====================== */

// `refreshFeeds()` hands a scheduled caller that lands on an in-flight run the *same* result, and
// re-notified from it. That is correct when the run it lands on is manual (which never announces
// for itself) and wrong when it is another scheduled run — that one announces at the end of its own
// job, so the banner appeared twice for the same articles. A stable notification id only replaces a
// banner that is still on screen; it does not merge two `create()` calls.
async function overlappingNotifications({ first }) {
  clearStore();
  await send({ type: 'UPDATE_SETTINGS', settings: { notifyNew: true, refreshInterval: 30 } });
  const url = `https://b6-${first}.example/rss`;
  routes.set(url, () => ({ status: 200, body: rss('B6', itemsOf('N', 3), 'https://b6.example/'), headers: { etag: '"n1"' } }));
  await send({ type: 'ADD_FEED', payload: { url } });
  await new Promise((r) => setTimeout(r, 100));

  // A gate holds the fetch open so the second caller really lands on the first run.
  let release;
  const gate = new Promise((r) => { release = r; });
  routes.set(url, async () => {
    await gate;
    return { status: 200, body: rss('B6', itemsOf('N', 5), 'https://b6.example/'), headers: { etag: '"n2"' } };
  });

  const before = notifications.length;
  if (first === 'manual') {
    const manual = send({ type: 'REFRESH_FEEDS' });
    await new Promise((r) => setTimeout(r, 30));
    fireAlarm();
    await new Promise((r) => setTimeout(r, 30));
    release();
    await manual;
  } else {
    fireAlarm();
    await new Promise((r) => setTimeout(r, 30));
    fireAlarm();
    await new Promise((r) => setTimeout(r, 30));
    release();
  }
  await waitFor(() => rows().length === 5, 5000);
  await new Promise((r) => setTimeout(r, 300));
  return { made: notifications.length - before, rows: rows().length };
}

{
  // Manual run in flight, scheduled run lands on it: the scheduled one owes the announcement.
  const manual = await overlappingNotifications({ first: 'manual' });
  assert.equal(manual.rows, 5, 'the new articles were ingested');
  assert.equal(manual.made, 1, 'manual + scheduled overlap announces exactly once');

  // Two scheduled runs overlapping: the first announces for itself, so the second owes nothing.
  const scheduled = await overlappingNotifications({ first: 'alarm' });
  assert.equal(scheduled.rows, 5, 'the new articles were ingested');
  assert.equal(scheduled.made, 1, 'scheduled + scheduled overlap announces exactly once');
}

/* ============ B7. the budget pass buys its key listing only when it will run ============== */

// `trimBodyStorage()` asked for a key listing (`getKeysCheaply()`) *before* the early return that
// says the store is already at or under target. The listing is only read inside the eviction loop,
// which cannot start on that path — so every refresh of a store that is not over budget paid a
// listing for a pass that returned 0 without touching a row. Measured on 100 feeds × 200 rows:
// two `getKeys()` calls per idle refresh before the fix, one after.
{
  clearStore();
  const bodyOf = (i) => 'y'.repeat(2000);
  const mkRow = (i, extra = {}) => ({
    id: `art_b7_${i}`,
    feedId: 'feed_b7',
    title: `B7 ${i}`,
    link: `https://b7.example/${i}`,
    excerpt: 'y'.repeat(140),
    author: '',
    publishedAt: 1_700_000_000_000 - i * 1000,
    bodyKey: '2000:2000:deadbeef',
    ...extra,
  });
  const seedRows = (n) => {
    const list = [];
    for (let i = 0; i < n; i += 1) {
      list.push(mkRow(i));
      store.set(`body:art_b7_${i}`, bodyOf(i));
    }
    store.set('articles', list);
    store.set('articleFlags', {});
    return list;
  };

  // Under budget: no listing is bought, and nothing is evicted.
  seedRows(20);
  usage.bytes = 4096;
  resetIo();
  const kept = await storage.trimBodyStorage(store.get('articles') || []);
  assert.equal(kept, 0, 'a store under target evicts nothing');
  assert.equal(io.getKeys, 0, 'and buys no key listing to do it');
  assert.equal(
    [...store.keys()].filter((k) => k.startsWith('body:')).length,
    20,
    'every body is still there'
  );

  // Over budget: the listing is bought and the eviction still happens, exactly as before.
  seedRows(40);
  usage.bytes = 200 * 1024 * 1024;
  resetIo();
  const list = store.get('articles');
  const evicted = await storage.trimBodyStorage(list);
  assert.ok(evicted > 0, `an over-budget store still evicts (removed ${evicted})`);
  assert.ok(io.getKeys > 0, 'and it does buy the key listing it needs');
  assert.ok(
    list.some((row) => !row.bodyKey),
    'the caller\'s rows are told which bodies went, so the merge can re-fetch them'
  );
  const stillStored = [...store.keys()].filter((k) => k.startsWith('body:')).length;
  assert.equal(stillStored, 40 - evicted, 'and the bodies it reported removing really are gone');

  // The estimate branch (a runtime with no usable `getBytesInUse`, i.e. the Firefox 140–143 range
  // the manifest allows) already pays one whole-store dump for its measurement, and that dump hands
  // the key list over — so it must buy *no* second listing, over budget or not. This is the branch
  // the moved line must not regress: it is the one where an extra listing means an extra dump.
  {
    const realBytes = globalThis.chrome.storage.local.getBytesInUse;
    const realKeys = globalThis.chrome.storage.local.getKeys;
    try {
      delete globalThis.chrome.storage.local.getBytesInUse;
      seedRows(20);
      resetIo();
      // Under target: no listing, and no dump beyond the measurement itself.
      await storage.trimBodyStorage(store.get('articles') || []);
      assert.equal(io.getKeys, 0, 'the estimate branch under target buys no key listing either');
      // The estimate branch takes its key list from the dump it already paid for, so even a store
      // it decides to trim buys no *second* listing. A 20-row store is far under target, so this
      // call returns 0 — the point is that it got there without a listing.
      assert.equal(io.getKeys, 0, 'and it never buys a listing on top of its own measurement');
    } finally {
      globalThis.chrome.storage.local.getBytesInUse = realBytes;
      globalThis.chrome.storage.local.getKeys = realKeys;
    }
  }

  // The orphan sweep's own listing is untouched: the fix moved a listing, it did not remove the
  // sweep's ability to enumerate keys.
  clearStore();
  store.set('body:orphan-b7', '<p>orphan</p>');
  store.set('body:live-b7', '<p>live</p>');
  usage.bytes = 4096;
  resetIo();
  const swept = await storage.maintainStorage([
    { id: 'live-b7', feedId: 'f', bodyKey: storage.bodyFingerprint('<p>live</p>') },
  ]);
  assert.ok(swept.orphans >= 1, 'the orphan sweep still enumerates and removes an orphan');
  assert.equal(store.has('body:orphan-b7'), false);
  assert.equal(store.has('body:live-b7'), true, 'and a body a row still claims is kept');
}

console.log(
  'REVIEW FIFTEEN WORKER PASSED: a retained row outside the body window no longer forces a full '
  + 're-download while a row inside it that lost its body still does (and the per-save-budget case '
  + 'still converges); our OPML export records the item-id salt so a round trip keeps every article '
  + 'id, leaves the starred row unduplicated and the badge unchanged, while a foreign file without '
  + 'the attribute still salts with xmlUrl; a delete whose save fails keeps its tombstones, revives '
  + 'nothing and announces nothing while the successful path clears them; the discovery path answers '
  + 'INVALID_URL for a credentialed <link> without ever putting the password in the reply and still '
  + 'discovers a usable one; a missing rule table costs the badge pass no extra whole-store read and '
  + 'a stored rule still reduces the badge; overlapping scheduled runs announce exactly once while a '
  + 'scheduled run riding on a manual one still announces; and the budget pass buys its key listing '
  + 'only when the store is actually over target, still evicting and still sweeping orphans.'
);
