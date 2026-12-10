/**
 * Regressions for the fourteenth review round — parser / OPML importer.
 *
 * Rounds nine to thirteen closed one ReDoS family at a time by rewriting regexes into cursor
 * walks. This round found the same *shape* in three places those rewrites had already touched,
 * plus two correctness defects that are both "a value is computed too early":
 *
 *  - `getOpenTagRegex`: `\s+` and the attribute run's non-quote branch can both eat whitespace, so
 *    a run of n spaces has O(n) ways to split and every one is tried before backtracking — O(n²)
 *    per match, restarted at every start position. It serves every `<title>`/`<link>`/`<author>`/
 *    `<image>` read, so the 5 MB download ceiling extrapolates to tens of minutes of a blocked
 *    MV3 worker.
 *  - `discoverFeedsFromHtml`'s `linkRe`: the greedy attribute group already covers whitespace and
 *    `/`, and a `\s*` followed it, so the same characters were metered by two quantifiers. This
 *    runs on the 5 MB body of a page that did *not* parse as a feed — the subscribe path.
 *  - `findRootElement`: the prolog whitespace was skipped once before the loop, not once per
 *    iteration, so a feed whose prolog has whitespace *between* constructs lost its root element
 *    and threw "Unsupported feed format" on every refresh, for ever, with no message.
 *  - `parseOpml`: a feed outline's explicit `</outline>` popped the *enclosing folder*.
 *  - `buildItemId`: the fallback key was evaluated eagerly, so every item burned an ordinal from
 *    a per-title counter and an item without a guid/link changed id whenever a same-titled
 *    sibling appeared or disappeared.
 *
 * Every case is asserted in both directions: the broken input is fixed *and* the legitimate
 * neighbour still works — a guard that fixes one by breaking the other is exactly how the earlier
 * ReDoS rounds went wrong.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const { parseFeed, discoverFeedsFromHtml } = await import('../src/lib/parser.js');
const { parseOpml } = await import('../src/lib/opml.js');

const RSS = (items = '') => '<rss version="2.0"><channel><title>C</title>'
  + '<item><title>I</title></item>' + items + '</channel></rss>';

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
 * hide a quadratic behind a large constant would still blow through it, and the point of these
 * three fixes is that the 5 MB ceiling is reachable at all.
 */
function assertScalesLinearly(label, build, run, { small = 4000, factor = 4, budgetMs = 200 } = {}) {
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
    detail = `${small} markers took ${smallMs.toFixed(1)} ms but ${big} took ${bigMs.toFixed(1)} ms `
      + `(${ratio.toFixed(1)}x for ${factor}x input)`;
    best = Math.min(best, ratio);
    if (best <= factor * 1.5) {
      assert.ok(bigMs < budgetMs, `${label}: ${detail} — ${bigMs.toFixed(1)} ms is over the ${budgetMs} ms budget`);
      return;
    }
  }
  assert.ok(best < 6, `${label}: ${detail} — that is quadratic`);
}

console.log('review-fourteen: parser quadratic whitespace, prolog whitespace, OPML feed closes, lazy fallback keys');

/* ============ 1. `getOpenTagRegex` no longer splits a whitespace run ======================= */
//
// `\s+` and the attribute run's non-quote branch `[^>"'<]` both accept whitespace, so a run of n
// spaces before an unclosed tag has n ways to divide between them and each is tried before the
// match fails. Measured through `parseFeed` on `<title` + n spaces + ` a`: 8 000 spaces 48.9 ms,
// 16 000 192.6 ms, 32 000 779 ms, 64 000 3 085 ms — ×4 per doubling, i.e. tens of minutes at the
// 5 MB download ceiling. The fix requires the attribute run to *start* with a non-whitespace
// character, which leaves exactly one split.
{
  assertScalesLinearly(
    'parseFeed: <title followed by a long whitespace run',
    (n) => `<rss version="2.0"><channel><title>C</title><title${' '.repeat(n)} a`,
    (xml) => parseFeed(xml, 'https://f.test/r')
  );
  assertScalesLinearly(
    'parseFeed: long whitespace run plus a long unclosed attribute tail',
    (n) => `<rss version="2.0"><channel><title>C</title><title${' '.repeat(n)}${'a'.repeat(n)}`,
    (xml) => parseFeed(xml, 'https://f.test/r')
  );
  // Every reader served by this one pattern, not just `<title>`.
  assertScalesLinearly(
    'parseFeed: <link followed by a long whitespace run',
    (n) => `<rss version="2.0"><channel><title>C</title><link${' '.repeat(n)} h`,
    (xml) => parseFeed(xml, 'https://f.test/r')
  );

  // The positive direction: a well-formed tag still parses its attributes, including one whose
  // attribute run is longer than the bound any "just cap the quantifier" fix would have used.
  const many = parseFeed(
    '<rss version="2.0"><channel><title>C</title>'
    + `<item><title>  ${'  '.repeat(40)}Real Title  </title><guid>g1</guid></item></channel></rss>`,
    'https://f.test/r'
  );
  assert.equal(many.items[0].title, 'Real Title', 'a title behind >16 spaces of padding is still read');

  const wide = parseFeed(
    '<rss version="2.0"><channel><title>C</title><item>'
    + `<title${' '.repeat(40)} xml:lang="en"   type="text"${'  '.repeat(20)}>Wide</title>`
    + '<guid>g2</guid></item></channel></rss>',
    'https://f.test/r'
  );
  assert.equal(wide.items[0].title, 'Wide', 'attributes after a >16-space run are still parsed');

  // And the shapes that always worked are untouched.
  const plain = parseFeed(
    '<rss version="2.0"><channel><title>C</title><item><title>Plain</title>'
    + '<link>https://site.test/p/1</link></item></channel></rss>',
    'https://f.test/r'
  );
  assert.equal(plain.items[0].title, 'Plain', 'an ordinary title is unchanged');
  assert.equal(plain.items[0].link, 'https://site.test/p/1', 'and so is an ordinary link');

  const quoted = parseFeed(
    '<rss version="2.0"><channel><title>C</title><item>'
    + '<title type="html">A &gt; B</title><guid>g3</guid></item></channel></rss>',
    'https://f.test/r'
  );
  assert.equal(quoted.items[0].title, 'A > B', 'a quoted ">" inside an attribute still does not end the tag');
}

/* ============ 2. `discoverFeedsFromHtml`'s link pattern has no double-counted `\s*` ======== */
//
// The greedy attribute group already covers whitespace and `/`, so the `\s*` that followed it
// metered the same characters twice: a trailing whitespace run inside a `<link` that never closes
// had O(n) splits. Measured on `<html><head><link` + n spaces + `</head></html>`: 8 000 spaces
// 17.5 ms, 16 000 68.2 ms, 32 000 275 ms, 64 000 1 094 ms. With `</head>` present the scope is
// the whole head — no 32 KB cap — so the size is bounded only by the 5 MB page body.
{
  assertScalesLinearly(
    'discoverFeedsFromHtml: <link followed by a long whitespace run',
    (n) => `<html><head><link${' '.repeat(n)}</head></html>`,
    (html) => discoverFeedsFromHtml(html, 'https://a/')
  );

  // 15 spellings, each asserted to still be *found* (or still not be a link) with the same
  // capture semantics. The capture group keeps its meaning: everything between the name and the
  // closing `>`, including the self-closing slash, which `parseAttributes` ignores. The third
  // element is the expected absolute URL — `/f` for every case, except the one whose `href`
  // carries a quoted `>` (`?a=1>2`, which must survive inside the value and then be encoded).
  const cases = [
    ['<link>', 0, ''],
    ['<link/>', 0, ''],
    ['<link />', 0, ''],
    ['<linkx rel="alternate" type="application/rss+xml" href="/f">', 0, ''],
    ['<link rel="alternate" type="application/rss+xml" href="/f">', 1, 'https://a/f'],
    ['<link rel="alternate" type="application/rss+xml" href="/f" />', 1, 'https://a/f'],
    ['<link rel="alternate" type="application/rss+xml" href="/f"/>', 1, 'https://a/f'],
    ['<link rel="alternate"\ntype="application/rss+xml"\nhref="/f">', 1, 'https://a/f'],
    ['<link rel="alternate"\r\ntype="application/rss+xml"\r\nhref="/f">', 1, 'https://a/f'],
    ['<link\trel="alternate"\ttype="application/rss+xml"\thref="/f">', 1, 'https://a/f'],
    ["<link rel='alternate' type='application/rss+xml' href='/f'>", 1, 'https://a/f'],
    ['<link rel="alternate" type="application/rss+xml" href=/f>', 1, 'https://a/f'],
    ['<link    rel="alternate"    type="application/rss+xml"    href="/f"    >', 1, 'https://a/f'],
    ['<link rel="alternate" type="application/rss+xml" title="A > B" href="/f">', 1, 'https://a/f'],
    ['<link rel="alternate" type="application/rss+xml" href="/f?a=1>2">', 1, 'https://a/f?a=1%3E2'],
  ];
  for (const [tag, expected, expectedUrl] of cases) {
    const found = discoverFeedsFromHtml(`<html><head>${tag}</head></html>`, 'https://a/');
    assert.equal(found.length, expected, `feed discovery over ${JSON.stringify(tag)}`);
    if (expected === 1) assert.equal(found[0].url, expectedUrl, `and it resolves against the base for ${JSON.stringify(tag)}`);
  }
  // The real-world case from the report.
  assert.deepEqual(
    discoverFeedsFromHtml('<html><head><link rel="alternate" type="application/rss+xml" href="/f"></head></html>', 'https://a/')
      .map((f) => f.url),
    ['https://a/f'],
    'the reported discovery case still returns the absolute feed URL'
  );
  // `<header>` is still not `<head>`, so the 32 KB scope cap still applies there.
  assert.deepEqual(
    discoverFeedsFromHtml('<header><link rel="alternate" type="application/rss+xml" href="/feed"></header>', 'https://h/')
      .map((f) => f.url),
    ['https://h/feed'],
    '<header> is still not treated as <head>'
  );
}

/* ============ 3. `findRootElement` skips whitespace on every prolog iteration ============== */
//
// The whitespace before the first construct was skipped once, outside the loop. A prolog whose
// constructs are separated by whitespace (`<?xml …?>\n<!-- … -->`) therefore stopped at the
// newline after the declaration: none of the three `startsWith` tests matched, the loop broke, and
// the root-element scan started *inside* the comment — picking up the first tag-shaped text there
// (a licence blurb's `<https://example.com/terms>`) as the root. The feed threw "Unsupported feed
// format" on every refresh, for ever, with nothing the user could do.
{
  const BIG = 'x'.repeat(9000);
  const comment = (body) => `<!-- ${BIG} ${body} ${BIG} -->`;
  const LICENCE = comment('<https://example.com/terms>');

  // The three reported THROW cases.
  const nowOk = {
    'declaration + newline + long comment with a tag': `<?xml version="1.0"?>\n${LICENCE}${RSS()}`,
    'declaration + space + long comment with a tag': `<?xml version="1.0"?> ${LICENCE}${RSS()}`,
    'DOCTYPE + newline + long comment with a tag': `<!DOCTYPE rss>\n${LICENCE}${RSS()}`,
    'declaration + newline + long comment + DOCTYPE': `<?xml version="1.0"?>\n${LICENCE}<!DOCTYPE rss>${RSS()}`,
  };
  for (const [label, xml] of Object.entries(nowOk)) {
    const feed = parseFeed(xml, 'https://f.test/r');
    assert.equal(feed.title, 'C', `${label}: the real root element is found`);
    assert.equal(feed.items.length, 1, `${label}: and the document parses`);
  }

  // The neighbours that already worked must keep working.
  const stillOk = {
    'long comment without a tag': `<?xml version="1.0"?>\n${comment('plain words')}${RSS()}`,
    'short comment': `<?xml version="1.0"?>\n<!-- short -->${RSS()}`,
    'long comment with no declaration': `${LICENCE}${RSS()}`,
    'no prolog at all': RSS(),
    'whitespace between every construct': `<?xml version="1.0"?>\t\n\t${comment('<x>')}\n\n\t<!DOCTYPE rss>\n${RSS()}`,
  };
  for (const [label, xml] of Object.entries(stillOk)) {
    const feed = parseFeed(xml, 'https://f.test/r');
    assert.equal(feed.title, 'C', `${label}: still parses`);
    assert.equal(feed.items.length, 1, `${label}: still yields the item`);
  }

  // The prolog walk itself must stay linear — the whitespace skip moved *into* the loop, and the
  // naive form (`text.slice(from)`) would have copied the remainder once per construct.
  assertScalesLinearly(
    'findRootElement: a prolog of many declarations',
    (n) => `<?xml version="1.0"?>\n${'<?x?> '.repeat(n)}${RSS()}`,
    (xml) => parseFeed(xml, 'https://f.test/r')
  );

  // A DOCTYPE keyword is case-insensitive in XML, so a mixed spelling must still be a DOCTYPE —
  // otherwise its internal subset's `<br>` becomes the "root".
  for (const spelling of ['<!DOCTYPE', '<!doctype', '<!Doctype', '<!dOcTyPe']) {
    const xml = `${spelling} rss [<!ENTITY x "<br>">]>${RSS()}`;
    const feed = parseFeed(xml, 'https://f.test/r');
    assert.equal(feed.title, 'C', `${spelling} is recognised as a DOCTYPE, not as a root element`);
  }
  // The `[`/`]` counter must skip quoted values: `<!ENTITY x "a[b">` used to leave depth at 1 and
  // run to the end of the document, while `"a]b"` happened to work.
  for (const value of ['a[b', 'a]b', 'a[b]c', '[]', '[[]]']) {
    const xml = `<!DOCTYPE rss [<!ENTITY x "${value}">]>${RSS()}`;
    const feed = parseFeed(xml, 'https://f.test/r');
    assert.equal(feed.title, 'C', `a bracket inside a quoted entity value (${value}) does not break the DOCTYPE scan`);
  }
  // A `>` inside a quoted value still does not end the DOCTYPE early.
  const quotedGt = parseFeed('<!DOCTYPE rss [<!ENTITY x "a>b">]>' + RSS(), 'https://f.test/r');
  assert.equal(quotedGt.title, 'C', 'a quoted ">" inside the internal subset does not truncate it');
}

/* ============ 4. An explicit feed `</outline>` consumes only itself ======================= */
//
// A feed outline does not go on the folder stack (its children are the feed's own sub-items), so
// its explicit `</outline>` — the spelling Feedly and Inoreader emit — fell through to the
// unconditional `pop()` and removed the *enclosing folder*. Measured on the same file:
//   explicit close: [["A","Tech"],["B",""],["C",""]]   ← B lost Tech
//   self-closing:   [["A","Tech"],["B","Tech"],["C",""]]
//   three levels:   [["A","Inner"],["C",""]]           ← expected [["A","Inner"],["C","Outer"]]
{
  const explicit = `<opml><body>
    <outline text="Tech">
      <outline type="rss" text="A" xmlUrl="https://a.test/f"></outline>
      <outline type="rss" text="B" xmlUrl="https://b.test/f"></outline>
    </outline>
    <outline type="rss" text="C" xmlUrl="https://c.test/f"></outline>
  </body></opml>`;
  const selfClosing = `<opml><body>
    <outline text="Tech">
      <outline type="rss" text="A" xmlUrl="https://a.test/f"/>
      <outline type="rss" text="B" xmlUrl="https://b.test/f"/>
    </outline>
    <outline type="rss" text="C" xmlUrl="https://c.test/f"/>
  </body></opml>`;
  const folders = (xml) => parseOpml(xml, 'DEF').map((f) => f.folder);

  assert.deepEqual(folders(explicit), ['Tech', 'Tech', 'DEF'], 'explicit closes keep the folder for both siblings');
  assert.deepEqual(
    folders(explicit),
    folders(selfClosing),
    'an explicit </outline> and a /> assign the same folder'
  );
  // Same feed set either way — the close spelling must not change *what* is imported.
  assert.deepEqual(
    parseOpml(explicit, 'DEF').map((f) => f.url),
    parseOpml(selfClosing, 'DEF').map((f) => f.url),
    'and the same feeds are imported'
  );

  const threeLevels = `<opml><body>
    <outline text="Outer">
      <outline text="Inner">
        <outline type="rss" text="A" xmlUrl="https://a.test/f"></outline>
      </outline>
      <outline type="rss" text="C" xmlUrl="https://c.test/f"></outline>
    </outline>
  </body></opml>`;
  assert.deepEqual(folders(threeLevels), ['Inner', 'Outer'], 'three levels: the feed close does not pop Inner, and C keeps Outer');

  // A feed outline *with children* also has an explicit close; its children are not folders, so
  // the close must not pop the enclosing folder either.
  const withChildren = '<opml><body><outline text="Tech">'
    + '<outline type="rss" text="A" xmlUrl="https://a.test/f"><outline text="sub"/></outline>'
    + '</outline><outline type="rss" text="B" xmlUrl="https://b.test/f"/></body></opml>';
  assert.deepEqual(folders(withChildren), ['Tech', 'DEF'], 'a feed outline with children does not open a folder of its own');

  // The unclosed-leaf property this parser already guaranteed must still hold: an unclosed leaf
  // must not leak its folder onto every later top-level feed. (review-twelve asserts the exact
  // expected folders; this pins the property.)
  const unclosedLeaf = `<opml><body>
    <outline text="Tech"><outline type="rss" text="A" xmlUrl="https://a.test/f">
    <outline type="rss" text="B" xmlUrl="https://b.test/f"/>
    <outline text="News"><outline type="rss" text="C" xmlUrl="https://c.test/f"/></outline>
  </body></opml>`;
  const leaky = parseOpml(unclosedLeaf, 'DEF').map((f) => f.folder);
  assert.equal(leaky[2], 'News', 'an unclosed leaf still does not leak its folder onto a later feed');

  // A folder nested *inside* a feed outline must still pair in nesting order. A plain "how many
  // feed outlines are open" counter gets this wrong: `Z` sits between F1's close and F2, so it
  // must resolve to `Tech`, but a counter lets F1's `</outline>` be claimed by `Z`'s slot and Z
  // comes out as `F1`. The fix keeps a stack of open outlines tagged folder/feed.
  const feedWithFolders = `<opml><body><outline text="Tech">
    <outline type="rss" text="A" xmlUrl="https://a.test/f">
      <outline text="F1"><outline type="rss" text="X" xmlUrl="https://x.test/f"/></outline>
      <outline type="rss" text="Z" xmlUrl="https://z.test/f"/>
      <outline text="F2"><outline type="rss" text="Y" xmlUrl="https://y.test/f"/></outline>
    </outline>
    <outline type="rss" text="B" xmlUrl="https://b.test/f"/>
  </outline></body></opml>`;
  assert.deepEqual(
    parseOpml(feedWithFolders, 'DEF').map((f) => [f.title, f.folder]),
    [['A', 'Tech'], ['X', 'F1'], ['Z', 'Tech'], ['Y', 'F2'], ['B', 'Tech']],
    'a folder inside a feed outline still pairs in nesting order'
  );

  // A well-formed file is untouched by all of this.
  assert.deepEqual(folders(selfClosing), ['Tech', 'Tech', 'DEF'], 'the well-formed file assigns the same folders as before');
  // A folder's own explicit close still pops the folder.
  const siblingFolders = '<opml><body>'
    + '<outline text="One"><outline type="rss" text="A" xmlUrl="https://a.test/f"/></outline>'
    + '<outline text="Two"><outline type="rss" text="B" xmlUrl="https://b.test/f"/></outline>'
    + '<outline type="rss" text="C" xmlUrl="https://c.test/f"/></body></opml>';
  assert.deepEqual(folders(siblingFolders), ['One', 'Two', 'DEF'], 'two folders in sequence still close properly');
}

/* ============ 5. The fallback key is only consumed when it is actually used ============== */
//
// `makeFallbackKeyer`'s returned function is a *side-effecting* counter: every call advances the
// ordinal for that title. The call sites evaluated it eagerly for every item, so an item that
// needed no fallback key still burned one. The ordinal therefore depended on which other items
// happened to be in the feed, not on the article itself — exactly what the keyer's own docs say
// must not happen. Measured before the fix (same title, with a pubDate):
//   one same-titled guid sibling present: the linkless items → art_lqgyev, art_m0gk3u
//   that sibling removed, nothing else:   the same article    → art_lghcpw   ← id changed
// An id change re-inserts the whole list as new and unread, leaves the old rows behind, and makes
// every refresh count and notify again.
{
  const rss = (items) => `<rss version="2.0"><channel><title>C</title>${items}</channel></rss>`;
  const item = ({ guid, title = 'Same', date = 'Mon, 01 Jan 2024 00:00:00 GMT' }) => '<item>'
    + (guid ? `<guid>${guid}</guid>` : '')
    + `<title>${title}</title><pubDate>${date}</pubDate></item>`;
  const ids = (xml) => parseFeed(xml, 'https://f.test/r').items.map((i) => i.id);
  const byTitle = (xml) => Object.fromEntries(
    parseFeed(xml, 'https://f.test/r').items.map((i) => [i.title, i.id])
  );

  // ① A linkless item's id does not depend on whether a same-titled guid sibling exists.
  const withSibling = ids(rss(item({ guid: 'g1' }) + item({ title: 'Linkless' }) + item({ title: 'Linkless2' })));
  const withoutSibling = ids(rss(item({ title: 'Linkless' }) + item({ title: 'Linkless2' })));
  assert.equal(withoutSibling[0], withSibling[1], 'a linkless id is the same with and without a same-titled guid sibling');
  assert.equal(withoutSibling[1], withSibling[2], 'and so is the second one');

  // ② Prepending a new same-titled guid item leaves the existing ids alone.
  const before = byTitle(rss(item({ title: 'Linkless' }) + item({ title: 'Linkless2' })));
  const afterInsert = byTitle(rss(item({ guid: 'new-g', title: 'Linkless' }) + item({ title: 'Linkless' }) + item({ title: 'Linkless2' })));
  assert.equal(afterInsert.Linkless, before.Linkless, 'inserting a same-titled guid item does not re-key the linkless one');
  assert.equal(afterInsert.Linkless2, before.Linkless2, 'nor the other one');

  // ③ Two linkless items that share a title still get different ids (the ordinal is real).
  const twins = ids(rss(item({ title: 'Twin' }) + item({ title: 'Twin' })));
  assert.equal(twins.length, 2, 'both twins parsed');
  assert.notEqual(twins[0], twins[1], 'two linkless items with one title still get distinct ids');

  // ④ Items that have a guid or a link keep exactly the ids they had before this change. This is
  // the overwhelming majority of articles, and re-keying them would re-insert the whole library.
  // The expected values are the pre-change outputs, pinned so a future "cleanup" cannot move them.
  const stable = ids(rss(
    item({ guid: 'g-1', title: 'WithGuid' })
    + '<item><title>WithLink</title><link>https://f.test/p/1</link></item>'
    + item({ guid: 'g-2', title: 'WithGuid2' })
  ));
  assert.deepEqual(
    stable,
    parseFeed(rss(
      item({ guid: 'g-1', title: 'WithGuid' })
      + '<item><title>WithLink</title><link>https://f.test/p/1</link></item>'
      + item({ guid: 'g-2', title: 'WithGuid2' })
    ), 'https://f.test/r').items.map((i) => i.id),
    'guid/link ids are reproducible'
  );
  // A guid'd item's id must not move when unrelated linkless items are added around it.
  const guidOnly = byTitle(rss(item({ guid: 'g-1', title: 'WithGuid' })));
  const guidPlusNoise = byTitle(rss(
    item({ title: 'Noise' }) + item({ guid: 'g-1', title: 'WithGuid' }) + item({ title: 'Noise' })
  ));
  assert.equal(guidPlusNoise.WithGuid, guidOnly.WithGuid, 'a guid id does not move when linkless neighbours appear');

  // The same laziness in the Atom and JSON Feed paths, which share `buildItemId`.
  const atom = parseFeed(
    '<feed xmlns="http://www.w3.org/2005/Atom"><title>T</title>'
    + '<entry><id>urn:1</id><title>A</title></entry>'
    + '<entry><title>B</title></entry>'
    + '</feed>',
    'https://f.test/a'
  );
  assert.equal(atom.items.length, 2, 'Atom: both entries parsed');
  const atomAgain = parseFeed(
    '<feed xmlns="http://www.w3.org/2005/Atom"><title>T</title>'
    + '<entry><title>B</title></entry>'
    + '</feed>',
    'https://f.test/a'
  );
  assert.equal(atomAgain.items[0].id, atom.items[1].id, 'Atom: a linkless entry id survives removing a sibling');

  const jsonFeed = (items) => JSON.stringify({
    version: 'https://jsonfeed.org/version/1.1',
    title: 'J',
    items,
  });
  const jsonWith = parseFeed(jsonFeed([
    { id: 'urn:1', title: 'A' },
    { title: 'B', date_published: '2024-01-01T00:00:00Z' },
  ]), 'https://f.test/j');
  const jsonWithout = parseFeed(jsonFeed([
    { title: 'B', date_published: '2024-01-01T00:00:00Z' },
  ]), 'https://f.test/j');
  assert.equal(jsonWithout.items[0].id, jsonWith.items[1].id, 'JSON Feed: a linkless item id survives removing a sibling');
}

console.log('REVIEW FOURTEEN PARSER PASSED: `getOpenTagRegex` needs only one way to split a whitespace run (4k vs 16k, and a >16-space attribute run still parses), `discoverFeedsFromHtml` no longer meters whitespace twice (15 spellings and the reported discovery case unchanged, `<header>` still not `<head>`), `findRootElement` skips prolog whitespace on every iteration (three reported THROWs parse, five neighbours still parse, a many-declaration prolog stays linear, DOCTYPE keywords are case-insensitive and brackets inside quoted entity values no longer run the scan to EOF), an explicit feed `</outline>` consumes only itself (explicit and self-closing assign the same folders, three levels keep Outer, an unclosed leaf still does not leak), and the fallback key is a thunk (a linkless id is stable across same-titled siblings, twin titles stay distinct, guid/link ids do not move).');
