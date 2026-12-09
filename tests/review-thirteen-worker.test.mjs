/**
 * Regressions for the thirteenth review round — the service worker, driven through its real
 * message entry point against a mocked `chrome` API and a mocked `fetch` (the shape
 * `tests/background.test.mjs` uses).
 *
 * The rest of the round lives in `review-thirteen` (rule engine, storage, build),
 * `review-thirteen-parser`, `review-thirteen-sanitizer` and `review-thirteen-ui.dom`.
 */
import assert from 'node:assert/strict';

// ---------------------------------------------------------------- chrome mock
const store = new Map();
const writeLog = [];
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
        writeLog.push(Object.keys(obj));
        for (const [key, value] of Object.entries(obj)) store.set(key, value);
      },
      async remove(keys) {
        for (const key of Array.isArray(keys) ? keys : [keys]) store.delete(key);
      },
      async getKeys() { return [...store.keys()]; },
      async getBytesInUse() { return 0; },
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
const jsonFeed = (title, items) => JSON.stringify({
  version: 'https://jsonfeed.org/version/1.1',
  title,
  home_page_url: 'https://collide.example/',
  items,
});

/* ============ 1. A payload that cannot be stringified is INVALID_URL ======================= */

// `addFeed()` derived its in-flight dedupe key before `addFeedOnce()` type-checked the payload,
// and `normalizeFeedInputUrl` stringifies its argument: `{toString: 1}` threw "Cannot convert
// object to primitive value", which the handler's catch-all forwarded to the user verbatim.
{
  const res = await send({ type: 'ADD_FEED', payload: { url: { toString: 1 } } });
  assert.equal(res.ok, false);
  assert.equal(res.error, 'INVALID_URL');
  assert.equal(feeds().length, 0, 'and nothing was stored');
  assert.equal((await send({ type: 'ADD_FEED', payload: { url: 'ftp://nope' } })).error, 'INVALID_URL');
}

/* ============ 2. A re-keyed article keeps its id across refreshes ========================== */

// Two different subscriptions whose item ids collide: `buildItemId` hashes `${idBase}::${key}`,
// so `https://collide.example/a` + `::z` and `https://collide.example/a:` + `:z` hash the same
// string. The newcomer is stored as `<id>_<4 chars of the feed id>`, and the parser hands back
// the *original* id on every refresh — so a lookup by that id alone never found the row, the item
// looked new, took the next free suffix and was stored again: one duplicate per refresh, each
// counted and announced, with retention evicting the oldest copy and tombstoning an id nothing
// can produce again.
{
  const route = (body) => ({ status: 200, body, headers: { 'content-type': 'application/feed+json' } });
  const urlA = 'https://collide.example/a';
  const urlB = 'https://collide.example/a:';
  routes.set(urlA, route(jsonFeed('Feed A', [
    { id: '::z', url: 'https://collide.example/a1', title: 'A one', date_published: '2026-11-02T10:00:00Z', content_html: '<p>a</p>' },
  ])));
  routes.set(urlB, route(jsonFeed('Feed B', [
    { id: ':z', url: 'https://collide.example/b1', title: 'B one', date_published: '2026-11-02T11:00:00Z', content_html: '<p>b</p>' },
  ])));
  assert.equal((await send({ type: 'ADD_FEED', payload: { url: urlA } })).ok, true);
  assert.equal((await send({ type: 'ADD_FEED', payload: { url: urlB } })).ok, true);
  assert.equal(rows().length, 2, 'both articles are stored, one of them re-keyed');
  const idsAfterSubscribe = rows().map((r) => r.id).sort();
  assert.equal(new Set(idsAfterSubscribe).size, 2, 'under two different ids');
  assert.ok(idsAfterSubscribe.some((id) => /^art_[0-9a-z]+_[0-9a-z]{4}$/.test(id)), 'one carries the collision suffix');

  await send({ type: 'UPDATE_SETTINGS', settings: { notifyNew: true } });
  const notificationsBefore = notifications.length;
  for (let i = 1; i <= 5; i += 1) {
    const res = await send({ type: 'REFRESH_FEEDS' });
    assert.equal(res.newCount, 0, `refresh ${i} finds nothing new`);
    assert.equal(res.visibleNewCount, 0);
    assert.deepEqual(rows().map((r) => r.id).sort(), idsAfterSubscribe, `refresh ${i} stores no duplicate`);
  }
  assert.equal(notifications.length, notificationsBefore, 'and announces nothing');
  assert.deepEqual(Object.keys(store.get('articleGraves') || {}), [], 'no tombstone is written for an id nothing can produce');

  // The scheduled path takes the same merge.
  listeners.alarm[0]({ name: 'lumina_rss_refresh' });
  await waitFor(() => requests.filter((r) => r.url === urlB).length >= 7);
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(rows().length, 2, 'a scheduled run does not duplicate either');
  assert.equal(notifications.length, notificationsBefore);
}

/* ============ 3. An item that declares no body does not disable conditional requests ======= */

// A row only gets a `bodyKey` when a body was actually written, so an item with no content at
// all — an RSS `<item>` with no `<description>` — can never have one. Counting it as "bodyless"
// left the feed re-downloaded and re-parsed in full on every run, with its stored ETag unused.
{
  const url = 'https://bodyless.example/rss';
  const body = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0"><channel><title>Bodyless</title><link>https://bodyless.example/</link>
  <item><title>With body</title><link>https://bodyless.example/1</link><guid>g1</guid>
    <pubDate>Mon, 02 Nov 2026 10:00:00 GMT</pubDate><description><![CDATA[<p>text</p>]]></description></item>
  <item><title>Link only</title><link>https://bodyless.example/2</link><guid>g2</guid>
    <pubDate>Sun, 01 Nov 2026 10:00:00 GMT</pubDate></item>
</channel></rss>`;
  routes.set(url, (headers) => (headers['If-None-Match']
    ? { status: 304, body: '', headers: { etag: 'W/"1"' } }
    : { status: 200, body, headers: { etag: 'W/"1"' } }));
  assert.equal((await send({ type: 'ADD_FEED', payload: { url } })).ok, true);
  const feedId = feeds().find((f) => f.url === url).id;
  const stored = rows().filter((r) => r.feedId === feedId);
  assert.equal(stored.length, 2);
  assert.equal(stored.filter((r) => r.bodyKey).length, 1, 'only the item with a description has a cached body');
  assert.equal(stored.find((r) => r.title === 'Link only').excerpt, '', 'and the other has no excerpt either');

  const before = requests.length;
  for (let i = 0; i < 3; i += 1) {
    const res = await send({ type: 'REFRESH_FEEDS', feedId });
    assert.equal(res.ok, true);
    assert.equal(res.newCount, 0);
  }
  const made = requests.slice(before).filter((r) => r.url === url);
  assert.equal(made.length, 3, 'one request per refresh');
  assert.ok(made.every((r) => r.conditional), 'and every one carries If-None-Match');
  assert.equal(rows().filter((r) => r.feedId === feedId).length, 2, 'nothing was re-ingested');
}

/* ============ 4. A feed whose bodies really are missing still forces a download ============= */

{
  const url = 'https://refused.example/rss';
  const body = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0"><channel><title>Refused</title><link>https://refused.example/</link>
  <item><title>Has excerpt</title><link>https://refused.example/1</link><guid>r1</guid>
    <pubDate>Mon, 02 Nov 2026 10:00:00 GMT</pubDate><description><![CDATA[<p>${'x'.repeat(200)}</p>]]></description></item>
</channel></rss>`;
  routes.set(url, (headers) => (headers['If-None-Match']
    ? { status: 304, body: '', headers: { etag: 'W/"2"' } }
    : { status: 200, body, headers: { etag: 'W/"2"' } }));
  assert.equal((await send({ type: 'ADD_FEED', payload: { url } })).ok, true);
  const feedId = feeds().find((f) => f.url === url).id;
  const row = rows().find((r) => r.feedId === feedId);
  // Simulate the per-save budget having refused the body: the row keeps its excerpt and loses
  // its fingerprint. That is the case the forced download exists for.
  store.set('articles', rows().map((r) => (r.id === row.id ? { ...r, bodyKey: undefined } : r)));
  store.delete(`body:${row.id}`);
  const before = requests.length;
  await send({ type: 'REFRESH_FEEDS', feedId });
  const made = requests.slice(before).filter((r) => r.url === url);
  assert.equal(made.length, 1);
  assert.equal(made[0].conditional, false, 'a row with an excerpt and no cached body forces a full download');
  assert.ok(rows().find((r) => r.id === row.id).bodyKey, 'and the body is stored again');
}

/* ============ 5. Subscription text is bounded at every ingestion point ===================== */

// The parser clamps a feed's own title at 512 characters; a title the user or an OPML file
// supplies never went through it, so a file with a 2 MB `text` attribute put 2 MB into `feeds` —
// an array rewritten in full on every refresh.
{
  const before = feeds().length;
  const res = await send({
    type: 'IMPORT_FEEDS',
    entries: [
      { url: 'https://huge.example/1', title: 'T'.repeat(2_000_000), folder: 'F'.repeat(100_000), siteUrl: 'https://huge.example/' },
      { url: 'https://huge.example/2', title: '短标题', folder: '分组' },
    ],
  });
  assert.equal(res.ok, true);
  assert.equal(res.added, 2);
  const imported = feeds().slice(before);
  assert.equal(imported[0].title.length, 512, 'the title is clamped to the parser cap');
  assert.equal(imported[0].folder.length, 256);
  assert.equal(imported[1].title, '短标题', 'an ordinary title is untouched');
  assert.equal(imported[1].folder, '分组');

  routes.set('https://huge.example/3', {
    status: 200,
    body: '<?xml version="1.0"?><rss version="2.0"><channel><title>Huge</title><link>https://huge.example/</link></channel></rss>',
  });
  const added = await send({
    type: 'ADD_FEED',
    payload: { url: 'https://huge.example/3', title: 'U'.repeat(5000), folder: 'V'.repeat(5000) },
  });
  assert.equal(added.ok, true);
  assert.equal(added.feed.title.length, 512);
  assert.equal(added.feed.folder.length, 256);
}

/* ============ 6. An edit that changes nothing writes nothing ================================ */

// The edit form always sends `folder`, and `updateFeedMeta` wrote the whole feeds array
// unconditionally — so "open, look, save" on a 100-feed store re-serialised all of it.
{
  const feed = feeds().find((f) => f.url === 'https://huge.example/2');
  assert.equal(feed.customTitle, true, 'the import pinned the title the file declared');
  const writesBefore = writeLog.length;
  // No `title` at all: the edit form no longer sends `''` for a title the user did not touch,
  // and an absent title must leave the naming alone — `''` means "clear the custom name".
  const same = await send({ type: 'UPDATE_FEED', feedId: feed.id, folder: feed.folder });
  assert.equal(same.ok, true);
  assert.equal(same.updated, false, 'nothing changed');
  assert.equal(writeLog.length, writesBefore, 'and nothing was written');
  assert.equal(feeds().find((f) => f.id === feed.id).customTitle, true, 'the custom title survives a folder-only edit');

  const renamed = await send({ type: 'UPDATE_FEED', feedId: feed.id, title: '新名字', folder: feed.folder });
  assert.equal(renamed.ok, true);
  assert.equal(renamed.updated, true);
  assert.equal(writeLog.length, writesBefore + 1, 'a real edit writes once');
  const after = feeds().find((f) => f.id === feed.id);
  assert.equal(after.title, '新名字');
  assert.equal(after.customTitle, true);

  const moved = await send({ type: 'UPDATE_FEED', feedId: feed.id, folder: '新分组' });
  assert.equal(moved.updated, true);
  assert.equal(feeds().find((f) => f.id === feed.id).folder, '新分组');
  assert.equal(feeds().find((f) => f.id === feed.id).customTitle, true, 'a folder-only edit does not unpin the title');

  const cleared = await send({ type: 'UPDATE_FEED', feedId: feed.id, title: '', folder: '新分组' });
  assert.equal(cleared.updated, true);
  assert.equal(cleared.resetTitle, true, 'an explicit empty title hands naming back to the feed');
  assert.equal(feeds().find((f) => f.id === feed.id).customTitle, false);

  const junk = await send({ type: 'UPDATE_FEED', feedId: feed.id, title: 5, folder: '数字分组' });
  assert.equal(junk.ok, true, 'a non-string title is "no title given", not a crash');
  assert.equal(feeds().find((f) => f.id === feed.id).folder, '数字分组', 'and the folder beside it is still applied');
}

/* ============ 7. Narrowed host access still refreshes the feeds that are granted ============ */

// Chromium's "On specific sites" (and Firefox's per-site controls) grant the hosts the user
// picked and not `<all_urls>`. `contains({ origins: ['<all_urls>'] })` answers false for that
// configuration, and the whole refresh used to be refused with "re-grant access" even though
// those feeds fetch fine.
{
  const granted = new Set(['https://partial.example/*']);
  const asked = [];
  chrome.permissions = {
    async contains({ origins }) {
      asked.push(origins[0]);
      return granted.has(origins[0]);
    },
  };
  const route = (body) => ({ status: 200, body, headers: { 'content-type': 'application/feed+json' } });
  routes.set('https://partial.example/feed', route(jsonFeed('Partial', [
    { id: 'p1', url: 'https://partial.example/1', title: 'P one', date_published: '2026-11-02T10:00:00Z', content_html: '<p>p</p>' },
  ])));
  routes.set('https://denied.example/feed', route(jsonFeed('Denied', [
    { id: 'd1', url: 'https://denied.example/1', title: 'D one', date_published: '2026-11-02T10:00:00Z', content_html: '<p>d</p>' },
  ])));
  assert.equal((await send({ type: 'ADD_FEED', payload: { url: 'https://partial.example/feed' } })).ok, true);
  // The second subscription cannot be fetched without its host, so add it to the store directly.
  store.set('feeds', [...feeds(), {
    id: 'feed_denied', url: 'https://denied.example/feed', idBase: 'https://denied.example/feed',
    title: 'Denied', customTitle: false, siteUrl: 'https://denied.example/', folder: '', icon: '',
    etag: '', lastModified: '', lastFetched: 0, lastError: '', failCount: 0,
  }]);
  asked.length = 0;
  const res = await send({ type: 'REFRESH_FEEDS' });
  assert.equal(res.ok, true, 'a partially granted install is not refused');
  assert.notEqual(res.error, 'NO_HOST_ACCESS');
  assert.deepEqual(asked[0], '<all_urls>', 'the all-or-nothing question is asked once, first');
  assert.ok(asked.includes('https://partial.example/*'), 'and then the feeds\' own origins');
  assert.ok(rows().some((r) => r.title === 'P one'), 'the granted feed is fetched');

  granted.clear();
  asked.length = 0;
  const refused = await send({ type: 'REFRESH_FEEDS' });
  assert.equal(refused.ok, false);
  assert.equal(refused.error, 'NO_HOST_ACCESS', 'with nothing granted the actionable message is still shown');

  granted.add('<all_urls>');
  asked.length = 0;
  const full = await send({ type: 'REFRESH_FEEDS' });
  assert.equal(full.ok, true);
  assert.deepEqual(asked, ['<all_urls>'], 'the common case costs one call');
  delete chrome.permissions;
}

console.log('REVIEW THIRTEEN WORKER PASSED: a payload that cannot be stringified is INVALID_URL instead of an engine message, a re-keyed article keeps its id across manual and scheduled refreshes (no duplicates, no notifications, no tombstones), an item that declares no body no longer disables conditional requests while a row with an excerpt and no cached body still forces a download, subscription titles and folders are clamped at every ingestion point, an edit that changes nothing writes nothing, and a partially granted install still refreshes the feeds it may fetch.');
