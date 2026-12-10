/**
 * Regressions for the eleventh review round.
 *
 * Rounds 1-10 were module-by-module correctness audits. This round took four angles nobody had
 * covered: the security trust boundary, long-session resource use, accessibility, and the network
 * layer. Every case below is a defect that shipped in 1.2.0, asserted in both directions.
 *
 * Three older assertions encoded pre-fix behaviour and were corrected next to the assertion they
 * belong to: `describeListCount(0, 0)` now says "0" instead of nothing (an empty section used to
 * be silent, and `#listCount` is the list pane's only live region), in both
 * `tests/extension.test.mjs` and `tests/reader-unread-default.dom.test.mjs`.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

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

const { decodeResponseBytes, readResponseWithLimit } = await import('../src/lib/http.js');
const { generateOpml, parseOpml } = await import('../src/lib/opml.js');
const { describeListCount } = await import('../src/lib/view.js');
const { releaseDerivedText, compileFilterRules, getArticleSearchText } = await import('../src/lib/filters.js');
const { selectArticles } = await import('../src/lib/view.js');

const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

/* ================= 1. a declared charset is a claim, not a fact ======================== */

// `new TextDecoder('utf-8')` is not fatal, so it never throws: the declared label used to be
// applied unconditionally and the document was silently mojibaked. The classic is a GBK body
// served as `charset=utf-8` — "中文标题" became "���ı���", six U+FFFD, and `parseFeed` still
// succeeded, so nothing ever reported it. The reverse (UTF-8 served as `charset=gbk`) was worse:
// "涓枃鏍囬" with *zero* replacement characters, invisible to any heuristic based on them.
{
  const gbk = Uint8Array.from([0xd6, 0xd0, 0xce, 0xc4, 0xb1, 0xea, 0xcc, 0xe2]); // 中文标题
  const utf8 = new TextEncoder().encode('中文标题');
  assert.equal(decodeResponseBytes(gbk, 'application/xml; charset=utf-8'), '中文标题',
    'a GBK body with a wrong utf-8 label is decoded as GBK');
  assert.equal(decodeResponseBytes(utf8, 'application/xml; charset=gbk'), '中文标题',
    'a UTF-8 body with a wrong gbk label is decoded as UTF-8');
  // A real GBK body with no declaration at all still works.
  assert.equal(decodeResponseBytes(gbk, 'application/xml'), '中文标题', 'an undeclared GBK body is detected');
  for (const [want, bytes] of [
    ['订阅', [0xb6, 0xa9, 0xd4, 0xc4]],
    ['RSS订阅中文新闻', [0x52, 0x53, 0x53, 0xb6, 0xa9, 0xd4, 0xc4, 0xd6, 0xd0, 0xce, 0xc4, 0xd0, 0xc2, 0xce, 0xc5]],
    ['hello 世界', [0x68, 0x65, 0x6c, 0x6c, 0x6f, 0x20, 0xca, 0xc0, 0xbd, 0xe7]],
  ]) {
    assert.equal(decodeResponseBytes(Uint8Array.from(bytes), 'application/xml'), want, `real GBK: ${want}`);
  }
  // A BOM still wins over a wrong header label, as the encoding spec requires.
  assert.equal(
    decodeResponseBytes(Uint8Array.from([0xef, 0xbb, 0xbf, ...utf8]), 'application/xml; charset=gbk'),
    '中文标题',
    'a BOM outranks the declared charset'
  );
}

/* ================= 2. the GB18030 fallback must not eat Latin-1 words ================== */

// Counting replacement characters alone was not enough: GB18030 pairs a high byte with the *next*
// byte, so Latin-1 "Président" decoded to CJK that swallowed the following letter — two errors for
// the price of zero U+FFFD. That made `0 * 2 < 1` true and handed back "Pr閟ident de la soci閠",
// strictly worse than the one replacement character lenient UTF-8 produces.
{
  const latin1 = Uint8Array.from([
    0x50, 0x72, 0xe9, 0x73, 0x69, 0x64, 0x65, 0x6e, 0x74, 0x20, 0x64, 0x65, 0x20,
    0x6c, 0x61, 0x20, 0x73, 0x6f, 0x63, 0x69, 0xe9, 0x74, 0xe9,
  ]);
  const out = decodeResponseBytes(latin1, 'text/xml');
  assert.ok(!/[\u4e00-\u9fff]/.test(out), `Latin-1 must not decode to CJK (got ${JSON.stringify(out)})`);
  assert.ok(out.startsWith('Pr'), 'and the word survives as letters');
  // One stray Windows-1252 byte in an otherwise valid UTF-8 body is still a single U+FFFD, not a
  // reason to re-decode the whole document (the regression the fallback exists for).
  const stray = Uint8Array.from([...new TextEncoder().encode('it'), 0x92, ...new TextEncoder().encode('s fine')]);
  const strayOut = decodeResponseBytes(stray, 'application/xml');
  assert.equal((strayOut.match(/\uFFFD/g) || []).length, 1, 'one bad byte costs one replacement character');
  assert.ok(strayOut.startsWith('it') && strayOut.endsWith('s fine'), 'and the rest is intact');
}

/* ================= 3. BOM-less UTF-16 with no declared charset ========================= */

// The head sniff is an ASCII scan, so a UTF-16 body's NUL bytes broke up `<?xml`; the strict-UTF-8
// pass then *succeeded* on the ASCII half (every byte < 0x80) and the document decoded to
// "<\0?\0x\0m\0l\0…". `parseFeed` threw "Unsupported feed format" and a valid feed read as broken.
// The same bytes with `charset=utf-16le` in the header always worked, so only this gap was open.
{
  const xml = '<?xml version="1.0"?><rss><channel><title>中文</title></channel></rss>';
  const le = new Uint8Array(Buffer.from(xml, 'utf16le'));
  assert.equal(decodeResponseBytes(le, 'application/xml'), xml, 'BOM-less UTF-16LE decodes');
  const be = new Uint8Array(Buffer.from(xml, 'utf16le'));
  // Swap the byte pairs to make real UTF-16BE.
  for (let i = 0; i < be.length; i += 2) { const t = be[i]; be[i] = be[i + 1]; be[i + 1] = t; }
  assert.equal(decodeResponseBytes(be, 'application/xml'), xml, 'and UTF-16BE');
  assert.equal(decodeResponseBytes(new TextEncoder().encode('plain ascii'), 'application/xml'), 'plain ascii',
    'ordinary ASCII is untouched');
}

/* ================= 4. the body deadline is idle, not total ============================ */

// A fixed 90 s ceiling for the whole body killed a healthy 5 MB download on a ~400 kbit/s link at
// 88% and reported it as a *connection* timeout; five of those put the feed in a 90-minute
// cool-down. The reader now re-arms on every chunk, so only a stall is fatal.
{
  const total = 512 * 1024;
  let sent = 0;
  const body = {
    getReader: () => ({
      async read() {
        if (sent >= total) return { done: true, value: undefined };
        await new Promise((r) => setTimeout(r, 0));
        const n = Math.min(64 * 1024, total - sent);
        sent += n;
        return { done: false, value: new Uint8Array(n) };
      },
      cancel: async () => {},
      releaseLock() {},
    }),
  };
  let ticks = 0;
  const bytes = await readResponseWithLimit({ body }, null, 1024 * 1024, () => { ticks += 1; });
  assert.equal(bytes.byteLength, total, 'a slowly-streamed body is read to the end');
  assert.ok(ticks >= 8, `progress is reported per chunk (saw ${ticks}), so the deadline can re-arm`);
  // The ceiling still applies.
  await assert.rejects(
    () => readResponseWithLimit({ body: { getReader: () => ({ read: async () => ({ done: false, value: new Uint8Array(2 * 1024 * 1024) }), cancel: async () => {}, releaseLock() {} }) } }, null, 1024 * 1024),
    /too large/i,
    'the byte ceiling is unchanged'
  );
}

/* ================= 5. page-controlled strings are capped before they reach the popup ===== */

// `detectActiveTabFeeds` runs in the *page's* world and hands its result to the popup. With no cap,
// eight `<a href="/feed" title="…">` — or one anchor wrapping the whole body, whose `textContent`
// becomes the title — carried tens of megabytes across on a single toolbar click. No code
// execution, but a frozen or killed popup.
{
  const src = read('src/lib/browser-api.js');
  const block = src.slice(src.indexOf('const add = (href, title, type)'), src.indexOf('const add = (href, title, type)') + 1200);
  assert.match(block, /MAX_TITLE/, 'titles are capped');
  assert.match(block, /MAX_URL/, 'URLs are capped');
  assert.match(block, /clamp\(title, MAX_TITLE\)/, 'and the cap is applied to the title');
  assert.match(src, /abs\.length > MAX_URL/, 'an over-long URL is refused outright');
}

/* ================= 6. every ingestion point gates the site address ==================== */

// `siteUrl` becomes the base every relative link and image in the body resolves against, so a
// non-http(s) value is not cosmetic. The parser and OPML already gated it; `importFeedList` did
// not, and the OPML *export* wrote whatever was stored straight back out.
{
  const bg = read('src/background.js');
  // The gate is now type-guarded as well: `httpSiteUrl()` does `String(raw ?? '')`, which throws
  // for an object whose `toString` is not callable — and that throw escaped the import loop, so
  // one malformed entry lost the valid ones on both sides of it and the reply carried a raw
  // engine message. A non-string is "no site URL", not a reason to abort the file.
  assert.match(
    bg,
    /siteUrl: typeof entry\.siteUrl === 'string' \? httpSiteUrl\(entry\.siteUrl\) : ''/,
    'the importer gates the imported site URL, and only accepts a string'
  );
  assert.match(bg, /if \(typeof entry\.url !== 'string'\) continue;/, 'the feed URL is type-guarded too');
  const opml = read('src/lib/opml.js');
  assert.ok(!/escapeXml\(f\.siteUrl \|\| ''\)/.test(opml), 'the export no longer writes a raw siteUrl');
  assert.match(opml, /escapeXml\(httpSiteUrl\(f\.siteUrl\)\)/, 'it gates it instead');
  // A legacy stored value must not come back out as a live scheme.
  const xml = generateOpml([
    { url: 'https://a.test/rss', title: 'A', siteUrl: 'javascript:alert(1)', folder: '' },
    { url: 'https://b.test/rss', title: 'B', siteUrl: 'https://b.test/', folder: '' },
  ], 'T');
  assert.ok(!xml.includes('javascript:'), 'a stored javascript: siteUrl is not exported');
  const back = parseOpml(xml);
  assert.equal(back[0].siteUrl, '', 'and it round-trips as empty');
  assert.equal(back[1].siteUrl, 'https://b.test/', 'while a good one survives');
}

/* ================= 7. both manifests carry an explicit CSP =========================== */

// The MV3 default already blocks inline script, and the code has nothing for it to block — but
// `base-uri` and `form-action` were only held by one entry in the sanitizer's forbidden list.
{
  for (const file of ['manifests/chromium.json', 'manifests/firefox.json']) {
    const manifest = JSON.parse(read(file));
    const csp = manifest.content_security_policy;
    assert.ok(csp && typeof csp.extension_pages === 'string', `${file} declares an extension_pages CSP`);
    assert.match(csp.extension_pages, /script-src 'self'/, `${file} keeps script-src self`);
    assert.match(csp.extension_pages, /base-uri 'none'/, `${file} forbids <base>`);
    assert.match(csp.extension_pages, /form-action 'none'/, `${file} forbids form submission`);
  }
}

/* ================= 8. the article body is not inside a live region =================== */

// `#articleReader` carried `aria-live="polite"` and wrapped `#readerBody`, so the region's text
// *was* the article (4 500+ characters for a normal post; bodies are capped at 150 000). Every
// `j`/`k` re-announced the whole article, and the polite toast and list count queued behind it.
{
  const html = read('src/reader.html');
  const article = html.slice(html.indexOf('<article id="articleReader"'), html.indexOf('</article>'));
  assert.ok(!/aria-live/.test(article.slice(0, article.indexOf('>'))), 'the article element is not a live region');
  assert.match(article, /<header class="article-header"[^>]*aria-live="polite"/, 'its header is');
  assert.match(article, /aria-atomic="true"/, 'and announces as one unit');
}

/* ================= 9. an empty list still speaks ==================================== */

// `#listCount` is the list pane's only live region, and clearing a live region is not an
// "addition": switching to a view with nothing in it announced nothing at all.
{
  assert.deepEqual(describeListCount(0, 0), { text: '0', hint: '本栏共 0 篇' }, 'an empty section says "0"');
  assert.deepEqual(describeListCount(0, 3), { text: '0 / 3', hint: '筛选命中 0 篇，本栏共 3 篇' });
}

/* ================= 10. the list is a named landmark ================================= */

{
  const html = read('src/reader.html');
  assert.match(html, /<section class="list-pane" aria-labelledby="currentViewTitle">/,
    'the article list is a named region, so landmark navigation reaches it');
}

/* ================= 11. controls that vanish on activation do not strand focus ======== */

// "load more" on the last page, the "N hidden" notice and "查看全部" all remove themselves. Focus
// fell to `<body>`, and the next Tab landed on 全部刷新 in the sidebar — Enter there refreshed
// every feed. Same for deleting a filter rule: the row goes, and a keydown on `<body>` never
// reaches the dialog's Tab trap, so the next Tab walked out behind the backdrop.
//
// The window is the whole `renderArticleList` tail, not `+ 900` from one branch. Round 15 added a
// second fallback (`#searchInput`, for the case where the operation *empties* the list and there is
// no first card to land on) and had to hoist the card lookup into a shared `listFallbackFocus()`
// helper, because the same expression was needed in two branches. The old slice started at
// `} else if (focusedAction) {` and read 900 characters, so the helper — which now *defines* the
// `.article-card[data-article-id]` lookup the assertion looks for — sat 1019 characters before the
// slice began and the assertion failed on a correct handler. Same failure mode as the two fixed
// windows in `tests/review-ten.test.mjs`: a character budget measures the comment volume above the
// line it cares about, and a later round can only ever move that line out of range.
{
  const src = read('src/reader.js');
  const listStart = src.indexOf('els.articleList.replaceChildren(frag);');
  assert.ok(listStart > 0, 'premise: the list rebuild is still there');
  const listEnd = src.indexOf('\nfunction ', listStart);
  const list = src.slice(listStart, listEnd > 0 ? listEnd : src.length);
  assert.match(list, /listFallbackFocus/, 'the fallback is one shared helper, not two copies');
  assert.match(list, /\.article-card\[data-article-id\]/, 'focus falls back to the first card');
  assert.match(list, /els\.searchInput/,
    'and to the search box when the operation emptied the list, so there is no first card to take');
  const rule = src.slice(src.indexOf('function restoreRuleFocus'), src.indexOf('function restoreRuleFocus') + 900);
  assert.match(rule, /filter-rule-item\[data-rule-id\]/, 'a deleted rule row hands focus to a neighbour');
  assert.match(rule, /els\.filterPatternInput/, 'or to the form');
}

/* ================= 12. per-card controls name their article ========================= */

// With 100 cards on screen every star button was called "收藏": a screen-reader user tabbing to
// one heard "收藏, button" with no idea which article it belonged to, and starring shows no toast.
{
  const src = read('src/reader.js');
  const hits = [...src.matchAll(/setLabel\(starBtn, /g)];
  assert.ok(hits.length >= 3, 'all three paint sites are covered');
  for (const match of hits) {
    const line = src.slice(match.index, match.index + 160);
    assert.match(line, /art\.title|\$\{art \? art\.title/, `the star button names its article: ${line.slice(0, 60)}`);
  }
}

/* ================= 13. the popup names its rows and its badge ======================== */

{
  const src = read('src/popup.js');
  assert.match(src, /item\.setAttribute\('aria-label', \[art\.title, feedName, relTime\]/,
    'a popup row is named title · feed · time');
  assert.match(src, /els\.unreadBadge\.setAttribute\('aria-label'/, 'the unread badge says what it counts');
  assert.match(src, /els\.unreadBadge\.removeAttribute\('aria-label'\)/, 'and drops the name when empty');
}

/* ================= 14. the rule-hit cache is not dropped on every flag echo ========== */

// The counts depend only on the rule set and on `filterExempt`, so a read/star toggle cannot move
// them — yet the cache was cleared on every flag echo (the most frequent write there is), making
// an open, expanded rule panel re-walk the whole library once per toggle: 11.7 ms per 20 000 rows.
{
  const src = read('src/reader.js');
  const echo = src.slice(src.indexOf('const flagOnly = Boolean(changes.articleFlags)'), src.indexOf('const flagOnly = Boolean(changes.articleFlags)') + 2600);
  assert.ok(!/builtinHitsCache = null/.test(echo), 'a flag echo no longer drops the hit cache');
  // The whole function, not `+ 700` from its first line. Round 15 gave `setFilterExempt` the
  // rollback it was the only flag write to lack, which made the function 2386 characters long and
  // pushed the success-path `builtinHitsCache = null` past a window that had been sized for a
  // nine-line function. Third instance of the same shape this round (`review-ten` ×2, `review-twelve`
  // ×1): a character budget measures the comment volume above the line it wants, and any later
  // round can only move that line out of range. Ending at the function's own closing brace cannot.
  const exemptStart = src.indexOf('async function setFilterExempt');
  assert.ok(exemptStart > 0, 'premise: setFilterExempt exists');
  const exemptEnd = src.indexOf('\n}\n', exemptStart);
  const exempt = src.slice(exemptStart, exemptEnd > 0 ? exemptEnd + 3 : src.length);
  assert.match(exempt, /builtinHitsCache = null/, 'the one flag that can change it still does');
  assert.equal(
    (exempt.match(/builtinHitsCache = null/g) || []).length,
    2,
    'once on the success path and once on the rollback, because `filterExempt` decides the hit count in both'
  );
}

/* ================= 15. leaving a search releases the haystack it built ============== */

// The first keystroke materialises a folded title+excerpt+author string for every row and caches it
// on the article object, which the reader holds until the next full reload — indefinitely with
// `refreshInterval: 0`. Measured 18–30 MB at 20 000 rows.
{
  const arts = Array.from({ length: 500 }, (_, i) => ({
    id: `a${i}`, feedId: 'f1', title: `T ${i}`, excerpt: 'x'.repeat(100), author: 'A',
    publishedAt: 1_700_000_000_000 - i, read: false, starred: false,
  }));
  const ui = { view: 'all', filter: 'all', timeRange: 'all', sortOrder: 'newest', search: 'needle', visibleLimit: 10 };
  const compiled = compileFilterRules([], null, { cache: false });
  selectArticles(arts, ui, compiled);
  // The haystack is title + excerpt + author, lower-cased with every whitespace run folded to a
  // single space — which is what the list renders, so a user typing what they see has to find it.
  const expected = `t 0 ${'x'.repeat(100)} a`;
  assert.equal(getArticleSearchText(arts[0]), expected, 'premise: the search materialised the haystack');
  releaseDerivedText();
  // After a release the text is rebuilt from scratch rather than served from the cache; the
  // observable contract is that it still returns exactly the same value.
  assert.equal(getArticleSearchText(arts[0]), expected, 'and it is rebuilt identically');
  const src = read('src/reader.js');
  assert.match(src, /releaseDerivedText\(\)/, 'the search box calls it');
  // Every path that empties the query has to go through the helper, not just the input handler.
  //
  // The Esc clear and `jumpToArticle()`'s reset both emptied `ui.search` without releasing, so
  // "type a search, press Esc" — the most natural way to leave a search — pinned the ~30 MB
  // haystack for the life of the tab. A single `maybeReleaseDerivedText()` definition plus one
  // call per path is what makes that structural rather than incidental.
  assert.match(
    src,
    /function maybeReleaseDerivedText\(\)/,
    'the release is a shared helper, so its guard cannot drift between call sites'
  );
  const releaseCalls = src.match(/^\s*maybeReleaseDerivedText\(\);/gm) || [];
  assert.equal(
    releaseCalls.length,
    3,
    'all three query-clearing paths release: the input handler, the Esc clear, and jumpToArticle'
  );
  assert.match(
    src,
    /if \(String\(ui\.search \|\| ''\)\.trim\(\) !== ''\) return;/,
    'and it only releases once the query is really empty'
  );
}

console.log('REVIEW ELEVEN PASSED: a declared charset is verified against the bytes instead of trusted (GBK-as-utf8 and utf8-as-gbk both decode), the GB18030 fallback no longer eats Latin-1 words, BOM-less UTF-16 decodes, the body deadline is an idle timer that re-arms per chunk while the byte ceiling holds, page-controlled strings are capped before they reach the popup, every ingestion point and the OPML export gate the site address, both manifests carry an explicit CSP, the article body is out of the live region and the list is a named landmark, an empty list still speaks, controls that vanish on activation hand focus on instead of dropping it, per-card and popup controls name their article, the rule-hit cache survives flag echoes, and leaving a search releases the haystack it built.');
