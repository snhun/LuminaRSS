/**
 * Regressions for the thirteenth review round — the parser / importer half.
 *
 * Rounds ten to twelve closed the ReDoS classes by rewriting regexes into cursor walks. This
 * round found four defects of the same *shape* in places those rewrites had already touched (a
 * walk whose loop had no left boundary, a tag-stripper whose character class crossed `<`), and
 * five correctness defects that are all one pattern: a value is right in one module and wrong in
 * another — Atom trims a field and RSS does not, Atom resolves `xml:base` and RSS nothing, the
 * sniffer duplicates the parser's caps as literals, the "single" dedupe rule calls a different
 * URL parser than the store.
 *
 * Every case is asserted in both directions: the broken input is fixed/refused *and* the
 * legitimate neighbour still works — a guard that fixes one by breaking the other is exactly how
 * the earlier ReDoS rounds went wrong.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const {
  parseFeed,
  FEED_MIME_TYPES,
  MAX_TITLE_CHARS,
  MAX_URL_CHARS,
} = await import('../src/lib/parser.js');
const { parseOpml } = await import('../src/lib/opml.js');
const { feedDedupeKey, normalizeFeedUrl, normalizeFeedInputUrl } = await import('../src/lib/url.js');

const ATOM = 'xmlns="http://www.w3.org/2005/Atom"';

/**
 * Assert that a workload scales linearly: `4n` must not cost 6× what `n` costs.
 *
 * The absolute times are meaningless on a loaded machine (other suites, and other agents'
 * suites, run concurrently), so only the ratio is asserted. A quadratic scan lands near 16× per
 * doubling; a linear one near 4×. Two details keep that honest at the sub-millisecond scale these
 * fixes now run at:
 *
 *  - the floor stops a 0.05 ms baseline from turning timer noise into a "ratio"; and
 *  - three rounds are measured and the *smallest* ratio is kept. Timing noise is one-sided — it
 *    can only make a run slower — so the minimum over a few attempts is the honest estimate,
 *    while a quadratic regression is 16× on every attempt.
 */
function assertScalesLinearly(label, build, run, small = 4000, factor = 4) {
  const big = small * factor;
  const time = (n) => {
    // One warm-up so the JIT has seen the shape before the measurement.
    run(build(Math.floor(small / 2)));
    const started = performance.now();
    run(build(n));
    return performance.now() - started;
  };
  let best = Infinity;
  let detail = '';
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const smallMs = Math.max(time(small), 0.5);
    const bigMs = time(big);
    const ratio = bigMs / smallMs;
    detail = `${small} markers took ${smallMs.toFixed(1)} ms but ${big} took ${bigMs.toFixed(1)} ms (${ratio.toFixed(1)}x for ${factor}x input)`;
    best = Math.min(best, ratio);
    if (best <= factor * 1.5) break;
  }
  assert.ok(best < 6, `${label}: ${detail} — that is quadratic`);
}

console.log('review-thirteen: parser cost, RSS trimming, namespace prefixes, OPML types, feed keys');

/* ============ 1. `stripElementBlocks` stops the tag walk at `<` ============================ */
//
// The walk that finds a tag's `>` honoured quotes, `>` and EOF — but not `<`. A tag body never
// contains `<` outside a quoted value, so `<image ` repeated (with a single `>` at the very end)
// made the walk rescan to EOF from every opener, and the `missFrom` memo could not help: it is
// only consulted *after* the walk. Measured on this module before the fix: n=2 000 33 ms,
// 4 000 107 ms, 8 000 417 ms, 16 000 1 301 ms — 4× per doubling, i.e. tens of minutes of a
// blocked service worker at the 5 MB feed ceiling. The same shape with `<source ` inside one
// Atom `<entry>` is identical, because one function serves both strips.
{
  assertScalesLinearly(
    'RSS: a channel header of unclosed <image openers',
    (n) => `<rss version="2.0"><channel><title>C</title>${'<image '.repeat(n)}>`
      + '<item><title>I</title></item></channel></rss>',
    (xml) => parseFeed(xml, 'https://f.test/r')
  );
  assertScalesLinearly(
    'Atom: one <entry> full of unclosed <source openers',
    (n) => `<feed ${ATOM}><title>T</title><entry><title>E</title><id>1</id>`
      + `${'<source '.repeat(n)}></entry></feed>`,
    (xml) => parseFeed(xml, 'https://f.test/a')
  );

  // The well-formed shapes the walk already handled must be untouched.
  const selfClosing = parseFeed(
    '<rss version="2.0"><channel><title>C</title><image/><link>https://site.test/</link>'
    + '<item><title>I</title></item></channel></rss>',
    'https://f.test/r'
  );
  assert.equal(selfClosing.siteUrl, 'https://site.test/', 'a self-closing <image/> is still removed on its own');

  const quoted = parseFeed(
    `<feed ${ATOM}><title>T</title><entry><source href="a>b"><title>X</title></source>`
    + '<title>Real</title><id>1</id></entry></feed>',
    'https://f.test/a'
  );
  assert.equal(quoted.items[0].title, 'Real', 'a quoted ">" inside the block still does not end the tag');

  const unclosed = parseFeed(
    `<feed ${ATOM}><title>T</title><entry><source><title>Kept</title><title>Second</title>`
    + '<id>1</id></entry></feed>',
    'https://f.test/a'
  );
  assert.equal(unclosed.items[0].title, 'Kept', 'an unclosed opener is still left alone, as the regex left it');
}

/* ============ 2. `plainTitle` strips a tag body without crossing `<` ====================== */
//
// `/<[^>]*>/g` let the body run across `<`, so at every `<` of `'<'.repeat(n)` the scan ran to
// the end of the text looking for a `>` that is not there and then backtracked. Measured before
// the fix: 5 000 → 7.4 ms, 20 000 → 107 ms, 40 000 → 440 ms. The 512-character clamp runs
// *after* this call, so it bounded nothing.
{
  assertScalesLinearly(
    'Atom: a type="html" title made of "<"',
    (n) => `<feed ${ATOM}><title>T</title><entry><title type="html">${'<'.repeat(n)}</title>`
      + '<id>1</id></entry></feed>',
    (xml) => parseFeed(xml, 'https://f.test/a')
  );

  const flat = (tag) => parseFeed(
    `<feed ${ATOM}><title>T</title><entry>${tag}<id>1</id></entry></feed>`,
    'https://f.test/a'
  ).items[0].title;
  assert.equal(flat('<title type="html">A &lt;b&gt;bold&lt;/b&gt; claim</title>'), 'A bold claim', '<b>/</b> are still stripped');
  assert.equal(flat('<title type="xhtml"><div xmlns="http://www.w3.org/1999/xhtml">X<b>y</b></div></title>'), 'X y', 'the xhtml wrapper still comes off');
  // A lone `<` with no `>` is text, not an opening tag: it must keep its characters.
  assert.equal(flat('<title type="html">A &lt; b</title>'), 'A < b', '"A < b" is still kept verbatim');
  assert.equal(flat('<title>A &lt; b</title>'), 'A < b', 'and so is the plain-text spelling');
}

/* ============ 3. RSS fields are trimmed *after* `restore()` ============================== */
//
// `firstTagText` trims the *masked* text, where a CDATA section is a placeholder — never empty —
// so "skip an empty element" never fired for a whitespace-only section. The item below produced
// title "   " (truthy, so it beat `|| 'Untitled'`), author "  ", and a `content:encoded` of
// spaces that suppressed the usable `<description>`: a blank reading pane. Atom already trims.
{
  const broken = parseFeed(
    '<rss version="2.0"><channel><title>C</title><item>'
    + '<title><![CDATA[   ]]></title><link>https://a.test/1</link>'
    + '<description>REAL SUMMARY</description>'
    + '<content:encoded><![CDATA[   ]]></content:encoded>'
    + '<dc:creator><![CDATA[  ]]></dc:creator></item></channel></rss>',
    'https://f.test/r'
  );
  assert.equal(broken.items[0].title, 'Untitled', 'a whitespace-only CDATA title falls back to Untitled');
  assert.equal(broken.items[0].author, '', 'a whitespace-only CDATA author is no byline at all');
  assert.equal(broken.items[0].content, 'REAL SUMMARY', 'a blank content:encoded lets the description through');
  assert.equal(broken.items[0].summary, 'REAL SUMMARY', 'and the summary is the description');
  assert.equal(broken.items[0].link, 'https://a.test/1', 'the link is unaffected');

  // The feed title has the same fallback, and it is evaluated after the trim.
  const namelessFeed = parseFeed(
    '<rss version="2.0"><channel><title><![CDATA[\t ]]></title><item><title>I</title></item></channel></rss>',
    'https://f.test/r'
  );
  assert.equal(namelessFeed.title, 'https://f.test/r', 'a whitespace-only channel title falls back to the feed URL');

  // Ordinary values are unchanged, and surrounding whitespace is gone.
  const ordinary = parseFeed(
    '<rss version="2.0"><channel><title>  C  </title><description>  D  </description>'
    + '<item><title>  T  </title><link>https://a.test/1</link><dc:creator>  Jane  </dc:creator>'
    + '<description>  S  </description></item></channel></rss>',
    'https://f.test/r'
  );
  assert.equal(ordinary.title, 'C', 'the channel title is trimmed');
  assert.equal(ordinary.description, 'D', 'the channel description is trimmed');
  assert.equal(ordinary.items[0].title, 'T', 'the item title is trimmed');
  assert.equal(ordinary.items[0].author, 'Jane', 'the author is trimmed');
  assert.equal(ordinary.items[0].summary, 'S', 'the summary is trimmed');

  // `firstTagText` itself must keep skipping a genuinely empty element, or the trim fix would
  // turn `<title></title>` into a title of nothing instead of looking at the next one.
  const skipped = parseFeed(
    '<rss version="2.0"><channel><title>C</title><item><title></title>'
    + '<title>Second</title><link>https://a.test/1</link></item></channel></rss>',
    'https://f.test/r'
  );
  assert.equal(skipped.items[0].title, 'Second', 'an empty <title> still does not win over a populated one');

  // Atom was already correct — pinned so the RSS fix cannot drift the two apart later.
  const atom = parseFeed(
    `<feed ${ATOM}><title>T</title><entry><title><![CDATA[   ]]></title><id>1</id>`
    + '<link rel="alternate" href="https://a.test/1"/><author><name><![CDATA[  ]]></name></author></entry></feed>',
    'https://f.test/a'
  );
  assert.equal(atom.items[0].title, 'Untitled', 'Atom: a whitespace-only title is still Untitled');
  assert.equal(atom.items[0].author, '', 'Atom: a whitespace-only author name is still no byline');
}

/* ============ 4. namespace prefixes are resolved by URI, not by spelling ================== */
//
// An XML prefix is an arbitrary label; only the URI identifies the namespace. Both readers
// hard-coded `content:encoded`, `dc:creator`, `dc:date`, `itunes:summary`, `itunes:author` and
// `media:description`, so a valid RSS 2.0 document declaring
// `xmlns:c="http://purl.org/rss/1.0/modules/content/"` and writing `<c:encoded>` parsed as if it
// had no body, and a `dc:date` under another prefix left the item *undated* — which is stored as
// "now", so it sorted as the newest article on every single parse.
{
  const aliased = parseFeed(
    '<rss version="2.0"'
    + ' xmlns:c="http://purl.org/rss/1.0/modules/content/"'
    + ' xmlns:d="http://purl.org/dc/elements/1.1/"'
    + ' xmlns:i="http://www.itunes.com/dtds/podcast-1.0.dtd"'
    + ' xmlns:m="http://search.yahoo.com/mrss/"><channel><title>C</title>'
    + '<item><title>I</title><link>https://a.test/1</link>'
    + '<c:encoded><![CDATA[<p>BODY</p>]]></c:encoded><d:creator>Jane</d:creator>'
    + '<d:date>2024-05-01T09:00:00Z</d:date></item>'
    + '<item><title>J</title><link>https://a.test/2</link><m:description>MEDIA</m:description>'
    + '<d:creator>Bob</d:creator><i:author>POD</i:author></item></channel></rss>',
    'https://f.test/r'
  );
  assert.equal(aliased.items[0].content, '<p>BODY</p>', 'a content module under another prefix is still the body');
  assert.equal(aliased.items[0].author, 'Jane', 'Dublin Core creator under another prefix is still the author');
  assert.equal(
    aliased.items[0].publishedAt,
    Date.parse('2024-05-01T09:00:00Z'),
    'Dublin Core date under another prefix still dates the item (an undated item becomes "now")'
  );
  assert.equal(aliased.items[1].summary, 'MEDIA', 'Media RSS description under another prefix is read');
  assert.equal(aliased.items[1].author, 'Bob', 'and the conventional spelling still wins over an alias');

  // A prefix bound to a *different* URI must not become an alias.
  const otherUri = parseFeed(
    '<rss version="2.0" xmlns:c="https://example.test/not-the-content-module/"><channel><title>C</title>'
    + '<item><title>I</title><link>https://a.test/1</link><c:encoded>WRONG NS</c:encoded>'
    + '<description>REAL</description></item></channel></rss>',
    'https://f.test/r'
  );
  assert.equal(otherUri.items[0].content, 'REAL', 'a prefix bound to a different URI is not a content module');

  // Conventional spelling first when both are present.
  const both = parseFeed(
    '<rss version="2.0" xmlns:c="http://purl.org/rss/1.0/modules/content/"><channel><title>C</title>'
    + '<item><title>I</title><link>https://a.test/1</link>'
    + '<content:encoded>CONVENTIONAL</content:encoded><c:encoded>ALIAS</c:encoded></item></channel></rss>',
    'https://f.test/r'
  );
  assert.equal(both.items[0].content, 'CONVENTIONAL', 'the conventional prefix stays the first candidate');

  // A document that declares nothing parses byte-identically: the conventional spellings work.
  const plain = parseFeed(
    '<rss version="2.0"><channel><title>C</title><item><title>I</title><link>https://a.test/1</link>'
    + '<content:encoded>B</content:encoded><dc:creator>Jane</dc:creator>'
    + '<dc:date>2024-05-01T09:00:00Z</dc:date></item></channel></rss>',
    'https://f.test/r'
  );
  assert.equal(plain.items[0].content, 'B', 'the conventional content:encoded still works');
  assert.equal(plain.items[0].author, 'Jane', 'the conventional dc:creator still works');
  assert.equal(plain.items[0].publishedAt, Date.parse('2024-05-01T09:00:00Z'), 'the conventional dc:date still works');

  // Atom reads `dc:creator`/`dc:date` too — same rule, same aliases.
  const atom = parseFeed(
    `<feed ${ATOM} xmlns:q="http://purl.org/dc/elements/1.1/"><title>T</title>`
    + '<entry><id>1</id><title>E</title><link rel="alternate" href="https://a.test/1"/>'
    + '<q:creator>Zed</q:creator><q:date>2024-05-01T09:00:00Z</q:date>'
    + '<content type="html">&lt;p&gt;x&lt;/p&gt;</content></entry></feed>',
    'https://f.test/a'
  );
  assert.equal(atom.items[0].author, 'Zed', 'Atom: dc:creator under another prefix is the byline');
  assert.equal(atom.items[0].publishedAt, Date.parse('2024-05-01T09:00:00Z'), 'Atom: dc:date under another prefix dates the entry');
}

/* ============ 5. OPML 1.0 `url=` is honoured for every feed type ========================== */
//
// `type="atom"` and `type="rdf"` outlines are exactly the two other formats this module parses,
// but only `rss`/`feed` were accepted — so those outlines were dropped *silently*: the outline
// has a `url=`, so it was neither imported as a feed nor kept as a folder.
{
  const opml = (attrs) => parseOpml(
    `<opml version="1.0"><body><outline ${attrs} text="A" url="https://a.example/rss"/></body></opml>`
  );
  for (const type of ['rss', 'feed', 'atom', 'rdf', 'rss1', 'rss2', 'RSS', ' Atom ']) {
    assert.equal(opml(`type="${type}"`).length, 1, `type="${type}" with url= is a feed`);
  }
  for (const type of ['link', 'include', '']) {
    assert.equal(opml(`type="${type}"`).length, 0, `type="${type}" with url= is still not a subscription`);
  }
  assert.equal(
    parseOpml('<opml version="1.0"><body><outline text="A" url="https://a.example/rss"/></body></opml>').length,
    0,
    'an outline with no type at all stays a folder'
  );
  // `xmlUrl=` is unaffected, and a `type="atom"` outline still yields the same shape.
  const atomOutline = opml('type="atom"');
  assert.equal(atomOutline[0].url, 'https://a.example/rss', 'the address is read from url=');
  assert.equal(atomOutline[0].title, 'A', 'and the title from the outline');
  assert.equal(
    parseOpml('<opml version="2.0"><body><outline type="link" text="Blog" xmlUrl="https://a.example/rss"/></body></opml>').length,
    1,
    'xmlUrl= is a feed declaration whatever the type says'
  );
}

/* ============ 6. `stripNamespacePrefix` escapes the prefix =============================== */
//
// The prefix comes from the root element's name and an NCName may contain `.`, so `<a.b:feed>`
// compiled to `/<(\/?)a.b:/` — the `.` matched any character, and the rewrite also stripped
// `<axb:title>` / `<axb:link>` from a *different* namespace. Those foreign elements then became
// the feed's title and the entry's link.
{
  const feed = parseFeed(
    '<a.b:feed xmlns:a.b="http://www.w3.org/2005/Atom" xmlns:axb="https://foreign.test/ns">'
    + '<a.b:title>REAL FEED</a.b:title>'
    + '<axb:title>FOREIGN TITLE</axb:title><axb:link rel="alternate" href="https://foreign.test/"/>'
    + '<a.b:entry><a.b:id>1</a.b:id><a.b:title>REAL ENTRY</a.b:title>'
    + '<a.b:link rel="alternate" href="https://a.test/1"/>'
    + '<a.b:content type="html">&lt;p&gt;x&lt;/p&gt;</a.b:content></a.b:entry></a.b:feed>',
    'https://f.test/a'
  );
  assert.equal(feed.title, 'REAL FEED', 'a dotted prefix is still stripped from the real root');
  assert.equal(feed.siteUrl, '', 'a foreign <axb:link> is not rewritten into the feed site');
  assert.equal(feed.items[0].title, 'REAL ENTRY', 'nor into the entry title');
  assert.equal(feed.items[0].link, 'https://a.test/1', 'nor into the entry link');
  assert.equal(feed.items.length, 1, 'and the entry is still found');

  // Ordinary prefixes are unchanged.
  for (const prefix of ['atom', 'a']) {
    const plain = parseFeed(
      `<${prefix}:feed xmlns:${prefix}="http://www.w3.org/2005/Atom"><${prefix}:title>T</${prefix}:title>`
      + `<${prefix}:entry><${prefix}:id>1</${prefix}:id><${prefix}:title>E</${prefix}:title>`
      + `<${prefix}:link rel="alternate" href="https://a.test/1"/></${prefix}:entry></${prefix}:feed>`,
      'https://f.test/a'
    );
    assert.equal(plain.title, 'T', `${prefix}: feed title is stripped`);
    assert.equal(plain.items[0].title, 'E', `${prefix}: entry title is stripped`);
    assert.equal(plain.items[0].link, 'https://a.test/1', `${prefix}: entry link is stripped`);
  }
}

/* ============ 7. Atom author inheritance needs *no* <author> element ===================== */
//
// RFC 4287 §4.1.2: the feed-level author is inherited only into entries that contain no
// `<author>` element. The chain was `entry author || dc:creator || feedAuthor`, and
// `authorNameFrom` returns '' for an `<author>` that holds only a `<uri>` — so an entry that
// deliberately declared a nameless author was credited to the feed owner.
{
  const feed = (entryBody) => `<feed ${ATOM}><title>T</title>`
    + '<author><name>Feed Owner</name></author><entry><id>1</id><title>E</title>'
    + '<link rel="alternate" href="https://a.test/1"/>'
    + `${entryBody}</entry></feed>`;
  const authorOf = (entryBody) => parseFeed(feed(entryBody), 'https://f.test/a').items[0].author;

  assert.equal(authorOf('<author><name>Jane</name></author>'), 'Jane', 'an entry <author> wins');
  assert.equal(
    authorOf('<author><uri>https://a.test/jane</uri></author>'),
    '',
    'a nameless entry <author> means no byline, not the feed owner'
  );
  assert.equal(
    authorOf('<author><email>jane@a.test</email></author>'),
    'jane@a.test',
    'an email-only entry author is still a byline'
  );
  assert.equal(authorOf('<dc:creator>Bob</dc:creator>'), 'Bob', 'dc:creator still beats the inherited author');
  assert.equal(authorOf(''), 'Feed Owner', 'an entry with no <author> still inherits the feed author');
  assert.equal(
    parseFeed(
      `<feed ${ATOM}><title>T</title><entry><id>1</id><title>E</title>`
      + '<link rel="alternate" href="https://a.test/1"/></entry></feed>',
      'https://f.test/a'
    ).items[0].author,
    '',
    'no entry author and no feed author is still no byline'
  );
}

/* ============ 8. `xml:base` on the entry, resolved against the feed's ===================== */
//
// RFC 4287 §2 allows `xml:base` on any element; only the root `<feed>`'s was read, so an entry
// that declared its own base (an aggregator re-hosting posts on a CDN prefix) resolved
// `posts/2.html` against the site and every "open original" click 404'd.
{
  const feed = (entryAttrs) => `<feed ${ATOM} xml:base="https://cdn.a.test/blog/"><title>T</title>`
    + '<link rel="alternate" href="https://a.test/"/>'
    + `<entry${entryAttrs}><id>1</id><title>P</title>`
    + '<link rel="alternate" href="posts/1.html"/></entry></feed>';
  assert.equal(
    parseFeed(feed(' xml:base="https://other.test/x/"'), 'https://feed.test/rss').items[0].link,
    'https://other.test/x/posts/1.html',
    'an entry base replaces the feed base'
  );
  assert.equal(
    parseFeed(feed(' xml:base="rel/"'), 'https://feed.test/rss').items[0].link,
    'https://cdn.a.test/blog/rel/posts/1.html',
    'a relative entry base is itself resolved against the feed base'
  );
  assert.equal(
    parseFeed(feed(''), 'https://feed.test/rss').items[0].link,
    'https://cdn.a.test/blog/posts/1.html',
    'the root base still applies when the entry declares none (review-ten)'
  );

  // Item ids key on the link *as declared*, so a feed without entry-level bases keeps its ids.
  const idOf = (xml) => parseFeed(xml, 'https://feed.test/rss').items[0].id;
  const withRootBase = idOf(feed(''));
  const withoutAnyBase = idOf(feed('').replace(' xml:base="https://cdn.a.test/blog/"', ''));
  assert.equal(withRootBase, withoutAnyBase, 'xml:base does not re-key an item');
}

/* ============ 9. the tab sniffer uses the parser's caps, not copies of them ============== */
//
// `detectActiveTabFeeds` hard-coded 512 / 4096 / 64 while `parser.js` exports the first two, so
// changing a limit left the sniffer enforcing the old one — the drift the MIME list had already
// suffered. The injected function is serialised into the page and cannot close over module scope,
// so the caps have to arrive as arguments.
{
  const FEED_MIME = 'application/rss+xml';
  const element = (attrs) => ({
    textContent: '',
    getAttribute: (name) => (Object.hasOwn(attrs, name) ? attrs[name] : null),
  });
  let captured = null;
  globalThis.chrome = {
    runtime: { id: 'test-extension' },
    tabs: { query: async () => ([{ id: 3, url: 'https://site.test/post', active: true }]) },
    scripting: {
      executeScript: async ({ func, args = [] }) => {
        captured = { func, args };
        return [{ frameId: 0, result: [] }];
      },
    },
  };
  globalThis.document = {
    baseURI: 'https://site.test/post',
    title: 'Blog',
    querySelectorAll: (selector) => (selector.startsWith('link')
      ? [element({ href: '/feed.xml', type: FEED_MIME, title: 'x'.repeat(MAX_TITLE_CHARS * 4) })]
      : []),
  };
  const { detectActiveTabFeeds } = await import('../src/lib/browser-api.js');
  assert.deepEqual(await detectActiveTabFeeds(), [], 'the wrapper still reports "inspected, nothing advertised"');

  assert.ok(captured, 'the injected function was handed to executeScript');
  assert.deepEqual(captured.args[0], FEED_MIME_TYPES, 'the MIME list is still passed through');
  assert.equal(captured.args[1], MAX_TITLE_CHARS, 'MAX_TITLE_CHARS is passed, not duplicated');
  assert.equal(captured.args[2], MAX_URL_CHARS, 'MAX_URL_CHARS is passed, not duplicated');

  // Feeding the real injected function a page-controlled title proves the arguments are what it
  // enforces — and that the caps are the parser's numbers, not a literal in this file.
  const injected = captured.func(...captured.args);
  assert.equal(injected.length, 1, 'the anchor/link is discovered');
  assert.equal(injected[0].url, 'https://site.test/feed.xml', 'the address is resolved and accepted');
  assert.equal(injected[0].title.length, MAX_TITLE_CHARS, `a page title is capped at ${MAX_TITLE_CHARS} characters`);
  assert.equal(injected[0].title, 'x'.repeat(MAX_TITLE_CHARS), 'and the cap is applied, not just passed');

  // Source-level: the caps must not reappear as literals inside the injected function.
  const src = read('src/lib/browser-api.js');
  const injectedSrc = src.slice(
    src.indexOf('func: (feedMimeTypes'),
    src.indexOf('return found;', src.indexOf('func: (feedMimeTypes'))
  );
  assert.match(injectedSrc, /const MAX_TITLE = maxTitleChars;/, 'the title cap comes from the argument');
  assert.match(injectedSrc, /const MAX_URL = maxUrlChars;/, 'the URL cap comes from the argument');
  assert.match(injectedSrc, /const MAX_TYPE = 64;/, 'the MIME-type cap stays a named local constant');
  assert.ok(!/MAX_(?:TITLE|URL) = \d+/.test(injectedSrc), 'neither parser cap is hard-coded again');
  assert.match(src, /args: \[FEED_MIME_TYPES, MAX_TITLE_CHARS, MAX_URL_CHARS\]/, 'both constants ride in args');
  delete globalThis.document;
  delete globalThis.chrome;
}

/* ============ 10. `feedDedupeKey` is one rule for every stored form ====================== */
//
// The function documents itself as "the single rule every duplicate check uses", but it called
// plain `new URL`, so a scheme-less address produced a key that could never equal the stored form:
// `a.test:8080/f` parsed as protocol `a.test:` and hashed as `a.test://8080/f`, while the store
// holds `https://a.test:8080/f`. No current caller passed one — and that is the point.
{
  assert.equal(
    feedDedupeKey('a.test:8080/f'),
    feedDedupeKey('https://a.test:8080/f'),
    'a scheme-less host:port address shares the key of its stored form'
  );
  assert.equal(
    feedDedupeKey('a.test:8080/f'),
    'https://a.test:8080/f',
    'and that key is the stored address itself'
  );
  assert.equal(
    feedDedupeKey(normalizeFeedInputUrl('a.test:8080/f')),
    feedDedupeKey('a.test:8080/f'),
    'the repair is idempotent'
  );
  // An already-normalised http(s) URL produces exactly the key it produced before.
  assert.equal(feedDedupeKey('https://ex.com/rss/'), 'https://ex.com/rss', 'the stored form is keyed as before');
  assert.equal(feedDedupeKey('https://EX.com/rss#frag'), 'https://ex.com/rss', 'host case and fragments as before');
  assert.equal(
    feedDedupeKey('https://ex.com/rss'),
    feedDedupeKey(normalizeFeedUrl('https://EX.com/rss#x')),
    'a normalised key is stable'
  );
  // Genuinely different addresses stay different.
  assert.notEqual(feedDedupeKey('https://ex.com/a'), feedDedupeKey('https://ex.com/b'));
  assert.notEqual(feedDedupeKey('https://ex.com/f?p=/'), feedDedupeKey('https://ex.com/f?p='));
  assert.notEqual(feedDedupeKey('https://ex.com/RSS'), feedDedupeKey('https://ex.com/rss'));
  // Nothing usable yields '' — every caller already skips an empty key.
  assert.equal(feedDedupeKey(''), '', 'nothing yields nothing');
  assert.equal(feedDedupeKey('   '), '', 'whitespace yields nothing');
  assert.equal(feedDedupeKey(null), '', 'null yields nothing');
  assert.equal(feedDedupeKey('javascript:alert(1)'), '', 'a non-fetchable scheme yields nothing');
}

console.log('REVIEW THIRTEEN PARSER PASSED: `stripElementBlocks` ends the tag walk at `<` and a type="html" title is stripped without crossing `<` (both linear, 4k vs 16k), RSS trims its feed/item title, author, description and content:encoded *after* `restore()` so whitespace-only CDATA loses to the fallbacks, namespace prefixes resolve by URI (content module, Dublin Core, iTunes, Media RSS; a foreign URI never aliases and the conventional spelling still wins), OPML 1.0 `url=` is honoured for rss/feed/atom/rdf/rss1/rss2 while link/include/no-type stay folders, `stripNamespacePrefix` escapes a dotted prefix so a foreign namespace cannot supply the title or the link, a nameless entry <author> no longer borrows the feed owner while an entry without one still inherits, per-entry xml:base resolves against the feed base without re-keying ids, the tab sniffer takes MAX_TITLE_CHARS/MAX_URL_CHARS from the parser instead of a copy, and a scheme-less address now shares a dedupe key with its stored form.');
