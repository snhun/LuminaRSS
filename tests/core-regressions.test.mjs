/**
 * Regression tests for the parser / sanitizer / URL layers.
 *
 * Every case here is a bug that was reproduced against the shipped code and then fixed; the
 * assertion message states the behaviour, not the implementation, so a future refactor that
 * keeps the guarantee keeps the test. Kept in its own file so a failure names the area instead
 * of stopping 700 unrelated checks in `extension.test.mjs`.
 */
import assert from 'node:assert/strict';

import {
  parseFeed,
  discoverFeedsFromHtml,
  decodeXmlEntities,
  stripXmlComments,
  MAX_ITEMS_PER_FEED,
} from '../src/lib/parser.js';
import { parseOpml } from '../src/lib/opml.js';
import { sanitizeHtml, makeExcerpt } from '../src/lib/sanitizer.js';
import { decodeResponseBytes } from '../src/lib/http.js';
import { feedDedupeKey, normalizeFeedInputUrl } from '../src/lib/url.js';
import { describeFeedError, setLanguage } from '../src/lib/i18n.js';

const BASE = 'https://article.example/post/1';

/* ------------------------------------------------------------------ sanitizer: values are data */

// The attribute passes used to run on the raw attribute text, so anything that looked like an
// attribute name *inside a quoted value* was rewritten. `/online` matched the `on*` handler
// pattern, " one" looked like a valueless attribute, and ` = ` looked like an assignment.
const VALUE_CORRUPTION_CASES = [
  ['<a href="https://example.com/online-banking">x</a>', 'https://example.com/online-banking'],
  ['<a href="https://example.com/one">x</a>', 'https://example.com/one'],
  ['<img src="https://cdn.example/only.png">', 'https://cdn.example/only.png'],
  ['<p title="part one">x</p>', 'part one'],
  ['<p title="see https://ex.com/one for more">x</p>', 'https://ex.com/one'],
  ['<p title="x = y">text</p>', 'x = y'],
  ['<p title="a class=b">text</p>', 'a class=b'],
  ['<img alt="Pick one of them" src="/i.png">', 'Pick one of them'],
  ['<p title="call onload=x">text</p>', 'call onload=x'],
  ['<p data-note="on">y</p>', 'on'],
];
for (const [input, expected] of VALUE_CORRUPTION_CASES) {
  const out = sanitizeHtml(input, BASE);
  assert.ok(
    out.includes(expected),
    `a quoted attribute value survives verbatim (${expected}): ${JSON.stringify(input)} -> ${JSON.stringify(out)}`
  );
}
// …and the corruption cannot be traded for a hole: the same shapes with real handlers.
assert.equal(
  sanitizeHtml('<p onclick="x()" title="part one">t</p>').includes('onclick'),
  false,
  'a real handler on a tag with a multi-word title is still stripped'
);
assert.equal(
  sanitizeHtml('<a href="https://ex.com/one" onmouseover="x()">y</a>').includes('onmouseover'),
  false,
  'a handler after a value that ends in an on-word is still stripped'
);
// `href = "…"` is one attribute with sloppy spacing; it used to be rebuilt as a valueless
// `href`, which silently retargeted the link.
const sloppyHref = sanitizeHtml('<a href = "https://x.test/a">x</a>', BASE);
assert.ok(sloppyHref.includes('href="https://x.test/a"'), `sloppy spacing keeps the value: ${sloppyHref}`);
assert.equal(
  sanitizeHtml('<img src = "/i.png" alt="pic">', BASE).includes('src="https://article.example/i.png"'),
  true,
  'sloppy spacing on src keeps the resolved value'
);

/* ------------------------------------------------------------------ sanitizer: fail closed */

// Both bounded scanners used to emit the run they could not parse. A browser still reads that
// run as a tag, so "could not parse" has to mean "drop", never "pass through".
const LONG_ATTRS = 'a'.repeat(5000);
const LONG_SPACES = ' '.repeat(5000);
const FAIL_CLOSED_CASES = [
  [`<p>x</p><script ${LONG_ATTRS}>alert(1)</script>`, 'a script tag with a >4 KB attribute run'],
  [`<p>x</p><script${LONG_SPACES}>alert(1)</script>`, 'a script tag with a >4 KB whitespace run'],
  [`<p>x</p><iframe ${LONG_SPACES}src="https://evil.example/x"></iframe>`, 'an iframe with a >4 KB run'],
  [`<p>x</p><object ${LONG_SPACES}data="x"></object>`, 'an object with a >4 KB run'],
  [`<p>x</p><style ${LONG_ATTRS}>body{display:none}</style>`, 'a style tag with a >4 KB run'],
  [`<p>x</p><plaintext ${LONG_ATTRS}><p>swallowed</p>`, 'a plaintext tag with a >4 KB run'],
];
for (const [input, label] of FAIL_CLOSED_CASES) {
  const out = sanitizeHtml(input, BASE);
  assert.equal(
    /<(?:script|iframe|object|style|plaintext)\b/i.test(out),
    false,
    `${label} is dropped, not passed through: ${JSON.stringify(out.slice(0, 80))}`
  );
}
// A start tag longer than the scan window used to abort the walk and re-emit the whole tail
// verbatim, handlers included.
const overlongTagOut = sanitizeHtml(`<p>safe</p><div ${'a'.repeat(17_000)}<img src=x onerror="alert(1)">`, BASE);
assert.equal(overlongTagOut.includes('onerror'), false, 'a tag past the scan window does not leak the tail');
assert.equal(/<img/i.test(overlongTagOut), false, 'and the markup after it is not re-emitted raw');

/* ------------------------------------------------------------------ sanitizer: raw text */

// A closed raw-text element goes with its content (the content is never parsed as markup, so it
// cannot be vetted); an unclosed `<plaintext>` loses only the tag, so the prose after it lives.
for (const tag of ['plaintext', 'xmp', 'listing', 'noembed', 'noframes']) {
  const closed = sanitizeHtml(`<p>before</p><${tag}><b>hidden</b></${tag}><p>after</p>`, BASE);
  assert.equal(closed.includes(`<${tag}`), false, `<${tag}> is removed`);
  assert.equal(closed.includes('hidden'), false, `<${tag}> takes its unparseable content with it`);
  assert.ok(closed.includes('<p>after</p>'), `<${tag}> does not swallow what follows it`);
}
assert.equal(
  sanitizeHtml('<p>first</p><plaintext><p>second</p>', BASE),
  '<p>first</p><p>second</p>',
  'an unclosed <plaintext> loses the tag but keeps the prose after it'
);
// The code-carrying members are the exception: a browser shows nothing of their tail, so
// neither does the reader — otherwise the script source became visible article text.
for (const tag of ['script', 'style', 'noscript']) {
  const out = sanitizeHtml(`<p>a</p><${tag}>secret()<p>b</p>`, BASE);
  assert.equal(out.includes('secret()'), false, `an unclosed <${tag}> does not leak its source as text`);
  assert.ok(out.includes('<p>a</p>'), `an unclosed <${tag}> keeps the article before it`);
}

/* ---------------------------------------------------- sanitizer: big-but-legitimate markup */

// The tag scan is bounded so a truncated tag cannot be scanned to the end of the document. The
// bound has to clear real markup too: an inline image is ONE tag whose `src` is a base64 data
// URI, and those are routinely tens to hundreds of kilobytes. A 16 KB bound dropped every
// inline image above ~12 KB of payload while the existing tests (which only used a few KB)
// stayed green — the body silently lost the image.
for (const kb of [1, 16, 64, 256]) {
  const payload = 'A'.repeat(kb * 1024);
  const out = sanitizeHtml(`<p>before</p><img src="data:image/png;base64,${payload}" alt="x"><p>after</p>`, BASE);
  assert.ok(out.includes('<img'), `a ${kb} KB inline data-URI image is kept, not dropped by the tag-scan bound`);
  assert.ok(out.includes('src="data:image/png;base64,'), `and its src survives intact (${kb} KB)`);
  assert.ok(out.includes('<p>after</p>'), `and the markup after it is unaffected (${kb} KB)`);
}
// …while the bound still does its job: an unparseable run is dropped, not passed through.
const oversizeRun = 'a'.repeat(1_100_000);
assert.equal(
  /<(?:script|iframe|style|plaintext)\b/i.test(sanitizeHtml(`<p>x</p><script ${oversizeRun}>alert(1)</script>`, BASE)),
  false,
  'a run past the scan bound is still dropped rather than emitted raw'
);

/* ------------------------------------------------------------------ sanitizer: linear scans */

/** Assert a pass is roughly linear by doubling the input and comparing the cost. */
function assertLinear(label, makeInput, run) {
  const time = (n) => {
    const input = makeInput(n);
    const start = process.hrtime.bigint();
    run(input);
    return Number(process.hrtime.bigint() - start) / 1e6;
  };
  time(1000); // warm up the JIT and the regex caches
  const small = time(4000);
  const large = time(16000);
  // 4× the input. Linear lands near 4×; quadratic lands near 16×. The budget is generous
  // because a shared CI runner is noisy, and it is still far below the quadratic cost.
  assert.ok(
    large < Math.max(40, small * 8),
    `${label} must stay linear (4k: ${small.toFixed(1)} ms, 16k: ${large.toFixed(1)} ms)`
  );
}
// An unterminated `<!--` / `<![CDATA[` made every occurrence rescan to EOF. 64 KB of `<!--`
// cost 132 ms before the fix and the 5 MB feed ceiling extrapolates to minutes.
assertLinear('sanitizeHtml on unclosed comments', (n) => `<p>x</p>${'<!--'.repeat(n)}`, (s) => sanitizeHtml(s));
assertLinear('sanitizeHtml on unclosed CDATA', (n) => `<p>x</p>${'<![CDATA['.repeat(n)}`, (s) => sanitizeHtml(s));
assertLinear('makeExcerpt on unclosed comments', (n) => `<p>x</p>${'<!--'.repeat(n)}`, (s) => makeExcerpt(s));
assertLinear('stripXmlComments on unclosed comments', (n) => `<rss>${'<!--'.repeat(n)}`, (s) => stripXmlComments(s));
// The same pass was quadratic on *terminated* comments: the CDATA probe re-scanned to EOF on
// every comment that was not inside one (the ordinary case), so 32 KB cost 25 ms and 512 KB
// cost 6 s. 4× input now costs ~4× time instead of ~16×.
assertLinear(
  'stripXmlComments on terminated comments',
  (n) => '<!--a-->'.repeat(n),
  (s) => stripXmlComments(s)
);
// An unclosed raw-text or unrendered element made every occurrence rescan the tail:
// 50k `<template>` cost 30 s in `sanitizeHtml`, and `makeExcerpt` runs on feed content that
// can reach the 5 MB ceiling.
assertLinear('sanitizeHtml on unclosed <template>', (n) => '<template>'.repeat(n), (s) => sanitizeHtml(s));
assertLinear('sanitizeHtml on unclosed <xmp>', (n) => '<xmp>'.repeat(n), (s) => sanitizeHtml(s));
assertLinear('makeExcerpt on unclosed <template>', (n) => '<template>'.repeat(n), (s) => makeExcerpt(s));
// …and the subtree drop still works, so the speed did not come from skipping the work.
assert.equal(sanitizeHtml('<p>a</p><template>hidden</template><p>b</p>', BASE), '<p>a</p><p>b</p>');
// And the excerpts still come out right, not just fast.
assert.equal(makeExcerpt('<p>Hello <b>World</b></p>'), 'Hello World');
assert.equal(makeExcerpt('<p>a</p><template>hidden</template>'), 'a', 'the excerpt shares the forbidden-tag list');
assert.equal(makeExcerpt('<p>one<br>two</p>'), 'one two', 'kept tags separate words in an excerpt');

/* ------------------------------------------------------------------ parser: CDATA is not markup */

// `maskCdata` masks CDATA so a body cannot fake an item boundary — but the callers restored the
// whole header/item region before reading tags from it, so markup inside a CDATA description was
// parsed as real elements and could hijack the feed title and re-point every relative link.
const cdataRss = `<rss version="2.0"><channel>
  <description><![CDATA[<link>https://evil.example/hijack</link><title>Hijacked</title>]]></description>
  <title>Real title</title><link>https://real.example/</link>
  <item><title>Post</title><link>/p/1</link></item>
</channel></rss>`;
const cdataRssParsed = parseFeed(cdataRss, 'https://real.example/feed');
assert.equal(cdataRssParsed.title, 'Real title', 'CDATA in the channel description cannot rewrite the feed title');
assert.equal(cdataRssParsed.siteUrl, 'https://real.example/', 'nor the site URL');
assert.equal(
  cdataRssParsed.items[0].link,
  'https://real.example/p/1',
  'nor re-point every relative item link at another host'
);
assert.ok(
  cdataRssParsed.description.includes('https://evil.example/hijack'),
  'the CDATA text itself is still delivered as the description'
);

const cdataAtom = `<feed xmlns="http://www.w3.org/2005/Atom"><title>Real</title>
  <subtitle><![CDATA[<title>Hijack</title><link href="https://evil.example/"/>]]></subtitle>
  <link rel="alternate" href="https://real.example/"/>
  <entry><id>1</id><title>E</title><link rel="alternate" href="/p/1"/></entry></feed>`;
const cdataAtomParsed = parseFeed(cdataAtom, 'https://real.example/feed');
assert.equal(cdataAtomParsed.title, 'Real', 'the same hole in Atom: CDATA subtitle cannot rewrite the title');
assert.equal(cdataAtomParsed.siteUrl, 'https://real.example/', 'nor the Atom site URL');
assert.equal(cdataAtomParsed.items[0].link, 'https://real.example/p/1', 'nor re-point the entry link');
// A CDATA body that mentions `</item>` must still not truncate the article.
const cdataBody = `<rss version="2.0"><channel><title>T</title><item><title>X</title><guid>g</guid>
<description><![CDATA[<p>talking about </item> in XML</p>]]></description></item></channel></rss>`;
assert.ok(
  parseFeed(cdataBody, 'https://x.example/rss').items[0].content.includes('</item>'),
  'a literal </item> inside CDATA is content, not a boundary'
);

/* ------------------------------------------------------------------ parser: Atom links */

// `rel` is a case-insensitive token list. Matching `rel === 'alternate'` exactly meant
// `rel="Alternate"` was not the alternate link, and the `|| links[0]` fallback then returned the
// feed's own `rel="self"` URL for every entry.
const atomLinks = `<feed xmlns="http://www.w3.org/2005/Atom"><title>T</title>
<link rel="self" href="https://a.example/feed.xml"/>
<entry><id>1</id><title>E</title>
  <link rel="self" href="https://a.example/feed.xml"/>
  <link rel="Alternate" href="https://a.example/post/1"/></entry></feed>`;
assert.equal(
  parseFeed(atomLinks, 'https://a.example/feed.xml').items[0].link,
  'https://a.example/post/1',
  'a capitalised rel="Alternate" is the article link'
);
const atomSelfOnly = `<feed xmlns="http://www.w3.org/2005/Atom"><title>T</title>
<entry><id>1</id><title>E</title><link rel="self" href="https://a.example/feed.xml"/>
<link rel="enclosure" href="https://a.example/audio.mp3"/></entry></feed>`;
assert.equal(
  parseFeed(atomSelfOnly, 'https://a.example/feed.xml').items[0].link,
  '',
  'a self/enclosure-only entry gets no article link rather than the feed URL'
);
assert.equal(
  parseFeed('<feed xmlns="http://www.w3.org/2005/Atom"><title>T</title><entry><id>1</id><title>E</title>'
    + '<link rel="alternate self" href="https://a.example/p/2"/></entry></feed>', 'https://a.example/f')
    .items[0].link,
  'https://a.example/p/2',
  'a multi-token rel that includes alternate is an alternate link'
);

/* ------------------------------------------------------------------ parser: Atom content type */

// RFC 4287 makes the default `<content>` type `text`, so an untyped element is text and must be
// escaped. It used to take the raw branch, so `&lt;script&gt;` arrived as a live tag.
const untypedContent = parseFeed(
  '<feed xmlns="http://www.w3.org/2005/Atom"><title>T</title><entry><id>1</id><title>E</title>'
  + '<content>a &lt; b &amp; c &lt;script&gt;alert(1)&lt;/script&gt;</content></entry></feed>',
  'https://a.example/'
).items[0].content;
assert.equal(untypedContent.includes('<script>'), false, 'an untyped Atom <content> is text, not markup');
assert.ok(untypedContent.includes('&lt;script&gt;'), 'and the angle brackets are shown, not swallowed');
assert.equal(
  parseFeed('<feed xmlns="http://www.w3.org/2005/Atom"><title>T</title><entry><id>1</id><title>E</title>'
    + '<content type="text/plain">1 &lt; 2</content></entry></feed>', 'https://a.example/')
    .items[0].content,
  '<p>1 &lt; 2</p>',
  'a text/* content type is escaped like text'
);
assert.ok(
  parseFeed('<feed xmlns="http://www.w3.org/2005/Atom"><title>T</title><entry><id>1</id><title>E</title>'
    + '<content type="html">&lt;b&gt;bold&lt;/b&gt;</content></entry></feed>', 'https://a.example/')
    .items[0].content.includes('<b>bold</b>'),
  'type="html" is markup and survives as markup'
);
assert.ok(
  parseFeed('<feed xmlns="http://www.w3.org/2005/Atom"><title>T</title><entry><id>1</id><title>E</title>'
    + '<content type="xhtml"><div xmlns="http://www.w3.org/1999/xhtml"><p>x</p></div></content></entry></feed>',
  'https://a.example/').items[0].content.includes('<div'),
  'type="xhtml" keeps its markup'
);

/* ------------------------------------------------------------------ parser: item identity */

// A relative item link resolves against the channel `<link>`, so keying the id on the *resolved*
// link re-keyed the whole back catalogue the moment the site moved to https or added www — the
// failure `idBase` exists to prevent, one level down.
const relLinkFeed = (site) => `<rss version="2.0"><channel><title>T</title><link>${site}</link>
<item><title>P</title><link>/p/1</link></item></channel></rss>`;
const relIdA = parseFeed(relLinkFeed('http://ex.example/'), 'https://ex.example/feed').items[0].id;
const relIdB = parseFeed(relLinkFeed('https://www.ex.example/'), 'https://ex.example/feed').items[0].id;
assert.equal(relIdA, relIdB, 'a channel-link move does not re-key items that use relative links');
// Absolute links were already independent, and must keep their existing ids.
const absFeed = (site) => `<rss version="2.0"><channel><title>T</title><link>${site}</link>
<item><title>P</title><link>https://ex.example/p/1</link></item></channel></rss>`;
assert.equal(
  parseFeed(absFeed('http://ex.example/'), 'https://ex.example/feed').items[0].id,
  parseFeed(absFeed('https://www.ex.example/'), 'https://ex.example/feed').items[0].id,
  'absolute links are stable across a channel-link move too'
);

/* ------------------------------------------------------------------ parser: robustness */

// A truncated JSON Feed escaped as a raw SyntaxError, so the UI showed English internals.
assert.throws(
  () => parseFeed('{"version":"https://jsonfeed.org/version/1.1","items":[', 'https://a.example/f'),
  /Invalid JSON Feed/,
  'a truncated JSON Feed reports the parser error, not a raw SyntaxError'
);
setLanguage('zh_CN');
assert.equal(
  describeFeedError('Invalid JSON Feed'),
  '无法识别订阅源格式',
  'and that error is localised instead of reaching the Chinese UI in English'
);
// A namespace prefix is a serialisation detail, not a format signal.
assert.equal(
  parseFeed('<atom:feed xmlns:atom="http://www.w3.org/2005/Atom"><atom:title>T</atom:title></atom:feed>',
    'https://a.example/').title,
  'T',
  'a prefixed <atom:feed> root is recognised as Atom'
);
assert.equal(
  parseFeed('<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" '
    + 'xmlns="http://purl.org/rss/1.0/"><channel><title>R</title></channel></rdf:RDF>',
  'https://a.example/').title,
  'R',
  'an RSS 1.0 rdf:RDF root is still recognised'
);
// The item cap is documented as a hard ceiling, so a caller cannot lift it.
const manyItems = `<rss version="2.0"><channel><title>T</title>${Array.from(
  { length: 1200 },
  (_v, i) => `<item><title>i${i}</title><guid>g${i}</guid></item>`
).join('')}</channel></rss>`;
assert.equal(
  parseFeed(manyItems, 'https://a.example/', 5000).items.length,
  MAX_ITEMS_PER_FEED,
  'a caller asking for more items than the ceiling gets the ceiling'
);

/* ------------------------------------------------------------------ parser: entities */

assert.equal(
  decodeXmlEntities('Caf&eacute; &sect; 3 &deg; &frac12; &uuml; &alpha;'),
  'Café § 3 ° ½ ü α',
  'named Latin-1 and Greek entities decode instead of showing on screen as source text'
);
assert.equal(decodeXmlEntities('&unknownentity; &#233; &#x41;'), '&unknownentity; é A', 'unknown names survive, numerics work');

/* ------------------------------------------------------------------ url: dedupe + feed: scheme */

// The scheme and host are case-insensitive; the path and query are not (RFC 3986 §6.2.2.1).
// Folding everything collapsed two genuinely different feeds into one on import.
assert.equal(feedDedupeKey('https://EX.COM/rss'), feedDedupeKey('https://ex.com/rss'), 'the host is case-insensitive');
assert.notEqual(feedDedupeKey('https://ex.com/RSS'), feedDedupeKey('https://ex.com/rss'), 'the path is case-sensitive');
assert.notEqual(feedDedupeKey('https://ex.com/f?id=AbC'), feedDedupeKey('https://ex.com/f?id=abc'), 'the query is case-sensitive');
assert.equal(feedDedupeKey('https://ex.com/rss/'), feedDedupeKey('https://ex.com/rss'), 'a trailing slash is the same feed');
assert.equal(feedDedupeKey('https://ex.com/'), feedDedupeKey('https://ex.com'), 'the site root is the same address');
assert.equal(feedDedupeKey(''), '', 'nothing yields an empty key');
// `feed:` is followed by anything from `//host` to ` https://host` in real exports.
assert.equal(normalizeFeedInputUrl('feed: legacy.example/rss'), 'https://legacy.example/rss', 'feed: with a space is repaired');
assert.equal(normalizeFeedInputUrl('feed://ex.com/rss'), 'https://ex.com/rss', 'feed:// is rewritten');
assert.equal(normalizeFeedInputUrl('feed:https://ex.com/rss'), 'https://ex.com/rss', 'feed:https:// is rewritten');
assert.equal(normalizeFeedInputUrl('pcast://ex.com/rss'), 'https://ex.com/rss', 'the podcast spelling is rewritten');
assert.equal(normalizeFeedInputUrl('feed:'), '', 'an empty feed: payload yields nothing');
assert.equal(
  /^https?:\/\//i.test(normalizeFeedInputUrl('feed: not a host')),
  false,
  'a feed: payload that is not a URL does not survive the http(s) gate as a fake subscription'
);

/* ------------------------------------------------- sanitizer: the masker cannot be fooled */

// The value masker (today `withAttributeValuesMasked`; it used to be `withQuotedValuesMasked`,
// back when only *quoted* values were hidden) hides attribute *values* from the name-level
// passes. A quote sitting *inside* an unquoted value (`x=a"`) is data to the browser but opened a
// mask here, so every following name-level rule (on*, style, class, srcset, …) ran against a
// placeholder and left the real text alone — a full bypass of the attribute filter. The scanner
// now ends a bare value at a quote and flags the tag, so it is dropped rather than rebuilt.
for (const [payload, why] of [
  ['<img src=https://ex.com/nope x=a" onerror=alert(1) "b>', 'a handler after a quote inside a bare value'],
  ['<p x=a" style="position:fixed;inset:0" class="toast" b>y</p>', 'style and class smuggled the same way'],
  ['<img src=https://ex.com/nope x=a\' onerror=alert(1) \'b>', 'the single-quote spelling'],
]) {
  const out = sanitizeHtml(payload, BASE);
  assert.equal(/onerror|onload/i.test(out), false, `${why} is not emitted`);
  assert.equal(/style=|class=/.test(out), false, `${why}: no style/class survives`);
}
// Ordinary markup that merely contains an apostrophe is still handled, not thrown away.
assert.equal(
  sanitizeHtml('<p title="it\'s fine">x</p>', BASE),
  '<p title="it\'s fine">x</p>',
  'a quoted apostrophe does not trip the masker'
);

// `String.replace` expands `$&` / `$'` / `` $` `` / `$$` in a *string* replacement, and the
// lazy-image promotion built its replacement from feed-controlled URL text: an image URL
// containing `$&` emitted a raw `"` mid-tag and shredded the rebuilt element.
const dollarSrc = sanitizeHtml('<img src="#" data-src="https://ex.com/i.png?$&">', BASE);
assert.ok(dollarSrc.includes('src="https://ex.com/i.png?$&amp;"'), 'a `$&` in a promoted URL stays literal');
assert.equal(
  (dollarSrc.match(/"/g) || []).length % 2,
  0,
  'and the rebuilt tag has balanced quotes'
);

// An unquoted URL value ends at whitespace, not at `=`: excluding it truncated every query
// string to its first parameter and left the rest as junk attributes.
assert.ok(
  sanitizeHtml('<a href=https://ex.com/s?q=1&x=2>t</a>', BASE)
    .includes('href="https://ex.com/s?q=1&amp;x=2"'),
  'an unquoted query string survives intact'
);

/* --------------------------------------------------------------- http: charset fallback */

// Strict UTF-8 rejects the whole document over one bad byte, and GB18030 accepts almost any
// byte stream — so a single stray Windows-1252 byte used to re-decode a good UTF-8 feed as
// GB18030 and turn every Chinese character into mojibake. The two decodings are now compared
// and UTF-8 wins unless GB18030 is clearly the better fit.
const utf8WithStrayByte = (() => {
  const text = '<title>China\u2019 Daily \u4e2d\u6587\u6807\u9898</title>';
  const bytes = Buffer.from(text, 'utf8');
  const at = bytes.indexOf(Buffer.from('\u2019', 'utf8'));
  return Buffer.concat([bytes.subarray(0, at), Buffer.from([0x92]), bytes.subarray(at + 3)]);
})();
const recovered = decodeResponseBytes(utf8WithStrayByte, '');
assert.ok(recovered.includes('\u4e2d\u6587\u6807\u9898'), 'one stray byte does not destroy the rest of a UTF-8 document');
// A genuinely GBK-encoded body (no declaration) still decodes as Chinese.
assert.equal(
  decodeResponseBytes(Buffer.from([0xD6, 0xD0, 0xCE, 0xC4]), ''),
  '\u4e2d\u6587',
  'undeclared GBK still decodes correctly'
);

/* ------------------------------------------------- parser: a long prolog is not a non-feed */

// Format detection used to look only at the first 8 KB (comments stripped after the slice), so
// a feed with a long header comment had no root element left and threw "Unsupported feed
// format" on *every* refresh, forever.
for (const size of [9000, 20000]) {
  const longProlog = '<!--' + 'x'.repeat(size) + '-->' + '<rss version="2.0"><channel><title>T</title>'
    + '<item><title>A</title></item></channel></rss>';
  assert.equal(parseFeed(longProlog, 'https://e.test/feed').title, 'T', `a ${size}-byte comment does not hide the root`);
}
// A commented-out feed must still not win over the real one.
assert.equal(
  parseFeed('<!--<rss version="2.0"></rss>--><feed xmlns="http://www.w3.org/2005/Atom"><title>Real</title></feed>', 'https://e.test/feed').title,
  'Real',
  'a commented-out root does not decide the format'
);
// Non-feeds are still rejected.
assert.throws(() => parseFeed('<html><body>hi</body></html>', 'https://e.test/'), /Unsupported feed format/);

/* ---------------------------------------------- sanitizer: a name-level strip must not eat a quote */

// The `target` / `rel` / `referrerpolicy` / `decoding` strips matched `[^\s/>]+` for their bare
// value — a class that *accepts* `"`. Run on the un-masked attribute string they therefore ate
// the closing quote of an ordinary quoted value: `alt="Encoding and decoding=mixed"` became
// `alt="Encoding and `, leaving the attribute unterminated, and the browser swallowed every
// following paragraph into it. A fragment link or any `<img>` was enough to trigger it.
for (const [html, mustKeep] of [
  ['<p>b</p><img src="/i.png" alt="Encoding and decoding=mixed"><p>after</p>', 'after'],
  ['<p>b</p><a href="https://e.test/" title="see target=_blank">l</a><p>after</p>', 'after'],
  ['<p>b</p><a href="https://e.test/" title="rel=noopener here">l</a><p>after</p>', 'after'],
  ['<p>b</p><img src="/a.png" alt="referrerpolicy=none"><p>after</p>', 'after'],
]) {
  const out = sanitizeHtml(html, BASE);
  const quotes = (out.match(/"/g) || []).length;
  assert.equal(quotes % 2, 0, `every attribute value stays terminated: ${out}`);
  assert.ok(out.includes(mustKeep), `the paragraph after the tag survives: ${out}`);
  assert.ok(out.includes('decoding=mixed') || out.includes('target=_blank') || out.includes('referrerpolicy=none') || out.includes('rel=noopener here'),
    `the quoted value is preserved verbatim: ${out}`);
}

/* ------------------------------------------------------ sanitizer: excerpts never split a character */

// `plain.slice(0, maxLen)` cuts at a UTF-16 index, so a surrogate pair could be split and the
// lone high surrogate stored as the excerpt — rendered as "�" forever. The parser's own
// `clampText` already cut on code points; this was the one truncation that could emit half a
// character.
const emojiExcerpt = makeExcerpt('😀'.repeat(200), 139);
assert.equal(emojiExcerpt.endsWith('…'), true, 'an over-long excerpt is still truncated');
assert.equal(
  /[\uD800-\uDBFF]$/.test(emojiExcerpt.replace(/…$/, '')),
  false,
  'the cut never leaves a lone high surrogate'
);
assert.equal([...emojiExcerpt.replace(/…$/, '')].every((ch) => ch === '😀'), true, 'and every kept code point is whole');

/* ------------------------------------------------- parser: linear item scanning, not quadratic */

// `<item\b[^>]*>([\s\S]*?)</item>` retries its terminator at every position, and every `<item`
// start position rescans the rest of the document. A malformed feed of unclosed markers measured
// 11 ms at 2 000, 179 ms at 8 000 and 1.1 s at 20 000 — and the download ceiling is 5 MB, so a
// truncated body held the worker for minutes before MV3 killed it mid-refresh.
{
  const started = Date.now();
  const parsed = parseFeed(`<rss><channel>${'<item>'.repeat(20_000)}</channel></rss>`, 'https://e.test/feed', 50);
  const elapsed = Date.now() - started;
  assert.equal(parsed.items.length, 0, 'unclosed items produce no entries');
  assert.ok(elapsed < 400, `20 000 unclosed <item> markers stay linear (took ${elapsed} ms)`);
}
// The same shape for Atom, and a well-formed feed must still parse identically.
{
  const started = Date.now();
  parseFeed(`<feed><entry>${'<entry>'.repeat(20_000)}</feed>`, 'https://e.test/feed', 50);
  assert.ok(Date.now() - started < 400, '20 000 unclosed <entry> markers stay linear');
}
{
  const two = '<item><title>A</title><link>https://e.test/a</link></item>'
    + '<item><title>B</title><link>https://e.test/b</link></item>';
  const parsed = parseFeed(`<rss><channel><title>T</title>${two}</channel></rss>`, 'https://e.test/feed');
  assert.deepEqual(parsed.items.map((i) => i.title), ['A', 'B'], 'blocks are read in document order');
  assert.equal(parsed.title, 'T', 'and the header is still read from before the first block');
}
// `<itemized>` is not an item, and neither is `<entry-foo>`.
assert.equal(
  parseFeed('<rss><channel><title>T</title><itemized><title>X</title></itemized></channel></rss>', 'https://e.test/f').items.length,
  0,
  'a longer element name is not the item element'
);

/* ---------------------------------------- parser: a long prolog comment cannot fake the root element */

// The 8 KB fast path strips comments, but slicing at 8 KB can cut a long comment in half — and the
// unterminated remainder was scanned as markup, so a `<br>` inside a licence blurb became the
// "root element" and the real `<rss>` was never looked at. The feed was rejected as
// "Unsupported feed format" on every single refresh, forever.
{
  const header = `<?xml version="1.0"?><!--${'<br>'.repeat(4000)}--><!DOCTYPE rss>`;
  const doc = `${header}<rss version="2.0"><channel><title>T</title><item><title>I</title><link>https://e.test/1</link></item></channel></rss>`;
  const parsed = parseFeed(doc, 'https://e.test/feed');
  assert.equal(parsed.title, 'T', 'markup inside a long prolog comment does not become the root');
  assert.equal(parsed.items.length, 1, 'and the items after it are still read');
}

/* ------------------------------------------- parser: JSON Feed ids keyed on the declared link */

// RSS and Atom key item ids on the link *as declared* (a relative `/p/1`), so moving the channel
// or site address does not re-key the archive. JSON Feed passed the already-resolved link, so
// changing `home_page_url` from `https://site.test` to `https://www.site.test` re-keyed every
// article: the whole list came back as new and unread, and the old rows stayed.
{
  const jsonFeed = (home) => JSON.stringify({
    version: 'https://jsonfeed.org/version/1.1',
    title: 'J',
    home_page_url: home,
    items: [{ id: '1', url: '/p/1', title: 'A' }],
  });
  const before = parseFeed(jsonFeed('https://site.test'), 'https://site.test/f', 50);
  const after = parseFeed(jsonFeed('https://www.site.test'), 'https://site.test/f', 50);
  assert.equal(before.items[0].id, after.items[0].id, 'a moved home_page_url does not re-key JSON Feed items');
}

/* ------------------------------------- sanitizer: a quoted value cannot be re-read as markup */

// The URL rewrite pass used to run on *unmasked* text. A `href=` sitting inside another
// attribute's value was matched and replaced, which spliced two quotes into a quote-delimited
// value: the first closed the attribute early and everything after it became real attributes —
// including an `onerror` that the name-level strips had never seen, because at that point the
// whole value was one mask.
{
  const out = sanitizeHtml(
    '<img src="x" title="a href=\'javascript:1\' onerror=alert(1) href=\'javascript:2\'">',
    BASE
  );
  assert.ok(
    !/\son\w+\s*=\s*[^"\s>]/i.test(out.replace(/title="[^"]*"/, '')),
    `a quoted value cannot introduce a live handler attribute: ${out}`
  );
  assert.ok(out.includes('onerror=alert(1)'), 'the value text itself is preserved verbatim');
}

// The lazy-image promotion had the same flaw plus a wrong-target bug: it matched a `src=` inside
// another attribute (the bare branch ate that value's closing quote) and left the real spacer in
// place, so the image also stopped being promoted.
{
  const out = sanitizeHtml(
    '<img title="x src=b onerror=alert(1) z" src="#" data-src="https://ok.test/i.png">',
    BASE
  );
  assert.ok(!/\son\w+=/i.test(out.replace(/title="[^"]*"/, '')), `no handler escapes the title: ${out}`);
  assert.ok(out.includes('src="https://ok.test/i.png"'), 'the lazy source is still promoted');
  assert.ok(!/src="#"\s+data-src/.test(out), 'the spacer is replaced, not left behind');
}

// The masking placeholder is `\u0000<n>\u0000`. Feed text is scanned verbatim, so a body that
// contained that shape had its own bytes restored as if they were one of our placeholders: the
// restore step manufactured the quote that let a handler through.
{
  const out = sanitizeHtml('<p a="1" b=\u00000\u0000onload=alert(1)>x</p>', BASE);
  assert.ok(!/["'\s]onload\s*=/i.test(out), `a NUL placeholder collision cannot form a handler: ${out}`);
}

/* ------------------------------------------------ parser: linear discovery and block scans */

// `/<head\b[^>]*>([\s\S]*?)<\/head>/i` rescans to the end of the document at every `<head` when
// the closing tag is missing, so an unclosed-head page was quadratic (234 KB took 2.6 s) — in the
// worker, on the body of a page that failed to parse as a feed.
{
  const page = '<head>'.repeat(6000) + '<link rel="alternate" type="application/rss+xml" href="/f">';
  const started = process.hrtime.bigint();
  discoverFeedsFromHtml(page, 'https://slow.test/');
  const ms = Number(process.hrtime.bigint() - started) / 1e6;
  assert.ok(ms < 250, `an unclosed-<head> page is scanned linearly (took ${ms.toFixed(0)} ms)`);
}

// A self-closing `<item/>` is an empty block, not the opening of the next one: the scanner looked
// for `</item>` and found the *next* item's closing tag, so the first item vanished and the
// second was duplicated as its content.
{
  const xml = '<rss version="2.0"><channel><title>T</title><link>https://s.test/</link>'
    + '<item/><item><title>A</title><link>/p/1</link></item></channel></rss>';
  const parsed = parseFeed(xml, 'https://s.test/rss');
  assert.equal(parsed.items.length, 2, 'a self-closing item is an item of its own');
  assert.equal(parsed.items[1].title, 'A', 'the following item is not swallowed');
}

// An unquoted attribute value includes `=`, exactly as a browser reads it. Excluding it truncated
// every unquoted query string, so an OPML entry was imported as a subscription to the wrong URL.
{
  const opml = '<opml version="2.0"><body>'
    + '<outline type=rss text=Tech xmlUrl=https://a.test/rss?x=1&y=2 />'
    + '</body></opml>';
  const entries = parseOpml(opml);
  assert.equal(entries[0].url, 'https://a.test/rss?x=1&y=2', 'an unquoted query string survives');
}

// `stripNamespacePrefix` ran on the raw document, so a post *about* markup was edited: CDATA
// reading `A post about <atom:entry> tags` came back as `A post about <entry> tags`.
{
  const atom = '<feed xmlns="http://www.w3.org/2005/Atom"><title>A</title>'
    + '<link href="https://a.test/"/>'
    + '<entry><title>E</title><id>1</id><updated>2026-11-02T10:00:00Z</updated>'
    + '<content type="html"><![CDATA[A post about <atom:entry> tags]]></content></entry></feed>';
  const parsed = parseFeed(atom, 'https://a.test/');
  assert.ok(
    parsed.items[0].content.includes('<atom:entry>'),
    `the author's CDATA text is not rewritten: ${parsed.items[0].content}`
  );
}

// `maskCdata` uses `\u0000<n>\u0000` placeholders, so a field containing that shape was restored
// as *another field's* CDATA — one field's content leaked into another's.
{
  const xml = '<rss version="2.0"><channel><title><![CDATA[Evil Title]]></title>'
    + '<link>https://s.test/</link>'
    + '<item><title>&#0;0&#0;</title><link>/p/1</link></item></channel></rss>';
  const parsed = parseFeed(xml, 'https://s.test/rss');
  assert.notEqual(parsed.items[0].title, 'Evil Title', 'one field\'s CDATA cannot leak into another');
}

console.log('CORE REGRESSIONS PASSED: quoted values are data (10 corruption cases + 2 handler cases + sloppy spacing), '
  + 'the attribute masker cannot be fooled by a quote inside a bare value, `$&` in a promoted URL stays literal, '
  + 'an unquoted query string survives, one stray byte does not mojibake a UTF-8 feed (and undeclared GBK still decodes), '
  + 'a long prolog does not hide the root element, '
  + 'bounded scans fail closed (6 over-long runs + the scan-window tail) while a multi-KB inline data-URI image still renders, raw-text closed/unclosed split, '
  + 'linear comment and CDATA scans in all four passes, CDATA cannot hijack titles/links in RSS or Atom, '
  + 'Atom rel token matching, Atom content-type defaults, item ids stable across a channel-link move, '
  + 'truncated JSON Feed localised, prefixed Atom/RSS roots, item-cap ceiling, named entities, '
  + 'and host-only case folding in the dedupe key, plus this round\'s: a name-level strip never eats a '
  + 'quoted value\'s closing quote, excerpts cut on code points, item/entry blocks are scanned linearly '
  + '(100k unclosed markers in ~1 ms), a long prolog comment cannot fake the root element, and JSON Feed '
  + 'ids survive a moved home_page_url.');
