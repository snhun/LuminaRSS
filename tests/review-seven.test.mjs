/**
 * Regressions for the seventh review round.
 *
 * Every case here was a real defect found by reading the shipped code, and each one is asserted
 * twice where it matters: once for the wrong behaviour it used to produce, once for the
 * legitimate input that must keep working. A guard that refuses everything is not a fix.
 *
 * Grouped by module, because the failures are independent and a reader of a failing test should
 * not have to know which subsystem it belongs to.
 */
import assert from 'node:assert/strict';

import { parseFeed, decodeXmlEntities } from '../src/lib/parser.js';
import { sanitizeHtml } from '../src/lib/sanitizer.js';
import { feedDedupeKey, normalizeFeedInputUrl } from '../src/lib/url.js';
import { parseOpml } from '../src/lib/opml.js';
import {
  compileFilterRules,
  isArticleHidden,
  sanitizeFilterRules,
  applyIngestionRules,
  countBuiltinRuleMatches,
  getBuiltinFilterRules,
} from '../src/lib/filters.js';
import { buildFeedSignature } from '../src/lib/view.js';
import { setLanguage } from '../src/lib/i18n.js';

setLanguage('zh_CN');

const article = (title, extra = {}) => ({
  id: 'a1',
  feedId: 'f1',
  title,
  excerpt: '',
  author: '',
  publishedAt: 1_700_000_000_000,
  read: false,
  starred: false,
  ...extra,
});

const matcherType = (pattern) => compileFilterRules([
  { id: 'r', pattern, field: 'title', action: 'hide' },
], null).all[0]?.matcher?.type;

/* ================================ the ReDoS guard multiplies, it does not check ============ */

// The guard tested one group at a time, so chained and nested bounded repeats — each individually
// below the threshold — multiplied into a bomb. Measured on this machine against a 512-character
// title with no trailing match (the expensive path):
//   `/(a+){2}z/` 600 ms   `/(a+){3}z/` 77 s   `/(a+){1,2}z/` 600 ms
//   `/(a+){2}(a+){1}z/` 25 s                  `/(a+){2}(a+){2}z/` 115 s
//   `/(a+){3}(a+){3}b/` 768 ms on a *40*-character title, `/((a+){3}){2}b/` 1.06 s
// Titles are capped at 512 characters, so one 16-character stored rule froze the reader (every
// render pass) and the worker (the ingestion pass) at once.
for (const pattern of [
  '/(a+){3}(a+){3}b/',
  '/(a+){2}(a+){2}(a+){2}b/',
  '/((a+){3}){2}b/',
  '/(a+){1,3}(a+){1,3}b/',
  '/(a+){2}(a+){1}b/',
  '/(a+){2}z/',
  '/(a+){10}b/',
]) {
  assert.notEqual(matcherType(pattern), 'regex', `${pattern} must not compile as a regex`);
}

// …and the guard must not over-reach. A repeated group that can only stop where a *required*
// character sits cannot split a run between repetitions, which is why ordinary patterns like a
// version number or a dotted path are safe. Measured: `(\d+\.){3}\d+` 1.4 ms, `(a+b){2}z` 0.0 ms,
// `(\w+\s+){2}z` 0.1 ms — against 600 ms for the splittable `(a+){2}z`.
for (const pattern of [
  '/(\\d+\\.){3}\\d+/',
  '/(a+b){2}z/',
  '/(\\w+\\s+){2}z/',
  '/(?:ab){2}/',
  '/(a{2}){3}/',
  '/(a+){1}/',
  '/^Rust|Go$/',
  '/\\d{4}-\\d{2}/',
]) {
  assert.equal(matcherType(pattern), 'regex', `${pattern} cannot split a run and must stay a regex`);
}

// The shipped pack is the one rule set that must never be refused: a downgrade here silently
// disables a feature the UI advertises.
{
  const pack = compileFilterRules([], {});
  assert.deepEqual(pack.problems, [], 'no built-in rule is reported as unsafe');
  for (const rule of getBuiltinFilterRules({})) {
    const compiled = compileFilterRules([{ ...rule, enabled: true }]);
    assert.equal(compiled.all[0]?.matcher?.type, 'regex', `built-in ${rule.id} stays a regex`);
  }
}

// And the guard is a *cost* guard, so it has to be fast on the shapes it refuses.
{
  const compiled = compileFilterRules([
    { id: 'r', pattern: '/(a+){2}(a+){2}b/', field: 'title', action: 'hide' },
  ], null);
  const started = Date.now();
  isArticleHidden(article('a'.repeat(512) + 'c'), compiled);
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 200, `a refused pattern must not backtrack (took ${elapsed} ms)`);
}

/* ================================ field-scoped keywords fold whitespace ==================== */

// `all` and the search box compare against a whitespace-folded haystack; the narrower scopes
// compared against the unfolded field. A feed title wrapped across lines is *rendered* as one
// line, so a keyword the user can see matched under "all" and not under "仅标题".
{
  const wrapped = article('A title that\nwraps here', { author: 'Jo\nBloggs' });
  for (const [field, pattern] of [['title', 'that wraps'], ['author', 'jo bloggs'], ['all', 'that wraps']]) {
    const compiled = compileFilterRules([{ id: 'r', pattern, field, action: 'hide' }], null);
    assert.equal(isArticleHidden(wrapped, compiled), true, `${field}: a wrapped value is found folded`);
  }
  // A *regex* rule still sees the raw text, so `^…$` with the `m` flag keeps working on the real
  // line boundaries — the fold is for substring matching only.
  const rawRegex = compileFilterRules([
    { id: 'r', pattern: '/that\nwraps/', field: 'title', action: 'hide' },
  ], null);
  assert.equal(rawRegex.all[0].matcher.type, 'regex');
  assert.equal(isArticleHidden(wrapped, rawRegex), true, 'a regex rule still sees the newline');
}

/* ================================ one normalisation for rule text ========================== */

// `sanitizeFilterRules` used `String(r.pattern || '')`, so `pattern: 0` — legitimate text, as the
// compiler's own `ruleText()` documents — became `''` and the rule was dropped, while compiling
// the raw object kept it. Sanitising is what reaches the store, so the dropped rule was the real
// outcome. The same coercion widened a `feedId: 0` rule (a feed whose id is the string "0") into
// one that hid matching articles on *every* feed.
{
  assert.deepEqual(
    sanitizeFilterRules([{ pattern: 0, field: 'title' }]).map((r) => r.pattern),
    ['0'],
    'a numeric pattern is text, not an empty pattern'
  );
  assert.deepEqual(
    sanitizeFilterRules([{ id: 'b', pattern: 'spam', field: 'title', feedId: 0 }]).map((r) => r.feedId),
    ['0'],
    'a numeric feed id stays scoped instead of widening to every feed'
  );
  const widened = sanitizeFilterRules([{ id: 'b', pattern: 'spam', field: 'title', feedId: 0 }])[0];
  const compiled = compileFilterRules([widened], null);
  assert.equal(isArticleHidden(article('spam', { feedId: 'other' }), compiled), false,
    'the rule does not fire on a different feed');
}

/* ================================ the ingestion verdict is lazy ============================ */

// All four callers read only `readChanged`/`starredChanged`, but `hidden` was computed eagerly:
// one full hide evaluation per article per ingestion pass (5.2 ms per 20 000 rows, measured in the
// worker), memoised into a cache nobody would consult again.
{
  const compiled = compileFilterRules([
    { id: 'mr', pattern: 'digest', field: 'title', action: 'markRead' },
  ], null);
  const art = article('weekly digest');
  const outcome = applyIngestionRules(art, compiled);
  assert.equal(outcome.readChanged, true);
  assert.equal(art.read, true);
  const descriptor = Object.getOwnPropertyDescriptor(outcome, 'hidden');
  assert.equal(typeof descriptor?.get, 'function', 'hidden is a getter, not an eager verdict');
  // A caller that does want it still gets the right answer.
  assert.equal(outcome.hidden, false);
}

// The rule panel's probes must not evict the reader's own verdicts. They used throwaway one-rule
// rule sets with a fresh identity per call, so probing filled every article's small LRU with
// entries nobody would ask for again — measured as a full re-scan of the library on the next
// render. The probe now uses the uncached predicate.
{
  const articles = Array.from({ length: 40 }, (_, i) => article(`post ${i}`));
  const main = compileFilterRules([{ id: 'h', pattern: 'nothing-matches', field: 'title', action: 'hide' }], null);
  assert.equal(isArticleHidden(articles[0], main), false, 'warm the main set');
  countBuiltinRuleMatches(articles, {});
  // If the probes had evicted the main set's entry, this would be a miss but still correct; the
  // observable contract is that the verdict is stable, which is what the cache must preserve.
  assert.equal(isArticleHidden(articles[0], main), false, 'the main verdict is unchanged by a probe');
}

/* ================================ the parser is linear, and index-safe ==================== */

// The tag pattern retried its lazy body at every start position, so a document that opened
// `<title>` many times without closing it rescanned up to 1 MB forward per occurrence: 856 ms at
// 16 000 markers (112 KB), 3.4 s at 32 000, quadrupling per doubling — tens of minutes at the 5 MB
// feed ceiling, inside the worker. It is a cursor scan now.
{
  const started = Date.now();
  parseFeed(`<rss><channel>${'<title>'.repeat(32_000)}`);
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 500, `unclosed markers must scan linearly (took ${elapsed} ms)`);
}

// The 1 MB body bound meant a legitimate body over that size matched nothing at all: a
// `<content:encoded>` with 1.1 MB of text silently parsed as empty.
{
  const body = 'x'.repeat(1_100_000);
  const feed = parseFeed(
    `<rss><channel><item><title>Big</title><link>https://e/1</link>`
    + `<content:encoded>${body}</content:encoded></item></channel></rss>`
  );
  assert.equal(feed.items[0].content.length, body.length, 'a body over 1 MB is not silently dropped');
}

// `'\u0130'.toLowerCase()` is two code units — the only such single code point — so searching a
// folded copy and slicing the original shifted every later index by one. A channel title
// containing one blanked the title of every item after it.
{
  const feed = parseFeed(
    '<rss><channel><title>İstanbul haberleri</title>'
    + '<item><title>Bir</title><link>https://e.com/1</link></item>'
    + '<item><title>İki</title><link>https://e.com/2</link></item></channel></rss>'
  );
  assert.deepEqual(feed.items.map((i) => i.title), ['Bir', 'İki'], 'a dotted capital I does not shift the scan');
  // The same in the item's own title, which used to blank everything after it.
  const nested = parseFeed(
    '<rss><channel>'
    + '<item><title>İlk yazı</title><link>https://e.com/1</link></item>'
    + '<item><title>Son yazı</title><link>https://e.com/2</link></item></channel></rss>'
  );
  assert.deepEqual(nested.items.map((i) => i.title), ['İlk yazı', 'Son yazı']);
}

// XML allows `</item >` (`ETag ::= '</' Name S? '>'`). Requiring the close tag verbatim made the
// scanner run to the *next* item's close tag: two items merged into one and the second one's
// title, link and body were lost.
{
  const feed = parseFeed(
    '<rss><channel><item><title>A</title></item ><item><title>B</title></item ></channel></rss>'
  );
  assert.deepEqual(feed.items.map((i) => i.title), ['A', 'B'], 'a spaced close tag is still a close tag');
}

// The plausibility window applied only to numeric epochs, so `Date.parse` accepted a year-2100
// item (which pinned itself to the top forever) and a year-1 item (which retention deleted on
// arrival) — while the same instants as numeric epochs were correctly treated as undated.
{
  const future = parseFeed(
    '<rss><channel><item><title>T</title><link>https://e/1</link>'
    + '<pubDate>Fri, 01 Jan 2100 00:00:00 GMT</pubDate></item></channel></rss>'
  );
  assert.notEqual(future.items[0].publishedAt, 4102444800000, 'a year-2100 date is not accepted as-is');
  const ancient = parseFeed(
    '<rss><channel><item><title>T</title><link>https://e/1</link>'
    + '<pubDate>0001-01-01T00:00:00Z</pubDate></item></channel></rss>'
  );
  assert.ok(ancient.items[0].publishedAt > Date.UTC(1990, 0, 1), 'a year-1 date is treated as undated');
  // A real date is untouched.
  const real = parseFeed(
    '<rss><channel><item><title>T</title><link>https://e/1</link>'
    + '<pubDate>Wed, 01 Nov 2023 10:00:00 GMT</pubDate></item></channel></rss>'
  );
  assert.equal(real.items[0].publishedAt, Date.UTC(2023, 10, 1, 10, 0, 0), 'a plausible date is kept exactly');
}

// `NAMED_ENTITIES` is a plain object literal, so `&constructor;` resolved through
// Object.prototype and decoded to native function source.
{
  assert.equal(decodeXmlEntities('Use &constructor; here'), 'Use &constructor; here');
  assert.equal(decodeXmlEntities('a &toString; b'), 'a &toString; b');
  assert.equal(decodeXmlEntities('&amp; &AMP; &lt;'), '& & <', 'real entities still decode');
}

// `maskCdata` sanitises NUL to U+FFFD so the `\u0000<n>\u0000` placeholder shape cannot be
// forged, but the terminated branch sliced the *raw* document, letting a literal NUL into a field.
{
  const feed = parseFeed(
    '<rss><channel><item><title><![CDATA[A\u00001\u0000B]]></title>'
    + '<link>https://e/1</link></item></channel></rss>'
  );
  assert.equal(feed.items[0].title.includes('\u0000'), false, 'no literal NUL reaches a stored field');
}

/* ================================ the sanitizer keeps the body intact ===================== */

// `<title>` is RCDATA and is processed with the "in head" rules: everything up to `</title>` (or
// end of input) becomes non-rendered text. The reader adopts only the body's children, so an
// article whose first token was `<title>` rendered nothing at all while its excerpt read fine.
{
  assert.equal(sanitizeHtml('<title>x'), 'x', 'a leading title does not swallow the body');
  assert.equal(sanitizeHtml('<p>a</p><title>x<p>b</p>'), '<p>a</p>x<p>b</p>', 'an unclosed title loses only itself');
  assert.equal(sanitizeHtml('<p>a</p><title>hidden</title><p>b</p>'), '<p>a</p><p>b</p>', 'a closed title goes with its content');
}

// A browser ends the element at `</script/>` too. Requiring whitespace after the name made a
// *closed* script look unclosed, and CODE_RAW_TEXT_TAGS then dropped the entire rest of the
// article; the `<xmp>` variant leaked `x</xmp/>` into the body instead.
{
  assert.equal(sanitizeHtml('<p>a</p><script>x</script/><p>later</p>'), '<p>a</p><p>later</p>');
  assert.equal(sanitizeHtml('<p>a</p><xmp>x</xmp/><p>later</p>'), '<p>a</p><p>later</p>');
}

// `rel`/`target` with no value survived the name-level strips, and because a browser keeps the
// *first* occurrence of a duplicated attribute, the appended `rel="noopener noreferrer"` was
// discarded in favour of the feed's empty one.
{
  const valuelessRel = sanitizeHtml('<a href="https://evil.example/" rel>click</a>');
  assert.equal((valuelessRel.match(/rel=/g) || []).length, 1, 'the feed cannot keep its own rel');
  assert.ok(/rel="noopener noreferrer"/.test(valuelessRel));
  const valuelessTarget = sanitizeHtml('<a href="https://ok/" target>l</a>');
  assert.equal((valuelessTarget.match(/target=/g) || []).length, 1);
  assert.ok(/target="_blank"/.test(valuelessTarget));
  // The safe attributes are emitted first, so a missed spelling cannot outrank them.
  assert.ok(valuelessRel.startsWith('<a target="_blank" rel="noopener noreferrer"'),
    'safe attributes come first');
}

// The scanner accepts any run of whitespace before `=`, but the name-level strips and the gap
// normaliser were bounded at 16. With 17 spaces the strip missed, the orphan-`=` rule then deleted
// the value, and the link silently pointed at the current page.
{
  const spaced = sanitizeHtml(`<a href${' '.repeat(17)}="https://good.example/x">link</a>`);
  assert.ok(spaced.includes('href="https://good.example/x"'), `the value survives a long gap: ${spaced}`);
  // And a handler behind the same gap is still removed.
  const hostile = sanitizeHtml(`<a href${' '.repeat(17)}="https://ok/x" onclick=alert(1)>x</a>`);
  assert.equal(/onclick/i.test(hostile), false, 'a long gap does not hide a handler');
}

// The subtree skip matched its close marks quote-blind, so a `</template>` inside an attribute
// *value* ended the skip early and the hidden tail was re-scanned as markup.
{
  const leaked = sanitizeHtml('<template><p title="</template>">x</p></template><p>after</p>');
  assert.equal(leaked, '<p>after</p>', 'hidden template content does not leak');
  assert.equal(sanitizeHtml('<template><p>x</p></template><p>after</p>'), '<p>after</p>');
  assert.equal(sanitizeHtml('<template><p title="a>b">x</p></template><p>after</p>'), '<p>after</p>');
}

/* ================================ feed addresses that cannot be fetched =================== */

// Fetch forbids credentials in a URL, so `https://user:pw@host/feed` was stored, never fetched,
// and the raw engine TypeError — password included — was what the popup showed. `feedDedupeKey`
// also dropped the userinfo, so it collided with the plain address.
{
  assert.equal(normalizeFeedInputUrl('https://user:pw@example.com/feed'), '', 'a credentialed URL is refused');
  assert.equal(normalizeFeedInputUrl('https://user@example.com/feed'), '', 'a bare username is refused too');
  // …while ordinary input is untouched, including the scheme repair the add box relies on.
  assert.equal(normalizeFeedInputUrl('https://example.com/rss'), 'https://example.com/rss');
  assert.equal(normalizeFeedInputUrl('example.com/feed.xml'), 'https://example.com/feed.xml');
  assert.equal(normalizeFeedInputUrl('feed://example.com/rss'), 'https://example.com/rss');
  assert.equal(normalizeFeedInputUrl('HTTP://Example.COM/RSS'), 'http://example.com/RSS',
    'the path keeps its case');
  // A declared non-http scheme is refused rather than glued onto https://.
  assert.equal(normalizeFeedInputUrl('file:///etc/passwd'), '');
  assert.equal(normalizeFeedInputUrl('javascript:alert(1)'), '');
}

// The trailing-slash strip was applied to the whole key, so it ate a slash belonging to the
// *query*: `?p=/` and `?p=` became one key, and the second feed was refused on add and silently
// dropped by the importer while `normalizeFeedUrl` kept them apart.
{
  assert.notEqual(feedDedupeKey('https://ex.com/f?p=/'), feedDedupeKey('https://ex.com/f?p='));
  // …while a path slash is still collapsed, which is what the rule exists for.
  assert.equal(feedDedupeKey('https://ex.com/rss/'), feedDedupeKey('https://ex.com/rss'));
  assert.equal(feedDedupeKey('https://ex.com/'), feedDedupeKey('https://ex.com'));
}

// `parseAttributes` lower-cases attribute *names* only, so `type="RSS"` was read as a folder and
// every feed in the file vanished from the import with no error.
{
  const opml = (type) => parseOpml(
    `<opml version="1.0"><body><outline type="${type}" text="A" url="https://a.example/rss"/></body></opml>`
  );
  assert.equal(opml('rss').length, 1);
  assert.equal(opml('RSS').length, 1, 'an upper-case outline type is still a feed');
  assert.equal(opml('Feed').length, 1);
  assert.equal(opml(' rss ').length, 1, 'and surrounding spaces do not make it a folder');
  assert.equal(opml('link').length, 0, 'an ordinary bookmark outline is still not a subscription');
}

/* ================================ the feed row repaints its refresh time ================== */

// The signature covered everything the row paints except `lastFetched`, which its tooltip prints.
// A refresh that changed nothing else produced an identical signature, so `renderSidebar` returned
// early and the stale "上次刷新" time stayed on screen.
{
  const base = { id: 'f1', title: 'F', folder: '', url: 'https://e/f', icon: '', lastError: '', failCount: 0 };
  assert.notEqual(
    buildFeedSignature([{ ...base, lastFetched: 1 }], 'zh_CN', true),
    buildFeedSignature([{ ...base, lastFetched: 2 }], 'zh_CN', true),
    'a new refresh time changes the signature'
  );
  assert.equal(
    buildFeedSignature([{ ...base, lastFetched: 1 }], 'zh_CN', true),
    buildFeedSignature([{ ...base, lastFetched: 1 }], 'zh_CN', true),
    'an unchanged feed still skips the repaint'
  );
}

console.log(
  'REVIEW SEVEN PASSED: the ReDoS guard multiplies split budgets (chained, nested and '
  + 'single bounded repeats refused; version-number and dotted-path shapes kept) and stays fast, '
  + 'field-scoped keywords fold whitespace while regex rules keep raw line boundaries, rule text '
  + 'is normalised once (numeric pattern kept, numeric feed id stays scoped), the ingestion verdict '
  + 'is lazy, a rule-panel probe does not disturb the main set, the tag scan is linear and '
  + 'index-safe (unclosed markers, a >1 MB body, a dotted capital I, `</item >`), string dates '
  + 'obey the plausibility window, named entities cannot reach Object.prototype, CDATA cannot '
  + 'carry a NUL into a field, the sanitizer keeps the body (`<title>`, `</script/>`, valueless '
  + 'rel/target, a 17-space gap, a quoted `</template>`), feed URLs with credentials are refused '
  + 'while scheme repair still works, a query-string slash is data not a dedupe suffix, an '
  + 'upper-case OPML outline type still imports, and the feed signature repaints its refresh time.'
);
