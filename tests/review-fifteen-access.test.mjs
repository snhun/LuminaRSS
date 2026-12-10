/**
 * Regressions for the fifteenth review round — host access and the refresh schedule.
 *
 * Three defects, all of them a *gate that answers the wrong question*:
 *
 *  A1. `hasFeedAccess()` lifted `contains` off the `permissions` namespace and called it bare, so a
 *      real binding throws ("Illegal invocation" — the rule `storage.js:1827` already records for
 *      `storage.local`, and Chromium's issue 886910 for `chrome.storage.local.set`). The two
 *      catches around it then disagreed: the throw on the all-URLs query returned `true` ("access
 *      held"), while a throw on a per-feed query was skipped — and because the first one returned
 *      early, the per-feed fallback added in the fourteenth round was unreachable exactly when the
 *      binding was doing its job. A revoked grant therefore passed the refresh gate, every feed
 *      failed with "Failed to fetch", and the reader described a permission problem as a network
 *      outage: the one confusion this function exists to remove.
 *  A2. The per-feed fallback built its match pattern from `url.origin`, which keeps an explicit
 *      non-default port. A match pattern's host "cannot contain a port number" (MDN, Match
 *      patterns) and a granted host permission is stored portless, so the question was
 *      unanswerable: Chromium rejects the pattern, Gecko parses it and matches nothing. Every
 *      self-hosted reader on `:8080`/`:3000`/`:1200` (FreshRSS, Miniflux, Tiny Tiny RSS) was
 *      refused with "re-grant access" for a grant it already held.
 *  A3. `selectFeedsForRefresh()` compared `now - lastFetched < cooldownMs` without asking whether
 *      that difference was *negative*. `lastFetched` is stamped with `Date.now()`, so a clock set
 *      forward and then corrected (NTP, a manual change, a dual-boot timezone accident) left a
 *      stamp in the future, the difference went negative, and the comparison held for ever: a feed
 *      that had served its cooldown stayed "cooling" until the skew shrank below the cooldown.
 *      `stalestFirst()` ranked by the same unusable stamp, parking that feed at the tail of the
 *      queue where the run's time budget never reaches it.
 *
 * Every case is asserted in both directions — the broken shape is refused *and* the healthy
 * neighbour still behaves — because each of these gates sits on the path that is also the only
 * repair for the damage it prevents: a "revoked grant" answer that never says yes is as broken as
 * one that never says no.
 *
 * ## Why the `browser-api.js` cases are child processes
 *
 * `browser-api.js` resolves `extApi` **once, at module evaluation** (`globalThis.browser ??
 * globalThis.chrome`). A second scenario in the same process would keep talking to the first
 * scenario's mock, so each one is a separate `node` process with its own `globalThis.chrome`
 * installed before the import — the same technique `tests/review-thirteen.test.mjs` uses. The
 * `schedule.js` cases need no such treatment: it is a pure module with no captured global, so they
 * run in-process like `tests/review-fourteen-storage.test.mjs`.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const API_PATH = path.join(ROOT, 'src/lib/browser-api.js');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const ALL_URLS = '<all_urls>';

/**
 * The mock namespace, shared by every child scenario.
 *
 * `contains` is deliberately a *method* that checks `this`, because that is the property under
 * test: an engine binds these APIs, so a method lifted off the namespace throws. Modelling that
 * makes the old code fail here for the same reason it fails in a browser, instead of needing a
 * real browser binary to demonstrate.
 *
 * `refuse(origins)` is the engine's own rejection — a pattern it will not accept, or a query it
 * declines to answer. `granted` is what the user actually holds, compared against the pattern the
 * code asks about, so a pattern that can never match a grant answers `false` the way Gecko does.
 */
const PRELUDE = `
const ALL_URLS = ${JSON.stringify(ALL_URLS)};
const queries = [];
function makePermissions({ granted = [], refuse = () => false, withContains = true } = {}) {
  const permissions = { __granted: granted.slice() };
  if (withContains) {
    permissions.contains = function contains(query) {
      if (this !== permissions) throw new TypeError('Illegal invocation');
      const origins = Array.isArray(query?.origins) ? query.origins.slice() : [];
      queries.push(origins);
      if (refuse(origins)) throw new TypeError('engine refused: ' + origins.join(','));
      return origins.some((asked) => permissions.__granted.some((held) => (
        held === ALL_URLS || held === asked
      )));
    };
  }
  return permissions;
}
async function load(options) {
  const permissions = makePermissions(options);
  globalThis.chrome = { runtime: { id: 'test' }, permissions };
  const api = await import(${JSON.stringify(API_PATH)});
  return { permissions, ...api };
}
const out = (value) => console.log(JSON.stringify(value));
`;

/** Run one scenario in its own process and return its JSON verdict. */
function scenario(name, body) {
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', PRELUDE + body], {
    timeout: 20000,
    encoding: 'utf8',
  });
  assert.equal(
    child.status,
    0,
    `${name}: the scenario must not throw (signal ${child.signal}) ${(child.stderr || '').slice(0, 600)}`
  );
  const line = (child.stdout || '').trim().split('\n').filter(Boolean).pop();
  assert.ok(line, `${name}: the scenario must report a verdict`);
  return JSON.parse(line);
}

/* ================= A1. the grant question is asked of the namespace, and answered ============ */

// 1a. The common case still costs one call. `<all_urls>` held → granted, and the per-feed questions
// are not asked at all: the cheap path has to stay cheap, or every refresh pays a call per feed.
{
  const { answer, queries } = scenario('A1 granted', `
    const { hasFeedAccess } = await load({ granted: [ALL_URLS] });
    out({ answer: await hasFeedAccess([{ url: 'https://a.test/f' }, { url: 'https://b.test/f' }]), queries });
  `);
  assert.equal(answer, true, 'a held <all_urls> is still a grant');
  assert.deepEqual(queries, [[ALL_URLS]], 'the all-or-nothing question is asked once, first, and alone');
}

// 1b. Revoked: the all-URLs answer is false and no feed is granted. The gate must say so — this is
// the answer that turns "network connection failed" into "re-grant access".
{
  const { answer, queries } = scenario('A1 revoked', `
    const { hasFeedAccess } = await load({ granted: [] });
    out({ answer: await hasFeedAccess([{ url: 'https://a.test/f' }]), queries });
  `);
  assert.equal(answer, false, 'with nothing granted the refresh gate must refuse');
  assert.deepEqual(
    queries,
    [[ALL_URLS], ['https://a.test/*']],
    'and it reaches the per-feed fallback instead of returning on the first "no"'
  );
}

// 1c. Narrowed access (Chromium "On specific sites"): the all-URLs answer is false but a feed's own
// host is granted, so the refresh must run. This is the fourteenth round's behaviour, which the
// detached call had made unreachable.
{
  const { answer, queries } = scenario('A1 narrowed', `
    const { hasFeedAccess } = await load({ granted: ['https://b.test/*'] });
    out({
      answer: await hasFeedAccess([{ url: 'https://a.test/f' }, { url: 'https://b.test/f' }]),
      queries,
    });
  `);
  assert.equal(answer, true, 'a partially granted install still refreshes the feeds it may fetch');
  assert.deepEqual(
    queries,
    [[ALL_URLS], ['https://a.test/*'], ['https://b.test/*']],
    'the ungranted feed is asked about first, then the granted one'
  );
}

// 1d. The engine throws on the all-URLs query (a refused query, or the detached-call failure the
// old code produced). The per-feed questions must still be asked — and one of them granting access
// must be enough. Before the fix this scenario returned `true` *without asking anything*, which is
// why it looked fixed and was not.
{
  const { answer, queries } = scenario('A1 all-URLs throws', `
    const { hasFeedAccess } = await load({
      granted: ['https://b.test/*'],
      refuse: (origins) => origins[0] === ALL_URLS,
    });
    out({
      answer: await hasFeedAccess([{ url: 'https://a.test/f' }, { url: 'https://b.test/f' }]),
      queries,
    });
  `);
  assert.equal(answer, true, 'a granted feed is found even when the all-or-nothing query throws');
  assert.equal(queries.length, 3, 'the fallback loop really ran after the throw');
  assert.deepEqual(queries[1], ['https://a.test/*'], 'and it asked about each feed in turn');
  assert.deepEqual(queries[2], ['https://b.test/*'], 'up to the one that answered yes');
}

// 1e. The same throw, and the fallback answers "no" for every feed: the answer is `false`, not
// `true`. A question that could not be answered is not a grant, and an install where every
// answerable question was answered "no" is the revoked-grant case.
{
  const { answer, queries } = scenario('A1 nothing granted, all-URLs throws', `
    const { hasFeedAccess } = await load({
      granted: [],
      refuse: (origins) => origins[0] === ALL_URLS,
    });
    out({ answer: await hasFeedAccess([{ url: 'https://a.test/f' }, { url: 'https://b.test/f' }]), queries });
  `);
  assert.equal(answer, false, 'an unanswered all-URLs query plus refused feeds is NOT a grant');
  assert.deepEqual(
    queries,
    [[ALL_URLS], ['https://a.test/*'], ['https://b.test/*']],
    'every feed is still asked about before the gate refuses'
  );
}

// 1f. The other direction of 1e: an engine that cannot answer *anything* must not block a refresh
// it cannot vet. The documented contract ("resolves true when the API is unavailable") is kept —
// what changed is that a single unanswered query no longer impersonates an answer.
{
  const { answer } = scenario('A1 engine refuses every query', `
    const { hasFeedAccess } = await load({ granted: [], refuse: () => true });
    out({ answer: await hasFeedAccess([{ url: 'https://a.test/f' }]) });
  `);
  assert.equal(answer, true, 'a check that cannot run never blocks the refresh');
}

// 1g. An older engine with no `permissions` API at all, and a page whose extension context is gone
// so even reading the property throws. Both are "no API to ask", so neither blocks the refresh.
{
  const withoutApi = scenario('A1 no permissions namespace', `
    const { hasFeedAccess } = await load({ withContains: false });
    out({ answer: await hasFeedAccess([{ url: 'https://a.test/f' }]), asked: queries.length });
  `);
  assert.equal(withoutApi.answer, true, 'an engine without permissions.contains is not a refusal');
  assert.equal(withoutApi.asked, 0, 'and nothing was asked');

  const throwingGetter = scenario('A1 permissions getter throws', `
    globalThis.chrome = { runtime: { id: 'test' } };
    Object.defineProperty(globalThis.chrome, 'permissions', {
      get() { throw new TypeError('Extension context invalidated'); },
    });
    const { hasFeedAccess } = await import(${JSON.stringify(API_PATH)});
    out({ answer: await hasFeedAccess([{ url: 'https://a.test/f' }]) });
  `);
  assert.equal(throwingGetter.answer, true, 'a namespace that cannot even be read is not a refusal');
}

// 1h. Nothing to fetch means nothing to grant. The per-feed loop has nothing to ask about, and
// answering `false` made `background.js:1227` return NO_HOST_ACCESS — a fresh install (or one whose
// last feed was just removed) was told to re-grant a permission it never needed, for a refresh that
// has nothing to fetch. The same holds when every row is unaskable: a non-http(s) scheme or a
// malformed URL is a row the refresh will not fetch, so it neither holds nor needs a grant.
{
  const empty = scenario('A1 zero feeds', `
    const { hasFeedAccess } = await load({ granted: [] });
    out({ answer: await hasFeedAccess([]), asked: queries.length });
  `);
  assert.equal(empty.answer, true, 'no subscriptions means no host access is needed');
  assert.equal(empty.asked, 0, 'and the question is not even asked');

  // The neighbouring shapes of "nothing to ask about" agree, so the answer cannot depend on whether
  // the caller passed a default, null, or a non-array.
  const shapes = scenario('A1 no usable feed list', `
    const { hasFeedAccess } = await load({ granted: [] });
    out({
      omitted: await hasFeedAccess(),
      nullish: await hasFeedAccess(null),
      notAnArray: await hasFeedAccess('https://a.test/f'),
    });
  `);
  assert.equal(shapes.omitted, true, 'the default argument is "nothing to ask about"');
  assert.equal(shapes.nullish, true, 'null is "nothing to ask about"');
  assert.equal(shapes.notAnArray, true, 'a non-array is "nothing to ask about"');

  // A subscription list made entirely of rows the refresh would never fetch is the same case. The
  // alternative — refusing — told a user whose only row is a malformed one to re-grant access, and
  // re-granting would not have changed the answer.
  const unaskableOnly = scenario('A1 only unaskable rows', `
    const { hasFeedAccess } = await load({ granted: [] });
    out({
      answer: await hasFeedAccess([{ url: 'not a url' }, { url: 'ftp://a.test/f' }, { url: '' }]),
      asked: queries.length,
    });
  `);
  assert.equal(unaskableOnly.answer, true, 'rows the refresh cannot fetch do not require a grant');
  assert.equal(unaskableOnly.asked, 0, 'and no pattern was built for them');
}

// 1i. A mix: one unaskable row beside one askable row whose access was revoked. The unaskable row
// must not make the check look "un-vetable" (which would answer `true` and let a refresh run with
// nothing granted), and it must not be the reason the answer is `false` either — the askable feed
// is asked about, answers no, and the gate refuses for that reason.
{
  const { answer, queries } = scenario('A1 unusable row beside a revoked one', `
    const { hasFeedAccess } = await load({ granted: [] });
    out({
      answer: await hasFeedAccess([{ url: 'not a url' }, { url: 'ftp://a.test/f' }, { url: 'https://a.test/f' }]),
      queries,
    });
  `);
  assert.equal(answer, false, 'an unaskable row does not stand in for the grant a fetchable feed lacks');
  assert.deepEqual(
    queries,
    [[ALL_URLS], ['https://a.test/*']],
    'and no match pattern was built for the rows the refresh would never fetch'
  );

  // The mirror: the same list, but the askable feed IS granted, so the unaskable rows are simply
  // irrelevant rather than fatal.
  const granted = scenario('A1 unusable row beside a granted one', `
    const { hasFeedAccess } = await load({ granted: ['https://a.test/*'] });
    out({ answer: await hasFeedAccess([{ url: 'not a url' }, { url: 'https://a.test/f' }]) });
  `);
  assert.equal(granted.answer, true, 'and an unusable row beside a granted feed does not block it');
}

/* ================= A2. the match pattern\'s host carries no port ============================ */

// 2a. A self-hosted reader on :8080, granted the only form a host permission can take. Chromium
// rejects a pattern whose host names a port, so the old code took the throw, skipped the feed, and
// ran out of the loop with `false`.
{
  const { answer, queries } = scenario('A2 non-default port (chromium)', `
    const { hasFeedAccess } = await load({
      granted: ['http://192.168.1.5/*'],
      refuse: (origins) => origins.some((o) => /^[a-z]+:\\/\\/[^/]*:\\d+\\//i.test(o)),
    });
    out({ answer: await hasFeedAccess([{ url: 'http://192.168.1.5:8080/freshrss/feed.xml' }]), queries });
  `);
  assert.equal(answer, true, 'a grant held for the host covers the feed on :8080');
  assert.deepEqual(queries[1], ['http://192.168.1.5/*'], 'the pattern asks about the host, not the port');
}

// 2b. Gecko's half of the same bug: it accepts the pattern and matches no URL, so the answer is a
// quiet `false` rather than a throw. Both engines must reach the same verdict.
{
  const { answer, queries } = scenario('A2 non-default port (gecko)', `
    const { hasFeedAccess } = await load({
      granted: ['http://192.168.1.5/*'],
      refuse: () => false,
    });
    out({ answer: await hasFeedAccess([{ url: 'http://192.168.1.5:8080/freshrss/feed.xml' }]), queries });
  `);
  assert.equal(answer, true, 'and a grant the pattern cannot match is found portless');
  assert.deepEqual(queries[1], ['http://192.168.1.5/*'], 'the pattern is portless here too');
}

// 2c. Default ports are unchanged, byte for byte — including the two spellings that carry an
// *implicit* port. `url.origin` and `protocol + hostname` agree exactly here, so the fix cannot
// quietly reword the pattern every ordinary feed is asked about.
{
  const { queries } = scenario('A2 default port unchanged', `
    const { hasFeedAccess } = await load({ granted: [] });
    await hasFeedAccess([
      { url: 'https://a.test/f' },
      { url: 'https://a.test:443/f' },
      { url: 'http://b.test:80/f' },
    ]);
    out({ queries });
  `);
  assert.deepEqual(
    queries,
    [[ALL_URLS], ['https://a.test/*'], ['https://a.test/*'], ['http://b.test/*']],
    'default and implicit default ports produce the same pattern the old code produced'
  );
}

// 2d. IPv6 literals. `URL.hostname` keeps the brackets, which is exactly the form a match pattern
// needs — so the port must be dropped without mangling the literal (a `host` or string-split fix
// would leave `[::1]:8080` or strip the brackets).
{
  const { queries, answer } = scenario('A2 IPv6', `
    const { hasFeedAccess } = await load({ granted: ['http://[::1]/*'] });
    out({
      answer: await hasFeedAccess([{ url: 'http://[::1]:8080/f' }]),
      queries,
    });
  `);
  assert.equal(answer, true, 'an IPv6 host on a port is matched by its portless pattern');
  assert.deepEqual(queries[1], ['http://[::1]/*'], 'the brackets survive and the port does not');

  const both = scenario('A2 IPv6 with and without a port', `
    const { hasFeedAccess } = await load({ granted: [] });
    await hasFeedAccess([{ url: 'http://[::1]:8080/f' }, { url: 'http://[::1]/f' }]);
    out({ queries });
  `);
  assert.deepEqual(
    both.queries,
    [[ALL_URLS], ['http://[::1]/*'], ['http://[::1]/*']],
    'with and without an explicit port, an IPv6 host asks the same portless question'
  );
}

// 2e. Non-http(s) rows still produce no pattern at all — the fourteenth round's skip, kept: those
// schemes are not fetched by the refresh path, so asking about them would spend a call per row on
// an answer that cannot change the decision.
{
  const { answer, queries } = scenario('A2 non-http(s) sources are skipped', `
    const { hasFeedAccess } = await load({ granted: ['https://ok.test/*'] });
    out({
      answer: await hasFeedAccess([
        { url: 'ftp://a.test/f' },
        { url: 'chrome-extension://abc/f' },
        { url: 'https://ok.test/f' },
      ]),
      queries,
    });
  `);
  assert.equal(answer, true, 'the http(s) neighbour is still granted');
  assert.deepEqual(queries, [[ALL_URLS], ['https://ok.test/*']], 'only the http(s) feed produced a pattern');
}

/* ============ A1/A2 signature guard: the callers\' contract did not move ==================== */

// `background.js:1227` and `tests/review-thirteen-worker.test.mjs` call these directly; a fix that
// changed an arity or a default would be a silent break at every call site.
{
  const api = await import(API_PATH);
  assert.equal(api.hasFeedAccess.length, 0, 'hasFeedAccess keeps its optional-argument arity');

  // Source-level, because the two properties above are invisible to behaviour alone: the namespace
  // must stay the receiver (a detached method throws on a real binding), and the pattern must not
  // be rebuilt from `url.origin` (which reintroduces the port). Comments are stripped first — the
  // block above *names* `url.origin` and the detached call while explaining why neither may return,
  // so a raw regex would read the explanation as the defect. Whole-line comments only: the pattern
  // itself contains `//`, and a `//`-to-end-of-line strip would cut the assertion out of the source.
  const src = read('src/lib/browser-api.js');
  const start = src.indexOf('export async function hasFeedAccess');
  const body = src
    .slice(start, src.indexOf('\n}\n', start))
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/[^\n]*$/gm, '');
  assert.ok(!/const\s+contains\s*=\s*extApi\.permissions/.test(body), 'the method is not lifted off the namespace');
  assert.match(body, /permissions\.contains\(/, 'it is called on the namespace, so `this` is the namespace');
  assert.ok(!/url\.origin/.test(body), 'the match pattern is not built from `url.origin` (that form keeps the port)');
  assert.match(body, /url\.protocol\}\/\/\$\{url\.hostname\}/, 'it is built from protocol + hostname');
}

/* ================= A3. a stamp in the future is not a recent fetch ========================== */

const schedule = await import(path.join(ROOT, 'src/lib/schedule.js'));
const { FAIL_COOLDOWN_THRESHOLD, cooldownMsFor, stalestFirst, selectFeedsForRefresh } = schedule;

assert.equal(stalestFirst.length, 1, 'stalestFirst keeps its single-argument signature');
assert.equal(selectFeedsForRefresh.length, 2, 'selectFeedsForRefresh keeps its options object');
assert.equal(cooldownMsFor.length, 1, 'cooldownMsFor keeps its signature');

const NOW = 1_800_000_000_000;
const COOLDOWN = cooldownMsFor(30); // 90 minutes
const feed = (id, failCount, lastFetched) => ({ id, url: `https://${id}.test/rss`, failCount, lastFetched });

// 3a. The defect: a stamp an hour ahead of the clock, on a feed that has failed five times. It had
// served its cooldown long ago in wall-clock terms, but `now - lastFetched` was negative, so it was
// counted as still cooling for as long as the skew lasted.
{
  const future = [feed('future', FAIL_COOLDOWN_THRESHOLD, NOW + 60 * 60_000)];
  const scheduled = selectFeedsForRefresh(future, { now: NOW, cooldownMs: COOLDOWN });
  assert.deepEqual(scheduled.due.map((f) => f.id), ['future'], 'a future stamp does not fake a cooldown');
  assert.equal(scheduled.cooling, 0, 'and it is not counted as cooling');

  // The old code only agreed once the skew exceeded the cooldown (here: a year later), which is why
  // this was a bounded, self-healing bug rather than a permanently dead feed.
  const muchLater = selectFeedsForRefresh(future, {
    now: NOW + 365 * 24 * 60 * 60_000,
    cooldownMs: COOLDOWN,
  });
  assert.deepEqual(muchLater.due.map((f) => f.id), ['future'], 'and it stays due however far the clock moves');
}

// 3b. The healthy neighbours are untouched: inside the window still cools, past it is retried, and
// a manual refresh still outranks the back-off. These are the three answers the fix must not
// change, and they are asserted at the exact boundary as well as either side of it.
{
  const inside = [feed('recent', FAIL_COOLDOWN_THRESHOLD, NOW - 10 * 60_000)];
  assert.deepEqual(
    selectFeedsForRefresh(inside, { now: NOW, cooldownMs: COOLDOWN }),
    { due: [], cooling: 1 },
    'ten minutes into a ninety-minute cooldown it still rests'
  );

  const past = [feed('served', FAIL_COOLDOWN_THRESHOLD, NOW - 200 * 60_000)];
  assert.deepEqual(
    selectFeedsForRefresh(past, { now: NOW, cooldownMs: COOLDOWN }).due.map((f) => f.id),
    ['served'],
    'past the cooldown it is retried'
  );

  // Exactly on the boundary: `elapsed < cooldownMs` was and is strict, so the first instant after it
  // retries. Pinned because a ">= 0" fix written as "> 0" would have moved this by one instant.
  const boundary = [feed('edge', FAIL_COOLDOWN_THRESHOLD, NOW - COOLDOWN)];
  assert.deepEqual(
    selectFeedsForRefresh(boundary, { now: NOW, cooldownMs: COOLDOWN }).due.map((f) => f.id),
    ['edge'],
    'elapsed === cooldownMs is retried, exactly as before'
  );
  const justInside = [feed('edge', FAIL_COOLDOWN_THRESHOLD, NOW - COOLDOWN + 1)];
  assert.equal(
    selectFeedsForRefresh(justInside, { now: NOW, cooldownMs: COOLDOWN }).cooling,
    1,
    'one millisecond earlier still cools'
  );

  // Below the failure threshold the back-off never applied, future stamp or not.
  assert.deepEqual(
    selectFeedsForRefresh([feed('flaky', FAIL_COOLDOWN_THRESHOLD - 1, NOW + 60 * 60_000)], {
      now: NOW,
      cooldownMs: COOLDOWN,
    }).due.map((f) => f.id),
    ['flaky'],
    'a feed below the threshold is due regardless'
  );

  // A manual "refresh all" is still exempt, and a single-feed ↻ still always runs.
  assert.equal(
    selectFeedsForRefresh([feed('recent', 9, NOW - 60_000)], {
      now: NOW,
      cooldownMs: COOLDOWN,
      userInitiated: true,
    }).cooling,
    0,
    'a user-initiated refresh never cools'
  );
  assert.deepEqual(
    selectFeedsForRefresh([feed('recent', 9, NOW - 60_000)], {
      targetFeedId: 'recent',
      now: NOW,
      cooldownMs: COOLDOWN,
    }).due.map((f) => f.id),
    ['recent'],
    'an explicit single-feed refresh still always runs'
  );

  // A never-fetched feed (`lastFetched: 0`) keeps its "elapsed is huge" reading, so the clamp did
  // not turn the zero stamp into a permanent cooldown.
  assert.deepEqual(
    selectFeedsForRefresh([feed('new', FAIL_COOLDOWN_THRESHOLD, 0)], {
      now: NOW,
      cooldownMs: COOLDOWN,
    }).due.map((f) => f.id),
    ['new'],
    'a zero stamp is due, as it always was'
  );
}

// 3c. `stalestFirst` ranked the same unusable stamp: a feed whose stamp was in the future sorted
// last for as long as the skew lasted, so the run's time budget never reached it — the same root
// cause, reported as "this feed keeps refreshing but is always stale". It has no `now` parameter
// (its callers in `background.js` and `tests/extension.test.mjs` pass one argument), so it reads
// `Date.now()` itself.
{
  const realNow = Date.now();
  const order = stalestFirst([
    feed('b', 0, realNow - 1000),
    feed('future', 0, realNow + 60 * 60_000),
    feed('a', 0, realNow),
  ]).map((f) => f.id);
  assert.notEqual(order[order.length - 1], 'future', 'a future stamp is not ranked as the freshest feed');
  assert.equal(order[0], 'future', 'it is ranked as "never fetched", which is what an unusable stamp means');

  // Both places must agree: a feed the schedule retries must not be ranked as the newest one.
  const scheduled = selectFeedsForRefresh([feed('future', 9, realNow + 60 * 60_000)], {
    now: realNow,
    cooldownMs: COOLDOWN,
  });
  assert.deepEqual(scheduled.due.map((f) => f.id), ['future'], 'and the schedule retries it');
}

// 3d. With no future stamp the ordering is unchanged item by item, including the tie behaviour the
// existing suites rely on (`tests/extension.test.mjs` expects equal ages to keep their input order).
{
  const realNow = Date.now();
  const past = [
    feed('healthy', 0, realNow - 5 * 60_000),
    feed('recovering', 0, realNow - 5 * 60_000),
    feed('cooling', 0, realNow - 10 * 60_000),
    feed('retry-due', 0, realNow - 200 * 60_000),
    feed('never', 0, 0),
  ];
  assert.deepEqual(
    stalestFirst(past).map((f) => f.id),
    ['never', 'retry-due', 'cooling', 'healthy', 'recovering'],
    'stalest first, ties keeping their input order'
  );
  assert.deepEqual(
    stalestFirst([{ id: 'b', lastFetched: 2 }, { id: 'a', lastFetched: 1 }]).map((f) => f.id),
    ['a', 'b'],
    'the fourteenth round\'s assertion is unchanged'
  );
  // A missing or unusable stamp is still the stalest thing there is, not a crash.
  assert.deepEqual(
    stalestFirst([{ id: 'x' }, { id: 'y', lastFetched: 'nonsense' }, { id: 'z', lastFetched: 5 }])
      .map((f) => f.id),
    ['x', 'y', 'z'],
    'absent and non-numeric stamps stay at the front'
  );
}

console.log(
  'REVIEW FIFTEEN (access) PASSED: `hasFeedAccess()` asks the permissions namespace itself (a detached '
  + '`contains` threw "Illegal invocation" and the old code turned that into "granted"), the two catches '
  + 'now agree (a throw is neither a grant nor a refusal: an answered yes wins, all-no refuses, only an '
  + 'engine that can answer nothing falls through to "do not block"), so a revoked grant is NO_HOST_ACCESS '
  + 'again while narrowed access, older engines and zero-subscription installs still refresh; the per-feed '
  + 'match pattern is built from protocol + hostname instead of `url.origin`, so a self-hosted reader on '
  + ':8080 is matched by the portless grant the user actually holds (Chromium\'s rejected pattern and '
  + 'Gecko\'s silently-unmatched one both answered false), while default ports produce the byte-identical '
  + 'pattern, IPv6 literals keep their brackets, and non-http(s) rows still ask nothing; and a `lastFetched` '
  + 'in the future (a corrected clock) no longer impersonates a fresh fetch in either place — the feed is '
  + 'retried instead of resting for ever, and `stalestFirst` no longer parks it behind the time budget, '
  + 'with every past-stamp ordering and the exact cooldown boundary unchanged.'
);
