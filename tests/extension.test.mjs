import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseFeed, discoverFeedsFromHtml } from '../src/lib/parser.js';
import { sanitizeHtml, makeExcerpt, escapeHtml, isSafeHttpUrl } from '../src/lib/sanitizer.js';
import { parseOpml, generateOpml } from '../src/lib/opml.js';
import { MESSAGES, DEFAULT_LANG, setLanguage, t } from '../src/lib/i18n.js';
import { buildAll } from '../scripts/build.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// 1. RSS 2.0 parsing (BOM, XML comments, empty tag fallback, CDATA, content:encoded, dc:creator)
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
      <content:encoded><![CDATA[<p>正文内容 <img src="/img/a.png" /></p>]]></content:encoded>
    </item>
  </channel>
</rss>`;
const rss = parseFeed(rssXml, 'https://example.com/rss.xml');
assert.equal(rss.title, '测试博客 & 资讯');
assert.equal(rss.siteUrl, 'https://example.com/');
assert.equal(rss.items.length, 1);
assert.equal(rss.items[0].title, '第一篇文章：RSS 解析测试');
assert.equal(rss.items[0].author, '张三');
assert.equal(rss.items[0].image, 'https://example.com/img/a.png');

// 2. Atom 1.0 parsing (including type="text" escaping)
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
</feed>`;
const atom = parseFeed(atomXml, 'https://atom.example.org/atom.xml');
assert.equal(atom.title, 'Atom Feed Example');
assert.equal(atom.items.length, 1);
assert.equal(atom.items[0].link, 'https://atom.example.org/posts/hello');
assert.equal(atom.items[0].content, '<p>1 &lt; 2 &amp; 3 &gt; 1</p>');

// 3. HTML feed auto-discovery
const htmlPage = `<!doctype html><html><head>
  <link rel="alternate" type="application/rss+xml" title="Blog RSS" href="/feed.xml">
  <link rel="alternate" type="application/atom+xml" title="Blog Atom" href="https://site.test/atom.xml">
</head><body></body></html>`;
const discovered = discoverFeedsFromHtml(htmlPage, 'https://site.test/about');
assert.equal(discovered.length, 2);
assert.equal(discovered[0].url, 'https://site.test/feed.xml');
assert.equal(discovered[1].url, 'https://site.test/atom.xml');

// 4. JSON Feed 1.1 parsing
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
    authors: [{ name: 'Bob' }],
  }],
}), 'https://json.example.com/feed.json');
assert.equal(jf.title, 'JSON Tech Feed');
assert.equal(jf.items.length, 1);

// 5. Strict HTML Sanitizer XSS defense (quoted, unquoted, entity-encoded, style, svg)
const dirty = [
  '<p onclick="evil()" style="position:fixed;inset:0;color:#000">Text',
  '<a href="javascript:alert(1)">Bad1</a>',
  '<a href=javascript:alert(2)>Bad2</a>',
  '<a href="&#106;avascript:alert(3)">Bad3</a>',
  '<a href="/ok">Good</a>',
  '<script>steal()</script>',
  '<svg onload="x()"><script>bad()</script></svg>',
  '<img src="/pic.jpg" onerror="x()" srcset="javascript:alert(1)">',
  '</p>',
].join(' ');
const clean = sanitizeHtml(dirty, 'https://example.com/post-1');
assert.ok(!clean.includes('<script>'));
assert.ok(!clean.includes('<svg'));
assert.ok(!clean.includes('onclick'));
assert.ok(!clean.includes('onerror'));
assert.ok(!clean.includes('style='));
assert.ok(!clean.includes('srcset'));
assert.ok(!clean.includes('javascript:'));
assert.ok(!clean.includes('&#106;'));
assert.ok(clean.includes('href="https://example.com/ok"'));
assert.ok(clean.includes('src="https://example.com/pic.jpg"'));
assert.ok(clean.includes('target="_blank"'));
assert.equal(makeExcerpt('<p>Hello <b>World</b></p>'), 'Hello World');
assert.equal(escapeHtml('<img src="x">'), '&lt;img src=&quot;x&quot;&gt;');
assert.equal(isSafeHttpUrl('https://example.com'), true);
assert.equal(isSafeHttpUrl('javascript:alert(1)'), false);

// 6. OPML round-trip
const sampleFeeds = [
  { title: '阮一峰的网络日志', url: 'https://www.ruanyifeng.com/blog/atom.xml', siteUrl: 'https://www.ruanyifeng.com/blog/', folder: '中文科技' },
  { title: 'Hacker News', url: 'https://hnrss.org/frontpage', siteUrl: 'https://news.ycombinator.com/', folder: 'English Tech' },
];
const parsedOpml = parseOpml(generateOpml(sampleFeeds));
assert.equal(parsedOpml.length, 2);
assert.equal(parsedOpml[0].folder, '中文科技');

// 7. i18n parity & default Chinese check
assert.equal(DEFAULT_LANG, 'zh_CN');
assert.deepEqual(Object.keys(MESSAGES.zh_CN).sort(), Object.keys(MESSAGES.en).sort());
setLanguage('zh_CN');
assert.equal(t('appName'), '流光 RSS');
setLanguage('en');
assert.equal(t('appName'), 'Lumina RSS');

// 8. Regression check: theme.css must enforce [hidden] { display: none !important; }
const themeCss = fs.readFileSync(path.join(ROOT, 'src/styles/theme.css'), 'utf8');
assert.match(themeCss, /\[hidden\]\s*\{[^}]*display:\s*none\s*!important/i);
assert.match(themeCss, /@media\s*\(prefers-color-scheme:\s*dark\)/i);
assert.match(themeCss, /color-scheme:\s*dark/i);
for (const htmlFile of ['src/popup.html', 'src/reader.html']) {
  const html = fs.readFileSync(path.join(ROOT, htmlFile), 'utf8');
  assert.match(html, /<meta\s+name="color-scheme"\s+content="light dark"/i, `Missing color-scheme meta in ${htmlFile}`);
}

// 9. JS syntax check across all source & script files
const jsFiles = [
  'src/background.js',
  'src/popup.js',
  'src/reader.js',
  'src/lib/browser-api.js',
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

// 10. Validate build.mjs version stamping
const buildRes = buildAll('2.3.4');
assert.equal(buildRes.artifacts.length, 2);
for (const a of buildRes.artifacts) {
  assert.ok(fs.existsSync(a.zipPath));
  const builtManifest = JSON.parse(fs.readFileSync(path.join(a.dir, 'manifest.json'), 'utf8'));
  assert.equal(builtManifest.version, '2.3.4');
  assert.equal(builtManifest.default_locale, 'zh_CN');
}
fs.rmSync(path.join(ROOT, 'dist'), { recursive: true, force: true });

console.log('ALL TESTS PASSED: parser, HTML discovery, strict XSS sanitizer, OPML, i18n, CSS regression, JS syntax, and build stamping verified.');
