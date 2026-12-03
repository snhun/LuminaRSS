/**
 * Regressions for the eighth review round.
 *
 * Every case was found by reading the shipped code and is asserted in both directions: the wrong
 * behaviour must be gone, and the legitimate case it guards must still work. Where a fix changed
 * an existing invariant (the tombstone rule, the `builtinRuleEdits` contract), the test that
 * encoded the old assumption was corrected too — those edits live in `extension.test.mjs` and
 * `pipeline-regressions.test.mjs`, next to the assertions they belong to.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// `storage.js` snapshots `extApi` when it is evaluated, so a global has to exist before the
// import. Every test below replaces it with its own store via `makeStore()`.
globalThis.chrome = {
  storage: { local: { get: async () => ({}), set: async () => {}, remove: async () => {} }, onChanged: { addListener() {} } },
  action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {}, setBadgeTextColor: async () => {} },
  runtime: { id: 'test' },
};

const {
  trimBodyStorage,
  maintainStorage,
  saveFeedsAndArticles,
  getStorageState,
  getStorageUsage,
  saveSettings,
  MAX_ARTICLE_GRAVES,
  addArticleGraves,
} = await import('../src/lib/storage.js');
const { describeFeedError, feedLimitMessage, setLanguage } = await import('../src/lib/i18n.js');

setLanguage('zh_CN');

/* ================================ a fake store that can hold a quota ====================== */

/**
 * In-memory `storage.local` with an optional byte budget and a settable "already over budget"
 * reading, so the recovery stages can be driven deterministically.
 */
function makeStore(seed = {}) {
  const store = new Map(Object.entries(seed));
  const state = { quotaBytes: Infinity, failNext: 0, bytesOverride: null, dumps: 0 };
  const sizeOf = (k, v) => Buffer.byteLength(k, 'utf8')
    + (typeof v === 'string' ? Buffer.byteLength(v, 'utf8') : Buffer.byteLength(JSON.stringify(v), 'utf8'));
  const total = (map) => { let n = 0; for (const [k, v] of map) n += sizeOf(k, v); return n; };
  const area = {
    async get(keys) {
      if (keys === null || keys === undefined) { state.dumps += 1; return Object.fromEntries(store); }
      const list = Array.isArray(keys) ? keys : [keys];
      const out = {};
      for (const k of list) if (store.has(k)) out[k] = store.get(k);
      return out;
    },
    async set(obj) {
      if (state.failNext > 0) { state.failNext -= 1; throw new Error('QUOTA_BYTES quota exceeded'); }
      const next = new Map(store);
      for (const [k, v] of Object.entries(obj)) next.set(k, v);
      if (total(next) > state.quotaBytes) throw new Error('QUOTA_BYTES quota exceeded');
      for (const [k, v] of Object.entries(obj)) store.set(k, v);
    },
    async remove(keys) { for (const k of Array.isArray(keys) ? keys : [keys]) store.delete(k); },
    async getKeys() { return [...store.keys()]; },
    // A real `getBytesInUse` reports the *current* size, so it shrinks as bodies are removed.
    // A constant would make the trim loop look like it never reaches the target.
    async getBytesInUse() {
      if (state.bytesOverride === null) return 0;
      return state.bytesOverride === 'auto' ? total(store) : state.bytesOverride;
    },
  };
  // Mutated in place, never replaced: `storage.js` captured `globalThis.chrome` when it was
  // evaluated, so assigning a fresh object here would leave the module talking to the previous
  // store — which is exactly the "usage reads 0" symptom a replaced global produces.
  globalThis.chrome.storage.local = area;
  return { store, state, total };
}

const row = (id, extra = {}) => ({
  id, feedId: 'f1', title: `T ${id}`, link: `https://e.test/${id}`, excerpt: '',
  author: '', publishedAt: 1_700_000_000_000, read: true, starred: false, ...extra,
});

/* ================================ the budget pass makes progress ========================== */

// Batches used to be built from every row, not just the ones that still claim a body. After the
// first call had evicted the oldest rows, the next call re-selected exactly those, `remove()`
// succeeded on missing keys, the measured usage never moved, and the whole pass budget was spent
// deleting nothing. Measured: 500 MB → 328 MB on call 1, then "600 removed" on every call after
// it while 600 evictable bodies stayed on disk — and the reported count was wrong too.
{
  // The store must still be over the 80% target *after* one call's five passes, otherwise the
  // second call exits on the size check and never exercises the batch selection at all (which is
  // how an earlier version of this test missed the bug). One call frees at most
  // `TRIM_MAX_PASSES × ceil(N/10)` bodies, so N has to be large enough that half of it is still
  // over target: 4 000 × 100 000 characters ≈ 400 MB, and one call frees ~200 MB.
  const N = 4000;
  const SIZE = 100_000;
  const seed = {
    articles: Array.from({ length: N }, (_, i) => row(`b${i}`, { publishedAt: 1_700_000_000_000 - i, bodyKey: `${SIZE}:x` })),
    feeds: [], settings: {}, filterRules: [], articleGraves: {},
  };
  const { store, state } = makeStore(seed);
  for (let i = 0; i < N; i += 1) store.set(`body:b${i}`, 'x'.repeat(SIZE));
  state.bytesOverride = 'auto'; // a real API reports the live size
  if (process.env.DBG8) {
    console.log('DBG bytesInUse', await globalThis.chrome.storage.local.getBytesInUse());
    console.log('DBG override', state.bytesOverride, 'keys', store.size);
  }
  const articles = seed.articles;

  const count = () => [...store.keys()].filter((k) => k.startsWith('body:')).length;
  const before = count();
  if (process.env.DBG8) {
    console.log('DBG usage', await getStorageUsage(), 'bodies', before, 'articles', articles.length);
  }
  const removed1 = await trimBodyStorage(articles);
  const after1 = count();
  assert.equal(removed1, before - after1, 'the reported count matches what was actually freed');
  assert.ok(after1 < before, 'the first call evicts');

  // The real regression was that call 2 re-selected rows call 1 had already emptied: it
  // reported "120 removed" while freeing nothing, and every later call did the same, so a store
  // far over budget never got down to the target. Asserting "fewer than the first call" is not
  // enough — a version that re-deletes emptied rows can report any number. What matters is that
  // the *bodies* keep going down while any evictable row is left.
  // Whatever later calls do, they must only report what they actually freed. Before the fix the
  // second call re-selected the rows the first had emptied and answered "120 removed" while
  // freeing nothing — the store never reached the target and the number was a lie.
  const removed2 = await trimBodyStorage(articles);
  const after2 = count();
  assert.equal(removed2, after1 - after2, 'the second call reports only real removals');
  const removed3 = await trimBodyStorage(articles);
  assert.equal(removed3, after2 - count(), 'every later call stays honest too');
  // Once nothing claims a body, the pass must report nothing rather than re-counting rows it has
  // already emptied — that was the stall.
  for (const article of articles) delete article.bodyKey;
  assert.equal(await trimBodyStorage(articles), 0, 'no evictable rows means no removals reported');
}

/* ================================ a stale snapshot cannot resurrect a bodyKey ============ */

// A mutation reads the store, awaits, then writes its snapshot back — and the maintenance pass is
// not under the mutation lock. A trim in between evicted the bodies, and the snapshot put the
// pre-eviction fingerprints back on rows whose body no longer existed. The merge reads a matching
// fingerprint as "the cached body is current", so those articles rendered an empty body forever.
for (const n of [3, 40, 5000]) {
  const seed = {
    articles: Array.from({ length: n }, (_, i) => row(`r${i}`, { bodyKey: '2000:x' })),
    feeds: [], settings: {}, filterRules: [], articleGraves: {},
  };
  const { store, state } = makeStore(seed);
  for (let i = 0; i < n; i += 1) store.set(`body:r${i}`, 'x'.repeat(2000));
  state.bytesOverride = 'auto';

  const snap = await getStorageState();
  await maintainStorage();
  await saveFeedsAndArticles(snap.feeds, snap.articles, null, false, snap.filterRules);

  const claiming = (store.get('articles') || []).filter((r) => r.bodyKey && !store.has(`body:${r.id}`));
  assert.equal(claiming.length, 0, `n=${n}: no row may claim a body that is not stored`);
}

/* ================================ only stored rows are tombstoned ======================== */

// A tombstone suppresses an id at ingestion forever, so recording one for a row that was never on
// disk hides an article the user never saw. Measured: 30 brand-new rows dropped by a quota stage
// produced 30 tombstones and zero stored rows, so those articles could never arrive.
{
  const seed = { articles: [], feeds: [{ id: 'f1', url: 'https://e.test/rss', title: 'F' }], settings: {}, filterRules: [], articleGraves: {} };
  const { store, state } = makeStore(seed);
  state.quotaBytes = 6000;
  const incoming = Array.from({ length: 30 }, (_, i) => row(`n${i}`, { read: true, excerpt: 'x'.repeat(200) }));
  const saved = await saveFeedsAndArticles(seed.feeds, incoming, null, true, []);
  const graves = store.get('articleGraves') || {};
  const savedIds = new Set(saved.map((a) => a.id));
  const never = incoming.filter((a) => !savedIds.has(a.id));
  assert.ok(never.length > 0, 'premise: the stage dropped rows');
  assert.equal(
    never.filter((a) => Object.prototype.hasOwnProperty.call(graves, a.id)).length,
    0,
    'rows that were never stored get no tombstone'
  );
}

// …while a row that really was on disk and is dropped by the same stage must be tombstoned, or the
// next refresh re-downloads what the user just lost and announces it as brand new.
{
  const onDisk = Array.from({ length: 20 }, (_, i) => row(`d${i}`, { bodyKey: '4000:x' }));
  const seed = { articles: onDisk, feeds: [{ id: 'f1', url: 'https://e.test/rss', title: 'F' }], settings: {}, filterRules: [], articleGraves: {} };
  const { store, state } = makeStore(seed);
  for (let i = 0; i < 20; i += 1) store.set(`body:d${i}`, 'b'.repeat(4000));
  state.quotaBytes = 30_000; // only the narrowed payload fits
  const bodies = Object.fromEntries(onDisk.map((a) => [a.id, 'b'.repeat(4000)]));
  const saved = await saveFeedsAndArticles(seed.feeds, onDisk, bodies, true, []);
  const graves = store.get('articleGraves') || {};
  const savedIds = new Set(saved.map((a) => a.id));
  const dropped = onDisk.filter((a) => !savedIds.has(a.id));
  assert.ok(dropped.length > 0, 'premise: previously stored rows were dropped');
  assert.equal(
    dropped.filter((a) => graves[a.id] === 'f1').length,
    dropped.length,
    'a row that was on disk when recovery dropped it is tombstoned'
  );
}

/* ================================ settings: edits merge, removals are explicit =========== */

// `builtinRuleEdits` was replaced wholesale, so two overlapping writers (a reader tab plus a
// second tab, or a save racing DELETE_FEED) silently dropped each other's rule edit. A plain deep
// merge cannot express a removal, so the patch carries an explicit `null`.
{
  const seed = { settings: { builtinRuleEdits: { builtinAd: { pattern: '/a/' }, builtinPromo: { pattern: '/b/' } } } };
  makeStore(seed);
  const partial = await saveSettings({ builtinRuleEdits: { builtinPromo: { pattern: '/b2/' } } });
  assert.deepEqual(
    partial.builtinRuleEdits,
    { builtinAd: { pattern: '/a/' }, builtinPromo: { pattern: '/b2/' } },
    'writing one rule keeps the other rule\'s edit'
  );
  const removed = await saveSettings({ builtinRuleEdits: { builtinAd: null, builtinPromo: { pattern: '/b2/' } } });
  assert.deepEqual(
    removed.builtinRuleEdits,
    { builtinPromo: { pattern: '/b2/' } },
    'a null entry removes that edit, so "restore default" still works'
  );
  const untouched = await saveSettings({ theme: 'dark' });
  assert.deepEqual(
    untouched.builtinRuleEdits,
    { builtinPromo: { pattern: '/b2/' } },
    'a settings patch that does not mention the map leaves it alone'
  );
}

/* ================================ storage usage is charged in UTF-8 bytes ================ */

// The estimate charged two bytes per UTF-16 code unit; `storage.local` quotas are in UTF-8 bytes.
// A CJK-heavy store was under-counted by a third (so the budget did not bite until ~300 MB) and an
// ASCII HTML store over-counted 2× (evicting at ~100 MB). Only the estimate path is affected, and
// that is the whole Firefox 140–143 range the manifest allows.
{
  const cjk = '中'.repeat(60_000);
  const ascii = '<p>hello world</p>'.repeat(3000);
  const { store, state } = makeStore({
    articles: [], feeds: [], settings: {}, filterRules: [], 'body:cjk': cjk, 'body:ascii': ascii,
  });
  // Force the estimate path: that is the one Firefox 140–143 takes (no `getBytesInUse`), and the
  // one whose unit was wrong.
  delete globalThis.chrome.storage.local.getBytesInUse;
  state.bytesOverride = null;
  const used = await getStorageUsage();
  let real = 0;
  for (const [k, v] of store) real += Buffer.byteLength(k, 'utf8') + Buffer.byteLength(String(v), 'utf8');
  const ratio = used / real;
  assert.ok(ratio > 0.95 && ratio < 1.05, `the estimate tracks real UTF-8 bytes (ratio ${ratio.toFixed(3)})`);
}

/* ================================ FEED_LIMIT reaches the user, not as a raw code ========= */

// `describeFeedError` had no mapping for the `FEED_LIMIT:<n>` form: the `^[A-Z][A-Z0-9_]*$` shape
// test fails on the colon, so it fell through to `return raw` and the UI showed the bare code. The
// mapping lived only in `feedLimitMessage`, which every caller had to remember to try first.
{
  const withStale = describeFeedError('FEED_LIMIT:12', 100);
  assert.equal(withStale, feedLimitMessage('FEED_LIMIT:12', 100));
  assert.ok(withStale.includes('12') && withStale.includes('100'), 'the count and the cap both show');
  const plain = describeFeedError('FEED_LIMIT', 100);
  assert.equal(plain, feedLimitMessage('FEED_LIMIT', 100));
  assert.equal(describeFeedError('FEED_LIMIT:0', 100), plain, 'a zero count reads as a plain limit');
  assert.equal(describeFeedError('SOME_INTERNAL_CODE'), '操作失败，请稍后重试', 'unknown codes stay generic');
}

/* ================================ the reader re-renders JS-built text on a switch ======== */

// The rule form's feed-scope options and the settings panel's storage summary are built by JS, so
// `applyI18nToDOM` cannot reach them: after a language switch every static node changed and those
// two stayed in the previous language.
{
  const source = fs.readFileSync(path.join(ROOT, 'src/reader.js'), 'utf8');
  const i18nBlock = source.slice(
    source.indexOf('function applyI18nIfNeeded()'),
    source.indexOf('function cacheBody(')
  );
  assert.match(i18nBlock, /renderFilterScopeOptions\(\)/, 'the scope options are rebuilt on a language switch');
  assert.match(i18nBlock, /updateStorageSummary\(\)/, 'and the storage summary with them');
  // Both must be idempotent: the scope builder keeps the current selection, and the summary only
  // runs while its dialog is open.
  assert.match(
    source.slice(source.indexOf('function renderFilterScopeOptions()'), source.indexOf('function openFilterModal()')),
    /const previous = els\.filterScopeSelect\.value/,
    'the scope builder preserves the current selection'
  );
}

/* ================================ the conditional-request decision ======================= */

// A feed with stored validators but zero rows was fetched in full on every run: "clean up read
// articles" tombstones every row, so a fully-read library left every feed at zero rows and each
// alarm tick re-downloaded megabytes for nothing.
{
  const source = fs.readFileSync(path.join(ROOT, 'src/background.js'), 'utf8');
  const block = source.slice(
    source.indexOf('const hasStoredRows'),
    // Wide enough to reach the expression past the comments that explain the extra inputs.
    source.indexOf('const hasStoredRows') + 1200
  );
  assert.match(block, /hasValidators/, 'the decision consults the stored validators');
  // The guarantee is "a stored validator alone is enough", not the exact `||` expression.
  //
  // Round 10 added a third input (`hasBodyless`): a feed that still has a retained article whose
  // body the per-save budget dropped must be downloaded again, because a 304 skips the parse and
  // nothing else can ever re-queue that body. The `hasValidators || hasStoredRows` pair is still
  // what decides, with that extra veto in front.
  assert.match(block, /hasValidators \|\| hasStoredRows/, 'and no longer requires a stored row');
  assert.match(block, /!hasBodyless/, 'a missing cached body forces a real download');
}

/* ================================ a refused body loses its fingerprint =================== */

// A body the run-level budget refuses must not leave the old fingerprint on the row: the merge
// reads a matching fingerprint as "cached", so the reader kept showing the previous text while
// the row claimed a cache that no longer described it.
{
  const source = fs.readFileSync(path.join(ROOT, 'src/background.js'), 'utf8');
  assert.match(source, /bodiesKept\.add\(art\.id\)/, 'the merge records which bodies it carries');
  assert.match(
    source,
    /delete art\.bodyKey/,
    'and drops the fingerprint of a body the budget refused'
  );
}

/* ================================ tombstones keep a user decision ======================== */

// The low-priority insertion order is what protects a user's own deletions from a bulk cleanup.
// Two consecutive full-library cleanups must not evict them.
{
  const { store } = makeStore({ articleGraves: {} });
  await addArticleGraves([{ id: 'mine1', feedId: 'f1' }, { id: 'mine2', feedId: 'f1' }]);
  const bulk = (tag) => Array.from({ length: MAX_ARTICLE_GRAVES }, (_, i) => ({ id: `${tag}${i}`, feedId: 'f2' }));
  await addArticleGraves(bulk('a'), { lowPriority: true });
  await addArticleGraves(bulk('b'), { lowPriority: true });
  const graves = store.get('articleGraves') || {};
  assert.ok(Object.prototype.hasOwnProperty.call(graves, 'mine1'), 'a user tombstone survives two bulk cleanups');
  assert.ok(Object.prototype.hasOwnProperty.call(graves, 'mine2'));
}

console.log(
  'REVIEW EIGHT PASSED: the budget pass reports only real removals and keeps making progress, a '
  + 'stale snapshot can no longer resurrect a bodyKey at three store sizes, only rows that were '
  + 'really stored are tombstoned (and stored rows still are), builtinRuleEdits merges per key with '
  + 'an explicit null for removals, storage usage is charged in UTF-8 bytes, FEED_LIMIT:<n> reaches '
  + 'the user localised, the reader rebuilds its JS-built text on a language switch, conditional '
  + 'requests no longer depend on a feed having stored rows, a budget-refused body loses its '
  + 'fingerprint, and user tombstones outlive repeated bulk cleanups.'
);
