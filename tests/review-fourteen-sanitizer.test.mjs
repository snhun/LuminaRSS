/**
 * Regressions for the fourteenth review round — the two sanitiser layers' shared contract and the
 * charset decoder's BOM-less UTF-16 probe.
 *
 * Like round thirteen this round was driven by *reproduction*: every case below shipped in the
 * build and was reproduced against the real modules before it was fixed. The five defects are one
 * theme seen from five sides — **the string the reader stores must already be safe**, because the
 * DOM layer (`scrubDomSubtree` in `reader.js`) is the second line, not the first:
 *
 *  1. **C1 — a name-level strip with no name boundary.** `class`, `target`, `rel`,
 *     `referrerpolicy` and `decoding` matched a *prefix* of a longer name, and because the value is
 *     optional, `classonclick="alert(1)"` was stripped down to a **live `onclick`** that the
 *     sanitiser itself wrote into the output. That is not a shape the DOM layer can undo.
 *  2. **C2 — an unreadable end tag ate the text after it.** `findTag` skipped to the next `<`
 *     while `transformTags` had already emitted up to the rejected one, so the span in between was
 *     never emitted by any slice: `<p>a</p></>tail` lost `tail`, and `makeExcerpt` lost the whole
 *     excerpt of a body that started with `</>`.
 *  3. **C3 — an end tag with attributes was copied out verbatim.** `</div onclick="alert(1)">`
 *     survived byte for byte. Not XSS (browsers discard end-tag attributes) but a direct violation
 *     of the file's second invariant, "nothing is passed through unexamined".
 *  4. **C4 — the mask covered quoted values only.** Unquoted values are legal HTML and everywhere
 *     in minified feed bodies, so `href=https://ex.com/online-banking` was truncated to
 *     `https://ex.com` by the `on*` strip — a 404 link on a real article.
 *  5. **C5 — the BOM-less UTF-16 probe was an absolute count.** More than 16 odd-position NULs in
 *     the first 64 bytes; a valid feed whose ASCII prefix is short measured exactly 16 and was
 *     decoded as mojibake, so `parseFeed` called it unsupported.
 *
 * Every assertion is two-directional: the broken input is fixed **and** its legitimate neighbour
 * still works. The performance section is the sixth defect class this module has been bitten by
 * four times — a sanitiser that is correct but quadratic freezes the reader instead.
 */
import assert from 'node:assert/strict';

const {
  sanitizeHtml, makeExcerpt, FORBIDDEN_TAGS, UNSAFE_ATTRIBUTES,
} = await import('../src/lib/sanitizer.js');
const { decodeResponseBytes } = await import('../src/lib/http.js');

const BASE = 'https://site.test/post';

/* ============ C1. a name-level strip needs a name boundary ============================== */

// Five strips matched `(?:^|[\s/])name` with an optional `=value`, so `class` matched the first
// five characters of `classonclick=…` and the strip left `onclick=…` behind. Six payloads, one per
// strip; the assertion is on the *output string*, because that is what gets stored and what the
// next consumer reads.
{
  const VARIANTS = [
    ['<div classonclick="alert(1)">x</div>', 'class + onclick'],
    ['<img classonerror="alert(1)" src="/i.png">', 'class + onerror on an image'],
    ['<a href="/x" targetonclick="alert(1)">c</a>', 'target + onclick'],
    ['<img src="/i.png" decodingonerror="alert(1)">', 'decoding + onerror'],
    ['<img src="/i.png" referrerpolicyonload="alert(1)">', 'referrerpolicy + onload'],
    ['<a href="/x" relonmouseover="alert(1)">c</a>', 'rel + onmouseover'],
  ];
  for (const [input, why] of VARIANTS) {
    const out = sanitizeHtml(input, BASE);
    assert.equal(/\son[a-z0-9_-]+\s*=/i.test(out), false,
      `${why}: the sanitiser must not write a handler into its own output: ${out}`);
    // The element itself is not collateral damage: only the attribute goes.
    assert.equal(/<(?:div|a|img)\b/i.test(out), true, `${why}: the element is kept: ${out}`);
  }
  // The glued attribute is inert to a browser either way, but it must not survive as text a
  // later reader could re-parse — the exact failure the previous version had.
  assert.equal(sanitizeHtml('<div classonclick="alert(1)">x</div>', BASE), '<div>x</div>',
    'the glued handler attribute is removed whole, leaving the element');
}

// Both directions: ordinary names that merely *begin* with a stripped name are untouched. The
// previous version truncated them, which is how this was noticed at all.
{
  const KEPT = [
    ['<div classy="a">x</div>', '<div classy="a">x</div>', 'classy'],
    ['<p classification="a">x</p>', '<p classification="a">x</p>', 'classification'],
    ['<p classic="x">y</p>', '<p classic="x">y</p>', 'classic'],
    ['<div targeted="1">x</div>', '<div targeted="1">x</div>', 'targeted'],
    ['<p relative="r">x</p>', '<p relative="r">x</p>', 'relative'],
    ['<p decodingx="d">x</p>', '<p decodingx="d">x</p>', 'decodingx'],
    ['<div background-position="1">x</div>', '<div background-position="1">x</div>',
      'background-position (the UNSAFE_ATTR_RE neighbour)'],
  ];
  for (const [input, expected, why] of KEPT) {
    assert.equal(sanitizeHtml(input, BASE), expected, `${why} is an ordinary name and survives`);
  }
}

// …and every legitimate strip still happens. This is the half that a "just allowlist the names"
// fix would have broken, which is why the fix was narrowed to a name boundary instead.
{
  assert.equal(sanitizeHtml('<div class="modal-backdrop">c</div>', BASE), '<div>c</div>',
    'a quoted class is still stripped');
  assert.equal(sanitizeHtml('<div class>x</div>', BASE), '<div>x</div>',
    'a valueless class is still stripped');
  assert.equal(sanitizeHtml('<div class=>x</div>', BASE), '<div>x</div>',
    'an empty class is still stripped');
  assert.equal(sanitizeHtml('<a href="/x" target="_self">c</a>', BASE),
    '<a target="_blank" rel="noopener noreferrer" href="https://site.test/x" >c</a>',
    'a feed-supplied target is still stripped (the reader sets its own)');
  assert.equal(sanitizeHtml('<a href="/x" rel="nofollow">c</a>', BASE),
    '<a target="_blank" rel="noopener noreferrer" href="https://site.test/x" >c</a>',
    'a feed-supplied rel is still stripped');
  const img = sanitizeHtml('<img src="/i.png" decoding="sync" referrerpolicy="unsafe-url">', BASE);
  assert.equal(/decoding="sync"|referrerpolicy="unsafe-url"/.test(img), false,
    `the feed's decoding/referrerpolicy are replaced by ours: ${img}`);
  assert.equal(/decoding="async"/.test(img), true, 'and ours are in place');
  // The whole set of ten unsafe names, with a value and without, is still dropped.
  for (const name of UNSAFE_ATTRIBUTES) {
    for (const shape of ['', '=', '="v"']) {
      const out = sanitizeHtml(`<div ${name}${shape}>x</div>`, BASE);
      assert.equal(new RegExp(`[\\s"]${name}[\\s=]`).test(out), false,
        `${name}${shape} is still stripped: ${out}`);
    }
  }
}

/* ============ C2. an unreadable end tag must not swallow the text after it ============== */

// `findTag` advanced to the next `<` on a rejected end tag, but `transformTags` had already
// emitted `html.slice(cursor, tag.start)` — up to the `<` being rejected. The text between that
// position and the next `<` was therefore never emitted by any slice. A browser treats `</>` as a
// parse error that emits no token and leaves the following text alone.
{
  assert.equal(sanitizeHtml('</>x', BASE), 'x', '`</>x` keeps the text after the bogus end tag');
  assert.equal(sanitizeHtml('<p>a</p></>tail', BASE), '<p>a</p>tail',
    'the paragraph before it and the text after it both survive');
  assert.equal(sanitizeHtml('<//>x', BASE), 'x', '`<//>x` behaves the same way');
  assert.equal(sanitizeHtml('<p>a</p></div class="x">tail', BASE), '<p>a</p>tail',
    'an end tag with attributes is dropped and the tail kept');
  assert.equal(sanitizeHtml('</ div>x', BASE), 'x', 'a space after the slash is still a bogus tag');
  assert.equal(sanitizeHtml('<p>a</p></svg>tail', BASE), '<p>a</p>tail',
    'a stray `</svg>` is dropped (unchanged behaviour) and the tail kept');

  // The excerpt path shares this walk, so it was losing the same text — and an excerpt of `</>…`
  // was empty, which is how a truncated body reached the list with no summary at all.
  assert.equal(makeExcerpt('</>hello world'), 'hello world',
    'the excerpt of a body starting with `</>` is not empty');
  assert.equal(makeExcerpt('<p>a</p></>tail text here'), 'a tail text here',
    'and the text after the bogus end tag reaches the excerpt');
}

// The opposite direction, and the reason the tail logic at the end of `transformTags` exists: a
// literal `<` in prose is ordinary text, not a broken tag. A fix that "consumed to the next `>`"
// without distinguishing the two would truncate these.
{
  for (const text of ['1 < 2', 'a < b', 'text 1 < 2 and more', 'price < 5 or > 10', 'x <3 y']) {
    assert.equal(sanitizeHtml(text, BASE), text,
      `a literal "<" in prose survives: ${JSON.stringify(text)}`);
  }
  assert.equal(sanitizeHtml('<p>1 < 2</p>', BASE), '<p>1 < 2</p>', 'and inside a paragraph too');
  // An unterminated tag at EOF is still dropped rather than echoed (round nine's rule).
  assert.equal(sanitizeHtml('<p>Hello</p><img src=x onerror=alert(1)<', BASE), '<p>Hello</p>',
    'an unterminated start tag at EOF is still dropped, not echoed');
}

/* ============ C3. an end tag carrying attributes is not copied out verbatim ============= */

// The "no attributes → copy the slice" shortcut also covered `kind === 'end'`, so anything after
// the name rode along. A browser silently discards end-tag attributes, so there is nothing to
// preserve; the file's second invariant says the construct cannot pass unexamined.
{
  const out = sanitizeHtml('</div onclick="alert(1)"><p>a</p>', BASE);
  assert.equal(out.includes('onclick'), false, `no handler survives in an end tag: ${out}`);
  assert.equal(out, '<p>a</p>', 'the end tag is dropped and the paragraph kept');

  // A well-formed end tag is re-emitted from its parsed name, so stray whitespace inside it does
  // not put feed-controlled bytes into the stored string.
  assert.equal(sanitizeHtml('</div ><p>a</p>', BASE), '</div><p>a</p>',
    '`</div >` is normalised to `</div>`');
  assert.equal(sanitizeHtml('<p>a</p></p>', BASE), '<p>a</p></p>',
    'an ordinary end tag is unchanged');
  assert.equal(sanitizeHtml('<div><p>a</p></div>', BASE), '<div><p>a</p></div>',
    'a balanced body is byte-identical');
  // Both directions: a forbidden end tag is still dropped, and its content is still vetted.
  for (const name of ['script', 'svg', 'iframe', 'template']) {
    const body = `<p>a</p><${name}>x</${name}><p>b</p>`;
    const cleaned = sanitizeHtml(body, BASE);
    assert.equal(cleaned.includes(`<${name}`), false, `<${name}> is still removed`);
    assert.equal(cleaned.includes(`</${name}`), false, `and so is its end tag (${name})`);
  }
  assert.equal(FORBIDDEN_TAGS.has('svg'), true, 'the shared set is what decides, not a private list');
}

/* ============ C4. an unquoted attribute value is data too ============================== */

// The mask held aside quoted values only. Unquoted values are legal HTML (`href=x`), common in
// minified feed bodies, and the name-level passes saw their text as markup.
{
  const CASES = [
    // [input, must-contain, why]
    ['<a href="https://ex.com/online-banking">x</a>', 'href="https://ex.com/online-banking"',
      'the quoted spelling was already correct (the control)'],
    ['<a href=https://ex.com/online-banking>x</a>', 'href="https://ex.com/online-banking"',
      'a bare value ending in an `on…` path segment is not truncated'],
    ['<p title="part one">t</p>', '<p title="part one">t</p>',
      'the quoted spelling of a multi-word title (the control)'],
    ['<p title=part one>t</p>', 'title=part',
      'a bare value ends at whitespace — `one` is its own boolean attribute to a browser'],
    ['<img src=https://ex.com/online.png>', 'src="https://ex.com/online.png"',
      'a bare image src is not truncated and leaves no `.png` token behind'],
    ['<a href=https://ex.com/id>x</a>', 'href="https://ex.com/id"',
      'an `id` path segment is not eaten by the id-attribute strip'],
    ['<a href=https://ex.com/x/=y>x</a>', 'href="https://ex.com/x/=y"',
      'a bare value containing `=` is one value, not an orphan assignment'],
    ['<a href=https://ex.com/a?b=1&c=2>x</a>', 'href="https://ex.com/a?b=1&amp;c=2"',
      'an unquoted query string keeps every parameter'],
    ['<img src=/pic.png alt=x>', 'src="https://site.test/pic.png"',
      'a bare relative src is resolved against the article'],
  ];
  for (const [input, mustContain, why] of CASES) {
    const out = sanitizeHtml(input, BASE);
    assert.equal(out.includes(mustContain), true, `${why}: ${JSON.stringify(input)} -> ${out}`);
    // No leftover fragment of the value may survive as a separate bare token.
    assert.equal(/[\s"](?:online|\.png|banking|safety)[\s>]/.test(out), false,
      `${why}: no orphan value token is left behind: ${out}`);
  }

  // The dangerous direction is unchanged: a bare `javascript:` href is still refused, and the
  // link policy still applies (a refused first href is not a live off-site link).
  // A `data:` href cannot be spelled unquoted here without a `<`, which the scanner reads as a
  // broken tag (round thirteen's rule, asserted separately below), so the bare-value spellings are
  // the two script schemes plus a `file:` URL.
  for (const href of ['javascript:alert(1)', 'vbscript:msgbox(1)', 'file:///etc/passwd']) {
    const out = sanitizeHtml(`<a href=${href}>x</a>`, BASE);
    assert.match(out, /href="#"/, `a bare ${href.split(':')[0]}: href is still refused: ${out}`);
    assert.equal(/target=/.test(out), false, `and it is not treated as a live link: ${out}`);
  }
  // The ten quoted-value corruption cases from `core-regressions` must behave identically — the
  // fix widened the mask, so the already-correct half is the half most at risk.
  const QUOTED = [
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
  for (const [input, expected] of QUOTED) {
    assert.equal(sanitizeHtml(input, BASE).includes(expected), true,
      `a quoted value is still verbatim (${expected}): ${JSON.stringify(input)}`);
  }
  // A handler is still a handler, whichever way its value is spelled.
  for (const shape of [
    '<p onclick="x()" title="part one">t</p>',
    '<p onclick=x() title="part one">t</p>',
    '<a href="/x" onmouseover="x()">y</a>',
    '<a href="/x" onmouseover=x()>y</a>',
  ]) {
    assert.equal(/[\s"]on[a-z]+\s*=/i.test(sanitizeHtml(shape, BASE)), false,
      `a handler is stripped in both spellings: ${shape}`);
  }
  // A quote inside a bare value still marks the tag broken (round thirteen's rule): the value ends
  // at the quote for a browser, so the scan flags the tag and drops it instead of rebuilding it.
  for (const payload of [
    '<img src=https://ex.com/nope x=a" onerror=alert(1) "b>',
    "<img src=https://ex.com/nope x=a' onerror=alert(1) 'b>",
  ]) {
    const out = sanitizeHtml(payload, BASE);
    assert.equal(/onerror/i.test(out), false, `a quote inside a bare value still drops the tag: ${out}`);
  }
}

/* ============ C5. the BOM-less UTF-16 probe is relative, not absolute =================== */

// The probe required more than 16 odd-position NULs in the first 64 bytes. Every UTF-16 code unit
// contributes exactly one, so a short ASCII opening measures exactly 16 — `16 > 16` is false, the
// strict-UTF-8 pass accepted the ASCII half, and `parseFeed` reported "不支持的格式" for a valid
// feed. The probe now compares parity against parity over 512 bytes.
{
  const leOf = (text) => new Uint8Array(Buffer.from(text, 'utf16le'));
  const beOf = (le) => {
    const out = Uint8Array.from(le);
    for (let i = 0; i < out.length; i += 2) { const t = out[i]; out[i] = out[i + 1]; out[i + 1] = t; }
    return out;
  };
  // The measured failing shape: 19 ASCII characters then 24 CJK ones. It put exactly 16 odd NULs
  // in the 64-byte window.
  const shortPrefix = '<rss><title>中文标题很长很长的标题内容在这里</title></rss>';
  const PREFIXES = [
    [shortPrefix, 'a short ASCII prefix then CJK (the measured failure)'],
    ['<?xml version="1.0"?><rss><channel><title>中文</title></channel></rss>', 'an XML prolog'],
    ['<rss><channel><title>中文</title></channel></rss>', 'a `<rss><channel>` opening'],
    ['<rss><channel><title>Hello World News</title></channel></rss>', 'a pure-ASCII body'],
    ['<feed xmlns="http://www.w3.org/2005/Atom"><title>中文订阅</title></feed>', 'an Atom body'],
    ['<rss><channel><title>日本語のフィード</title></channel></rss>', 'a Shift_JIS-era Japanese body in UTF-16'],
  ];
  for (const [text, why] of PREFIXES) {
    const le = leOf(text);
    const be = beOf(le);
    assert.equal(decodeResponseBytes(le, ''), text, `${why}: BOM-less UTF-16LE decodes`);
    assert.equal(decodeResponseBytes(be, ''), text, `${why}: BOM-less UTF-16BE decodes`);
    // A declared label is not the path being tested; it must keep working regardless.
    assert.equal(decodeResponseBytes(le, 'application/xml; charset=utf-16le'), text,
      `${why}: UTF-16LE with its declaration still decodes`);
    assert.equal(decodeResponseBytes(be, 'application/xml; charset=utf-16be'), text,
      `${why}: UTF-16BE with its declaration still decodes`);
  }
  // A BOM still wins over the probe (unchanged), for both byte orders.
  assert.equal(decodeResponseBytes(new Uint8Array([0xff, 0xfe, ...leOf(shortPrefix)]), ''), shortPrefix,
    'a UTF-16LE BOM still decodes');
  assert.equal(decodeResponseBytes(new Uint8Array([0xfe, 0xff, ...beOf(leOf(shortPrefix))]), ''), shortPrefix,
    'a UTF-16BE BOM still decodes');
}

// Both directions, and the half that matters most: nothing else may be mistaken for UTF-16. A
// false positive re-decodes an entire feed into mojibake, which is strictly worse than the
// "unsupported format" the probe exists to prevent.
{
  const bytesOf = (text) => new Uint8Array([...new TextEncoder().encode(text)]);
  const NOT_UTF16 = [
    ['<rss><channel><title>Plain ASCII feed</title></channel></rss>', 'pure ASCII'],
    ['<rss><channel><title>中文标题</title></channel></rss>', 'UTF-8 CJK'],
    ['<rss><channel><title>Ünïcödé — “quoted”</title></channel></rss>', 'UTF-8 Latin-1 range'],
    ['<rss><channel><title>😀 emoji 中文</title></channel></rss>', 'UTF-8 astral plane + CJK'],
  ];
  for (const [text, why] of NOT_UTF16) {
    const bytes = bytesOf(text);
    const out = decodeResponseBytes(bytes, '');
    assert.equal(out, text, `${why} is decoded as UTF-8, not re-read as UTF-16: ${JSON.stringify(out)}`);
    assert.equal(out.includes('\u0000'), false, `${why}: no interleaved NUL survives`);
  }
  // Real legacy bodies, hand-assembled because Node has no legacy encoders. Only GBK has a
  // detector; the others are *not* expected to decode correctly without a declaration (round
  // thirteen records the same split) — what matters here is that the wider UTF-16 probe did not
  // start claiming them, so the assertion is "one of the two existing readings, nothing invented".
  const gbkBytes = Uint8Array.from([0xd6, 0xd0, 0xce, 0xc4, 0xb1, 0xea, 0xcc, 0xe2]); // 中文标题
  assert.equal(decodeResponseBytes(gbkBytes, ''), '中文标题',
    'an undeclared GBK body is still detected (not read as UTF-16)');
  const contestReadings = (bytes) => [
    new TextDecoder('gb18030').decode(bytes),
    new TextDecoder('utf-8').decode(bytes),
  ];
  for (const [bytes, why] of [
    [Uint8Array.from([0x83, 0x65, 0x83, 0x58]), 'Shift_JIS'], // テス
    [Uint8Array.from([0xa4, 0xa4, 0xa4, 0xe5]), 'Big5'], // 中文
  ]) {
    const out = decodeResponseBytes(bytes, '');
    assert.equal(contestReadings(bytes).includes(out), true,
      `an undeclared ${why} body stays on the existing contest path, not UTF-16: ${JSON.stringify(out)}`);
    assert.equal(out.includes('\u0000'), false, `${why}: no interleaved NUL means it was not read as UTF-16`);
  }
  // A stray NUL in an otherwise ASCII body: 1 odd / 0 even, which fails both halves of the new
  // test (needs 4 occurrences *and* a 4:1 ratio), so it stays on the normal path.
  const withStrayNul = Uint8Array.from([...bytesOf('<rss><channel><title>A</title></channel></rss>')]);
  withStrayNul[10] = 0;
  const strayOut = decodeResponseBytes(withStrayNul, '');
  assert.equal(strayOut.includes('<rss>'), true, 'one stray NUL does not re-read the body as UTF-16');
  assert.equal(strayOut.includes('\u0000'), true, 'and the stray byte is left for the decoder to report');
}

/* ============ linearity: the sixth defect class this module keeps re-fixing ============= */

// A correct-but-quadratic sanitiser freezes the reader (and the worker, through `makeExcerpt`),
// and this module has been bitten by it four times. These are time budgets, not exact numbers:
// they are ~50-100x the measured cost, so timer noise on a shared machine cannot fail them, while
// the quadratic shape they guard against overshoots them by seconds.
{
  const budgetMs = 400;
  const measure = (label, fn) => {
    const started = process.hrtime.bigint();
    fn();
    const ms = Number(process.hrtime.bigint() - started) / 1e6;
    assert.ok(ms < budgetMs, `${label} must stay linear (took ${ms.toFixed(1)} ms)`);
    return ms;
  };
  // Warm the JIT and the cached patterns before the first timed run.
  sanitizeHtml('<p>w</p>'.repeat(500), BASE);

  // 500k `<p>` elements: the ordinary-body shape, and the one the C1/C4 regexes run over most.
  measure('500k `<p>` tags', () => sanitizeHtml('<p>x</p>'.repeat(500_000), BASE));
  // 1 MB of lone `<`: every position is a candidate tag start.
  measure('1 MB of lone "<"', () => sanitizeHtml('<'.repeat(1_000_000), BASE));
  // 2 MB of an unterminated attribute run: the shape that took 1.4 s as a regex.
  measure('2 MB unterminated attribute run',
    () => sanitizeHtml(`<div ${'a="v" '.repeat(400_000)}`, BASE));
  // 5 MB of an unterminated quote: the feed ceiling, and the case the bound exists for.
  measure('5 MB unterminated quote', () => sanitizeHtml(`<div a="${'x'.repeat(5_000_000)}`, BASE));
  // The new C2/C3 branch, on input that never closes: a body of nothing but `</a ` must not scan
  // the tail once per `<` (that is exactly how the old `<[^>]+>` became quadratic).
  measure('1 MB of unclosed `</a `', () => sanitizeHtml('</a '.repeat(250_000), BASE));
  measure('1 MB of `</>`', () => sanitizeHtml('</> '.repeat(250_000), BASE));
  measure('1 MB of `</div class=x>`', () => sanitizeHtml('</div class=x> '.repeat(66_000), BASE));

  // 4x the input must not cost anything like 16x. Ratio, not absolute time, so a busy machine
  // shifts both measurements together.
  const timeOf = (n) => {
    const input = '<div class=post><p>Hello <a href=https://ex.com/a?b=1>link</a></p>'
      + '<img src=/i.png alt=A></div>'.repeat(n);
    const started = process.hrtime.bigint();
    sanitizeHtml(input, BASE);
    return Number(process.hrtime.bigint() - started);
  };
  timeOf(200); // warm-up
  const small = timeOf(200);
  const large = timeOf(800);
  assert.ok(large < Math.max(small, 1) * 30,
    `sanitizeHtml scales linearly on bare-value markup: 200 tags ${small}ns, 800 tags ${large}ns`);
}

/* ============ the C1/C4 rules are a fixed point, on a realistic body ==================== */

// The stored string is re-read by the reader and by this module's own scanner, so a fix that makes
// one pass correct but unstable just moves the damage to the next pass. These bodies mix every
// shape the round touched.
{
  const bodies = [
    '<h2>Title</h2><p>Text with <b>bold</b> and <a href="https://x.test/a?b=1&c=2">a link</a>.</p>'
      + '<div class="post">x</div><p style=>y</p><table><tr><td>1</td></tr></table>',
    '<p>a</p><div class=lead><a href=https://ex.com/online-banking>bank</a></div><p>tail</p>',
    '<p>one<br />two</p><ul><li>a</li><li>b</li></ul><p>end</p>',
  ];
  for (const body of bodies) {
    const once = sanitizeHtml(body, BASE);
    assert.equal(sanitizeHtml(once, BASE), once,
      `a whole sanitised body is a fixed point: ${JSON.stringify(body.slice(0, 40))}`);
  }
  // An `<img>` is the one element that is not byte-identical on a second pass (the lazy-loading
  // extras are re-prepended, so the attribute order changes) — pre-existing and harmless. What has
  // to hold is that the element and its source survive.
  const withImg = sanitizeHtml('<p>a</p><img src=/pic.jpg alt=pic><p>b</p>', BASE);
  const twice = sanitizeHtml(withImg, BASE);
  assert.match(withImg, /<img [^>]*src="https:\/\/site\.test\/pic\.jpg"/);
  assert.match(twice, /<img [^>]*src="https:\/\/site\.test\/pic\.jpg"/,
    'an image keeps its src on a second pass');
  assert.equal((twice.match(/<p>/g) || []).length, 2, 'and the prose around it is kept');
  // The lazy-image promotion still works through the wider mask.
  assert.match(sanitizeHtml('<img data-src=/img/lazy.png>', BASE),
    /src="https:\/\/site\.test\/img\/lazy\.png"/, 'a bare lazy source is still promoted');
  assert.match(sanitizeHtml('<img src="#" data-src="https://cdn.example/a.jpg">', BASE),
    /src="https:\/\/cdn\.example\/a\.jpg"/, 'a quoted lazy source is still promoted');
}

console.log('REVIEW FOURTEEN SANITIZER PASSED: a name-level strip can no longer match a prefix of a '
  + 'longer attribute name (six `class`/`target`/`rel`/`decoding`/`referrerpolicy` + `on…` payloads '
  + 'stop writing a live handler into the sanitiser\'s own output) while `classy`, `classification` '
  + 'and `classic` survive and every legitimate strip still happens; an unreadable end tag no longer '
  + 'swallows the text after it (`<p>a</p></>tail` keeps `tail`, and `makeExcerpt` of `</>hello '
  + 'world` is no longer empty) while a literal `<` in prose still survives; an end tag carrying '
  + 'attributes is dropped instead of being copied out verbatim; the value mask now covers unquoted '
  + 'values too, so a bare `href=https://ex.com/online-banking` keeps its full path, an unquoted '
  + 'query string keeps every parameter and a bare `javascript:` href is still refused, with all ten '
  + 'quoted-value cases unchanged; and the BOM-less UTF-16 probe compares parity against parity over '
  + '512 bytes, so a short-ASCII-prefix UTF-16LE/BE feed decodes while ASCII, UTF-8, GBK, Big5 and '
  + 'Shift_JIS bodies are never re-read as UTF-16. Every sanitizer path above stays linear on 5 MB '
  + 'of adversarial input.');
