/**
 * Regressions for the fourteenth review round — the storage budget and the refresh back-off.
 *
 * Four defects, each a *missing term* in a trade-off the README records as deliberate rather than
 * a mistake in it: the budget pass's fingerprint write-back, the orphan sweep's key window, the
 * back-off that scales without a ceiling, and the byte accounting that trusts a row's claim. Every
 * case is asserted in both directions — the broken shape is repaired *and* the healthy neighbour
 * still behaves — because each of these guards sits on a path that is also the only repair for the
 * damage it is meant to prevent.
 *
 * The mock below is the shape `tests/review-thirteen.test.mjs` uses: an in-memory
 * `chrome.storage.local` with a settable per-body byte charge, so a store can be pushed past the
 * 160 MB target without allocating 160 MB, and with `getKeys()` present or absent to cover the
 * Chromium 130+/Firefox 143+ path and the Firefox 140–142 / Chromium 110–129 path.
 *
 * `browser-api.js` snapshots `globalThis.chrome` when it is evaluated, so the module is imported
 * once and every case swaps `chrome.storage.local` in place — exactly what
 * `tests/review-eight.test.mjs` does. Replacing the global would leave `storage.js` talking to the
 * previous store.
 */
import assert from 'node:assert/strict';

globalThis.chrome = {
  runtime: { id: 'test' },
  storage: {
    local: { get: async () => ({}), set: async () => {}, remove: async () => {} },
    onChanged: { addListener() {} },
  },
  action: {
    setBadgeText: async () => {},
    setBadgeBackgroundColor: async () => {},
    setBadgeTextColor: async () => {},
  },
};

const storage = await import('../src/lib/storage.js');
const schedule = await import('../src/lib/schedule.js');

const FEED = { id: 'f1', url: 'https://a.test/rss', title: 'A' };
const BODY_KEY_PREFIX = 'body:';

/**
 * An in-memory `storage.local` that can charge a body's bytes without storing them.
 *
 * `bytesPerBody` is what `getBytesInUse` reports for each stored `body:` key, which is how a test
 * puts the store past `STORAGE_BUDGET_BYTES * STORAGE_TARGET_RATIO` (160 MB) without allocating
 * one. `dumps` counts `get(null)` calls — the whole-store deserialisation that the old runtimes
 * cannot avoid — so a fix can be required to add *no* I/O.
 *
 * `withBytesApi: false` removes `getBytesInUse`, which is the Firefox 140–143 shape and the only
 * one where the budget pass has to *estimate* what it freed. That estimate is what D5 is about, so
 * the case has to run without the exact API — with it, every pass re-reads the real usage and the
 * running total never decides anything.
 *
 * @param {{withGetKeys?: boolean, withBytesApi?: boolean, bytesPerBody?: number,
 *   baseBytes?: number}} [options]
 */
function makeArea({ withGetKeys = true, withBytesApi = true, bytesPerBody = 0, baseBytes = 0 } = {}) {
  const store = new Map();
  const state = {
    bytesPerBody,
    baseBytes,
    dumps: 0,
    getKeysCalls: 0,
    sets: 0,
    removes: 0,
    removedKeys: 0,
  };
  const area = {
    async get(keys) {
      if (keys === null || keys === undefined) {
        state.dumps += 1;
        return Object.fromEntries(store);
      }
      const list = Array.isArray(keys) ? keys : [keys];
      const out = {};
      for (const key of list) if (store.has(key)) out[key] = store.get(key);
      return out;
    },
    async set(obj) {
      state.sets += 1;
      for (const [key, value] of Object.entries(obj)) store.set(key, value);
    },
    async remove(keys) {
      const list = Array.isArray(keys) ? keys : [keys];
      state.removes += 1;
      for (const key of list) if (store.delete(key)) state.removedKeys += 1;
    },
    async getBytesInUse() {
      const bodies = [...store.keys()].filter((key) => key.startsWith(BODY_KEY_PREFIX)).length;
      return state.baseBytes + bodies * state.bytesPerBody;
    },
  };
  if (withGetKeys) {
    area.getKeys = async () => {
      state.getKeysCalls += 1;
      return [...store.keys()];
    };
  }
  if (!withBytesApi) delete area.getBytesInUse;
  return { store, state, area };
}

/** Install `area` as the live storage namespace and return it. */
function useArea(options) {
  const made = makeArea(options);
  globalThis.chrome.storage.local = made.area;
  return made;
}

const rowsOnDisk = (store) => (Array.isArray(store.get('articles')) ? store.get('articles') : []);
const rowOnDisk = (store, id) => rowsOnDisk(store).find((row) => row.id === id);
const bodyCount = (store) => [...store.keys()].filter((key) => key.startsWith(BODY_KEY_PREFIX)).length;
/**
 * Rows that claim a cached body whose key is not in the store.
 *
 * This is the invariant the whole round is about: a row advertising a fingerprint the merge reads
 * as "the cached body is current" is an article that renders its 140-character excerpt forever,
 * because nothing ever re-fetches it.
 */
const danglingClaims = (store) => rowsOnDisk(store).filter((row) => row.bodyKey && !store.has(`${BODY_KEY_PREFIX}${row.id}`));

/** A row that claims a body of `chars` characters (the `length:bytes:hash` shape `bodyFingerprint` writes). */
const row = (id, extra = {}) => ({
  id,
  feedId: 'f1',
  title: `T ${id}`,
  link: `https://e.test/${id}`,
  excerpt: 'e',
  author: '',
  publishedAt: 1_700_000_000_000,
  read: true,
  starred: false,
  bodyKey: '10:10:deadbeef',
  ...extra,
});

/* ============ 1. D1 — a repaired fingerprint must not be written back by the same save ===== */

// `reconcileBodyKeys()` runs on a per-attempt *copy* of the article objects and deletes the
// fingerprint of a row whose body is gone. `commitFingerprints()` then applies `fingerprintRows`
// — the snapshot taken when that payload was *built*, i.e. before the deletion — to the caller's
// array unconditionally. The deletion therefore only lived for a few lines: the caller's row got
// its "the body is here" fingerprint back, and if the same save also carried new bodies,
// `trimBodyStorage()` rewrote `articles` from that array and put the dangling claim on disk.
//
// The merge reads a matching fingerprint as "the cached body is current" (`bodyChanged` in
// `background.js`), so the article showed its excerpt forever and was never re-fetched.
//
// Measured before the fix, with `art_victim` claiming `100000:100000:10yhpfc` and no
// `body:art_victim` on disk: `"100000:100000:10yhpfc"` came back on the stored row on both the
// `getKeys()` path and the dump path.

/**
 * Seed a store past the budget target, with one row claiming a body that is not there.
 *
 * The victim is the **newest unread** row on purpose. The budget pass takes the read tier first,
 * `ceil(tier / 10)` rows per batch and at most `TRIM_MAX_PASSES` (5) batches, so 1 700 read rows
 * give it 850 — it never starts the unread tier. Making the victim the oldest row instead would
 * let the trim itself clear the claim, which is the accidental repair this test must not rely on.
 */
function seedDeadClaim(store) {
  const now = Date.now();
  const rows = [];
  for (let i = 0; i < 1700; i += 1) {
    const id = `art_${String(i).padStart(4, '0')}`;
    rows.push(row(id, { publishedAt: now - (1700 - i) * 1000, bodyKey: '100000:100000:x' }));
    store.set(`${BODY_KEY_PREFIX}${id}`, 'x'.repeat(1000));
  }
  rows.push(row('art_victim', {
    read: false,
    publishedAt: now + 9000,
    bodyKey: '100000:100000:10yhpfc',
  }));
  const fresh = { id: 'art_new', feedId: 'f1', title: 'new', read: false, publishedAt: now + 5000 };
  rows.push(fresh);
  return { rows, fresh };
}

// 1a. Slow path — the repair a *killed worker* needs. Nothing in this module ever saw the body go,
// so `evictedBodyIds` is empty and the answer has to come from a listing. That listing is
// `cheapOnly`, so it only exists on a runtime with `getKeys()`.
for (const withGetKeys of [true, false]) {
  const { store } = useArea({ withGetKeys, bytesPerBody: 100_000 });
  const { rows, fresh } = seedDeadClaim(store);
  await storage.saveFeedsAndArticles([FEED], rows, { art_new: '<p>brand new body</p>' }, true, []);
  const victim = rowOnDisk(store, 'art_victim');
  if (withGetKeys) {
    assert.equal(
      victim?.bodyKey,
      undefined,
      'getKeys() is available: the dead claim is repaired and does not come back on disk'
    );
    assert.equal(danglingClaims(store).length, 0, 'and no row on disk claims a missing body');
  } else {
    // The deliberate trade the README records: without `getKeys()` the dump path is refused on a
    // write path, so this repair cannot happen at all. Asserted so a future "fix" that quietly
    // reintroduces a whole-store dump per save fails here instead of shipping.
    assert.equal(
      victim?.bodyKey,
      '100000:100000:10yhpfc',
      'without getKeys() the repair is skipped, not bought with a dump'
    );
  }
  // The healthy direction, on both runtimes: a body this save actually wrote keeps its fingerprint
  // on disk and on the caller's array.
  assert.equal(store.has(`${BODY_KEY_PREFIX}art_new`), true, `getKeys=${withGetKeys}: the new body is stored`);
  assert.ok(rowOnDisk(store, 'art_new')?.bodyKey, `getKeys=${withGetKeys}: and its row claims it on disk`);
  assert.ok(fresh.bodyKey, `getKeys=${withGetKeys}: the caller's row learns the fingerprint too`);
}

// 1b. Fast path — a body *this module* evicted (`evictedBodyIds`, no I/O, every runtime), still
// claimed by a snapshot taken before the eviction, and the same save's budget pass rewrites
// `articles` from that snapshot. Starring the rows afterwards is what keeps the trim from
// re-clearing the claim itself (it skips pinned rows), so the only thing that can keep the stale
// claim off disk is `reconcileBodyKeys()` actually sticking.
//
// Measured before the fix: 1 915 dangling rows on the `getKeys()` path and 1 810 on the dump path.
for (const withGetKeys of [true, false]) {
  const { store } = useArea({ withGetKeys, bytesPerBody: 100_000 });
  // 4 000 read rows × 100 000 = 400 MB. No bodies are written, so no trim runs yet.
  const rows = [];
  for (let i = 0; i < 4000; i += 1) {
    const id = `art_${String(i).padStart(4, '0')}`;
    rows.push(row(id, { publishedAt: 1_700_000_000_000 - i, bodyKey: '1000:1000:x' }));
    store.set(`${BODY_KEY_PREFIX}${id}`, 'x'.repeat(1000));
  }
  await storage.saveFeedsAndArticles([FEED], rows, null, false, []);
  const snapshot = await storage.getStorageState();
  const trimmed = await storage.maintainStorage();
  assert.ok(trimmed.evicted > 0, `getKeys=${withGetKeys}: the budget pass really evicted bodies`);
  const evictedIds = new Set(rows.map((r) => r.id).filter((id) => !store.has(`${BODY_KEY_PREFIX}${id}`)));
  assert.ok(evictedIds.size > 0, `getKeys=${withGetKeys}: some bodies are gone`);
  // The user stars the articles whose bodies the budget just took. Pinning is not retroactive, so
  // this is a real state a user can reach.
  for (const snapRow of snapshot.articles) if (evictedIds.has(snapRow.id)) snapRow.starred = true;
  snapshot.articles.push({
    id: 'art_new2', feedId: 'f1', title: 'new2', read: false, publishedAt: Date.now() + 5000,
  });
  await storage.saveFeedsAndArticles(
    snapshot.feeds,
    snapshot.articles,
    { art_new2: '<p>another body</p>' },
    true,
    []
  );
  assert.equal(
    danglingClaims(store).length,
    0,
    `getKeys=${withGetKeys}: no row may be written back claiming a body this module evicted`
  );
  assert.equal(
    snapshot.articles.filter((r) => r.bodyKey && evictedIds.has(r.id)).length,
    0,
    `getKeys=${withGetKeys}: and the caller's array is told, not just the payload copy`
  );
  // The healthy direction: the body this save wrote is untouched by the repair.
  assert.equal(store.has(`${BODY_KEY_PREFIX}art_new2`), true, `getKeys=${withGetKeys}: the new body survives`);
  assert.ok(rowOnDisk(store, 'art_new2')?.bodyKey, `getKeys=${withGetKeys}: and its claim is on disk`);
}

/* ============ 2. D3 — the orphan sweep must not look at a truncated window ================ */

// `getAllStorageKeys({ bounded: true })` kept `keys.slice(-4000)`, i.e. the *newest* 4 000 keys, on
// the theory that "bodies are written newest-first, so that is where an orphan lives". The paths
// that orphan a body are the retention cap and the age cleanup, and those delete the **oldest**
// rows — whose `body:<id>` keys were written longest ago and sit at the *front* of the key list.
// The window excluded exactly the keys it existed to find.
//
// Measured before the fix on a 100-source × 200-row store with 2 000-character bodies churning
// 1 000 rows per round: orphans grew 10 000 → 20 000 → 30 000 over 30 rounds with **zero**
// `remove()` calls, while the same run with `getKeys()` reclaimed every one. The harm is not only
// space: an orphan-inflated store crosses the 200 MB budget, and from then on the budget pass can
// only reclaim *live* bodies to get back under it.
//
// The dump itself is unchanged — it is the only way to enumerate keys on those runtimes, and the
// keys are already in memory afterwards, so truncating the list threw away work already paid for.
{
  const BODY = 'x'.repeat(2000);
  const FEEDS = 100;
  const PER_FEED = 200;
  const NEW_PER_ROUND = 1000;

  /**
   * 30 steady-state refresh rounds: write `NEW_PER_ROUND` fresh bodies at the newest end, then
   * let retention drop the `NEW_PER_ROUND` oldest rows — which orphans their bodies.
   */
  async function churn({ withGetKeys, rounds = 30 }) {
    const { store, state } = useArea({ withGetKeys });
    const rows = [];
    let seq = 0;
    const mkRow = (feedId) => {
      const id = `a${seq}`;
      seq += 1;
      store.set(`${BODY_KEY_PREFIX}${id}`, BODY);
      return row(id, { feedId, publishedAt: 1_700_000_000_000 + seq, bodyKey: `${BODY.length}:${BODY.length}:x` });
    };
    for (let f = 0; f < FEEDS; f += 1) {
      for (let i = 0; i < PER_FEED; i += 1) rows.push(mkRow(`f${f}`));
    }
    const orphanCount = () => {
      const claimed = new Set(rows.map((r) => `${BODY_KEY_PREFIX}${r.id}`));
      return [...store.keys()].filter((key) => key.startsWith(BODY_KEY_PREFIX) && !claimed.has(key)).length;
    };
    const trace = [];
    for (let round = 1; round <= rounds; round += 1) {
      for (let i = 0; i < NEW_PER_ROUND; i += 1) rows.push(mkRow(`f${i % FEEDS}`));
      rows.sort((a, b) => a.publishedAt - b.publishedAt);
      for (let i = 0; i < NEW_PER_ROUND; i += 1) rows.shift(); // its body key stays behind
      await storage.maintainStorage(rows);
      if (round % 10 === 0) trace.push(orphanCount());
    }
    return { orphans: orphanCount(), trace, state };
  }

  // 2a. Without `getKeys()`: the window was the bug. Orphans must not accumulate.
  const without = await churn({ withGetKeys: false });
  assert.deepEqual(
    without.trace,
    [0, 0, 0],
    `orphans must not accumulate across 30 rounds (saw ${without.trace.join(' → ')})`
  );
  assert.equal(without.orphans, 0, 'and the sweep leaves nothing behind');
  assert.ok(without.state.removedKeys > 0, 'it actually removed keys, rather than never finding any');
  assert.equal(
    without.state.getKeysCalls,
    0,
    'the dump path is the one under test — no getKeys() was available'
  );

  // 2b. The dump count is unchanged. The fix must not buy the sweep with extra I/O: the keys were
  // already in memory from the measurement the sweep has always paid for.
  const dumpsPerRound = without.state.dumps / 30;
  assert.ok(
    dumpsPerRound <= 3,
    `the sweep adds no dump of its own (${dumpsPerRound} per round over 30 rounds)`
  );

  // 2c. With `getKeys()` the behaviour is identical to before the fix — every orphan reclaimed,
  // no dump at all.
  const withKeys = await churn({ withGetKeys: true });
  assert.deepEqual(withKeys.trace, [0, 0, 0], 'getKeys() reclaims every round, as it always did');
  assert.equal(withKeys.orphans, 0);
  assert.equal(withKeys.state.dumps, 0, 'a runtime with getKeys() never dumps the store');
  // Two cheap calls per round: the orphan sweep's own listing, plus the one `trimBodyStorage()`
  // takes to tell a real body from a phantom claim (D5). Both are index reads, not deserialisations
  // — which is what `dumps === 0` above pins. `getBytesInUse` is present here, so the trim's
  // *measurement* never dumps either.
  assert.ok(
    withKeys.state.getKeysCalls <= 60,
    `only cheap key listings, never a dump (${withKeys.state.getKeysCalls} calls over 30 rounds)`
  );
}

// 2d. The invariant `reconcileBodyKeys()` depends on: "not in the list" must mean "not stored".
//
// `getAllStorageKeys()` used to hand back `{ keys, complete }`, and the *bounded* form answered
// `complete: false` for a truncated window. The helper now returns a complete list or `null`, so a
// caller can never mistake a window for the whole store. A store bigger than the old 4 000-key
// window must still report its oldest body as present — reading a truncation as "gone" is what
// stripped `bodyKey` from 16 002 of 20 000 live rows once.
{
  const { store } = useArea({ withGetKeys: true });
  const rows = [];
  for (let i = 0; i < 4200; i += 1) {
    const id = `art_${String(i).padStart(4, '0')}`;
    rows.push(row(id, { publishedAt: 1_700_000_000_000 - i, bodyKey: '1000:1000:x' }));
    store.set(`${BODY_KEY_PREFIX}${id}`, 'x'.repeat(1000));
  }
  // `art_0000` is the oldest key, i.e. outside the old `slice(-4000)` window.
  await storage.saveFeedsAndArticles([FEED], rows, null, false, []);
  assert.equal(
    rowOnDisk(store, 'art_0000')?.bodyKey,
    '1000:1000:x',
    'a body outside the old 4 000-key window is still present, so its claim must survive'
  );
  assert.equal(danglingClaims(store).length, 0, 'no claim was stripped by a truncated window');
}

/* ============ 3. D4 — the back-off needs an absolute ceiling ============================= */

// `COOLDOWN_CYCLES = 3` is right for a 30-minute interval (90 minutes: enough to stop the
// hammering, short enough that a recovered feed comes back). But `refreshInterval` legally goes up
// to 20160 minutes — two weeks, and the settings UI offers it — so three cycles is **60480
// minutes = 42 days**: a feed that failed five times vanishes from the rotation for six weeks
// after one bad afternoon.
//
// Measured before the fix: `cooldownMsFor(30) = 90 min`, `cooldownMsFor(20160) = 60480 min`.
{
  assert.equal(schedule.COOLDOWN_MAX_MINUTES, 24 * 60, 'the ceiling is 24 hours');

  // The three values the previous round pinned must not move.
  assert.equal(schedule.cooldownMsFor(30), 90 * 60_000, '30 minutes still cools for 90 minutes');
  assert.equal(schedule.cooldownMsFor(120), 360 * 60_000, '120 minutes still cools for three cycles');
  assert.equal(schedule.cooldownMsFor(0), 90 * 60_000, 'manual mode still falls back to a 30 minute base');
  assert.equal(schedule.cooldownMsFor(2), 90 * 60_000, 'sub-5-minute values are still not trusted');

  // The defect: the legal maximum interval must not scale past the ceiling.
  assert.equal(
    schedule.cooldownMsFor(20160),
    24 * 60 * 60_000,
    'a two-week interval cools for a day, not 42 days'
  );
  // …and neither may anything between the ceiling's break-even and the maximum.
  // 480 minutes × 3 = 1440 minutes is exactly the ceiling.
  assert.equal(schedule.cooldownMsFor(480), 24 * 60 * 60_000, 'the break-even interval lands on the ceiling');
  assert.equal(schedule.cooldownMsFor(500), 24 * 60 * 60_000, 'just past it is clamped, not scaled');
  // The ceiling is a clamp, not a replacement: everything below it is still `base × 3`.
  assert.equal(schedule.cooldownMsFor(300), 900 * 60_000, 'a 5-hour interval still cools for 15 hours');

  // The user-facing consequence: a feed that failed five times on a two-week schedule is due again
  // within a day, not within six weeks.
  const now = 1_700_000_000_000;
  const feed = { id: 'f', url: 'https://f.test/rss', failCount: 5, lastFetched: now - 25 * 60 * 60_000 };
  assert.deepEqual(
    schedule.selectFeedsForRefresh([feed], { now, cooldownMs: schedule.cooldownMsFor(20160) }).due.map((f) => f.id),
    ['f'],
    'a day after failing, the feed is retried even on the longest interval'
  );
  // The other direction: the back-off still holds for the first day.
  const recent = { ...feed, lastFetched: now - 60 * 60_000 };
  assert.equal(
    schedule.selectFeedsForRefresh([recent], { now, cooldownMs: schedule.cooldownMsFor(20160) }).cooling,
    1,
    'and an hour after failing it is still cooling down'
  );
}

// 3b. `selectFeedsForRefresh`'s existing contract is unchanged — the ceiling only narrows the
// window, it does not change which feeds are exempt from it.
{
  const now = 1_700_000_000_000;
  const mkFeed = (id, failCount, ageMinutes) => ({
    id, url: `https://${id}.test/rss`, failCount, lastFetched: now - ageMinutes * 60_000,
  });
  const feeds = [
    mkFeed('healthy', 0, 5),
    mkFeed('recovering', 4, 5),
    mkFeed('cooling', 5, 10),
    mkFeed('retry-due', 7, 200),
  ];
  const cooldown = schedule.cooldownMsFor(30);
  const selection = schedule.selectFeedsForRefresh(feeds, { now, cooldownMs: cooldown });
  assert.deepEqual(
    new Set(selection.due.map((f) => f.id)),
    new Set(['healthy', 'recovering', 'retry-due']),
    'below the threshold stays due, and a cooled feed is retried once enough time passed'
  );
  assert.equal(selection.cooling, 1);
  assert.deepEqual(
    schedule.selectFeedsForRefresh(feeds, { targetFeedId: 'cooling', now, cooldownMs: cooldown }).due.map((f) => f.id),
    ['cooling'],
    'an explicit single-feed refresh still always runs'
  );
  assert.equal(
    schedule.selectFeedsForRefresh(feeds, { now, cooldownMs: cooldown, userInitiated: true }).cooling,
    0,
    'a manual "refresh all" still outranks the back-off'
  );
  assert.deepEqual(
    schedule.stalestFirst([{ id: 'b', lastFetched: 2 }, { id: 'a', lastFetched: 1 }]).map((f) => f.id),
    ['a', 'b'],
    'stalest first is unchanged'
  );
}

/* ============ 4. D5 — `freedBytes` must not count bodies that are not there =============== */

// `bodyBytesOf()` reads the row's `bodyKey` and does not check that the body is in the store, and
// `storage.local.remove()` succeeds on a missing key while `removed += batch.length` counted it
// anyway. So the "row claims a body, the body is gone" shape a killed worker leaves was counted as
// freed bytes. On a runtime without `getBytesInUse` the estimate branch believed it had reached the
// target and stopped — while deleting nothing real.
//
// Measured before the fix: 180 MB of real bodies + 500 phantom claims of 150 000 characters against
// a 168 MB target reported `removed: 230`, removed **0** real keys, and left the store at 180 MB.
//
// The key list is not bought with an extra dump: `measureStore()` already pays `get(null)` on the
// estimate path, and hands the keys back. On a runtime with a working `getBytesInUse` no dump
// happens at all and the pass re-reads the real usage every pass, so the estimate never decides
// anything there.
{
  const REAL_BODY = 'x'.repeat(100_000);
  // No `getBytesInUse`: the estimate branch, where `freedBytes` is what decides when to stop.
  const { store } = useArea({ withBytesApi: false, bytesPerBody: 100_000 });
  const rows = [];
  // 500 phantom claims, oldest first so the read tier reaches them before the real bodies.
  for (let i = 0; i < 500; i += 1) {
    rows.push(row(`phantom_${i}`, {
      publishedAt: 1_000_000 + i,
      bodyKey: '150000:150000:deadbeef',
    }));
  }
  // 1 800 real bodies × 100 000 = 180 MB, past the 168 MB target.
  for (let i = 0; i < 1800; i += 1) {
    const id = `real_${i}`;
    rows.push(row(id, { publishedAt: 2_000_000 + i, bodyKey: `${REAL_BODY.length}:${REAL_BODY.length}:x` }));
    store.set(`${BODY_KEY_PREFIX}${id}`, REAL_BODY);
  }
  const realBefore = bodyCount(store);
  const removed = await storage.trimBodyStorage(rows);
  const realAfter = bodyCount(store);

  // The reported count must match what was actually freed — not the number of keys the pass
  // *named*. Before the fix this was 230 named against 0 freed.
  assert.equal(
    removed,
    realBefore - realAfter,
    `the reported count matches the real removals (reported ${removed}, freed ${realBefore - realAfter})`
  );
  assert.ok(realAfter < realBefore, 'the pass made real progress instead of stopping on phantom bytes');
  // The phantom rows must not survive as claims: their bodies never existed, so nothing may keep
  // advertising them.
  assert.equal(
    rows.filter((r) => r.bodyKey && !store.has(`${BODY_KEY_PREFIX}${r.id}`)).length,
    0,
    'no phantom claim is left behind in memory'
  );
  assert.equal(danglingClaims(store).length, 0, 'nor on disk');
}

// 4b. The healthy path is untouched: 300 rows × 180 MB, the read tier yields 50 and every surviving
// claim is real.
{
  const BODY = 'x'.repeat(600_000);
  const { store } = useArea({ withBytesApi: false, bytesPerBody: 600_000 });
  const rows = [];
  for (let i = 0; i < 300; i += 1) {
    const id = `h_${i}`;
    rows.push(row(id, { publishedAt: 1_000_000 + i, bodyKey: `${BODY.length}:${BODY.length}:x` }));
    store.set(`${BODY_KEY_PREFIX}${id}`, BODY);
  }
  const removed = await storage.trimBodyStorage(rows);
  assert.equal(removed, 50, 'the read tier still yields exactly 50 bodies');
  assert.equal(rows.filter((r) => r.bodyKey).length, 250, '250 rows still claim a body');
  assert.equal(
    rows.filter((r) => r.bodyKey && !store.has(`${BODY_KEY_PREFIX}${r.id}`)).length,
    0,
    'and not one of those claims is phantom'
  );
  assert.equal(bodyCount(store), 250, 'the store holds exactly the 250 bodies still claimed');
}

/* ============ 5. The two in-flight fixes from the same round ============================= */

// 5a. A budget eviction is only *recorded* once the rewrite that clears the claims has landed.
//
// Recording it up front meant a rejected `set` — quota is exactly when that happens — left the ids
// in `evictedBodyIds` although nothing had been deleted: the rows still claimed their bodies and
// every body was still on disk. The next save's `reconcileBodyKeys()` then took its fast path and
// stripped the fingerprints of perfectly intact bodies, which the merge reads as "body evicted".
// Measured before the fix: one rejected rewrite, 0 bodies removed, 200 live claims lost.
{
  const { store } = useArea({ bytesPerBody: 100_000 });
  const rows = [];
  for (let i = 0; i < 200; i += 1) {
    const id = `p_${i}`;
    rows.push(row(id, { publishedAt: 1_700_000_000_000 - i, bodyKey: '1000:1000:x' }));
    store.set(`${BODY_KEY_PREFIX}${id}`, 'x'.repeat(1000));
  }
  // The trim's own claim-clearing write is the first `set` after this point; make it fail.
  const area = globalThis.chrome.storage.local;
  const realSet = area.set;
  let failNext = true;
  area.set = async (obj) => {
    if (failNext) {
      failNext = false;
      throw new Error('QUOTA_BYTES quota exceeded');
    }
    return realSet(obj);
  };
  let removed = 0;
  try {
    removed = await storage.trimBodyStorage(rows);
  } finally {
    area.set = realSet;
  }
  assert.equal(removed, 0, 'a rejected rewrite removes nothing');
  // The in-memory claims are restored, so this caller's own next save does not look like it had
  // evicted them.
  assert.equal(rows.filter((r) => r.bodyKey).length, 200, 'every claim is still on the caller array');
  assert.equal(bodyCount(store), 200, 'and every body is still on disk');
  assert.equal(danglingClaims(store).length, 0, 'nothing on disk was left claiming a missing body');

  // The next save must not strip those live fingerprints. This is the damage the up-front
  // recording caused: `reconcileBodyKeys()` took its fast path and cleared 200 intact claims.
  await storage.saveFeedsAndArticles([FEED], rows, null, false, []);
  assert.equal(
    rows.filter((r) => r.bodyKey).length,
    200,
    'the next save keeps the 200 live fingerprints instead of reading them as evicted'
  );
  assert.equal(danglingClaims(store).length, 0, 'and the store agrees');
}

// 5b. A budget eviction *is* recorded for the refresh pipeline, and only for rows the budget pass
// actually evicted. `wasBodyEvicted()` is what keeps `refreshFeedsJob` from deciding a `304` would
// strand a body it could re-fetch — a decision that made a library past the target re-download
// 20–30 MB per round for ever.
{
  // 200 bodies × 1 MB = 200 MB, past the 168 MB target, so the pass really evicts.
  const { store } = useArea({ bytesPerBody: 1_000_000 });
  const rows = [];
  for (let i = 0; i < 200; i += 1) {
    const id = `w_${i}`;
    rows.push(row(id, { publishedAt: 1_700_000_000_000 - i, bodyKey: '1000:1000:x' }));
    store.set(`${BODY_KEY_PREFIX}${id}`, 'x'.repeat(1000));
  }
  // `publishedAt` decreases with `i`, so `w_199` is the *oldest* row and goes first.
  assert.equal(storage.wasBodyEvicted('w_199'), false, 'nothing is evicted before the pass runs');
  const removed = await storage.trimBodyStorage(rows);
  assert.ok(removed > 0, 'the pass evicted something');
  assert.equal(storage.wasBodyEvicted('w_199'), true, 'the oldest read body is recorded as budget-evicted');
  assert.equal(storage.wasBodyEvicted('w_0'), false, 'a body that survived is not recorded');
  // An id that was never stored is not "evicted" either — it was never written.
  assert.equal(storage.wasBodyEvicted('never-existed'), false);
  assert.equal(storage.wasBodyEvicted(''), false, 'and an empty id is not a question worth answering');
}

// 5c. The two exported constants are the same ones the budget pass uses, so `background.js` cannot
// drift from the storage layer's definition of "over budget".
{
  assert.equal(typeof storage.STORAGE_BUDGET_BYTES, 'number');
  assert.equal(typeof storage.STORAGE_TARGET_RATIO, 'number');
  assert.equal(storage.STORAGE_BUDGET_BYTES, 200 * 1024 * 1024, 'the budget is 200 MB');
  assert.equal(storage.STORAGE_TARGET_RATIO, 0.8, 'and the target is 80% of it');
  assert.equal(
    Math.floor(storage.STORAGE_BUDGET_BYTES * storage.STORAGE_TARGET_RATIO),
    160 * 1024 * 1024,
    'which is the 160 MB the budget pass trims back to'
  );
}

console.log('review-fourteen-storage: all assertions passed');
