/**
 * Regressions for the ninth review round.
 *
 * Every case here is a defect that shipped in 1.2.0. Each is asserted in both directions: the
 * broken behaviour must be gone, *and* the legitimate input the fix could plausibly break must
 * still work. Where a fix changed a contract an older test encoded, that test was corrected next
 * to the assertion it belongs to (`tests/reader.dom.test.mjs`'s settings mock now reconciles
 * `builtinRuleEdits` with an explicit `null`; `tests/pipeline-regressions.test.mjs`'s redirect
 * block no longer asserts on a literal).
 */
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// `storage.js` snapshots `extApi` when it is evaluated, so a global has to exist before the import.
globalThis.chrome = {
  storage: {
    local: { get: async () => ({}), set: async () => {}, remove: async () => {} },
    onChanged: { addListener() {} },
  },
  action: {
    setBadgeText: async () => {},
    setBadgeBackgroundColor: async () => {},
    setBadgeTextColor: async () => {},
  },
  runtime: { id: 'test' },
};

const { parseFeed, discoverFeedsFromHtml } = await import('../src/lib/parser.js');
const { sanitizeHtml, makeExcerpt } = await import('../src/lib/sanitizer.js');
const { compileFilterRules, isArticleHidden, getBuiltinFilterRules } = await import('../src/lib/filters.js');
const { sectionTotal, countArticles } = await import('../src/lib/view.js');
const { bodyFingerprint, saveFeedsAndArticles } = await import('../src/lib/storage.js');

const BASE = 'https://blog.example/2026/01/post/';

/* ================= 1. a space before `>` or `/>` must not delete the whole tag ============ */

// `ATTR_NAME_RE` consumes the whole `[\s/]+` run and then requires a name character, so a space
// before `>`/`/>` was neither a name nor a close: the scan fell through to the "unparseable
// attributes" branch, flagged the tag `suspect`, and `transformTags` deleted it whole. Every
// self-closing tag a CMS emits — `<img … />`, `<br />`, `<hr />` — silently disappeared, `<br />`
// glued its neighbouring lines of prose together, and `<p class="lead" >` lost the element while
// its `</p>` survived as visible text. The excerpt is computed in plain-text mode, where a
// suspect tag still contributes a space, so the list preview looked fine and the damage only
// appeared on opening the article.
assert.equal(
  sanitizeHtml('<p>one<br />two<br />three</p>', BASE),
  '<p>one<br />two<br />three</p>',
  'a self-closing <br /> survives and keeps its line break'
);
{
  const img = sanitizeHtml('<img src="/a.jpg" alt="A" />', BASE);
  assert.match(img, /^<img /, 'a self-closing <img /> is kept, not deleted');
  assert.match(img, /src="https:\/\/blog\.example\/a\.jpg"/, 'and its relative src is resolved');
  assert.match(img, /alt="A"/, 'and its alt text survives');
}
assert.match(
  sanitizeHtml('<a href="https://e.test/x" >link</a>', BASE),
  /^<a [^>]*href="https:\/\/e\.test\/x"[^>]*>link<\/a>$/,
  'a link with a space before > is kept with its href'
);
assert.equal(
  sanitizeHtml('<p class="lead" >text</p>', BASE),
  '<p>text</p>',
  'a space before > keeps the element (class is still stripped) and leaves no stray </p>'
);
// The dangerous shapes the `suspect` flag exists for must still be dropped.
assert.equal(sanitizeHtml('<img src="x"onerror="alert(1)">', BASE), '', 'a glued onerror handler is still dropped');
assert.equal(sanitizeHtml('<p title="a > b">t</p>', BASE), '<p title="a > b">t</p>', 'a > inside a quoted value is still data');
// A real WordPress-shaped body, which is what made this visible in the field.
{
  const body = '<figure class="wp-block-image"><img loading="lazy" src="/p.jpg" alt="A" /></figure>'
    + '<p>Line one<br />Line two</p>';
  const out = sanitizeHtml(body, BASE);
  assert.ok(!out.includes('<figure></figure>'), 'the figure keeps its image');
  assert.ok(out.includes('Line one<br />Line two'), 'the two lines stay separate');
}

/* ================= 2. an unparseable tail is not passed through verbatim ================== */

// The tail was emitted with `parts.push(html.slice(cursor))`, so a body ending in an unterminated
// tag stored its markup — handler included — as the article's excerpt. Nothing executed (the
// tokenizer discards an unterminated tag at EOF), but the module's stated invariant is "nothing
// is passed through unexamined".
assert.equal(
  sanitizeHtml('<p>Hello</p><img src=x onerror=alert(1)<', BASE),
  '<p>Hello</p>',
  'an unterminated tag at EOF is dropped, not echoed'
);
assert.equal(
  makeExcerpt('<p>Hello</p><img src=x onerror=alert(1)<'),
  'Hello',
  'and it cannot reach the stored excerpt'
);
// …while a literal `<` in prose is text the reader must keep. Cutting at every `<` truncated
// "1 < 2" to "1 ", which was the opposite mistake.
for (const text of ['text 1 < 2 and more', 'a < b', 'x <3 y', 'price < 5 or > 10']) {
  assert.equal(sanitizeHtml(text, BASE), text, `a literal "<" in prose survives: ${JSON.stringify(text)}`);
}
assert.equal(sanitizeHtml('plain text only', BASE), 'plain text only', 'ordinary text is untouched');
assert.equal(makeExcerpt('<div x<b'), '', 'a body that is only a broken tag yields no excerpt');

/* ================= 3. the ReDoS guard cannot be walked around ============================= */

const compiled = (pattern) => compileFilterRules(
  [{ id: 'r', pattern, field: 'title', action: 'hide', enabled: true }],
  null,
  { cache: false }
);
const matcherType = (pattern) => compiled(pattern).all[0]?.matcher?.type ?? 'none';

/**
 * Run the pattern against a title of one repeated character and return the elapsed ms.
 * The budget is generous (100× the real cost) — before the fix these never returned at the
 * parser's 512-character title cap, so they fail by timeout rather than by a wrong value.
 */
function timeOn(pattern, len, ch = 'a') {
  const rules = compiled(pattern);
  const article = { id: 'a', feedId: 'f', title: ch.repeat(len), excerpt: '', author: '' };
  const started = performance.now();
  isArticleHidden(article, rules);
  return performance.now() - started;
}

// 3a. A *nullable* trailing atom means the group can stop before it, so it cannot pin the split
// point. `(?:[A-Za-z]+\s?){10}` looked like "letters" because `\s` does not overlap letters — but
// with the optional space absent every repetition can stop anywhere in one unbroken letter run.
// Measured: 278 ms at 24 characters, 1 197 ms at 32, 16 197 ms at 40.
assert.equal(matcherType('/(?:[A-Za-z]+\\s?){10}z/'), 'substring', 'a nullable trailing atom cannot hide a split');
assert.ok(timeOn('/(?:[A-Za-z]+\\s?){10}z/', 512, 'a') < 100, 'and it no longer backtracks');

// 3b. One wrapper pair of parentheses bypassed the split test: `endsWithVariableAtom` looked at
// the last *character*, saw `)` and answered "no variable atom". Measured: 373 ms at 24,
// 1 156 ms at 32, 15 393 ms at 40, while the unwrapped `(a+){10}z` is refused.
assert.equal(matcherType('/((a+)){10}z/'), 'substring', 'a wrapped splittable repeat is refused');
assert.ok(timeOn('/((a+)){10}z/', 512) < 100, 'and it no longer backtracks');

// 3c. A nullable atom between quantifiers is not a required separator. Stripping the `?` as
// "structure" and then counting the atom's own text as required let four overlapping `[a-z]+`
// repeats compile: 260 ms at 80 characters, 894 ms at 160, 23 s at 320.
assert.equal(
  matcherType('/[a-z]+[0-9]?[a-z]+[0-9]?[a-z]+[0-9]?[a-z]+z/'),
  'substring',
  'a nullable separator does not reset the flat run'
);
assert.ok(timeOn('/[a-z]+[0-9]?[a-z]+[0-9]?[a-z]+[0-9]?[a-z]+z/', 512) < 100, 'and it no longer backtracks');

// …and the guard still refuses everything it refused before.
for (const pattern of [
  '/(a+){2}z/', '/a+a+a+a+b/', '/a+(?:)a+(?:)a+b/', '/(a{1,3})+b/', '/\\w+\\B\\w+\\B\\w+\\Bz/',
  '/(a|aa)+$/', '/(a+){2}(a+){1}z/', '/a+\\s*a+\\s*a+b/',
]) {
  assert.notEqual(matcherType(pattern), 'regex', `${pattern} must stay refused`);
}

// …and it still keeps every legitimate shape a real user writes as a regex, including the
// shipped digest rule.
//
// That rule used to spell its issue number `newsletter\s*#?\s*\d+`. The `#?` looked like a
// harmless nullable separator, but the two `\s*` around it can consume the same characters, so on
// a title of 911 spaces the regex took 1.1 s — the guard was right and the *pattern* was the bug.
// Requiring the `#` makes the separator deterministic and the rule regexes again.
for (const pattern of [
  '/^Rust|Go$/', '/(ab){2}/', '/\\d{4}-\\d{2}/', '/广告|推广/i', '/a+b/', '/a+b+c/',
  '/a.*b.*c/', '/\\s*#\\s*\\d+/', '/(a+b){2}/', '/(\\d+\\.){3}\\d+/', '/(?:ab){2}/',
  '/(a{2}){3}/', '/(a+){1}/', '/\\bword\\b/', '/v\\d+\\.\\d+\\.\\d+/', '/C\\+\\+/',
  '/[a-z]+@[a-z]+\\.com/',
]) {
  assert.equal(matcherType(pattern), 'regex', `${pattern} must stay a regex`);
  assert.deepEqual(compiled(pattern).problems, [], `${pattern} must not be reported`);
}
for (const rule of getBuiltinFilterRules({})) {
  const pack = compileFilterRules([{ ...rule, enabled: true }]);
  assert.equal(pack.all[0]?.matcher.type, 'regex', `built-in ${rule.id} must stay a regex`);
  assert.deepEqual(pack.problems, [], `built-in ${rule.id} must not be reported`);
}

/* ================= 4. the parser's prolog and <head scans are linear ====================== */

/**
 * Doubling the input must roughly double the time. A quadratic scan quadruples it; the budget
 * below is ~100× the real cost, so only a complexity regression trips it.
 */
function assertLinear(label, fn, budgetMs = 250) {
  const started = performance.now();
  fn();
  const elapsed = performance.now() - started;
  assert.ok(elapsed < budgetMs, `${label} must stay linear (took ${elapsed.toFixed(1)} ms)`);
}

// `findRootElement` re-ran a lazy-star alternation from an advancing `lastIndex`, so every
// unterminated `<!--` / `<!DOCTYPE` / `<?` rescanned to the end of the 5 MB body: `<!--` × 16 000
// (62 KB) took 134 ms and `<!DOCTYPE` × 16 000 (140 KB) 2.4 s, i.e. minutes at the ceiling inside
// the MV3 worker, on every refresh of that feed.
assertLinear('parseFeed on an unclosed-comment storm', () => {
  try { parseFeed('<!--'.repeat(64_000), 'https://a/f'); } catch (_) { /* not a feed */ }
});
assertLinear('parseFeed on an unclosed-doctype storm', () => {
  try { parseFeed('<!DOCTYPE'.repeat(64_000), 'https://a/f'); } catch (_) { /* not a feed */ }
});
assertLinear('parseFeed on an unclosed-processing-instruction storm', () => {
  try { parseFeed('<?'.repeat(64_000), 'https://a/f'); } catch (_) { /* not a feed */ }
});
// `discoverFeedsFromHtml`'s `<head` opener was `[^>]*`, which crosses `<`: 19 KB took 21 ms,
// 78 KB 335 ms, 156 KB 1 366 ms — ~25 minutes at the 5 MB ceiling, on the subscribe path.
assertLinear('discoverFeedsFromHtml on an unclosed-<head storm', () => {
  discoverFeedsFromHtml('<head'.repeat(128_000), 'https://h/');
});

// The rewrite must still find the root behind a multi-construct prolog, including a DOCTYPE with
// an internal subset whose `>` characters are legal.
{
  const feed = '<?xml version="1.0"?><!-- licence blurb with <br> in it -->'
    + '<!DOCTYPE rss [<!ENTITY x "y">]>'
    + '<rss version="2.0"><channel><title>T</title><item><title>A</title>'
    + '<link>https://x/1</link></item></channel></rss>';
  const parsed = parseFeed(feed, 'https://x/rss');
  assert.equal(parsed.title, 'T', 'the root is found behind a comment + DOCTYPE with a subset');
  assert.equal(parsed.items.length, 1, 'and the item is read');
}
// `<header>` is not `<head>`, and a `>` inside a quoted attribute still cannot truncate the tag.
assert.deepEqual(
  discoverFeedsFromHtml('<header><link rel="alternate" type="application/rss+xml" href="/feed"></header>', 'https://h/').map((f) => f.url),
  ['https://h/feed'],
  'a <header> body is still scanned for feeds'
);
assert.deepEqual(
  discoverFeedsFromHtml('<html><head><link rel="alternate" type="application/rss+xml" href="/feed" title="A > B"></head></html>', 'https://h/').map((f) => f.url),
  ['https://h/feed'],
  'a ">" inside a quoted attribute does not hide the feed'
);

/* ================= 5. <image>/<source> cannot shadow the real fields ====================== */

// RSS 2.0 requires `<image>` to carry its own `<title>`, `<link>` and `<url>`, and `<textInput>`
// carries a `<link>` too. The tag readers are name-based and depth-blind, so a channel whose
// `<image>` precedes its `<link>` reported the *image's* address as the site: the feed's
// `siteUrl` was overwritten on every refresh, the favicon came from another host, and relative
// article links resolved against the wrong domain.
{
  const rss = '<rss><channel><title>T</title>'
    + '<image><url>https://cdn.test/i.png</url><title>Logo</title><link>https://cdn.test/</link>'
    + '<description>Image blurb</description></image>'
    + '<link>https://site.test/</link>'
    + '<item><title>A</title><link>/a</link></item></channel></rss>';
  const parsed = parseFeed(rss, 'https://site.test/rss');
  assert.equal(parsed.siteUrl, 'https://site.test/', 'the channel link wins over the image link');
  assert.equal(parsed.description, '', 'the image description is not the channel description');
  assert.equal(parsed.title, 'T', 'the channel title is still read');
  assert.equal(parsed.items[0].link, 'https://site.test/a', 'a relative item link resolves against the site');
  assert.match(parsed.icon, /cdn\.test\/i\.png/, 'and the image is still the source of the icon');
}
// `<textInput>` (a site search box) carries a `<link>` as well.
{
  const rss = '<rss><channel><title>T</title>'
    + '<textInput><title>Search</title><description>d</description>'
    + '<name>q</name><link>https://search.test/</link></textInput>'
    + '<link>https://site.test/</link>'
    + '<item><title>A</title><link>https://site.test/1</link></item></channel></rss>';
  assert.equal(parseFeed(rss, 'https://site.test/rss').siteUrl, 'https://site.test/', 'textInput does not become the site');
}
// An Atom `<source>` describes the *original* feed of a republished entry and carries its own
// `<title>` and `<link>`; an aggregator entry was titled after the source feed instead.
{
  const atom = '<feed xmlns="http://www.w3.org/2005/Atom"><title>Agg</title><entry>'
    + '<source><title>Original Blog</title><id>src</id></source>'
    + '<title>Real Entry</title><link href="https://real.test/1"/><id>e1</id></entry></feed>';
  const parsed = parseFeed(atom, 'https://agg.test/feed');
  assert.equal(parsed.items[0].title, 'Real Entry', 'an entry is titled after itself, not after its <source>');
  assert.equal(parsed.items[0].link, 'https://real.test/1', 'and its link comes from its own <link>');
}

/* ================= 6. the budget charges real UTF-8 bytes ================================= */

// `bodyKey` recorded `String.length` (UTF-16 units) and the budget pass charged `length * 2`
// against a store measured in UTF-8 bytes. A CJK body was under-charged by a third, so the pass
// ran 33% too deep and permanently evicted bodies it did not need to; an ASCII body was
// over-charged 2×, so a 400 MB store stopped after three of five passes, still 80 MB over target.
{
  const ascii = 'a'.repeat(1000);
  const cjk = '中'.repeat(1000);
  assert.equal(bodyFingerprint(ascii).split(':')[1], '1000', 'ASCII is charged one byte per character');
  assert.equal(bodyFingerprint(cjk).split(':')[1], '3000', 'CJK is charged its real UTF-8 length');
  assert.equal(bodyFingerprint('').split(':')[0], '', 'an empty body has no fingerprint');
  // The first field still drives change detection, and it is unchanged.
  assert.equal(bodyFingerprint(ascii).split(':')[0], '1000', 'the character count stays the first field');
  // Two bodies that differ only in encoding are still distinguishable.
  assert.notEqual(bodyFingerprint(ascii), bodyFingerprint(cjk), 'equal lengths still hash apart');
}

/* ================= 7. a recovery stage cannot store a dangling bodyKey ==================== */

// Only the *first* write attempt called `reconcileBodyKeys`; both quota stages rebuilt their
// payload from the caller's snapshot and wrote it directly. A row whose body a concurrent
// `maintainStorage()` had just evicted therefore came back claiming a cached body that does not
// exist — and a matching fingerprint is how the merge decides "the cached body is current", so
// the article showed its 140-character excerpt for good.
{
  const store = new Map();
  const state = { failNext: 0 };
  globalThis.chrome.storage.local = {
    async get(keys) {
      if (keys === null || keys === undefined) return Object.fromEntries(store);
      const list = Array.isArray(keys) ? keys : [keys];
      const out = {};
      for (const k of list) if (store.has(k)) out[k] = store.get(k);
      return out;
    },
    async set(obj) {
      if (state.failNext > 0) {
        state.failNext -= 1;
        throw new Error('QUOTA_BYTES quota exceeded');
      }
      for (const [k, v] of Object.entries(obj)) store.set(k, v);
    },
    async remove(keys) { for (const k of Array.isArray(keys) ? keys : [keys]) store.delete(k); },
    async getKeys() { return [...store.keys()]; },
    async getBytesInUse() { return 0; },
  };

  // A row that claims a body, whose body is *not* in the store — the state a racing trim leaves.
  const rows = [{
    id: 'u0', feedId: 'f1', title: 'T', link: 'https://e.test/0', excerpt: '',
    author: '', publishedAt: 1_700_000_000_000, read: false, starred: false,
    bodyKey: bodyFingerprint('x'.repeat(2000)),
  }];
  store.set('articles', rows);
  store.set('feeds', [{ id: 'f1', url: 'https://e.test/rss', title: 'F' }]);
  store.set('settings', {});
  store.set('filterRules', []);
  state.failNext = 1; // force the first attempt into stage 1

  await saveFeedsAndArticles(
    [{ id: 'f1', url: 'https://e.test/rss', title: 'F' }],
    rows,
    null,
    false,
    []
  );
  const stored = store.get('articles') || [];
  const dangling = stored.filter((r) => r.bodyKey && !store.has(`body:${r.id}`));
  assert.equal(dangling.length, 0, 'no row may claim a body that is not stored after a recovery stage');
}

/* ================= 8. a sticky article hidden by a new rule leaves the section ============ */

// `countArticles` stops counting a hidden article and `selectArticles` stops listing it, but
// `sectionTotal`'s sticky `+1` tested neither — so adding a rule that matched the article being
// read produced a header reading "1 / 2" over a single row, with the sidebar and the list both
// saying 1.
{
  const articles = [
    { id: 'a1', feedId: 'f1', title: '第一篇', excerpt: '', author: '', publishedAt: 2, read: true },
    { id: 'a2', feedId: 'f1', title: '第二篇', excerpt: '', author: '', publishedAt: 1, read: false },
  ];
  const rules = compileFilterRules(
    [{ id: 'r', pattern: '第一篇', field: 'title', action: 'hide', enabled: true }],
    null,
    { cache: false }
  );
  const counts = countArticles(articles, rules);
  // `isInScope` only exempts the article the reader is actually showing, so the sticky id has to
  // be set — that is what "the row is still listed while you read it" means.
  const ui = {
    view: 'unread', filter: 'all', timeRange: 'all', sortOrder: 'newest', search: '',
    stickyArticleId: 'a1',
  };
  assert.equal(counts.unreadCount, 1, 'premise: the hidden article leaves the unread count');
  assert.equal(
    sectionTotal(ui, counts, articles[0], rules),
    1,
    'a sticky article a rule now hides is not added back to the section total'
  );
  // …while an article that is merely read (not hidden) is still counted, which is the whole
  // point of the exception: the row is still listed.
  assert.equal(
    sectionTotal(ui, counts, articles[0], compileFilterRules([], null, { cache: false })),
    2,
    'a sticky article that is only read is still counted'
  );
}

console.log('REVIEW NINE PASSED: a space before > or /> keeps the tag (and <br />/<img /> survive), an unterminated tag at EOF cannot reach the stored excerpt while a literal "<" in prose survives, three ReDoS bypasses are closed (nullable trailing atom, one wrapper pair, nullable separator) with every legitimate pattern and the whole built-in pack still compiling to regexes, the parser prolog and <head scans are linear on unclosed-marker storms, <image>/<textInput>/<source> can no longer shadow the channel or entry fields, the budget charges real UTF-8 bytes, a quota-recovery stage cannot store a bodyKey without its body, and a sticky article hidden by a new rule leaves the section total.');
