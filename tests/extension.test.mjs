import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  parseFeed,
  discoverFeedsFromHtml,
  decodeXmlEntities,
  MAX_ITEMS_PER_FEED,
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
import { MESSAGES, DEFAULT_LANG, setLanguage, t } from '../src/lib/i18n.js';
import {
  sanitizeFilterRules,
  compileFilterRules,
  isArticleHidden,
  isArticleHighlighted,
  applyIngestionRules,
  getTimeRangeCutoff,
  getArticleSearchText,
} from '../src/lib/filters.js';
import { buildAll } from '../scripts/build.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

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
assert.equal(rss.items[0].image, 'https://example.com/img/a.png');
assert.equal(rss.items[1].title, 'Prefix & CDATA Part');
assert.equal(rss.items[1].link, '');
assert.equal(rss.items[1].image, 'https://example.com/img/only-lazy.png');

// Entity decoder safety (reject NUL and UTF-16 surrogates)
assert.equal(decodeXmlEntities('&#0;&#xD800;&amp;'), '&#0;&#xD800;&');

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
assert.ok(clean.includes('href="https://example.com/ok" target="_blank" rel="noopener noreferrer"'));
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
        for (const [k, v] of Object.entries(obj)) memStore.set(k, v);
      },
      async remove(keys) {
        const list = Array.isArray(keys) ? keys : [keys];
        for (const k of list) memStore.delete(k);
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
assert.equal(clamped.maxArticlesPerFeed, 500);
assert.equal(clamped.refreshInterval, 0);
assert.equal(clamped.theme, 'system');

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
assert.equal(badgeText, '1'); // Only 'Normal Unread' counted; 'Sponsored Post' hidden by rule
assert.equal(await storageMod.getArticleBody('a1'), '<p>Body 1</p>');
assert.equal(await storageMod.getArticleBody('a3'), '');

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
  'src/lib/i18n.js',
  'src/lib/opml.js',
  'src/lib/parser.js',
  'src/lib/sanitizer.js',
  'src/lib/storage.js',
  'scripts/build.mjs',
];
for (const rel of jsFiles) {
  execFileSync(process.execPath, ['--check', path.join(ROOT, rel)], { stdio: 'inherit' });
}

// 12. Validate build.mjs version stamping & ZIP integrity
const buildRes = buildAll('2.3.4');
assert.equal(buildRes.artifacts.length, 2);
for (const a of buildRes.artifacts) {
  assert.ok(fs.existsSync(a.zipPath));
  const builtManifest = JSON.parse(fs.readFileSync(path.join(a.dir, 'manifest.json'), 'utf8'));
  assert.equal(builtManifest.version, '2.3.4');
  assert.equal(builtManifest.default_locale, 'zh_CN');
}
fs.rmSync(path.join(ROOT, 'dist'), { recursive: true, force: true });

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

// 16. Storage: articles-only writes, structural normalisation, and badge write de-duplication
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

setCalls = [];
badgeWrites = 0;
const onlyArticles = await storageMod.saveArticlesOnly([
  { id: 'a9', feedId: 'f9', title: 'Keep 1', read: true, starred: false, publishedAt: 2 },
  { id: 'a10', feedId: 'f9', title: 'Keep 2', read: false, starred: false, publishedAt: 1 },
], []);
assert.deepEqual(setCalls, [['articles']], 'flag toggles must not rewrite feeds or bodies');
assert.equal(onlyArticles.length, 2);
assert.equal(badgeText, '1');
assert.equal(badgeWrites, 1);

// Same unread total -> the badge IPC must be skipped entirely
await storageMod.updateUnreadBadge(onlyArticles, []);
assert.equal(badgeWrites, 1, 'unchanged badge text must not be re-pushed');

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
assert.equal(firefoxManifest.background.type, 'module', 'firefox event page is an ES module (FF 112+)');
assert.ok(Number(firefoxManifest.browser_specific_settings.gecko.strict_min_version.split('.')[0]) >= 112);

// 18. Built packages inherit the manifest contract and the shared runtime modules
const rebuilt = buildAll('3.0.0');
for (const artifact of rebuilt.artifacts) {
  const builtManifest = JSON.parse(fs.readFileSync(path.join(artifact.dir, 'manifest.json'), 'utf8'));
  assert.ok(builtManifest.permissions.includes('unlimitedStorage'));
  assert.ok(fs.existsSync(path.join(artifact.dir, 'lib/sanitizer.js')));
  assert.ok(fs.existsSync(path.join(artifact.dir, 'lib/filters.js')));
}
fs.rmSync(path.join(ROOT, 'dist'), { recursive: true, force: true });

console.log('ALL TESTS PASSED: parser (incl. item cap), HTML discovery, strict XSS sanitizer (shared deny-lists), bounded excerpts, filter rules + ReDoS guard, storage (quota recovery, articles-only writes, badge dedupe, row normalisation), OPML, i18n, CSS regression, JS syntax, manifest contract, and build stamping verified.');
