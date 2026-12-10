/**
 * Regressions for the twelfth review round.
 *
 * Rounds 1-11 were correctness audits module by module. This round went after the three classes
 * of defect that survive that kind of review: *cost* (work that is correct but quadratic or
 * repeated once per write), *state* (a value that is right in one place and wrong in another),
 * and *policy* (a guard that is too broad and silently disables a feature, or too narrow and
 * misses a whole family of inputs).
 *
 * Every case below is a defect that shipped in 1.2.0, asserted in both directions — the broken
 * input is refused/fixed *and* the legitimate neighbour still works, because a guard that fixes
 * one by breaking the other is how the last four ReDoS rounds went wrong.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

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

const {
  parseFeed,
  MAX_ITEMS_PER_FEED,
} = await import('../src/lib/parser.js');
const {
  compileFilterRules,
  ruleMatchesArticle,
  getArticleSearchText,
  BUILTIN_FILTER_RULES,
} = await import('../src/lib/filters.js');
const { parseOpml } = await import('../src/lib/opml.js');
const { normalizeFeedInputUrl } = await import('../src/lib/url.js');

/**
 * Assert that a workload scales linearly: `n` and `4n` must not be 16× apart.
 *
 * The absolute times are meaningless on a loaded machine, so the assertion is on the *ratio* with
 * a generous ceiling. A quadratic scan lands near 16×; a linear one near 4×. The floor keeps a
 * sub-millisecond baseline from turning timer noise into a failure.
 */
function assertScalesLinearly(label, build, run, small = 4000, factor = 4) {
  const big = small * factor;
  const time = (n) => {
    const input = build(n);
    // One warm-up so the JIT has seen the shape before the measurement.
    run(build(Math.floor(small / 2)));
    const started = performance.now();
    run(input);
    return performance.now() - started;
  };
  const smallMs = Math.max(time(small), 0.5);
  const bigMs = time(big);
  const ratio = bigMs / smallMs;
  assert.ok(
    ratio < factor * 2.2,
    `${label}: ${small} markers took ${smallMs.toFixed(1)} ms but ${big} took ${bigMs.toFixed(1)} ms (${ratio.toFixed(1)}x for ${factor}x input) — that is quadratic`
  );
}

console.log('review-twelve: parser block strips, typed feed titles, date determinism');

/* ============ 1. the two remaining lazy-star block strips are linear ============ */
//
// `/<source[\s\S]*?<\/source>/` and the channel-header strip were the last two lazy-star scans in
// `parser.js` — the comment, CDATA, prolog and item-block scanners had all been converted to
// cursor walks, these two were left. A lazy body retries its terminator at every position, so one
// *unclosed* marker rescans to EOF and every later marker does it again: measured 4× per doubling
// (256 KB ≈ 1 s, 1 MB ≈ 16 s) against a 5 MB feed ceiling, i.e. minutes of a blocked worker that
// MV3 then kills mid-refresh.
{
  assertScalesLinearly(
    'Atom: unclosed <source> markers',
    (n) => `<feed xmlns="http://www.w3.org/2005/Atom"><title>T</title><entry><title>E</title>`
      + `<id>1</id><summary>${'<source>'.repeat(n)}</summary></entry></feed>`,
    (xml) => parseFeed(xml, 'https://f.test/a')
  );
  assertScalesLinearly(
    'RSS: unclosed <image> markers',
    (n) => `<rss version="2.0"><channel><title>C</title>${'<image>'.repeat(n)}`
      + `<item><title>I</title></item></channel></rss>`,
    (xml) => parseFeed(xml, 'https://f.test/r')
  );

  // …and the semantics the regex had are preserved exactly.
  const sourceDropped = parseFeed(
    '<feed xmlns="http://www.w3.org/2005/Atom"><title>T</title><entry>'
    + '<source><title>Original Blog</title></source><title>Real</title><id>1</id></entry></feed>',
    'https://f.test/a'
  );
  assert.equal(sourceDropped.items[0].title, 'Real', 'a closed <source> is still dropped');

  // An *unclosed* <source> must be left alone, exactly as the old regex left it: it simply did
  // not match, so the first <title> after it was the entry's own.
  const sourceUnclosed = parseFeed(
    '<feed xmlns="http://www.w3.org/2005/Atom"><title>T</title><entry>'
    + '<source><title>Kept</title><title>Second</title><id>1</id></entry></feed>',
    'https://f.test/a'
  );
  assert.equal(sourceUnclosed.items[0].title, 'Kept', 'an unclosed <source> keeps its text');

  // The channel-header strip exists so `<image>`/`<textInput>` cannot shadow the channel's own
  // `<link>`. That still has to hold, including the self-closing spelling.
  const shadowed = parseFeed(
    '<rss version="2.0"><channel><title>C</title>'
    + '<image><url>https://cdn.test/i.png</url><link>https://cdn.test/img</link></image>'
    + '<link>https://site.test/</link><item><title>I</title></item></channel></rss>',
    'https://f.test/r'
  );
  assert.equal(shadowed.siteUrl, 'https://site.test/', 'an <image> link cannot shadow the channel link');
  assert.equal(shadowed.icon, 'https://cdn.test/i.png', 'and the image block is still read for the icon');
  const selfClosing = parseFeed(
    '<rss version="2.0"><channel><title>C</title><image/><link>https://site.test/</link>'
    + '<item><title>I</title></item></channel></rss>',
    'https://f.test/r'
  );
  assert.equal(selfClosing.siteUrl, 'https://site.test/', 'a self-closing <image/> is removed as a unit');

  // An attribute value containing `>` must not end the tag early.
  const quoted = parseFeed(
    '<feed xmlns="http://www.w3.org/2005/Atom"><title>T</title><entry>'
    + '<source href="a>b"><title>X</title></source><title>Real</title><id>1</id></entry></feed>',
    'https://f.test/a'
  );
  assert.equal(quoted.items[0].title, 'Real', 'a quoted ">" inside the block does not truncate the scan');
}

/* ============ 2. Atom feed-level <title>/<subtitle> honour type="html|xhtml" ============ */
//
// Round ten added `plainTitle()` for *entry* titles and left the two feed-level reads on
// `firstTagText`. A feed declared `<title type="html">A &lt;b&gt;bold&lt;/b&gt; claim</title>`
// therefore put the literal markup in the sidebar, the reader header, `document.title` and the
// OPML export, while the same document's entry titles were flattened correctly.
{
  const cases = [
    [
      'html with escaped tags',
      '<title type="html">A &lt;b&gt;bold&lt;/b&gt; claim</title>',
      'A bold claim',
    ],
    [
      'double-escaped entities (WordPress style)',
      '<title type="html">Alice &amp;amp; Bob</title>',
      'Alice & Bob',
    ],
    [
      'xhtml wrapper',
      '<title type="xhtml"><div xmlns="http://www.w3.org/1999/xhtml">X<b>y</b></div></title>',
      'X y',
    ],
    ['plain text', '<title>Plain title</title>', 'Plain title'],
    ['entities in plain text', '<title>Tom &amp; Jerry</title>', 'Tom & Jerry'],
  ];
  for (const [label, tag, expected] of cases) {
    const parsed = parseFeed(
      `<feed xmlns="http://www.w3.org/2005/Atom">${tag}<entry><title>E</title><id>1</id></entry></feed>`,
      'https://f.test/a'
    );
    assert.equal(parsed.title, expected, `feed-level title (${label})`);
    // The title is rendered with `textContent` everywhere, so markup in it is always a defect.
    assert.ok(!/[<>]/.test(parsed.title), `feed-level title (${label}) carries no markup`);
  }
  const subtitle = parseFeed(
    '<feed xmlns="http://www.w3.org/2005/Atom"><title>T</title>'
    + '<subtitle type="html">A &lt;em&gt;sub&lt;/em&gt; B</subtitle>'
    + '<entry><title>E</title><id>1</id></entry></feed>',
    'https://f.test/a'
  );
  assert.equal(subtitle.description, 'A sub B', 'the feed-level <subtitle> is flattened too');
  // An empty or missing title still falls back to the feed address, not to ''.
  for (const tag of ['<title></title>', '']) {
    const parsed = parseFeed(
      `<feed xmlns="http://www.w3.org/2005/Atom">${tag}<entry><title>E</title><id>1</id></entry></feed>`,
      'https://f.test/a'
    );
    assert.equal(parsed.title, 'https://f.test/a', 'a nameless feed is named after its address');
  }
}

/* ============ 3. a space-separated date is one instant, in every timezone ============ */
//
// `2024-03-04 10:00:00` (a space where RFC 3339 wants `T`) is accepted by V8 as *local* time, so
// the same feed stored 10:00Z in UTC, 02:00Z in Asia/Shanghai and 15:00Z in America/New_York — a
// ±14 h spread for one declared instant. The repair that was supposed to normalise it only ran
// when `Date.parse` *failed*, which for this shape it never does, so it was dead code.
//
// The value declares no zone at all, so the only deterministic reading is UTC. This is asserted
// by parsing the same string under several `TZ` settings in child processes: the bug is
// invisible in a UTC CI container, which is exactly why it survived eleven rounds.
{
  const { execFileSync } = await import('node:child_process');
  const script = `
    const { parseFeed } = await import(${JSON.stringify(path.join(ROOT, 'src/lib/parser.js'))});
    const xml = '<rss version="2.0"><channel><title>C</title><item><title>I</title>'
      + '<pubDate>2024-03-04 10:00:00</pubDate></item></channel></rss>';
    const out = [];
    for (const d of ['2024-03-04 10:00:00', '2024-03-04 10:00:00 +0800', '2024-03-04T10:00:00Z', '2024-03-04T10:00:00']) {
      const parsed = parseFeed(xml.replace('2024-03-04 10:00:00', d), 'https://f.test/r');
      out.push(parsed.items[0].publishedAt);
    }
    console.log(JSON.stringify(out));
  `;
  const runIn = (tz) => JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    env: { ...process.env, TZ: tz },
    encoding: 'utf8',
  }).trim());
  const utc = runIn('UTC');
  const shanghai = runIn('Asia/Shanghai');
  const newYork = runIn('America/New_York');
  const kiritimati = runIn('Pacific/Kiritimati');
  assert.equal(utc[0], Date.UTC(2024, 2, 4, 10, 0, 0), 'the space form is read as UTC');
  // All four forms are asserted across zones, index 3 included.
  //
  // Index 3 used to be excluded, with the comment "a no-zone `T` form stays local time". That was
  // pinning the defect, not the fix: `2024-03-04T10:00:00` declares no zone either, so it names
  // no instant any more than the space form does — and the repair that normalises the space form
  // only matched `[ \t]+` as the separator, so the `T` spelling (the one RFC 3339 prescribes)
  // went straight to `Date.parse`, which reads a zone-less ISO date-time as *local* time. Same
  // feed, same instant, ±14 h apart depending on where the reader runs: 10:00Z in UTC, 02:00Z in
  // Asia/Shanghai, 15:00Z in America/New_York. The original intent of this assertion was "the
  // fix must not brute-force every date to UTC" — that is still checked, by the three
  // zone-declaring forms below keeping their own instants.
  //
  // "No zone designator ⇒ read as UTC" is the only deterministic reading, for exactly the reason
  // given for the space form above: the value carries no offset, so it does not identify an
  // instant; picking the reader's local zone makes the stored timestamp — and therefore the item
  // id, the sort order and retention — depend on where the reader happens to run.
  for (const [label, values] of [['Asia/Shanghai', shanghai], ['America/New_York', newYork], ['Pacific/Kiritimati', kiritimati]]) {
    assert.deepEqual(values, utc, `${label} reads the same instant for every form`);
  }
  // An explicit offset already names an instant and must keep it.
  assert.equal(utc[1], Date.UTC(2024, 2, 4, 2, 0, 0), 'an explicit +0800 offset is honoured');
  assert.equal(utc[2], Date.UTC(2024, 2, 4, 10, 0, 0), 'and so is a trailing Z');
  assert.equal(utc[3], Date.UTC(2024, 2, 4, 10, 0, 0), 'a no-zone T form is read as UTC too, not as local time');
}

console.log('review-twelve: OPML folders, host:port addresses');

/* ============ 4. one unclosed leaf <outline> no longer leaks its folder ============ */
//
// A feed outline that is neither self-closed nor closed pushed its inherited folder onto the
// stack and never popped it, so the *folder's* `</outline>` popped the phantom instead. Every
// later top-level feed in the file then inherited that folder — silently, with no error.
{
  const withUnclosedLeaf = `<opml><body>
    <outline text="Tech"><outline type="rss" text="A" xmlUrl="https://a.test/f">
    </outline>
    <outline type="rss" text="B" xmlUrl="https://b.test/f"/>
    <outline text="News"><outline type="rss" text="C" xmlUrl="https://c.test/f"/></outline>
  </body></opml>`;
  // 期望值在第十四轮改了：`['Tech', 'DEF', 'News']` → `['Tech', 'Tech', 'News']`。
  //
  // 这份文件里的 A 是 `<outline type="rss" …>`，**没有**自己的闭合标签，紧跟的 `</outline>`
  // 是文件夹 Tech 的。旧的期望值之所以是 `DEF`，是因为当时 `</outline>` 无条件 pop：它把
  // Tech 弹掉，于是 B 落到默认文件夹——那是**巧合**，不是「未闭合叶子不泄漏」的实现。同一个
  // 无条件 pop 也把显式闭合的订阅源 outline（Feedly / Inoreader 的写法）的闭合标签错算到
  // 文件夹头上，B 因此丢掉了自己的文件夹。
  //
  // 现在订阅源 outline 的闭合标签只消耗它自己：`parseOpml` 用一条 `nesting` 栈按嵌套顺序记下
  // 「这一层是文件夹还是订阅源」，A 的 `</outline>` 弹出的那一层是订阅源，于是不碰
  // `folderStack`，Tech 留在栈上，B 正确地继承 Tech。
  // 这条断言的本意——「未闭合叶子不要泄漏文件夹」——仍然成立，而且由 C 钉住：C 在 News 文件夹
  // 里、C 自己是自闭合的，News 之后没有泄漏，所以 C 仍是 `News` 而不是被继承成 Tech。
  assert.deepEqual(
    parseOpml(withUnclosedLeaf, 'DEF').map((f) => f.folder),
    ['Tech', 'Tech', 'News'],
    'an explicit feed close no longer pops the enclosing folder'
  );
  // The well-formed shapes must be untouched by the fix.
  const wellFormed = `<opml><body>
    <outline text="Tech"><outline type="rss" text="A" xmlUrl="https://a.test/f"/></outline>
    <outline type="rss" text="B" xmlUrl="https://b.test/f"/>
    <outline text="News"><outline type="rss" text="C" xmlUrl="https://c.test/f"/></outline>
  </body></opml>`;
  assert.deepEqual(
    parseOpml(wellFormed, 'DEF').map((f) => f.folder),
    ['Tech', 'DEF', 'News'],
    'and a well-formed file assigns the same folders as before'
  );
  // A feed outline with children keeps its own folder (nothing is pushed for a feed, so its
  // children resolve against the enclosing folder).
  const nested = '<opml><body><outline text="Tech">'
    + '<outline type="rss" text="A" xmlUrl="https://a.test/f"><outline text="sub"/></outline>'
    + '</outline><outline type="rss" text="B" xmlUrl="https://b.test/f"/></body></opml>';
  assert.deepEqual(
    parseOpml(nested, 'DEF').map((f) => f.folder),
    ['Tech', 'DEF'],
    'a feed outline with children does not open a folder of its own'
  );
}

/* ============ 5. `host:port/path` without a scheme is a missing scheme, not a scheme ============ */
//
// `example.com:8080/feed` matches the *shape* of a scheme, so it was taken as written, parsed as
// protocol `example.com:` and refused: the add box answered "地址无效" for a perfectly good
// self-hosted FreshRSS/Miniflux address, and `parseOpml` dropped such an outline *silently*.
{
  assert.equal(
    normalizeFeedInputUrl('example.com:8080/feed'),
    'https://example.com:8080/feed',
    'a bare host:port gets the missing-scheme repair'
  );
  assert.equal(
    normalizeFeedInputUrl('localhost:8080/feed'),
    'https://localhost:8080/feed',
    'localhost with a port works too'
  );
  assert.equal(
    normalizeFeedInputUrl('miniflux.test:8080/feed'),
    'https://miniflux.test:8080/feed',
    'a dotted host with a port works too'
  );
  // Every genuine scheme decision is unchanged.
  for (const refused of ['file:///etc/passwd', 'javascript:alert(1)', 'data:text/html,x', 'https://user:pw@h/f']) {
    assert.equal(normalizeFeedInputUrl(refused), '', `${refused} is still refused`);
  }
  assert.equal(normalizeFeedInputUrl('https://ok.test/f'), 'https://ok.test/f', 'a real scheme is kept');
  assert.equal(normalizeFeedInputUrl('feed://b.test/rss'), 'https://b.test/rss', 'feed: is still normalised');
  assert.equal(normalizeFeedInputUrl('example.com/feed'), 'https://example.com/feed', 'a bare host still works');
  // …and an OPML file with such an address imports instead of dropping it silently.
  const imported = parseOpml(
    '<opml><body><outline type="rss" text="Self" xmlUrl="miniflux.test:8080/feed"/></body></opml>'
  );
  assert.equal(imported.length, 1, 'a host:port outline imports');
  assert.equal(imported[0].url, 'https://miniflux.test:8080/feed', 'with the repaired address');
}

console.log('review-twelve: ReDoS guard — three families it never looked at');

/* ============ 6. every `*` bomb is refused, and no legitimate pattern is ============ */
//
// `hasUnsafeFlatRun` filtered nullable quantifiers out of its chain, and `isNullableSite()` is
// true for `*` by definition — so the entire `*` family left the chain empty. `/.*.*.*x/`
// compiled as a real regex with no problem reported and cost 352 ms on a 200-character title
// (exponential, i.e. minutes at the 911-character cap). `/a*a*a*b/` was the same shape.
//
// The separator the filter existed for (`a+\s*a+\s*a+b` must stay a bomb even though `a` and `\s`
// do not overlap) is now handled by keeping the run's *anchor* across a nullable site instead of
// dropping the site and resetting.
{
  const verdict = (pattern) => {
    const compiled = compileFilterRules([{ id: 'r', pattern, action: 'hide' }], null, { cache: false });
    const rule = compiled.byAction.hide[0];
    return {
      type: rule.matcher.type,
      problem: (compiled.problems.find((p) => p.id === 'r') || {}).reason || '',
      rule,
    };
  };

  const bombs = [
    '/.*.*.*x/',
    '/a*a*a*b/',
    '/[\\s\\S]*[\\s\\S]*[\\s\\S]*x/',
    '/(a|a){20}c/',
    '/(a|aa){20}c/',
    '/(x|b+){12}z/',
    '/.{0,100}.{0,100}.{0,100}x/',
    '/[a-z]{0,20}[a-z]{0,20}[a-z]{0,20}[a-z]{0,20}[0-9]/',
    // A *non-capturing* group: the body is `?:a|a`, so a scanner that does not drop the `?:`
    // reads the first branch as `?:a` whose first atom is `?` — which overlaps nothing, so the
    // alternation looked disjoint. This spelling ran 42 s on a 911-character title while the
    // capturing `(a|a){20}c` was correctly refused.
    '/(?:a|a){20}c/',
    // Narrow bounds are a product, not a count: five `{0,9}` repeats are only "five repeats"
    // (under the three-repeat threshold) but 10^5 ways to split one run — 2.0 s at 911 chars.
    '/[a-z]{0,9}[a-z]{0,9}[a-z]{0,9}[a-z]{0,9}[a-z]{0,9}z/',
    '/.{0,300}.{0,300}x/',
    // Two `\s*` that can consume the same characters, with a nullable `#?` between them. The
    // shipped digest rule used to spell its issue number this way and took 1.1 s on a title of
    // 911 spaces — the guard is right, the *pattern* was the bug (it now requires the `#`).
    '/\\s*#?\\s*\\d+/',
  ];
  for (const pattern of bombs) {
    const { type, problem } = verdict(pattern);
    assert.equal(type, 'substring', `${pattern} is downgraded to a literal search`);
    assert.equal(problem, 'unsafe', `${pattern} is reported as unsafe in the rule panel`);
  }
  // A downgraded rule must also *behave*: it searches for its own text, which never occurs, so
  // it is an inert rule rather than a frozen page. 911 characters is the parser's title cap.
  const hostile = { title: 'a'.repeat(911), excerpt: '', author: '' };
  for (const pattern of bombs) {
    const { rule } = verdict(pattern);
    const started = performance.now();
    ruleMatchesArticle(hostile, rule);
    const elapsed = performance.now() - started;
    assert.ok(elapsed < 50, `${pattern} must stay cheap on a 911-character title (took ${elapsed.toFixed(1)} ms)`);
  }

  // Every legitimate pattern that was a regex before must still be one. These are the shapes the
  // guard has to keep, and each was verified to compile to a real RegExp.
  const kept = [
    '/(\\d+\\.){3}\\d+/',
    '/(a+b){2}/',
    '/(\\w+\\s+){2}/',
    '/(a|b){3}/',
    '/\\s*#\\s*\\d+/',
    '/^\\d{4}-\\d{2}-\\d{2}$/',
    '/foo/i',
    // Disjoint alternation under an unbounded repeat is deterministic: `(foo|bar)+` cannot
    // backtrack because the engine knows which branch consumed the input.
    '/(foo|bar)+baz/i',
    '/(?:true|false)+/i',
    '/(cat|dog)s?/',
    // Two small bounded repeats stay regexes: their product is 100, and they cost 2 ms.
    '/[a-z]{0,9}[a-z]{0,9}z/',
    '/.{0,4}.{0,4}x/',
  ];
  for (const pattern of kept) {
    const { type, problem } = verdict(pattern);
    assert.equal(type, 'regex', `${pattern} must stay a regex`);
    assert.equal(problem, '', `${pattern} must not be flagged`);
  }
  // `(foo|bar)+baz` was previously downgraded to a literal that occurs in no title, i.e. a
  // permanent silent no-op. It has to actually match now.
  const { rule: alternation } = verdict('/(foo|bar)+baz/i');
  assert.equal(
    ruleMatchesArticle({ title: 'foobarbaz', excerpt: '', author: '' }, alternation),
    true,
    '(foo|bar)+baz matches what it says it matches'
  );
  // An overlapping alternation under an unbounded repeat is still refused.
  for (const pattern of ['/(a|aa)+b/', '/(.+)+/', '/(ab+|cd+)+/']) {
    assert.equal(verdict(pattern).type, 'substring', `${pattern} is still refused`);
  }
  // `([a|b])+` is a *class* repeat — deterministic, 1 ms at 911 characters — so allowing it is
  // correct, not a hole. Asserted as a timing bound rather than a type, because either is fine.
  const { rule: classRepeat } = verdict('/([a|b])+z/');
  const started = performance.now();
  ruleMatchesArticle(hostile, classRepeat);
  assert.ok(performance.now() - started < 50, 'a class repeat stays cheap');
  // The shipped pack must survive every guard change.
  const pack = compileFilterRules([], {});
  // Two of the five shipped rules are off by default (`周报与合辑`, `招聘与征稿`), so `all` holds the
  // enabled subset. Assert against the default-on count rather than the pack size.
  const defaultOn = BUILTIN_FILTER_RULES.filter((rule) => rule.defaultEnabled !== false);
  assert.ok(pack.all.length >= 3, `the built-in pack compiles (${pack.all.length} enabled)`);
  assert.ok(pack.all.length <= BUILTIN_FILTER_RULES.length, 'and never more than the pack holds');
  assert.ok(defaultOn.length >= pack.all.length, 'premise: every compiled rule is default-on');
  for (const rule of pack.all) {
    assert.equal(rule.matcher.type, 'regex', `built-in ${rule.id} stays a regex`);
    assert.ok(!pack.problems.some((p) => p.id === rule.id), `built-in ${rule.id} is not flagged`);
  }
}

/* ============ 7. a keyword rule is folded exactly like the haystack it searches ============ */
//
// The haystack is whitespace-folded (`title\nexcerpt\nauthor` → single spaces, lower-cased) and
// the search box folds its query the same way, but the rule *needle* was only lower-cased. The
// same string therefore worked in the search box and silently never matched as a rule — and the
// panel reported nothing wrong, because nothing was wrong with the syntax.
{
  const hides = (pattern, title) => {
    const compiled = compileFilterRules([{ id: 'r', pattern, action: 'hide' }], null, { cache: false });
    return ruleMatchesArticle({ title, excerpt: '', author: '' }, compiled.byAction.hide[0]);
  };
  assert.equal(hides('foo  bar', 'foo  bar'), true, 'a double space in the rule matches a double space');
  assert.equal(hides('foo  bar', 'foo\nbar'), true, 'and matches the same text wrapped across lines');
  assert.equal(hides('foo bar', 'foo  bar'), true, 'a single space in the rule matches a run of spaces');
  assert.equal(hides('foo  bar', 'foo bar'), true, 'and a run of spaces matches a single space');
  assert.equal(hides('ABC', 'abc'), true, 'a keyword is still case-insensitive');
  assert.equal(hides('foo bar', 'nothing here'), false, 'and it does not match unrelated text');
  // A regex body keeps the raw text: `^`/`$` with `m` has to see the real newlines.
  const compiled = compileFilterRules([{ id: 'g', pattern: '/^foo$/m', action: 'hide' }], null, { cache: false });
  assert.equal(
    ruleMatchesArticle({ title: 'x\nfoo', excerpt: '', author: '' }, compiled.byAction.hide[0]),
    true,
    'a regex rule still sees raw line boundaries'
  );
  // The rule and the search box now agree about the identical string.
  const article = { title: 'foo  bar', excerpt: '', author: '' };
  assert.ok(getArticleSearchText(article).includes('foo bar'), 'the haystack is folded');
  assert.equal(hides('foo bar', article.title), true, 'so a rule written as displayed matches');
}

/* ============ 7b. the measured backstop catches what the heuristics miss ============ */
//
// Every structural test is an approximation, and each round of this guard found a shape the
// approximations missed: `(a|a){20}` inside a bounded repeat, `.*.*.*`, `(?:a|a)`, the product of
// narrow bounds, group modifiers, wildcard gaps. Rather than add a seventh approximation, the
// guard now ends with a *measurement*: run the pattern against short hostile haystacks and refuse
// it if it already shows super-linear cost.
//
// The two corpora below are the calibration. Ordinary rules must all stay regexes; the bombs must
// all be refused. Both directions are asserted, because a probe that only catches bombs would be
// indistinguishable from one that refuses everything.
{
  const verdict = (pattern) => {
    const compiled = compileFilterRules([{ id: 'r', pattern, action: 'hide' }], null, { cache: false });
    return compiled.byAction.hide[0].matcher.type;
  };
  // Thirty rules a real user writes: ad blockers, date and number matchers, word boundaries,
  // e-mail and file-extension shapes. Measured worst case: 0.03 ms on the probe's haystacks.
  const ordinary = [
    '/sponsored/', '/广告/', '/推广|广告|福利/', '/\\[推广\\]/', '/\\[广告\\]/',
    '/\\b(sponsored|advertisement)\\b/i', '/limited time offer/i', '/giveaway/i',
    '/^\\s*\\[AD\\]/i', '/\\d{4}-\\d{2}-\\d{2}/', '/v\\d+\\.\\d+/',
    '/release notes/i', '/(rumor|rumour)s?/i', '/AI|人工智能/i', '/\\bRust\\b/', '/C\\+\\+/',
    '/\\bissue\\s*#\\d+/i', '/newsletter\\s*#\\s*\\d+/i',
    '/weekly (?:roundup|digest)/i', '/(tutorial|guide|how to)/i',
    '/\\b(update|changelog)\\b/i', '/\\w+@\\w+\\.\\w+/', '/[a-z]+\\.(js|ts|py)\\b/',
    '/(?:v|version)\\s*\\d+/i', '/\\$\\d+/', '/\\d+% off/i', '/sale|discount|deal/i',
    '/\\b(webinar|podcast episode)\\b/i', '/^(?:re: )?\\w+/', '/https?:\\/\\//',
  ];
  for (const pattern of ordinary) {
    assert.equal(verdict(pattern), 'regex', `an ordinary rule stays a regex: ${pattern}`);
  }
  // Shapes the structural passes never saw, each measured at 0.4 ms or worse on the probe.
  const measuredBombs = [
    '/(a+)?(a){2}a{3,}(?:a|a)z/', // 1.1 s at the 911-character cap
    '/[ab](a|b)*[ab]{2}[^x]?(a+)z/', // 2.2 s
    '/(a)+[a-z][a-z](a*)?z/', // 3.7 s
    '/(a|b)+(?:a|b)+z/', // 2.3 s
    '/\\w+.[^x]{0,9}(a|b)*z/', // 31 s
    '/(a+)(a|b)[ab]{3,}(a|a)(?:a|b){2,4}z/', // 11 s
    '/[a-z]+[a-z]+z/', // 74 ms — a two-repeat split, refused rather than merely slow
  ];
  const hostile = { title: 'a'.repeat(911), excerpt: '', author: '' };
  for (const pattern of measuredBombs) {
    const compiled = compileFilterRules([{ id: 'r', pattern, action: 'hide' }], null, { cache: false });
    const rule = compiled.byAction.hide[0];
    assert.equal(rule.matcher.type, 'substring', `the backstop refuses ${pattern}`);
    const started = performance.now();
    ruleMatchesArticle(hostile, rule);
    const elapsed = performance.now() - started;
    assert.ok(elapsed < 50, `${pattern} is inert after the downgrade (took ${elapsed.toFixed(1)} ms)`);
  }
  // Compiling a rule must stay cheap enough to do on every storage reload.
  const started = performance.now();
  for (const pattern of ordinary) compileFilterRules([{ id: 'r', pattern, action: 'hide' }], null, { cache: false });
  const perRule = (performance.now() - started) / ordinary.length;
  assert.ok(perRule < 5, `the backstop costs well under 5 ms per rule (measured ${perRule.toFixed(2)} ms)`);
}

console.log('review-twelve: storage — write cost, key oracle, reclaimable residue');

/* ============ 8. a metadata-only save does not deserialise the whole store ============ */
//
// `reconcileBodyKeys()` asked "is this body present?" by enumerating storage. Its guard was
// `claiming.length === 0`, which does not fire for a metadata-only save (every row carries a
// fingerprint), so a prune, a delete or a retention pass paid a full deserialisation of every
// cached body: measured 22.6 MB per save at 20 000 rows, twice that for a body-bearing save,
// against a 200 MB budget — on a worker MV3 kills for long runs.
//
// The answer is already known in memory (only this module evicts bodies), so the fast path costs
// no I/O at all. The fallback still exists for a store a *killed worker* left inconsistent, but
// only where the runtime offers a cheap `getKeys()`.
{
  const makeStore = ({ getKeys = true } = {}) => {
    const store = new Map();
    const stats = { dumps: 0, dumpChars: 0 };
    const area = {
      async get(key) {
        if (key === null || key === undefined) {
          stats.dumps += 1;
          const all = Object.fromEntries(store);
          for (const value of Object.values(all)) {
            stats.dumpChars += typeof value === 'string' ? value.length : JSON.stringify(value).length;
          }
          return all;
        }
        const list = Array.isArray(key) ? key : [key];
        const out = {};
        for (const k of list) if (store.has(k)) out[k] = store.get(k);
        return out;
      },
      async set(obj) { for (const [k, v] of Object.entries(obj)) store.set(k, v); },
      async remove(keys) { for (const k of Array.isArray(keys) ? keys : [keys]) store.delete(k); },
      async getBytesInUse() { return 0; },
    };
    if (getKeys) area.getKeys = async () => [...store.keys()];
    globalThis.chrome.storage.local = area;
    return { store, stats };
  };
  const FEED = { id: 'f1', url: 'https://f.test/rss', title: 'F', folder: '', siteUrl: '', icon: '', lastFetched: 1, failCount: 0 };
  const ROWS = 5000;

  // The module captured `extApi` when it was first evaluated, so the store must be installed
  // before the import and the module re-imported per case to pick up a different mock shape.
  const { store, stats } = makeStore({ getKeys: true });
  const rows = [];
  for (let i = 0; i < ROWS; i += 1) {
    store.set(`body:a${i}`, 'x'.repeat(1000));
    rows.push({
      id: `a${i}`, feedId: 'f1', title: 't', link: 'l', excerpt: 'e', author: '',
      publishedAt: 1e6 - i, bodyKey: '1000:1000:fp', read: false, starred: false,
    });
  }
  store.set('articles', rows);
  store.set('feeds', [FEED]);

  const storage = await import('../src/lib/storage.js');
  await storage.saveFeedsAndArticles([FEED], rows.map((r) => ({ ...r })), null, false, []);
  assert.equal(stats.dumps, 0, 'a metadata-only save enumerates nothing');

  // Every row must still claim its body: the fingerprint is the only thing that lets the merge
  // tell "cached and current" from "needs a re-fetch", and stripping it made the refresh path
  // treat the feed as bodyless, which disables conditional requests.
  const stored = store.get('articles') || [];
  const lost = stored.filter((r) => !r.bodyKey).length;
  assert.equal(lost, 0, `no row loses its fingerprint (lost ${lost} of ${stored.length})`);

  // A store the runtime cannot enumerate cheaply must be left alone rather than repaired from a
  // truncated window: `getKeys()` only exists from Chromium 130 / Firefox 143, and on the older
  // range the dump path returns the newest 4 000 keys — so "not in the window" read as "body
  // gone" and stripped 16 002 of 20 000 live fingerprints.
  const old = makeStore({ getKeys: false });
  for (let i = 0; i < ROWS; i += 1) {
    old.store.set(`body:a${i}`, 'x'.repeat(1000));
  }
  old.store.set('articles', rows.map((r) => ({ ...r })));
  old.store.set('feeds', [FEED]);
  const storageOld = await import('../src/lib/storage.js?old=1');
  await storageOld.saveFeedsAndArticles([FEED], rows.map((r) => ({ ...r })), null, false, []);
  assert.equal(old.stats.dumps, 0, 'and the dump path is not used at all for a metadata-only save');
  const oldStored = old.store.get('articles') || [];
  assert.equal(
    oldStored.filter((r) => !r.bodyKey).length,
    0,
    'no fingerprint is stripped on a runtime without getKeys()'
  );
}

/* ============ 9. a budget-refused body is reclaimable ============ */
//
// `buildPayload()` drops `bodyKey` from a row whose new body the per-save budget skipped, so it
// degrades honestly to the excerpt. The *previous* body is still stored under the same
// `body:<id>` key, and `pruneOrphanBodies()` considered it valid purely because the article row
// existed — while `trimBodyStorage()` only evicts bodies a row still *claims*. A budget-refused
// body therefore became invisible, unbudgeted residue that no later sweep could remove, and it
// accumulated with every large refresh while the budget pass went on evicting live bodies.
{
  const store = new Map();
  const area = {
    async get(key) {
      if (key === null || key === undefined) return Object.fromEntries(store);
      const list = Array.isArray(key) ? key : [key];
      const out = {};
      for (const k of list) if (store.has(k)) out[k] = store.get(k);
      return out;
    },
    async set(obj) { for (const [k, v] of Object.entries(obj)) store.set(k, v); },
    async remove(keys) { for (const k of Array.isArray(keys) ? keys : [keys]) store.delete(k); },
    async getBytesInUse() { return 0; },
    async getKeys() { return [...store.keys()]; },
  };
  globalThis.chrome.storage.local = area;
  const FEED = { id: 'f1', url: 'https://f.test/rss', title: 'F', folder: '', siteUrl: '', icon: '', lastFetched: 1, failCount: 0 };
  const rows = Array.from({ length: 40 }, (_, i) => ({
    id: `a${i}`, feedId: 'f1', title: 't', link: 'l', excerpt: 'e', author: '',
    publishedAt: 1e6 - i, read: false, starred: false,
  }));
  const storage = await import('../src/lib/storage.js?budget=1');

  const seed = {};
  for (const row of rows) seed[row.id] = 'o'.repeat(90000);
  await storage.saveFeedsAndArticles([FEED], rows, seed, false, []);

  const countBodies = () => [...store.keys()].filter((k) => k.startsWith('body:')).length;
  const claimed = () => (store.get('articles') || []).filter((r) => r.bodyKey).length;
  assert.equal(countBodies(), 40, 'premise: every body is stored and claimed');
  assert.equal(claimed(), 40, 'premise: every row claims its body');

  // 40 × 120 000 characters = 4.8 M, past the 4 M per-save budget.
  const changed = {};
  for (const row of rows) changed[row.id] = 'n'.repeat(120000);
  await storage.saveFeedsAndArticles([FEED], rows, changed, false, []);
  const unclaimedAfterSave = countBodies() - claimed();
  assert.ok(unclaimedAfterSave > 0, 'premise: the budget refused some bodies');

  // The housekeeping a refresh pays for must reclaim them.
  await storage.maintainStorage();
  assert.equal(
    countBodies() - claimed(),
    0,
    'a budget-refused body is reclaimed by the next sweep instead of leaking'
  );
}

console.log('review-twelve: UI — named controls, focus hand-off, released memory');

/* ============ 10. every per-card control names its article ============ */
//
// The star button was fixed for exactly this ("with 100 cards on screen every star button was
// called 收藏"), and the other two card controls were not: a screen-reader user tabbing the 被过滤
// list heard "保留, button" on every row. The assertion is on the source because the card builders
// are DOM-only; the DOM suites exercise the same controls.
{
  const src = read('src/reader.js');
  for (const key of ['cardKeep', 'cardExempt']) {
    const named = new RegExp(`setLabel\\((?:keepBtn|exemptChip), \`\\$\\{t\\('${key}'\\)\\}: \\$\\{art\\.title\\}`);
    assert.match(src, named, `${key} is named after the article, not just the action`);
  }
  assert.match(src, /setLabel\(starBtn, `\$\{art\.starred \? t\('unstar'\) : t\('star'\)\}: \$\{art\.title\}`\)/, 'and so is the star');
  // No card control may be left with a bare action label.
  assert.doesNotMatch(src, /keepBtn\.title = t\('cardKeep'\)/, 'the keep button is not labelled by action alone');
}

/* ============ 11. focus is handed on when the activated card disappears ============ */
//
// The list rebuild hands focus back by identity. The list-level branch already had an explicit
// "the control that was activated may have disappeared" fallback; the card branch did not, so
// un-starring in 我的收藏 (or keeping a filtered article) detached the node the user had just
// activated and focus fell to `<body>` — the next Tab restarted at the top of the page, where
// Enter lands on 全部刷新.
//
// Round 15 added a second landing spot — `#searchInput`, for the case where the operation empties
// the list and there is no first card left to take the focus — and hoisted the lookup both
// branches now need into one `listFallbackFocus()` helper. The assertion used to demand the
// *inline* `els.articleList.querySelector('.article-card[data-article-id]')?.focus?.(…)` spelling,
// so the refactor failed it even though the behaviour is unchanged and strictly wider. It now
// asserts the two things that actually matter: the card branch delegates to the shared fallback,
// and that fallback still reaches for the first surviving card.
{
  const src = read('src/reader.js');
  const cardBranch = src.slice(
    src.indexOf('if (focusedArticleId) {'),
    src.indexOf('} else if (focusedAction) {')
  );
  assert.ok(cardBranch.length > 0, 'premise: the card focus branch exists');
  assert.match(
    cardBranch,
    /else \{[\s\S]*?listFallbackFocus\(\)/,
    'a card that removed itself hands focus on through the shared fallback'
  );
  const helper = src.slice(
    src.indexOf('const listFallbackFocus'),
    src.indexOf('const listFallbackFocus') + 400
  );
  assert.ok(helper.length > 0, 'premise: the shared fallback exists');
  assert.match(
    helper,
    /els\.articleList\.querySelector\('\.article-card\[data-article-id\]'\)\s*\|\|\s*els\.searchInput/,
    'a card that removed itself hands focus to the first surviving card'
  );
  assert.match(
    helper,
    /\?\.focus\?\.\(\{ preventScroll: true \}\)/,
    'and the fallback focuses without scrolling, so the list does not jump'
  );
}

/* ============ 12. all three query-clearing paths release the haystack ============ */
//
// The first search keystroke materialises a folded haystack for every row (~830 B at 20 000
// rows, measured 18–30 MB) and caches it on the article object, which the reader holds until the
// next full reload — indefinitely with `refreshInterval: 0`. Only the `input` handler released
// it; the Esc clear and `jumpToArticle()`'s reset both emptied `ui.search` without releasing, so
// "type a search, press Esc" — the most natural way to leave a search — reclaimed nothing.
{
  const src = read('src/reader.js');
  assert.match(src, /function maybeReleaseDerivedText\(\)/, 'the release is a shared helper');
  const calls = src.match(/^\s*maybeReleaseDerivedText\(\);/gm) || [];
  assert.equal(calls.length, 3, 'the input handler, the Esc clear and jumpToArticle all call it');
  assert.match(
    src,
    /if \(String\(ui\.search \|\| ''\)\.trim\(\) !== ''\) return;/,
    'and it only releases once the query is really empty'
  );
  // It must run *before* the repaint, or the rebuild re-materialises what it just freed.
  const escIndex = src.indexOf("els.searchInput.value = '';\n        ui.search = '';");
  assert.ok(escIndex > 0, 'premise: the Esc clear exists');
  const escBlock = src.slice(escIndex, escIndex + 400);
  assert.ok(
    escBlock.indexOf('maybeReleaseDerivedText()') < escBlock.indexOf('renderArticleList()'),
    'the Esc path releases before it repaints'
  );
}

/* ============ 13. the injected interval option follows a language switch ============ */
//
// `applyI18nIfNeeded` re-derives the JS-built surfaces `applyI18nToDOM` cannot reach, and the
// settings dialog's third such surface was missed: a non-standard refresh interval injects an
// `<option>` with no `data-i18n`, so it stayed in the previous language while the rest of the
// page changed — the exact defect the comment above the other two describes.
{
  const src = read('src/reader.js');
  const i18nBlock = src.slice(
    src.indexOf('function applyI18nIfNeeded()'),
    src.indexOf('function cacheBody(')
  );
  assert.match(i18nBlock, /updateStorageSummary\(\)/, 'the storage summary is refreshed');
  assert.match(i18nBlock, /renderFilterScopeOptions\(\)/, 'the scope options are refreshed');
  assert.match(
    i18nBlock,
    /opt\.dataset\.custom === '1'[\s\S]{0,120}intervalCustom/,
    'and the injected custom-interval option is relabelled'
  );
}

/* ============ 14. a detected-feed button in flight does not still say "subscribe" ============ */
//
// `aria-label` wins the accessible-name computation, and `paintDetectedButton()` set it to the
// idle "订阅: <feed>". The click handler wrote only `textContent`, so a disabled in-flight button
// announced a live Subscribe action.
{
  const src = read('src/popup.js');
  assert.match(
    src,
    /btn\.setAttribute\('aria-label', `\$\{t\('subscribing'\)\}: \$\{df\.title\}`\)/,
    'the in-flight state names itself in the accessible name too'
  );
}

/* ============ 14b. the pre-JS markup matches the default setting ============ */
//
// `DEFAULT_SETTINGS.listCollapsed` is `true` and `applyListCollapsed()` runs on the first render,
// but the markup shipped the opposite state: `aria-expanded="true"` and a visible `#listControls`.
// Every load therefore painted a filter row and collapsed it one frame later — the same
// first-paint jump the stylesheet explicitly avoids for `--sidebar-w`.
{
  const html = read('src/reader.html');
  const toggle = html.match(/<button[^>]*id="controlsToggle"[^>]*>/s);
  assert.ok(toggle, 'premise: the toggle button exists');
  assert.match(toggle[0], /aria-expanded="false"/, 'the toggle ships collapsed');
  assert.match(toggle[0], /is-collapsed/, 'and carries the collapsed class, so the caret matches');
  assert.match(
    html,
    /<div id="listControls" class="list-controls" hidden>/,
    'and the panel itself ships hidden'
  );
}

console.log('review-twelve: build — a typo cannot build, a bad package.json cannot be papered over');

/* ============ 15. the build CLI refuses what it does not understand ============ */
//
// `--help` used to run a full build (exit 0), and `--version 1.2.3 9.9.9` silently dropped the
// trailing argument because the loop broke after consuming the flag — the same "looks like a
// successful build of the wrong version" the positional check exists to prevent, one position
// further along. `packageVersion()` also returned the historical `1.0.0` on a corrupt
// `package.json`, producing a publishable package stamped with a wrong number and exit code 0.
{
  const { parseVersionArg } = await import('../scripts/build.mjs');
  assert.throws(() => parseVersionArg(['--bogus']), /Unknown option/, 'an unknown flag is refused');
  assert.throws(
    () => parseVersionArg(['--version', '1.2.3', '9.9.9']),
    /Unexpected argument/,
    'an argument after --version is refused, not silently dropped'
  );
  assert.match(parseVersionArg(['--help']), /Usage: node scripts\/build\.mjs/, '--help prints usage');
  assert.equal(parseVersionArg(['--version', '1.2.3']), '1.2.3', 'and a valid invocation still works');
  // A corrupt `package.json` must fail loudly, and an explicit `--version` must still work.
  const buildSrc = read('scripts/build.mjs');
  assert.doesNotMatch(
    buildSrc,
    /return '1\.0\.0';/,
    'the historical fallback version is gone: a corrupt package.json must not build as 1.0.0'
  );
  assert.match(buildSrc, /has no valid numeric "version"/, 'it fails with a message that names the fix');
}

console.log('review-twelve: manifests and docs');

/* ============ 16. the two manifests cannot drift apart ============ */
//
// Each manifest used to be asserted on a *different* subset, so a permission or a CSP rule added
// to only one target shipped silently — and nothing referenced `minimum_chrome_version` at all.
{
  const chromium = JSON.parse(read('manifests/chromium.json'));
  const firefox = JSON.parse(read('manifests/firefox.json'));
  assert.deepEqual(chromium.permissions, firefox.permissions, 'both targets request the same permissions');
  assert.deepEqual(chromium.host_permissions, firefox.host_permissions, 'and the same host permissions');
  assert.deepEqual(chromium.content_security_policy, firefox.content_security_policy, 'and the same CSP');
  assert.equal(chromium.minimum_chrome_version, '110', 'the Chrome floor is pinned by a test');
  // Every permission has to be accounted for: a new one added without a test is how `activeTab`
  // sat in both manifests with nothing exercising it.
  const USED = {
    storage: /extApi\.storage\./,
    unlimitedStorage: null,
    alarms: /extApi\.alarms\./,
    notifications: /extApi\.notifications/,
    activeTab: null,
    scripting: /extApi\.scripting\.executeScript/,
  };
  for (const permission of chromium.permissions) {
    assert.ok(Object.hasOwn(USED, permission), `"${permission}" has no rule in this test — add one or drop it`);
    const pattern = USED[permission];
    if (!pattern) continue;
    // `lib/browser-api.js` is where `scripting.executeScript` actually lives, so the whole
    // `src/` tree has to be searched, not just the three page scripts.
    const allSrc = ['background.js', 'reader.js', 'popup.js', 'lib/browser-api.js']
      .map((f) => read(`src/${f}`))
      .join('\n');
    assert.match(allSrc, pattern, `"${permission}" is requested but its API is never called`);
  }
}

/* ============ 17. every test file is wired into `npm test` ============ */
//
// The suite is a hand-listed chain in `package.json`, so the next test file someone adds is dead
// code unless they also edit it — and CI cannot tell. This assertion is what tells.
{
  const pkg = JSON.parse(read('package.json'));
  const listed = new Set(
    [...pkg.scripts.test.matchAll(/tests\/[\w.-]+\.test\.mjs/g)].map((m) => m[0])
  );
  const onDisk = fs.readdirSync(path.join(ROOT, 'tests'))
    .filter((name) => name.endsWith('.test.mjs'))
    .map((name) => `tests/${name}`);
  const missing = onDisk.filter((name) => !listed.has(name));
  assert.deepEqual(missing, [], 'every tests/*.test.mjs file is executed by `npm test`');
  assert.equal(listed.size, onDisk.length, 'and the list has no stale entry');
}

console.log('REVIEW TWELVE PASSED: the last two lazy-star block strips are linear (and keep their semantics), Atom feed-level html/xhtml titles are flattened, a space-separated date is one instant in every timezone, one unclosed OPML leaf no longer leaks its folder, host:port addresses get the missing-scheme repair, three ReDoS families are closed (the `*` chain, alternation inside a bounded repeat, wide bounded braces, non-capturing groups, and the product of narrow bounds) while disjoint alternation and small bounded repeats stay regexes, a measured backstop refuses every bomb the heuristics missed without touching thirty ordinary rules, keyword rules fold whitespace exactly like the haystack, a metadata-only save enumerates nothing and strips no fingerprint, a budget-refused body is reclaimable, every card control names its article, a card that removes itself hands focus on, all three query-clearing paths release the haystack, the injected interval option follows a language switch, an in-flight subscribe button names itself, the pre-JS markup matches the collapsed default, the build CLI refuses typos and a corrupt package.json, the two manifests cannot drift, and every test file is wired into the suite.');
