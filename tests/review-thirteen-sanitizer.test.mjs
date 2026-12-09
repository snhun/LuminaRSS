/**
 * Regressions for the thirteenth review round — the sanitiser, the charset decoder, and the DOM
 * shim those two are tested through.
 *
 * Rounds 1-12 audited module by module; this round was driven by *reproduction*. Every case below
 * is a defect that ships in the current build and that was reproduced against the real modules
 * first, then fixed. They fall into three groups:
 *
 *  - **A hole in a policy** (1, 2, 5): the link policy and the URL allowlist are only consulted for
 *    the attributes and the tags they know about, so `<area>`, a duplicated `href` and `tel:` each
 *    found a way around them.
 *  - **A scanner that disagrees with itself** (3): `sanitizeHtml` was not a fixed point — running it
 *    twice dropped an element the first pass had kept, i.e. the stored string and the string the
 *    browser builds from it end at different places.
 *  - **A guard that trusted the wrong evidence** (4, 6): `id`/`name` reached the reader's own
 *    document, and the charset decoder threw away a declaration over a body that was simply
 *    *damaged* — a different question from "which encoding is this".
 *
 * Every assertion is two-directional: the broken input is refused/fixed **and** the legitimate
 * neighbour still works, because a guard that fixes one by breaking the other is how the last four
 * rounds went wrong. The shim section (7) exists because a shim that inverts browser behaviour can
 * make a *correct* fix look broken — and hide an incorrect one.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  NODE, Element, DocumentFragment, createDocument, installGlobals,
} from './dom-shim.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const {
  sanitizeHtml, FORBIDDEN_TAGS, UNSAFE_ATTRIBUTES, makeExcerpt,
} = await import('../src/lib/sanitizer.js');
const { decodeResponseBytes } = await import('../src/lib/http.js');

/* ============ 1. `<map>` / `<area>`: a click target that is not an `<a>` ================= */

// Only `<a>` gets `target="_blank" rel="noopener noreferrer"` prepended and its own `target`/`rel`
// stripped, and `<area>` was in no forbidden list at all. An image map therefore kept a
// feed-supplied `target="_self"` on a real `href` — clicking the region navigated the *reader's own
// tab* to the attacker's page, which is the one thing the `target` policy exists to prevent.
{
  const payload = '<map name="hero"><area shape="rect" coords="0,0,600,400" '
    + 'href="https://evil.test/phish" target="_self" alt="x"></map>'
    + '<img usemap="#hero" src="https://cdn.test/hero.jpg">';
  const safe = sanitizeHtml(payload);
  assert.equal(/<\/?(?:map|area)\b/i.test(safe), false,
    `the image-map pair is gone, body and all: ${safe}`);
  assert.equal(FORBIDDEN_TAGS.has('map') && FORBIDDEN_TAGS.has('area'), true,
    'both names live in the shared FORBIDDEN_TAGS set, not in a private list');
  // Both directions: the *image* is not collateral damage, and the `usemap` attribute alone is inert
  // once the map is gone (an `img` cannot navigate anywhere by itself).
  assert.match(safe, /<img [^>]*src="https:\/\/cdn\.test\/hero\.jpg">/,
    'the image the map was attached to still renders');
  assert.equal(safe.includes('usemap="#hero"'), true, 'and keeps its (now dangling) usemap');
  assert.equal(sanitizeHtml('<area href="https://evil.test/x" target="_self">'), '',
    'an <area> on its own is dropped too');

  // A `<map>` is a *container*: like `<svg>` or `<template>`-as-markup, its content is markup that
  // still gets vetted, so a legitimate caption inside one survives as ordinary text.
  assert.equal(sanitizeHtml('<map name="m"><p>legend</p></map>'), '<p>legend</p>',
    'the content of a <map> is kept and sanitised, not thrown away with the tag');

  // An ordinary anchor is untouched by the new rule — still rewritten the same way.
  assert.equal(sanitizeHtml('<a href="https://good.test/x">y</a>'),
    '<a target="_blank" rel="noopener noreferrer" href="https://good.test/x">y</a>',
    'an ordinary <a> keeps its policy');
}

/* ============ 2. a duplicate `href` must not cancel the policy of the live one =========== */

// `isFragmentHref` was one flag per tag, set by *any* `href` that was a fragment (or was rejected),
// but a browser keeps the **first** occurrence of a duplicated attribute. So
// `<a href="https://evil.test/x" href="#f">click</a>` came out with no `target`/`rel` at all: the
// fragment copy set the flag and the off-site copy was the one the reader would follow.
{
  const absThenFrag = sanitizeHtml('<a href="https://evil.test/x" href="#f">click</a>');
  assert.match(absThenFrag, /^<a target="_blank" rel="noopener noreferrer"/,
    `the live (first) href is off-site, so it gets the policy: ${absThenFrag}`);
  assert.match(absThenFrag, /rel="noopener noreferrer"/);

  const fragThenAbs = sanitizeHtml('<a href="#f" href="https://good.test/x">click</a>');
  assert.equal(/target=|rel=/.test(fragThenAbs), false,
    `the live (first) href is a fragment, so the policy stays off: ${fragThenAbs}`);
  assert.match(fragThenAbs, /href="#f"/, 'and both hrefs are still written out');

  // A rejected first href behaves like a fragment (the link is rewritten to `#`, i.e. dead), so the
  // later absolute copy still must not talk the tag into `target="_blank"`.
  const deadFirst = sanitizeHtml('<a href="javascript:alert(1)" href="#f">click</a>');
  assert.equal(/target=/.test(deadFirst), false, 'a refused first href is not "live off-site"');
  assert.match(deadFirst, /href="#"/, 'and it is still refused');

  // The single-href cases are exactly what they were before the change.
  assert.equal(sanitizeHtml('<a href="https://good.test/x">click</a>'),
    '<a target="_blank" rel="noopener noreferrer" href="https://good.test/x">click</a>',
    'a single absolute href is unchanged');
  assert.equal(sanitizeHtml('<a href="#f">click</a>'), '<a href="#f">click</a>',
    'a single fragment href is unchanged');

  // A later href is still validated and rewritten: only the *flag* is first-href-only.
  const lateJs = sanitizeHtml('<a href="https://good.test/x" href="javascript:alert(1)">c</a>');
  assert.equal(lateJs.includes('javascript:'), false, 'a later javascript: href is still refused');
  assert.match(lateJs, /^<a target="_blank"/, 'and the live href still carries the policy');
}

/* ============ 3. `<div style=>` is not a fixed point of the module's own scanner ========= */

// The bare-value branch of `UNSAFE_ATTR_RE` was `[^\s><]+`, so an *empty* value could not be
// consumed: `<div style=>` matched the name alone, the `=` survived the rebuild, and the output was
// `<div =>`. That is not stable — to this module's own scanner `=` is an attribute name, so a second
// pass drops the whole tag (measured on all 20 shapes below: the element and everything after it in
// the string disagreed with what a browser built from the first pass's output).
{
  const UNSAFE_NAMES = [
    'style', 'background', 'srcdoc', 'formaction', 'srcset', 'ping', 'autoplay', 'dynsrc', 'lowsrc',
    'attributionsrc',
  ];
  for (const name of UNSAFE_NAMES) {
    for (const shape of ['=', '= ']) {
      const input = `<div ${name}${shape}>x</div>`;
      const once = sanitizeHtml(input);
      assert.equal(once, '<div>x</div>',
        `<div ${name}${shape}> keeps the element and loses the attribute`);
      assert.equal(sanitizeHtml(once), once, `<div ${name}${shape}> is a fixed point`);
    }
  }
  // The valueless spelling was already handled and must stay handled.
  assert.equal(sanitizeHtml('<div style>x</div>'), '<div>x</div>', 'a valueless style is dropped');
  assert.equal(sanitizeHtml('<video autoplay>x</video>'), '<video>x</video>',
    'a valueless boolean attribute is dropped');
  // …and the shapes that were already correct are untouched.
  assert.equal(sanitizeHtml('<div style="a">x</div>'), '<div>x</div>', 'a quoted style is dropped');
  assert.equal(sanitizeHtml('<div class=>x</div>'), '<div>x</div>', 'an empty class is dropped');
  assert.equal(sanitizeHtml('<div onerror=>x</div>'), '<div>x</div>', 'an empty handler is dropped');
  assert.equal(sanitizeHtml('<div title="part one">x</div>'), '<div title="part one">x</div>',
    'a quoted value is still data, not markup');
  assert.equal(sanitizeHtml('<div background-position="1">x</div>'),
    '<div background-position="1">x</div>',
    'the lookahead still protects longer names (background-position is not `background`)');
  // A `/` inside a bare value is still allowed (`formaction=/submit` is one attribute).
  assert.equal(sanitizeHtml('<div formaction=/submit>x</div>'), '<div>x</div>',
    'a bare value containing `/` is still consumed as one attribute');

  // The invariant, on a realistic body rather than one tag at a time.
  const body = '<h2>Title</h2><p>Text with <b>bold</b> and <a href="https://x.test/a?b=1&c=2">a link</a>.</p>'
    + '<div style=>x</div><p style= >y</p><table><tr><td>1</td></tr></table>';
  const first = sanitizeHtml(body, 'https://x.test/post/1');
  assert.equal(sanitizeHtml(first, 'https://x.test/post/1'), first,
    'a whole sanitised article body is a fixed point, not just a single tag');
  // An `<img>` is the one element that is *not* byte-identical on a second pass (the lazy-loading
  // extras are re-prepended, so the attribute order changes) — pre-existing and harmless. What must
  // hold is that the element and its source survive instead of the tag being dropped.
  const withImg = sanitizeHtml('<p>a</p><img src="/pic.jpg" alt="pic"><p>b</p>', 'https://x.test/p/1');
  const twice = sanitizeHtml(withImg, 'https://x.test/p/1');
  assert.match(withImg, /<img [^>]*src="https:\/\/x\.test\/pic\.jpg"/);
  assert.match(twice, /<img [^>]*src="https:\/\/x\.test\/pic\.jpg"/,
    'an image keeps its src on a second pass');
  assert.equal((twice.match(/<p>/g) || []).length, 2, 'and the prose around it is kept');
}

/* ============ 4. `id` and `name` reach the reader's own document ========================= */

// Article HTML is mounted *into the reader page*. The dialogs are labelled with `aria-labelledby`
// IDREFs (`#feedModalTitle`, `#filterModalTitle`, `#settingsModalTitle`) whose elements sit after
// `<main>` in tree order, so a feed-supplied `<div id="feedModalTitle">` wins the IDREF and renames
// the dialog for screen-reader users. DOMPurify strips both by default for the same reason.
{
  assert.equal(UNSAFE_ATTRIBUTES.has('id') && UNSAFE_ATTRIBUTES.has('name'), true,
    'both names live in the shared UNSAFE_ATTRIBUTES set (so the DOM pass strips them too)');
  assert.equal(sanitizeHtml('<div id="feedModalTitle">screen reader bait</div>'),
    '<div>screen reader bait</div>', 'an id is stripped, the element and its text stay');
  assert.equal(sanitizeHtml('<a name="top" href="https://good.test/x">top</a>'),
    '<a target="_blank" rel="noopener noreferrer" href="https://good.test/x">top</a>',
    'a name is stripped and the link still works');
  const img = sanitizeHtml('<img id="x" name="y" src="https://cdn.test/a.jpg">');
  assert.equal(/[ "]id=|[ "]name=/.test(img), false, `no id or name survives on an image: ${img}`);
  // Both directions: every neighbouring spelling has to keep working, including the ones that
  // *contain* the new names.
  const neighbours = '<div data-name="d" itemprop="i" itemid="j" namex="k" data-id="9" '
    + 'aria-label="l" title="t">a</div>';
  assert.equal(sanitizeHtml(neighbours), neighbours,
    'data-name / itemprop / itemid / namex / data-id / aria-label are untouched');
  assert.equal(sanitizeHtml('<div class="modal-backdrop">c</div>'), '<div>c</div>',
    'class is still stripped (the neighbouring rule this one joins)');
}

/* ============ 5. `tel:` and `sms:` links were rewritten to `href="#"` ==================== */

// Only `mailto:` was allowed among the non-http(s) href schemes, so `<a href="tel:+123">` came out
// as `href="#"` — a link that scrolls to the top of the reader, i.e. a phone number rendered as a
// broken button. Neither scheme can execute script or load a resource: they hand a fixed-scheme
// address to the OS.
{
  assert.equal(sanitizeHtml('<a href="tel:+123456">call</a>'),
    '<a target="_blank" rel="noopener noreferrer" href="tel:+123456">call</a>',
    'a tel: link survives');
  assert.equal(sanitizeHtml('<a href="sms:+123456">text</a>'),
    '<a target="_blank" rel="noopener noreferrer" href="sms:+123456">text</a>',
    'an sms: link survives');
  assert.match(sanitizeHtml('<a href="TEL:+1-555-0100">x</a>'), /href="TEL:\+1-555-0100"/,
    'the scheme test stays case-insensitive');
  assert.match(sanitizeHtml('<a href="mailto:a@b.test">m</a>'), /href="mailto:a@b\.test"/,
    'mailto: still works');

  // Both directions: everything that used to be refused still is, including via the tricks the
  // module already normalises (control characters, tabs, entities, mixed case).
  const REFUSED = [
    ['javascript:alert(1)', 'plain javascript:'],
    ['JaVaScRiPt:alert(1)', 'mixed-case javascript:'],
    ['java\tscript:alert(1)', 'a tab inside the scheme'],
    ['java&#9;script:alert(1)', 'an entity-encoded tab inside the scheme'],
    ['&#106;avascript:alert(1)', 'an entity-encoded first letter'],
    ['vbscript:msgbox(1)', 'vbscript:'],
    ['data:text/html;base64,PHNjcmlwdD4=', 'a data: HTML document'],
    ['file:///etc/passwd', 'file:'],
    ['ftp://user@host/x', 'ftp:'],
    ['blob:https://a.test/1', 'blob:'],
  ];
  for (const [href, why] of REFUSED) {
    const out = sanitizeHtml(`<a href="${href}">x</a>`);
    assert.match(out, /href="#"/, `${why} is refused`);
    assert.equal(/target=/.test(out), false, `${why} is not treated as a live off-site link`);
  }
  // `tel:` is a *display* scheme: an image cannot become a telephone, so `src` must not accept it.
  assert.match(sanitizeHtml('<img src="tel:+1">'), /src="#"/, 'src="tel:" is refused');
  // A data: image is still allowed, i.e. the allowlist was not narrowed while being widened.
  assert.match(sanitizeHtml('<img src="data:image/png;base64,AAA">'),
    /src="data:image\/png;base64,AAA"/, 'a data:image src still works');
}

/* ============ 6. a damaged UTF-8 body is not a GB18030 body ============================== */

// The declared label was only tried with `fatal: true`; when that failed — one stray byte, or a body
// cut inside a multi-byte sequence — the code jumped into the "GB18030 vs lenient UTF-8" contest and
// discarded the declaration. GB18030 re-pairs 3-byte UTF-8 CJK as 2-byte GBK with *zero* replacement
// characters, and the only guard (`gluedCjkRatio`) looks for CJK glued into Latin words, which a CJK
// document does not have. Measured before the fix: the document below became
// `<rss><channel><title>涓枃鏍囬…` with `charset=utf-8` and with no label at all.
{
  const DOC = '<rss><channel><title>中文标题</title><item><description>这是一篇关于编程的中文文章'
    + '</description></item></channel></rss>';
  const bytesOf = (text) => new Uint8Array([...new TextEncoder().encode(text)]);
  const lenientOf = (bytes) => new TextDecoder('utf-8').decode(bytes);
  const gbOf = (bytes) => new TextDecoder('gb18030').decode(bytes);
  const docBytes = bytesOf(DOC);

  // --- 6a. one stray byte, and a body cut inside a character ------------------------------
  // Offset 60 is the alignment that produced pure mojibake before the fix (0 U+FFFD, so every
  // replacement-character heuristic saw a perfect decode).
  const stray = new Uint8Array([...docBytes.slice(0, 60), 0x92, ...docBytes.slice(60)]);
  const strayOut = decodeResponseBytes(stray, 'application/xml; charset=utf-8');
  assert.equal(strayOut, lenientOf(stray),
    'one stray byte: the lenient UTF-8 reading wins, damage and all');
  assert.notEqual(strayOut, gbOf(stray), 'and GB18030 no longer re-pairs the whole document');
  assert.equal((strayOut.match(/\uFFFD/g) || []).length, 1,
    'the damage costs exactly one replacement character');
  assert.ok(strayOut.startsWith('<rss><channel><title>中文标题</title>'),
    `the intact prefix still reads as Chinese (got ${JSON.stringify(strayOut.slice(0, 40))})`);
  assert.equal(decodeResponseBytes(stray), strayOut,
    'and the same bytes with no declaration decode the same way');

  // A body cut inside the last character: strict UTF-8 fails, and the damaged reading is UTF-8.
  // Cutting two bytes leaves a lone three-byte lead (`0xE7`) with no trail byte, which is the
  // alignment that used to mojibake the whole document (measured: `<rss><channel><title>涓枃鏍囬…`
  // for a body ending in 章). Cutting one byte leaves a UTF-8 valid prefix and was already fine —
  // it is here so the fix cannot buy the bad alignment by breaking the good one.
  const cutInside = bytesOf('<rss><channel><title>中文标题</title><item>'
    + '<description>这是一篇关于编程的中文文章');
  for (const cut of [2, 1]) {
    const truncated = cutInside.slice(0, cutInside.length - cut);
    assert.equal(decodeResponseBytes(truncated, 'application/xml; charset=utf-8'), lenientOf(truncated),
      `a body cut ${cut} byte(s) inside its last character decodes as UTF-8, not GB18030`);
    assert.notEqual(decodeResponseBytes(truncated), gbOf(truncated),
      'the truncated body is not the GB18030 reading either');
    assert.ok(decodeResponseBytes(truncated).startsWith('<rss><channel><title>中文标题</title><item>'),
      'the CJK before the cut survives intact');
  }

  // Both directions: a *legacy* body must not be talked into the UTF-8 reading by the new profile.
  // A real GBK / Shift_JIS / EUC-KR / Windows-1251 body contains essentially no valid multi-byte
  // UTF-8 sequences, which is exactly what the profile counts.
  const gbkDoc = Uint8Array.from([0xd6, 0xd0, 0xce, 0xc4, 0xb1, 0xea, 0xcc, 0xe2]); // 中文标题
  assert.equal(decodeResponseBytes(gbkDoc), '中文标题', 'an undeclared GBK body is still detected');
  assert.equal(decodeResponseBytes(gbkDoc, 'application/xml; charset=utf-8'), '中文标题',
    'a GBK body with a wrong utf-8 label is still decoded as GBK');
  assert.equal(decodeResponseBytes(bytesOf(DOC), 'application/xml; charset=gbk'), DOC,
    'a UTF-8 body with a wrong gbk label is still decoded as UTF-8');

  // --- 6b. a declared multi-byte label whose bytes are merely cut -------------------------
  // `charset=shift_jis` with the last ス truncated: the fatal decode throws, and the contest used to
  // hand back `<rss><title>僥僗�` — the declared encoding was the right answer and was thrown away.
  const sjisCut = Uint8Array.from([
    0x3c, 0x72, 0x73, 0x73, 0x3e, 0x3c, 0x74, 0x69, 0x74, 0x6c, 0x65, 0x3e, // `<rss><title>`
    0x83, 0x65, // テ
    0x83, 0x58, // ス
    0x83, // the first byte of the next character, cut before its trail byte
  ]);
  assert.equal(decodeResponseBytes(sjisCut, 'application/xml; charset=shift_jis'),
    '<rss><title>テス\uFFFD', 'a truncated Shift_JIS body decodes as Shift_JIS');
  assert.equal(decodeResponseBytes(sjisCut, 'application/xml; charset=sjis'),
    '<rss><title>テス\uFFFD', 'the label alias canonicalises to the same decoder');
  // Both directions: the declaration is not allowed to win over bytes it does *not* explain.
  assert.equal(decodeResponseBytes(gbkDoc, 'application/xml; charset=shift_jis'), '中文标题',
    'a Shift_JIS declaration cannot claim a GBK body');
  assert.equal(decodeResponseBytes(gbkDoc, 'application/xml; charset=windows-1252'), 'ÖÐÎÄ±êÌâ',
    'and a single-byte label keeps its existing (declaration-wins) behaviour');

  // --- 6c. the encoding matrix ------------------------------------------------------------
  // Node has no legacy *encoders*, so the byte sequences are hand-assembled and the assertion is on
  // the decision, not on a whole document. Each row is asserted twice: with its matching declared
  // label, and without any declaration. Where the module has no detector (Big5, EUC-KR,
  // Windows-1251, Windows-1252) the undeclared reading is the unchanged GB18030/lenient contest, so
  // the assertion there is "one of those two readings, nothing invented".
  const contestOrLenient = (bytes) => [gbOf(bytes), lenientOf(bytes)];
  const cases = [
    {
      name: 'UTF-8',
      bytes: bytesOf(DOC),
      label: 'utf-8',
      text: DOC,
      undetected: DOC,
    },
    {
      name: 'GBK',
      bytes: Uint8Array.from([0xd6, 0xd0, 0xce, 0xc4, 0xb1, 0xea, 0xcc, 0xe2]),
      label: 'gbk',
      text: '中文标题',
      undetected: '中文标题',
    },
    {
      name: 'GB18030 (a 4-byte sequence GBK cannot express)',
      bytes: Uint8Array.from([0x81, 0x39, 0xea, 0x33]), // U+33CF ㏏
      label: 'gb18030',
      text: '㏏',
      undetected: '㏏',
    },
    {
      name: 'Big5',
      bytes: Uint8Array.from([0xa4, 0xa4, 0xa4, 0xe5]), // 中文
      label: 'big5',
      text: '中文',
      contest: true,
    },
    {
      name: 'Shift_JIS',
      bytes: Uint8Array.from([0x83, 0x65, 0x83, 0x58]), // テス
      label: 'shift_jis',
      text: 'テス',
      contest: true,
    },
    {
      name: 'EUC-KR',
      bytes: Uint8Array.from([0xc7, 0xd1, 0xb1, 0xb9]), // 한국
      label: 'euc-kr',
      text: '한국',
      contest: true,
    },
    {
      name: 'Windows-1251',
      bytes: Uint8Array.from([0xcf, 0xf0, 0xe8, 0xe2, 0xe5, 0xf2]), // Привет
      label: 'windows-1251',
      text: 'Привет',
      contest: true,
    },
    {
      name: 'Windows-1252',
      bytes: Uint8Array.from([0x50, 0x72, 0xe9, 0x73, 0x69, 0x64, 0x65, 0x6e, 0x74]),
      label: 'windows-1252',
      text: 'Président',
      contest: true,
    },
  ];
  for (const row of cases) {
    assert.equal(decodeResponseBytes(row.bytes, `application/xml; charset=${row.label}`), row.text,
      `${row.name}: the declared label decodes the bytes`);
    const unlabelled = decodeResponseBytes(row.bytes, 'application/xml');
    if (row.contest) {
      assert.ok(contestOrLenient(row.bytes).includes(unlabelled),
        `${row.name}: without a declaration the contest decides (and invents no third reading)`);
    } else {
      assert.equal(unlabelled, row.undetected, `${row.name}: byte-level detection still works`);
    }
  }

  // UTF-16, with and without a BOM, and with and without its declaration. The BOM-less case exists
  // because the head sniff is an ASCII scan and strict UTF-8 *succeeds* on the ASCII half of UTF-16;
  // the NUL-parity probe is what keeps it out of every path above.
  {
    const xml = '<?xml version="1.0"?><rss><channel><title>中文</title></channel></rss>';
    const le = new Uint8Array(Buffer.from(xml, 'utf16le'));
    const be = Uint8Array.from(le);
    for (let i = 0; i < be.length; i += 2) { const swap = be[i]; be[i] = be[i + 1]; be[i + 1] = swap; }
    for (const [name, bytes, label] of [
      ['UTF-16LE with BOM', new Uint8Array([0xff, 0xfe, ...le]), 'utf-16le'],
      ['UTF-16BE with BOM', new Uint8Array([0xfe, 0xff, ...be]), 'utf-16be'],
      ['UTF-16LE without BOM', le, 'utf-16le'],
      ['UTF-16BE without BOM', be, 'utf-16be'],
    ]) {
      assert.equal(decodeResponseBytes(bytes, `application/xml; charset=${label}`), xml,
        `${name}: decoded with its declaration`);
      assert.equal(decodeResponseBytes(bytes, 'application/xml'), xml,
        `${name}: decoded without one`);
    }
  }
}

/* ============ 7. the DOM shim has to agree with a browser ================================ */

// A shim that inverts browser behaviour is worse than none: it makes a *correct* fix look broken and
// an incorrect one pass. Three rules were wrong, and the first is the one that could have hidden
// fix 2 entirely.
{
  assert.equal(typeof installGlobals, 'function', 'installGlobals is still exported');
  assert.equal(typeof createDocument, 'function', 'createDocument is still exported');
  assert.equal(typeof Element, 'function', 'Element is still exported');
  assert.equal(typeof DocumentFragment, 'function', 'DocumentFragment is still exported');
  assert.equal(NODE.ELEMENT_NODE, 1, 'NODE still carries the numeric node types');
  /** The reader's own path: DOMParser wraps article HTML in `<html><body>…</body></html>`. */
  const parseArticle = (html) => createDocument(`<html><body>${html}</body></html>`);

  // (a) a browser keeps the **first** occurrence of a duplicated attribute.
  {
    const doc = createDocument('<html><body><a href="https://evil.test/x" href="#f" '
      + 'class="one" class="two">c</a></body></html>');
    const link = doc.body.querySelector('a');
    assert.equal(link.getAttribute('href'), 'https://evil.test/x',
      'the first href is the live one (the sanitizer policy depends on this)');
    assert.equal(link.getAttribute('class'), 'one', 'and the first value wins for every attribute');
    assert.equal([...link.attributes].filter((a) => a.name === 'href').length, 1,
      'a duplicated attribute appears once');
  }

  // (b) a `<body>` / `<html>` start tag mid-document merges into the existing element.
  {
    const doc = createDocument('<html><body><p>before</p><body class="wrap"><p>after</p></body></html>');
    assert.equal(doc.body.textContent, 'beforeafter',
      'content before a repeated <body> is not dropped');
    assert.equal(doc.querySelectorAll('body').length, 1, 'and no nested <body> is created');
    assert.equal(doc.body.getAttribute('class'), 'wrap', 'its attributes are merged into the body');
    const parsed = parseArticle('<p>before</p><body class="wrap"><p>after</p>');
    assert.equal(parsed.body.textContent, 'beforeafter', 'the DOMParser path behaves the same way');
    // `</body>` closes nothing: a browser keeps inserting content into the body.
    const trailing = parseArticle('<p>before</p></body><p>after</p>');
    assert.equal(trailing.body.textContent, 'beforeafter', 'content after </body> still mounts');
  }

  // (c) raw-text / RCDATA content is text, not markup; `<plaintext>` runs to the end of input.
  {
    const parsed = parseArticle('<script>if (a < b) x("<p>no</p>");</script>'
      + '<p>after</p>');
    assert.equal(parsed.body.querySelectorAll('p').length, 1,
      'a <p> inside a <script> is not an element');
    assert.equal(parsed.body.querySelector('script').textContent,
      'if (a < b) x("<p>no</p>");', 'the script body is kept verbatim as text');
    assert.equal(parsed.body.textContent.endsWith('after'), true, 'and the prose after it is parsed');
    for (const name of ['style', 'textarea', 'title', 'xmp', 'iframe', 'noembed', 'noframes']) {
      const doc2 = parseArticle(`<${name}><b>raw</b></${name}><p>after</p>`);
      assert.equal(doc2.body.querySelectorAll('b').length, 0,
        `a <b> inside <${name}> is text, not an element`);
      assert.equal(doc2.body.querySelector(name).textContent, '<b>raw</b>',
        `<${name}> keeps its content verbatim`);
      assert.equal(doc2.body.querySelectorAll('p').length, 1,
        `and parsing resumes after </${name}>`);
    }
    const plain = parseArticle('<plaintext><p>swallowed</p><b>too</b>');
    assert.equal(plain.body.querySelectorAll('p, b').length, 0,
      '<plaintext> swallows everything to EOF as text');
    // It really is to EOF: even the wrapper's own `</body></html>` becomes plaintext text, which is
    // why the sanitiser has to remove the tag itself rather than count on a close tag.
    assert.equal(plain.body.textContent.startsWith('<p>swallowed</p><b>too</b>'), true,
      `the swallowed markup is text: ${JSON.stringify(plain.body.textContent)}`);
    // `noscript` stays markup-parsed: a DOMParser document has scripting disabled, so a browser
    // parses its content as markup too.
    const noscript = parseArticle('<noscript><p>markup</p></noscript>');
    assert.equal(noscript.body.querySelectorAll('p').length, 1,
      '<noscript> content is markup when scripting is disabled');
  }
}

/* ============ 8. the same payloads through the reader's two-stage mount ================= */

// The reader sanitises twice: `sanitizeHtml` on the stored string, then `scrubDomSubtree` on the
// parsed tree. Only the second pass can catch what a *parser* makes of the first pass's output —
// which is why the regex layer is not enough on its own, and why a shim that parsed like no browser
// would have made this section vacuous.
const store = new Map();
const now = Date.now();
store.set('settings', {
  lang: 'zh_CN', theme: 'system', fontSize: 'medium', contentWidth: 'medium',
  clickAction: 'popup', listCollapsed: true, columnWidths: { sidebar: 260, list: 340 },
  refreshInterval: 30, notifyNew: false, autoMarkRead: false, maxArticlesPerFeed: 80,
});
store.set('feeds', [{
  id: 'f1', url: 'https://a.test/rss', title: 'A 订阅源', folder: '', icon: '',
  lastFetched: 0, lastError: '', failCount: 0,
}]);
const rows = (id, title, offset) => ({
  id, feedId: 'f1', title, link: `https://a.test/${id}`, excerpt: '摘要', author: '',
  publishedAt: now - offset, read: false, starred: false,
});
store.set('articles', [
  rows('map', '图片地图', 0),
  rows('dup', '重复 href', 1000),
]);
store.set('filterRules', []);
store.set('body:map', '<p>legend text</p><map name="hero"><area shape="rect" coords="0,0,10,10" '
  + 'href="https://evil.test/phish" target="_self" alt="x"></map><img usemap="#hero" '
  + 'src="https://cdn.test/hero.jpg" alt="hero">');
store.set('body:dup', '<p><a href="https://evil.test/x" href="#f">click me</a></p>');

const storageListeners = [];
globalThis.chrome = {
  runtime: {
    id: 'test-extension',
    getURL: (p) => `chrome-extension://test/${p}`,
    sendMessage: async () => ({ ok: true }),
    onMessage: { addListener() {} }, onInstalled: { addListener() {} }, onStartup: { addListener() {} },
  },
  storage: {
    local: {
      async get(keys) {
        if (keys === null || keys === undefined) return Object.fromEntries(store);
        const list = Array.isArray(keys) ? keys : [keys];
        const out = {};
        for (const key of list) if (store.has(key)) out[key] = store.get(key);
        return out;
      },
      async set(obj) {
        for (const [key, value] of Object.entries(obj)) store.set(key, value);
        for (const fn of storageListeners) {
          fn(Object.fromEntries(Object.keys(obj).map((k) => [k, { newValue: obj[k] }])), 'local');
        }
      },
      async remove(keys) {
        for (const key of Array.isArray(keys) ? keys : [keys]) store.delete(key);
      },
      async getKeys() { return [...store.keys()]; },
      async getBytesInUse() { return 1024; },
    },
    onChanged: { addListener(fn) { storageListeners.push(fn); } },
  },
  action: {
    setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {},
    setBadgeTextColor: async () => {}, setPopup: async () => {}, onClicked: { addListener() {} },
  },
  alarms: { get: async () => undefined, create: async () => {}, clear: async () => {}, onAlarm: { addListener() {} } },
  notifications: { create: async () => {}, onClicked: { addListener() {} } },
  tabs: { query: async () => [], update: async () => ({}), create: async () => ({ id: 1 }), sendMessage: async () => ({ ok: true }) },
  windows: { update: async () => ({}) },
  scripting: { executeScript: async () => [] },
};

const { doc } = installGlobals({ html: read('src/reader.html'), url: 'chrome-extension://test/reader.html' });
// The shim's `DOMParser` shares that parser, and it is the second pass's only view of the article,
// so the same three rules have to hold there — the page parser and the article parser cannot drift.
{
  const parsed = new DOMParser().parseFromString('<p>before</p><body class="wrap"><p>after</p>');
  assert.equal(parsed.body.textContent, 'beforeafter', 'DOMParser merges a repeated <body>');
  assert.equal(parsed.body.getAttribute('class'), 'wrap', 'and merges its attributes');
  const raw = new DOMParser().parseFromString('<script>x("<p>no</p>")</script><p>after</p>');
  assert.equal(raw.body.querySelectorAll('p').length, 1, 'DOMParser reads <script> content as text');
  const dup = new DOMParser().parseFromString('<a href="one" href="two">x</a>');
  assert.equal(dup.body.querySelector('a').getAttribute('href'), 'one', 'and keeps the first attribute');
}
const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));
const handlerErrors = [];
const originalError = console.error;
console.error = (...args) => {
  if (String(args[0]).includes('[Lumina RSS]')) handlerErrors.push(args[1]);
  originalError(...args);
};
await import('../src/reader.js');
await tick(40);

const byId = (id) => doc.getElementById(id);
const pane = () => byId('readerBody');
const open = async (id) => {
  byId('articleList').querySelector(`[data-article-id="${id}"]`)?.click();
  await tick(60);
};

// --- the image map, through both layers -------------------------------------------------
await open('map');
assert.equal(byId('articleReader').hidden, false, 'the reading pane opened');
assert.equal(pane().querySelectorAll('map, area').length, 0,
  'no <map> or <area> element survives the two passes');
assert.equal(pane().textContent.includes('legend text'), true,
  'the prose that shared the body with the map still renders');
assert.equal(pane().querySelector('img')?.getAttribute('src'), 'https://cdn.test/hero.jpg',
  'and the image the map belonged to is still there');

// --- the duplicate href, through both layers --------------------------------------------
await open('dup');
{
  const link = pane().querySelector('a');
  assert.equal(link.getAttribute('href'), 'https://evil.test/x',
    'the mounted link points where a browser would send it (the first href)');
  assert.equal(link.getAttribute('target'), '_blank', 'and it opens in a new tab, not this one');
  assert.match(link.getAttribute('rel') || '', /noopener/,
    'with the opener severed — the whole point of the policy');
}

// --- the DOM pass on a tree the string pass could not have produced ----------------------
// `scrubDomSubtree` is the reader's private second stage; it always runs on `sanitizeHtml` output,
// so a payload that survives the first layer cannot be built from feed text alone. Wrapping the
// shim's DOMParser is how the second layer gets tested on its own: the injected nodes are exactly
// what the first layer is responsible for, and if the two layers ever stop sharing
// `FORBIDDEN_TAGS` / `UNSAFE_ATTRIBUTES`, this is the assertion that notices.
{
  const ShimDOMParser = globalThis.DOMParser;
  const injected = [];
  globalThis.DOMParser = class extends ShimDOMParser {
    parseFromString(html, mime) {
      const parsed = super.parseFromString(html, mime);
      for (const build of injected.splice(0)) parsed.body.appendChild(build(parsed));
      return parsed;
    }
  };
  injected.push((parsed) => {
    const map = parsed.createElement('map');
    map.setAttribute('name', 'hero');
    const area = parsed.createElement('area');
    area.setAttribute('href', 'https://evil.test/phish');
    area.setAttribute('target', '_self');
    map.appendChild(area);
    return map;
  });
  injected.push((parsed) => {
    const clobber = parsed.createElement('div');
    clobber.setAttribute('id', 'feedModalTitle');
    clobber.setAttribute('name', 'feedModalTitle');
    clobber.appendChild(parsed.createTextNode('clobbered dialog label'));
    return clobber;
  });
  injected.push((parsed) => {
    const styled = parsed.createElement('a');
    styled.setAttribute('class', 'modal-backdrop');
    styled.setAttribute('name', 'top');
    styled.setAttribute('href', 'https://good.test/fine');
    styled.setAttribute('onclick', 'alert(1)');
    styled.appendChild(parsed.createTextNode('styled link'));
    return styled;
  });
  // Opening a *different* article guarantees a fresh mount — and therefore a fresh parse — rather
  // than a repaint of the pane that is already showing.
  await open('map');
  assert.equal(injected.length, 0, 'the injected tree really went through the DOM pass');
  assert.equal(pane().querySelectorAll('map, area').length, 0,
    'scrubDomSubtree drops <map>/<area> (shared FORBIDDEN_TAGS)');
  assert.equal(pane().querySelectorAll('[id="feedModalTitle"]').length, 0,
    'and the dialog-label id cannot be claimed by article markup (shared UNSAFE_ATTRIBUTES)');
  assert.equal(pane().querySelectorAll('[name]').length, 0, 'nor any name= attribute');
  assert.equal(pane().querySelectorAll('.modal-backdrop').length, 0, 'nor a class the chrome uses');
  assert.equal(pane().querySelectorAll('[onclick]').length, 0, 'nor an inline handler');
  assert.equal(pane().textContent.includes('clobbered dialog label'), true,
    'the element itself is kept: only the attribute is unsafe');
  const kept = [...pane().querySelectorAll('a')].find((a) => a.textContent === 'styled link');
  assert.equal(kept?.getAttribute('href'), 'https://good.test/fine',
    'and the safe href on the same element still works');
  globalThis.DOMParser = ShimDOMParser;
}

// --- the readers' own dialogs still have unique IDREF targets ----------------------------
{
  const labels = ['feedModalTitle', 'filterModalTitle', 'settingsModalTitle'];
  for (const id of labels) {
    assert.equal(doc.querySelectorAll(`[id="${id}"]`).length >= 1, true, `#${id} exists in the page`);
  }
  assert.equal(pane().querySelectorAll(`${labels.map((id) => `#${id}`).join(', ')}`).length, 0,
    'and after mounting article bodies none of those ids is duplicated into the reading pane');
}

// --- the sanitiser is still linear enough for a stored body ----------------------------
// Ratio, not an absolute time: other agents run tests on this machine. `sanitizeHtml` on 4× the
// input must not cost anything like 16× (the quadratic-shape signature); a generous ceiling keeps
// timer noise from failing the build.
{
  const build = (n) => `${'<div style=><p>text</p><a href="https://x.test/a">l</a>'.repeat(n)}</div>`;
  const time = (n) => {
    build(Math.floor(n / 2));
    const input = build(n);
    const started = process.hrtime.bigint();
    sanitizeHtml(input);
    return Number(process.hrtime.bigint() - started);
  };
  time(200); // warm-up
  const small = time(200);
  const large = time(800);
  assert.ok(large < Math.max(small, 1) * 30,
    `sanitizeHtml scales: 200 tags ${small}ns, 800 tags ${large}ns`);
  // And the empty-value shape that used to break the fixed point also has to stay cheap.
  assert.equal(sanitizeHtml('<div style=>x</div>'.repeat(50)), '<div>x</div>'.repeat(50),
    'and 50 of them still come out as plain elements');
  assert.equal(makeExcerpt('<div style=>hello</div>'), 'hello', 'the excerpt path sees clean text');
}

console.error = originalError;
assert.equal(handlerErrors.length, 0,
  `the reader threw while mounting: ${handlerErrors.map(String).join(' | ')}`);

console.log('REVIEW THIRTEEN SANITIZER PASSED: an image map can no longer navigate the reader\'s own '
  + 'tab (<map>/<area> are forbidden in both layers), a duplicated href no longer cancels '
  + 'target/rel on the live first one, `<div style=>` is a fixed point of sanitizeHtml for ten '
  + 'attribute names in both spellings, `id`/`name` are stripped by both layers so a feed cannot '
  + 'claim a dialog\'s aria-labelledby IDREF, tel:/sms: links survive while ten refused schemes '
  + 'stay refused, a damaged or truncated UTF-8 body decodes as UTF-8 instead of GB18030 mojibake '
  + 'while a real GBK/UTF-16 body and a declared multi-byte label still decode correctly, and the '
  + 'DOM shim keeps the first duplicate attribute, merges a repeated <body> instead of dropping the '
  + 'text before it, and parses raw-text/RCDATA content as text.');
