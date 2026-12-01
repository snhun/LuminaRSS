/**
 * Feed discovery: runs the function that is injected into the active tab against a shim DOM,
 * so the real logic (link scan, `<a href="/feed">` fallback, URL resolution, de-duplication
 * and the result cap) is exercised instead of a mocked return value.
 */
import assert from 'node:assert/strict';
import { installGlobals } from './dom-shim.mjs';

let captured = null;
globalThis.chrome = {
  runtime: { id: 'test-extension', getURL: (p) => p, sendMessage: async () => ({ ok: true }) },
  tabs: { query: async () => ([{ id: 5, url: 'https://site.test/post', active: true }]) },
  scripting: {
    // The real API passes `args` through to the injected function; the mock has to as well, or
    // the function runs with `undefined` and every type check silently fails.
    executeScript: async ({ func, args = [] }) => {
      captured = () => func(...args);
      return [{ frameId: 0, result: [] }];
    },
  },
};

const { detectActiveTabFeeds } = await import('../src/lib/browser-api.js');

/** Install a document for the injected function to inspect, and return that document. */
function pageWith(html, title = '') {
  const { doc } = installGlobals({ html, url: 'https://site.test/post' });
  // The shim derives neither of these from the markup; the injected function uses both to
  // resolve relative hrefs and to name a link that has no title attribute.
  doc.baseURI = 'https://site.test/post';
  doc.title = title;
  return doc;
}

const firstPage = pageWith(`<!DOCTYPE html><html><head>
  <title>Blog</title>
  <link rel="alternate" type="application/rss+xml" title="RSS" href="/feed.xml">
  <link rel="alternate" type="application/atom+xml" href="https://atom.test/atom.xml">
  <link rel="alternate" type="text/html" href="/not-a-feed">
  <link rel="stylesheet" href="/style.css">
</head><body>
  <a href="/feed" title="Feed">Feed</a>
  <a href="/rss.xml" title="RSS 2.0">RSS</a>
  <a href="/blog/atom.xml" title="Atom">Atom</a>
  <a href="/feed.xml">Duplicate of the head link</a>
  <a href="/about">About</a>
  <a href="/style.css">Stylesheet</a>
  <a href="https://other.test/feed" type="application/rss+xml">Typed anchor</a>
</body></html>`, 'Blog');

// 1. The wrapper reports "inspected, nothing advertised" as [] (see the popup hint).
assert.deepEqual(await detectActiveTabFeeds(), []);
assert.equal(typeof captured, 'function', 'the injected function is handed to executeScript');

const found = captured();
const urls = found.map((feed) => feed.url);

assert.deepEqual(urls, [
  'https://site.test/feed.xml',
  'https://atom.test/atom.xml',
  'https://site.test/feed',
  'https://site.test/rss.xml',
  'https://site.test/blog/atom.xml',
  'https://other.test/feed',
], 'head declarations first, then feed-shaped anchors, de-duplicated, non-feeds ignored');
assert.equal(found[0].title, 'RSS', 'the declaration title wins');
assert.equal(found[1].title, 'Blog', 'a link without a title falls back to the page title');
assert.equal(found[2].title, 'Feed', 'an anchor title is used when present');
assert.equal(found[2].type, '', 'anchors without a type carry no type');
assert.equal(found[5].type, 'application/rss+xml', 'an anchor may declare its own MIME type');

// 1b. The XML/RDF labels are feeds too. `parseFeed` has always handled RSS 1.0 / RDF and plain
// XML, but the sniffer only knew the three `+xml`/`+json` spellings, so a page advertising
// `<link type="application/rdf+xml">` was reported as having no feed at all — subscribing by
// hand worked, discovering it did not. The list is now shared with `parser.js` (it used to be a
// hand-maintained copy here), so the two cannot drift again.
for (const [type, label] of [
  ['application/rdf+xml', 'RSS 1.0 / RDF'],
  ['text/xml', 'plain XML'],
  ['application/xml', 'generic XML'],
]) {
  pageWith(`<!DOCTYPE html><html><head><title>X</title>
    <link rel="alternate" type="${type}" title="${label}" href="/feed.xml">
  </head><body></body></html>`);
  assert.deepEqual(
    captured().map((f) => f.type),
    [type],
    `a ${label} declaration is discovered, not reported as "no feed"`
  );
}
// A non-feed type is still ignored.
pageWith(`<!DOCTYPE html><html><head><title>X</title>
  <link rel="alternate" type="text/html" href="/page">
</head><body></body></html>`);
assert.deepEqual(captured(), [], 'a text/html alternate is still not a feed');

// 2. Nothing to find on a plain page (still "inspected", so an empty array).
pageWith('<!DOCTYPE html><html><head><title>Docs</title></head><body><a href="/docs">Docs</a></body></html>');
assert.deepEqual(captured(), [], 'a page without feeds yields an empty list');

// 3. The result list stays bounded even on a page that links dozens of feeds.
// 20 distinct feed-shaped paths: /section-0/feed … /section-19/feed
const many = Array.from({ length: 20 }, (_v, i) => `<a href="/section-${i}/feed">f${i}</a>`).join('');
pageWith(`<!DOCTYPE html><html><head><title>Many</title></head><body>${many}</body></html>`);
const capped = captured();
assert.equal(capped.length, 8, 'discovery caps its output');
assert.equal(new Set(capped.map((feed) => feed.url)).size, capped.length, 'and never repeats a URL');

// 4. The popup only shows the "no feeds" hint when the page was actually inspected.
globalThis.chrome.tabs = { query: async () => ([]) };
assert.equal(await detectActiveTabFeeds(), null, 'no tab → cannot inspect');
globalThis.chrome.tabs = { query: async () => ([{ id: 5, url: 'https://site.test/post' }]) };
globalThis.chrome.scripting = { executeScript: async () => { throw new Error('blocked'); } };
assert.equal(await detectActiveTabFeeds(), null, 'a failed injection → cannot inspect');

console.log('FEED DISCOVERY PASSED: link declarations (including the RDF/XML labels), feed-shaped anchors, de-duplication, title fallbacks and the 8-item cap, plus the null/[] contract that drives the popup hint.');
