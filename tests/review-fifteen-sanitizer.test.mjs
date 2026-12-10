/**
 * Regressions for the fifteenth review round — HTML cleaning and character encoding.
 *
 * Four defects, each reproduced against the real modules before it was fixed, and each with a
 * two-directional assertion: the broken input is fixed **and** its legitimate neighbour still works.
 * The sanitiser's two stated invariants are the frame for all of it:
 *
 *  1. A quoted or bare attribute value is *data*, never markup.
 *  2. Nothing is passed through unexamined — an unparseable construct is dropped, never echoed.
 *
 *  S1. **The BOM-less UTF-16 probe assumed the even NUL count is 0.** It is not: every BMP
 *      character `U+xx00` stores its zero *low* byte at an even index, and 一 U+4E00 / 需 U+9700 /
 *      退 U+9000 / 最 U+6700 are ordinary Chinese. A 92-character sentence contained 9 of them
 *      (9.8%), which dropped the odd:even ratio to 4.0:1 and failed `odd > even * 4`; the same
 *      text at twice the length measured 3.28:1 and failed too, while a shorter copy (6.56:1)
 *      passed — the same feed decoded or not depending only on how much prose it carried.
 *  S2. **`</script ` tail candidates made the raw-text end scan O(n²).** `[^>]*` scans to EOF when
 *      there is no `>`, and the engine restarts that scan at every later `</script `, so an
 *      unclosed raw-text element followed by N of them cost N²: 288 KB took 2.6 s, extrapolating
 *      to 850 s at the 5 MB ceiling.
 *  S3. **An empty bare value followed by a quoted attribute dropped the whole element.** The bare
 *      value swallowed the *next* attribute's `=`, the scan then met an orphan quote and flagged
 *      the tag `suspect`; the start tag was dropped but its end tag kept, so the output was
 *      unbalanced (`<div a= b="c">TEXT</div>` → `TEXT</div>`).
 *  S4. **`valid >= invalid` called a real GBK body "damaged UTF-8".** 1 920 of GBK's 23 940
 *      two-byte characters (8.0%) are also valid two-byte UTF-8 sequences, and they include
 *      一 为 之 说 也 时 要 去 十 然 小 同 么 学 前 只 没 实. The mis-decode produced zero U+FFFD,
 *      so nothing reported it: "小学同学" became "Сѧͬѧ" with `parseFeed` succeeding.
 *  S6. **`makeExcerpt` put a space where every tag was.** Correct for `<br>`/`<p>`, wrong for
 *      inline elements: `<p>Un<b>believ</b>able</p>` became "Un believ able". The excerpt is the
 *      card body *and* the search haystack, so the word a user can see on screen was unfindable.
 */
import assert from 'node:assert/strict';

const { sanitizeHtml, makeExcerpt } = await import('../src/lib/sanitizer.js');
const { decodeResponseBytes } = await import('../src/lib/http.js');

const BASE = 'https://site.test/post';

/* ===================== S1. BOM-less UTF-16 is decided structurally ====================== */

// The measured failing shape: 92 code units of ordinary Chinese prose, whose characters include
// nine `U+xx00` (low byte zero). It is the *text*, not the encoding, that decides the old ratio.
const S1_PROSE = '一、时间为之前说，二、需要退货说明，三、小学同学没有去学习。'
  + '一、最新的消息是时间为之前，二、需求是退货，三、小学同学没有去学习。'
  + '一、一同前去学校，二、只要十分钟，三、之前说的没有问题。';
{
  const leOf = (text) => new Uint8Array(Buffer.from(text, 'utf16le'));
  const beOf = (le) => {
    const out = Uint8Array.from(le);
    for (let i = 0; i < out.length; i += 2) { const t = out[i]; out[i] = out[i + 1]; out[i + 1] = t; }
    return out;
  };
  const utf8Of = (text) => new Uint8Array([...new TextEncoder().encode(text)]);

  // The exact ratio the old probe measured on this text, so the assertion documents the mechanism
  // rather than just the outcome: 72 odd NULs against 18 even ones is 4.0:1, and `72 > 18 * 4` is
  // false. Any future "just widen the ratio" fix has to explain this number — and the fact that a
  // shorter copy of the same prose measures 6.56:1 and passed, which is why no threshold works.
  {
    const measured = `<rss version="2.0"><channel><title>${S1_PROSE}</title>`
      + `<description>${S1_PROSE}</description></channel></rss>`;
    const bytes = leOf(measured);
    const probe = bytes.subarray(0, Math.min(bytes.length, 512));
    let odd = 0; let even = 0;
    for (let i = 0; i < probe.length; i += 1) {
      if (probe[i] !== 0) continue;
      if (i % 2 === 1) odd += 1; else even += 1;
    }
    assert.ok(odd >= 4 && even > 0, `the failing shape has both parities of NUL (odd=${odd} even=${even})`);
    assert.equal(odd > even * 4, false,
      `and its ratio is below the old 4:1 threshold (odd=${odd} even=${even})`);
    // The shorter copy of the same prose *did* clear the old bar, which is the length dependence
    // the fix removes. Asserting it keeps the next reader from "fixing" this by widening the ratio.
    const shortBytes = leOf(`<rss version="2.0"><channel><title>${S1_PROSE}</title></channel></rss>`);
    const shortProbe = shortBytes.subarray(0, Math.min(shortBytes.length, 512));
    let shortOdd = 0; let shortEven = 0;
    for (let i = 0; i < shortProbe.length; i += 1) {
      if (shortProbe[i] !== 0) continue;
      if (i % 2 === 1) shortOdd += 1; else shortEven += 1;
    }
    assert.equal(shortOdd > shortEven * 4, true,
      `the same prose in a shorter document cleared the old bar (odd=${shortOdd} even=${shortEven})`);
  }

  // Both byte orders, and both the plain `<rss>` shape and a JSON Feed one. The JSON case is why
  // the check accepts `{` as well as `<`.
  for (const [text, why] of [
    [`<rss version="2.0"><channel><title>${S1_PROSE}</title></channel></rss>`, 'a CJK-heavy RSS body'],
    [`<rss><channel><title>${S1_PROSE}</title><description>${S1_PROSE}</description></channel></rss>`,
      'the same prose twice'],
    [`<?xml version="1.0"?><rss><channel><title>${S1_PROSE}</title></channel></rss>`, 'an XML prolog'],
    ['{"version":"https://jsonfeed.org/version/1","title":"中文订阅","items":[]}', 'a JSON Feed body'],
  ]) {
    const le = leOf(text);
    const be = beOf(le);
    assert.equal(decodeResponseBytes(le, ''), text, `${why}: BOM-less UTF-16LE decodes`);
    assert.equal(decodeResponseBytes(be, ''), text, `${why}: BOM-less UTF-16BE decodes`);
  }

  // Length-independence is the whole point: the same text at three lengths must agree, because
  // the old probe answered differently for each of them.
  const base = `<rss><channel><title>${S1_PROSE}</title></channel></rss>`;
  for (const reps of [1, 2, 3, 4]) {
    const text = base.replace('</channel>', `${S1_PROSE.repeat(reps - 1)}</channel>`);
    assert.equal(decodeResponseBytes(leOf(text), ''), text,
      `the same prose at ${reps}x length still decodes as UTF-16LE`);
    assert.equal(decodeResponseBytes(beOf(leOf(text)), ''), text,
      `the same prose at ${reps}x length still decodes as UTF-16BE`);
  }

  // The other direction, which matters more: nothing else may be read as UTF-16. A false positive
  // re-decodes an entire feed into mojibake, which is worse than the failure it prevents.
  for (const [text, why] of [
    ['<rss><channel><title>Plain ASCII feed</title></channel></rss>', 'pure ASCII'],
    ['<rss><channel><title>中文标题</title></channel></rss>', 'UTF-8 CJK'],
    ['<rss><channel><title>Ünïcödé — “quoted”</title></channel></rss>', 'UTF-8 Latin-1 range'],
    ['<rss><channel><title>😀 emoji 中文</title></channel></rss>', 'UTF-8 astral plane + CJK'],
    ['<rss><channel><title>日本語のフィード</title></channel></rss>', 'UTF-8 Japanese'],
    ['<rss><channel><title>한국어 피드</title></channel></rss>', 'UTF-8 Korean'],
  ]) {
    const bytes = utf8Of(text);
    const out = decodeResponseBytes(bytes, '');
    assert.equal(out, text, `${why} is decoded as UTF-8, not re-read as UTF-16: ${JSON.stringify(out)}`);
    assert.equal(out.includes('\u0000'), false, `${why}: no interleaved NUL survives`);
  }
  // Legacy bodies stay on their existing paths (only GBK has a detector; the rest are recorded as
  // "not expected to decode without a declaration" in round thirteen). What matters here is that
  // the wider probe did not start claiming them.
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
      `an undeclared ${why} body stays on the contest path, not UTF-16: ${JSON.stringify(out)}`);
    assert.equal(out.includes('\u0000'), false, `${why}: no interleaved NUL means it was not read as UTF-16`);
  }
  // A stray NUL in an otherwise ASCII body decodes "cleanly" as UTF-16 — its ASCII bytes pair up
  // into plausible CJK — but never into a `<`, which is what keeps this body out of that branch.
  const withStrayNul = utf8Of('<rss><channel><title>A</title></channel></rss>');
  withStrayNul[10] = 0;
  const strayOut = decodeResponseBytes(withStrayNul, '');
  assert.equal(strayOut.includes('<rss>'), true, 'one stray NUL does not re-read the body as UTF-16');
  assert.equal(strayOut.includes('\u0000'), true, 'and the stray byte is left for the decoder to report');
  // A UTF-16 body that ends in a lone high surrogate is not valid UTF-16, so it must not be
  // claimed either — `fatal` is what makes that judgement, not a count.
  const loneSurrogate = Uint8Array.from([...leOf('<rss><channel><title>A</title></channel></rss>'), 0x00, 0xd8]);
  assert.equal(decodeResponseBytes(loneSurrogate, '').includes('\u0000'), true,
    'a lone trailing surrogate is not accepted as clean UTF-16');
}

/* ============ S2. the raw-text end scan is bounded, so `</script ` is linear ============= */

// The measured trigger: one *unclosed* `<script>`, then N `</script ` (whitespace, never a `>` —
// which a browser does not treat as a close tag either). Every candidate scanned to EOF.
{
  const BUDGET_MS = 200;
  const timeOf = (label, fn) => {
    const started = process.hrtime.bigint();
    fn();
    const ms = Number(process.hrtime.bigint() - started) / 1e6;
    assert.ok(ms < BUDGET_MS, `${label} must stay linear (took ${ms.toFixed(1)} ms)`);
    return ms;
  };

  // Warm the JIT and the cached patterns.
  sanitizeHtml('<script>' + '</script '.repeat(200), BASE);

  // The regression shape. 288 KB took 2.4 s before the bound and extrapolates to minutes at the
  // 5 MB ceiling, so this is the case that has to be timed, not just asserted for output.
  const quadratic = (n) => sanitizeHtml(`<script>${'</script '.repeat(n)}`, BASE);
  const small = timeOf('32 KB of `</script ` after an unclosed <script>', () => quadratic(4_000));
  const large = timeOf('288 KB of `</script ` after an unclosed <script>', () => quadratic(36_000));
  // 9x the input. Linear lands near 9x; the old quadratic shape landed near 81x (and in practice
  // 200x, because of the constant). The factor is generous so a noisy runner cannot fail it while
  // the quadratic form still overshoots it by two orders of magnitude.
  assert.ok(large < Math.max(small, 1) * 40,
    `the raw-text end scan is linear in the number of ` + '`</script ` candidates '
    + `(32 KB ${small.toFixed(1)} ms, 288 KB ${large.toFixed(1)} ms)`);

  // `makeExcerpt` is the reachable path (it runs on *uncapped* worker output), so time it too.
  const excerpt = (n) => makeExcerpt(`<script>${'</script '.repeat(n)}`);
  excerpt(200);
  const eSmall = timeOf('excerpt of 32 KB of `</script `', () => excerpt(4_000));
  const eLarge = timeOf('excerpt of 288 KB of `</script `', () => excerpt(36_000));
  assert.ok(eLarge < Math.max(eSmall, 1) * 40,
    `makeExcerpt is linear on the same shape (32 KB ${eSmall.toFixed(1)} ms, 288 KB ${eLarge.toFixed(1)} ms)`);

  // The bound must not have been bought by refusing real end tags. These four are the shapes a
  // browser ends a raw-text element at, and all four have to keep closing it — otherwise the
  // content after them is dropped with the tag (CODE_RAW_TEXT_TAGS runs to EOF).
  for (const [close, why] of [
    ['</script>', 'the plain form'],
    ['</script >', 'whitespace before `>`'],
    ['</script/>', 'a self-closing slash'],
    ['</script data-x="1">', 'an attribute run'],
  ]) {
    const out = sanitizeHtml(`<p>a</p><script>x${close}<p>b</p>`, BASE);
    assert.equal(out, '<p>a</p><p>b</p>', `a raw-text end tag in ${why} still closes it: ${JSON.stringify(out)}`);
    assert.equal(makeExcerpt(`<p>a</p><script>x${close}<p>b</p>`), 'a b',
      `and the excerpt keeps the prose after it (${why})`);
  }
  // A legitimate but longer attribute run is still recognised (the bound is 256, not 20).
  {
    const longClose = `</script ${'data-k="v" '.repeat(20)}>`;
    assert.equal(sanitizeHtml(`<p>a</p><script>x${longClose}<p>b</p>`, BASE), '<p>a</p><p>b</p>',
      'a 200-character end-tag attribute run is still recognised');
  }
  // The bounded tail must not become a way to smuggle a close tag *past* the bound either: an
  // unterminated raw-text element still drops only the tag for the non-code members, and the code
  // members still take their (invisible) tail with them.
  assert.equal(sanitizeHtml('<p>a</p><xmp>x</xmp>y<p>b</p>', BASE), '<p>a</p>y<p>b</p>',
    'an <xmp> still closes and keeps the text after it');
  assert.equal(sanitizeHtml('<p>a</p><script>x</script>y<p>b</p>', BASE), '<p>a</p>y<p>b</p>',
    'a closed <script> still keeps the text after it');
}

/* ================= S3. a dropped start tag takes its end tag with it ==================== */

// The trigger is minified HTML: an empty bare value immediately followed by a quoted attribute.
// A browser reads `a= b="c"` as ONE attribute (`a` = `b="c"`), so the shape is harmless — what
// was broken was the sanitiser's own response, which dropped the start tag and kept `</div>`.
{
  const tagCounts = (out) => ({
    open: (out.match(/<[a-z][a-z0-9]*[\s/>]/gi) || []).length,
    close: (out.match(/<\/[a-z][a-z0-9]*>/gi) || []).length,
  });
  const shapes = [
    '<div a= b="c">TEXT</div>',
    '<td colspan= class="x">CELL</td>',
    '<p title= class="x">TEXT</p>',
    '<a href= title="Link">LINK</a>',
    '<div class="w"><p a= b="c">T</p></div>',
    '<ul><li a= b="c">one</li><li>two</li></ul>',
    '<table><tr><td a= b="c">CELL</td><td>next</td></tr></table>',
  ];
  for (const shape of shapes) {
    const out = sanitizeHtml(shape, BASE);
    const { open, close } = tagCounts(out);
    assert.equal(open, close,
      `the output is balanced when a start tag is dropped (${open} open / ${close} close): ${JSON.stringify(shape)} → ${JSON.stringify(out)}`);
    // The visible text is the point of keeping the element's content at all.
    assert.ok(!out.includes('</div>') || out.includes('<div'),
      `no orphan </div> is emitted: ${JSON.stringify(out)}`);
    assert.ok(!out.includes('</td>') || out.includes('<td'),
      `no orphan </td> is emitted: ${JSON.stringify(out)}`);
    assert.ok(!out.includes('</li>') || out.includes('<li'),
      `no orphan </li> is emitted: ${JSON.stringify(out)}`);
  }
  // The content itself is never swallowed: dropping the pair must not eat the prose between them.
  assert.equal(sanitizeHtml('<p>keep</p><div a= b="c">TEXT</div><p>after</p>', BASE),
    '<p>keep</p>TEXT<p>after</p>', 'the dropped element keeps its text and its neighbours');
  assert.equal(makeExcerpt('<div a= b="c">TEXT</div>'), 'TEXT',
    'and the excerpt keeps the text, not the markup');

  // Nesting: the dropped start tag must take the *matching* end tag, not the first one it sees.
  // `<div a= b="c"><div>inner</div></div>` drops the outer start, keeps the inner pair, and drops
  // the last `</div>` — leaving `<div>inner</div>`, not `<div>inner</div></div>`.
  {
    const out = sanitizeHtml('<div a= b="c"><div>inner</div></div>', BASE);
    assert.equal(out, '<div>inner</div>', `a nested same-name element pairs correctly: ${JSON.stringify(out)}`);
    const counts = tagCounts(out);
    assert.equal(counts.open, counts.close, `and the output is balanced: ${JSON.stringify(out)}`);
    assert.equal(out.includes('inner'), true, 'and the text is kept');
  }
  // Three levels, with the *middle* one dropped: only that pair goes.
  {
    const out = sanitizeHtml('<div><div a= b="c"><div>deep</div></div></div>', BASE);
    assert.equal(tagCounts(out).open, tagCounts(out).close,
      `a dropped middle level leaves the output balanced: ${JSON.stringify(out)}`);
    assert.equal(out.includes('deep'), true, 'and keeps the deepest text');
  }
  // Two sibling suspect tags each lose their own end tag, so both pairs go.
  {
    const out = sanitizeHtml('<div a= b="c">one</div><div a= b="c">two</div>', BASE);
    assert.equal(out, 'onetwo', `two sibling suspect elements both balance: ${JSON.stringify(out)}`);
  }
  // The case a per-name *counter* gets wrong: a dropped start tag with a **kept** same-name tag
  // inside it. The kept one needs its own `</div>`, which comes first, so the pairing has to be
  // positional rather than "one dropped `<div>` is outstanding, eat the next `</div>`" — that rule
  // produced `<div>ok` with no close at all.
  for (const [html, expected, why] of [
    ['<div a= b="c">text<div>ok</div>', 'text<div>ok</div>', 'a kept same-name tag inside a dropped one'],
    ['<div a= b="c">x<p>y</p><div>ok</div>', 'x<p>y</p><div>ok</div>', 'with an unrelated tag before it'],
    ['<div a= b="c">x</div><div>ok</div>', 'x<div>ok</div>', 'a dropped tag followed by a kept sibling'],
  ]) {
    const out = sanitizeHtml(html, BASE);
    assert.equal(out, expected, `${why}: ${JSON.stringify(html)} → ${JSON.stringify(out)}`);
    const counts = tagCounts(out);
    assert.equal(counts.open, counts.close, `and the output is balanced: ${JSON.stringify(out)}`);
  }

  // The other direction: the suspect/glued drops that exist for safety still happen, and the
  // shapes that must survive still survive.
  assert.equal(sanitizeHtml('<img src="x"onerror="alert(1)">', BASE), '',
    'a glued onerror handler is still dropped');
  assert.equal(/onerror/i.test(sanitizeHtml('<img src=x onerror="alert(1)" <b>', BASE)), false,
    'a handler in an unparseable tag is still dropped');
  // An unquoted value containing `=` is *legal* and must not be truncated — this is the shape the
  // first proposed fix for S3 would have broken, so it is pinned here explicitly.
  assert.ok(
    sanitizeHtml('<a href=https://ex.com/s?q=1&x=2>t</a>', BASE)
      .includes('href="https://ex.com/s?q=1&amp;x=2"'),
    'an unquoted query string keeps every parameter'
  );
  assert.match(sanitizeHtml('<a href=https://ex.com/online-banking>t</a>', BASE),
    /href="https:\/\/ex\.com\/online-banking"/, 'and a bare path with an on-prefixed segment');
  // Ordinary markup is untouched by the new pairing code.
  assert.equal(sanitizeHtml('<p>a</p><p>b</p>', BASE), '<p>a</p><p>b</p>',
    'ordinary balanced markup is a fixed point');
  assert.equal(sanitizeHtml('<div><span>x</span></div>', BASE), '<div><span>x</span></div>',
    'nested ordinary markup is a fixed point');
  // Re-running the sanitiser on its own output must not change it (the module's fixed-point
  // property), including for the shapes the pairing code touches.
  for (const shape of shapes.concat(['<p>keep</p><div a= b="c">TEXT</div><p>after</p>'])) {
    const once = sanitizeHtml(shape, BASE);
    assert.equal(sanitizeHtml(once, BASE), once,
      `the output is a fixed point of sanitizeHtml: ${JSON.stringify(shape)} → ${JSON.stringify(once)}`);
  }

  // The pairing stack has to be pushed by **every** kept start tag, not only by the two branches
  // that happened to be written first. A kept start tag *with attributes* used to skip the push,
  // so a later `</name>` popped a flag belonging to an earlier tag and the dropped/kept decision
  // landed on the wrong pair: `<div a= b="c"><div class="k">i</div>tail</div>` pushed `true` for
  // the dropped outer `<div>`, nothing for the kept inner one, and the single `</div>` that closes
  // the *inner* element popped `true` and was eaten — leaving `<div>itail</div>`, i.e. the kept
  // element's own close tag consumed by a tag it never opened. A self-closing tag opens nothing
  // either, so it must not push either: `<div a= b="c"><div/>text</div>` lost the final `</div>`.
  //
  // Each of these is balanced on HEAD (which dropped only the start tag and left the end tag
  // behind), so a regression here would be a *new* imbalance, not a pre-existing one.
  // The counter above treats `<div/>` as an open, which is right for the shapes it guards and
  // wrong for the self-closing case below. This one counts whole tags and skips the ones that
  // open nothing.
  const pairedCounts = (out) => {
    let open = 0;
    let close = 0;
    for (const m of out.matchAll(/<(\/?)([a-z][a-z0-9]*)([^>]*)>/gi)) {
      const [, closing, name, attrs] = m;
      if (closing) close += 1;
      else if (!/\/\s*$/.test(attrs) && !/^(?:br|hr|img|input|meta|link|area|col|embed|source|track|wbr)$/i.test(name)) open += 1;
    }
    return { open, close };
  };
  for (const [html, expected, why] of [
    // outer dropped (push true) / inner kept (push false) / `</div>` pops false → emitted /
    // final `</div>` pops true → dropped. The inner element keeps its own end tag.
    ['<div a= b="c"><div class="k">i</div>tail</div>', '<div>i</div>tail',
      'a kept start tag with attributes inside a dropped one keeps its own end tag'],
    // outer kept (push false) / inner dropped (push true) / `</div>` pops true → dropped /
    // final `</div>` pops false → emitted.
    ['<div class="k"><div a= b="c">i</div>tail</div>', '<div>itail</div>',
      'and the mirror image: the dropped one inside a kept one'],
    ['<div a= b="c"><div/>text</div>', '<div/>text',
      'a self-closing same-name tag opens nothing, so it does not claim the end tag'],
    ['<div a= b="c"><div class="k">i</div><div class="k2">j</div>tail</div>', '<div>i</div><div>j</div>tail',
      'two kept start tags with attributes each keep their own end tag'],
  ]) {
    const out = sanitizeHtml(html, BASE);
    assert.equal(out, expected, `${why}: ${JSON.stringify(html)} → ${JSON.stringify(out)}`);
    const { open, close } = pairedCounts(out);
    assert.equal(open, close, `and the output is balanced: ${JSON.stringify(out)}`);
  }
}

/* ============== S4. a real GBK body is not "damaged UTF-8" just because it parses ======= */

// Build a GBK encoder from Node's own gb18030 decoder, since Node ships no legacy encoder.
{
  const dec = new TextDecoder('gb18030');
  const gbkTable = new Map();
  for (let lead = 0x81; lead <= 0xfe; lead += 1) {
    for (let trail = 0x40; trail <= 0xfe; trail += 1) {
      if (trail === 0x7f) continue;
      let ch;
      try { ch = dec.decode(Uint8Array.from([lead, trail])); } catch { continue; }
      if (ch && ch.length === 1 && ch !== '\ufffd' && !gbkTable.has(ch)) gbkTable.set(ch, [lead, trail]);
    }
  }
  const toGbk = (text) => Uint8Array.from([...text].flatMap((ch) => gbkTable.get(ch) ?? [0x3f]));
  const utf8Of = (text) => new Uint8Array([...new TextEncoder().encode(text)]);
  const wrap = (body) => Uint8Array.from([
    ...utf8Of('<rss><channel><title>'), ...body, ...utf8Of('</title></channel></rss>'),
  ]);
  const titleOf = (text) => /<title>([\s\S]*?)<\/title>/.exec(text)?.[1] ?? '';

  // The titles that were mis-decoded and are now fixed. Every one of them has at least one
  // character outside the 8% of GBK that pairs into a valid UTF-8 sequence, which is what leaves
  // the structural evidence the fix keys on.
  const FIXED = [
    '没有时间去学习', '为什么没有时间学习', '为之前的时间', '一时间之前说',
    '二十年前的小学同学', '中国经济发展', '人民银行发布公告',
  ];
  for (const title of FIXED) {
    const bytes = wrap(toGbk(title));
    const decoded = decodeResponseBytes(bytes, '');
    assert.equal(titleOf(decoded), title,
      `an undeclared GBK title decodes as Chinese: ${JSON.stringify(title)} → ${JSON.stringify(decoded.slice(0, 40))}`);
    assert.equal(decoded.includes('\uFFFD'), false,
      `and costs no replacement character: ${JSON.stringify(title)}`);
  }
  // The residue, asserted honestly so the limit is recorded rather than hidden: a title whose
  // *every* character is in that 8% region leaves no structural evidence at all (its bytes are a
  // run of clean two-byte UTF-8 sequences that decode to Cyrillic), so it stays on the lenient
  // reading. Nothing regressed here — this is exactly today's behaviour — and distinguishing it
  // would need a language model, not a byte heuristic. The next assertion is the reason the line
  // is drawn here: the same shape occurs in damaged *Latin* UTF-8, where flipping would be worse.
  for (const title of ['小学同学', '一同前去学校']) {
    const decoded = decodeResponseBytes(wrap(toGbk(title)), '');
    assert.notEqual(titleOf(decoded), title,
      `a GBK title made entirely of UTF-8-shaped pairs is left on the lenient reading (documented residue): ${JSON.stringify(title)}`);
  }
  // A GBK title that already decoded must keep decoding — the fix must not have moved the
  // threshold in the other direction.
  assert.equal(titleOf(decodeResponseBytes(wrap(toGbk('中文标题')), '')), '中文标题',
    'a GBK title that already decoded still decodes');
  // The whole-document shape, not just a title: the surrounding ASCII markup has to survive too.
  {
    const doc = '<rss version="2.0"><channel><title>没有时间去学习</title>'
      + '<link>https://example.test/feed.xml</link><item><title>中国经济发展</title></item>'
      + '</channel></rss>';
    const decoded = decodeResponseBytes(Uint8Array.from([
      ...utf8Of('<rss version="2.0"><channel><title>'), ...toGbk('没有时间去学习'),
      ...utf8Of('</title><link>https://example.test/feed.xml</link><item><title>'),
      ...toGbk('中国经济发展'), ...utf8Of('</title></item></channel></rss>'),
    ]), '');
    assert.equal(decoded, doc, 'a whole GBK feed decodes, markup and all');
  }

  // The six guards. Each is a body that must keep the reading it has today.
  const DOC_UTF8 = '<rss><channel><title>中文标题</title><item><description>这是一篇关于编程的中文文章'
    + '</description></item></channel></rss>';
  const docBytes = utf8Of(DOC_UTF8);
  const lenientOf = (bytes) => new TextDecoder('utf-8').decode(bytes);

  // 1. Damaged UTF-8 with CJK: one stray byte, and a body cut inside its last character.
  {
    const stray = new Uint8Array([...docBytes.slice(0, 60), 0x92, ...docBytes.slice(60)]);
    assert.equal(decodeResponseBytes(stray, ''), lenientOf(stray),
      'a UTF-8 CJK body with one stray byte still takes the lenient UTF-8 reading');
    assert.ok(decodeResponseBytes(stray, '').includes('中文标题'),
      'and its intact prefix still reads as Chinese');
  }
  for (const cut of [2, 1]) {
    const truncated = utf8Of('<rss><channel><title>中文标题</title><item>'
      + '<description>这是一篇关于编程的中文文章').slice(0, -cut);
    assert.equal(decodeResponseBytes(truncated, ''), lenientOf(truncated),
      `a UTF-8 CJK body cut ${cut} byte(s) inside its last character stays lenient UTF-8`);
    assert.ok(decodeResponseBytes(truncated, '').startsWith('<rss><channel><title>中文标题</title>'),
      'and the CJK before the cut survives intact');
  }
  // 2. Latin-1 `Président`: GB18030 pairs the accented bytes into CJK glued inside a Latin word,
  //    which is what `gluedCjkRatio` refuses. This is the guard the tie-break change could break.
  {
    const latin1 = Uint8Array.from([...utf8Of('<rss><channel><title>Pr'), 0xe9,
      ...utf8Of('sident de la soci'), 0xe9, ...utf8Of('t</title></channel></rss>')]);
    const out = decodeResponseBytes(latin1, '');
    assert.equal(out, lenientOf(latin1), 'a Latin-1 body stays on the lenient UTF-8 reading');
    assert.equal(out.includes('Pr\ufffdsident'), true,
      `the accented word is not re-paired into CJK: ${JSON.stringify(out.slice(0, 40))}`);
    assert.equal(/[\u4e00-\u9fff]/.test(out), false, 'and no CJK is invented');
  }
  // 3. Clean UTF-8 decodes exactly as written.
  assert.equal(decodeResponseBytes(docBytes, ''), DOC_UTF8, 'clean UTF-8 is decoded as itself');
  // 4. Plain GBK still detects (the bytes-only case, no surrounding markup).
  assert.equal(decodeResponseBytes(Uint8Array.from([0xd6, 0xd0, 0xce, 0xc4, 0xb1, 0xea, 0xcc, 0xe2]), ''),
    '中文标题', 'an undeclared GBK body is still detected');
  // 5. Shift_JIS and 6. Big5 stay on the existing contest path — they have no detector, so the
  //    assertion is "one of the two existing readings, nothing invented".
  for (const [bytes, why] of [
    [Uint8Array.from([0x83, 0x65, 0x83, 0x58]), 'Shift_JIS'], // テス
    [Uint8Array.from([0xa4, 0xa4, 0xa4, 0xe5]), 'Big5'], // 中文
  ]) {
    const out = decodeResponseBytes(bytes, '');
    assert.equal([new TextDecoder('gb18030').decode(bytes), lenientOf(bytes)].includes(out), true,
      `an undeclared ${why} body stays on the existing contest path: ${JSON.stringify(out)}`);
  }
  // 7. A wrong declared label must not override the bytes in either direction.
  assert.equal(decodeResponseBytes(Uint8Array.from([0xd6, 0xd0, 0xce, 0xc4]), 'application/xml; charset=utf-8'),
    '中文', 'a GBK body with a wrong utf-8 label is still decoded as GBK');
  assert.equal(decodeResponseBytes(docBytes, 'application/xml; charset=gbk'), DOC_UTF8,
    'a UTF-8 body with a wrong gbk label is still decoded as UTF-8');
  // 8. The wider rule must not resurrect the "one bad byte re-decodes the document" bug on a
  //    *Latin* body, which has no CJK to protect it.
  {
    const latinDoc = utf8Of('<rss><channel><title>Président de la société</title></channel></rss>');
    const at = latinDoc.indexOf(0xc3);
    const broken = new Uint8Array([...latinDoc.slice(0, at), 0x92, ...latinDoc.slice(at + 1)]);
    const out = decodeResponseBytes(broken, '');
    assert.equal(out, lenientOf(broken), 'a damaged Latin UTF-8 body stays lenient UTF-8');
    assert.equal(/[\u4e00-\u9fff]/.test(out), false, 'and no CJK is invented for it');
  }
}

/* ================== S6. inline tags do not become word boundaries ====================== */

// The excerpt is the card body *and* the filter haystack (`${title}\n${excerpt}\n${author}`), so
// a space the browser never rendered makes the word on screen unfindable.
{
  // Each case: the HTML, what a browser shows, and the inline tag that used to be split.
  const INLINE = [
    ['<p>Un<b>believ</b>able results</p>', 'Unbelievable results', 'unbelievable'],
    ['<p>H<sub>2</sub>O is water</p>', 'H2O is water', 'h2o'],
    ['<p>x<sup>2</sup> + 1</p>', 'x2 + 1', 'x2'],
    ['<p>1<sup>st</sup> place</p>', '1st place', '1st place'],
    ['<p>e<sup>-1</sup> grows</p>', 'e-1 grows', 'e-1'],
    ['<p>foo<span>bar</span>baz</p>', 'foobarbaz', 'foobarbaz'],
    ['<p>这是一段<strong>很重要</strong>的新闻</p>', '这是一段很重要的新闻', '很重要'],
    ['<p>日本語<ruby>漢字<rt>かんじ</rt></ruby>です</p>', '日本語漢字かんじです', '漢字'],
    ['<p>a<em>n</em>d more</p>', 'and more', 'and'],
    ['<p>one<a href="https://e.test/">two</a>three</p>', 'onetwothree', 'onetwothree'],
    ['<p>Read <b>this</b> now</p>', 'Read this now', 'read this now'],
  ];
  for (const [html, expected, searchable] of INLINE) {
    const excerpt = makeExcerpt(html);
    assert.equal(excerpt, expected, `an inline tag adds no space: ${JSON.stringify(html)} → ${JSON.stringify(excerpt)}`);
    assert.equal(excerpt.toLowerCase().includes(searchable), true,
      `and the word on screen is searchable: ${JSON.stringify(searchable)} in ${JSON.stringify(excerpt)}`);
  }

  // The other direction: block-level and void tags must still separate words, or the excerpt
  // runs two sentences together. These are the assertions the repo already pinned, plus the
  // shapes that would break if the block set were too small.
  assert.equal(makeExcerpt('<p>one<br>two</p>'), 'one two', 'a <br> still separates words');
  assert.equal(makeExcerpt('<p>Hello <b>World</b></p>'), 'Hello World',
    'a block element still separates words (and the inline one inside adds nothing)');
  for (const [html, expected, why] of [
    ['<p>one</p><p>two</p>', 'one two', 'two paragraphs'],
    ['<ul><li>one</li><li>two</li></ul>', 'one two', 'two list items'],
    ['<div>one</div><div>two</div>', 'one two', 'two divs'],
    ['<table><tr><td>one</td><td>two</td></tr></table>', 'one two', 'two table cells'],
    ['<h1>one</h1><p>two</p>', 'one two', 'a heading then a paragraph'],
    ['<p>one<hr>two</p>', 'one two', 'an <hr>'],
    ['<p>one<br>two<br>three</p>', 'one two three', 'two <br>s'],
    ['<p>one</p><br><p>two</p>', 'one two', 'a <br> between paragraphs'],
  ]) {
    assert.equal(makeExcerpt(html), expected, `${why} separate words: ${JSON.stringify(makeExcerpt(html))}`);
  }
  // A body that is only block tags still yields no text, and the excerpt of an empty body is ''.
  assert.equal(makeExcerpt('<p></p><div></div>'), '', 'a body of empty blocks yields no excerpt');
  assert.equal(makeExcerpt(''), '', 'an empty body yields no excerpt');
  // The whitespace collapse still happens, so the extra block spaces do not accumulate.
  assert.equal(makeExcerpt('<p>a</p><p></p><p></p><p>b</p>'), 'a b',
    'runs of block boundaries collapse to one space');
  // And the rendered (non-excerpt) path is unaffected: it emits tags, not spaces.
  assert.equal(sanitizeHtml('<p>H<sub>2</sub>O</p>', BASE), '<p>H<sub>2</sub>O</p>',
    'the rendering path keeps the inline tags as markup');
}

/* ============ invariants: neither "value is data" nor "drop, never echo" regressed ===== */

// Both invariants are restated here because every one of the fixes above runs inside the walk
// they protect, and a fix for one shape is exactly where the other gets broken.
{
  // Invariant 1: a quoted value is data. A `<` or a handler spelling inside it is text.
  for (const [html, mustContain] of [
    ['<p title="a < b > c">x</p>', 'title="a < b > c"'],
    ['<p title="onerror=alert(1)">x</p>', 'onerror=alert(1)'],
    ['<p title="a= b=\'c\'">x</p>', "a= b='c'"],
    ['<a href="https://e.test/x?on=1" title="a < b">c</a>', 'href="https://e.test/x?on=1"'],
    ['<p title="</script ">x</p>', 'title="</script "'],
  ]) {
    const out = sanitizeHtml(html, BASE);
    assert.ok(out.includes(mustContain),
      `a quoted value is still data (${mustContain}): ${JSON.stringify(out)}`);
  }
  // Invariant 2: an unparseable construct is dropped, never echoed. Nothing dangerous may appear
  // in the output string itself — not just in the tree the browser would build.
  const DANGEROUS = [
    '<img src=x onerror=alert(1) <b>',
    '<p>Hello</p><img src=x onerror=alert(1)<',
    '<img src="x"onerror="alert(1)">',
    '<scr<script>ipt>alert(1)</scr</script>ipt>',
    '<svg/onload=alert(1)>',
    '<a href="javascript:alert(1)">c</a>',
    '<img src=x onerror="alert(1)" a= b="c">',
    '<div a= b="c" onmouseover="alert(1)">T</div>',
    '<script>alert(1)</script>',
    '<img """><script>alert(1)</script>">',
    '<p a="1" b="\u00000\u0000onload=alert(1)">x</p>',
    '</div onclick="alert(1)">',
  ];
  for (const payload of DANGEROUS) {
    const out = sanitizeHtml(payload, BASE);
    assert.equal(/<script/i.test(out), false, `no <script survives: ${JSON.stringify(payload)} → ${JSON.stringify(out)}`);
    assert.equal(/\son[a-z]+\s*=/i.test(out), false,
      `no handler attribute survives: ${JSON.stringify(payload)} → ${JSON.stringify(out)}`);
    assert.equal(/javascript:/i.test(out), false,
      `no javascript: URL survives: ${JSON.stringify(payload)} → ${JSON.stringify(out)}`);
    assert.equal(/<img[^>]*onerror/i.test(out), false,
      `no handler on a rebuilt <img>: ${JSON.stringify(out)}`);
  }
  // …and the same payloads through the excerpt path, which shares the walk.
  for (const payload of DANGEROUS) {
    const excerpt = makeExcerpt(payload);
    assert.equal(/on[a-z]+\s*=/i.test(excerpt), false,
      `the excerpt carries no handler text: ${JSON.stringify(payload)} → ${JSON.stringify(excerpt)}`);
    assert.equal(excerpt.includes('<'), false,
      `the excerpt carries no markup: ${JSON.stringify(payload)} → ${JSON.stringify(excerpt)}`);
  }
}

/* ===================== linearity of the whole walk on hostile input ===================== */

// The sixth defect class this module keeps re-fixing, re-checked on the shapes this round touched.
{
  const BUDGET_MS = 400;
  const measure = (label, fn) => {
    const started = process.hrtime.bigint();
    fn();
    const ms = Number(process.hrtime.bigint() - started) / 1e6;
    assert.ok(ms < BUDGET_MS, `${label} must stay linear (took ${ms.toFixed(1)} ms)`);
    return ms;
  };
  sanitizeHtml('<p>w</p>'.repeat(500), BASE);
  // The S2 shape, at the sizes the other suites use.
  measure('sanitizeHtml on an unclosed <script> + `</script ` storm',
    () => sanitizeHtml(`<script>${'</script '.repeat(20_000)}`, BASE));
  measure('makeExcerpt on the same', () => makeExcerpt(`<script>${'</script '.repeat(20_000)}`));
  // The S3 pairing scan must not rescan the tail per suspect tag: N unpaired suspect tags would
  // otherwise each walk to EOF, which is the same O(n²) shape one branch over.
  measure('sanitizeHtml on a storm of unpaired suspect start tags',
    () => sanitizeHtml('<div a= b="c">x'.repeat(8_000), BASE));
  measure('sanitizeHtml on a storm of suspect tags with no close tag',
    () => sanitizeHtml(`${'<div a= b="c">'.repeat(8_000)}tail`, BASE));
  // The pre-existing shapes, so this round cannot have re-broken them.
  measure('sanitizeHtml on unclosed <template>', () => sanitizeHtml('<template>'.repeat(2_000), BASE));
  measure('makeExcerpt on unclosed <template>', () => makeExcerpt('<template>'.repeat(2_000)));
  measure('sanitizeHtml on a "<"-only body', () => sanitizeHtml('<'.repeat(40_000), BASE));
  measure('sanitizeHtml on a body with no ">"', () => sanitizeHtml('<div '.repeat(20_000), BASE));
  // The UTF-16 probe runs a `fatal` decode per byte order, but only when a NUL is present; make
  // sure a NUL-dense body stays linear rather than quadratic in the number of orders tried.
  measure('decodeResponseBytes on 1 MB of NUL-dense UTF-16',
    () => decodeResponseBytes(new Uint8Array(1_000_000), ''));
}

console.log('REVIEW FIFTEEN SANITIZER PASSED: the BOM-less UTF-16 probe decides from a clean '
  + '`fatal` decode that contains a markup start, not from the odd/even NUL ratio, so a '
  + 'CJK-heavy feed decodes at every length while ASCII, UTF-8, GBK, Big5, Shift_JIS and '
  + 'stray-NUL bodies are never re-read as UTF-16; the raw-text end scan has a bounded attribute '
  + 'run, so an unclosed `<script>` followed by `</script ` candidates is linear (288 KB in '
  + '~12 ms instead of 2.4 s) while `</script>`, `</script >`, `</script/>` and '
  + '`</script data-x="1">` still close the element; a start tag dropped as unparseable takes its '
  + 'paired end tag with it, so `<div a= b="c">TEXT</div>` no longer becomes `TEXT</div>`, while '
  + 'an unquoted query string keeps every parameter and the output is a fixed point; a real GBK '
  + 'body whose characters happen to be valid UTF-8 sequences is decoded as Chinese rather than '
  + 'as mojibake with zero U+FFFD, with damaged UTF-8, Latin-1 `Président`, clean UTF-8, plain '
  + 'GBK, Shift_JIS and Big5 all keeping their existing readings; and `makeExcerpt` separates '
  + 'words only at block-level tags, so `<p>Un<b>believ</b>able</p>` reads "Unbelievable" and the '
  + 'word a reader can see is findable, while `<br>`, `<p>`, `<li>`, table cells and headings '
  + 'still separate words. Both invariants hold: a quoted value is still data, and nothing '
  + 'unparseable is echoed. Every path stays linear on hostile input.');
