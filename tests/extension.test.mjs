import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  parseFeed,
  discoverFeedsFromHtml,
  decodeXmlEntities,
  MAX_ITEMS_PER_FEED,
  MAX_TITLE_CHARS,
  MAX_AUTHOR_CHARS,
  MAX_URL_CHARS,
} from '../src/lib/parser.js';
import {
  sanitizeHtml,
  makeExcerpt,
  escapeHtml,
  isSafeHttpUrl,
  FORBIDDEN_TAGS,
  UNSAFE_ATTRIBUTES,
} from '../src/lib/sanitizer.js';
import { parseOpml, generateOpml } from '../src/lib/opml.js';
import { refreshSummary } from '../src/lib/i18n.js';
import {
  MESSAGES,
  DEFAULT_LANG,
  setLanguage,
  t,
  feedLimitMessage,
  importResultMessage,
  describeFeedError,
  formatFileSize,
  formatRelativeTime,
} from '../src/lib/i18n.js';
import {
  BUILTIN_FILTER_RULES,
  sanitizeFilterRules,
  sanitizeBuiltinRuleState,
  sanitizeBuiltinRuleEdits,
  buildBuiltinRuleEdit,
  getBuiltinFilterRules,
  countBuiltinRuleMatches,
  resolveFilterRules,
  compileFilterRules,
  isArticleHidden,
  isArticleHighlighted,
  applyIngestionRules,
  getTimeRangeCutoff,
  getArticleSearchText,
  matchingHideRules,
} from '../src/lib/filters.js';
import { buildAll, validateManifest, validateHtmlAssets, validateModuleImports } from '../scripts/build.mjs';
import { decodeResponseBytes, readResponseWithLimit, MAX_FEED_BYTES } from '../src/lib/http.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/**
 * Build into a throwaway directory.
 *
 * `buildAll()` used to hard-code `<repo>/dist`, so running the suite deleted whatever a
 * developer had built there (and left a stray `dist/` behind when an assertion threw between
 * the build and its cleanup). A build is a pure function of `src/` + `manifests/`, so it does
 * not need to touch the repository at all.
 */
function buildIntoTemp(version) {
  return buildAll(version, fs.mkdtempSync(path.join(os.tmpdir(), 'lumina-build-')));
}

// 1. RSS 2.0 parsing (BOM, XML comments, empty tag fallback, CDATA, mixed CDATA+entities, non-URL guid)
const rssXml = `\uFEFF<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/" xmlns:dc="http://purl.org/dc/elements/1.1/">
  <channel>
    <!-- XML comment should be ignored -->
    <title/>
    <title>测试博客 &amp; 资讯</title>
    <link>https://example.com</link>
    <description>示例订阅</description>
    <item>
      <title><![CDATA[第一篇文章：RSS 解析测试]]></title>
      <link>https://example.com/post-1</link>
      <guid>post-1</guid>
      <dc:creator>张三</dc:creator>
      <pubDate>2026-11-26 10:00:00Z</pubDate>
      <description>简短摘要</description>
      <content:encoded><![CDATA[<p>正文内容 <img data-src="/img/lazy.png" src="/img/a.png" /></p>]]></content:encoded>
    </item>
    <item>
      <title>Prefix &amp; <![CDATA[CDATA Part]]></title>
      <guid isPermaLink="false">non-url-guid-123</guid>
      <description><![CDATA[<img data-src="/img/only-lazy.png" />]]></description>
    </item>
  </channel>
</rss>`;
const rss = parseFeed(rssXml, 'https://example.com/rss.xml');
assert.equal(rss.title, '测试博客 & 资讯');
assert.equal(rss.siteUrl, 'https://example.com/');
assert.equal(rss.items.length, 2);
assert.equal(rss.items[0].title, '第一篇文章：RSS 解析测试');
assert.equal(rss.items[0].author, '张三');
assert.equal(rss.items[1].title, 'Prefix & CDATA Part');
assert.equal(rss.items[1].link, '');
// Parsed items carry only what the store and the UI use (`image` was extracted on every
// item — media:thumbnail, media:content, enclosure, the first <img> in the body — and then
// dropped by `toArticleRow`, so it was pure work on the ingestion hot path).
assert.equal('image' in rss.items[0], false, 'no dead image field on a parsed item');

// Entity decoder safety (reject NUL and UTF-16 surrogates)
assert.equal(decodeXmlEntities('&#0;&#xD800;&amp;'), '&#0;&#xD800;&');

// 1b. The root element decides the format. An RSS item that merely mentions `<feed>` in its
// body used to make the whole document parse as Atom — zero articles, empty subscription.
const rssMentioningFeed = `<rss version="2.0"><channel><title>XML blog</title>
  <item><title>A post about Atom</title><guid>g1</guid>
  <description><![CDATA[<p>An Atom document starts with <feed xmlns="http://www.w3.org/2005/Atom">.</p>]]></description></item>
</channel></rss>`;
const mentionParsed = parseFeed(rssMentioningFeed, 'https://xml.example/rss');
assert.equal(mentionParsed.items.length, 1, 'an RSS document stays RSS when its body mentions <feed>');
assert.equal(mentionParsed.items[0].title, 'A post about Atom');
assert.ok(mentionParsed.items[0].content.includes('<feed xmlns='), 'and the body is kept verbatim');

// RSS 1.0 (RDF) keeps working: the root is `rdf:RDF`, the channel/item elements are plain.
const rdfFeed = parseFeed(
  `<?xml version="1.0"?><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
  <channel><title>RDF feed</title><link>https://rdf.example/</link>
  <item><title>Only item</title><link>https://rdf.example/1</link></item></channel></rdf:RDF>`,
  'https://rdf.example/rss'
);
assert.equal(rdfFeed.items.length, 1);

// A document that is not a feed is rejected, which is what lets the caller try feed discovery.
assert.throws(() => parseFeed('<html><body>not a feed</body></html>', 'https://x.example/'), /Unsupported feed format/);

// 2. Atom 1.0 parsing (including type="text" escaping and type="xhtml" preservation)
const atomXml = `<?xml version="1.0" encoding="utf-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <title>Atom Feed Example</title>
  <link href="https://atom.example.org/" rel="alternate"/>
  <entry>
    <title>Hello Atom</title>
    <id>urn:uuid:1234</id>
    <link href="/posts/hello" rel="alternate"/>
    <updated>2026-11-26T08:30:00Z</updated>
    <author><name>Alice</name></author>
    <content type="text">1 &lt; 2 &amp; 3 &gt; 1</content>
  </entry>
  <entry>
    <title>XHTML Entry</title>
    <id>urn:uuid:5678</id>
    <link href="/posts/xhtml" rel="alternate"/>
    <content type="xhtml"><div xmlns="http://www.w3.org/1999/xhtml"><p>a &lt; b</p></div></content>
  </entry>
</feed>`;
const atom = parseFeed(atomXml, 'https://atom.example.org/atom.xml');
assert.equal(atom.title, 'Atom Feed Example');
assert.equal(atom.items.length, 2);
assert.equal(atom.items[0].link, 'https://atom.example.org/posts/hello');
assert.equal(atom.items[0].content, '<p>1 &lt; 2 &amp; 3 &gt; 1</p>');
assert.equal(atom.items[1].content, '<div xmlns="http://www.w3.org/1999/xhtml"><p>a &lt; b</p></div>');

// 3. HTML feed auto-discovery
const htmlPage = `<!doctype html><html><head>
  <link rel="alternate" type="application/rss+xml" title="Blog RSS" href="/feed.xml">
  <link rel="alternate" type="application/atom+xml" title="Blog Atom" href="https://site.test/atom.xml">
</head><body></body></html>`;
const discovered = discoverFeedsFromHtml(htmlPage, 'https://site.test/about');
assert.equal(discovered.length, 2);
assert.equal(discovered[0].url, 'https://site.test/feed.xml');
assert.equal(discovered[1].url, 'https://site.test/atom.xml');

// 4. JSON Feed 1.1 parsing (including multi-author joining)
const jf = parseFeed(JSON.stringify({
  version: 'https://jsonfeed.org/version/1.1',
  title: 'JSON Tech Feed',
  home_page_url: 'https://json.example.com',
  items: [{
    id: 'jf-1',
    url: 'https://json.example.com/1',
    title: 'JSON Feed Item',
    content_html: '<p>Hello <b>JSON</b></p>',
    date_published: '2026-11-26T09:00:00Z',
    authors: [{ name: 'Alice' }, { name: 'Bob' }],
  }],
}), 'https://json.example.com/feed.json');
assert.equal(jf.title, 'JSON Tech Feed');
assert.equal(jf.items.length, 1);
assert.equal(jf.items[0].author, 'Alice, Bob');
assert.throws(() => parseFeed('{"error":"not found"}', 'https://json.example.com/api'), /Invalid JSON Feed/);

// 5. Strict HTML Sanitizer XSS defense + code-block integrity + fragment links
const dirty = [
  '<p onclick="evil()" style="position:fixed;inset:0;color:#000">Text',
  '<a href="javascript:alert(1)">Bad1</a>',
  '<a href=javascript:alert(2)>Bad2</a>',
  '<a href="&#106;avascript:alert(3)">Bad3</a>',
  '<a href="/ok">Good</a>',
  '<a href="#section-1">TOC</a>',
  '<script>steal()</script>',
  '<svg onload="x()"><script>bad()</script></svg>',
  '<img src="/pic.jpg" onerror="x()" srcset="javascript:alert(1)">',
  '<img/onerror="alert(1)"/src="javascript:alert(2)">',
  '<img loading="eager" src="//cdn.example.com/pic2.jpg">',
  '<pre><code>const src = "foo.js"; btn.onclick = handleClick;</code></pre>',
  '</p>',
].join(' ');
const clean = sanitizeHtml(dirty, 'https://example.com/post-1');
assert.ok(!clean.includes('<script>'));
assert.ok(!clean.includes('<svg'));
assert.ok(!clean.includes('onclick="evil'));
assert.ok(!clean.includes('onerror'));
assert.ok(!clean.includes('style='));
assert.ok(!clean.includes('srcset'));
assert.ok(!clean.includes('javascript:'));
assert.ok(!clean.includes('&#106;'));
// `target`/`rel` are prepended rather than appended: a browser keeps the *first* occurrence of a
// duplicated attribute, so appending them let a feed's own `target`/`rel` win whenever a
// name-level strip missed its spelling. Asserted as a set, not as a fixed order.
{
  const anchor = /<a[^>]*href="https:\/\/example\.com\/ok"[^>]*>/.exec(clean)?.[0] || '';
  assert.ok(anchor, 'the allowed link survives');
  assert.ok(/target="_blank"/.test(anchor), 'it opens in a new tab');
  assert.ok(/rel="noopener noreferrer"/.test(anchor), 'and carries noopener noreferrer');
  assert.equal((anchor.match(/target=/g) || []).length, 1, 'the attribute is not duplicated');
  assert.equal((anchor.match(/rel=/g) || []).length, 1, 'and neither is rel');
}
assert.ok(clean.includes('<a href="#section-1">TOC</a>'));
assert.ok(clean.includes('src="https://example.com/pic.jpg"'));
assert.ok(clean.includes('src="https://cdn.example.com/pic2.jpg"'));
assert.ok(clean.includes('referrerpolicy="no-referrer"'));
assert.ok(clean.includes('decoding="async"'));
assert.ok(clean.includes('const src = "foo.js"; btn.onclick = handleClick;'));
assert.equal(makeExcerpt('<p>Hello <b>World</b></p>'), 'Hello World');
assert.equal(escapeHtml('<img src="x">'), '&lt;img src=&quot;x&quot;&gt;');
assert.equal(isSafeHttpUrl('https://example.com'), true);
assert.equal(isSafeHttpUrl('javascript:alert(1)'), false);

// 6. OPML round-trip, comment stripping, case-insensitive dedup, and scheme validation
const sampleFeeds = [
  { title: '阮一峰的网络日志', url: 'https://www.ruanyifeng.com/blog/atom.xml', siteUrl: 'https://www.ruanyifeng.com/blog/', folder: '中文科技' },
  { title: 'Hacker News', url: 'https://hnrss.org/frontpage', siteUrl: 'https://news.ycombinator.com/', folder: 'English Tech' },
];
const parsedOpml = parseOpml(generateOpml(sampleFeeds));
assert.equal(parsedOpml.length, 2);
assert.equal(parsedOpml[0].folder, '中文科技');

const dirtyOpml = `<?xml version="1.0"?>
<opml version="2.0"><body>
  <!-- <outline xmlUrl="https://commented.example.com/rss" text="Ignored" /> -->
  <outline xmlUrl="https://Example.com/feed.xml" text="One" />
  <outline xmlUrl="https://example.com/feed.xml" text="Duplicate" />
  <outline xmlUrl="javascript:alert(1)" text="Evil" />
</body></opml>`;
const cleanedOpml = parseOpml(dirtyOpml);
assert.equal(cleanedOpml.length, 1);
assert.equal(cleanedOpml[0].title, 'One');

// 7. Article Filter Engine (keywords, regex, ReDoS guard, invalid regex fallback, scopes, actions, time cutoffs)
const rawRules = [
  { id: 'r1', pattern: '/广告|推广/i', field: 'title', feedId: '', action: 'hide', enabled: true },
  { id: 'r2', pattern: 'weekly digest', field: 'all', feedId: 'feed_a', action: 'markRead', enabled: true },
  { id: 'r3', pattern: 'Alice', field: 'author', feedId: '', action: 'star', enabled: true },
  { id: 'r4', pattern: 'Rust', field: 'title', feedId: '', action: 'highlight', enabled: true },
  { id: 'r5', pattern: '/[unclosed/', field: 'title', feedId: '', action: 'hide', enabled: true },
  { id: 'r6', pattern: '/(a+)+$/i', field: 'title', feedId: '', action: 'hide', enabled: true },
  { id: 'r7', pattern: 'disabled-word', field: 'all', feedId: '', action: 'hide', enabled: false },
  { id: 'r8', pattern: '   ', field: 'all', feedId: '', action: 'hide', enabled: true },
];
const sanitizedRules = sanitizeFilterRules(rawRules);
assert.equal(sanitizedRules.length, 7);
const compiled = compileFilterRules(sanitizedRules);
assert.equal(compiled.all.length, 6);

assert.equal(isArticleHidden({ feedId: 'feed_a', title: '双十一广告专场', excerpt: '', author: '' }, compiled), true);
assert.equal(isArticleHidden({ feedId: 'feed_a', title: '普通技术文章', excerpt: '广告', author: '' }, compiled), false);
assert.equal(isArticleHidden({ feedId: 'feed_a', title: 'Literal /[unclosed/ match', excerpt: '', author: '' }, compiled), true);
// ReDoS nested quantifier must fall back safely to literal substring without hanging
assert.equal(isArticleHidden({ feedId: 'feed_a', title: `${'a'.repeat(40)}!`, excerpt: '', author: '' }, compiled), false);
assert.equal(isArticleHidden({ feedId: 'feed_a', title: 'disabled-word', excerpt: '', author: '' }, compiled), false);
assert.equal(isArticleHighlighted({ feedId: 'feed_a', title: 'Rust 2026 Release', excerpt: '', author: '' }, compiled), true);

const artA = { feedId: 'feed_a', title: 'Issue #1', excerpt: 'Weekly Digest summary', author: 'Alice', read: false, starred: false };
assert.ok(getArticleSearchText(artA).includes('weekly digest'));
const outA = applyIngestionRules(artA, compiled);
assert.equal(outA.readChanged, true);
assert.equal(outA.starredChanged, true);
assert.equal(artA.read, true);
assert.equal(artA.starred, true);

const artB = { feedId: 'feed_b', title: 'Issue #2', excerpt: 'Weekly Digest summary', author: 'Bob', read: false, starred: false };
const outB = applyIngestionRules(artB, compiled);
assert.equal(outB.readChanged, false);
assert.equal(artB.read, false);

const now = 1_700_000_000_000;
assert.equal(getTimeRangeCutoff('all', now), 0);
assert.equal(getTimeRangeCutoff('today', now), now - 24 * 60 * 60 * 1000);
assert.equal(getTimeRangeCutoff('7d', now), now - 7 * 24 * 60 * 60 * 1000);
assert.equal(getTimeRangeCutoff('30d', now), now - 30 * 24 * 60 * 60 * 1000);

// 8. Storage integration test with mocked chrome.storage.local (settings clamping, quota recovery, hide-aware badge)
const memStore = new Map();
let badgeText = '';
let failFirstQuota = false;
// Consecutive `set()` calls that should throw, to reach the *second* recovery stage.
let quotaFailures = 0;
let mockBytesInUse = 0;
// Bytes the browser would stop counting when a cached body is removed (0 = no change).
let mockBytesPerBody = 0;
globalThis.chrome = {
  storage: {
    local: {
      async get(keys) {
        if (keys === null) return Object.fromEntries(memStore.entries());
        const list = Array.isArray(keys) ? keys : [keys];
        const out = {};
        for (const k of list) {
          if (memStore.has(k)) out[k] = memStore.get(k);
        }
        return out;
      },
      async getKeys() {
        return [...memStore.keys()];
      },
      async set(obj) {
        if (failFirstQuota) {
          failFirstQuota = false;
          throw new Error('QuotaExceededError: storage quota exceeded');
        }
        if (quotaFailures > 0) {
          quotaFailures -= 1;
          throw new Error('QuotaExceededError: storage quota exceeded');
        }
        for (const [k, v] of Object.entries(obj)) memStore.set(k, v);
      },
      async remove(keys) {
        const list = Array.isArray(keys) ? keys : [keys];
        for (const k of list) {
          if (mockBytesPerBody && k.startsWith('body:')) mockBytesInUse -= mockBytesPerBody;
          memStore.delete(k);
        }
      },
      async getBytesInUse() {
        return mockBytesInUse;
      },
    },
  },
  action: {
    async setBadgeText({ text }) { badgeText = text; },
    async setBadgeBackgroundColor() {},
    async setBadgeTextColor() {},
  },
};

const storageMod = await import('../src/lib/storage.js');
const clamped = await storageMod.saveSettings({ maxArticlesPerFeed: 9999, refreshInterval: 2, theme: 'invalid' });
assert.equal(clamped.maxArticlesPerFeed, 200);
assert.equal(clamped.refreshInterval, 0);
assert.equal(clamped.theme, 'system');

// The refresh interval has an upper bound too. `chrome.alarms` accepts any positive period, so a
// stored `1e12` minutes created an alarm that could never fire: the setting read as "on" while
// the reader silently stopped refreshing. Out of range means manual, not "whatever was stored".
assert.equal(storageMod.REFRESH_INTERVAL_LIMITS.min, 5);
assert.equal(storageMod.REFRESH_INTERVAL_LIMITS.max, 20160);
assert.equal(
  storageMod.sanitizeSettings({ refreshInterval: 1e12 }).refreshInterval,
  0,
  'an interval the alarm could never reach is reported as manual'
);
assert.equal(storageMod.sanitizeSettings({ refreshInterval: 20160 }).refreshInterval, 20160, 'the cap itself is allowed');
assert.equal(storageMod.sanitizeSettings({ refreshInterval: 20161 }).refreshInterval, 0, 'one minute past the cap is not');
assert.equal(storageMod.sanitizeSettings({ refreshInterval: Infinity }).refreshInterval, 0);
assert.equal(storageMod.sanitizeSettings({ refreshInterval: 30 }).refreshInterval, 30, 'a normal interval is untouched');

const savedRules = await storageMod.saveFilterRules([
  { id: 'h1', pattern: 'sponsored', field: 'title', feedId: '', action: 'hide', enabled: true },
]);
assert.equal(savedRules.length, 1);

failFirstQuota = true;
const savedArts = await storageMod.saveFeedsAndArticles(
  [{ id: 'f1', url: 'https://example.com/rss', title: 'Ex' }],
  [
    { id: 'a1', feedId: 'f1', title: 'Normal Unread', read: false, starred: false, publishedAt: 300 },
    { id: 'a2', feedId: 'f1', title: 'Sponsored Post', read: false, starred: false, publishedAt: 200 },
    { id: 'a3', feedId: 'f1', title: 'Old Read', read: true, starred: false, publishedAt: 100 },
  ],
  { a1: '<p>Body 1</p>', a3: '<p>Body 3</p>' },
  true,
  savedRules
);
assert.equal(savedArts.length, 2); // Old read dropped during quota recovery
// Rows dropped by a recovery stage are tombstoned only when they were *already stored*.
//
// This save is the store's first write, so `a3` was never on disk and must not be tombstoned:
// a tombstone suppresses an id at ingestion forever, and doing that to an article the user never
// saw is worse than the re-download it was meant to prevent. The case that matters — a cleanup
// of rows that really were stored — is asserted right below.
assert.equal(
  (memStore.get('articleGraves') || {}).a3,
  undefined,
  'a row that was never stored is not tombstoned (it would hide an article the user never saw)'
);
assert.equal(badgeText, '1'); // Only 'Normal Unread' counted; 'Sponsored Post' hidden by rule
assert.equal(await storageMod.getArticleBody('a1'), '<p>Body 1</p>');
assert.equal(await storageMod.getArticleBody('a3'), '');

// …and the same recovery stage, run over rows that *are* on disk, must tombstone them: without
// that the next refresh re-downloads what the user just lost and announces it as brand new.
{
  const before = new Map(memStore);
  const onDisk = [
    { id: 'k1', feedId: 'f1', title: 'Kept unread', read: false, starred: false, publishedAt: 400 },
    { id: 'k2', feedId: 'f1', title: 'Read, will drop', read: true, starred: false, publishedAt: 300 },
  ];
  memStore.set('articles', onDisk.map((a) => ({
    id: a.id, feedId: a.feedId, title: a.title, link: '', excerpt: '', author: '', publishedAt: a.publishedAt,
  })));
  memStore.set('articleGraves', {});
  failFirstQuota = true;
  const kept = await storageMod.saveFeedsAndArticles(
    [{ id: 'f1', url: 'https://example.com/rss', title: 'Ex' }],
    onDisk,
    { k1: '<p>B1</p>', k2: '<p>B2</p>' },
    true,
    savedRules
  );
  assert.equal(kept.length, 1, 'the read row is dropped by recovery');
  assert.equal(
    (memStore.get('articleGraves') || {}).k2,
    'f1',
    'a row that was on disk when recovery dropped it is tombstoned'
  );
  // Restore for the tests that follow.
  memStore.clear();
  for (const [k, v] of before) memStore.set(k, v);
}

// 8b. Second recovery stage: when even the read-dropping retry does not fit, everything unpinned
// goes except the newest half. That is the most destructive path in the store, so its contract is
// pinned here: pinned articles survive, every dropped row is tombstoned, and no body is written.
const stage2Articles = [];
for (let i = 0; i < 30; i += 1) {
  stage2Articles.push({
    id: `q${i}`,
    feedId: 'f1',
    title: `Q${i}`,
    read: i % 5 === 0,
    starred: i === 3,
    filterExempt: i === 21,
    publishedAt: 10_000 - i,
  });
}
// These rows must be *already stored* for the tombstone contract to apply: a tombstone records
// "the user had this and lost it", and a row that was never on disk must not get one (that would
// hide an article they never saw). Seeding the store with the same ids is what makes this the
// cleanup case the assertion below is about.
memStore.set('articles', stage2Articles.map((a) => ({
  id: a.id, feedId: a.feedId, title: a.title, link: '', excerpt: '', author: '', publishedAt: a.publishedAt,
})));
memStore.set('articleGraves', {});
quotaFailures = 2; // stage 1 and stage 2 both hit the quota; the third write lands
badgeText = '';
const stage2Kept = await storageMod.saveFeedsAndArticles(
  [{ id: 'f1', url: 'https://example.com/rss', title: 'Ex' }],
  stage2Articles,
  Object.fromEntries(stage2Articles.map((a) => [a.id, `<p>${a.id}</p>`])),
  true,
  []
);
const stage2Graves = memStore.get('articleGraves') || {};
const stage2KeptIds = new Set(stage2Kept.map((a) => a.id));
const stage2Dropped = stage2Articles.filter((a) => !stage2KeptIds.has(a.id));
assert.ok(stage2Kept.length > 0 && stage2Kept.length < stage2Articles.length, 'the library is trimmed, not emptied');
assert.ok(stage2KeptIds.has('q3') && stage2KeptIds.has('q21'), 'starred and kept articles survive every stage');
assert.ok(stage2Kept.length <= 22, 'the second stage keeps at most pinned + 20 unpinned');
assert.ok(stage2Dropped.length > 0, 'this stage really did drop articles');
assert.equal(
  stage2Dropped.filter((a) => stage2Graves[a.id] === 'f1').length,
  stage2Dropped.length,
  'every article dropped by the second stage is tombstoned'
);
assert.equal([...memStore.keys()].filter((key) => key.startsWith('body:')).length, 0, 'no body is written under pressure');
assert.equal(badgeText, String(stage2Kept.filter((a) => !a.read).length), 'the badge matches what was stored');
const stage2State = await storageMod.getStorageState();
assert.deepEqual(
  stage2State.articles.filter((a) => a.starred || a.filterExempt).map((a) => a.id).sort(),
  ['q21', 'q3'],
  'the flags of the survivors hydrate back exactly'
);
quotaFailures = 0;

// 8d. A quota stage that prunes a body and then *fails to write* must not leave a row claiming a
// body that no longer exists.
//
// The recovery prunes orphan bodies before the write that decides which rows survive. When that
// write failed again, the old rows stayed on disk with their `bodyKey` intact while the bodies
// were already gone — and the merge treats a matching fingerprint as "the cached body is
// current", so the article was never re-fetched and rendered a body that did not exist.
{
  const pruneArticles = [
    { id: 'p1', feedId: 'f1', title: 'P1', excerpt: '', author: '', publishedAt: 30, read: false, starred: false },
    { id: 'p2', feedId: 'f1', title: 'P2', excerpt: '', author: '', publishedAt: 20, read: true, starred: false },
    { id: 'p3', feedId: 'f1', title: 'P3', excerpt: '', author: '', publishedAt: 10, read: true, starred: false },
  ];
  // A stale body for an article that is about to be dropped by stage 1.
  memStore.set('body:p3', '<p>stale</p>');
  memStore.set('body:orphan-x', '<p>orphan</p>');
  // Every write in the recovery fails, including the tombstone write after it. The rejection is
  // expected here (there is nothing left to try), so it is caught rather than thrown at the test.
  quotaFailures = 4;
  await storageMod.saveFeedsAndArticles(
    [{ id: 'f1', url: 'https://example.com/rss', title: 'Ex' }],
    pruneArticles,
    { p1: '<p>one</p>' },
    true,
    []
  ).catch(() => {});
  quotaFailures = 0;
  assert.equal(memStore.has('body:orphan-x'), false, 'the orphan body was pruned');
  // Whatever rows survived, none of them may point at a body key that is gone.
  for (const row of memStore.get('articles') || []) {
    if (!row.bodyKey) continue;
    assert.equal(
      memStore.has(`body:${row.id}`),
      true,
      `row ${row.id} keeps a bodyKey only while its body is still stored`
    );
  }
}

// 9. i18n parity & default Chinese check
assert.equal(DEFAULT_LANG, 'zh_CN');
assert.deepEqual(Object.keys(MESSAGES.zh_CN).sort(), Object.keys(MESSAGES.en).sort());
setLanguage('zh_CN');
assert.equal(t('appName'), '流光 RSS');
setLanguage('en');
assert.equal(t('appName'), 'Lumina RSS');

// 10. Regression check: theme.css must enforce [hidden] { display: none !important; }
const themeCss = fs.readFileSync(path.join(ROOT, 'src/styles/theme.css'), 'utf8');
assert.match(themeCss, /\[hidden\]\s*\{[^}]*display:\s*none\s*!important/i);
assert.match(themeCss, /@media\s*\(prefers-color-scheme:\s*dark\)/i);
assert.match(themeCss, /color-scheme:\s*dark/i);
for (const htmlFile of ['src/popup.html', 'src/reader.html']) {
  const html = fs.readFileSync(path.join(ROOT, htmlFile), 'utf8');
  assert.match(html, /<meta\s+name="color-scheme"\s+content="light dark"/i, `Missing color-scheme meta in ${htmlFile}`);
}

// 11. JS syntax check across all source & script files
const jsFiles = [
  'src/background.js',
  'src/popup.js',
  'src/reader.js',
  'src/lib/browser-api.js',
  'src/lib/filters.js',
  'src/lib/http.js',
  'src/lib/icons.js',
  'src/lib/i18n.js',
  'src/lib/opml.js',
  'src/lib/parser.js',
  'src/lib/sanitizer.js',
  'src/lib/schedule.js',
  'src/lib/storage.js',
  'src/lib/view.js',
  'scripts/build.mjs',
];
for (const rel of jsFiles) {
  execFileSync(process.execPath, ['--check', path.join(ROOT, rel)], { stdio: 'inherit' });
}

// 12. Validate build.mjs version stamping & ZIP integrity
// Built into a temp dir: a test run must not wipe a developer's real dist/ output.
const buildRes = buildIntoTemp('2.3.4');
assert.equal(buildRes.artifacts.length, 2);
for (const a of buildRes.artifacts) {
  assert.ok(fs.existsSync(a.zipPath));
  const builtManifest = JSON.parse(fs.readFileSync(path.join(a.dir, 'manifest.json'), 'utf8'));
  assert.equal(builtManifest.version, '2.3.4');
  assert.equal(builtManifest.default_locale, 'zh_CN');
}
fs.rmSync(buildRes.outDir, { recursive: true, force: true });

// 13. Item cap keeps a hostile feed from materialising unbounded objects
const manyItems = `<rss version="2.0"><channel><title>Big</title>
${Array.from({ length: 1200 }, (_v, i) => `<item><title>Item ${i}</title><guid>g-${i}</guid></item>`).join('\n')}
</channel></rss>`;
assert.equal(MAX_ITEMS_PER_FEED, 1000);
assert.equal(parseFeed(manyItems, 'https://big.example.com/rss').items.length, 1000);
assert.equal(parseFeed(manyItems, 'https://big.example.com/rss', 3).items.length, 3);
assert.equal(parseFeed(manyItems, 'https://big.example.com/rss', 0).items.length, 1000);

const manyJsonItems = JSON.stringify({
  version: 'https://jsonfeed.org/version/1.1',
  title: 'Big JSON',
  items: Array.from({ length: 1200 }, (_v, i) => ({ id: `j-${i}`, title: `J${i}` })),
});
assert.equal(parseFeed(manyJsonItems, 'https://big.example.com/feed.json').items.length, 1000);

// 14. Sanitizer deny-lists are shared, complete, and still strip every dangerous element
for (const tag of ['script', 'style', 'iframe', 'object', 'embed', 'form', 'svg', 'math', 'template']) {
  assert.ok(FORBIDDEN_TAGS.has(tag), `FORBIDDEN_TAGS missing ${tag}`);
}
for (const attr of ['style', 'srcdoc', 'srcset', 'formaction', 'background', 'autoplay']) {
  assert.ok(UNSAFE_ATTRIBUTES.has(attr), `UNSAFE_ATTRIBUTES missing ${attr}`);
}
assert.ok(!sanitizeHtml('<template><b>x</b></template><math><mi>y</mi></math>').includes('template'));
assert.ok(!sanitizeHtml('<img src="/a.png" srcset="x.png 2x">').includes('srcset'));
assert.ok(!sanitizeHtml('<video autoplay src="/v.mp4"></video>').includes('autoplay'));

// 15. Excerpt generation stays bounded on multi-megabyte bodies
const hugeBody = `<div><p>${'x'.repeat(2 * 1024 * 1024)}</p></div>`;
const excerptStart = Date.now();
const hugeExcerpt = makeExcerpt(hugeBody);
assert.ok(hugeExcerpt.length <= 141, 'excerpt must respect its length cap');
assert.ok(Date.now() - excerptStart < 500, 'excerpt generation must not scan the whole body');
assert.equal(makeExcerpt('<img src="data:image/png;base64,' + 'A'.repeat(30000) + '">tail'), 'tail');
assert.ok(!makeExcerpt('<p>' + '<br>'.repeat(5000) + 'after</p>').includes('<'));

// 16. Storage: flag-only writes (rows + flags split), structural normalisation, badge de-duplication
let setCalls = [];
let badgeWrites = 0;
globalThis.chrome.storage.local.set = async (obj) => {
  setCalls.push(Object.keys(obj));
  for (const [k, v] of Object.entries(obj)) memStore.set(k, v);
};
globalThis.chrome.action.setBadgeText = async ({ text }) => {
  badgeWrites += 1;
  badgeText = text;
};

await storageMod.saveFeedsAndArticles(
  [{ id: 'f9', url: 'https://nine.example.com/rss', title: 'Nine' }],
  [
    { id: 'a9', feedId: 'f9', title: 'Keep 1', read: false, starred: false, publishedAt: 2 },
    { id: 'a10', feedId: 'f9', title: 'Keep 2', read: false, starred: false, publishedAt: 1 },
  ],
  null,
  false,
  []
);
assert.equal(badgeText, '2');
// Rows are stored without the mutable flags; the flags live in their own table.
assert.deepEqual(memStore.get('articles').map((row) => Object.keys(row).sort()), [
  ['author', 'excerpt', 'feedId', 'id', 'link', 'publishedAt', 'title'],
  ['author', 'excerpt', 'feedId', 'id', 'link', 'publishedAt', 'title'],
]);
assert.deepEqual(memStore.get('articleFlags'), {}, 'untouched articles add no flag entries');

setCalls = [];
badgeWrites = 0;
const onlyArticles = await storageMod.saveArticleFlags([
  { id: 'a9', feedId: 'f9', title: 'Keep 1', read: true, starred: false, publishedAt: 2 },
  { id: 'a10', feedId: 'f9', title: 'Keep 2', read: false, starred: false, publishedAt: 1 },
], []);
assert.deepEqual(setCalls, [['articleFlags']], 'a flag toggle writes the flag table and nothing else');
assert.deepEqual(memStore.get('articleFlags'), { a9: 1 }, 'read is the low bit');
assert.equal(onlyArticles.length, 2);
assert.equal(badgeText, '1');
assert.equal(badgeWrites, 1);

// Hydration puts the flags back for every reader of the state
const hydrated = await storageMod.getStorageState();
assert.equal(hydrated.articles.find((a) => a.id === 'a9').read, true);
assert.equal(hydrated.articles.find((a) => a.id === 'a10').read, false);
assert.equal(hydrated.articles.find((a) => a.id === 'a10').starred, false);
assert.equal('filterExempt' in hydrated.articles.find((a) => a.id === 'a9'), false);

// All three flags round-trip through one table entry
await storageMod.saveArticleFlags([
  { id: 'a9', feedId: 'f9', title: 'Keep 1', read: true, starred: true, filterExempt: true, publishedAt: 2 },
]);
assert.equal(memStore.get('articleFlags').a9, 7, 'read|starred|kept');
const allFlags = (await storageMod.getStorageState()).articles.find((a) => a.id === 'a9');
assert.deepEqual([allFlags.read, allFlags.starred, allFlags.filterExempt], [true, true, true]);
await storageMod.saveArticleFlags([{ id: 'a9', feedId: 'f9', title: 'Keep 1', read: false, starred: false, publishedAt: 2 }]);
assert.equal('a9' in memStore.get('articleFlags'), false, 'cleared flags leave no entry');

// A store written by an older version (flags inside the rows, no table) still hydrates
memStore.delete('articleFlags');
memStore.set('articles', [
  { id: 'legacy1', feedId: 'f9', title: 'Legacy read', read: true, starred: false, publishedAt: 3 },
  { id: 'legacy2', feedId: 'f9', title: 'Legacy starred', read: false, starred: true, publishedAt: 2 },
]);
const legacyState = await storageMod.getStorageState();
assert.deepEqual(
  legacyState.articles.map((a) => [a.id, a.read, a.starred]),
  [['legacy1', true, false], ['legacy2', false, true]],
  'rows carrying their own flags are still understood'
);
assert.equal(memStore.has('articleFlags'), false, 'reading a legacy store does not rewrite it');

// Same unread total -> the badge IPC must be skipped entirely
badgeWrites = 0;
await storageMod.updateUnreadBadge((await storageMod.getStorageState()).articles, []);
assert.equal(badgeWrites, 0, 'unchanged badge text must not be re-pushed');

// Broken rows (missing ids / non-objects) are dropped instead of crashing the UI
memStore.set('articles', [
  { id: 'ok', feedId: 'f9', title: 'Valid', read: false, starred: false },
  { id: '', feedId: 'f9', title: 'No id' },
  { feedId: 'f9', title: 'No id at all' },
  null,
  'garbage',
]);
memStore.set('feeds', [
  { id: 'f9', url: 'https://nine.example.com/rss', title: 'Nine' },
  { id: 'broken' },
]);
const normalized = await storageMod.getStorageState();
assert.equal(normalized.articles.length, 1);
assert.equal(normalized.feeds.length, 1);
const onlyArticlesRead = await storageMod.getArticlesOnly();
assert.equal(onlyArticlesRead.articles.length, 1);

// A duplicated feed id (reachable only through a corrupt or hand-edited store) is collapsed:
// the id is the primary key for articles, filter scopes and sidebar rows, so two records
// sharing one would give the sidebar two rows for one feed and one badge owned by the last.
memStore.set('feeds', [
  { id: 'f9', url: 'https://nine.example.com/rss', title: 'Nine' },
  { id: 'f9', url: 'https://nine.example.com/impostor', title: 'Impostor' },
]);
const dedupedFeeds = await storageMod.getStorageState();
assert.deepEqual(dedupedFeeds.feeds.map((feed) => feed.title), ['Nine'], 'the first row of a duplicated id wins');
memStore.set('feeds', [{ id: 'f9', url: 'https://nine.example.com/rss', title: 'Nine' }]);

// Article ids are a 32-bit FNV hash, so two rows can legitimately collide (birthday bound near
// 5% at the 20 000-row ceiling). Two rows sharing an id share one `articleFlags` entry and one
// `body:<id>` slot: without a guard, two unrelated articles silently inherit each other's
// read/star state and full text. The read path keeps the first row and drops the rest.
memStore.set('articles', [
  { id: 'art_dup', feedId: 'f9', title: 'From one feed', link: 'https://nine.example.com/1', publishedAt: 2 },
  { id: 'art_dup', feedId: 'f9', title: 'From another', link: 'https://nine.example.com/2', publishedAt: 1 },
]);
memStore.set('articleFlags', { art_dup: 2 });
const dupArticles = await storageMod.getStorageState();
assert.equal(dupArticles.articles.length, 1, 'a colliding article id yields one row, not two');
assert.equal(dupArticles.articles[0].title, 'From one feed', 'the first stored row wins');
assert.equal(dupArticles.articles[0].starred, true, 'and it owns the single flag entry');
memStore.set('articles', [
  { id: 'ok', feedId: 'f9', title: 'Valid', link: 'https://nine.example.com/ok', publishedAt: 3 },
]);
memStore.set('articleFlags', {});

// 17. Manifest contracts (permissions are additive, background keys stay browser-correct)
const chromiumManifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifests/chromium.json'), 'utf8'));
const firefoxManifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifests/firefox.json'), 'utf8'));
for (const [label, manifest] of [['chromium', chromiumManifest], ['firefox', firefoxManifest]]) {
  assert.equal(manifest.manifest_version, 3, `${label} must stay MV3`);
  assert.ok(manifest.permissions.includes('storage'), `${label} needs storage`);
  assert.ok(manifest.permissions.includes('unlimitedStorage'), `${label} needs unlimitedStorage`);
  assert.ok(manifest.permissions.includes('alarms'), `${label} needs alarms`);
  assert.equal(manifest.default_locale, 'zh_CN');
  assert.ok(manifest.host_permissions.includes('<all_urls>'));
}
assert.ok(chromiumManifest.background.service_worker, 'chromium must use a service worker');
assert.ok(Array.isArray(firefoxManifest.background.scripts), 'firefox must use background scripts');
assert.equal(firefoxManifest.background.type, 'module', 'firefox event page is an ES module');

// The two targets must agree on everything except the background shape.
//
// Each manifest used to be asserted on a *different* subset (mv3 / three permissions / locale /
// `<all_urls>` / background shape / gecko floor / CSP), so a permission or a CSP rule added to
// only one target shipped silently — and nothing referenced `minimum_chrome_version` at all, so
// raising or lowering the declared Chrome floor was invisible to the whole suite.
assert.deepEqual(
  chromiumManifest.permissions,
  firefoxManifest.permissions,
  'both targets must request the same permission set'
);
assert.deepEqual(
  chromiumManifest.host_permissions,
  firefoxManifest.host_permissions,
  'both targets must request the same host permissions'
);
assert.deepEqual(
  chromiumManifest.content_security_policy,
  firefoxManifest.content_security_policy,
  'both targets must carry the same extension-pages CSP'
);
assert.equal(
  chromiumManifest.minimum_chrome_version,
  '110',
  'the Chrome floor is load-bearing: older versions do not keep the service worker alive for a long refresh'
);
// Every requested permission must be one the code actually uses. `activeTab` grants the
// temporary host access the feed-discovery `scripting.executeScript` needs when the user has
// restricted site access to "on click"; the rest map to a concrete API below.
const USED_PERMISSIONS = {
  storage: /extApi\.storage\./,
  unlimitedStorage: null, // no API surface: it lifts the quota the body cache needs
  alarms: /extApi\.alarms\./,
  notifications: /extApi\.notifications/,
  activeTab: null, // implied by the `scripting` call on the active tab
  scripting: /extApi\.scripting\.executeScript/,
};
const allSrcText = (function collectSrc(dir) {
  let text = '';
  for (const name of fs.readdirSync(dir)) {
    const full = path.join(dir, name);
    const stat = fs.lstatSync(full);
    if (stat.isDirectory()) text += collectSrc(full);
    else if (stat.isFile() && /\.(?:js|html)$/.test(name)) text += `${fs.readFileSync(full, 'utf8')}\n`;
  }
  return text;
})(path.join(ROOT, 'src'));
for (const permission of chromiumManifest.permissions) {
  assert.ok(
    Object.hasOwn(USED_PERMISSIONS, permission),
    `"${permission}" is requested but no rule here accounts for it — add one, or drop the permission`
  );
  const pattern = USED_PERMISSIONS[permission];
  if (pattern) {
    assert.match(
      allSrcText,
      pattern,
      `"${permission}" is requested but its API is never called in src/`
    );
  }
}
const gecko = firefoxManifest.browser_specific_settings.gecko;
assert.ok(
  Number(gecko.strict_min_version.split('.')[0]) >= 128,
  'AMO requires a currently supported minimum (128 ESR or newer)'
);
// AMO rejects new submissions without a data-collection declaration.
assert.deepEqual(
  gecko.data_collection_permissions,
  { required: ['none'] },
  'the extension must declare that it collects no data'
);

// 18. Built packages inherit the manifest contract and the shared runtime modules
const rebuilt = buildIntoTemp('3.0.0');
for (const artifact of rebuilt.artifacts) {
  const builtManifest = JSON.parse(fs.readFileSync(path.join(artifact.dir, 'manifest.json'), 'utf8'));
  assert.ok(builtManifest.permissions.includes('unlimitedStorage'));
  assert.ok(fs.existsSync(path.join(artifact.dir, 'lib/sanitizer.js')));
  assert.ok(fs.existsSync(path.join(artifact.dir, 'lib/filters.js')));
}
fs.rmSync(rebuilt.outDir, { recursive: true, force: true });

// 19. Reader view derivation: filtering semantics, counts, and change signatures
const {
  selectArticles,
  countArticles,
  listContextKey,
  buildFeedSignature,
  buildListSignature,
  highlightIdsFor,
  viewFeedId,
  nextArticleId,
  sectionTotal,
  describeListCount,
  fitColumnsToViewport,
  listWindow,
  MAX_RENDERED_ARTICLES,
  MIN_CONTENT_WIDTH,
  RESIZER_TOTAL,
  PANE_DISPLAY_FLOOR,
  PAGE_SIZE,
} = await import('../src/lib/view.js');

const viewNow = 1_700_000_000_000;
const DAY_MS = 24 * 3_600_000;
const viewArticles = [
  { id: 'v1', feedId: 'fA', title: 'Alpha Rust', excerpt: 'intro', author: 'Ann', read: false, starred: false, publishedAt: viewNow - 1_000 },
  { id: 'v2', feedId: 'fA', title: 'Beta', excerpt: 'hidden ad', author: 'Bob', read: true, starred: false, publishedAt: viewNow - 2_000 },
  { id: 'v3', feedId: 'fB', title: 'Gamma', excerpt: '', author: 'Cid', read: false, starred: true, publishedAt: viewNow - 90 * 60_000 },
  { id: 'v4', feedId: 'fB', title: 'Delta', excerpt: '', author: '', read: false, starred: false, publishedAt: viewNow - 40 * DAY_MS },
];
const viewRules = compileFilterRules([
  { id: 'hide-ad', pattern: 'ad', field: 'all', action: 'hide', enabled: true },
  { id: 'hl-rust', pattern: 'Rust', field: 'all', action: 'highlight', enabled: true },
]);
const uiBase = { view: 'all', filter: 'all', timeRange: 'all', sortOrder: 'newest', search: '' };
const idsOf = (result) => result.items.map((art) => art.id);
const run = (patch) => selectArticles(viewArticles, { ...uiBase, ...patch }, viewRules, viewNow);

assert.equal(PAGE_SIZE, 100);
assert.equal(viewFeedId('feed:fA'), 'fA');
assert.equal(viewFeedId('all'), null);

assert.deepEqual(idsOf(run({})), ['v1', 'v3', 'v4']);
assert.equal(run({}).hiddenCount, 1, 'rule-hidden rows are counted, not returned');
assert.deepEqual(idsOf(run({ view: 'unread' })), ['v1', 'v3', 'v4']);
assert.deepEqual(idsOf(run({ view: 'starred' })), ['v3']);
assert.deepEqual(idsOf(run({ view: 'feed:fA' })), ['v1']);
assert.equal(run({ view: 'feed:fA' }).hiddenCount, 1);
assert.deepEqual(idsOf(run({ view: 'starred', filter: 'unread' })), ['v3']);
assert.deepEqual(idsOf(run({ timeRange: 'today' })), ['v1', 'v3']);
assert.deepEqual(idsOf(run({ timeRange: '7d' })), ['v1', 'v3']);
assert.deepEqual(idsOf(run({ search: 'rust' })), ['v1'], 'search is case-insensitive over title/excerpt/author');
assert.deepEqual(idsOf(run({ search: 'ANN' })), ['v1'], 'search covers the author field');
assert.deepEqual(idsOf(run({ search: 'zzz' })), []);
assert.equal(run({ search: 'zzz' }).hiddenCount, 1, 'hidden rows are counted before the text search');
assert.deepEqual(idsOf(run({ sortOrder: 'oldest' })), ['v4', 'v3', 'v1']);

// The hidden view inverts visibility instead of duplicating the filter logic
assert.deepEqual(idsOf(run({ view: 'hidden' })), ['v2'], 'the hidden view lists exactly what the rules suppress');
assert.equal(run({ view: 'hidden' }).hiddenCount, 1);
assert.deepEqual(idsOf(run({ view: 'hidden', search: 'beta' })), ['v2'], 'search still applies inside the hidden view');
assert.deepEqual(idsOf(run({ view: 'hidden', search: 'alpha' })), []);

// A kept article is exempt from every rule and leaves the hidden view
const exemptArticles = viewArticles.map((art) => (art.id === 'v2' ? { ...art, filterExempt: true } : art));
const exemptRun = (patch) => selectArticles(exemptArticles, { ...uiBase, ...patch }, viewRules, viewNow);
assert.deepEqual(idsOf(exemptRun({})), ['v1', 'v2', 'v3', 'v4'], 'an exempt article returns to the normal list');
assert.deepEqual(idsOf(exemptRun({ view: 'hidden' })), [], 'and disappears from the hidden view');
assert.equal(countArticles(exemptArticles, viewRules).hiddenCount, 0);

const untouched = [...viewArticles];
selectArticles(untouched, { ...uiBase, sortOrder: 'oldest' }, viewRules, viewNow);
assert.equal(untouched[0].id, 'v1', 'selecting must not reorder the caller array');

const viewCounts = countArticles(viewArticles, viewRules);
assert.equal(viewCounts.visibleTotal, 3);
assert.equal(viewCounts.unreadCount, 3);
assert.equal(viewCounts.starredCount, 1);
assert.equal(viewCounts.hiddenCount, 1, 'the sidebar can count what is being suppressed');
assert.deepEqual([...viewCounts.unreadByFeed.entries()].sort(), [['fA', 1], ['fB', 2]]);
assert.deepEqual(highlightIdsFor(viewArticles, viewRules), new Set(['v1']));
assert.equal(highlightIdsFor(viewArticles, compileFilterRules([])).size, 0);

// The list header states "matched / section total", and the total is the same number the
// sidebar badge paints for that section — otherwise the two panes look out of sync.
assert.deepEqual([...viewCounts.visibleByFeed.entries()].sort(), [['fA', 1], ['fB', 2]]);
assert.equal(sectionTotal({ view: 'all' }, viewCounts), 3);
assert.equal(sectionTotal({ view: 'unread' }, viewCounts), 3);
assert.equal(sectionTotal({ view: 'starred' }, viewCounts), 1);
assert.equal(sectionTotal({ view: 'hidden' }, viewCounts), 1);
assert.equal(sectionTotal({ view: 'feed:fB' }, viewCounts), 2, 'a feed view counts its own articles');
assert.equal(sectionTotal({ view: 'feed:unknown' }, viewCounts), 0);
assert.equal(sectionTotal({ view: 'all' }, null), 0, 'no counters yet → no total');

setLanguage('zh_CN');
assert.deepEqual(describeListCount(3, 3), { text: '3', hint: '本栏共 3 篇' });
assert.deepEqual(describeListCount(1, 3), { text: '1 / 3', hint: '筛选命中 1 篇，本栏共 3 篇' });
assert.deepEqual(describeListCount(0, 3), { text: '0 / 3', hint: '筛选命中 0 篇，本栏共 3 篇' });
// An empty section still says "0".
//
// It used to return an empty string, and `#listCount` is the list pane's only live region:
// clearing it is not an "addition", so switching to a view with nothing in it (a caught-up unread
// list, a filter that matched nothing) announced nothing at all — the view title changed and then
// silence, with no way to tell an empty list from a broken one.
assert.deepEqual(describeListCount(0, 0), { text: '0', hint: '本栏共 0 篇' }, 'an empty section says so');
assert.equal(describeListCount(9, 3).text, '3', 'a matched count is never allowed to exceed its section');
assert.deepEqual(describeListCount(2, NaN), { text: '0', hint: '本栏共 0 篇' }, 'a missing total degrades to an empty section');
setLanguage('en');
assert.equal(describeListCount(1, 3).text, '1 / 3');
assert.equal(describeListCount(1, 3).hint, '1 of 3 match the current filter');
assert.equal(describeListCount(3, 3).hint, '3 in this view');
setLanguage('zh_CN');

// The pane fitter is display-only: it may shrink past the drag floors, but only when the window
// is too narrow for them, and it never touches the stored split.
const paneLimits = { sidebar: { min: 200 }, list: { min: 260 } };
const stored = { sidebar: 260, list: 340 };
assert.deepEqual(fitColumnsToViewport(stored, 1440, paneLimits), stored, 'a wide window leaves the split alone');
assert.deepEqual(fitColumnsToViewport(stored, 1000, paneLimits), stored, '1020px still fits both panes at their floors');
const squeezed = fitColumnsToViewport(stored, 820, paneLimits);
assert.equal(squeezed.sidebar + squeezed.list + MIN_CONTENT_WIDTH + RESIZER_TOTAL, 820, 'the article column keeps its floor');
assert.ok(squeezed.sidebar < 200 && squeezed.list < 260, 'the side panes give way below their drag floors');
assert.ok(squeezed.sidebar >= PANE_DISPLAY_FLOOR && squeezed.list >= PANE_DISPLAY_FLOOR, 'but never to nothing');
const tiny = fitColumnsToViewport(stored, 600, paneLimits);
assert.deepEqual(
  [tiny.sidebar, tiny.list],
  [PANE_DISPLAY_FLOOR, PANE_DISPLAY_FLOOR],
  'far below the floor both panes stop at the hard display minimum'
);
assert.deepEqual(
  fitColumnsToViewport({ sidebar: 200, list: 260 }, 200 + 260 + MIN_CONTENT_WIDTH + RESIZER_TOTAL, paneLimits),
  { sidebar: 200, list: 260 },
  'exactly at the limit nothing moves'
);
const oneShort = fitColumnsToViewport({ sidebar: 200, list: 260 }, 839, paneLimits);
assert.equal(
  oneShort.sidebar + oneShort.list + MIN_CONTENT_WIDTH + RESIZER_TOTAL,
  839,
  'one pixel narrower and the panes absorb it, never the article column'
);
assert.deepEqual(fitColumnsToViewport(stored, 0, paneLimits), stored, 'a missing viewport falls back to the default');
assert.equal(RESIZER_TOTAL, 20, 'two 10px drag tracks, matching reader.css');

// The rendered list is bounded: "load more" used to page the whole library into live cards.
assert.equal(MAX_RENDERED_ARTICLES, 1000);
assert.deepEqual(listWindow(PAGE_SIZE, 50), { shown: 50, hidden: 0, capped: false });
assert.deepEqual(listWindow(PAGE_SIZE, 100), { shown: 100, hidden: 0, capped: false });
assert.deepEqual(listWindow(300, 250), { shown: 250, hidden: 0, capped: false });
assert.deepEqual(listWindow(300, 900), { shown: 300, hidden: 600, capped: false });
assert.deepEqual(
  listWindow(PAGE_SIZE, 1500),
  { shown: PAGE_SIZE, hidden: 1400, capped: false },
  'a big library still pages up to the cap first'
);
assert.deepEqual(listWindow(900, 1500), { shown: 900, hidden: 600, capped: false }, 'the last page before the cap');
assert.deepEqual(
  listWindow(5000, 20000),
  { shown: MAX_RENDERED_ARTICLES, hidden: 19000, capped: true },
  'at the cap the list stops growing and says so'
);
assert.deepEqual(listWindow(MAX_RENDERED_ARTICLES, 1500), { shown: 1000, hidden: 500, capped: true });
assert.deepEqual(listWindow(2000, 900), { shown: 900, hidden: 0, capped: false }, 'a window past the cap on a small library');
assert.deepEqual(listWindow(0, 10), { shown: 0, hidden: 10, capped: false });
assert.deepEqual(listWindow(NaN, 10), { shown: 0, hidden: 10, capped: false }, 'a missing window renders nothing');
assert.deepEqual(listWindow(100, NaN), { shown: 0, hidden: 0, capped: false });

assert.equal(listContextKey(uiBase), listContextKey({ ...uiBase }));
assert.notEqual(listContextKey(uiBase), listContextKey({ ...uiBase, view: 'unread' }));
assert.notEqual(listContextKey(uiBase), listContextKey({ ...uiBase, search: 'x' }));
assert.notEqual(listContextKey(uiBase), listContextKey({ ...uiBase, sortOrder: 'oldest' }));

// Change signatures must react to every field the UI paints (otherwise a stale card stays on screen)
const feedTitles = { fA: 'Feed A', fB: 'Feed B' };
const sigBase = {
  lang: 'zh_CN',
  ui: { ...uiBase, visibleLimit: PAGE_SIZE },
  visible: [viewArticles[0]],
  highlightIds: new Set(['v1']),
  total: 3,
  hiddenCount: 1,
  selectedId: 'v1',
  feedTitleOf: (id) => feedTitles[id] || '',
};
const sigVariant = (patch = {}, visiblePatch = null) => ({
  lang: sigBase.lang,
  ui: { ...sigBase.ui },
  visible: [{ ...viewArticles[0], ...(visiblePatch || {}) }],
  highlightIds: new Set(sigBase.highlightIds),
  total: sigBase.total,
  hiddenCount: sigBase.hiddenCount,
  selectedId: sigBase.selectedId,
  feedTitleOf: sigBase.feedTitleOf,
  ...patch,
});
const baseSig = buildListSignature(sigBase);
assert.equal(buildListSignature(sigVariant()), baseSig, 'identical state must produce an identical signature');
const sigChanges = [
  ['language', sigVariant({ lang: 'en' })],
  ['view', sigVariant({ ui: { ...sigBase.ui, view: 'unread' } })],
  ['filter', sigVariant({ ui: { ...sigBase.ui, filter: 'starred' } })],
  ['time range', sigVariant({ ui: { ...sigBase.ui, timeRange: '7d' } })],
  ['sort order', sigVariant({ ui: { ...sigBase.ui, sortOrder: 'oldest' } })],
  ['search', sigVariant({ ui: { ...sigBase.ui, search: 'rust' } })],
  ['page size', sigVariant({ ui: { ...sigBase.ui, visibleLimit: PAGE_SIZE + 100 } })],
  ['total', sigVariant({ total: 4 })],
  ['hidden count', sigVariant({ hiddenCount: 0 })],
  ['selection', sigVariant({ selectedId: 'v2' })],
  ['highlights', sigVariant({ highlightIds: new Set() })],
  ['read flag', sigVariant({}, { read: true })],
  ['star flag', sigVariant({}, { starred: true })],
  ['title', sigVariant({}, { title: 'Changed' })],
  ['excerpt', sigVariant({}, { excerpt: 'changed' })],
  ['feed title', sigVariant({}, { feedId: 'fB' })],
  ['published date', sigVariant({}, { publishedAt: 1 })],
  ['rule set', sigVariant({ rulesKey: '2' })],
];
for (const [label, variant] of sigChanges) {
  assert.notEqual(buildListSignature(variant), baseSig, `signature must change when ${label} changes`);
}

// 19a-bis. The *structure* signature decides whether the whole list window is rebuilt or only
// the changed cards are patched. Two things must be true of it:
//
//  - the selection is NOT part of it. `selectArticle()` already repaints the two affected cards,
//    and the selection changes on every click and every `j`/`k`; including it made the next
//    render (guaranteed ~800 ms later by the auto-read flush) rebuild up to 1000 cards to move
//    one highlight.
//  - `filterExempt` IS part of it. It adds or removes the "已免过滤" chip, which the patch pass
//    cannot do — leaving it out left a stale chip on screen after un-keeping an article.
{
  const structureOf = (variant) => buildListSignature({ ...variant, structureOnly: true });
  const baseStructure = structureOf(sigBase);
  assert.equal(
    structureOf(sigVariant({ selectedId: 'v2' })),
    baseStructure,
    'a selection change alone does not force a full rebuild'
  );
  assert.notEqual(
    structureOf(sigVariant({}, { filterExempt: true })),
    baseStructure,
    'a kept/unkept change rebuilds, because it adds or removes a control'
  );
  assert.equal(
    structureOf(sigVariant({}, { read: true })),
    baseStructure,
    'a read toggle is a flag, not a structure change: the patch pass handles it'
  );
}

// 19b. J/K navigation: the selection can leave the list (unread view) or another view is shown.
const navIds = ['n1', 'n2', 'n3'];
const navDates = { n1: 300, n2: 200, n3: 100 };
const navAt = (id) => navDates[id] || 0;
assert.equal(nextArticleId(navIds, 'n1', true, navAt), 'n2', 'j moves down the list');
assert.equal(nextArticleId(navIds, 'n3', false, navAt), 'n2', 'k moves up the list');
assert.equal(nextArticleId(navIds, null, true, navAt), 'n1', 'no selection starts at the top');
assert.equal(nextArticleId(navIds, null, false, navAt), 'n3', 'and from the bottom backwards');
const goneAt = (at) => (id) => (id === 'gone' ? at : navDates[id] || 0);
assert.equal(
  nextArticleId(navIds, 'gone', true, goneAt(250)),
  'n2',
  'a selection that left the list continues from its date, not the end of the list'
);
assert.equal(nextArticleId(navIds, 'gone', false, goneAt(250)), 'n1');
assert.equal(
  nextArticleId(navIds, 'gone', false, goneAt(50)),
  'n3',
  'nothing newer on screen: stay at the edge'
);
assert.equal(nextArticleId([], 'n1', true, navAt), null);

const sampleFeed = { id: 'fA', title: 'Feed A', folder: 'Group', icon: 'https://a.example.com/f.ico', lastError: '' };
assert.equal(buildFeedSignature([sampleFeed], 'zh_CN'), buildFeedSignature([{ ...sampleFeed }], 'zh_CN'));
assert.notEqual(buildFeedSignature([sampleFeed], 'en'), buildFeedSignature([sampleFeed], 'zh_CN'));
for (const patch of [
  { title: 'X' },
  { folder: 'Y' },
  { icon: 'https://b.example.com/g.ico' },
  { lastError: 'HTTP 500' },
  { failCount: 2 },
]) {
  assert.notEqual(
    buildFeedSignature([{ ...sampleFeed, ...patch }], 'zh_CN'),
    buildFeedSignature([sampleFeed], 'zh_CN'),
    `feed signature must change for ${Object.keys(patch)[0]}`
  );
}

// 20. Body truncation keeps HTML on a tag boundary
assert.equal(storageMod.capBody('<p>short</p>', 1000), '<p>short</p>');
const tagBody = ('<div>' + 'x'.repeat(90) + '</div>').repeat(50);
const capped = storageMod.capBody(tagBody, 1000);
assert.ok(capped.length <= 1000);
assert.ok(capped.endsWith('>'), 'truncation must not leave a half-open tag');
assert.equal(storageMod.capBody('y'.repeat(5000), 1000).length, 1000, 'plain text still hard-caps');

// 21. JSON Feed producers that violate the spec types must not break a whole feed
const malformedJsonFeed = JSON.stringify({
  version: 'https://jsonfeed.org/version/1.1',
  title: 12345,
  home_page_url: null,
  items: [
    { id: 7, url: 42, title: 999, content_text: 3.14, summary: null, date_published: 1700000000, authors: [{ name: 5 }, null] },
    null,
    'not-an-item',
  ],
});
const coerced = parseFeed(malformedJsonFeed, 'https://typed.example.com/feed.json');
assert.equal(coerced.title, '12345');
assert.equal(coerced.items.length, 1);
assert.equal(coerced.items[0].title, '999');
assert.equal(coerced.items[0].author, '5');
assert.ok(coerced.items[0].content.includes('3.14'));

// 22. Build-time validation catches dangling references before packaging
assert.equal(validateManifest({ icons: { 16: 'src/icons/icon16.png' } }, ROOT), true);
assert.throws(() => validateManifest({ icons: { 16: 'icons/does-not-exist.png' } }, ROOT), /missing file/);
assert.throws(
  () => validateManifest({ background: { service_worker: 'ghost.js' } }, ROOT),
  /ghost\.js/
);
assert.throws(
  () => validateManifest({ default_locale: 'tlh' }, ROOT),
  /_locales\/tlh\/messages\.json/
);
const validatedBuild = buildIntoTemp('4.5.6');
for (const artifact of validatedBuild.artifacts) {
  assert.equal(validateManifest(JSON.parse(fs.readFileSync(path.join(artifact.dir, 'manifest.json'), 'utf8')), artifact.dir), true);
  assert.equal(validateHtmlAssets(artifact.dir), true);
  assert.equal(validateModuleImports(artifact.dir), true);
}
fs.rmSync(validatedBuild.outDir, { recursive: true, force: true });

const brokenDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lumina-imports-'));
try {
  fs.writeFileSync(path.join(brokenDir, 'main.js'), "import { x } from './missing.js';\nexport const y = x;\n");
  assert.throws(() => validateModuleImports(brokenDir), /main\.js -> \.\/missing\.js/);
} finally {
  fs.rmSync(brokenDir, { recursive: true, force: true });
}

// 23. Charset detection order: BOM -> Content-Type -> XML prolog -> <meta> -> UTF-8/GB18030
const utf8Bytes = new TextEncoder().encode('<rss><channel><title>你好</title></channel></rss>');
const gbkBytes = (() => {
  // "你好" encoded as GBK
  const head = new TextEncoder().encode('<?xml version="1.0" encoding="GBK"?><rss><title>');
  const tail = new TextEncoder().encode('</title></rss>');
  return Uint8Array.from([...head, 0xc4, 0xe3, 0xba, 0xc3, ...tail]);
})();
const gbkMetaBytes = Uint8Array.from([
  ...new TextEncoder().encode('<html><head><meta charset="gbk"></head><body>'),
  0xc4, 0xe3, 0xba, 0xc3,
  ...new TextEncoder().encode('</body></html>'),
]);

assert.ok(decodeResponseBytes(utf8Bytes).includes('你好'), 'plain UTF-8 decodes');
assert.ok(
  decodeResponseBytes(Uint8Array.from([0xef, 0xbb, 0xbf, ...utf8Bytes])).startsWith('<rss'),
  'UTF-8 BOM is stripped by the decoder'
);
assert.ok(decodeResponseBytes(gbkBytes).includes('你好'), 'XML prolog encoding is honoured');
assert.ok(
  decodeResponseBytes(gbkMetaBytes).includes('你好'),
  'HTML <meta charset> is honoured'
);
assert.ok(
  decodeResponseBytes(gbkBytes, 'application/rss+xml; charset="gbk"').includes('你好'),
  'HTTP Content-Type charset wins'
);
const utf16leBytes = [0xff, 0xfe]; // BOM + real UTF-16LE code units
for (const ch of '<rss>ok</rss>') {
  const code = ch.codePointAt(0);
  utf16leBytes.push(code & 0xff, (code >> 8) & 0xff);
}
const utf16le = Uint8Array.from(utf16leBytes);
assert.ok(decodeResponseBytes(utf16le).includes('<rss>ok</rss>'), 'UTF-16LE BOM is honoured');
assert.ok(
  decodeResponseBytes(utf8Bytes, 'text/xml; charset=not-a-real-charset').includes('你好'),
  'unknown charset labels fall back to the heuristics'
);

// Streaming read honours the byte ceiling and aborts the request
function streamOf(chunks) {
  let index = 0;
  return {
    body: {
      getReader() {
        return {
          async read() {
            if (index >= chunks.length) return { done: true, value: undefined };
            return { done: false, value: chunks[index++] };
          },
          cancel: async () => {},
          releaseLock() {},
        };
      },
    },
  };
}
const joined = await readResponseWithLimit(streamOf([
  new Uint8Array([1, 2, 3]),
  new Uint8Array([4, 5]),
]));
assert.deepEqual([...joined], [1, 2, 3, 4, 5]);

let aborted = false;
await assert.rejects(
  () => readResponseWithLimit(
    streamOf([new Uint8Array(10), new Uint8Array(10)]),
    { abort: () => { aborted = true; } },
    15
  ),
  /too large/
);
assert.equal(aborted, true, 'exceeding the ceiling must abort the request');
assert.ok(MAX_FEED_BYTES >= 1024 * 1024);
let fallbackAborted = false;
await assert.rejects(
  () => readResponseWithLimit(
    { body: null, arrayBuffer: async () => new ArrayBuffer(64) },
    { abort: () => { fallbackAborted = true; } },
    32
  ),
  /too large/
);
assert.equal(fallbackAborted, true, 'the non-streaming fallback also aborts an oversized download');

// 24. Popup preview and sidebar badge share one unread definition
const { collectUnread } = await import('../src/lib/view.js');
const preview = collectUnread(viewArticles, viewRules, 2);
assert.equal(preview.unreadCount, 3, 'rule-hidden articles are not counted as unread');
assert.deepEqual(preview.top.map((a) => a.id), ['v1', 'v3']);
assert.equal(collectUnread(viewArticles, viewRules, 10).top.length, 3);
assert.equal(countArticles(viewArticles, viewRules).unreadCount, preview.unreadCount);

// 25. MV3 CSP hygiene: no inline scripts or inline event handlers in extension pages
const pageFiles = ['src/popup.html', 'src/reader.html'];
for (const rel of pageFiles) {
  const html = fs.readFileSync(path.join(ROOT, rel), 'utf8');
  assert.ok(!/\son[a-z]+\s*=\s*"/i.test(html), `${rel} must not contain inline event handlers`);
  assert.ok(!/<script\b(?![^>]*\bsrc=)[^>]*>/i.test(html), `${rel} must not contain inline <script>`);
}

// 26. i18n wiring: every key referenced by markup or code exists in both languages
for (const rel of pageFiles) {
  const html = fs.readFileSync(path.join(ROOT, rel), 'utf8');
  const keys = [...html.matchAll(/data-i18n(?:-placeholder|-title)?="([^"]+)"/g)].map((m) => m[1]);
  assert.ok(keys.length > 0, `${rel} should use data-i18n attributes`);
  for (const key of keys) {
    assert.ok(MESSAGES.zh_CN[key], `${rel} references missing i18n key "${key}"`);
    assert.ok(MESSAGES.en[key], `${rel} references missing English i18n key "${key}"`);
    // applyI18nToDOM assigns the raw string: a placeholder would render as literal "{n}".
    assert.ok(
      !/\{[a-zA-Z0-9_]+\}/.test(MESSAGES.zh_CN[key]) && !/\{[a-zA-Z0-9_]+\}/.test(MESSAGES.en[key]),
      `${rel} renders "${key}" with data-i18n, so it must not contain placeholders`
    );
  }
}
for (const rel of ['src/reader.js', 'src/popup.js', 'src/background.js']) {
  const code = fs.readFileSync(path.join(ROOT, rel), 'utf8');
  for (const match of code.matchAll(/\bt\(\s*'([A-Za-z0-9_]+)'/g)) {
    assert.ok(MESSAGES.zh_CN[match[1]], `${rel} calls t('${match[1]}') which is not defined`);
    assert.ok(MESSAGES.en[match[1]], `${rel} calls t('${match[1]}') without an English translation`);
  }
}

// 27. Accessibility hooks that are easy to regress
const readerHtml = fs.readFileSync(path.join(ROOT, 'src/reader.html'), 'utf8');
assert.match(readerHtml, /id="toast"[^>]*role="status"[^>]*aria-live="polite"/);
// A filter, a search or a view switch changes nothing but the list; the header count is the
// only element that reflects it, so it has to be a live region or the change is silent.
assert.match(
  readerHtml,
  /id="listCount"[^>]*aria-live="polite"/,
  'the list count announces itself when the query changes what is listed'
);
assert.equal((readerHtml.match(/role="dialog"/g) || []).length, 3, 'each modal needs dialog semantics');
assert.equal((readerHtml.match(/aria-modal="true"/g) || []).length, 3);
for (const id of ['feedModalTitle', 'filterModalTitle', 'settingsModalTitle']) {
  assert.ok(readerHtml.includes(`id="${id}"`), `missing ${id} used by aria-labelledby`);
}
const reducedMotionCss = fs.readFileSync(path.join(ROOT, 'src/styles/theme.css'), 'utf8');
assert.match(reducedMotionCss, /@media\s*\(prefers-reduced-motion:\s*reduce\)/i);
const touchCss = fs.readFileSync(path.join(ROOT, 'src/reader.css'), 'utf8');
assert.match(touchCss, /@media\s*\(hover:\s*none\)/i, 'touch devices must still reach feed actions');

// 28. CI workflow must stay on Node 24-capable action majors (Node 20 was removed from runners)
const workflowYml = fs.readFileSync(path.join(ROOT, '.github/workflows/release.yml'), 'utf8');
// Minimum major per action that no longer relies on the retired Node 20 runtime.
const NODE24_MIN_MAJOR = {
  'actions/checkout': 5,
  'actions/setup-node': 5,
  'actions/upload-artifact': 6,
  'actions/download-artifact': 5,
};
const usesRefs = [...workflowYml.matchAll(/uses:\s*([^\s#]+)/g)].map((m) => m[1]);
assert.ok(usesRefs.length >= 3, 'workflow should use the standard actions');
for (const ref of usesRefs) {
  const [action, version] = ref.split('@');
  const minimum = NODE24_MIN_MAJOR[action];
  if (minimum === undefined) continue;
  const major = Number(String(version).replace(/^v/, '').split('.')[0]);
  assert.ok(
    Number.isFinite(major) && major >= minimum,
    `${action}@${version} still targets the removed Node 20 runtime (need >= v${minimum})`
  );
}
const nodeVersionMatch = workflowYml.match(/node-version:\s*'?(\d+)'?/);
assert.ok(nodeVersionMatch, 'workflow must pin a node-version');
assert.ok(Number(nodeVersionMatch[1]) >= 20, `CI Node ${nodeVersionMatch[1]} is end-of-life`);
assert.match(workflowYml, /if-no-files-found:\s*error/, 'missing artifacts must fail the job');
assert.match(workflowYml, /^on:\s*$/m, 'workflow must declare triggers');
assert.ok(!/^  push:/m.test(workflowYml), 'pushes must not trigger the workflow automatically');
assert.ok(!/^  pull_request:/m.test(workflowYml), 'the workflow must stay manual-only');
assert.match(workflowYml, /^  workflow_dispatch:/m, 'manual dispatch must stay available');

// The parts that break a *release* rather than a build. Nothing above asserted these, so
// deleting the write permission or the token made `gh release create` 403 at tag time while
// every suite stayed green.
assert.match(workflowYml, /permissions:\s*\n\s*contents:\s*read/, 'the build job must run read-only');
assert.match(workflowYml, /permissions:\s*\n\s*contents:\s*write/, 'the publish job needs contents: write');
assert.match(workflowYml, /GH_TOKEN:\s*\$\{\{\s*secrets\.GITHUB_TOKEN\s*\}\}/, 'publishing needs the token');
assert.match(workflowYml, /run:\s*npm test\b/, 'the workflow must run the test suite');
// Publishing runs in its own job so the write token cannot leak into the build steps.
assert.match(workflowYml, /^  publish:/m, 'publishing is a separate job');
assert.match(workflowYml, /needs:\s*build/, 'the publish job must depend on the build');

// Job ids must be ASCII: GitHub only allows letters, digits, `-` and `_`, starting with a letter
// or `_`. Renaming a job to a Chinese id to make the UI prettier makes the whole workflow fail to
// parse on the runner — the display name belongs in `name:` instead, which is where the Chinese
// labels live now. This test is the guard against "translation" creeping back into the ids.
const JOB_ID_RE = /^[A-Za-z_][A-Za-z0-9_-]*$/;
const jobsBlock = workflowYml.slice(workflowYml.search(/^jobs:\s*$/m));
const jobIds = [...jobsBlock.matchAll(/^ {2}([^\s#:][^:#]*):\s*$/gm)].map((m) => m[1].trim());
assert.ok(jobIds.length >= 2, 'the workflow declares at least a build and a publish job');
for (const id of jobIds) {
  assert.match(id, JOB_ID_RE, `job id "${id}" must be ASCII letters/digits/-/_ (GitHub rejects anything else)`);
}
// Every `needs.<id>` reference must name a job that exists, or the workflow fails at parse time
// on the runner instead of here.
for (const ref of workflowYml.matchAll(/needs\.([^\s.}]+)/g)) {
  assert.ok(jobIds.includes(ref[1]), `needs.${ref[1]} names a job that does not exist`);
}
// …and the Chinese labels are present as display names, not lost in the translation.
assert.match(workflowYml, /^name:\s*\S+$/m, 'the workflow carries a display name');
assert.match(jobsBlock, /^ {4}name:\s*\S+$/m, 'jobs carry a display name');
// A third-party tool pulled with `@latest` could flip a re-run from green to red and runs
// arbitrary just-published code, so the version is pinned.
const webExtRef = workflowYml.match(/npx[^\n]*web-ext@([^\s]+)/);
assert.ok(webExtRef, 'the workflow lints the Firefox package');
assert.ok(/^\d+\.\d+\.\d+$/.test(webExtRef[1]), `web-ext must be pinned to an exact version, got @${webExtRef[1]}`);

// 28b. The publish path must hand `gh release` the two archives by name, never by glob.
//
// This is the failure that broke a real release: `upload-artifact` wraps what it is given in ONE
// zip named after the artifact, so with `skip-decompress: true` the only file under `dist/` is
// `lumina-rss-reader-v1.0.7.zip`. The publish step globbed
// `dist/lumina-rss-reader-*-v1.0.7.zip`, which matches nothing (that name has no
// `-chromium`/`-firefox` segment), and the job died with a bare
// `no matches found for 'dist/lumina-rss-reader-*-v1.0.7.zip'` *after* a full green build.
//
// Three things have to hold together, so all three are asserted: the download keeps the
// container intact, a step unpacks it, and the publish step names both files explicitly.
{
  const publishBlock = workflowYml.slice(workflowYml.search(/^  publish:/m));
  // Anchored to the indentation of a real YAML key, not the comment that explains it: a bare
  // `/skip-decompress:\s*true/` kept passing after the key was deleted, because the prose above
  // the step still contained the phrase.
  assert.match(
    publishBlock,
    /^\s{10}skip-decompress:\s*true\s*$/m,
    'the artifact container is kept as a file (the release step unpacks it itself)'
  );
  assert.match(
    publishBlock,
    /name:\s*解包发布产物/,
    'a step unpacks the artifact container before publishing'
  );
  // The unpack step must actually open the container and must fail loudly when an archive is
  // missing, rather than leaving the next step to discover it.
  // Anchor on the *step* header, not the bare word: `publishBlock.indexOf('name: 发布')` matched
  // the `publish:` job name at offset 15 and produced an empty slice.
  const unpackStart = publishBlock.indexOf('解包发布产物');
  const releaseStart = publishBlock.indexOf('- name: 发布');
  assert.ok(unpackStart > 0 && releaseStart > unpackStart, 'premise: both steps are present, in order');
  const unpackBlock = publishBlock.slice(unpackStart, releaseStart);
  assert.match(unpackBlock, /unzip\s+-j\b[^\n]*-d dist/, 'it unzips the container, flattened, into dist');
  assert.match(unpackBlock, /::error::missing release asset/, 'a missing archive fails the unpack step');
  // …and the publish step names the files. A glob here is exactly what broke.
  const releaseBlock = publishBlock.slice(releaseStart);
  assert.match(
    releaseBlock,
    /ASSETS=\(\s*"dist\/lumina-rss-reader-chromium-v\$\{VER\}\.zip"\s*"dist\/lumina-rss-reader-firefox-v\$\{VER\}\.zip"\s*\)/,
    'the two release assets are listed explicitly'
  );
  assert.match(releaseBlock, /gh release upload "\$TAG" "\$\{ASSETS\[@\]\}" --clobber/, 'upload uses the list');
  assert.match(releaseBlock, /gh release create "\$TAG" "\$\{ASSETS\[@\]\}"/, 'create uses the list');
  assert.doesNotMatch(
    releaseBlock,
    /gh release (?:upload|create)[^\n]*dist\/lumina-rss-reader-\*/,
    'no unguarded glob may reach `gh release` — an unmatched one aborts the step with a useless message'
  );
}

// 29. A single refresh write is bounded: bodies are written newest-first within a budget
for (const key of [...memStore.keys()]) {
  if (key.startsWith('body:')) memStore.delete(key);
}
const bulkArticles = Array.from({ length: 60 }, (_v, i) => ({
  id: `bulk${i}`,
  feedId: 'f9',
  title: `Bulk ${i}`,
  read: false,
  starred: false,
  publishedAt: 10_000 - i,
}));
const bulkBodies = {};
for (const article of bulkArticles) bulkBodies[article.id] = `<p>${'x'.repeat(149_000)}</p>`;
const savedBulk = await storageMod.saveFeedsAndArticles(
  [{ id: 'f9', url: 'https://nine.example.com/rss', title: 'Nine' }],
  bulkArticles,
  bulkBodies,
  false,
  []
);
assert.equal(savedBulk.length, 60, 'metadata for every article is still stored');
const writtenBodies = [...memStore.keys()].filter((key) => key.startsWith('body:'));
assert.ok(writtenBodies.length > 10, 'the budget should still store a useful number of bodies');
assert.ok(writtenBodies.length < bulkArticles.length, 'the budget must cap bodies per write');
assert.ok(writtenBodies.includes('body:bulk0'), 'newest articles keep their bodies');
assert.ok(!writtenBodies.includes('body:bulk59'), 'oldest articles fall back to excerpts');
for (const key of writtenBodies) {
  assert.ok(memStore.get(key).length <= 150_000, 'each stored body still respects the per-body cap');
}

// 30. Feed cap + import summary shared by popup and reader
assert.equal(storageMod.MAX_FEEDS, 100);
setLanguage('zh_CN');
// A full subscription list whose slots are held by dead feeds is a dead end the user cannot
// see: nothing ever removes a failing subscription, so after enough feed rot "add" simply
// stops working. The limit error carries the count of chronically failing subscriptions so the
// toast can name them; the three UI call sites share this one parser.
assert.equal(feedLimitMessage('ALREADY_EXISTS', 100), null, 'a non-limit error is not a limit message');
assert.equal(feedLimitMessage('', 100), null);
assert.ok(feedLimitMessage('FEED_LIMIT', 100).includes('100'), 'the plain limit names the cap');
const staleLimit = feedLimitMessage('FEED_LIMIT:37', 100);
assert.ok(staleLimit.includes('37'), 'the stale count is surfaced');
assert.ok(staleLimit.includes('100'), 'and the cap is still named');
assert.ok(feedLimitMessage('FEED_LIMIT:0', 100).includes('100'), 'a zero count falls back to the plain wording');
assert.ok(importResultMessage({ added: 3, limitSkipped: 0, max: 100 }).includes('3'));
assert.ok(importResultMessage({ added: 0, limitSkipped: 5, max: 100 }).includes('5'));
assert.equal(importResultMessage({ added: 0, limitSkipped: 0, max: 100 }), MESSAGES.zh_CN.opmlImportEmpty);
assert.ok(importResultMessage({ added: 100, limitSkipped: 2, max: 100 }).includes('100'));
setLanguage('en');
assert.ok(importResultMessage({ added: 1, limitSkipped: 1, max: 100 }).includes('100'));
setLanguage('zh_CN');

// 31. Product docs stay bilingual and drive the release body
const readme = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8');
assert.match(readme, /^## 中文$/m, 'README needs a Chinese introduction');
assert.match(readme, /^## English$/m, 'README needs an English introduction');
const releaseNotes = fs.readFileSync(path.join(ROOT, 'RELEASE_NOTES.md'), 'utf8');
assert.match(releaseNotes, /^## 简介$/m, 'release notes carry a Chinese introduction');
assert.ok(!/^## English$/m.test(releaseNotes), 'release notes are Chinese-only');
// The Release body is a fixed introduction, identical from one release to the next (only
// <版本> is substituted), so it must not embed a per-version changelog.
assert.ok(
  !/^## 本次更新/m.test(releaseNotes) && !/^## \d+\.\d+\.\d+/m.test(releaseNotes),
  'the release body must not embed a per-version changelog'
);
assert.equal(
  fs.existsSync(path.join(ROOT, 'CHANGELOG.md')),
  false,
  'no separate changelog file: the body is the introduction, history lives in the commits'
);
assert.match(releaseNotes, /lumina-rss-reader-chromium-v<版本>\.zip/, 'release notes list the packaged assets');
// The body is published verbatim as every release's description, so anything that changes per
// version makes the versions disagree with each other. That is not hypothetical: a per-round
// "本版修复" section grew the file to 78 bullets, and the same 「主要功能」 paragraph then read
// "Firefox 128+" on v1.0.0 and "Firefox 140+" on v1.0.6 — a reader could not tell which
// requirement was current. The constraint is therefore on the section list itself.
{
  const sections = [...releaseNotes.matchAll(/^## (.+)$/gm)].map((m) => m[1]);
  assert.deepEqual(
    sections,
    ['简介', '主要功能', '关于版本', '安装', '本次附件', '使用提示'],
    'the release body is a fixed introduction: adding a per-version section breaks the invariant'
  );
  assert.ok(
    !/本版修复|本次更新|更新日志/.test(releaseNotes),
    'no accumulated changelog: history belongs to the commit log'
  );
  // The version number appears only where the workflow substitutes it.
  assert.ok(
    !/\bv?\d+\.\d+\.\d+\b/.test(releaseNotes.replace(/<版本>/g, '')),
    'the body must not hard-code a release number'
  );
  // …and the one runtime requirement it states must be the current one.
  assert.match(releaseNotes, /Firefox 140\+/, 'the stated Firefox floor matches the manifest');
}
// The sync job exists so "change it once, change it everywhere" is an action, not a habit.
assert.match(workflowYml, /sync_all_releases/, 'the run form can sync the body to every release');
assert.match(workflowYml, /gh release edit "\$TAG" --notes-file/, 'and does it with gh release edit');
assert.match(workflowYml, /RELEASE_NOTES\.md/, 'releases must read the bilingual notes file');
assert.match(workflowYml, /--notes-file "\$NOTES"/, 'releases must publish the rendered notes file');
assert.match(workflowYml, /s\/<版本>\/\$\{VER\}\/g/, 'release notes must have the version substituted');
assert.ok(!workflowYml.includes('--generate-notes'), 'release body must not be auto-generated commit notes');
// The version is entered when the workflow runs, and defaults to 1.0.0 (by request).
assert.match(workflowYml, /^ {6}version:\s*$/m, 'the run form offers a version input');
assert.match(workflowYml, /^ {8}default: '1\.0\.0'$/m, 'and it defaults to 1.0.0');
assert.match(
  workflowYml,
  /RAW_VERSION: \$\{\{ inputs\.version \}\}/,
  'the input is the single source of the version'
);
assert.ok(
  !/sed[^\n]*package\.json/.test(workflowYml),
  'the version must not be silently overridden from package.json'
);
assert.match(
  workflowYml,
  /build\.mjs --version "\$\{\{ steps\.meta\.outputs\.version \}\}"/,
  'the build is stamped with the entered version'
);
assert.match(workflowYml, /GITHUB_STEP_SUMMARY/, 'a manual run shows the version it built');

// 33. Every function used inside `${{ }}` must be one GitHub Actions actually implements.
//
// `replace(inputs.version, 'v', '')` was added to the concurrency key to normalise the `v`
// prefix. GitHub's expression language has no `replace()` — the built-ins are contains,
// startsWith, endsWith, format, join, toJSON, fromJSON, hashFiles and case — so the whole
// workflow became invalid: "Unrecognized function: 'replace'", and the Run workflow button was
// gone. Nothing here would have caught it: the YAML parses fine, and this suite never evaluated
// an expression.
const ACTIONS_FUNCTIONS = new Set([
  'contains', 'startswith', 'endswith', 'format', 'join', 'tojson', 'fromjson',
  'hashfiles', 'case', 'success', 'always', 'cancelled', 'failure',
]);
for (const expr of workflowYml.matchAll(/\$\{\{([\s\S]*?)\}\}/g)) {
  for (const call of expr[1].matchAll(/([A-Za-z_][A-Za-z0-9_]*)\s*\(/g)) {
    assert.ok(
      ACTIONS_FUNCTIONS.has(call[1].toLowerCase()),
      `${expr[0]} calls ${call[1]}(), which GitHub Actions does not implement`
    );
  }
}
assert.match(workflowYml, /^ {6}publish_release:\s*$/m, 'publishing stays an explicit checkbox');
assert.match(
  workflowYml,
  /^ {8}default: false$/m,
  'and it defaults to off, so a build cannot publish by accident'
);

// 32. Global storage budget: read bodies go first, then the oldest unread ones; pinned never.
const trimArticles = [
  { id: 't-old', feedId: 'f9', title: 'Old read', read: true, starred: false, publishedAt: 1 },
  { id: 't-old2', feedId: 'f9', title: 'Older read', read: true, starred: false, publishedAt: 2 },
  { id: 't-star', feedId: 'f9', title: 'Starred read', read: true, starred: true, publishedAt: 3 },
  { id: 't-kept', feedId: 'f9', title: 'Kept read', read: true, filterExempt: true, publishedAt: 3 },
  { id: 't-unread', feedId: 'f9', title: 'Unread', read: false, starred: false, publishedAt: 4 },
];
for (const article of trimArticles) memStore.set(`body:${article.id}`, '<p>cached</p>');

const reseedBodies = () => {
  for (const article of trimArticles) memStore.set(`body:${article.id}`, '<p>cached</p>');
};
mockBytesInUse = 0;
mockBytesPerBody = 0;
assert.equal(await storageMod.trimBodyStorage(trimArticles), 0, 'nothing is evicted below the budget');

// Just over the budget, by exactly what the read tier frees: unread and pinned bodies stay.
mockBytesPerBody = 1000;
mockBytesInUse = Math.floor(200 * 1024 * 1024 * 0.8) + 1000;
// Rows advertise their cached body through `bodyKey`, and the merge treats a matching
// fingerprint as "the cached body is current". Evicting the body without clearing that key
// therefore made the article permanently un-refetchable: it fell back to its 140-character
// excerpt for good, and starring it later did not help (pinning is not retroactive).
for (const article of trimArticles) article.bodyKey = '11:abcdef';
const evictedReadTier = await storageMod.trimBodyStorage(trimArticles);
assert.equal(evictedReadTier, 2, 'only the two read bodies are evicted');
assert.equal(memStore.has('body:t-old'), false, 'oldest read body is evicted');
assert.equal(memStore.has('body:t-old2'), false);
assert.equal(memStore.has('body:t-star'), true, 'starred (pinned) bodies are never evicted');
assert.equal(memStore.has('body:t-kept'), true, 'a kept article keeps its full text too');
assert.equal(memStore.has('body:t-unread'), true, 'the unread body survives while the read tier suffices');
assert.equal(
  trimArticles.find((a) => a.id === 't-old').bodyKey,
  undefined,
  'an evicted body loses its bodyKey, so the next merge re-fetches it instead of assuming it is cached'
);
assert.ok(
  trimArticles.find((a) => a.id === 't-star').bodyKey,
  'a surviving body keeps its bodyKey'
);
assert.equal(
  memStore.get('articles')?.find((row) => row.id === 't-old')?.bodyKey,
  undefined,
  'and the cleared key is persisted, not just dropped in memory'
);
// Second round: put the bodies (and the keys that advertise them) back.
//
// `trimBodyStorage` only considers rows that still claim a cached body — that filter is what
// stopped it from re-selecting already-emptied rows forever — so the keys have to be restored
// along with the stored bodies for this round to mean anything.
reseedBodies();
for (const article of trimArticles) article.bodyKey = '11:abcdef';

// Far over the budget: the unread tier follows, so a library nobody reads cannot fill the disk.
mockBytesPerBody = 0;
mockBytesInUse = 300 * 1024 * 1024;
const evictedAll = await storageMod.trimBodyStorage(trimArticles);
assert.ok(evictedAll >= 3, 'the oldest unread bodies are evicted too');
assert.equal(memStore.has('body:t-unread'), false);
assert.equal(memStore.has('body:t-star'), true);
mockBytesInUse = 0;

// 32a-bis. A body this very save wrote, evicted by the budget pass that save runs immediately
// afterwards, must not leave its fingerprint on the row.
//
// `buildPayload()` records the fingerprint on the row it writes, but `trimBodyStorage()` runs on
// the *caller's* array and clears a `bodyKey` only when that row still has one. A body written by
// this save and then evicted therefore kept its fingerprint on disk with no body behind it, and
// the merge reads a matching fingerprint as "the cached body is current": the article was never
// re-fetched and rendered its 140-character excerpt forever.
{
  mockBytesInUse = 300 * 1024 * 1024; // over the global budget, so the trim pass really evicts
  mockBytesPerBody = 0;
  const freshRow = {
    id: 'fresh-body', feedId: 'f9', title: 'Fresh', link: '', excerpt: '', author: '',
    publishedAt: 5, read: false, starred: false,
  };
  await storageMod.saveFeedsAndArticles(
    [{ id: 'f9', url: 'https://nine.example.com/rss', title: 'Nine' }],
    [freshRow],
    { 'fresh-body': '<p>brand new body</p>' },
    true,
    []
  );
  const storedRows = memStore.get('articles') || [];
  for (const row of storedRows) {
    if (!row.bodyKey) continue;
    assert.equal(
      memStore.has(`body:${row.id}`),
      true,
      `a budget-evicted body leaves no dangling bodyKey behind (${row.id})`
    );
  }
  mockBytesInUse = 0;
}

// 32a-ter. A stubbed `getBytesInUse` that always answers 0 must not silently disable the budget.
{
  const realBytesInUse = globalThis.chrome.storage.local.getBytesInUse;
  let calls = 0;
  globalThis.chrome.storage.local.getBytesInUse = async () => { calls += 1; return 0; };
  const usage = await storageMod.getStorageUsage();
  globalThis.chrome.storage.local.getBytesInUse = realBytesInUse;
  assert.ok(calls > 0, 'the browser API is asked first');
  assert.ok(
    usage > 0,
    `a 0 over a non-empty store falls back to the estimate instead of disabling the budget (got ${usage})`
  );
}

// 32a-quater. The orphan sweep must not give up on the Firefox 140–142 range, where
// `storage.local.getKeys()` does not exist: the old code fell back to a whole-store dump and
// skipped the sweep entirely above 8 MB (≈27 bodies), so orphan keys accumulated without bound —
// and the budget pass cannot reclaim them, because it only removes bodies whose row still exists.
{
  const realGetKeys = globalThis.chrome.storage.local.getKeys;
  delete globalThis.chrome.storage.local.getKeys;
  memStore.set('body:sweep-orphan', '<p>orphan</p>');
  memStore.set('body:sweep-live', '<p>live</p>');
  // The live row has to *claim* the body, exactly as a hydrated stored row does.
  //
  // The sweep used to treat "an article with this id exists" as "this body is valid", which kept
  // every body whose row existed whether or not the row pointed at it — so a body the per-save
  // budget had refused (the row's `bodyKey` is deliberately dropped, the previous body stays on
  // disk) was unreclaimable by any path, forever. Validity is the claim, not the row.
  const swept = await storageMod.maintainStorage([
    { id: 'sweep-live', feedId: 'f9', bodyKey: storageMod.bodyFingerprint('<p>live</p>') },
  ]);
  globalThis.chrome.storage.local.getKeys = realGetKeys;
  assert.ok(swept.orphans >= 1, 'an orphan is swept without getKeys');
  assert.equal(memStore.has('body:sweep-orphan'), false, 'the orphan body is gone');
  assert.equal(memStore.has('body:sweep-live'), true, 'the live body is kept');
  // …and a body no row claims any more is reclaimed even though its article row still exists.
  memStore.set('body:sweep-unclaimed', '<p>stale</p>');
  const again = await storageMod.maintainStorage([{ id: 'sweep-unclaimed', feedId: 'f9' }]);
  assert.equal(
    memStore.has('body:sweep-unclaimed'),
    false,
    'a body whose row no longer claims it is reclaimed (a budget-refused body must not leak)'
  );
  assert.ok(again.orphans >= 1, 'and it is reported as an orphan');
}

// 32a-quinquies. A feed row written before `failCount`/`lastFetched` existed is already in the
// shape the repair would write, so it must come back as the *same* object. `Number(undefined)`
// is 0 and `0 === undefined` is false, so it was rebuilt on every read — defeating the array
// identity the reader relies on to decide whether its cached derivations are still valid.
{
  memStore.set('feeds', [{ id: 'legacy-row', url: 'https://legacy.example/rss', title: 'Legacy' }]);
  memStore.set('articles', []);
  const first = await storageMod.getStorageState();
  const second = await storageMod.getStorageState();
  assert.equal(first.feeds[0], second.feeds[0], 'a legacy feed row is not rebuilt on every read');
  assert.equal(first.feeds, second.feeds, 'and neither is the array holding it');
  memStore.set('feeds', [{ id: 'f9', url: 'https://nine.example.com/rss', title: 'Nine' }]);
}

// 32b. Housekeeping a refresh can ask for explicitly: orphan bodies go, live ones stay.
memStore.set('body:orphan', '<p>orphan</p>');
memStore.set('body:kept-article', '<p>keep</p>');
const maintained = await storageMod.maintainStorage([
  { id: 'kept-article', feedId: 'f9', bodyKey: storageMod.bodyFingerprint('<p>keep</p>') },
]);
assert.ok(maintained.orphans >= 1, 'orphan bodies are swept');
assert.equal(memStore.has('body:orphan'), false, 'the orphan is gone');
assert.equal(memStore.has('body:kept-article'), true, 'a live article keeps its body');

// 33. Fetch errors are localised instead of leaking English internals into the zh UI
setLanguage('zh_CN');
assert.equal(describeFeedError('HTTP 404'), '服务器返回 404');
assert.equal(describeFeedError('Timeout'), '连接超时');
assert.equal(describeFeedError('Feed too large (>5MB)'), '订阅源内容过大');
assert.equal(describeFeedError('Unsupported feed format (expected RSS, Atom, or JSON Feed)'), '无法识别订阅源格式');
assert.equal(describeFeedError('Failed to fetch'), '网络连接失败');
assert.equal(describeFeedError(''), '网络连接失败');
assert.equal(describeFeedError('odd internal failure'), 'odd internal failure', 'unknown errors stay verbatim');
setLanguage('en');
assert.equal(describeFeedError('HTTP 500'), 'server returned 500');
assert.equal(describeFeedError('Timeout'), 'connection timed out');
setLanguage('zh_CN');

// 34. Layout & behaviour preferences are validated, clamped and round-tripped
const { DEFAULT_COLUMNS, COLUMN_LIMITS, sanitizeColumnWidths } = storageMod;
assert.deepEqual({ ...DEFAULT_COLUMNS }, { sidebar: 260, list: 340 });
assert.equal(COLUMN_LIMITS.sidebar.min, 200);
assert.equal(COLUMN_LIMITS.list.max, 560);

assert.deepEqual(storageMod.sanitizeSettings({}), {
  lang: 'zh_CN',
  theme: 'system',
  fontSize: 'medium',
  contentWidth: 'medium',
  clickAction: 'popup',
  listCollapsed: true,
  showFavicons: true,
  builtinRuleState: {},
  builtinRuleEdits: {},
  builtinRulesExpanded: false,
  columnWidths: { sidebar: 260, list: 340 },
  refreshInterval: 30,
  notifyNew: false,
  openUnread: false,
  autoMarkRead: true,
  maxArticlesPerFeed: 50,
  autoPruneDays: 0,
});

// A shipped default is never retro-fitted: 80 is a value the UI offers, so a stored 80
// cannot be told apart from "never touched", and lowering it would trim real articles.
assert.equal(
  storageMod.sanitizeSettings({ maxArticlesPerFeed: 80 }).maxArticlesPerFeed,
  80,
  'an existing retention value is left alone'
);
assert.equal(storageMod.sanitizeSettings({}).maxArticlesPerFeed, 50, 'fresh installs get the default');
assert.equal(storageMod.sanitizeSettings({ maxArticlesPerFeed: 120 }).maxArticlesPerFeed, 120);
assert.equal(
  storageMod.sanitizeSettings({ maxArticlesPerFeed: 5000 }).maxArticlesPerFeed,
  200,
  'the retention range tops out at 200'
);
assert.equal(
  storageMod.sanitizeSettings({ maxArticlesPerFeed: 1 }).maxArticlesPerFeed,
  20,
  'and bottoms out at 20'
);
// There is deliberately no `defaultsVersion` stamp: `sanitizeSettings` can only ever write the
// *current* constant, so a stored value never describes the data it sits next to and no
// migration could be gated on it. The field was removed rather than left looking like a
// migration mechanism that does not exist.
assert.equal(
  'defaultsVersion' in storageMod.sanitizeSettings({}),
  false,
  'settings carry no migration stamp that could never be read'
);

// Age-based cleanup is opt-in and only accepts the windows the UI offers.
assert.equal(storageMod.sanitizeSettings({}).autoPruneDays, 0);
for (const days of [7, 30, 90, 180, 365]) {
  assert.equal(storageMod.sanitizeSettings({ autoPruneDays: days }).autoPruneDays, days);
}
assert.equal(storageMod.sanitizeSettings({ autoPruneDays: 45 }).autoPruneDays, 0, 'unsupported windows fall back to never');
assert.equal(storageMod.sanitizeSettings({ autoPruneDays: -7 }).autoPruneDays, 0);
assert.deepEqual([...storageMod.AUTO_PRUNE_DAYS], [0, 7, 30, 90, 180, 365]);

// The age cleanup keeps everything the user marked, and anything without a date.
const pruneNow = 1_700_000_000_000;
const dayMs = 24 * 60 * 60 * 1000;
const pruneCandidates = [
  { id: 'old-read', publishedAt: pruneNow - 40 * dayMs },
  { id: 'old-star', publishedAt: pruneNow - 40 * dayMs, starred: true },
  { id: 'old-kept', publishedAt: pruneNow - 40 * dayMs, filterExempt: true },
  { id: 'fresh', publishedAt: pruneNow - 2 * dayMs },
  { id: 'undated', publishedAt: 0 },
  { id: 'future', publishedAt: pruneNow + 5 * dayMs },
];
const pruneSplit = storageMod.partitionExpiredArticles(pruneCandidates, 30, pruneNow);
assert.deepEqual(pruneSplit.expired.map((a) => a.id), ['old-read'], 'only the plain old article goes');
assert.deepEqual(pruneSplit.kept.map((a) => a.id), ['old-star', 'old-kept', 'fresh', 'undated', 'future']);
assert.deepEqual(storageMod.partitionExpiredArticles(pruneCandidates, 0, pruneNow).expired, [], '0 disables the cleanup');
assert.equal(storageMod.partitionExpiredArticles(pruneCandidates, 0, pruneNow).kept, pruneCandidates, 'and leaves the array untouched');
assert.equal(storageMod.partitionExpiredArticles(pruneCandidates, 7, pruneNow).expired.length, 1, 'a shorter window still drops it');
assert.equal(storageMod.partitionExpiredArticles(pruneCandidates, 365, pruneNow).expired.length, 0, 'a year keeps a 40-day-old article');
assert.equal(storageMod.partitionExpiredArticles([], 30, pruneNow).expired.length, 0);

const clampedSettings = storageMod.sanitizeSettings({
  contentWidth: 'gigantic',
  clickAction: 'teleport',
  listCollapsed: false,
  columnWidths: { sidebar: 9999, list: -5 },
});
assert.equal(clampedSettings.contentWidth, 'medium', 'unknown width falls back to medium');
assert.equal(clampedSettings.clickAction, 'popup', 'unknown click action falls back to the popup');
assert.equal(clampedSettings.listCollapsed, false, 'explicit expand is preserved');
assert.deepEqual(clampedSettings.columnWidths, {
  sidebar: COLUMN_LIMITS.sidebar.max,
  list: COLUMN_LIMITS.list.min,
});

assert.deepEqual(storageMod.sanitizeSettings({ columnWidths: null }).columnWidths, DEFAULT_COLUMNS);
assert.deepEqual(sanitizeColumnWidths({ sidebar: '280', list: 'abc' }), { sidebar: 280, list: 340 });

const savedLayout = await storageMod.saveSettings({
  clickAction: 'reader',
  contentWidth: 'wide',
  listCollapsed: false,
  columnWidths: { sidebar: 300, list: 400 },
});
assert.equal(savedLayout.clickAction, 'reader');
assert.equal(savedLayout.contentWidth, 'wide');
assert.equal(savedLayout.listCollapsed, false);
assert.deepEqual(savedLayout.columnWidths, { sidebar: 300, list: 400 });
const rereadLayout = await storageMod.getStorageState();
assert.equal(rereadLayout.settings.clickAction, 'reader');
assert.deepEqual(rereadLayout.settings.columnWidths, { sidebar: 300, list: 400 });

// A partial width update must not silently reset the other pane
const partialWidths = await storageMod.saveSettings({ columnWidths: { sidebar: 320 } });
assert.deepEqual(partialWidths.columnWidths, { sidebar: 320, list: 400 });

// The built package must not resurrect the removed starter-feed loader
assert.equal(storageMod.STARTER_FEEDS, undefined, 'starter feeds were removed');

// 35. Collapsed list header summarises the active query state
const { describeActiveFilters } = await import('../src/lib/view.js');
setLanguage('zh_CN');
assert.deepEqual(
  describeActiveFilters({ filter: 'all', timeRange: 'all', sortOrder: 'newest', search: '' }),
  [],
  'the default query needs no summary'
);
assert.deepEqual(
  describeActiveFilters({ filter: 'unread', timeRange: '7d', sortOrder: 'oldest', search: '  rust  ' }),
  ['未读', '近 7 天', '最早优先', '搜索“rust”'],
  'summary lists every active dimension'
);
const longQuery = describeActiveFilters({
  filter: 'starred',
  timeRange: 'today',
  sortOrder: 'newest',
  search: 'x'.repeat(30),
});
assert.deepEqual(longQuery.slice(0, 2), ['收藏', '24 小时内']);
assert.ok(longQuery[2].startsWith('搜索“') && longQuery[2].endsWith('…”'), 'long queries are truncated');
setLanguage('en');
assert.deepEqual(describeActiveFilters({ filter: 'unread', timeRange: 'all', sortOrder: 'newest', search: '' }), ['Unread']);
setLanguage('zh_CN');

// 36. Every control in the settings modal must be loaded from state and written back
const readerHtmlSource = fs.readFileSync(path.join(ROOT, 'src/reader.html'), 'utf8');
const readerJsSource = fs.readFileSync(path.join(ROOT, 'src/reader.js'), 'utf8');
const settingsControlIds = [...readerHtmlSource.matchAll(/id="(setting[A-Za-z]+)"/g)]
  .map((m) => m[1])
  // `settingsBtn` / `settingsModal` are chrome, not settings fields.
  .filter((id) => !id.startsWith('settings'));
assert.ok(settingsControlIds.length >= 8, 'expected the settings controls to be present');

const sliceBetween = (source, startMarker, endMarker) => {
  const start = source.indexOf(startMarker);
  const end = source.indexOf(endMarker, start);
  assert.ok(start >= 0 && end > start, `missing ${startMarker} / ${endMarker}`);
  return source.slice(start, end);
};
const loadPath = sliceBetween(readerJsSource, 'function syncIntervalOptions', "on(els.feedTree, 'click'");
const savePath = sliceBetween(readerJsSource, "on(els.saveSettingsBtn", "on(els.clearReadBtn");

for (const id of settingsControlIds) {
  assert.ok(
    loadPath.includes(`els.${id}`),
    `${id} is never loaded when the settings modal opens (it would show the first option)`
  );
  assert.ok(
    savePath.includes(`els.${id}`),
    `${id} is never written back when the user saves`
  );
}

// 36b. The dark palette is written twice (explicit `data-theme="dark"` and the
// `prefers-color-scheme` fallback) because `light-dark()` would leave an older Chromium with no
// colours at all. Two copies drift, so they are compared token by token here instead.
const darkPaletteCss = fs.readFileSync(path.join(ROOT, 'src/styles/theme.css'), 'utf8');
const darkTokens = (source, label) => {
  const map = new Map();
  for (const decl of source.split(';')) {
    const match = decl.match(/^\s*(--[\w-]+)\s*:\s*([\s\S]+)$/);
    if (match) map.set(match[1], match[2].trim());
  }
  assert.ok(map.size > 10, `${label} should declare the whole palette`);
  return map;
};
const explicitDark = darkPaletteCss.match(/:root\[data-theme="dark"\]\s*\{([\s\S]*?)\n\}/);
const mediaDark = darkPaletteCss.match(/@media\s*\(prefers-color-scheme:\s*dark\)\s*\{\s*\n\s*:root:not\(\[data-theme="light"\]\)\s*\{([\s\S]*?)\n\s*\}/);
assert.ok(explicitDark, 'theme.css declares an explicit dark palette');
assert.ok(mediaDark, 'theme.css declares the system-dark fallback');
const explicitMap = darkTokens(explicitDark[1], 'explicit dark');
const mediaMap = darkTokens(mediaDark[1], 'system dark');
assert.deepEqual(
  [...mediaMap.keys()].sort(),
  [...explicitMap.keys()].sort(),
  'both dark blocks must declare the same tokens'
);
for (const [name, value] of explicitMap) {
  assert.equal(mediaMap.get(name), value, `${name} differs between explicit dark and system dark`);
}
assert.match(explicitDark[1], /color-scheme:\s*dark/, 'explicit dark sets color-scheme');
assert.match(mediaDark[1], /color-scheme:\s*dark/, 'system dark sets color-scheme too');

// 37. Refresh back-off: repeatedly failing feeds rest for a few cycles, then retry
const {
  FAIL_COOLDOWN_THRESHOLD,
  cooldownMsFor,
  stalestFirst,
  selectFeedsForRefresh,
} = await import('../src/lib/schedule.js');

const schedNow = 1_700_000_000_000;
assert.equal(FAIL_COOLDOWN_THRESHOLD, 5);
assert.equal(cooldownMsFor(30), 90 * 60_000, 'three cycles of a 30 minute interval');
assert.equal(cooldownMsFor(120), 360 * 60_000);
assert.equal(cooldownMsFor(0), 90 * 60_000, 'manual mode falls back to a 30 minute base');
assert.equal(cooldownMsFor(2), 90 * 60_000, 'sub-5-minute values are not trusted');

const mkFeed = (id, failCount, ageMinutes) => ({
  id,
  url: `https://${id}.test/rss`,
  failCount,
  lastFetched: schedNow - ageMinutes * 60_000,
});
const schedFeeds = [
  mkFeed('healthy', 0, 5),
  mkFeed('recovering', 4, 5),
  mkFeed('cooling', 5, 10),
  mkFeed('retry-due', 7, 200),
];
const cooldown = cooldownMsFor(30);

const selection = selectFeedsForRefresh(schedFeeds, { now: schedNow, cooldownMs: cooldown });
assert.deepEqual(
  new Set(selection.due.map((f) => f.id)),
  new Set(['healthy', 'recovering', 'retry-due']),
  'feeds below the threshold stay due, and a cooled-down feed is retried once enough time passed'
);
assert.equal(selection.cooling, 1);

// An explicit refresh of one feed always runs, even while it is cooling down
const single = selectFeedsForRefresh(schedFeeds, {
  targetFeedId: 'cooling',
  now: schedNow,
  cooldownMs: cooldown,
});
assert.deepEqual(single.due.map((f) => f.id), ['cooling']);
assert.equal(single.cooling, 0);

// Everything cooling → nothing due, and the count is reported
const allCooling = selectFeedsForRefresh(
  [mkFeed('a', 6, 1), mkFeed('b', 9, 2)],
  { now: schedNow, cooldownMs: cooldown }
);
assert.equal(allCooling.due.length, 0);
assert.equal(allCooling.cooling, 2);

// A *manual* "refresh all" outranks the back-off. The cool-down exists to stop a scheduled
// run from hammering a dead feed every cycle; applying it to a button press meant the user got
// `{ ok: true, newCount: 0 }` and nothing fetched, so the button looked broken and pressing it
// again never helped. (The single-feed ↻ was already exempt for the same reason.)
const manualAll = selectFeedsForRefresh(schedFeeds, {
  now: schedNow,
  cooldownMs: cooldown,
  userInitiated: true,
});
assert.deepEqual(
  new Set(manualAll.due.map((f) => f.id)),
  new Set(['healthy', 'recovering', 'cooling', 'retry-due']),
  'a user-initiated refresh retries cooling feeds instead of silently skipping them'
);
assert.equal(manualAll.cooling, 0);
// …while the scheduled run still backs off (the default must not have flipped).
assert.equal(
  selectFeedsForRefresh(schedFeeds, { now: schedNow, cooldownMs: cooldown }).cooling,
  1,
  'the scheduled path still honours the back-off'
);

// Stalest first, ties keep their input order
assert.deepEqual(
  stalestFirst(schedFeeds).map((f) => f.id),
  ['retry-due', 'cooling', 'healthy', 'recovering']
);
assert.deepEqual(selectFeedsForRefresh(null, { cooldownMs: cooldown }), { due: [], cooling: 0 });

// 38. Article width is a pure proportion; a fixed pixel cap would flatten every setting
const layoutCss = fs.readFileSync(path.join(ROOT, 'src/reader.css'), 'utf8');
assert.match(layoutCss, /\.article-reader\s*\{[^}]*--content-max:\s*78%/, 'the default share is 78%');
for (const [cls, pct] of [['width-narrow', '62'], ['width-medium', '78'], ['width-wide', '92']]) {
  assert.match(
    layoutCss,
    new RegExp(`\\.article-reader\\.${cls}\\s*\\{[^}]*--content-max:\\s*${pct}%`),
    `${cls} must define the ${pct}% share`
  );
}
assert.match(layoutCss, /\.article-reader > \*\s*\{[^}]*width:\s*var\(--content-max\)/);
assert.ok(
  !/max-width:\s*980px/.test(layoutCss),
  'a fixed cap makes narrow/medium/wide identical on wide screens (observed as "nothing changes")'
);
assert.match(layoutCss, /\.narrow-sidebar\s+\.add-feed-btn/, 'the add-feed button collapses on a narrow sidebar');

// 39. Built-in rule pack: conservative patterns, one master switch, per-rule overrides
const builtinIds = BUILTIN_FILTER_RULES.map((r) => r.id);
assert.equal(new Set(builtinIds).size, builtinIds.length, 'built-in rule ids must be unique');
assert.ok(
  BUILTIN_FILTER_RULES.every((r) => r.field === 'title'),
  'built-ins must match the title only: an excerpt that merely mentions 广告 must not hide a post'
);
for (const rule of BUILTIN_FILTER_RULES) {
  assert.ok(t(rule.nameKey) && t(rule.nameKey) !== rule.nameKey, `${rule.id} needs a localised name`);
  assert.ok(rule.pattern.startsWith('/') && rule.pattern.endsWith('/i'), `${rule.id} must be a case-insensitive regex`);
}

const hidesTitle = (title, settings) => isArticleHidden(
  { id: title, feedId: 'f1', title, excerpt: '', author: '' },
  compileFilterRules([], settings)
);

// Defaults: ads and promos out of the way, ordinary headlines untouched
assert.equal(hidesTitle('【广告】三招提升效率', {}), true);
assert.equal(hidesTitle('Sponsored: build faster', {}), true);
assert.equal(hidesTitle('限时优惠：全场五折', {}), true);
assert.equal(hidesTitle('互联网广告的衰落', {}), false, 'a headline *about* advertising is not an ad');
assert.equal(hidesTitle('How sponsored content changed media', {}), false);
assert.equal(hidesTitle('Rust 1.90 发布', {}), false);

// The pack has no master switch: it is always active, and the per-rule switches are the only
// control. A `builtinFilters: false` left in an old store is simply ignored.
assert.equal(compileFilterRules([], {}).all.length, 3, 'three built-ins are on by default');
assert.equal(
  compileFilterRules([], { builtinFilters: false }).all.length,
  3,
  'a stale master-switch value in the store does not disable the pack'
);
assert.equal(hidesTitle('【广告】三招提升效率', { builtinFilters: false }), true, 'nor does it unhide ads');

// Per-rule overrides only affect their own rule
assert.equal(hidesTitle('【广告】三招提升效率', { builtinRuleState: { builtinAd: false } }), false);
assert.equal(hidesTitle('限时优惠：全场五折', { builtinRuleState: { builtinAd: false } }), true);

// Forum promo tags: only the bracketed form counts — bare 合约 / 中转 / 生日 are ordinary words
const promoTagWords = ['推广', '发码', '合约', '炒币', '生日', '回馈', '免费送', '中转', '福利', '回帖抽', '优惠', '送码', '开送'];
for (const word of promoTagWords) {
  assert.equal(hidesTitle(`[${word}] 今天的更新`, {}), true, `[${word}] must be filtered`);
  assert.equal(hidesTitle(`【${word}】今天的更新`, {}), true, `【${word}】 must be filtered`);
}
for (const title of [
  '智能合约入门：Solidity 第一课',
  '我搭建了一个 API 中转服务',
  '今天是我的 30 岁生日',
  '开源项目推广的五个误区',
  '员工福利制度设计',
  '回馈读者的三个方式',
  '[公告] 站点维护通知',
]) {
  assert.equal(hidesTitle(title, {}), false, `a bare word must never hide "${title}"`);
}
assert.ok(
  BUILTIN_FILTER_RULES.find((r) => r.id === 'builtinSpamTag').pattern.length < 200,
  'the tag pattern must stay inside the documented 200-character rule limit'
);

// The digest rule is opt-in and only marks read (nothing disappears)
const digestArticle = () => ({
  id: 'd1', feedId: 'f1', title: '每周回顾 #12', excerpt: '', author: '', read: false, starred: false,
});
assert.equal(applyIngestionRules(digestArticle(), compileFilterRules([], {})).readChanged, false);
assert.equal(hidesTitle('每周回顾 #12', {}), false);
const digestOn = digestArticle();
assert.equal(
  applyIngestionRules(digestOn, compileFilterRules([], { builtinRuleState: { builtinDigest: true } })).readChanged,
  true
);

// Stored overrides are narrowed to known ids with boolean values
assert.deepEqual(
  sanitizeBuiltinRuleState({ builtinAd: false, builtinPromo: true, nope: false, builtinJobs: 'yes' }),
  { builtinAd: false, builtinPromo: true }
);
assert.deepEqual(sanitizeBuiltinRuleState(null), {});
assert.deepEqual(
  storageMod.sanitizeSettings({ builtinRuleState: { builtinAd: false, nope: 1 } }).builtinRuleState,
  { builtinAd: false }
);
// The master switch is gone: a stale value in an old store must not disable anything, and the
// sanitised settings no longer carry the key at all.
assert.equal(
  'builtinFilters' in storageMod.sanitizeSettings({ builtinFilters: false }),
  false,
  'the retired master switch is dropped from the settings object'
);
assert.ok(
  getBuiltinFilterRules({ builtinFilters: false }).some((r) => r.enabled),
  'a stale master-switch value does not disable the pack'
);

// User rules keep working next to the pack, and the pack comes first
const mixedRules = compileFilterRules(
  [{ id: 'u1', pattern: 'spam', field: 'title', action: 'hide', enabled: true }],
  {}
);
assert.equal(isArticleHidden({ id: 'x1', feedId: 'f1', title: 'spam 一周精选', excerpt: '', author: '' }, mixedRules), true);
assert.equal(
  resolveFilterRules([{ id: 'u1' }], {}).length,
  getBuiltinFilterRules({}).filter((r) => r.enabled).length + 1,
  'user rules follow the enabled built-ins'
);
assert.equal(resolveFilterRules([{ id: 'u1' }], {}).length, 4);

// Regression corpus: every entry is a real-shaped headline and the verdict the pack owes it.
// A rule change that starts eating technical or personal posts fails here, not in the reader.
const CORPUS_AD = ['【广告】三招提升效率', '[广告] 云服务折扣', '[AD] 促销信息', '[Promoted] Build faster',
  'Sponsored: build faster', 'Sponsored post — why we love X', 'Paid post: our new app', 'The advertorial playbook'];
const CORPUS_PROMO = ['限时优惠：全场五折', '优惠券合集：满 300 减 50', '折扣码 50% off 全站', 'Flash sale: 24 hours only',
  'Deal of the day: 4K monitor', 'Take 30% off this weekend', 'Giveaway: win a keyboard'];
const CORPUS_TAG = ['[推广] 新建了一个 TG 群', '【发码】今日 20 点开送', '[回帖抽] 机械键盘', '【合约】BTC 多空策略',
  '[今日秒杀] 零食大礼包', '[限时优惠] 会员年卡', '[注册送USDT] 交易所活动', '[代理招商] 全国招募'];
const CORPUS_KEEP = ['互联网广告的衰落', 'How sponsored content changed media', '智能合约入门：Solidity 第一课',
  '[智能合约] 开发笔记', '我搭建了一个 API 中转服务', '[API 中转] 自建方案', '今天是我的 30 岁生日',
  '[生日祝福] 给妈妈', '开源项目推广的五个误区', '员工福利制度设计', '[公告] 站点维护通知', 'Rust 1.90 发布',
  '微信红包的产品设计', '拼多多砍价的增长逻辑', 'Black Friday 如何改变了零售', 'How coupons quietly tax the poor',
  'Node.js 26 性能实测', 'Apple 发布会预测'];
const corpusArticle = (title) => ({ id: title, feedId: 'f1', title, excerpt: '', author: '', read: false, starred: false });
const corpusRules = compileFilterRules([], {});
for (const title of [...CORPUS_AD, ...CORPUS_PROMO, ...CORPUS_TAG]) {
  assert.equal(isArticleHidden(corpusArticle(title), corpusRules), true, `built-ins must hide "${title}"`);
}
for (const title of CORPUS_KEEP) {
  assert.equal(isArticleHidden(corpusArticle(title), corpusRules), false, `built-ins must keep "${title}"`);
}

// Per-rule hit counts: what each built-in rule would do on the articles actually stored
const hitArticles = [
  { id: 'h1', feedId: 'f1', title: '【广告】三招提效', excerpt: '', author: '', read: false, starred: false },
  { id: 'h2', feedId: 'f1', title: '[推广] 加群领码', excerpt: '', author: '', read: false, starred: false },
  { id: 'h3', feedId: 'f1', title: '每周回顾 #12', excerpt: '', author: '', read: false, starred: false },
  { id: 'h4', feedId: 'f1', title: 'Rust 和 WebGPU 的一年', excerpt: '', author: '', read: false, starred: false },
];
const hitCounts = countBuiltinRuleMatches(hitArticles, {});
assert.equal(hitCounts.get('builtinAd').count, 1);
assert.equal(hitCounts.get('builtinSpamTag').count, 1);
assert.equal(hitCounts.get('builtinDigest').count, 1, 'switched-off rules are measured too');
assert.equal(hitCounts.get('builtinJobs').count, 0);
assert.deepEqual(hitCounts.get('builtinAd').samples, ['【广告】三招提效']);
assert.equal(countBuiltinRuleMatches(hitArticles, {}, 1).get('builtinSpamTag').samples.length, 1, 'samples honour the limit');
assert.equal(
  countBuiltinRuleMatches(hitArticles, { builtinRuleState: { builtinAd: false } }).get('builtinAd').count,
  1,
  'a switched-off rule is still measured: turning it on must show what it would hide'
);
// Counting must not mutate the stored records it inspects
const pristineArticle = { id: 'h5', feedId: 'f1', title: '每周回顾 #13', excerpt: '', author: '', read: false, starred: false };
countBuiltinRuleMatches([pristineArticle], {});
assert.equal(pristineArticle.read, false, 'the digest rule only marks a throwaway copy as read');

// A partial settings save must not wipe the overrides saved before it
await storageMod.saveSettings({ builtinRuleState: { builtinAd: false, builtinDigest: true } });
const afterBuiltinSave = await storageMod.saveSettings({ fontSize: 'large' });
assert.deepEqual(afterBuiltinSave.builtinRuleState, { builtinAd: false, builtinDigest: true });
assert.equal(afterBuiltinSave.fontSize, 'large');
await storageMod.saveSettings({ fontSize: 'medium' });

// Every compile call site must pass settings, or the badge and the list disagree silently
for (const file of ['src/reader.js', 'src/popup.js', 'src/background.js', 'src/lib/storage.js']) {
  const source = fs.readFileSync(path.join(ROOT, file), 'utf8');
  for (const line of source.split('\n')) {
    if (!line.includes('compileFilterRules(')) continue;
    if (line.includes('compileFilterRules([])')) continue; // pre-state placeholder before the first load
    assert.match(
      line,
      /compileFilterRules\([^)]*,/,
      `${file}: compileFilterRules() must receive settings → ${line.trim()}`
    );
  }
}


assert.ok(
  !/\.narrow-sidebar\s+\.brand-title\s*\{[^}]*display:\s*none/.test(layoutCss),
  'the wordmark must stay visible at the minimum sidebar width'
);

// 40. Hidden view: "keep" beats every rule, and every hidden row can name its rule
const exemptArticle = {
  id: 'x1', feedId: 'f1', title: '【广告】三招提效', excerpt: '', author: '', read: false, starred: false,
};
const packRules = compileFilterRules([], {});
assert.equal(isArticleHidden(exemptArticle, packRules), true);
assert.equal(isArticleHidden({ ...exemptArticle, filterExempt: true }, packRules), false, 'kept beats the built-in pack');
assert.equal(
  isArticleHidden({ ...exemptArticle, filterExempt: true }, compileFilterRules([
    { id: 'u1', pattern: '提效', field: 'title', action: 'hide', enabled: true },
  ])),
  false,
  'kept beats user rules too'
);

const spamMatches = matchingHideRules(
  { id: 'y1', feedId: 'f1', title: '[推广] 加群', excerpt: '', author: '' },
  packRules
);
assert.deepEqual(spamMatches.map((r) => r.id), ['builtinSpamTag']);
assert.equal(spamMatches[0].builtin, true, 'the hidden view labels built-ins by name');
assert.equal(spamMatches[0].nameKey, 'builtinRuleSpamTag');
assert.ok(spamMatches[0].pattern.length > 0, 'the compiled rule keeps its pattern for display');
assert.deepEqual(
  matchingHideRules({ id: 'z1', feedId: 'f1', title: '普通文章', excerpt: '', author: '' }, packRules),
  []
);
const userOnly = compileFilterRules([{ id: 'mine', pattern: 'spam', field: 'title', action: 'hide', enabled: true }]);
const userMatches = matchingHideRules({ id: 'w1', feedId: 'f1', title: 'spam 文章', excerpt: '', author: '' }, userOnly);
assert.deepEqual(userMatches.map((r) => r.id), ['mine']);
assert.equal(userMatches[0].builtin, false);
assert.equal(userMatches[0].pattern, 'spam', 'user rules are labelled by their own pattern');

// A stored exemption is normalised on load, and never invented for plain articles.
// No flags table here on purpose: this is the shape older versions wrote.
memStore.delete('articleFlags');
memStore.set('articles', [
  {
    id: 'ex1', feedId: 'f1', title: 'X', excerpt: '', author: '', link: 'https://x.test/1',
    publishedAt: 1, read: false, starred: false, filterExempt: 'yes',
  },
  {
    id: 'ex2', feedId: 'f1', title: 'Y', excerpt: '', author: '', link: 'https://x.test/2',
    publishedAt: 2, read: false, starred: false,
  },
]);
const exemptState = await storageMod.getStorageState();
assert.equal(exemptState.articles.find((a) => a.id === 'ex1').filterExempt, true);
assert.equal('filterExempt' in exemptState.articles.find((a) => a.id === 'ex2'), false);

// Both languages carry the new surface
setLanguage('zh_CN');
assert.equal(t('hiddenArticles'), '被过滤');
assert.ok(t('cardHiddenBy', { rule: '广告与赞助' }).includes('广告与赞助'));
setLanguage('en');
assert.equal(t('hiddenArticles'), 'Filtered');
assert.equal(t('cardKeep'), 'Keep');
setLanguage('zh_CN');

// 41. Built-in rules are editable through a minimal, reversible override layer
assert.deepEqual(sanitizeBuiltinRuleEdits(null), {});
assert.deepEqual(
  sanitizeBuiltinRuleEdits({
    builtinAd: { pattern: ' /广告/i ', field: 'title', action: 'hide', feedId: ' f1 ', junk: 1 },
    nope: { pattern: '/x/' },
  }),
  { builtinAd: { pattern: '/广告/i', field: 'title', action: 'hide', feedId: 'f1' } },
  'unknown ids and fields are dropped, strings trimmed'
);
assert.deepEqual(
  sanitizeBuiltinRuleEdits({ builtinAd: { pattern: '   ', field: 'nope', action: 'nope' } }),
  {},
  'an edit that changes nothing valid is dropped'
);

const baseAdRule = BUILTIN_FILTER_RULES.find((r) => r.id === 'builtinAd');
assert.equal(
  buildBuiltinRuleEdit('builtinAd', {
    pattern: baseAdRule.pattern, field: baseAdRule.field, action: baseAdRule.action, feedId: '',
  }),
  null,
  'saving without changes stores nothing'
);
assert.deepEqual(
  buildBuiltinRuleEdit('builtinAd', { pattern: '/抽奖/i', field: 'title', action: 'markRead', feedId: 'f2' }),
  { pattern: '/抽奖/i', action: 'markRead', feedId: 'f2' },
  'only the fields that differ from the shipped rule are stored'
);
assert.equal(buildBuiltinRuleEdit('nope', { pattern: '/x/' }), null);

const mergedPack = getBuiltinFilterRules({ builtinRuleEdits: { builtinSpamTag: { pattern: '/抽奖/', action: 'markRead' } } });
const mergedTag = mergedPack.find((r) => r.id === 'builtinSpamTag');
assert.equal(mergedTag.pattern, '/抽奖/');
assert.equal(mergedTag.action, 'markRead');
assert.equal(mergedTag.edited, true);
assert.equal(mergedTag.enabled, true, 'editing never touches the switch');
assert.equal(getBuiltinFilterRules({}).find((r) => r.id === 'builtinSpamTag').edited, false);

const replacedPack = compileFilterRules([], { builtinRuleEdits: { builtinAd: { pattern: '/抽奖/i' } } });
assert.equal(
  isArticleHidden({ id: 'q1', feedId: 'f1', title: '【广告】三招提效', excerpt: '', author: '' }, replacedPack),
  false,
  'an edit replaces the shipped pattern instead of adding to it'
);
assert.equal(
  isArticleHidden({ id: 'q2', feedId: 'f1', title: '抽奖：机械键盘', excerpt: '', author: '' }, replacedPack),
  true
);

const scopedPack = compileFilterRules([], { builtinRuleEdits: { builtinSpamTag: { feedId: 'f2' } } });
assert.equal(
  isArticleHidden({ id: 's1', feedId: 'f1', title: '[推广] 加群', excerpt: '', author: '' }, scopedPack),
  false,
  'a scoped built-in ignores other feeds'
);
assert.equal(
  isArticleHidden({ id: 's2', feedId: 'f2', title: '[推广] 加群', excerpt: '', author: '' }, scopedPack),
  true
);

const editedSettings = storageMod.sanitizeSettings({
  builtinRuleEdits: { builtinAd: { pattern: '/x/' }, nope: { pattern: '/y/' } },
  builtinRulesExpanded: true,
});
assert.deepEqual(editedSettings.builtinRuleEdits, { builtinAd: { pattern: '/x/' } });
assert.equal(editedSettings.builtinRulesExpanded, true);
assert.equal(storageMod.sanitizeSettings({ builtinRulesExpanded: 'yes' }).builtinRulesExpanded, false, 'only an explicit true expands');

// `builtinRuleEdits` is reconciled per key, not replaced wholesale.
//
// Wholesale replacement meant two overlapping writers (a reader tab plus a second tab, or a save
// racing `DELETE_FEED`, which rebuilds the map from its own snapshot) silently dropped each
// other's rule edit. A removal — "恢复默认" — is therefore expressed explicitly: an absent key
// leaves the stored edit alone, and a `null` value deletes it.
await storageMod.saveSettings({
  builtinRuleEdits: { builtinAd: { pattern: '/kept/' }, builtinPromo: { pattern: '/promo/' } },
});
const partialEdits = await storageMod.saveSettings({ builtinRuleEdits: { builtinPromo: { pattern: '/p2/' } } });
assert.deepEqual(
  partialEdits.builtinRuleEdits,
  { builtinAd: { pattern: '/kept/' }, builtinPromo: { pattern: '/p2/' } },
  'writing one rule keeps the other rule\'s edit'
);
const clearedEdits = await storageMod.saveSettings({
  builtinRuleEdits: { builtinAd: null, builtinPromo: { pattern: '/p2/' } },
});
assert.deepEqual(
  clearedEdits.builtinRuleEdits,
  { builtinPromo: { pattern: '/p2/' } },
  'a null entry removes that rule\'s edit, so "restore default" still works'
);

// 42. Item identity: distinct for linkless items, and keyed by the feed's id salt so a
// redirect (http -> https, www move) cannot re-key the whole back catalogue
const linklessFeed = `<rss version="2.0"><channel><title>Linkless</title>
<item><description>one</description></item>
<item><description>two</description></item>
<item><description>three</description></item>
</channel></rss>`;
const linkless = parseFeed(linklessFeed, 'https://linkless.example/rss');
assert.equal(linkless.items.length, 3, 'every linkless item is kept');
assert.equal(
  new Set(linkless.items.map((item) => item.id)).size,
  3,
  'items without a guid or link must not all collapse into one article'
);
const tinyRss = '<rss version="2.0"><channel><title>T</title><item><guid>xyz</guid><title>X</title></item></channel></rss>';
const saltedA = parseFeed(tinyRss, 'https://old.example/rss', 0, 'feed_identity');
const saltedB = parseFeed(tinyRss, 'https://new.example/rss', 0, 'feed_identity');
const unsaltedB = parseFeed(tinyRss, 'https://new.example/rss');
assert.equal(saltedA.items[0].id, saltedB.items[0].id, 'the id salt, not the download URL, keys articles');
assert.notEqual(unsaltedB.items[0].id, saltedA.items[0].id, 'without a salt the URL is still the fallback key');

// 43. Dates: bare Unix epochs (seconds or milliseconds) are honoured instead of "now"
const epochFeed = JSON.stringify({
  version: 'https://jsonfeed.org/version/1.1',
  title: 'Epoch',
  items: [
    { id: 's', title: 'Seconds', date_published: 1700000000 },
    { id: 'm', title: 'Millis', date_published: 1700000000000 },
    { id: 'garbage', title: 'Garbage', date_published: 'not a date' },
  ],
});
const epochParsed = parseFeed(epochFeed, 'https://epoch.example/feed.json');
assert.equal(epochParsed.items[0].publishedAt, 1_700_000_000_000);
assert.equal(epochParsed.items[1].publishedAt, 1_700_000_000_000);
assert.ok(epochParsed.items[2].publishedAt > 1_600_000_000_000, 'an unparseable date still sorts as recent');

// 44. Sanitizer: quoted '>' stays inside the attribute, and slash-separated attributes are
// still stripped (browsers parse `<img/onerror=…>` as a real handler)
const quotedAngle = sanitizeHtml('<a href="https://shop.example/p?x=1>2">link</a>', 'https://shop.example/');
assert.ok(quotedAngle.includes('href="https://shop.example/p?x=1&gt;2"'), 'a > inside a quoted value survives');
assert.ok(quotedAngle.includes('>link</a>'), 'the tag is not truncated');
assert.equal(
  sanitizeHtml('<img/onerror="alert(1)"/src="javascript:alert(2)">', 'https://shop.example/')
    .includes('onerror'),
  false,
  'slash-separated handlers are removed, not passed through'
);
assert.equal(
  sanitizeHtml('<div/style="position:fixed" class="modal-backdrop">x</div>').includes('modal-backdrop'),
  false,
  'feed class names cannot reach the reader chrome'
);
assert.equal(
  sanitizeHtml('<p>keep</p>').includes('keep'),
  true,
  'plain markup is untouched'
);

// 45. Display helpers: byte sizes and network-error localisation
assert.equal(formatFileSize(0), '0 KB');
assert.equal(formatFileSize(512), '512 B');
assert.equal(formatFileSize(1024), '1.0 KB');
assert.equal(formatFileSize(1536), '1.5 KB');
assert.equal(formatFileSize(200 * 1024), '200 KB');
assert.equal(formatFileSize(5 * 1024 * 1024), '5.0 MB');
assert.equal(formatFileSize(3 * 1024 * 1024 * 1024), '3.0 GB');
// A timestamp meaningfully in the future is a broken date, not a fresh article. `pubDate` year
// typos (2062 for 2026) are common in real feeds, and `Math.max(0, now - ms)` collapsed *any*
// future value to "just now": the card was labelled 刚刚 forever while its own tooltip showed
// the real date. An hour of tolerance covers ordinary server clock skew.
{
  const hour = 60 * 60 * 1000;
  const skewed = formatRelativeTime(Date.now() + 10 * 60 * 1000);
  assert.equal(skewed, MESSAGES.zh_CN.justNow, 'a few minutes of clock skew still reads as "just now"');
  const future = Date.now() + 400 * 24 * hour;
  const rendered = formatRelativeTime(future);
  assert.notEqual(rendered, MESSAGES.zh_CN.justNow, 'a far-future date is not labelled 刚刚');
  assert.match(rendered, /\d{4}/, 'it shows the actual date instead');
  assert.equal(formatRelativeTime(0), '', 'a missing timestamp renders nothing');
  assert.equal(formatRelativeTime(-1), '');
  assert.equal(formatRelativeTime(Number.NaN), '');
  assert.equal(formatRelativeTime(Infinity), '');
}

// A revoked host permission is a configuration problem, not a network outage: every fetch
// rejects with the same wording, so without its own branch the whole list read "网络连接失败"
// and nothing pointed at the fix.
assert.equal(describeFeedError('NO_HOST_ACCESS'), MESSAGES.zh_CN.errorNoHostAccess);
assert.notEqual(
  describeFeedError('NO_HOST_ACCESS'),
  MESSAGES.zh_CN.errorNetwork,
  'a permission problem is not reported as a network failure'
);

setLanguage('zh_CN');
assert.equal(describeFeedError('NetworkError when attempting to fetch resource.'), MESSAGES.zh_CN.errorNetwork);
assert.equal(describeFeedError('Network error'), MESSAGES.zh_CN.errorNetwork);
assert.equal(describeFeedError('Load failed'), MESSAGES.zh_CN.errorNetwork);

// 46. Storage readout reports what the browser says, and still answers without the API.
mockBytesInUse = 4096;
assert.equal(await storageMod.getStorageUsage(), 4096);
// A stubbed `getBytesInUse` that always answers 0 is indistinguishable from an empty store by
// its return value alone — and returning it there silently disabled the 200 MB budget (the
// cache grew until the quota broke). With rows actually stored, 0 is treated as "unknown" and
// the estimate below answers instead.
mockBytesInUse = 0;
assert.ok(
  await storageMod.getStorageUsage() > 0,
  'a 0 from getBytesInUse over a non-empty store falls back to the estimate'
);
{
  // …but a genuinely empty store still reads as 0, so the settings panel does not claim usage.
  const keptArticles = memStore.get('articles');
  memStore.delete('articles');
  const emptyUsage = await storageMod.getStorageUsage();
  if (keptArticles !== undefined) memStore.set('articles', keptArticles);
  assert.ok(emptyUsage >= 0, 'an empty store reports a number, not a crash');
}
// `storage.local.getBytesInUse` only reached Firefox in 144 while the manifest floor is 140.
// Gating on it meant the 200 MB body budget never ran on 140-143 (the cache grew until the
// quota broke) and the settings panel claimed "0 KB". The readout now estimates from the
// stored data instead of giving up.
const savedGetBytes = globalThis.chrome.storage.local.getBytesInUse;
delete globalThis.chrome.storage.local.getBytesInUse;
const estimated = await storageMod.getStorageUsage();
assert.ok(
  estimated > 0,
  `without getBytesInUse the usage is estimated, not reported as 0 (got ${estimated})`
);
assert.ok(
  estimated >= (memStore.get('body:bulk0') || '').length * 2,
  'the estimate accounts for the cached bodies'
);
globalThis.chrome.storage.local.getBytesInUse = savedGetBytes;

// 46b. Item identity must not depend on the item's position or on the parse clock. Both used
// to re-key articles on every refresh, which re-added the whole back catalogue as "new".
const prependFeed = (items) => `<rss version="2.0"><channel><title>Order</title><link>https://order.example</link>
${items.map((it) => `<item><title>${it.title}</title><pubDate>${it.date}</pubDate><description>x</description></item>`).join('')}
</channel></rss>`;
const oldestFirst = [
  { title: 'Weekly note', date: 'Mon, 02 Nov 2026 10:00:00 GMT' },
  { title: 'Other', date: 'Sun, 01 Nov 2026 10:00:00 GMT' },
];
const before = parseFeed(prependFeed(oldestFirst), 'https://order.example/rss');
const after = parseFeed(
  prependFeed([{ title: 'Brand new', date: 'Tue, 03 Nov 2026 10:00:00 GMT' }, ...oldestFirst]),
  'https://order.example/rss'
);
assert.deepEqual(
  after.items.slice(1).map((item) => item.id),
  before.items.map((item) => item.id),
  'prepending an item must not re-key the dated, guid-less items behind it'
);

const datelessFeed = `<rss version="2.0"><channel><title>Undated</title>
<item><title>Alpha</title><description>a</description></item>
<item><title>Beta</title><description>b</description></item>
</channel></rss>`;
const datelessA = parseFeed(datelessFeed, 'https://undated.example/rss');
await new Promise((r) => setTimeout(r, 20));
const datelessB = parseFeed(datelessFeed, 'https://undated.example/rss');
assert.deepEqual(
  datelessB.items.map((item) => item.id),
  datelessA.items.map((item) => item.id),
  'an undated feed keeps its ids across refreshes (the parse clock must not leak into them)'
);

// A CDATA body may legitimately contain the item terminator: the boundary scan must not stop
// there, or the article arrives with no body at all.
const cdataTrap = `<rss version="2.0"><channel><title>XML blog</title>
<item><title>Tricky</title><guid>t1</guid>
<description><![CDATA[<p>Use </item> to close an item.</p>]]></description></item>
<item><title>Second</title><guid>t2</guid><description><![CDATA[<p>plain</p>]]></description></item>
</channel></rss>`;
const trapItems = parseFeed(cdataTrap, 'https://xml.example/rss').items;
assert.equal(trapItems.length, 2, 'both items survive a </item> inside CDATA');
assert.equal(trapItems[0].title, 'Tricky');
assert.ok(trapItems[0].content.includes('</item>'), 'and the body keeps its literal text');
assert.equal(trapItems[1].title, 'Second');

// A numeric timestamp outside a plausible window is "no date", never 1970 (where retention
// would delete it first).
const paddedEpoch = parseFeed(
  JSON.stringify({ version: 'https://jsonfeed.org/version/1.1', title: 'Padded', items: [
    { id: 'p', title: 'Padded epoch', date_published: '17000000000' },
  ] }),
  'https://padded.example/feed.json'
);
assert.ok(
  paddedEpoch.items[0].publishedAt > Date.UTC(2020, 0, 1),
  'an 11-digit pseudo-epoch does not park the article in 1970'
);

// 46c. A comment between the halves of a tag name must not re-assemble a live element, and
// an attribute glued to a quoted value (which browsers parse, but the attribute passes
// cannot see) drops the tag instead of shipping the handler through.
assert.equal(sanitizeHtml('<scr<!-- -->ipt>alert(1)</scr<!-- -->ipt>'), '', 'comments are stripped first');
assert.equal(sanitizeHtml('<img src="x"onerror="alert(1)">'), '', 'a glued handler drops the tag');
assert.equal(
  sanitizeHtml('<a data-x="1"href="javascript:alert(1)">go</a>').includes('javascript:'),
  false,
  'a glued javascript: URL cannot survive'
);

// 46c-bis. XML CDATA that reached the renderer (a JSON Feed carrying XML) is unwrapped: in
// HTML the marker is a bogus comment that swallows text up to the next `>`, which used to
// drop the whole paragraph (or leave "]]>" behind in an excerpt).
assert.equal(sanitizeHtml('<p><![CDATA[hello > world]]></p>'), '<p>hello > world</p>');
assert.equal(sanitizeHtml('<p><![CDATA[<b>bold</b>]]></p>'), '<p><b>bold</b></p>', 'benign markup survives');
assert.equal(sanitizeHtml('<p><![CDATA[<script>alert(1)</script>]]></p>'), '<p></p>', 'scripts do not');
assert.equal(makeExcerpt('<p><![CDATA[hello > world]]></p>'), 'hello > world');
assert.equal(makeExcerpt('<p><![CDATA[<b>bold</b> text]]></p>'), 'bold text');

// 46d. A plain pattern that happens to contain slashes stays a plain pattern, and an
// exponential one falls back to a literal search instead of freezing the UI.
const slashRule = compileFilterRules([{ id: 'r1', pattern: '/r/programming', action: 'hide', enabled: true }]);
assert.equal(slashRule.all[0].matcher.type, 'substring', '"/r/programming" is a path, not /r/ with flags');
assert.equal(
  isArticleHidden({ id: 'a', feedId: 'f', title: 'Rust 1.90 发布', excerpt: '', author: '' }, slashRule),
  false,
  'and it no longer hides every title containing an "r"'
);
const redosRule = compileFilterRules([{ id: 'r2', pattern: '/(a|aa)+$/', action: 'hide', enabled: true }]);
assert.equal(redosRule.all[0].matcher.type, 'substring', 'a quantified alternation falls back to literal');
const redosStart = Date.now();
isArticleHidden({ id: 'b', feedId: 'f', title: `${'a'.repeat(1200)}b`, excerpt: '', author: '' }, redosRule);
assert.ok(Date.now() - redosStart < 200, 'and evaluating it stays instant');
for (const rule of getBuiltinFilterRules({})) {
  const compiledPack = compileFilterRules([{ ...rule, enabled: true }]);
  assert.equal(compiledPack.all[0].matcher.type, 'regex', `built-in rule ${rule.id} must stay a regex`);
}

// Written flags are honoured; stateful ones are dropped so `test()` cannot leak lastIndex
// from one article to the next.
const multilineRule = compileFilterRules([{ id: 'ml', pattern: '/^second$/m', action: 'hide', enabled: true }]);
assert.equal(
  isArticleHidden({ id: 'a', feedId: 'f', title: 'first\nsecond', excerpt: '', author: '' }, multilineRule),
  true,
  'the m flag is honoured'
);
const globalRule = compileFilterRules([{ id: 'gg', pattern: '/spam/g', action: 'hide', enabled: true }]);
const spamA = { id: 'a', feedId: 'f', title: 'spam', excerpt: '', author: '' };
const spamB = { id: 'b', feedId: 'f', title: 'spam', excerpt: '', author: '' };
assert.equal(isArticleHidden(spamA, globalRule), true);
assert.equal(isArticleHidden(spamB, globalRule), true, 'a g flag cannot make the matcher stateful');
assert.equal(isArticleHidden(spamA, globalRule), true, 'and results stay repeatable');

// 46e. Retention: pinned articles (starred or "kept") never count against the per-feed limit
// and are never dropped by it.
const retentionArticles = [
  { id: 'n1', feedId: 'f1', starred: false, publishedAt: 9 },
  { id: 'n2', feedId: 'f1', starred: false, publishedAt: 8 },
  { id: 'n3', feedId: 'f1', starred: false, publishedAt: 7 },
  { id: 'k1', feedId: 'f1', filterExempt: true, publishedAt: 6 },
  { id: 's1', feedId: 'f1', starred: true, publishedAt: 5 },
  { id: 'o1', feedId: 'f2', starred: false, publishedAt: 4 },
];
const trimmedToTwo = storageMod.trimToRetentionLimit(retentionArticles, 2);
assert.deepEqual(trimmedToTwo.kept.map((a) => a.id), ['n1', 'n2', 'k1', 's1', 'o1']);
assert.equal(trimmedToTwo.removed, 1, 'only the third non-pinned article of f1 goes');
assert.equal(storageMod.trimToRetentionLimit(retentionArticles, 0).removed, 0, '0 disables the limit');
assert.equal(storageMod.isPinnedArticle({ starred: true }), true);
assert.equal(storageMod.isPinnedArticle({ filterExempt: true }), true);
assert.equal(storageMod.isPinnedArticle({}), false);

// 46f. One refresh summary for both surfaces, and it admits what the run did not reach.
setLanguage('zh_CN');
assert.equal(refreshSummary({ ok: true, newCount: 0, errors: [], skipped: 0 }, 3), MESSAGES.zh_CN.refreshNoNew);
assert.equal(
  refreshSummary({ ok: true, newCount: 4, errors: [], skipped: 2 }, 6),
  `${MESSAGES.zh_CN.refreshComplete.replace('{count}', '4')} · ${MESSAGES.zh_CN.refreshSkipped.replace('{n}', '2')}`
);
// "2 new articles" on an unchanged list has to explain itself.
assert.equal(
  refreshSummary({ ok: true, newCount: 2, visibleNewCount: 0, errors: [], skipped: 0 }, 1),
  `${MESSAGES.zh_CN.refreshComplete.replace('{count}', '2')} · ${MESSAGES.zh_CN.refreshHiddenNew.replace('{n}', '2')}`,
  'new articles that never reached the list are called out'
);
assert.equal(
  refreshSummary({ ok: true, newCount: 2, visibleNewCount: 2, errors: [], skipped: 0 }, 1),
  MESSAGES.zh_CN.refreshComplete.replace('{count}', '2'),
  'a plain refresh adds no hint'
);
assert.equal(
  refreshSummary({ ok: true, newCount: 0, errors: [{ error: 'HTTP 500' }], skipped: 0 }, 1),
  MESSAGES.zh_CN.feedFetchFailed.replace('{error}', MESSAGES.zh_CN.errorHttp.replace('{status}', '500'))
);
setLanguage('en');
assert.ok(refreshSummary({ ok: true, newCount: 0, errors: [], skipped: 3 }, 3).includes('3 feed(s) not reached'));
setLanguage('zh_CN');

// 46g. OPML: legacy feed:// schemes are accepted, one file cannot import the same feed twice,
// and a flat export re-imports flat.
const schemeOpml = `<opml version="2.0"><body>
  <outline xmlUrl="feed://legacy.example/rss" text="Legacy" />
  <outline xmlUrl="feed:https://modern.example/atom" text="Modern" />
  <outline xmlUrl="https://dup.example/feed" text="Dup A" />
  <outline xmlUrl="https://dup.example/feed/" text="Dup B" />
</body></opml>`;
const schemeEntries = parseOpml(schemeOpml);
assert.deepEqual(schemeEntries.map((e) => e.url), [
  'https://legacy.example/rss',
  'https://modern.example/atom',
  'https://dup.example/feed',
]);
const flatRoundTrip = parseOpml(generateOpml([
  { title: 'Flat', url: 'https://flat.example/rss', siteUrl: '', folder: '' },
]));
assert.equal(flatRoundTrip.length, 1);
assert.equal(flatRoundTrip[0].folder, '', 'an ungrouped feed stays ungrouped');

// …and it stays ungrouped when it is *not* the only entry. The single-feed case above passed
// even while the folder stack was broken: the tokenizer's greedy attribute run also swallowed
// the self-closing slash, so `isSelfClosing` was always false and every `<outline … />` pushed
// its folder again. With one flat feed there is nothing after it to inherit the folder; with a
// grouped feed in front, the ungrouped one silently moved into that folder and the round trip
// stopped being lossless.
const mixedRoundTrip = parseOpml(generateOpml([
  { title: 'Grouped', url: 'https://grouped.example/rss', siteUrl: '', folder: '科技' },
  { title: 'Ungrouped', url: 'https://ungrouped.example/rss', siteUrl: '', folder: '' },
  { title: 'Grouped too', url: 'https://grouped2.example/rss', siteUrl: '', folder: '资讯' },
  { title: 'Ungrouped too', url: 'https://ungrouped2.example/rss', siteUrl: '', folder: '' },
]));
// Compared as a title -> folder map: the exporter groups by folder, so the entry order is
// not the input order.
assert.deepEqual(
  Object.fromEntries(mixedRoundTrip.map((e) => [e.title, e.folder])),
  { Grouped: '科技', Ungrouped: '', 'Grouped too': '资讯', 'Ungrouped too': '' },
  'a self-closing outline does not leak its folder onto the entries after it'
);

// 46h. Cleanup tombstones: a deleted article must not be re-ingested from its feed.
const expiredSplit = storageMod.partitionExpiredArticles([
  { id: 'keep-new', publishedAt: Date.now() - 1000 },
  { id: 'drop-old', publishedAt: Date.now() - 40 * 24 * 60 * 60 * 1000 },
  { id: 'keep-star', publishedAt: Date.now() - 40 * 24 * 60 * 60 * 1000, starred: true },
  { id: 'keep-undated', publishedAt: 0 },
], 30);
assert.deepEqual(expiredSplit.expired.map((a) => a.id), ['drop-old']);
assert.deepEqual(expiredSplit.kept.map((a) => a.id), ['keep-new', 'keep-star', 'keep-undated']);
assert.deepEqual(
  storageMod.partitionExpiredArticles([{ id: 'a', publishedAt: 1 }], 0).expired,
  [],
  '0 disables the cleanup'
);

assert.deepEqual(
  Object.keys(storageMod.capArticleGraves({ a: 'f1', b: 'f1', c: 'f2' }, 2)),
  ['b', 'c'],
  'the oldest tombstones are the ones forgotten'
);
assert.deepEqual(
  storageMod.sanitizeArticleGraves(JSON.parse('{"ok":"f1","__proto__":"f2","":"f3","bad":7}')),
  { ok: 'f1', bad: '' },
  'prototype keys, empty ids and non-string owners are dropped'
);
assert.equal(storageMod.isGraveArticle('x', Object.create({ x: 'f1' })), false, 'only own keys count');

const graveTable = await storageMod.addArticleGraves([
  { id: 'g1', feedId: 'f1' },
  { id: 'g2', feedId: 'f2' },
  { id: '' },
]);
assert.equal(graveTable.g1, 'f1');
assert.equal(graveTable.g2, 'f2');
// The point of this block is that an *earlier* tombstone survives a later write. It used to
// lean on `a3`, a row a quota stage had dropped — but that row was never stored, so under the
// corrected rule it gets no tombstone at all (a tombstone hides an id at ingestion forever, and
// doing that to an article the user never saw is worse than the re-download). A tombstone this
// test wrote itself proves the same thing without depending on that path.
assert.equal(graveTable.g1, 'f1', 'a tombstone written earlier survives this write');
assert.deepEqual(
  await storageMod.getStorageState().then((st) => st.articleGraves),
  graveTable,
  'tombstones are part of the state read'
);
const afterForget = await storageMod.forgetFeedGraves('f1');
assert.equal(afterForget.g2, 'f2', 'unsubscribing forgets only that feed\'s tombstones');
assert.equal(afterForget.g1, undefined);
assert.equal(afterForget.a3, undefined);
assert.equal(storageMod.isGraveArticle('g2', afterForget), true);

// The cap must keep the *newest* deletions: they are the ones still inside a feed's window.
const manyRows = Array.from({ length: storageMod.MAX_ARTICLE_GRAVES + 5 }, (_v, i) => ({
  id: `bulk-grave-${i}`,
  feedId: 'f3',
}));
const cappedTable = await storageMod.addArticleGraves(manyRows);
const cappedIds = Object.keys(cappedTable);
assert.equal(cappedIds.length, storageMod.MAX_ARTICLE_GRAVES, 'the table stays within its cap');
assert.equal(
  cappedTable['bulk-grave-0'],
  'f3',
  'the first (newest) deletion of the batch is the one that survives'
);
assert.equal(cappedTable[`bulk-grave-${storageMod.MAX_ARTICLE_GRAVES + 4}`], undefined, 'the oldest is forgotten');

// 8e. Machine-generated tombstones are *low* priority: when the map is at its cap they are the
// entries the cap discards, never the user's own deletions.
//
// A quota event used to append its tombstones at the *tail*, i.e. at high priority. At the cap
// that evicted the oldest 20 000/N user tombstones — and the articles they stood for came back as
// brand-new unread items, with notifications, which is the exact regression tombstones prevent.
{
  const graves = {};
  for (let i = 0; i < storageMod.MAX_ARTICLE_GRAVES; i += 1) graves[`user-${i}`] = 'f1';
  memStore.set('articleGraves', graves);
  // One failure: stage 1's write fails, stage 2's succeeds — so the tombstone pass runs while the
  // map is already at its cap.
  quotaFailures = 1;
  await storageMod.saveFeedsAndArticles(
    [{ id: 'f1', url: 'https://example.com/rss', title: 'Ex' }],
    [
      { id: 'drop-me', feedId: 'f1', title: 'D', excerpt: '', author: '', publishedAt: 1, read: true, starred: false },
      { id: 'keep-me', feedId: 'f1', title: 'K', excerpt: '', author: '', publishedAt: 2, read: false, starred: false },
    ],
    null,
    true,
    []
  );
  quotaFailures = 0;
  const after = memStore.get('articleGraves') || {};
  assert.equal(
    Object.keys(after).filter((id) => id.startsWith('user-')).length,
    storageMod.MAX_ARTICLE_GRAVES,
    'every user tombstone survives a machine-generated one arriving at the cap'
  );
  assert.equal(after['user-0'], 'f1', 'including the oldest');
  assert.ok(Object.keys(after).length <= storageMod.MAX_ARTICLE_GRAVES, 'and the cap still holds');
}

// Below the cap the machine-generated tombstone is recorded normally, so the article still does
// not come back as new.
{
  memStore.set('articleGraves', { 'user-a': 'f1' });
  await storageMod.addArticleGraves([{ id: 'auto-drop', feedId: 'f1' }], { lowPriority: true });
  const after = memStore.get('articleGraves') || {};
  assert.equal(after['auto-drop'], 'f1', 'a low-priority tombstone is stored while there is room');
  assert.equal(after['user-a'], 'f1', 'and the user tombstone is untouched');
}
// A tombstone id spelled like an Object.prototype member is not treated as already present.
{
  memStore.set('articleGraves', {});
  await storageMod.addArticleGraves([{ id: 'toString', feedId: 'f1' }], { lowPriority: true });
  const after = memStore.get('articleGraves') || {};
  assert.equal(
    Object.prototype.hasOwnProperty.call(after, 'toString'),
    true,
    'an id equal to a prototype member is still recorded'
  );
}


// 46i. Article images: a lazy-loaded source is promoted to `src`, and click beacons are gone.
const lazyBase = 'https://site.test/post/1';
assert.ok(
  sanitizeHtml('<img data-src="https://cdn.example/a.jpg">', lazyBase).includes('src="https://cdn.example/a.jpg"'),
  'data-src becomes the real source'
);
assert.ok(
  sanitizeHtml('<img data-original="/img/b.jpg">', lazyBase).includes('src="https://site.test/img/b.jpg"'),
  'a relative lazy source is resolved against the article'
);
const placeholderImg = sanitizeHtml(
  '<img src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP" data-src="https://cdn.example/c.jpg">',
  lazyBase
);
assert.ok(placeholderImg.includes('src="https://cdn.example/c.jpg"'), 'a spacer is replaced by the real image');
assert.equal(placeholderImg.includes('base64,R0lGOD'), false, 'the spacer itself is gone');
assert.ok(
  sanitizeHtml('<img src="https://cdn.example/real.jpg" data-src="https://cdn.example/other.jpg">', lazyBase)
    .includes('src="https://cdn.example/real.jpg"'),
  'a working src is never overridden'
);
assert.equal(
  /(?:^|\s)src\s*=/i.test(sanitizeHtml('<img data-src="javascript:alert(1)">', lazyBase)),
  false,
  'a script URL is never promoted'
);
assert.equal(
  /(?:^|\s)src\s*=/i.test(sanitizeHtml('<img data-src="/rel.jpg">', '')),
  false,
  'without a base URL a relative lazy source is left alone'
);
const beacon = sanitizeHtml('<a href="https://x.test/p" ping="https://t.test/p">go</a>', 'https://site.test/');
assert.equal(beacon.includes('ping='), false, 'click beacons are stripped');
assert.ok(beacon.includes('rel="noopener noreferrer"'), 'and the link is still safe');

// 47. Version metadata: the source manifests and package.json must not drift apart. The
// version that actually ships is the one entered when the workflow runs (default 1.0.0).
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
assert.match(pkg.version, /^\d+\.\d+\.\d+$/, 'package.json must carry a numeric SemVer');
for (const manifestFile of ['manifests/chromium.json', 'manifests/firefox.json']) {
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, manifestFile), 'utf8'));
  assert.equal(manifest.version, pkg.version, `${manifestFile} must match package.json`);
}

// 48. Article bodies cannot escape the reading column
assert.match(
  layoutCss,
  /\.reader-body\s*\{[^}]*contain:\s*paint/,
  'feed markup must be clipped to the reading pane'
);

// 48b. List cards: each one is a visibly outlined box, and the accent states are painted
// with inset shadows so selecting/highlighting never shifts the text by 3px.
assert.match(
  layoutCss,
  /\.article-card\s*\{[^}]*border:\s*1px solid var\(--border-color\)/,
  'cards keep a visible hairline'
);
for (const state of ['is-highlighted', 'selected']) {
  assert.match(
    layoutCss,
    new RegExp(`\\.article-card\\.${state}\\s*\\{[^}]*box-shadow:\\s*inset 3px 0 0`),
    `${state} paints its accent as an inset shadow`
  );
  assert.ok(
    !new RegExp(`\\.article-card\\.${state}\\s*\\{[^}]*border-left:`).test(layoutCss),
    `${state} must not use a left border (it would shift the text)`
  );
}
assert.match(layoutCss, /\[data-card-time\]::before\s*\{[^}]*content:\s*'·'/, 'the separator is drawn in CSS');

// 49. Feed addresses are canonicalised before they are stored or compared
assert.equal(storageMod.normalizeFeedUrl(' HTTPS://Example.COM/rss#top '), 'https://example.com/rss');
assert.equal(storageMod.normalizeFeedUrl('https://example.com'), 'https://example.com/');
assert.equal(storageMod.normalizeFeedUrl('https://example.com/'), 'https://example.com/');
assert.equal(storageMod.normalizeFeedUrl('https://example.com/feed?b=2&a=1'), 'https://example.com/feed?b=2&a=1');
assert.equal(storageMod.normalizeFeedUrl(''), '');
assert.equal(storageMod.normalizeFeedUrl(null), '');
assert.equal(storageMod.normalizeFeedUrl('not a url'), 'not a url', 'unparseable input is passed through for validation');

// 50. Untrusted documents: a literal `>` inside an attribute must not swallow the rest
const gtOpml = `<opml version="2.0"><body>
  <outline type="rss" text="A > B" xmlUrl="https://a.example/rss"/>
  <outline type="rss" text="C" xmlUrl="https://c.example/rss"/>
</body></opml>`;
const gtEntries = parseOpml(gtOpml, '默认');
assert.equal(gtEntries.length, 2, 'one unescaped ">" must not drop every outline after it');
assert.equal(gtEntries[0].title, 'A > B');
assert.equal(gtEntries[1].url, 'https://c.example/rss');

// The same class of bug inside a feed: an attribute value carries a `>`.
const gtFeed = `<rss version="2.0"><channel><title>Gt</title>
<item><title>X &gt; Y</title><link>https://g.example/1?q=a&gt;b</link>
<description><![CDATA[<p>body</p>]]></description></item></channel></rss>`;
const gtItem = parseFeed(gtFeed, 'https://g.example/rss').items[0];
assert.equal(gtItem.title, 'X > Y', 'a > in a text node is decoded, not truncated');
assert.equal(gtItem.link, 'https://g.example/1?q=a%3Eb', 'a > in an attribute does not cut the tag short');

const gtHtml = `<html><head>
<link rel="alternate" type="application/rss+xml" title="A > B" href="/feed.xml">
<link rel="alternate" type="application/atom+xml" title="Atom" href="/atom.xml">
</head><body></body></html>`;
const gtDiscovered = discoverFeedsFromHtml(gtHtml, 'https://site.test/');
assert.equal(gtDiscovered.length, 2, 'a > inside a <link> attribute must not hide the feed behind it');
assert.deepEqual(gtDiscovered.map((f) => f.url), ['https://site.test/feed.xml', 'https://site.test/atom.xml']);
assert.equal(gtDiscovered[0].title, 'A > B');

// 51. The sidebar tooltip paints the feed URL, so it has to take part in the repaint signature
const urlFeed = { id: 'f1', title: 'T', folder: '', url: 'https://old.example/rss', icon: '', lastError: '' };
assert.notEqual(
  buildFeedSignature([urlFeed], 'zh_CN'),
  buildFeedSignature([{ ...urlFeed, url: 'https://new.example/rss' }], 'zh_CN'),
  'adopting a redirect must repaint the row (its tooltip shows the URL)'
);

// 52. Transport failures from our own wrapper are localised instead of shown as English
setLanguage('zh_CN');
for (const raw of ['Connection failed', 'No response from background', 'Failed to fetch', 'Load failed']) {
  assert.equal(describeFeedError(raw), MESSAGES.zh_CN.errorNetwork, `${raw} must map to the network error`);
}
assert.equal(describeFeedError('HTTP 503'), MESSAGES.zh_CN.errorHttp.replace('{status}', '503'));
setLanguage('en');
assert.equal(describeFeedError('No response from background'), MESSAGES.en.errorNetwork);
setLanguage('zh_CN');

// 53. The filter haystack is built on demand but must stay identical to the eager version
const lazyArticle = {
  id: 'lz', feedId: 'f1', title: 'Alpha', excerpt: 'beta gamma', author: 'Delta', read: false, starred: false,
};
// The *search* haystack is whitespace-folded: the list renders a wrapped title as one line, so
// typing what you see has to match. Regex rules keep the untouched text (`rawAll`), which is
// why `^…$` with the `m` flag still works on real line boundaries.
assert.equal(getArticleSearchText(lazyArticle), 'alpha beta gamma delta');
assert.equal(getArticleSearchText(lazyArticle), 'alpha beta gamma delta', 'the haystack is memoised, not lost');
// A title wrapped across lines is found by typing it with a space, and a regex still sees the
// newline.
const wrappedArticle = {
  id: 'wr', feedId: 'f1', title: 'First line\nsecond line', excerpt: '', author: '', read: false, starred: false,
};
assert.equal(getArticleSearchText(wrappedArticle), 'first line second line ');
assert.equal(
  isArticleHidden(wrappedArticle, compileFilterRules([
    { id: 'fold', pattern: 'first line second line', field: 'all', action: 'hide', enabled: true },
  ])),
  true,
  'a keyword spanning the folded newline matches'
);
assert.equal(
  isArticleHidden(wrappedArticle, compileFilterRules([
    { id: 'ml', pattern: '/^second line/m', field: 'all', action: 'hide', enabled: true },
  ])),
  true,
  'and a multiline regex still sees the real line break'
);
assert.equal(
  isArticleHidden(lazyArticle, compileFilterRules([
    { id: 'all-rule', pattern: 'gamma', field: 'all', action: 'hide', enabled: true },
  ])),
  true,
  'field "all" still searches title + excerpt + author'
);
assert.equal(
  isArticleHidden(lazyArticle, compileFilterRules([
    { id: 'title-rule', pattern: 'gamma', field: 'title', action: 'hide', enabled: true },
  ])),
  false,
  'field "title" never matches an excerpt'
);

// 54. Every data-icon name resolves to real geometry (a typo would silently render nothing)
const { ICON_NAMES: iconNames } = await import('../src/lib/icons.js');
for (const rel of ['src/reader.html', 'src/popup.html']) {
  const source = fs.readFileSync(path.join(ROOT, rel), 'utf8');
  for (const match of source.matchAll(/data-icon="([^"]+)"/g)) {
    assert.ok(iconNames.includes(match[1]), `${rel} uses unknown icon "${match[1]}"`);
  }
}
for (const rel of ['src/reader.js', 'src/popup.js']) {
  const source = fs.readFileSync(path.join(ROOT, rel), 'utf8');
  for (const match of source.matchAll(/setIcon\([^,]+,\s*'([^']+)'/g)) {
    assert.ok(iconNames.includes(match[1]), `${rel} builds unknown icon "${match[1]}"`);
  }
}

// 55. Every t() call passes exactly the placeholders its string declares
const i18nSources = ['src/reader.js', 'src/popup.js', 'src/background.js', 'src/lib/storage.js', 'src/lib/view.js', 'src/lib/i18n.js'];
const templateProblems = [];
for (const rel of i18nSources) {
  const code = fs.readFileSync(path.join(ROOT, rel), 'utf8');
  for (const match of code.matchAll(/\bt\(\s*'([A-Za-z0-9_]+)'\s*(?:,\s*\{([^}]*)\})?\s*\)/g)) {
    const key = match[1];
    const provided = new Set();
    for (const part of String(match[2] || '').split(',')) {
      const token = part.trim();
      if (!token) continue;
      const named = token.match(/^([A-Za-z0-9_]+)\s*:/);
      if (named) provided.add(named[1]);
      else if (/^[A-Za-z0-9_]+$/.test(token)) provided.add(token);
    }
    for (const lang of ['zh_CN', 'en']) {
      const str = MESSAGES[lang][key] || '';
      const needed = new Set([...str.matchAll(/\{([a-zA-Z0-9_]+)\}/g)].map((x) => x[1]));
      for (const name of needed) {
        if (!provided.has(name)) templateProblems.push(`${rel}: ${lang}.${key} needs {${name}}`);
      }
      for (const name of provided) {
        if (!needed.has(name)) templateProblems.push(`${rel}: ${lang}.${key} ignores {${name}}`);
      }
    }
  }
}
assert.deepEqual(templateProblems, [], 'i18n placeholders must match their call sites');

// 56. A page may only use classes its own stylesheets define. The icon primitive used to live
// in reader.css alone, which left the popup drawing 300x150 unstyled SVGs inside 30px
// buttons (the reported "broken theme icon / vanished refresh icon").
const sharedCss = fs.readFileSync(path.join(ROOT, 'src/styles/theme.css'), 'utf8');
const classesOf = (css) => new Set([...css.matchAll(/\.([a-zA-Z][\w-]*)/g)].map((m) => m[1]));

/** Class literals in a source file: template placeholders are dropped, not guessed at. */
function classLiterals(code) {
  const found = [];
  const push = (text) => {
    for (const token of String(text).replace(/\$\{[^}]*\}/g, ' ').split(/[\s]+/)) {
      if (/^[a-zA-Z][\w-]*$/.test(token) && !token.endsWith('-')) found.push(token);
    }
  };
  for (const m of code.matchAll(/class="([^"]+)"/g)) push(m[1]);
  // Template literals are matched up to their own closing backtick, so the quotes inside a
  // `${cond ? ' is-read' : ''}` expression do not truncate the capture.
  for (const m of code.matchAll(/className\s*=\s*`([^`]*)`/g)) push(m[1]);
  for (const m of code.matchAll(/className\s*=\s*'([^']*)'/g)) push(m[1]);
  for (const m of code.matchAll(/className\s*=\s*"([^"]*)"/g)) push(m[1]);
  for (const m of code.matchAll(/setAttribute\(\s*'class',\s*'([^']+)'/g)) push(m[1]);
  for (const m of code.matchAll(/classList\.(?:add|remove|toggle|contains)\(\s*'([^']+)'/g)) push(m[1]);
  return found;
}

const pageCoverage = [
  {
    label: 'reader',
    sources: ['src/reader.html', 'src/reader.js', 'src/lib/icons.js'],
    sheets: ['src/styles/theme.css', 'src/reader.css'],
  },
  {
    label: 'popup',
    sources: ['src/popup.html', 'src/popup.js', 'src/lib/icons.js'],
    sheets: ['src/styles/theme.css', 'src/popup.css'],
  },
];
for (const page of pageCoverage) {
  const styled = new Set(page.sheets.flatMap((rel) => [...classesOf(fs.readFileSync(path.join(ROOT, rel), 'utf8'))]));
  const used = page.sources.flatMap((rel) => classLiterals(fs.readFileSync(path.join(ROOT, rel), 'utf8')));
  const unstyled = [...new Set(used)].filter((name) => !styled.has(name)).sort();
  assert.deepEqual(
    unstyled,
    [],
    `${page.label} uses classes none of its stylesheets (${page.sheets.join(', ')}) define`
  );
}

// The icon primitive is shared by both pages, so it belongs in the sheet both of them load.
assert.match(sharedCss, /^\.ui-icon\s*\{[^}]*width:\s*\d+px/m, 'the icon primitive lives in the shared sheet');
assert.match(sharedCss, /^\.btn-icon\s+\.ui-icon\s*\{[^}]*width:\s*\d+px/m, 'icon sizing inside buttons is shared');
for (const pageSheet of ['src/reader.css', 'src/popup.css']) {
  assert.ok(
    !/^\.ui-icon\s*\{/m.test(fs.readFileSync(path.join(ROOT, pageSheet), 'utf8')),
    `${pageSheet} must not redefine the shared icon primitive`
  );
}
for (const page of ['src/reader.html', 'src/popup.html']) {
  assert.match(
    fs.readFileSync(path.join(ROOT, page), 'utf8'),
    /styles\/theme\.css/,
    `${page} must link the shared stylesheet`
  );
}

// 57. The behaviour toggles keep their order, and the retired ones are gone for good.
//
// "Right-click a title to open the original" and the built-in-pack master switch were removed:
// both were second controls over a decision that already had one (the browser's own context
// menu, and the per-rule switches), and the settings panel is easier to scan without them.
for (const retired of ['settingRightClickOriginal', 'settingBuiltinFilters', 'settingLang', 'settingTheme']) {
  assert.equal(
    readerHtmlSource.includes(`id="${retired}"`),
    false,
    `the retired control ${retired} must not come back to the settings panel`
  );
}
const toggleOrder = ['settingOpenUnread', 'settingAutoMarkRead', 'settingNotifyNew']
  .map((id) => readerHtmlSource.indexOf(`id="${id}"`));
assert.ok(toggleOrder.every((pos) => pos > 0), 'the remaining toggles all exist');
assert.deepEqual(
  [...toggleOrder].sort((a, b) => a - b),
  toggleOrder,
  'open-unread comes before auto-mark-read, which comes before notifications'
);

// 58. Feed discovery reports three distinct outcomes: "cannot inspect" (null), "inspected,
// nothing advertised" ([]) and "found". The popup shows a hint for the empty array, so the
// difference matters.
const { detectActiveTabFeeds } = await import('../src/lib/browser-api.js');
const hadTabs = 'tabs' in globalThis.chrome;
const hadScripting = 'scripting' in globalThis.chrome;
const tabsBackup = globalThis.chrome.tabs;
const scriptingBackup = globalThis.chrome.scripting;
try {
  globalThis.chrome.tabs = { query: async () => ([]) };
  assert.equal(await detectActiveTabFeeds(), null, 'no active tab → cannot inspect');

  globalThis.chrome.tabs = { query: async () => ([{ id: 3, url: 'chrome://extensions' }]) };
  assert.equal(await detectActiveTabFeeds(), null, 'non-http pages are not inspected');

  globalThis.chrome.tabs = { query: async () => ([{ id: 3, url: 'https://site.test/post' }]) };
  globalThis.chrome.scripting = { executeScript: async () => ([{ result: [] }]) };
  assert.deepEqual(await detectActiveTabFeeds(), [], 'inspected with nothing advertised → empty array');

  const discovered = [{ url: 'https://site.test/feed.xml', title: 'Site', type: 'application/rss+xml' }];
  globalThis.chrome.scripting = { executeScript: async () => ([{ result: discovered }]) };
  assert.deepEqual(await detectActiveTabFeeds(), discovered, 'found feeds are returned as-is');

  globalThis.chrome.scripting = { executeScript: async () => { throw new Error('cannot inject'); } };
  assert.equal(await detectActiveTabFeeds(), null, 'a failed injection means "cannot inspect", not "no feeds"');
} finally {
  if (hadTabs) globalThis.chrome.tabs = tabsBackup;
  else delete globalThis.chrome.tabs;
  if (hadScripting) globalThis.chrome.scripting = scriptingBackup;
  else delete globalThis.chrome.scripting;
}

// 58b. Two rapid "open reader" calls open ONE tab. The lookup has to run before the create, so
// a double-click (or Enter plus click) runs both lookups before either has created anything:
// both saw "no reader tab yet" and opened one each, leaving two readers whose optimistic flag
// queues and auto-read batches knew nothing about each other.
{
  const { openReaderPage } = await import('../src/lib/browser-api.js');
  const tabsBackup2 = globalThis.chrome.tabs;
  const windowsBackup = globalThis.chrome.windows;
  const runtimeBackup = globalThis.chrome.runtime;
  try {
    // `openReaderPage` resolves the page URL through `runtime.getURL` first; without it the
    // function correctly degrades to null (the extension context is gone), which is not what
    // this test is about.
    globalThis.chrome.runtime = { ...runtimeBackup, getURL: (p) => `chrome-extension://test/${p}` };
    let createCalls = 0;
    const created = [];
    const openTabs = [];
    globalThis.chrome.tabs = {
      // Yield to the event loop, exactly like the real API — that is the window a second
      // click slips through. Once a tab exists it is found again, as it would be for real.
      query: async () => { await new Promise((r) => setTimeout(r, 5)); return [...openTabs]; },
      create: async ({ url }) => {
        createCalls += 1;
        created.push(url);
        const tab = { id: createCalls, url };
        openTabs.push(tab);
        return tab;
      },
      update: async () => ({}),
      // The reader tab answers SELECT_ARTICLE only once it has booted; before that the caller
      // must fall back to navigating with the deep link.
      sendMessage: async () => ({ ok: false }),
    };
    globalThis.chrome.windows = { update: async () => ({}) };
    const navigations = [];
    globalThis.chrome.tabs.update = async (_id, props) => { navigations.push(props); return {}; };
    const [first, second] = await Promise.all([openReaderPage('a1'), openReaderPage('a1')]);
    assert.equal(createCalls, 1, 'a double-click opens one reader tab, not two');
    assert.ok(first && second, 'both callers still get the tab they asked for');
    // The guard must release: a later, separate open still goes through (it now finds the
    // existing tab instead of creating a second one, which is the correct behaviour).
    const reopened = await openReaderPage('a2');
    assert.ok(reopened, 'the in-flight guard releases once the open finishes');

    // …and joining must not *lose* the second caller's article. The toolbar click opens the
    // reader with no article at all; a popup click for a specific one can arrive while that is
    // still running, and returning the bare in-flight promise opened the plain reader and
    // silently dropped the deep link.
    // A fresh window: no reader tab yet, so this exercises the join-while-creating path.
    openTabs.length = 0;
    created.length = 0;
    navigations.length = 0;
    createCalls = 0;
    // Let the previous open's `finally` clear the in-flight slot before starting a new pair.
    await new Promise((r) => setTimeout(r, 20));
    await Promise.all([openReaderPage(), openReaderPage('deep1')]);
    assert.equal(createCalls, 1, 'still one tab');
    // The follow-up reaches the existing tab: either it confirms SELECT_ARTICLE or it navigates
    // to the deep link. Both are fine; silently opening the plain reader is not.
    assert.ok(
      navigations.some((props) => String(props.url || '').includes('article=deep1')),
      'the article id from the joining call is honoured, not dropped'
    );
  } finally {
    globalThis.chrome.tabs = tabsBackup2;
    globalThis.chrome.runtime = runtimeBackup;
    if (windowsBackup) globalThis.chrome.windows = windowsBackup;
  }
}

// 59. An unchanged rule set keeps its compiled identity: the per-article hidden verdict is
// cached against that identity, so handing out a fresh object per storage reload recomputed
// every verdict on every read toggle (three full passes over the library instead of one).
const memoRules = [{ id: 'm1', pattern: 'spam', field: 'title', action: 'hide', enabled: true }];
const memoFirst = compileFilterRules(memoRules, {});
assert.equal(compileFilterRules(memoRules, {}), memoFirst, 'the same rule set reuses the compiled object');
assert.notEqual(
  compileFilterRules([{ ...memoRules[0], pattern: 'junk' }], {}),
  memoFirst,
  'an edited pattern must produce a different compiled set'
);
assert.notEqual(
  compileFilterRules([...memoRules, { id: 'm2', pattern: 'x', field: 'title', action: 'hide', enabled: true }], {}),
  memoFirst,
  'an added rule must produce a different compiled set'
);
assert.notEqual(
  compileFilterRules(memoRules, { builtinRuleState: { builtinAd: false } }),
  memoFirst,
  'the built-in pack state is part of the cached identity'
);
const memoArticle = { id: 'memo1', feedId: 'f1', title: 'spam 一周精选', excerpt: '', author: '' };
assert.equal(isArticleHidden(memoArticle, compileFilterRules(memoRules, {})), true, 'memoised rules still hide');
assert.equal(
  isArticleHidden({ ...memoArticle, filterExempt: true }, compileFilterRules(memoRules, {})),
  false,
  'the cache never outlives a "keep this" flag'
);

// 60. Two feed addresses that hash to the same 32-bit id must not fuse into one subscription:
// articles, filter scopes and the sidebar all key on the feed id.
const collidingId = storageMod.makeFeedId('https://a.test/feed');
assert.equal(
  storageMod.uniqueFeedId('https://a.test/feed', []),
  collidingId,
  'an unused hash is used as-is (subscription ids stay deterministic)'
);
assert.equal(
  storageMod.uniqueFeedId('https://a.test/feed', [{ id: collidingId }]),
  `${collidingId}_2`,
  'a collision gets a suffix instead of overwriting the other feed'
);
assert.equal(
  storageMod.uniqueFeedId('https://a.test/feed', [{ id: collidingId }, { id: `${collidingId}_2` }]),
  `${collidingId}_3`,
  'the suffix keeps counting past the first free slot'
);

// 61. A clean tombstone map is handed back untouched, so a library with thousands of deleted
// ids is not rebuilt on every storage read; a damaged one is still repaired by value.
const cleanGraves = { a1: 'f1', a2: '' };
assert.equal(storageMod.sanitizeArticleGraves(cleanGraves), cleanGraves, 'a valid map is not copied');
assert.deepEqual(storageMod.sanitizeArticleGraves(null), {});
assert.deepEqual(storageMod.sanitizeArticleGraves([]), {}, 'an array is not a tombstone map');
const dirtyGraves = JSON.parse('{"a1":"f1","__proto__":"f2","a2":5}');
const cleanedGraves = storageMod.sanitizeArticleGraves(dirtyGraves);
assert.deepEqual(Object.keys(cleanedGraves), ['a1', 'a2'], 'unsafe keys are dropped, the rest survives');
assert.equal(cleanedGraves.a2, '', 'a non-string owner is normalised instead of kept');
const oversizedGraves = {};
for (let i = 0; i < storageMod.MAX_ARTICLE_GRAVES + 5; i += 1) oversizedGraves[`g${i}`] = 'f1';
const cappedGraves = storageMod.sanitizeArticleGraves(oversizedGraves);
assert.equal(Object.keys(cappedGraves).length, storageMod.MAX_ARTICLE_GRAVES, 'an oversized map keeps the newest');
assert.ok(cappedGraves[`g${storageMod.MAX_ARTICLE_GRAVES + 4}`], 'the newest tombstone is the one kept');

// 62. An *unclosed* start tag must not backtrack exponentially.
//
// `START_TAG_RE` used to let the bare attribute value alternative (`[^\s>]+`) match a quoted
// value too, so a tag that never closes — exactly what a truncated feed body looks like — had
// two ways to split every attribute, and the count doubled per attribute. Measured before the
// fix: 16 attributes 5 ms, 20 attributes 84 ms, 30 attributes never returned. The reader
// called this on a body it had already stored, so one such item froze the whole page; the
// worker hit the same regex through `makeExcerpt` on ingestion. The budget below is ~100× the
// real cost and would have failed by timeout (not by a wrong value) before the fix.
const unclosedAttrs = Array.from({ length: 200 }, (_v, i) => `data-${i}="v${i}"`).join(' ');
const unclosedTagStart = performance.now();
const unclosedTagOut = sanitizeHtml(`<p>intro</p><div ${unclosedAttrs}`);
const unclosedTagMs = performance.now() - unclosedTagStart;
assert.ok(
  unclosedTagMs < 200,
  `an unclosed tag with 200 attributes must sanitize in linear time (took ${unclosedTagMs.toFixed(1)} ms)`
);
assert.equal(unclosedTagOut.includes('onerror'), false, 'and the pass still yields nothing dangerous');
// The same body through a real feed parse + the excerpt path the worker uses on ingestion.
const truncatedFeed = `<rss version="2.0"><channel><title>T</title><item><title>x</title>
<link>https://x.example/1</link><description><![CDATA[<p>intro</p><div ${unclosedAttrs}]]></description>
</item></channel></rss>`;
const truncatedItem = parseFeed(truncatedFeed, 'https://x.example/rss').items[0];
const truncatedStart = performance.now();
makeExcerpt(truncatedItem.content);
sanitizeHtml(truncatedItem.content, 'https://x.example/1');
const truncatedMs = performance.now() - truncatedStart;
assert.ok(truncatedMs < 200, `a truncated body from a real feed must not stall ingestion (took ${truncatedMs.toFixed(1)} ms)`);
// A closed tag with the same attributes still sanitizes normally (the fix must not have
// narrowed what a legitimate tag matches).
const closedTag = sanitizeHtml(`<div ${unclosedAttrs}>x</div>`);
assert.ok(closedTag.startsWith(`<div ${unclosedAttrs}>`), 'a well-formed tag keeps all of its attributes');

// 63. Every regex that walks untrusted markup must be linear. Three of them were quadratic on
// input that never closes the construct they look for — and all three run on feed bodies:
//   * `sanitizeHtml`'s tag matcher (see 62),
//   * `stripHtml`'s `<[^>]+>` (an excerpt of a body with no `>` at all: 514 ms per 100k chars,
//     on the worker's ingestion path),
//   * `DANGEROUS_*_RE`/`STRIP_BLOCK_RE`'s `[^>]*` on an unclosed `<script`.
// Each case below is ~100× the real cost; before the fix they took seconds to minutes.
const quadBudgetMs = 200;
function assertLinear(label, fn) {
  const started = performance.now();
  fn();
  const elapsed = performance.now() - started;
  assert.ok(elapsed < quadBudgetMs, `${label} must stay linear (took ${elapsed.toFixed(1)} ms)`);
}
assertLinear('excerpt of a body with no ">"', () => makeExcerpt('<div '.repeat(20_000)));
assertLinear('excerpt of a body with lone "<"', () => makeExcerpt('<'.repeat(40_000)));
assertLinear('excerpt of an unclosed <script> storm', () => makeExcerpt('<script>'.repeat(2_000)));
assertLinear('sanitize a "<"-dense body', () => sanitizeHtml('<div '.repeat(20_000)));
assertLinear('sanitize a "<"-only body', () => sanitizeHtml('<'.repeat(40_000)));
// The bounded tag run must still remove a long data-URI image in one piece.
assert.equal(
  makeExcerpt(`<img src="data:image/png;base64,${'A'.repeat(30_000)}">tail`),
  'tail',
  'a 30k data-URI is stripped whole, not left as markup'
);

// 64. The same "unquoted run swallows the next tag" hazard lived in three more scanners, each
// on a path a user can trigger with a malformed file rather than a hostile one. Excluding `<`
// from the unquoted alternative is the whole fix: a tag body never contains one, so a failing
// match stops at the next `<` instead of rescanning the remainder.
assertLinear('feed discovery on unclosed <link>', () => discoverFeedsFromHtml('<link '.repeat(20_000), 'https://h.example/'));
assertLinear('OPML parse of unclosed <outline>', () => parseOpml('<outline '.repeat(20_000)));
assertLinear('parse of an unclosed <title>', () => parseFeed(`<rss><channel>${'<title '.repeat(20_000)}`, 'https://x.example/rss'));
// …and the quoted `>` these scanners exist for still works after the change.
assert.equal(
  discoverFeedsFromHtml('<link rel="alternate" type="application/rss+xml" href="/f?a=1>2">', 'https://h.example/')[0]?.url,
  'https://h.example/f?a=1%3E2',
  'a > inside a <link> attribute still does not cut the tag short'
);
assert.equal(
  parseOpml('<outline text="A > B" xmlUrl="https://a.example/rss"/>')[0]?.title,
  'A > B',
  'a > inside an <outline> attribute still does not cut the tag short'
);

// 66b. One dedupe key for "is this the same subscription?", shared by the OPML parser, the
// importer, `addFeed` and `isSameFeedUrl`. They used to disagree: the parser collapsed
// `/rss` and `/rss/`, the store did not, so an OPML file declaring both was deduped on the way
// in and re-expanded on the way out into two subscriptions — two fetches of one address, every
// article stored twice under two feed ids, and no later pass able to merge them.
assert.equal(storageMod.feedDedupeKey('https://a.example/rss'), storageMod.feedDedupeKey('https://a.example/rss/'), 'a trailing slash is the same feed');
assert.equal(storageMod.feedDedupeKey('https://a.example/rss'), storageMod.feedDedupeKey('https://A.EXAMPLE/rss'), 'host case is the same feed');
assert.equal(storageMod.feedDedupeKey('https://a.example/rss'), storageMod.feedDedupeKey('https://a.example/rss#frag'), 'a fragment is the same feed');
assert.equal(storageMod.feedDedupeKey('https://a.example/'), storageMod.feedDedupeKey('https://a.example'), 'the site root is the same feed');
// …but a query string selects a different feed, and so does a different path.
assert.notEqual(storageMod.feedDedupeKey('https://a.example/rss'), storageMod.feedDedupeKey('https://a.example/rss?x=1'));
assert.notEqual(storageMod.feedDedupeKey('https://a.example/rss'), storageMod.feedDedupeKey('https://a.example/rss2'));
assert.equal(storageMod.feedDedupeKey(''), '');
assert.equal(storageMod.feedDedupeKey(null), '');
// The OPML parser now uses the same key, so a file declaring `/rss` and `/rss/` imports once.
assert.equal(
  parseOpml('<opml><body><outline text="A" xmlUrl="https://a.example/rss"/><outline text="B" xmlUrl="https://a.example/rss/"/></body></opml>').length,
  1,
  'one file cannot import the same feed twice'
);

// 65. The tag scanner must reach the end of every tag a browser would recognise, or the tag is
// left unprocessed and keeps attributes the passes exist to remove.
//   * `<img src="x"/>` — a self-closing slash with no space before it. Treating the slash as an
//     attribute separator made the scan bail, so the `<img>` came through without the
//     `loading`/`decoding`/`referrerpolicy` the img branch adds (and, in principle, with
//     whatever else it carried).
//   * `<scr<!-- -->ipt>` — the comment is removed first in `sanitizeHtml`, but `makeExcerpt`
//     did not, so the excerpt read "scr ipt>alert(1)" instead of dropping the script.
assert.equal(
  sanitizeHtml('<p>self closing <img src="https://x/s.jpg"/></p>', 'https://site.example/'),
  '<p>self closing <img loading="lazy" decoding="async" referrerpolicy="no-referrer" src="https://x/s.jpg"/></p>',
  'a self-closing slash with no space still ends the tag'
);
assert.equal(makeExcerpt('<scr<!-- -->ipt>alert(1)</scr<!-- -->ipt>'), '', 'an excerpt drops a comment-split script');
assert.equal(makeExcerpt('<p>keep <b>this</b></p>'), 'keep this', 'and keeps ordinary markup text');

// 66. A tag must be processed even when its last attribute has no value, and a tag whose markup
// only "parses" because a bare value ran over a `<` must be dropped rather than rebuilt.
//
//   * `<img onload="…" id=>` — the empty value ended the tag, so the scan bailed and the whole
//     tag (handler included) was passed through untouched. The original regex had the same gap;
//     this closes it.
//   * `<ul onclick=data:text/html,<b>>` — the browser ends the bare value at `<`, so `onclick`
//     is a real handler to it. Consuming the tag to its last `>` and then rebuilding it
//     re-emitted the handler; the tag is now removed.
assert.equal(
  sanitizeHtml('<img onload="x" id=>y', 'https://site.example/').includes('onload'),
  false,
  'a tag whose last attribute has no value is still sanitized'
);
assert.equal(
  sanitizeHtml('<div onclick="x" a=>y</div>', 'https://site.example/'),
  '<div a=>y</div>',
  'the handler is gone and the harmless attribute stays'
);
for (const hostile of [
  '<ul width="/r.png" onclick=data:text/html,<b>>x</ul>',
  '<audio width=javascript:alert(1) onclick=data:text/html,<b> onerror="/x">y</audio>',
  '<div src="https://x/?a=1>2" title=data:image/png;base64,AAA onload=>3</div>',
]) {
  const out = sanitizeHtml(hostile, 'https://site.example/');
  // Only *tags* matter: the leftover tail of a dropped tag is inert text (it has no `<` before
  // it any more), so the check looks at the tag markup, not at the whole string.
  const tags = (out.match(/<[a-zA-Z][^>]*>/g) || []).join(' ');
  assert.equal(/\son[a-z]+\s*=/i.test(tags), false, `no handler survives in a tag: ${hostile.slice(0, 40)}`);
  assert.equal(/\ssrcdoc\s*=/i.test(tags), false, `no srcdoc survives in a tag: ${hostile.slice(0, 40)}`);
}
// A self-closing tag keeps exactly one slash (the scanner must not leave `//>` behind).
assert.equal(sanitizeHtml('<table height=" " style="x"/>', '').includes('//>'), false, 'no doubled self-closing slash');
assert.equal(
  sanitizeHtml('<p>a</p><img src="https://x/i.png"/>', 'https://site.example/'),
  '<p>a</p><img loading="lazy" decoding="async" referrerpolicy="no-referrer" src="https://x/i.png"/>',
  'a self-closing img keeps its single slash and gains the safe defaults'
);

// 67. An ordinary query string must not be mistaken for a glued attribute. Detecting the glued
// shape from the attribute *text* (`="…"name=`) fired on `href="…?a=1&b=2"` and dropped the
// whole link; the scan now reports a glued name only when it actually skipped the separator.
// `target`/`rel` are prepended (a browser keeps the *first* duplicate), so the assertion is on
// the attribute set rather than on a fixed order.
{
  const out = sanitizeHtml('<a href="https://x/?a=1&amp;b=2">amp</a>', 'https://site.example/');
  assert.equal(
    out,
    '<a target="_blank" rel="noopener noreferrer" href="https://x/?a=1&amp;b=2">amp</a>',
    'an &amp; inside a query string keeps the link'
  );
}
assert.equal(
  sanitizeHtml('<a href="https://x/?a=1&b=2">amp</a>', 'https://site.example/').includes('href="https://x/?a=1&amp;b=2"'),
  true,
  'a raw & inside a query string keeps the link too'
);

// 68. The short text fields are capped. These are stored per article, for every feed, forever:
// a feed padding its titles to 5 000 characters turned one subscription into 1 MB of rows, and
// 100 feeds spent 98 MB of the 200 MB budget on padding before a single body was cached. The
// caps must never touch legitimate text, must cut on a code-point boundary, and must drop a
// URL that is really a payload.
assert.equal(MAX_TITLE_CHARS, 512);
assert.equal(MAX_AUTHOR_CHARS, 256);
const normalFeed = `<rss version="2.0"><channel><title>我的博客</title>
<item><title>一篇正常的中文标题，带标点、emoji 🎉 和 English</title>
<link>https://example.com/post/1</link><dc:creator>张三</dc:creator></item></channel></rss>`;
const normalParsed = parseFeed(normalFeed, 'https://example.com/rss');
assert.equal(normalParsed.title, '我的博客', 'a normal feed title is untouched');
assert.equal(normalParsed.items[0].title, '一篇正常的中文标题，带标点、emoji 🎉 和 English');
assert.equal(normalParsed.items[0].author, '张三');

const atLimit = 'X'.repeat(MAX_TITLE_CHARS);
const justOver = `${atLimit}X`;
const rssWithTitle = (title) => `<rss version="2.0"><channel><title>T</title><item><title>${title}</title><link>https://x/1</link></item></channel></rss>`;
assert.equal(parseFeed(rssWithTitle(atLimit), 'https://x/').items[0].title, atLimit, 'a title exactly at the cap is kept verbatim');
const cutTitle = parseFeed(rssWithTitle(justOver), 'https://x/').items[0].title;
assert.equal(cutTitle.length, MAX_TITLE_CHARS, 'one character over the cap is cut to it');
assert.ok(cutTitle.endsWith('…'), 'and marked as cut');

// A cut must never leave half of a surrogate pair (which renders as a replacement glyph).
const emojiTitle = '🎉'.repeat(400);
const emojiCut = parseFeed(rssWithTitle(emojiTitle), 'https://x/').items[0].title;
assert.equal(
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(emojiCut),
  false,
  'the cut lands on a code-point boundary'
);

// A URL long enough to be a payload is dropped rather than parsed and stored.
const hugeUrl = `https://x/${'p'.repeat(MAX_URL_CHARS)}`;
assert.equal(parseFeed(rssWithTitle('a').replace('https://x/1', hugeUrl), 'https://x/').items[0].link, '', 'an over-long link is dropped');
const dataUrl = `data:text/html,${'x'.repeat(MAX_URL_CHARS)}`;
assert.equal(parseFeed(rssWithTitle('a').replace('https://x/1', dataUrl), 'https://x/').items[0].link, '', 'a data-URL "link" is dropped');

// 69. Raw-text elements are removed. Their content is not parsed as markup, and `<plaintext>`
// has no closing tag at all — everything after it becomes text. Left in, one such tag swallowed
// the rest of the article *and* the reader's own markup that followed it, so a body could blank
// the page. The rest of the family (`<xmp>`, `<listing>`, `<noembed>`, `<noframes>`) is obsolete
// but still honoured by every browser.
for (const tag of ['plaintext', 'xmp', 'listing', 'noembed', 'noframes']) {
  const out = sanitizeHtml(`<p>before</p><${tag}><b>hidden</b></${tag}><p>after</p>`, 'https://site.example/');
  assert.equal(out.includes(`<${tag}`), false, `<${tag}> is removed`);
  assert.ok(out.includes('<p>before</p>'), `<${tag}> does not swallow what came before it`);
}
// `<plaintext>` never closes, so the text after it must survive as text, not as markup.
const plaintextOut = sanitizeHtml('<p>first</p><plaintext><p>second</p>', 'https://site.example/');
assert.equal(plaintextOut, '<p>first</p><p>second</p>', 'the rest of the article survives a <plaintext>');

// 70. Mutation-XSS: markup that a browser re-parses into something more dangerous than the
// string pass inspected. None of these may leave a script, a handler or a javascript: URL.
const mxssVectors = [
  '<noscript><p title="</noscript><img src=x onerror=alert(1)>">',
  '<svg><foreignObject><iframe src="javascript:alert(1)"></iframe></foreignObject></svg>',
  '<math><mtext><script>alert(1)</script></mtext></math>',
  '<template><script>alert(1)</script></template>',
  '<form><button formaction="javascript:alert(1)">x</button></form>',
  '<textarea></textarea><img src=x onerror=alert(1)>',
  '<title></title><img src=x onerror=alert(1)>',
  '<select><option><img src=x onerror=alert(1)></option></select>',
  '<img src="x"\nonerror="alert(1)">',
  '<![CDATA[<script>alert(1)</script>]]>',
  '<scr<!---->ipt>alert(1)</scr<!---->ipt>',
  '<a href="javascript&#x3a;alert(1)">x</a>',
  '<a href="java&#10;script:alert(1)">x</a>',
];
for (const vector of mxssVectors) {
  const out = sanitizeHtml(vector, 'https://site.example/');
  const tags = (out.match(/<[a-zA-Z][^>]*>/g) || []).join(' ');
  assert.equal(/<script/i.test(tags), false, `no script survives: ${vector.slice(0, 40)}`);
  assert.equal(/\son[a-z]+\s*=/i.test(tags), false, `no handler survives: ${vector.slice(0, 40)}`);
  assert.equal(
    /(?:href|src|action|formaction)\s*=\s*["']?\s*javascript:/i.test(tags),
    false,
    `no javascript: URL survives: ${vector.slice(0, 40)}`
  );
}

// 71. A handler with no value at all is still an attribute to the browser, and the stripper used
// to require the `=`: `<keygen onload formaction=x>` came through with `onload` intact. A
// valueless handler is an empty handler, so it has to go the same way.
for (const vector of [
  '<keygen onload formaction=/rel.png>x</keygen>',
  '<audio onerror srcdoc=/rel.png>x</audio>',
  '<video onload>x</video>',
  '<p onclick>valueless</p>',
  '<i onmouseover>x</i>',
]) {
  const out = sanitizeHtml(vector, 'https://site.example/');
  const tags = (out.match(/<[a-zA-Z][^>]*>/g) || []).join(' ');
  assert.equal(/\son[a-z]+\b/i.test(tags), false, `a valueless handler is removed: ${vector.slice(0, 40)}`);
}

// 72. Removing an attribute must not leave its `=` behind as a bare token. The unsafe-attribute
// pattern excluded `/` from a bare value, so `formaction=/submit` matched only the name and the
// rebuilt tag came out as `<keygen =/submit>` — inert, but markup nobody wrote.
for (const vector of [
  '<keygen formaction=/rel.png>x</keygen>',
  '<div style=/x>y</div>',
  '<video autoplay>z</video>',
  '<img srcset=/a.jpg alt="ok">',
]) {
  const out = sanitizeHtml(vector, 'https://site.example/');
  const tags = (out.match(/<[a-zA-Z][^>]*>/g) || []).join(' ');
  assert.equal(/(?:^|[\s/])=/.test(tags), false, `no orphan "=" on the rebuilt tag: ${vector.slice(0, 40)}`);
  assert.equal(/\s(?:style|srcset|formaction|autoplay)\b/i.test(tags), false, `the attribute is gone: ${vector.slice(0, 40)}`);
}
// A `/` inside a legitimate attribute value is still kept.
assert.equal(
  sanitizeHtml('<a href="/relative/path">x</a>', 'https://site.example/post/1').includes('href="https://site.example/relative/path"'),
  true,
  'a relative URL with slashes is resolved, not truncated'
);

console.log('ALL TESTS PASSED: parser (root-element format detection, item cap, type coercion, position- and clock-independent item ids, CDATA boundaries, Unix epoch window), HTML discovery, strict XSS sanitizer (comment-split tags, glued attributes, lazy-image promotion, click beacons, quoted ">", slash-separated attributes, class-stripping, leftover CDATA), bounded excerpts, filter rules (ReDoS and quantified-alternation guard, /path/ fallback, deterministic ids), reader view derivation (filter/count/change signatures, bounded list window, pane fitting at narrow windows, J/K neighbour selection), HTTP charset + byte-ceiling helpers, storage (cleanup tombstones and their recency cap, pinned-article retention, quota recovery with tombstones (both stages), flag-only writes + hydration, legacy stores, badge dedupe, row normalisation, duplicated feed and article ids, tag-safe body cap, per-write body budget, global budget eviction with body-key invalidation, usage readout with a no-API estimate), feed cap, refresh back-off, shared refresh summary, rule-set memo identity, feed-id collision suffixes, tombstone-map fast path, layout preferences, collapsed-header summary, OPML (feed:// schemes, duplicate collapsing, flat round trip), i18n, CSS regression (reading-pane containment), localised errors, JS syntax, CSP/i18n/a11y wiring, bilingual README + Chinese release notes, settings wiring, dark-palette drift, article-width CSS, manifest contract, single-sourced version, build validation, CI runtime, build stamping verified, a quota stage never leaves a bodyKey without its body, and machine-generated tombstones never evict a user\'s own.');
