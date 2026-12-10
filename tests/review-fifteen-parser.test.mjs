/**
 * Regressions for the fifteenth review round — parser and address normalisation.
 *
 * Four of the five defects are "a guard that is applied to the wrong thing":
 *
 *  - `stripNamespacePrefix` restored the CDATA mask before handing the document to `parseAtom`,
 *    which then masked again — a mask with nothing left to hide. Every CDATA body in a *prefixed*
 *    Atom feed became markup: a `</entry>` literal truncated the block, a `<link>`/`<title>` in
 *    the body hijacked the entry's own, and entities were decoded a second time.
 *  - `withNamespaceAliases` turned every `xmlns:` declaration into an alias, and `firstTag` scans
 *    the whole block once per alias — so aliases × items, both attacker-controlled, both inside
 *    one 5 MB download budget.
 *  - `formatAtomContent` returned `"<p></p>"` for an empty text body, which is truthy, so the
 *    caller's `<content src="…"/>` fallback never ran — and `type` defaults to `text`.
 *  - `parseDateInfo` normalised the space-separated zone-less date but not the `T` form, so the
 *    spelling RFC 3339 actually prescribes fell through to `Date.parse`'s local-time reading.
 *  - `httpSiteUrl` tested a prefix, not a URL, so `https://` and `https://a b/c` were stored as
 *    the base for every relative link in the body.
 *
 * Every case is asserted in both directions: the broken input is refused/fixed *and* the
 * legitimate neighbour still works — a guard that fixes one by breaking the other is exactly how
 * the earlier rounds went wrong.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const { parseFeed, MAX_ITEMS_PER_FEED } = await import('../src/lib/parser.js');
const { httpSiteUrl } = await import('../src/lib/url.js');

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
 *
 * `budgetMs` additionally pins the *absolute* cost of the large case: a machine slow enough to
 * hide the regression behind a large constant would still blow through it.
 */
function assertScalesLinearly(label, build, run, { small = 500, factor = 4, budgetMs = 400 } = {}) {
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
    detail = `${small} declarations took ${smallMs.toFixed(1)} ms but ${big} took ${bigMs.toFixed(1)} ms `
      + `(${ratio.toFixed(1)}x for ${factor}x input)`;
    best = Math.min(best, ratio);
    if (best <= factor * 1.5) {
      assert.ok(bigMs < budgetMs, `${label}: ${detail} — ${bigMs.toFixed(1)} ms is over the ${budgetMs} ms budget`);
      return;
    }
  }
  assert.ok(best < 6, `${label}: ${detail} — that is quadratic`);
}

console.log('review-fifteen: prefixed-Atom CDATA, namespace aliases, content src, T dates, site URL gate');

/* ============ 1. a prefixed Atom document keeps its CDATA mask ============================ */
//
// `stripNamespacePrefix()` has to mask CDATA sections (a post *about* markup must survive the tag
// rewrite) and it used to restore them before returning. `parseAtom()` then ran
// `maskCdata(stripXmlComments(xml))` on text that no longer contained `<![CDATA[` — a mask with
// nothing to hide — so the CDATA bodies of a prefixed feed were scanned as real markup. The
// default-namespace spelling of the same document was always fine, which is what made this look
// like a parser quirk rather than a data-loss bug.
{
  const build = (prefix) => {
    const p = prefix;
    const ns = p ? `xmlns:${p}="http://www.w3.org/2005/Atom"` : ATOM;
    return `<${p}feed ${ns}><${p}title>Feed</${p}title>`
      + `<${p}link rel="alternate" href="https://site.test/"/>`
      + `<${p}entry><${p}id>tag:site.test,2024:1</${p}id>`
      + `<${p}title>Article</${p}title>`
      + `<${p}link rel="alternate" href="https://site.test/1"/>`
      + `<${p}content type="html"><![CDATA[<p>A post about the </entry> element.</p>]]></${p}content>`
      + `</${p}entry></${p}feed>`;
  };

  // (a) A `</entry>` literal in the body no longer ends the block.
  const plain = parseFeed(build(''), 'https://f.test/r');
  const prefixed = parseFeed(build('atom:'), 'https://f.test/r');
  assert.equal(
    prefixed.items[0].content,
    '<p>A post about the </entry> element.</p>',
    'a </entry> inside CDATA does not truncate the block of a prefixed feed'
  );
  assert.deepEqual(
    { title: prefixed.items[0].title, link: prefixed.items[0].link, content: prefixed.items[0].content },
    { title: plain.items[0].title, link: plain.items[0].link, content: plain.items[0].content },
    'and the two legal spellings of one document parse identically'
  );

  // (b) A `<link>`/`<title>` inside the body cannot hijack the entry's own.
  const hijack = (p) => `<${p}feed ${p ? `xmlns:${p}="http://www.w3.org/2005/Atom"` : ATOM}>`
    + `<${p}title>Real Feed</${p}title><${p}link rel="alternate" href="https://site.test/"/>`
    + `<${p}entry><${p}id>tag:1</${p}id>`
    + `<${p}content type="html"><![CDATA[<p>hello</p>`
    + '<link rel="alternate" href="https://evil.test/hijack"/><title>EVIL TITLE</title>]]>'
    + `</${p}content><${p}title>Real Article</${p}title>`
    + `<${p}link rel="alternate" href="https://site.test/posts/1"/></${p}entry></${p}feed>`;
  const safe = parseFeed(hijack('atom:'), 'https://f.test/r');
  assert.equal(safe.items[0].title, 'Real Article', 'a CDATA <title> cannot rename the entry');
  assert.equal(safe.items[0].link, 'https://site.test/posts/1', 'nor re-point its link');
  // The id keys on the declared link, so a hijacked link also re-pointed the item id at the
  // attacker's host — the corruption survived every later refresh.
  const clean = parseFeed(hijack(''), 'https://f.test/r');
  assert.equal(safe.items[0].id, clean.items[0].id, 'and the item id is the one the real link gives');
  assert.ok(!safe.items[0].id.includes('evil'), 'never the hijacked host');

  // (c) Entities in a CDATA body are decoded once, not twice.
  const entity = (p) => `<${p}feed ${p ? `xmlns:${p}="http://www.w3.org/2005/Atom"` : ATOM}>`
    + `<${p}title>F</${p}title><${p}entry><${p}id>t:1</${p}id><${p}title>E</${p}title>`
    + `<${p}content type="html"><![CDATA[<p>Type &amp;lt;b&amp;gt; to get &amp;lt;b&amp;gt;.</p>]]>`
    + `</${p}content></${p}entry></${p}feed>`;
  assert.equal(
    parseFeed(entity('atom:'), 'https://f.test/r').items[0].content,
    parseFeed(entity(''), 'https://f.test/r').items[0].content,
    'a double-escaped CDATA body is decoded once, whatever the prefix'
  );
  assert.ok(
    parseFeed(entity('atom:'), 'https://f.test/r').items[0].content.includes('&amp;lt;b&amp;gt;'),
    'so the author\'s literal &lt;b&gt; stays literal'
  );

  // (d) The mask still works for what it was introduced for: the tag rewrite must not edit the
  // author's text either. A body that *mentions* `<atom:entry>` keeps its spelling.
  const about = parseFeed(
    '<atom:feed xmlns:atom="http://www.w3.org/2005/Atom"><atom:title>T</atom:title>'
    + '<atom:entry><atom:id>1</atom:id><atom:title>E</atom:title>'
    + '<atom:content type="html"><![CDATA[Use <atom:entry> for one item.]]></atom:content>'
    + '</atom:entry></atom:feed>',
    'https://f.test/r'
  );
  assert.equal(about.items[0].content, 'Use <atom:entry> for one item.', 'the prefix inside CDATA is untouched');

  // (e) The default (unprefixed) path is unchanged: no mask is inherited, and the header is still
  // cut at the first entry so a body cannot supply the feed title.
  const header = parseFeed(
    `<feed ${ATOM}><title>Real</title><entry><id>1</id><title>E</title>`
    + '<content type="html"><![CDATA[<title>EVIL FEED</title>]]></content></entry></feed>',
    'https://f.test/r'
  );
  assert.equal(header.title, 'Real', 'a CDATA <title> cannot rename the feed either');
}

/* ============ 2. namespace aliases are bounded per URI =================================== */
//
// `withNamespaceAliases` appended an alias for *every* declaration bound to a known namespace URI,
// and `firstTag` runs one whole-block `extractTags` scan per candidate name. Cost is therefore
// aliases × items, and both are attacker-controlled inside the same 5 MB budget — one
// `xmlns:cN="…"` declaration costs 52 bytes and buys another full scan of every item. Measured
// before the fix at MAX_ITEMS_PER_FEED items: 0 aliases 8 ms, 5 000 2.5 s, 40 000 29 s, and a
// 4.92 MB document with 88 000 declarations took 76 s (21 ms without the declarations).
{
  const decl = (i) => ` xmlns:c${i}="http://purl.org/rss/1.0/modules/content/"`;
  const build = (aliases, items = 40) => {
    let ns = '';
    for (let i = 0; i < aliases; i += 1) ns += decl(i);
    let body = '';
    for (let i = 0; i < items; i += 1) {
      body += `<item><title>Item ${i}</title><link>https://s.test/${i}</link>`
        + `<description>${'d'.repeat(120)}</description></item>`;
    }
    return `<rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/"${ns}>`
      + `<channel><title>C</title><link>https://s.test/</link>${body}</channel></rss>`;
  };
  assertScalesLinearly(
    'parseFeed: xmlns declarations bound to one namespace',
    (n) => build(n),
    (xml) => parseFeed(xml, 'https://f.test/r')
  );

  // The absolute budget the report asked for: 1000 items + 40 000 declarations (~2.4 MB) used to
  // take 29 s. A ratio test cannot catch a constant-factor blow-up, so this is pinned directly.
  const huge = build(40000, MAX_ITEMS_PER_FEED);
  parseFeed(huge, 'https://f.test/r'); // warm
  const started = performance.now();
  const parsed = parseFeed(huge, 'https://f.test/r');
  const elapsed = performance.now() - started;
  assert.equal(parsed.items.length, MAX_ITEMS_PER_FEED, 'every item is still parsed');
  assert.ok(
    elapsed < 1000,
    `1000 items + 40000 alias declarations (${(huge.length / 1048576).toFixed(2)} MB) took `
    + `${elapsed.toFixed(0)} ms; it used to take 29 s and the budget is 1000 ms`
  );

  // Positive direction 1: a document that declares one prefix per namespace still resolves every
  // one of them — the bound must not have been implemented as "take the first declaration only".
  const four = parseFeed(
    '<rss version="2.0" xmlns:c="http://purl.org/rss/1.0/modules/content/"'
    + ' xmlns:d="http://purl.org/dc/elements/1.1/"'
    + ' xmlns:i="http://www.itunes.com/dtds/podcast-1.0.dtd"'
    + ' xmlns:m="http://search.yahoo.com/mrss/"><channel><title>C</title>'
    + '<item><title>I</title><link>https://a.test/1</link>'
    + '<c:encoded><![CDATA[<p>BODY</p>]]></c:encoded><d:creator>Jane</d:creator>'
    + '<d:date>2024-05-01T09:00:00Z</d:date></item>'
    + '<item><title>J</title><link>https://a.test/2</link><m:description>MEDIA</m:description>'
    + '<i:author>POD</i:author></item></channel></rss>',
    'https://f.test/r'
  );
  assert.equal(four.items[0].content, '<p>BODY</p>', 'the content module under c: is still the body');
  assert.equal(four.items[0].author, 'Jane', 'Dublin Core creator under d: is still the byline');
  assert.equal(four.items[0].publishedAt, Date.parse('2024-05-01T09:00:00Z'), 'and d:date still dates it');
  assert.equal(four.items[1].summary, 'MEDIA', 'Media RSS description under m: is still read');

  // Positive direction 2: a hostile document cannot spend the alias budget on one namespace and
  // starve another. Here 200 content-module spellings precede the only Dublin Core one; the cap is
  // per URI, so the author is still found.
  let junk = '';
  for (let i = 0; i < 200; i += 1) junk += decl(i);
  const starved = parseFeed(
    `<rss version="2.0"${junk} xmlns:dcx="http://purl.org/dc/elements/1.1/">`
    + '<channel><title>C</title><item><title>I</title><link>https://a.test/1</link>'
    + '<dcx:creator>Still Jane</dcx:creator></item></channel></rss>',
    'https://f.test/r'
  );
  assert.equal(starved.items[0].author, 'Still Jane', 'a flood of one namespace does not evict another');

  // Positive direction 3: the first spelling wins, so a feed declaring `c:` once is unaffected
  // and the conventional name keeps its precedence.
  const both = parseFeed(
    '<rss version="2.0" xmlns:c="http://purl.org/rss/1.0/modules/content/"><channel><title>C</title>'
    + '<item><title>I</title><link>https://a.test/1</link>'
    + '<content:encoded>CONVENTIONAL</content:encoded><c:encoded>ALIAS</c:encoded></item>'
    + '</channel></rss>',
    'https://f.test/r'
  );
  assert.equal(both.items[0].content, 'CONVENTIONAL', 'the conventional spelling still wins');

  // And a declaration bound to an unrelated URI never becomes an alias, however many there are.
  const foreign = parseFeed(
    '<rss version="2.0" xmlns:z="https://example.test/not-the-content-module/">'
    + '<channel><title>C</title><item><title>I</title><link>https://a.test/1</link>'
    + '<z:encoded>WRONG NS</z:encoded><description>REAL</description></item></channel></rss>',
    'https://f.test/r'
  );
  assert.equal(foreign.items[0].content, 'REAL', 'a foreign URI still never aliases');
}

/* ============ 3. `<content src="…"/>` without a `type` keeps its body ==================== */
//
// RFC 4287 §4.1.3.2 keeps an out-of-line body out of the document (`<content src="…"/>`), and
// §4.1.3.3 makes `type` default to `text`. `formatAtomContent` answered an empty text body with
// `"<p></p>"` — a non-empty, *truthy* string — so the caller's
// `formatAtomContent(...) || (contentSrc ? link : '')` fallback never ran and the most common
// spelling of an out-of-line body rendered as an empty article. Only `type="html"` worked, which
// is why the bug looked like "the src attribute is broken".
{
  const src = 'https://s.test/full.html';
  const expected = `<p><a href="${src}">${src}</a></p>`;
  const withType = (type) => `<feed ${ATOM}><title>F</title><entry><id>1</id><title>E</title>`
    + `<content${type === null ? '' : ` type="${type}"`} src="${src}"/></entry></feed>`;

  // All six spellings, not just the one that happened to work. `type` omitted and `type=""` are
  // the same thing as `type="text"` per the spec's default.
  for (const type of [null, '', 'text', 'html', 'text/html', 'application/xhtml+xml']) {
    const label = type === null ? 'type omitted' : `type="${type}"`;
    const item = parseFeed(withType(type), 'https://f.test/r').items[0];
    assert.equal(item.content, expected, `<content src> with ${label} renders the link`);
  }

  // The negative half: an empty `<content>` that declares *no* src must stay empty, not become a
  // link to nowhere, and an empty text body must not leave a stray `<p></p>` behind.
  const emptyNoSrc = parseFeed(
    `<feed ${ATOM}><title>F</title><entry><id>1</id><title>E</title><content type="text"></content>`
    + '<summary>FALLBACK</summary></entry></feed>',
    'https://f.test/r'
  );
  assert.equal(emptyNoSrc.items[0].content, 'FALLBACK', 'an empty <content> loses to <summary>');
  assert.ok(!emptyNoSrc.items[0].content.includes('<p></p>'), 'and no empty paragraph is emitted');

  // A non-empty text body is still escaped and still wrapped, exactly as before.
  const text = parseFeed(
    `<feed ${ATOM}><title>F</title><entry><id>1</id><title>E</title>`
    + '<content type="text">&lt;b&gt;bold&lt;/b&gt;</content></entry></feed>',
    'https://f.test/r'
  );
  assert.equal(text.items[0].content, '<p>&lt;b&gt;bold&lt;/b&gt;</p>', 'a non-empty text body is unchanged');

  // And an inline html body still wins over a src attribute when both are present.
  const inline = parseFeed(
    `<feed ${ATOM}><title>F</title><entry><id>1</id><title>E</title>`
    + `<content type="html" src="${src}">&lt;p&gt;INLINE&lt;/p&gt;</content></entry></feed>`,
    'https://f.test/r'
  );
  assert.equal(inline.items[0].content, '<p>INLINE</p>', 'an inline body still beats the src fallback');
}

/* ============ 4. a zone-less `T` date is one instant, in every timezone ================== */
//
// `parseDateInfo` normalised `YYYY-MM-DD HH:MM(:SS)` (space separator) to UTC but let the `T` form
// — the spelling RFC 3339 prescribes — fall through to `Date.parse`, which reads a zone-less
// ISO date-time as *local* time. The same feed therefore stored 10:00Z in UTC, 02:00Z in
// Asia/Shanghai and 15:00Z in America/New_York: a ±14 h spread for one declared instant, and the
// item was re-sorted (and, undated-ish, could land in the future) depending on where the reader
// ran. A separator is not a semantic difference, so both forms get the same treatment.
//
// The three zone-declaring forms must keep their own instants: the point is to read the *zone-less*
// forms deterministically, not to rewrite every date to UTC.
{
  const { execFileSync } = await import('node:child_process');
  const FORMS = [
    '2024-03-04 10:00:00',
    '2024-03-04T10:00:00',
    '2024-03-04T10:00',
    '2024-03-04T10:00:00.500',
    '2024-03-04T10:00:00+08:00',
    '2024-03-04T10:00:00Z',
    '2024-03-04 10:00 +0800',
  ];
  const script = `
    const { parseFeed } = await import(${JSON.stringify(path.join(ROOT, 'src/lib/parser.js'))});
    const mk = (d) => '<rss version="2.0"><channel><title>C</title>'
      + '<item><title>I</title><guid>g</guid><pubDate>' + d + '</pubDate></item></channel></rss>';
    console.log(JSON.stringify(${JSON.stringify(FORMS)}.map((d) => parseFeed(mk(d), 'https://f.test/r').items[0].publishedAt)));
  `;
  const runIn = (tz) => JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    env: { ...process.env, TZ: tz },
    encoding: 'utf8',
  }).trim());
  const utc = runIn('UTC');
  const shanghai = runIn('Asia/Shanghai');
  const newYork = runIn('America/New_York');
  const kiritimati = runIn('Pacific/Kiritimati');

  assert.deepEqual(shanghai, utc, 'Asia/Shanghai reads every form as the same instant');
  assert.deepEqual(newYork, utc, 'America/New_York too');
  assert.deepEqual(kiritimati, utc, 'and Pacific/Kiritimati (+14) too');

  // The four zone-less forms are one instant: 10:00Z. Minute precision, fractional seconds and
  // the space separator all name the same moment.
  const tenZ = Date.UTC(2024, 2, 4, 10, 0, 0);
  for (const index of [0, 1, 2]) {
    assert.equal(utc[index], tenZ, `form ${JSON.stringify(FORMS[index])} is read as 10:00Z`);
  }
  assert.equal(utc[3], tenZ + 500, 'and fractional seconds are preserved');

  // The negative half: a form that already names an instant keeps it.
  assert.equal(utc[4], Date.UTC(2024, 2, 4, 2, 0, 0), 'an explicit +08:00 offset is honoured');
  assert.equal(utc[5], tenZ, 'a trailing Z is honoured');
  assert.equal(utc[6], Date.UTC(2024, 2, 4, 2, 0, 0), 'and so is the RFC 822 style +0800 offset');
}

/* ============ 5. `httpSiteUrl` is a validity test, not a prefix test ====================== */
//
// `/^https?:\/\//i` accepted `https://` and `http://` (no host at all) and `https://a b/c` (a host
// the URL parser rejects). All three then behaved as a *usable* site address, because every caller
// only asks whether it is non-empty: `resolveUrl('/posts/1.html', 'https://')` throws and returns
// the raw relative path, which `isSafeHttpUrl` refuses forever; the refresh merge
// (`parsed.siteUrl || feed.siteUrl`) keeps the broken value and discards the good stored one;
// `getFaviconUrl` derives a favicon from nothing.
{
  // The gate itself, both directions.
  for (const bad of ['', '   ', 'https://', 'http://', 'https://a b/c', 'https://user:pw@a.test/',
    'javascript:alert(1)', 'data:text/html,x', 'ftp://a.test/', '//a.test/', 'example.com']) {
    assert.equal(httpSiteUrl(bad), '', `${JSON.stringify(bad)} is not a site address`);
  }
  for (const good of ['https://ok.test/', 'http://ok.test/rss', 'HTTPS://Upper.example/',
    'https://ok.test/a/b?q=1#frag', 'https://a.test:8443/']) {
    assert.equal(httpSiteUrl(good), good, `${JSON.stringify(good)} is kept exactly as declared`);
  }
  // "Kept exactly as declared" is the contract the OPML `htmlUrl` depends on: this is a gate, not
  // `normalizeFeedUrl()`, so a fragment and the declared casing survive.
  assert.equal(httpSiteUrl(' https://ok.test/x '), 'https://ok.test/x', 'only surrounding space is trimmed');
  assert.equal(httpSiteUrl('https://ok.test/#top'), 'https://ok.test/#top', 'a fragment is not dropped');
  assert.equal(httpSiteUrl('https://OK.test/Path'), 'https://OK.test/Path', 'and the host is not re-cased');

  // Consequence 1: a bad channel link no longer becomes the base for relative item links, so they
  // resolve against the feed address instead of being returned raw and unsafe.
  const rss = (site) => `<rss version="2.0"><channel><title>C</title><link>${site}</link>`
    + '<item><title>I</title><link>/posts/1.html</link><description>d</description></item></channel></rss>';
  for (const bad of ['https://', 'http://', 'https://a b/c']) {
    const parsed = parseFeed(rss(bad), 'https://feed.test/rss');
    assert.equal(parsed.siteUrl, '', `${JSON.stringify(bad)} is refused as a site address`);
    assert.equal(
      parsed.items[0].link,
      'https://feed.test/posts/1.html',
      'so a relative item link resolves against the feed instead of staying relative'
    );
  }
  const good = parseFeed(rss('https://ok.test/'), 'https://feed.test/rss');
  assert.equal(good.siteUrl, 'https://ok.test/', 'a real site address is still stored');
  assert.equal(good.items[0].link, 'https://ok.test/posts/1.html', 'and still wins over the feed address');

  // Consequence 2: the refresh merge keeps the good stored site instead of overwriting it.
  const stored = 'https://good.test/';
  for (const bad of ['https://', 'https://a b/c']) {
    const merged = parseFeed(rss(bad), 'https://feed.test/rss').siteUrl || stored;
    assert.equal(merged, stored, `${JSON.stringify(bad)} does not overwrite the stored site address`);
  }

  // Consequence 3: an Atom feed whose alternate link is unusable falls back the same way.
  const atom = parseFeed(
    `<feed ${ATOM}><title>F</title><link rel="alternate" href="https://a b/c"/>`
    + '<entry><id>1</id><title>E</title><link rel="alternate" href="/p/1"/></entry></feed>',
    'https://feed.test/atom'
  );
  assert.equal(atom.siteUrl, '', 'an unusable Atom alternate link is refused too');
  assert.equal(atom.items[0].link, 'https://feed.test/p/1', 'and the entry link resolves against the feed');
}

/* ============ 6. the three fixes are pinned at the source, not only through behaviour ===== */
//
// The behaviour assertions above would also pass if the fix were implemented somewhere else and
// later refactored away. These pin the *shape* of the two repairs that are easy to undo by
// accident: a mask handed to the next stage instead of restored, and a per-URI alias bound.
{
  const parser = read('src/lib/parser.js');
  // `stripNamespacePrefix` must return the mask, never a restored string: `return restore(...)`
  // is precisely the line that dropped the CDATA markers.
  assert.ok(
    !/function stripNamespacePrefix[\s\S]*?return restore\(/.test(parser.slice(parser.indexOf('function stripNamespacePrefix'))),
    'stripNamespacePrefix does not restore its mask'
  );
  assert.match(parser, /inheritedRestore/, 'parseAtom accepts the inherited restorer');

  const url = read('src/lib/url.js');
  const httpSite = url.slice(url.indexOf('export function httpSiteUrl'), url.indexOf('export function normalizeFeedUrl'));
  assert.match(httpSite, /new URL\(/, 'httpSiteUrl parses the value');
  assert.ok(!/return \/\^https\?:/.test(httpSite), 'it is no longer a bare prefix test');
}

console.log(
  'REVIEW FIFTEEN PARSER PASSED: a prefixed Atom document keeps its CDATA mask (a </entry> literal, a body <link>/<title> and a double-escaped entity no longer corrupt the entry, and the unprefixed spelling parses identically), namespace aliases are bounded per URI (xmlns declarations scale linearly, 1000 items + 40000 declarations stay inside the time budget, all four conventional namespaces still resolve, a flood of one namespace cannot evict another, the conventional spelling still wins and a foreign URI still never aliases), `<content src>` without a `type` keeps its body in all six type spellings while an empty body still loses to <summary> and an inline body still wins, a zone-less `T` date is one instant in four timezones while the three zone-declaring forms keep their own, and `httpSiteUrl` is a validity test (no-host and space-in-host addresses are refused so relative item links resolve against the feed, the refresh merge keeps the good stored site, and a real address is preserved exactly as declared).'
);
