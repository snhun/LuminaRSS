/**
 * Regressions for the tenth review round.
 *
 * This round was deliberately cross-cutting: nine earlier rounds each audited one module, so the
 * defects left were the ones that live between modules (or in the layer nobody had audited at
 * all — the stylesheets). Every case below is a defect that shipped in 1.2.0, and every one is
 * asserted in both directions: the broken behaviour must be gone, and the legitimate input the
 * fix could plausibly break must still work.
 *
 * Two older tests encoded the pre-fix contracts and were corrected next to the assertions they
 * belong to: `tests/reader-unread-default.dom.test.mjs` (the settings dialog used to post a full
 * snapshot; it now posts only what changed) and `tests/review-eight.test.mjs` (the
 * conditional-request expression grew a third input).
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

const { parseFeed } = await import('../src/lib/parser.js');
const { makeExcerpt } = await import('../src/lib/sanitizer.js');
const { generateOpml, parseOpml } = await import('../src/lib/opml.js');
const { formatRelativeTime, formatFullDateTime, describeFeedError, t, setLanguage } = await import('../src/lib/i18n.js');
const { bodyFingerprint, saveFeedsAndArticles, saveFeedsOnly, getStorageState, getArticleBody } = await import('../src/lib/storage.js');

const ATOM = 'xmlns="http://www.w3.org/2005/Atom"';

/* ============ 1. Atom: <source> must not supply the entry's author or date =============== */

// Round 9 stripped `<source>` before reading the entry's title/id/link, but the author and the
// date still came from the un-stripped block. Every aggregator emits `<source>` with its own
// `<author>` and `<updated>`, so the byline named the *original blog* and the article was dated
// by the source feed's last update — which also sorted it above genuinely newer items.
{
  const entry = (sourceFirst) => {
    const source = '<source><id>https://orig.test/feed</id><title>Orig</title>'
      + '<updated>2024-06-20T00:00:00Z</updated><author><name>Original Owner</name></author></source>';
    const own = '<id>1</id><title>Post</title><link rel="alternate" href="https://orig.test/1"/>'
      + '<updated>2024-05-01T09:00:00Z</updated><author><name>Jane Doe</name></author>'
      + '<content type="html">&lt;p&gt;body&lt;/p&gt;</content>';
    return `<feed ${ATOM}><title>Planet</title><entry>${sourceFirst ? source + own : own + source}</entry></feed>`;
  };
  const first = parseFeed(entry(true), 'https://feed.test/rss').items[0];
  const last = parseFeed(entry(false), 'https://feed.test/rss').items[0];
  assert.equal(first.author, 'Jane Doe', 'the byline is the entry author, not the source blog');
  assert.equal(last.author, 'Jane Doe', 'regardless of where <source> sits');
  assert.equal(first.publishedAt, last.publishedAt, 'and the date does not depend on element order');
  assert.equal(
    new Date(first.publishedAt).toISOString(),
    '2024-05-01T09:00:00.000Z',
    'the entry is dated by its own <updated>, not the source feed\'s'
  );
  assert.equal(first.title, 'Post', 'the title still comes from the entry');
}

/* ============ 2. Atom: a feed-level <author> is inherited =============================== */

// RFC 4287 §4.1.2 lets a feed declare authors only on `<feed>`; nothing read the header's
// `<author>`, so a conformant feed showed no byline at all and author-scoped rules could never
// match its articles.
{
  const feed = `<feed ${ATOM}><title>F</title><author><name>Feed Owner</name></author>`
    + '<entry><id>1</id><title>No author here</title><link rel="alternate" href="https://a.test/1"/>'
    + '<updated>2024-05-01T09:00:00Z</updated><content type="html">&lt;p&gt;x&lt;/p&gt;</content></entry></feed>';
  assert.equal(parseFeed(feed, 'https://a.test/rss').items[0].author, 'Feed Owner', 'the feed author is inherited');
  // An entry's own author still wins.
  const both = `<feed ${ATOM}><title>F</title><author><name>Feed Owner</name></author>`
    + '<entry><id>1</id><title>T</title><link rel="alternate" href="https://a.test/1"/>'
    + '<updated>2024-05-01T09:00:00Z</updated><author><name>Entry Author</name></author>'
    + '<content type="html">&lt;p&gt;x&lt;/p&gt;</content></entry></feed>';
  assert.equal(parseFeed(both, 'https://a.test/rss').items[0].author, 'Entry Author', 'the entry author wins');
}

/* ============ 3. Atom: an <author> with no <name> must not leak XML ==================== */

// The old fallback took the whole element's text, child tags included, so the byline on screen
// read `<email>jane@a.test</email>` — and that string was what author search and author-scoped
// filter rules compared against.
{
  const feed = `<feed ${ATOM}><title>F</title><entry><id>2</id><title>T</title>`
    + '<link rel="alternate" href="https://b.test/2"/><updated>2024-05-01T09:00:00Z</updated>'
    + '<author><email>jane@a.test</email></author><content type="html">&lt;p&gt;y&lt;/p&gt;</content></entry></feed>';
  const author = parseFeed(feed, 'https://b.test/rss').items[0].author;
  assert.equal(author, 'jane@a.test', 'the email is used, not a fragment of markup');
  assert.ok(!author.includes('<'), 'the byline never contains a tag');
  // A `<uri>`-only author has no display name at all, which is better than raw XML.
  const uriOnly = `<feed ${ATOM}><title>F</title><entry><id>3</id><title>T</title>`
    + '<link rel="alternate" href="https://b.test/3"/><updated>2024-05-01T09:00:00Z</updated>'
    + '<author><uri>https://b.test/jane</uri></author><content type="html">&lt;p&gt;y&lt;/p&gt;</content></entry></feed>';
  assert.equal(parseFeed(uriOnly, 'https://b.test/rss').items[0].author, '', 'an unusable author yields no byline');
}

/* ============ 4. Atom: <title type="html"> is markup, not text ========================= */

// Titles render with `textContent`, so a `type="html"` title put the literal characters
// `A <b>bold</b> claim` on the card, in the reading pane and in the document title.
{
  const feed = `<feed ${ATOM}><title>Blog</title><entry><id>1</id>`
    + '<title type="html">A &lt;b&gt;bold&lt;/b&gt; claim</title>'
    + '<link rel="alternate" href="https://blog.test/1"/><updated>2024-05-01T09:00:00Z</updated>'
    + '<content type="html">&lt;p&gt;x&lt;/p&gt;</content></entry></feed>';
  assert.equal(parseFeed(feed, 'https://blog.test/rss').items[0].title, 'A bold claim', 'an html title is flattened');
  // `type="xhtml"` nests the value in a `<div>`; the wrapper must go too.
  const xhtml = `<feed ${ATOM}><title>Blog</title><entry><id>2</id>`
    + '<title type="xhtml"><div xmlns="http://www.w3.org/1999/xhtml">Titre &lt;em&gt;X&lt;/em&gt;</div></title>'
    + '<link rel="alternate" href="https://blog.test/2"/><updated>2024-05-01T09:00:00Z</updated>'
    + '<content type="html">&lt;p&gt;y&lt;/p&gt;</content></entry></feed>';
  assert.equal(parseFeed(xhtml, 'https://blog.test/rss').items[0].title, 'Titre X', 'an xhtml title loses its wrapper');
  // A plain title is entity-decoded but never tag-stripped: `&lt;div&gt;` really is the text
  // "<div>" here, and only a `type="html"` title would be flattened. (`&amp;lt;` decodes to the
  // literal four characters `&lt;`, which is what a feed that escaped twice really meant.)
  const plain = `<feed ${ATOM}><title>Blog</title><entry><id>3</id>`
    + '<title>Use &lt;div&gt; for layout</title>'
    + '<link rel="alternate" href="https://blog.test/3"/><updated>2024-05-01T09:00:00Z</updated>'
    + '<content type="html">&lt;p&gt;z&lt;/p&gt;</content></entry></feed>';
  assert.equal(parseFeed(plain, 'https://blog.test/rss').items[0].title, 'Use <div> for layout', 'a text title keeps its literal characters');
}

/* ============ 5. Atom: xml:base rebases relative links ================================= */

// RFC 4287 §2. Ignoring it resolved `posts/1.html` against the site instead of the CDN prefix
// the feed declared, so every "open original" click 404'd.
{
  const feed = `<feed ${ATOM} xml:base="https://cdn.a.test/blog/"><title>T</title>`
    + '<link rel="alternate" href="https://a.test/"/><entry><id>1</id><title>P</title>'
    + '<link rel="alternate" href="posts/1.html"/><updated>2024-05-01T09:00:00Z</updated>'
    + '<content type="html">&lt;p&gt;x&lt;/p&gt;</content></entry></feed>';
  assert.equal(
    parseFeed(feed, 'https://feed.test/rss').items[0].link,
    'https://cdn.a.test/blog/posts/1.html',
    'xml:base rebases the entry link'
  );
  // Without xml:base the feed URL is still the base.
  const plain = `<feed ${ATOM}><title>T</title><entry><id>1</id><title>P</title>`
    + '<link rel="alternate" href="posts/1.html"/><updated>2024-05-01T09:00:00Z</updated>'
    + '<content type="html">&lt;p&gt;x&lt;/p&gt;</content></entry></feed>';
  assert.equal(parseFeed(plain, 'https://feed.test/rss').items[0].link, 'https://feed.test/posts/1.html');
}

/* ============ 6. Atom: <content src="…"> is out-of-line content ======================== */

// A self-closing `<content src="…"/>` has no text, so both `content` and `summary` came out
// empty: the card showed a bare title and the reading pane mounted an empty paragraph.
{
  const feed = `<feed ${ATOM}><title>T</title><link rel="alternate" href="https://a.test/"/>`
    + '<entry><id>2</id><title>P2</title><link rel="alternate" href="https://a.test/2"/>'
    + '<updated>2024-05-01T09:00:00Z</updated>'
    + '<content type="text/html" src="https://a.test/2.html"/></entry></feed>';
  const item = parseFeed(feed, 'https://feed.test/rss').items[0];
  assert.ok(item.content.includes('https://a.test/2.html'), 'the out-of-line address reaches the body');
  assert.ok(item.content.startsWith('<p><a href="'), 'as a link, not as raw text');
}

/* ============ 7. JSON Feed: summary is plain text ====================================== */

// Stored raw and then tag-stripped by `makeExcerpt`, so a summary that *quoted* a tag lost the
// words inside it: "Comparing <article> and <section> semantics" reached the card as
// "Comparing and semantics".
{
  const feed = JSON.stringify({
    version: 'https://jsonfeed.org/version/1.1',
    title: 'D',
    home_page_url: 'https://d.test/',
    items: [{
      id: '1', url: 'https://d.test/1', title: 't',
      summary: 'Comparing <article> and <section> semantics',
      content_text: 'P1.',
    }],
  });
  const item = parseFeed(feed, 'https://d.test/feed').items[0];
  assert.equal(
    makeExcerpt(item.summary),
    'Comparing <article> and <section> semantics',
    'a quoted tag in a plain-text summary survives the excerpt'
  );
  assert.ok(item.summary.includes('&lt;article&gt;'), 'and it is stored escaped, as text');
}

/* ============ 8. JSON Feed: content_text keeps its paragraphs ========================== */

// The whole plain-text body was wrapped in one `<p>`, and the reading pane sets no
// `white-space: pre*`, so every newline was collapsed into a single run-on line.
{
  const feed = JSON.stringify({
    version: 'https://jsonfeed.org/version/1.1', title: 'D', home_page_url: 'https://d.test/',
    items: [{ id: '1', url: 'https://d.test/1', title: 't', content_text: 'P1.\n\nP2.\nline' }],
  });
  assert.equal(
    parseFeed(feed, 'https://d.test/feed').items[0].content,
    '<p>P1.</p><p>P2.<br>line</p>',
    'blank lines become paragraphs and single newlines become <br>'
  );
  // Escaping is unchanged: a plain-text body is text, never markup.
  const withMarkup = JSON.stringify({
    version: 'https://jsonfeed.org/version/1.1', title: 'D', home_page_url: 'https://d.test/',
    items: [{ id: '1', url: 'https://d.test/1', title: 't', content_text: '<b>x</b>' }],
  });
  assert.equal(parseFeed(withMarkup, 'https://d.test/feed').items[0].content, '<p>&lt;b&gt;x&lt;/b&gt;</p>');
}

/* ============ 9. A feed's site address must be http(s) ================================= */

// `resolveUrl()` returns whatever scheme it parsed, and the result becomes the base every
// relative link and image in the body resolves against, plus the OPML `htmlUrl`.
{
  const rss = (link) => `<rss><channel><title>T</title><link>${link}</link>`
    + '<item><title>A</title><link>https://e.test/1</link></item></channel></rss>';
  assert.equal(parseFeed(rss('https://blog.example/'), 'https://f.test/rss').siteUrl, 'https://blog.example/');
  for (const bad of ['javascript:alert(1)', 'data:text/html,x', 'mailto:a@b.test']) {
    assert.equal(parseFeed(rss(bad), 'https://f.test/rss').siteUrl, '', `${bad} is not a site address`);
  }
  const jf = JSON.stringify({ version: 'https://jsonfeed.org/version/1.1', title: 'D', home_page_url: 'javascript:alert(1)', items: [] });
  assert.equal(parseFeed(jf, 'https://d.test/feed').siteUrl, '', 'nor is a JSON Feed home_page_url');
}

/* ============ 10. OPML: a round trip keeps "this title is the feed's own" ============== */

// OPML has no concept of an auto-derived title, so re-importing our own export pinned every
// subscription's name (`customTitle: true`) and the feed's later renames never reached the
// sidebar again. The flag now travels with the file.
{
  const feeds = [
    { url: 'https://a.test/rss', title: 'A 订阅源', customTitle: false, siteUrl: 'https://a.test/', folder: '科技' },
    { url: 'https://b.test/rss', title: '我的名字', customTitle: true, siteUrl: '', folder: '' },
  ];
  const xml = generateOpml(feeds, 'T');
  assert.match(xml, /luminaCustomTitle="0"/, 'an auto-titled feed is marked as such');
  assert.match(xml, /luminaCustomTitle="1"/, 'and a renamed one too');
  const back = parseOpml(xml);
  assert.equal(back[0].customTitle, false, 'the flag survives the parse');
  assert.equal(back[1].customTitle, true);
  assert.deepEqual(
    back.map((f) => [f.url, f.title, f.folder]),
    feeds.map((f) => [f.url, f.title, f.folder]),
    'and the rest of the file is unchanged'
  );
  // A foreign file declares no flag: the title it carries is the only name we have, so the
  // importer's own rule (pin what the file says) still applies.
  const foreign = parseOpml('<?xml version="1.0"?><opml version="2.0"><body>'
    + '<outline type="rss" text="Some Blog" xmlUrl="https://c.test/rss"/></body></opml>');
  assert.equal(foreign[0].customTitle, undefined, 'a foreign file declares nothing');
}

/* ============ 11. i18n: a timestamp past TimeClip must not throw ======================= */

// `hydrateArticle` only checks `Number.isFinite`, so a corrupt row of 1e16 passed the guard and
// then threw inside `Intl.format`, aborting the whole repaint.
{
  setLanguage('zh_CN');
  for (const bad of [8.64e15 + 1, 1e16, -1e16]) {
    assert.equal(formatRelativeTime(bad), '', `${bad} renders as nothing, not a throw`);
    assert.equal(formatFullDateTime(bad), '', `${bad} renders as nothing in the full format too`);
  }
  assert.ok(formatRelativeTime(Date.now() - 5000), 'a real timestamp still renders');
  assert.ok(formatFullDateTime(Date.now()), 'and so does a real full date');
}

/* ============ 12. i18n: an unknown FEED_LIMIT cap is not "0 feeds" ==================== */

// `describeFeedError('FEED_LIMIT')` with no cap rendered "订阅源数量已达上限（0 个）", and with a
// suffix the self-contradictory "上限（0 个），其中 12 个长期加载失败".
{
  setLanguage('zh_CN');
  const noCap = describeFeedError('FEED_LIMIT');
  assert.ok(!noCap.includes('0 个'), 'no cap means no number is claimed');
  assert.equal(describeFeedError('FEED_LIMIT', 100), '订阅源数量已达上限（100 个）', 'a known cap still reads right');
  assert.equal(
    describeFeedError('FEED_LIMIT:12', 100),
    '订阅源已达上限（100 个），其中 12 个长期加载失败——删掉它们就能继续添加',
    'and the dead-subscription detail still works'
  );
}

/* ============ 13. i18n: INVALID_ENTRIES is not a bad link ============================ */

// Telling the user to "enter a valid http(s) link" while a perfectly good OPML file sits in the
// picker sends them after something no input can fix.
{
  setLanguage('zh_CN');
  assert.equal(describeFeedError('INVALID_URL'), t('errorInvalidUrl'), 'a bad URL still says so');
  assert.notEqual(describeFeedError('INVALID_ENTRIES'), t('errorInvalidUrl'), 'a malformed message does not');
  assert.equal(describeFeedError('INVALID_ENTRIES'), t('genericError'));
}

/* ============ 14. i18n: t() cannot walk the prototype chain =========================== */

// `dict[key]` returned a *function* for `constructor`/`toString`, which then threw in
// `str.replace`. `icons.js` already guards the identical hazard.
{
  for (const key of ['constructor', 'toString', 'hasOwnProperty', '__proto__']) {
    const out = t(key);
    assert.equal(typeof out, 'string', `t(${key}) returns a string, not a prototype member`);
  }
}

/* ============ 15. The body budget must not lose a body for good ======================== */

// Bodies are written newest-first under a per-save character budget, so a large first fetch
// drops the tail. The only thing that can re-queue a dropped body is a fresh parse — and a feed
// that answers 304 skips the parse, so those articles showed their excerpt forever while the
// store sat far below its budget. `fetchFeedBatch` now forces a real download while any retained
// row lacks a body.
{
  const source = fs.readFileSync(path.join(ROOT, 'src/background.js'), 'utf8');
  assert.match(source, /bodylessByFeed/, 'the refresh counts rows without a cached body');
  assert.match(source, /!hasBodyless/, 'and refuses a conditional request while any remain');
  assert.match(source, /const hasExisting = !force && !hasBodyless/, 'the veto sits in the decision itself');
}

/* ============ 16. Two feeds' colliding item ids must both survive ====================== */

// An item id is a 32-bit hash, so two feeds can land on the same one (the birthday bound at the
// 20 000-row ceiling is ~5%). The read path kept the first row and the write path kept the last
// body, so the survivor rendered the other feed's text, the second article vanished, and both
// shared one flags entry — while every refresh re-counted the dropped one as new.
{
  const store = new Map();
  globalThis.chrome.storage.local = {
    async get(keys) {
      if (keys === null || keys === undefined) return Object.fromEntries(store);
      const list = Array.isArray(keys) ? keys : [keys];
      const out = {};
      for (const k of list) if (store.has(k)) out[k] = store.get(k);
      return out;
    },
    async set(obj) { for (const [k, v] of Object.entries(obj)) store.set(k, v); },
    async remove(keys) { for (const k of Array.isArray(keys) ? keys : [keys]) store.delete(k); },
    async getKeys() { return [...store.keys()]; },
    async getBytesInUse() { return 0; },
  };

  const ID = 'art_dup';
  const rows = [
    { id: ID, feedId: 'fA', title: 'Alpha', link: 'https://a.test/1', excerpt: 'a', author: '', publishedAt: 2, read: false, starred: false },
    { id: ID, feedId: 'fB', title: 'Beta', link: 'https://b.test/1', excerpt: 'b', author: '', publishedAt: 1, read: false, starred: false },
  ];
  await saveFeedsOnly([{ id: 'fA', url: 'https://a.test/rss', title: 'A' }, { id: 'fB', url: 'https://b.test/rss', title: 'B' }]);
  // Both rows claim the same body key; the first row must own it, because it is the one
  // `normalizeArticles` keeps.
  await saveFeedsAndArticles(
    [{ id: 'fA', url: 'https://a.test/rss', title: 'A' }, { id: 'fB', url: 'https://b.test/rss', title: 'B' }],
    rows,
    { [ID]: '<p>BODY-ALPHA</p>' },
    false,
    []
  );
  const stored = store.get('articles') || [];
  assert.equal(stored.length, 2, 'both rows are stored');
  const kept = (await getStorageState()).articles;
  assert.equal(kept.length, 1, 'premise: the read path keeps one row for a shared id');
  assert.equal(kept[0].title, 'Alpha', 'and it is the first one');
  assert.equal(
    await getArticleBody(ID),
    '<p>BODY-ALPHA</p>',
    'whose body is the one served — not the later row\'s'
  );
  // The ingestion paths re-key the newcomer, so in practice this state is never created.
  const bg = fs.readFileSync(path.join(ROOT, 'src/background.js'), 'utf8');
  assert.match(bg, /idOwners/, 'the merge tracks which feed owns an id');
  assert.match(bg, /candidate = `\$\{item\.id\}_\$\{fnv1a\(feed\.id\)/, 'and re-keys a colliding newcomer');
}

/* ============ 17. The stylesheets keep every pane reachable ============================ */

// At ≤620px the sidebar *and the whole article list* were `display:none`, with nothing anywhere
// that could switch panes: the only surviving child is the reading pane, which shows the empty
// state until something is selected. A pointer user could not open a single article.
{
  const css = fs.readFileSync(path.join(ROOT, 'src/reader.css'), 'utf8');
  const phone = css.slice(css.indexOf('@media (max-width: 620px)'));
  assert.ok(!/\.app-shell > \.list-pane\s*,\s*[\s\S]{0,80}display:\s*none/.test(phone),
    'the phone layout does not hide the article list');
  assert.match(phone, /\.app-shell > \.sidebar/, 'it hides the sidebar');
  assert.match(phone, /grid-template-rows/, 'and stacks the two panes instead');
  // The 621–900px band must not exceed the narrowest viewport it applies to.
  const mid = css.slice(css.indexOf('@media (max-width: 900px)'), css.indexOf('@media (max-width: 620px)'));
  const mins = [...mid.matchAll(/minmax\((\d+)px/g)].map((m) => Number(m[1]));
  assert.ok(mins.length >= 3, 'the band declares its track minima');
  assert.ok(mins.reduce((a, b) => a + b, 0) <= 620, 'whose sum fits the narrowest window the phone rule has not taken over');
  // The reading pane's title needs the same wrap guard the card title has.
  const title = css.slice(css.indexOf('.reader-title {'), css.indexOf('.reader-title {') + 400);
  assert.match(title, /overflow-wrap: anywhere/, 'a pasted URL in a headline wraps instead of scrolling the pane');
  // An `<a class="btn">` must not be drawn as a link.
  const theme = fs.readFileSync(path.join(ROOT, 'src/styles/theme.css'), 'utf8');
  const btn = theme.slice(theme.indexOf('.btn {'), theme.indexOf('.btn {') + 1100);
  assert.match(btn, /text-decoration: none/, 'a button styled as a link has no underline');
}

/* ============ 18. The dividers cannot persist a split the CSS ignores ================= */

// Below 900px the stylesheet owns the column template, so a drag moves nothing on screen — yet
// it still called `persistColumnWidths`, writing a split the user never saw that widening the
// window later restored.
{
  const src = fs.readFileSync(path.join(ROOT, 'src/reader.js'), 'utf8');
  assert.match(src, /function columnsAreFluid\(\)/, 'the page knows when the CSS owns the layout');
  const persist = src.slice(src.indexOf('function persistColumnWidths'), src.indexOf('function persistColumnWidths') + 400);
  assert.match(persist, /if \(columnsAreFluid\(\)\) return/, 'and refuses to store a split it cannot paint');
  assert.match(src, /matchMedia\('\(max-width: 900px\)'\)/, 'using the same breakpoint as the stylesheet');
}

/* ============ 19. The settings dialog posts only what changed ========================= */

// `saveSettings` merges key by key, but it cannot tell "unchanged" from "stale": the form posted
// all ten fields as they were when the dialog opened, so a change made in another tab while it
// was open was reverted wholesale — including `refreshInterval`, whose new value the background
// had already applied to the alarm.
//
// Round 13 moved the diff one layer down: it is now taken against the values the form *opened*
// with, not against `state.settings` as it happens to be when 保存 is clicked. `state.settings` is
// replaced on every settings echo, so a key this dialog never touched but another tab changed
// while it was open looked "different" and was written back with the stale form value — the same
// clobbering, through a different door. `tests/review-thirteen-ui.dom.test.mjs` pins the
// behaviour; this section pins the shape.
//
// The window is **structural**, not a character count. It used to be `+ 2400`, which silently
// stopped covering the handler the moment a later round lengthened it: round 15's fix for "an
// empty patch closed the dialog without restoring the preview" added a comment and one call, and
// `UPDATE_SETTINGS', settings: patch` fell from offset ~2100 to 2934 — outside the window, so the
// assertion failed on a *correct* handler. A fixed budget can only ever be wrong in one direction,
// and it fails by accusing the wrong thing. Ending the slice at the next top-level `on(els.` keeps
// it to exactly this handler however long it grows.
{
  const src = fs.readFileSync(path.join(ROOT, 'src/reader.js'), 'utf8');
  const start = src.indexOf('on(els.saveSettingsBtn');
  assert.ok(start > 0, 'premise: the save handler exists');
  const next = src.indexOf('\non(els.', start + 1);
  const save = src.slice(start, next > 0 ? next : src.length);
  assert.match(save, /const patch = \{\}/, 'the save builds a patch');
  assert.match(save, /if \(value !== baseline\[key\]\) patch\[key\] = value/, 'of the keys that differ from what the form opened with');
  assert.match(src, /settingsFormSnapshot = \{/, 'and the form values are snapshotted when the dialog opens');
  assert.match(save, /UPDATE_SETTINGS', settings: patch/, 'and posts that, not the snapshot');
}

/* ============ 20. A folder-only edit must not pin the title =========================== */

// The edit form is prefilled with the current title — the feed's own, for a feed never renamed.
// Posting it back made the background see "a title was supplied" and freeze it, so renaming only
// the folder silently stopped the feed's later renames from reaching the sidebar.
//
// Round 13: an unchanged title is now left out of the message entirely. `''` means "the user
// cleared the custom name", and the form used to send it for a title nobody touched — which made
// a folder-only edit of a *renamed* feed hand its name back to the feed and force a refresh.
{
  const src = fs.readFileSync(path.join(ROOT, 'src/reader.js'), 'utf8');
  const submit = src.slice(src.indexOf("on(els.feedForm, 'submit'"), src.indexOf("on(els.feedForm, 'submit'") + 2800);
  assert.match(submit, /const titleChanged = nextTitle !== feed\.title/, 'an unchanged title is detected');
  assert.match(submit, /\.\.\.\(titleChanged \? \{ title: nextTitle \} : \{\}\)/, 'and not sent back');
}

/* ============ 21. The read-flush give-up path resyncs ================================= */

// Every other refused write reloads the store; this branch only toasted, leaving the cards
// painted "read" while the toolbar badge (computed from the store) still counted them unread.
//
// Same structural window as section 19, and for the same reason: this used to be `+ 3200`, which
// covered the give-up *branch* only while the branch was short. The marker
// `readFlushRetries >= READ_FLUSH_MAX_RETRIES` sat at offset 2895 of that window and the branch's
// `reloadState()` call at 3200+ — so the slice was cut 305 characters in, and the assertion failed
// on a branch that does exactly what it is asked to. A character budget measures the *comment
// volume* of whatever happens to be above the line it cares about; ending the slice at the next
// top-level declaration measures the thing itself.
{
  const src = fs.readFileSync(path.join(ROOT, 'src/reader.js'), 'utf8');
  const start = src.indexOf('async function flushPendingReads');
  assert.ok(start > 0, 'premise: flushPendingReads exists');
  const after = src.slice(start + 10);
  const nextDecl = after.search(/\n(?:async function |function |const |let |on\(|export )/);
  const flush = src.slice(start, nextDecl > 0 ? start + 10 + nextDecl : src.length);
  const giveUp = flush.slice(flush.indexOf('readFlushRetries >= READ_FLUSH_MAX_RETRIES'));
  assert.ok(giveUp.length > 0, 'premise: the give-up branch exists');
  assert.match(giveUp, /reloadState\(\)/, 'the abandoned batch is rolled back to the store\'s truth');
  assert.match(giveUp, /readFlushFailed/, 'while keeping the specific wording');
}

console.log('REVIEW TEN PASSED: an Atom <source> can no longer supply the byline or the date, a feed-level <author> is inherited and a nameless one no longer leaks XML, html/xhtml titles are flattened, xml:base rebases relative links and <content src> renders as a link, a JSON Feed plain-text summary survives the excerpt and content_text keeps its paragraphs, a feed\'s site address must be http(s), an OPML round trip keeps "this title is the feed\'s own", a timestamp past TimeClip renders empty instead of throwing, an unknown FEED_LIMIT cap claims no number and INVALID_ENTRIES is no longer called a bad link, t() cannot walk the prototype chain, the phone layout keeps the article list and the mid band fits its narrowest window, the dividers cannot store a split the stylesheet ignores, the settings dialog posts only what changed, a folder-only edit does not pin the title, a colliding article id serves the right body, and the read-flush give-up path resyncs.');
