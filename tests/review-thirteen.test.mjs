/**
 * Regressions for the thirteenth review round — the rule engine, the storage layer and the build
 * script.
 *
 * The round's other halves live in their own suites, next to the modules they cover:
 * `review-thirteen-parser` (parser / OPML / URL / tab sniffer), `review-thirteen-sanitizer`
 * (sanitiser / charset / DOM shim), `review-thirteen-ui.dom` (reader / popup / CSS) and
 * `review-thirteen-worker` (the service worker against a mocked `chrome`).
 *
 * Every case below is a defect that shipped in 1.2.0, asserted in both directions — the broken
 * input is refused or fixed *and* the legitimate neighbour still works — because a guard that
 * fixes one by breaking the other is how the ReDoS rounds went wrong five times in a row.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const {
  compileFilterRules,
  ruleMatchesArticle,
  isArticleHidden,
  BUILTIN_FILTER_RULES,
} = await import('../src/lib/filters.js');

const compileOne = (pattern) => compileFilterRules(
  [{ id: 'r', pattern, field: 'title', action: 'hide', enabled: true }],
  null,
  { cache: false }
);
const isRegex = (pattern) => {
  const compiled = compileOne(pattern);
  return compiled.all.length === 1 && compiled.all[0].matcher.type === 'regex' && compiled.problems.length === 0;
};
const isUnsafe = (pattern) => {
  const compiled = compileOne(pattern);
  return compiled.problems.length === 1
    && compiled.problems[0].reason === 'unsafe'
    && compiled.problems[0].applied === 'literal';
};
const article = (title) => ({ id: title, feedId: 'f1', title, excerpt: '', author: '', read: false, starred: false });

/* ============ 1. ReDoS guard: three or more repeats that share one run =================== */

// Each of these compiled as a real regex in 1.2.0 and ran for seconds on a 512-character title
// (the parser's cap) that the *feed* chooses. The measured backstop could not see them: its
// haystacks contain no `x`, `,` or `-`, and when it did see one (`(?:.*\d){3}z`) it took 9.4 s to
// reach its verdict — the freeze had already happened inside the guard.
const BOMBS = [
  '/.*x.*x.*xz/',                    // 14.5 s on 512 `x`s — literal gaps the wildcards consume
  '/(?:.+,){3}z/i',                  // 2.3 s on 512 commas — a required tail its own `.+` eats
  '/(?:.+x){8}z/',
  '/(?:.*,){8}z/',
  '/(?:.+-){10}z/',
  '/(?:.+?x){8}z/',
  '/(?:.*\\d){3}z/i',                // the probe's own 9.4 s case
  `/${'a?'.repeat(30)}z/`,           // 2^30 — `?` was invisible to every structural test
  '/[a-z]+x[A-Z]+x[a-z]+z/i',        // 2.4 s — letter ranges compared case-sensitively
  '/\\p{L}+x\\p{L}+x\\p{L}+z/u',     // only valid with `u`, so the probe could not compile it
  '/(?=.*x.*y.*z)q/',                // inside one lookaround
  '/.*foo.*bar.*baz/',               // the same shape with word gaps
  // The non-capturing spelling of the split shapes: `firstAtomRanges` read `?` as the body's
  // first character, which overlaps nothing, so these skipped the test their capturing twins fail.
  '/(?:a+){2}z/',
  '/(?:.+,){2}z/',
];
for (const pattern of BOMBS) {
  const started = performance.now();
  assert.ok(isUnsafe(pattern), `${pattern} must be refused`);
  const elapsed = performance.now() - started;
  assert.ok(elapsed < 1000, `${pattern} must be refused by structure, not by measuring it (took ${elapsed.toFixed(0)} ms)`);
}

// One shape that does not return at all, run in a child process so a regression fails the suite
// instead of hanging it.
{
  const script = `
    const { compileFilterRules } = await import(${JSON.stringify(path.join(ROOT, 'src/lib/filters.js'))});
    const compiled = compileFilterRules(
      [{ id: 'r', pattern: ${JSON.stringify('/(?:.*\\d){4}z/i')}, field: 'title', action: 'hide', enabled: true }],
      null,
      { cache: false }
    );
    console.log(compiled.problems[0]?.reason);
  `;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], { timeout: 15000, encoding: 'utf8' });
  assert.equal(child.status, 0, `/(?:.*\\d){4}z/i must be refused promptly (signal: ${child.signal})`);
  assert.equal(child.stdout.trim(), 'unsafe');
}

// The legitimate neighbours. Two repeats that share a run are quadratic, which the pair test has
// always accepted for bounded shapes; a gap the runs *cannot* consume keeps them apart however
// many repeats there are.
const LEGIT = [
  '/a.*b.*c/',
  '/\\s*#\\s*\\d+/',
  '/(\\d+\\.){3}\\d+/',
  '/(\\w+\\s+){2}/',
  '/(a+b){2}/',
  '/(ab){2}/',
  '/(foo|bar)+baz/',
  '/\\d{4}-\\d{2}-\\d{2}/',
  '/\\w+@\\w+\\.\\w+/',
  '/\\d{1,2}:\\d{2}(:\\d{2})?/',
  '/.{0,4}.{0,4}x/',
  '/\\w+\\s+\\w+\\s+\\w+/',
  '/[a-z]+x[A-Z]+z/',
  '/(?=.*x)(?=.*y).*z/',              // separate lookarounds are assertions; they do not multiply
  '/[^,]+,[^,]+/',                   // a negated class is its complement, not "everything"
  '/\\S+\\s+\\S+\\s+\\S+/',           // the "three words" rule 1.2.0 downgraded to a dead literal
  '/\\bword\\b/',
  '/sponsored/',
];
for (const pattern of LEGIT) {
  assert.ok(isRegex(pattern), `${pattern} must stay a regex`);
}
assert.equal(
  ruleMatchesArticle(article('first second third'), compileOne('/\\S+\\s+\\S+\\s+\\S+/').all[0]),
  true,
  'and the pattern that used to be downgraded actually matches'
);
assert.equal(
  isUnsafe('/\\w+\\s*\\w+\\s*\\w+/'),
  true,
  'three word runs separated by *optional* spaces are the bomb the pair test already refused'
);

// The shipped pack is the guard's standing acceptance test: all five rules still compile to
// regexes, and none is longer than the 200-character rule cap (a longer one is truncated the
// moment a user saves it unchanged).
{
  const pack = compileFilterRules([], {});
  assert.deepEqual(pack.problems, [], 'the built-in pack compiles without a problem');
  for (const rule of BUILTIN_FILTER_RULES) {
    assert.ok(rule.pattern.length <= 200, `${rule.id} fits the rule cap (${rule.pattern.length})`);
  }
}

/* ============ 2. The shipped "ads & sponsored" rule hid ordinary headlines ================ */

// `\[ads?|adv|advert(?:isement)?|paid|promoted|promo|sponsored\]` never opened a group, so five
// bare words sat at the top level of a *hide* rule that is on by default: a fresh install hid
// every headline containing "adv", "paid", "promoted" or "promo".
{
  const pack = compileFilterRules([], {});
  const KEEP = [
    'Advanced TypeScript patterns', 'The decline of advertising', 'Advice for new contributors',
    'Advantages of the new scheduler', 'Adventure games are back', 'Advertisement of the year',
    'Unpaid internships and the law', 'Prepaid cards explained', 'Promote your open-source project',
    'Promoted to principal engineer', 'How sponsored content changed media', 'TV ads are getting cheaper',
    '互联网广告的衰落',
  ];
  for (const title of KEEP) {
    assert.equal(isArticleHidden(article(title), pack), false, `the pack must keep "${title}"`);
  }
  const HIDE = [
    '[AD] 促销信息', '[Promoted] Build faster', '[Sponsored] Weekly picks', '[adv] x', '[advert] y',
    '[advertisement] z', '[advertising] w', '[paid] v', '[promo] u', 'Sponsored: build faster',
    'Sponsored post — why we love X', 'Paid post: our new app', 'The advertorial playbook', '【广告】三招提升效率',
  ];
  for (const title of HIDE) {
    assert.equal(isArticleHidden(article(title), pack), true, `the pack must hide "${title}"`);
  }
}

/* ============ 3. An empty regex literal is reported, not silently dead ==================== */

{
  for (const pattern of ['//', '//i']) {
    const compiled = compileOne(pattern);
    assert.equal(compiled.problems[0]?.reason, 'syntax', `${pattern} is a syntax problem`);
    assert.equal(compiled.problems[0]?.applied, 'literal');
  }
  const slash = compileOne('/');
  assert.equal(slash.problems.length, 0, 'a lone slash is a keyword');
  assert.equal(slash.all[0].matcher.type, 'substring');
  assert.ok(isRegex('/a/'), 'an ordinary regex is unaffected');
}

/* ============ 4. Storage: a body this save wrote must survive that save's budget pass ===== */

// `buildPayload()` recorded the fingerprint on the row it wrote, not on the object
// `payloadFor()` snapshots, so the caller's array never learned which bodies the save had
// written. The budget pass then rewrote `articles` from that array — stripping the fresh
// fingerprints from disk — and the trailing orphan sweep deleted the bodies it had just stored,
// in the same call. A row without a `bodyKey` also makes the refresh treat its feed as bodyless,
// which disables conditional requests.
const store = new Map();
const ops = [];
const mock = {
  bytesPerBody: 0,
  baseBytes: 0,
  keysRead: [],
  failSetOnCall: 0,
  failRemoveOnCall: 0,
  setCalls: 0,
  removeCalls: 0,
};
globalThis.chrome = {
  runtime: { id: 'test' },
  storage: {
    local: {
      async get(keys) {
        if (keys === null || keys === undefined) {
          ops.push('dump');
          return Object.fromEntries(store);
        }
        const list = Array.isArray(keys) ? keys : [keys];
        mock.keysRead.push(...list);
        const out = {};
        for (const k of list) if (store.has(k)) out[k] = store.get(k);
        return out;
      },
      async set(obj) {
        mock.setCalls += 1;
        if (mock.failSetOnCall && mock.setCalls === mock.failSetOnCall) {
          ops.push(`set-fail ${Object.keys(obj).join(',')}`);
          throw new Error('Extension context invalidated');
        }
        ops.push(`set ${Object.keys(obj).join(',')}`);
        for (const [k, v] of Object.entries(obj)) store.set(k, v);
      },
      async remove(keys) {
        const list = Array.isArray(keys) ? keys : [keys];
        mock.removeCalls += 1;
        if (mock.failRemoveOnCall && mock.removeCalls === mock.failRemoveOnCall) {
          ops.push('remove-fail');
          throw new Error('Extension context invalidated');
        }
        ops.push(`remove ${list.length}`);
        for (const k of list) store.delete(k);
      },
      async getKeys() { return [...store.keys()]; },
      // Charges `bytesPerBody` per stored body, so a test can put the store over the 160 MB
      // target without allocating one.
      async getBytesInUse() {
        const bodies = [...store.keys()].filter((k) => k.startsWith('body:')).length;
        return mock.baseBytes + bodies * mock.bytesPerBody;
      },
    },
    onChanged: { addListener() {} },
  },
  action: {
    setBadgeText: async () => {},
    setBadgeBackgroundColor: async () => {},
    setBadgeTextColor: async () => {},
  },
};
const storage = await import('../src/lib/storage.js');

const FEED = { id: 'f1', url: 'https://a.test/rss', title: 'A' };
function seedOverBudget() {
  store.clear();
  ops.length = 0;
  mock.keysRead = [];
  mock.failSetOnCall = 0;
  mock.failRemoveOnCall = 0;
  mock.setCalls = 0;
  mock.removeCalls = 0;
  // 61 bodies × 3 MB = 183 MB: over the 160 MB target, and dropping the read tier brings it back
  // under, so the pass stops before it reaches the unread rows.
  mock.bytesPerBody = 3e6;
  mock.baseBytes = 1e6;
  const now = Date.now();
  const articles = [];
  for (let i = 0; i < 60; i += 1) {
    const id = `art_old${i}`;
    articles.push({
      id, feedId: 'f1', title: `old ${i}`, link: '', excerpt: 'e', author: '',
      publishedAt: now - (100 - i) * 1000, read: true, starred: false, bodyKey: '10:10:deadbeef',
    });
    store.set(`body:${id}`, '<p>old body</p>');
  }
  const fresh = {
    id: 'art_fresh', feedId: 'f1', title: 'fresh', link: '', excerpt: 'fresh excerpt', author: '',
    publishedAt: now, read: false, starred: false,
  };
  articles.push(fresh);
  return { articles, fresh };
}

{
  const { articles, fresh } = seedOverBudget();
  await storage.saveFeedsAndArticles([FEED], articles, { art_fresh: '<p>fresh body</p>' }, true, []);
  const onDisk = store.get('articles').find((a) => a.id === 'art_fresh');
  assert.equal(store.has('body:art_fresh'), true, 'the body this save wrote is still stored');
  assert.ok(onDisk?.bodyKey, 'and the stored row claims it');
  assert.ok(fresh.bodyKey, "the caller's row learns the fingerprint too");
  assert.equal(
    [...store.keys()].filter((k) => k.startsWith('body:')).length,
    11,
    'ten read bodies were evicted, the new one was not'
  );
  assert.equal(ops.includes('dump'), false, 'a runtime with getKeys() never dumps the store');
}

// The other direction: a body the per-save budget refuses must leave no fingerprint behind, in
// the caller's array or on disk, and its stale body is swept.
{
  store.clear();
  ops.length = 0;
  mock.bytesPerBody = 0;
  mock.baseBytes = 0;
  const now = Date.now();
  // 30 × 150 000 characters (the per-body cap) against a 4 M per-save budget: the oldest are
  // skipped.
  const big = '<p>' + 'x'.repeat(149_993) + '</p>';
  assert.equal(big.length, 150_000);
  const articles = [];
  const bodies = {};
  // 30 × 150 000 = 4.5 M characters against a 4 M per-save budget: the ten oldest are skipped.
  for (let i = 0; i < 30; i += 1) {
    const id = `art_${String(i).padStart(2, '0')}`;
    articles.push({
      id, feedId: 'f1', title: `t${i}`, link: '', excerpt: 'e', author: '',
      publishedAt: now - i * 1000, read: false, starred: false, bodyKey: '10:10:stale',
    });
    store.set(`body:${id}`, '<p>stale body</p>');
    bodies[id] = big;
  }
  await storage.saveFeedsAndArticles([FEED], articles, bodies, true, []);
  const skipped = articles.filter((a) => !a.bodyKey);
  assert.ok(skipped.length >= 1 && skipped.length <= 12, `the tail is refused (${skipped.length} rows)`);
  for (const row of skipped) {
    const onDisk = store.get('articles').find((a) => a.id === row.id);
    assert.equal(onDisk.bodyKey, undefined, `${row.id} claims nothing on disk`);
    assert.equal(store.has(`body:${row.id}`), false, `and its stale body is swept`);
  }
  const kept = articles.filter((a) => a.bodyKey);
  assert.ok(kept.length >= 18, 'the newest bodies are kept');
  for (const row of kept) {
    assert.equal(store.get(`body:${row.id}`), big, `${row.id} has the body that was written`);
  }
}

/* ============ 5. Storage: the budget pass clears the claim before it deletes the body ====== */

// Removing first and persisting the cleared fingerprints at the very end left a window in which
// a killed worker — or a `set` that rejects for a reason other than quota — left rows on disk
// claiming bodies that were gone. The merge reads a matching fingerprint as "cached", so those
// articles showed their excerpt for good, and on the runtimes without `getKeys()` nothing ever
// repaired it.
{
  const { articles } = seedOverBudget();
  // The save's own write is call 1; the budget pass's write-back is call 2.
  mock.failSetOnCall = 2;
  await storage.saveFeedsAndArticles([FEED], articles, { art_fresh: '<p>fresh body</p>' }, true, []);
  const onDisk = store.get('articles');
  const claiming = onDisk.filter((a) => a.bodyKey);
  assert.ok(claiming.length > 0, 'rows still claim their bodies');
  for (const row of claiming) {
    assert.equal(store.has(`body:${row.id}`), true, `${row.id} claims a body that exists`);
  }
}
{
  const { articles } = seedOverBudget();
  // Same, with the *removal* failing after the claims were cleared: an unclaimed body is an
  // orphan the next sweep reclaims, never a row pointing at nothing. (`prune: false` so the
  // trailing orphan sweep of this very save does not reclaim it before the assertion.)
  mock.failRemoveOnCall = 1;
  await storage.saveFeedsAndArticles([FEED], articles, { art_fresh: '<p>fresh body</p>' }, false, []);
  const onDisk = store.get('articles');
  for (const row of onDisk) {
    if (row.bodyKey) assert.equal(store.has(`body:${row.id}`), true, `${row.id} claims a body that exists`);
  }
  assert.equal(
    store.has('body:art_old0'),
    true,
    'the body whose removal failed is still there, now unclaimed'
  );
}

/* ============ 6. Storage: an unreadable retention limit falls back to the default ========== */

// `Number(null)`, `Number('')`, `Number(false)` and `Number([])` are all 0 — finite, so they
// passed the range guard and were clamped to the *minimum* retention: the most destructive legal
// value, applied immediately and with tombstones. An unparsable value already fell back to the
// default; so did the empty ones, in the wrong direction.
{
  const { DEFAULT_MAX_ARTICLES_PER_FEED } = storage;
  for (const raw of [null, undefined, '', '   ', false, true, [], {}, 'lots', NaN]) {
    assert.equal(
      storage.sanitizeSettings({ maxArticlesPerFeed: raw }).maxArticlesPerFeed,
      DEFAULT_MAX_ARTICLES_PER_FEED,
      `${JSON.stringify(raw)} falls back to the shipped default`
    );
  }
  assert.equal(storage.sanitizeSettings({}).maxArticlesPerFeed, DEFAULT_MAX_ARTICLES_PER_FEED);
  assert.equal(storage.sanitizeSettings({ maxArticlesPerFeed: 10 }).maxArticlesPerFeed, 20, 'a real low value still clamps');
  assert.equal(storage.sanitizeSettings({ maxArticlesPerFeed: 500 }).maxArticlesPerFeed, 200, 'and a real high one');
  assert.equal(storage.sanitizeSettings({ maxArticlesPerFeed: '80' }).maxArticlesPerFeed, 80, 'a numeric string is a value');
  assert.equal(storage.sanitizeSettings({ maxArticlesPerFeed: 80.4 }).maxArticlesPerFeed, 80);
}

/* ============ 7. Storage: the UI pages do not read the tombstone map ====================== */

{
  store.clear();
  mock.keysRead = [];
  store.set('feeds', [FEED]);
  store.set('articles', []);
  store.set('articleGraves', { art_gone: 'f1' });
  const without = await storage.getStorageState({ graves: false });
  assert.deepEqual(without.articleGraves, {});
  assert.equal(mock.keysRead.includes('articleGraves'), false, 'the key is not even requested');
  const withGraves = await storage.getStorageState();
  assert.deepEqual(withGraves.articleGraves, { art_gone: 'f1' }, 'the worker still gets the map');
  assert.equal(mock.keysRead.includes('articleGraves'), true);
}

/* ============ 8. Storage: subscription text fields are bounded ============================ */

{
  assert.equal(storage.clampFeedText('short', 512), 'short');
  const long = 'x'.repeat(5000);
  assert.equal(storage.clampFeedText(long, 512).length, 512);
  assert.ok(storage.clampFeedText(long, 512).endsWith('…'));
  const emoji = '😀'.repeat(400);
  const clamped = storage.clampFeedText(emoji, 512);
  assert.equal(clamped.length <= 512, true);
  assert.equal(/[\uD800-\uDBFF]$/.test(clamped.slice(0, -1)), false, 'a surrogate pair is never split');

  store.clear();
  store.set('feeds', [{ ...FEED, title: 'T'.repeat(5000), folder: 'F'.repeat(5000) }]);
  store.set('articles', []);
  const state = await storage.getStorageState();
  assert.equal(state.feeds[0].title.length, 512, 'a store that already holds an over-long title heals on read');
  assert.equal(state.feeds[0].folder.length, 256);
}

/* ============ 9. Build: a file is not an output directory, and --version needs a value ==== */

{
  const { buildAll, parseVersionArg } = await import('../scripts/build.mjs');
  const readme = path.join(ROOT, 'README.md');
  assert.throws(() => buildAll('1.2.3', readme), /is a file/, 'a file is refused');
  assert.equal(fs.existsSync(readme), true, 'and it is still there');
  const sibling = path.join(ROOT, 'build-output-should-not-exist');
  assert.throws(() => buildAll('1.2.3', sibling), /only .* may be wiped/, 'a new directory in the repo root is refused');
  assert.equal(fs.existsSync(sibling), false, 'and is not created');
  assert.throws(() => buildAll('1.2.3', path.join(ROOT, 'src')), /refusing to build into/, 'the source tree is still refused');
  assert.throws(() => parseVersionArg(['--version']), /needs a value/, 'a bare --version says what is missing');
  assert.equal(parseVersionArg(['--version', '1.2.3']), '1.2.3', 'and a valued one still works');
  assert.equal(parseVersionArg(['--version=1.2.3']), '1.2.3');
}

console.log('REVIEW THIRTEEN PASSED: the chain test refuses three repeats that share one run (literal gaps, a required tail its own repeat eats, `?` chains, case-folded ranges, \\p{…} under `u`, inside a lookaround) in milliseconds instead of measuring them, the non-capturing spelling of a split shape no longer skips the split test, negated escapes and classes are complements, the "three words" rule is a regex again, the shipped ads rule keeps ordinary headlines and every built-in fits the rule cap, an empty regex literal is reported, a body written by a save survives that save\'s budget pass and a refused one leaves no fingerprint, the budget pass clears a claim before it deletes the body, an unreadable retention limit falls back to the default, the UI pages skip the tombstone map, subscription text fields are bounded, and the build script refuses a file or a stray repo-root directory and explains a bare --version.');
