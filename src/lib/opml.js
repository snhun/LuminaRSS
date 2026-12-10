/**
 * OPML 2.0 Importer and Exporter (pure JS, no DOMParser dependency).
 */
import { parseAttributes, stripXmlComments } from './parser.js';
import { normalizeFeedInputUrl, feedDedupeKey, httpSiteUrl } from './url.js';

// Control characters XML 1.0 cannot represent at all — not even as a character reference.
const XML_ILLEGAL_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g;

/**
 * Outline `type` values that declare a feed, for OPML 1.0's `url=` attribute.
 *
 * Compared case-insensitively and trimmed (`RSS`, ` rss `): `parseAttributes` lower-cases
 * attribute *names* only, so the value is whatever the exporter wrote.
 */
const LEGACY_FEED_TYPES = new Set(['rss', 'feed', 'atom', 'rdf', 'rss1', 'rss2']);

/**
 * Escape a value for an XML attribute.
 *
 * The five entities alone are not enough for an attribute: a raw newline is *legal* XML but a
 * conforming parser normalises it to a space, so `title="a\nb"` came back as "a b" and the round
 * trip was lossy; a NUL or a stray control character makes the document not legal XML at all, and
 * other readers reject the whole export. Newline, carriage return and tab are therefore written
 * as character references and everything XML cannot hold is dropped.
 *
 * `&` is escaped first, so the `&` of the references emitted afterwards is not double-escaped.
 */
function escapeXml(str) {
  return String(str || '')
    .replace(XML_ILLEGAL_CHARS, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
    .replace(/\r/g, '&#13;')
    .replace(/\n/g, '&#10;')
    .replace(/\t/g, '&#9;');
}

/**
 * The attribute that records whether a title is the user's own.
 *
 * OPML has no concept of "this name came from the feed", so a round trip through our own export
 * used to turn every auto-titled subscription into a pinned custom one: `customTitle` became
 * `true`, and the feed's later renames never reached the sidebar again. The flag is written on
 * every exported outline (as `0` or `1`) so re-importing our own file is lossless. A file from
 * another reader carries no such attribute, and there the title it declares is the only name we
 * have — pinning it is the honest reading, and `parseOpml` keeps that behaviour.
 */
function customTitleAttr(feed) {
  return ` luminaCustomTitle="${feed && feed.customTitle ? '1' : '0'}"`;
}

/**
 * The attribute that records the salt this store derives item ids from.
 *
 * `xmlUrl` is the feed's *current* address (`url`), which follows redirects; `idBase` is the
 * address the subscription was created with, and `buildItemId()` hashes `${idBase}::${key}`. So
 * an export that carries only `xmlUrl` loses the salt: re-importing our own file re-keyed every
 * article of a feed that had ever redirected, which is exactly the "the whole subscription is
 * stored again under new ids" shape this store tombstones against — and since unsubscribing keeps
 * pinned (starred) rows, the starred copy of an article survived beside a fresh unread duplicate
 * of itself.
 *
 * Written only when the two differ. A feed that never redirected has `idBase === url`, and
 * `parseOpml` treats a missing attribute as "no declared salt", so leaving it out there keeps the
 * export byte-for-byte as compact as it was and keeps every file we ever wrote unchanged.
 *
 * Deliberately *not* `normalizeFeedUrl`d: the value is an identity, not an address. Any further
 * canonicalisation would change the salt and re-key the articles the attribute exists to protect.
 */
function idBaseAttr(feed) {
  const idBase = feed && typeof feed.idBase === 'string' ? feed.idBase.trim() : '';
  const url = feed && typeof feed.url === 'string' ? feed.url.trim() : '';
  if (!idBase || idBase === url) return '';
  return ` luminaIdBase="${escapeXml(idBase)}"`;
}

/**
 * Parse an OPML document.
 *
 * @param {string} xmlText
 * @param {string} [defaultFolder] folder assigned to entries that sit outside any outline
 *   group. Defaults to none, so exporting flat feeds and importing them again is lossless
 *   (the reader displays an empty folder under its own "default folder" label).
 */
export function parseOpml(xmlText, defaultFolder = '') {
  if (!xmlText || typeof xmlText !== 'string') return [];
  const cleaned = stripXmlComments(xmlText.replace(/^\uFEFF/, ''));
  const results = [];
  const seen = new Set();

  // Attribute values are matched with their quotes: exporters do emit unescaped `>` in a
  // title ("A > B"), and a bare `[^>]*?` would stop there and silently drop every outline
  // that follows it. `<` is excluded from the unquoted run because a tag body never contains
  // one: without that, a malformed file full of unclosed `<outline ` elements rescanned the
  // whole remainder per occurrence (4.2 s for 20k of them) — a hang on an import.
  // `(?=[\s/>])`, not `\b`: `-` counts as a word boundary, so `<outline-foo>` was read as
// an outline and its attributes imported as a subscription.
  const tokenRe = /<(\/?)outline(?=[\s/>])((?:[^>"'<]|"[^"]*"|'[^']*')*)>/gi;
  const folderStack = [];
  // 每个「还没闭合的 outline」是文件夹还是订阅源，按嵌套顺序记下来。
  //
  // 订阅源 outline 不入 `folderStack`（它的子节点是订阅源自己的条目，不是文件夹），但它的显式
  // `</outline>` 仍然要有个东西来认领，否则会去弹外层文件夹。**不能用「计数器」**：计数只记得
  // 「有几个订阅源没闭合」，不记得顺序，于是「订阅源里嵌文件夹」的配对会错位——
  //   <outline text="Tech"><outline type="rss" text="A"><outline text="F1">…</outline>
  //     <outline type="rss" text="Z"/>  <outline text="F2">…</outline></outline>…
  // 里 `Z` 落在 F1 之后、F2 之前，本该是 `Tech`，计数器版本却把 F1 的闭合标签先抵给了它，得到
  // `F1`（实测：HEAD 上 `Z=Tech`，计数器版 `Z=F1`）。`true` = 文件夹，`false` = 订阅源。
  const nesting = [];
  let m;
  while ((m = tokenRe.exec(cleaned)) !== null) {
    const isClose = m[1] === '/';
    // The attribute run is greedy, so it also swallows the self-closing slash. Reading it from
    // the captured text (instead of a trailing `(\/?)` group, which then always matched empty)
    // is what keeps `<outline … />` from being taken for an *opening* tag: a self-closing feed
    // outline used to push its folder again, so every outline after it — including the ones
    // outside that group — inherited the folder and the export/import round trip was lossy.
    const rawAttrs = m[2] || '';
    const isSelfClosing = rawAttrs.trimEnd().endsWith('/');
    const attrStr = isSelfClosing ? rawAttrs.trimEnd().slice(0, -1) : rawAttrs;

    if (isClose) {
      // 订阅源 outline 的显式闭合标签只消耗**它自己**，不能弹掉外层文件夹。
      //
      // 订阅源 outline 不进 `folderStack`，所以它的 `</outline>` 落到这里时，无条件 `pop()`
      // 弹掉的是**外层文件夹**。于是 `<outline type="rss" …></outline>`（显式闭合，Feedly /
      // Inoreader 都这么写）之后的兄弟订阅源全部丢了文件夹。实测同一个文件：
      //   显式闭合: [["A","Tech"],["B",""],["C",""]]     ← B 丢了 Tech
      //   自闭合:   [["A","Tech"],["B","Tech"],["C",""]]
      //   嵌套三层: [["A","Inner"],["C",""]]             ← 期望 [["A","Inner"],["C","Outer"]]
      // 按 `nesting` 的顺序配对：弹掉最近一个还没闭合的 outline，只有它真的是文件夹时才同时
      // 从 `folderStack` 里弹。
      const wasFolder = nesting.pop();
      if (wasFolder) {
        if (folderStack.length > 0) folderStack.pop();
      }
      continue;
    }

    const attrs = parseAttributes(attrStr);
    // `feed://` (and the podcast spellings) are a common export convention; the shared helper
    // rewrites them to the HTTP URL they mean and canonicalises the rest.
    //
    // OPML 1.0/1.1 (Bloglines-era exports, still common) spells the feed address `url=` rather
    // than `xmlUrl=`; reading only `xmlurl` imported such a file as a list of empty folders and
    // told the user nothing. `url` is only honoured on an outline that declares itself a feed,
    // so an ordinary bookmark outline does not turn into a subscription.
    // Compared case-insensitively: `parseAttributes` lower-cases attribute *names* only, so an
    // exporter that writes `type="RSS"` was read as a folder and every feed in the file vanished
    // from the import with no error. Trimming covers `type=" rss "`.
    const outlineType = String(attrs.type || '').trim().toLowerCase();
    // Every spelling that declares a feed, not just the two RSS ones.
    //
    // OPML 1.0/1.1 exporters write `type="atom"` and `type="rdf"` for exactly the two formats
    // this module parses, and `rss1`/`rss2` appear in FeedDemon-era files. Honouring `url=` only
    // for `rss`/`feed` dropped those outlines *silently*: the outline has a `url=`, so it was
    // neither imported as a feed nor kept as a folder, and the user simply saw a shorter list.
    // A `type="link"` / `"include"` outline (and one with no `type` at all) is still a folder:
    // its `url` is a web page or another OPML file, not a subscription.
    const legacyUrl = LEGACY_FEED_TYPES.has(outlineType) ? attrs.url : '';
    const xmlUrl = normalizeFeedInputUrl(attrs.xmlurl || legacyUrl);
    const title = (attrs.title || attrs.text || '').trim();
    // Did this outline *declare* itself a subscription, whatever became of the address?
    //
    // `xmlUrl` being empty has three different causes, and the old code treated all three the same
    // way — as "this is a folder": a genuine folder (no address at all), an outline that declared
    // an address we refuse (`ftp:`, `javascript:`, one carrying credentials), and a `type="link"`
    // bookmark whose `url=` is deliberately not a subscription. The last two said "I am an entry"
    // and were pushed onto `folderStack` anyway, so **every later sibling feed inherited a folder
    // named after them** — measured: `<outline type="rss" text="Broken" xmlUrl="ftp://x/">` followed
    // by a good feed put that feed in a folder called "Broken". The feed itself was dropped
    // silently (which is right); the folder it invented was not.
    //
    // A `type="link"` / `"include"` outline keeps its folder meaning: its `url` is a web page or
    // another OPML file, and an OPML 1.0 bookmark list is exactly what a folder is for.
    const declaresFeed = Boolean(attrs.xmlurl)
      || (Boolean(legacyUrl) && LEGACY_FEED_TYPES.has(outlineType));

    if (xmlUrl) {
      // One file often lists the same feed twice with and without a trailing slash; treating
      // those as two subscriptions would store every article of that feed twice.
      // The same key the store uses, so the parser and the importer agree on what is one feed.
      const normalizedKey = feedDedupeKey(xmlUrl);
      if (/^https?:\/\//i.test(xmlUrl) && !seen.has(normalizedKey)) {
        seen.add(normalizedKey);
        // `undefined` when the file does not declare it (a foreign export); the importer then
        // keeps its own rule for a title it can only take at face value.
        const declaredCustom = Object.prototype.hasOwnProperty.call(attrs, 'luminacustomtitle')
          ? attrs.luminacustomtitle === '1'
          : undefined;
        results.push({
          url: xmlUrl,
          title: title || xmlUrl,
          customTitle: declaredCustom,
          // `htmlUrl` becomes the base URL every relative link in the article body resolves
          // against, so it goes through the same http(s) gate as `xmlUrl`. An imported
          // `htmlUrl="javascript:alert(1)"` used to be stored as the feed's site and re-pointed
          // every relative link and image of that feed.
          siteUrl: httpSiteUrl(attrs.htmlurl),
          // The salt this store derives item ids from, when the file declares one (see
          // `idBaseAttr`). `httpSiteUrl`, not `normalizeFeedInputUrl`: an id salt must round-trip
          // byte for byte, and repairing or canonicalising it would re-key every article the
          // attribute exists to protect. A file from another reader has no such attribute, so
          // `attrs.luminaidbase` is `undefined`, this is `''`, and the importer falls back to
          // `xmlUrl` exactly as it did before.
          idBase: httpSiteUrl(attrs.luminaidbase),
          // The address **as the file wrote it**, before `normalizeFeedInputUrl()` repaired a
          // missing scheme. `importFeedList` refuses to import an address it had to repair
          // (`not-a-url` must not become a subscription that can never be fetched), and it can
          // only tell the two apart from the raw string — which is gone by the time the parser
          // returns. Without this, every scheme-less junk row in a file arrived at the importer
          // already shaped like `https://not-a-url/` and the gate passed it.
          declaredUrl: String(attrs.xmlurl || legacyUrl || '').trim(),
          folder: folderStack[folderStack.length - 1] || defaultFolder,
        });
      }
      // A feed outline's children are a feed's own sub-items, not a folder: nothing is pushed
      // for it, so a feed outline that is *not* self-closed must not push either.
      //
      // The line that used to be here pushed the inherited folder, which is exactly what a child
      // would have computed anyway — so it changed nothing for a well-formed file but left a
      // phantom entry on the stack when the file omits the `</outline>` (unclosed leaf). The
      // folder's own `</outline>` then popped the phantom instead, and *every later top-level
      // feed in the file inherited that folder* — silently, with no error and no way to tell it
      // from the exporter's intent.
      //
      // 但「不入栈」不等于「不需要配对」：显式闭合的订阅源 outline 有一个自己的 `</outline>`，
      // 必须记下来由它自己消费，否则那个标签会去弹文件夹。只对非自闭合的记——自闭合的 outline
      // 没有闭合标签，记了就永远扣不回去。`false` 表示这一层是订阅源，闭合时不碰 `folderStack`。
      if (!isSelfClosing) nesting.push(false);
    } else if (declaresFeed) {
      // Declared a feed, but the address is unusable: dropped, like every other value this parser
      // cannot honour — and *not* turned into a folder. The `nesting` entry is still pushed so its
      // own `</outline>` has something to claim and does not pop an outer folder.
      if (!isSelfClosing) nesting.push(false);
    } else if (!isSelfClosing) {
      folderStack.push(title || defaultFolder);
      nesting.push(true);
    }
  }

  return results;
}

export function generateOpml(feeds, title = 'Lumina RSS Subscriptions') {
  const byFolder = new Map();
  for (const feed of feeds) {
    const folder = (feed.folder || '').trim();
    if (!byFolder.has(folder)) byFolder.set(folder, []);
    byFolder.get(folder).push(feed);
  }

  const lines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<opml version="2.0">',
    '  <head>',
    `    <title>${escapeXml(title)}</title>`,
    `    <dateCreated>${new Date().toUTCString()}</dateCreated>`,
    '  </head>',
    '  <body>',
  ];

  for (const [folder, list] of byFolder.entries()) {
    if (folder) {
      lines.push(`    <outline text="${escapeXml(folder)}" title="${escapeXml(folder)}">`);
      for (const f of list) {
        lines.push(
          `      <outline type="rss" text="${escapeXml(f.title)}" title="${escapeXml(f.title)}" xmlUrl="${escapeXml(f.url)}" htmlUrl="${escapeXml(httpSiteUrl(f.siteUrl))}"${customTitleAttr(f)}${idBaseAttr(f)} />`
        );
      }
      lines.push('    </outline>');
    } else {
      for (const f of list) {
        lines.push(
          `    <outline type="rss" text="${escapeXml(f.title)}" title="${escapeXml(f.title)}" xmlUrl="${escapeXml(f.url)}" htmlUrl="${escapeXml(httpSiteUrl(f.siteUrl))}"${customTitleAttr(f)}${idBaseAttr(f)} />`
        );
      }
    }
  }

  lines.push('  </body>', '</opml>');
  return lines.join('\n');
}
