/**
 * Pure JavaScript RSS 2.0, RSS 1.0 (RDF), Atom 1.0, and JSON Feed 1.x parser,
 * plus HTML <link rel="alternate"> feed auto-discovery.
 * Zero DOMParser dependency so it runs identically in Chromium MV3 Service Workers,
 * Firefox MV3 Event Pages, browser UI pages, and Node.js tests.
 */
import { fnv1a } from './hash.js';
import { httpSiteUrl } from './url.js';

const NAMED_ENTITIES = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  ndash: '–',
  mdash: '—',
  lsquo: '‘',
  rsquo: '’',
  ldquo: '“',
  rdquo: '”',
  laquo: '«',
  raquo: '»',
  hellip: '…',
  bull: '•',
  middot: '·',
  copy: '©',
  reg: '®',
  trade: '™',
  times: '×',
  divide: '÷',
  euro: '€',
  pound: '£',
  yen: '¥',
  // Latin-1 letters. A feed that writes `Caf&eacute;` and gets the literal text
  // "Caf&eacute;" on screen looks broken, and this is the most common non-ASCII entity in
  // practice. The numeric form (`&#233;`) already worked; only the named spelling was missing.
  aacute: 'á', agrave: 'à', acirc: 'â', atilde: 'ã', auml: 'ä', aring: 'å', aelig: 'æ',
  ccedil: 'ç', eacute: 'é', egrave: 'è', ecirc: 'ê', euml: 'ë',
  iacute: 'í', igrave: 'ì', icirc: 'î', iuml: 'ï',
  ntilde: 'ñ', oacute: 'ó', ograve: 'ò', ocirc: 'ô', otilde: 'õ', ouml: 'ö', oslash: 'ø',
  uacute: 'ú', ugrave: 'ù', ucirc: 'û', uuml: 'ü', yacute: 'ý', yuml: 'ÿ', szlig: 'ß',
  Aacute: 'Á', Agrave: 'À', Acirc: 'Â', Atilde: 'Ã', Auml: 'Ä', Aring: 'Å', AElig: 'Æ',
  Ccedil: 'Ç', Eacute: 'É', Egrave: 'È', Ecirc: 'Ê', Euml: 'Ë',
  Iacute: 'Í', Igrave: 'Ì', Icirc: 'Î', Iuml: 'Ï',
  Ntilde: 'Ñ', Oacute: 'Ó', Ograve: 'Ò', Ocirc: 'Ô', Otilde: 'Õ', Ouml: 'Ö', Oslash: 'Ø',
  Uacute: 'Ú', Ugrave: 'Ù', Ucirc: 'Û', Uuml: 'Ü', Yacute: 'Ý',
  // Typography and maths.
  sect: '§', para: '¶', deg: '°', plusmn: '±', frac12: '½', frac14: '¼', frac34: '¾',
  sup2: '²', sup3: '³', micro: 'µ', iexcl: '¡', iquest: '¿', cent: '¢', curren: '¤',
  shy: '\u00AD', ensp: ' ', emsp: ' ', thinsp: ' ', zwnj: '\u200C', zwj: '\u200D',
  dagger: '†', Dagger: '‡', permil: '‰', prime: '′', Prime: '″', lsaquo: '‹', rsaquo: '›',
  infin: '∞', ne: '≠', le: '≤', ge: '≥', asymp: '≈', minus: '−', radic: '√', sum: '∑',
  prod: '∏', part: '∂', int: '∫', isin: '∈', notin: '∉', cap: '∩', cup: '∪',
  alpha: 'α', beta: 'β', gamma: 'γ', delta: 'δ', epsilon: 'ε', zeta: 'ζ', eta: 'η',
  theta: 'θ', iota: 'ι', kappa: 'κ', lambda: 'λ', mu: 'μ', nu: 'ν', xi: 'ξ', pi: 'π',
  rho: 'ρ', sigma: 'σ', tau: 'τ', upsilon: 'υ', phi: 'φ', chi: 'χ', psi: 'ψ', omega: 'ω',
  Alpha: 'Α', Beta: 'Β', Gamma: 'Γ', Delta: 'Δ', Theta: 'Θ', Lambda: 'Λ', Pi: 'Π',
  Sigma: 'Σ', Phi: 'Φ', Psi: 'Ψ', Omega: 'Ω',
  larr: '←', uarr: '↑', rarr: '→', darr: '↓', harr: '↔', rArr: '⇒', hArr: '⇔',
  loz: '◊', spades: '♠', clubs: '♣', hearts: '♥', diams: '♦',
  check: '✓', cross: '✗', star: '☆', starf: '★',
};

const TAG_REGEX_CACHE = new Map();
// Entity names may carry digits (`&frac12;`, `&sup2;`), so the name branch is `[a-zA-Z][a-zA-Z0-9]*`
// rather than letters only — the old class silently left those spellings on screen.
const ENTITY_RE = /&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z][a-zA-Z0-9]*);/g;
// The name is a bounded run: an unbounded `+` before a mandatory `=` backtracks over the whole
// run at every start position, which made `parseAttributes` quadratic (40 000 bare characters
// cost 608 ms) — and the OPML parser feeds it raw `outline` attribute strings.
//
// Unquoted values are accepted too. A well-formed OPML always quotes them, but requiring quotes
// meant a readable file (`<outline text=Tech xmlUrl=http://a.test/f>`) imported as an empty list
// with no error at all.
// A bare value includes `=`: attribute boundaries are whitespace, `>` and a quote, exactly as a
// browser reads them. Excluding `=` truncated every unquoted query string, so
// `xmlUrl=https://a.test/rss?x=1&y=2` was imported as `https://a.test/rss?x` — a silent
// subscription to the wrong address.
const ATTR_RE = /([a-zA-Z0-9_:-]{1,64})[ \t\n\r\f]{0,16}=[ \t\n\r\f]{0,16}(?:"([^"]*)"|'([^']*)'|([^\s>"']+))/g;
/**
 * MIME types that identify a feed.
 *
 * `parseFeed` handles RSS 1.0 / RDF, plain XML and JSON Feed, so the sniffer has to accept the
 * labels those feeds are actually served under. It used to list only the three `+xml`/`+json`
 * spellings: a site advertising `<link rel="alternate" type="application/rdf+xml">` (RSS 1.0 is
 * still common on older blogs) was reported as "this page has no feed" even though subscribing
 * by hand worked. `text/xml` / `application/xml` are what a lot of servers emit by default.
 *
 * Exported so the tab sniffer in `browser-api.js` uses the same list instead of a copy that can
 * drift — it already carried a hand-maintained duplicate of these three entries.
 */
export const FEED_MIME_TYPES = Object.freeze([
  'application/rss+xml',
  'application/atom+xml',
  'application/feed+json',
  'application/rdf+xml',
  'application/rss',
  'application/atom',
  'text/xml',
  'application/xml',
]);
const FEED_MIME_SET = new Set(FEED_MIME_TYPES);
// Hard ceiling on items materialised per fetch. Keeps a pathological feed (tens of
// thousands of entries, each with a body) from blowing the worker's memory budget;
// `maxArticlesPerFeed` never exceeds 200 in the UI, so 1000 is always enough.
export const MAX_ITEMS_PER_FEED = 1000;

// Ceilings on the short text fields an article row keeps.
//
// These are stored once per article, for every feed, forever — so an unbounded field is not
// just a rendering problem. A feed that pads its titles to 5 000 characters turns one
// subscription into 1 MB of rows, and the per-feed retention ceiling (200) multiplies that by
// 100 feeds: 98 MB of the 200 MB budget spent on padding, before a single body is cached.
// Real titles are well under 300 characters; the cap is generous enough to never bite a
// legitimate post and small enough that a hostile feed cannot own the store.
export const MAX_TITLE_CHARS = 512;
export const MAX_AUTHOR_CHARS = 256;
/** A URL longer than this is a data-URL or an attack, not an article address. */
export const MAX_URL_CHARS = 4096;

/** Trim a field to `limit`, cutting on a character boundary and marking the cut. */
function clampText(value, limit) {
  const str = typeof value === 'string' ? value : '';
  if (str.length <= limit) return str;
  // Cut on a code-point boundary so a surrogate pair is never split in half.
  const cut = str.slice(0, limit - 1);
  return `${cut.replace(/[\uD800-\uDBFF]$/, '')}…`;
}

/**
 * Coerce an arbitrary feed field to text. JSON Feed producers do emit numbers,
 * nulls and even nested objects where the spec says string; a single bad field
 * must never abort the whole feed.
 */
function asText(value) {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return '';
}

export function decodeXmlEntities(str) {
  if (!str) return '';
  const s = String(str);
  if (!s.includes('&')) return s;
  return s.replace(ENTITY_RE, (match, code) => {
    if (code[0] === '#') {
      const isHex = code[1] === 'x' || code[1] === 'X';
      const num = parseInt(code.slice(isHex ? 2 : 1), isHex ? 16 : 10);
      if (
        Number.isFinite(num)
        && num > 0
        && num <= 0x10ffff
        && (num < 0xd800 || num > 0xdfff)
      ) {
        return String.fromCodePoint(num);
      }
      return match;
    }
    // `hasOwn`, not `in` and not a bare lookup: `NAMED_ENTITIES` is a plain object literal, so
    // `&constructor;` and `&toString;` resolved through Object.prototype and decoded to native
    // function source — `"Use &constructor; here"` became `"Use function Object() { [native
    // code] } here"`, straight into a stored title. Browsers leave an unknown entity as text.
    if (Object.hasOwn(NAMED_ENTITIES, code)) return NAMED_ENTITIES[code];
    const lower = code.toLowerCase();
    if (lower !== code && Object.hasOwn(NAMED_ENTITIES, lower)) return NAMED_ENTITIES[lower];
    return match;
  });
}

/**
 * Escape a plain-text value for HTML.
 *
 * Only the three characters that can change the parse are escaped. The quotes are left alone on
 * purpose: this output goes into an element's *content*, never into an attribute, so escaping
 * them would only make `"quoted"` show as `&quot;quoted&quot;` on screen.
 */
function escapePlainText(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/**
 * Escape a value for an HTML *attribute*.
 *
 * Kept here rather than imported from `sanitizer.js`: that module imports this one (for
 * `decodeXmlEntities`), so reaching back would close a cycle. The quotes are what matter — this
 * is only used for an address that has to sit inside `href="…"`.
 */
function escapeAttribute(str) {
  return escapePlainText(str).replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

/**
 * Entity-decode the text of an already-extracted tag.
 *
 * There is deliberately no CDATA handling here. Both callers read tags from `maskCdata()`
 * output, where every `<![CDATA[` has already been replaced by a placeholder — so the old
 * `includes('<![CDATA[')` branch was unreachable, and it also hid a latent quadratic
 * (`split` with a lazy-star pattern rescans on every unterminated marker) that a future caller
 * could have re-exposed by passing raw markup.
 */
function stripCdata(raw) {
  if (!raw) return '';
  return decodeXmlEntities(raw.trim());
}

/**
 * Comment stripping, as a cursor scan rather than a lazy-star regex.
 *
 * `/<!--[\s\S]*?-->/` restarts at every unterminated marker and scans to the end of the
 * document each time, so a document full of `<!--` is quadratic: 64 KB took 132 ms and the
 * 5 MB feed ceiling extrapolates to minutes of blocked worker (the browser then kills it
 * mid-run). `indexOf` from an advancing position never re-reads a byte. CDATA sections are
 * skipped as units so a `<!--` inside one stays content, not a comment — which is what the
 * old combined regex was there for.
 */
export function stripXmlComments(xml) {
  if (!xml || !xml.includes('<!--')) return xml || '';
  const parts = [];
  let i = 0;
  // Hoisted out of the loop on purpose. Probing `<![CDATA[` from `i` on every comment is
  // quadratic for a document that has comments but no CDATA (the ordinary case): each miss
  // scans to EOF. Measured 32 KB = 25 ms, 256 KB = 1.5 s, so a 5 MB feed never finished.
  // Keeping the next marker position cached makes the whole walk linear.
  let nextCdata = xml.indexOf('<![CDATA[');
  for (;;) {
    const comment = xml.indexOf('<!--', i);
    if (comment === -1) {
      parts.push(xml.slice(i));
      return parts.join('');
    }
    // A `<!--` that sits inside a CDATA section belongs to that section's text. Re-probe only
    // once the cached marker has been passed, so a miss costs one scan for the whole document.
    if (nextCdata !== -1 && nextCdata < i) nextCdata = xml.indexOf('<![CDATA[', i);
    const cdata = nextCdata;
    if (cdata !== -1 && cdata < comment) {
      const cdataEnd = xml.indexOf(']]>', cdata + 9);
      if (cdataEnd === -1) {
        parts.push(xml.slice(i));
        return parts.join('');
      }
      parts.push(xml.slice(i, cdataEnd + 3));
      i = cdataEnd + 3;
      nextCdata = xml.indexOf('<![CDATA[', i);
      continue;
    }
    parts.push(xml.slice(i, comment));
    const end = xml.indexOf('-->', comment + 4);
    // An unterminated comment swallows the rest: the document is malformed there, and keeping
    // the raw marker would make the tag scanner read the tail as a declaration.
    if (end === -1) return parts.join('');
    i = end + 3;
  }
}

export function parseAttributes(attrStr) {
  const attrs = {};
  if (!attrStr) return attrs;
  ATTR_RE.lastIndex = 0;
  let m;
  while ((m = ATTR_RE.exec(attrStr)) !== null) {
    // `m[4]` is the unquoted form (see ATTR_RE).
    attrs[m[1].toLowerCase()] = decodeXmlEntities(m[2] ?? m[3] ?? m[4] ?? '');
  }
  return attrs;
}

/**
 * Opening tag of `tagName`, as a cursor scan.
 *
 * The previous single pattern —
 * `<name(?:\s+…)?(?:\/>|>([\s\S]{0,1000000}?)<\/name\s*>)` — retried its lazy body at every start
 * position, so a document that opened `<title>` many times without ever closing it rescanned up
 * to 1 MB forward per occurrence: measured 856 ms for 16 000 markers (112 KB) and 3.4 s for
 * 32 000, quadrupling per doubling. At the 5 MB feed ceiling that is tens of minutes of blocked
 * worker — the MV3-kill class the comment on `forEachBlock` says was fixed there but was left
 * here. The 1 MB body bound also meant a legitimate body over that size matched nothing at all:
 * a `<content:encoded>` with 1.1 MB of text silently parsed as empty.
 *
 * So: match only the opening tag (its attributes cannot contain `<`, which keeps this linear),
 * then locate the close tag from an advancing cursor. A close tag that is not found once cannot
 * be found later, so the scan stops instead of rescanning.
 *
 * Both searches run on the *original* string with a `gi` pattern. They used to run on a
 * `xml.toLowerCase()` copy and slice the original with the resulting index — valid only while the
 * two are the same length, and they are not: `'\u0130'.toLowerCase()` is two code units, so one
 * dotted capital I (ordinary Turkish — `İstanbul`, `İletişim`) shifted every later index by one
 * and blanked the title of every item after it.
 *
 * @param {string} xml document
 * @param {string} tagName element name
 * @returns {Array<{attrs: object, inner: string, text: string}>}
 */
function extractTags(xml, tagName) {
  const openRe = getOpenTagRegex(tagName);
  const closeRe = getCloseTagRegex(tagName);
  const results = [];
  let cursor = 0;
  for (;;) {
    openRe.lastIndex = cursor;
    const open = openRe.exec(xml);
    if (!open) break;
    const attrs = parseAttributes(open[1] || '');
    const tagEnd = open.index + open[0].length;
    // `<empty/>` is a complete element: its content is empty, not the next one's body.
    if (open[2] === '/') {
      results.push({ attrs, inner: '', text: '' });
      cursor = tagEnd;
      continue;
    }
    closeRe.lastIndex = tagEnd;
    const close = closeRe.exec(xml);
    // No close tag anywhere after this point: the rest of the document is not a usable element.
    // Stopping here is what makes the unclosed-marker case linear instead of quadratic.
    if (!close) break;
    const inner = xml.slice(tagEnd, close.index);
    results.push({ attrs, inner, text: stripCdata(inner) });
    cursor = close.index + close[0].length;
  }
  return results;
}

/** Cached opening-tag pattern: attributes only, no body. */
function getOpenTagRegex(tagName) {
  const key = `open:${tagName}`;
  let re = TAG_REGEX_CACHE.get(key);
  if (!re) {
    const escaped = escapeTagName(tagName);
    // Attribute values keep their quotes: a `>` inside a URL or a title
    // (`<media:content url="…?a=1>2">`) would otherwise truncate the tag. `/` is deliberately not
    // a separator inside the attribute run, and `<` cannot appear there at all — which is what
    // bounds this match to one tag.
    //
    // 属性组必须以非空白字符开头（`(?!\s)`），否则这个模式是二次方的。
    //
    // `\s+` 与紧随的属性组里「非引号分支」`[^>"'<]` **都能吃掉空白**：一串 n 个空白有 O(n)
    // 种切分方式（`\s+` 吃 1 个、属性组吃 n-1 个；吃 2 个、属性组吃 n-2 个……），每一种都要
    // 试到标签末尾失败才回溯。单次匹配就是 O(n²)，而 `parseFeed` 在**每个**起始位置重来一遍。
    // 实测（真实路径 `<title` + n 个空格 + ` a`，无 `>` 结尾）：8 000 个空白 48.9 ms、16 000
    // 192.6 ms、32 000 779 ms、64 000 3 085 ms——每翻倍 ×4。下载上限是 5 MB，外推就是几十分钟
    // 卡死 MV3 worker；`<title>`/`<link>`/`<author>`/`<image>` 全部读取点共用这一个函数。
    //
    // 前视断言把这个歧义消掉了：一旦属性组的第一位不许是空白，`\s+` 必须吃掉**全部**前导空白，
    // 切分方式只剩一种，与文档长度无关。实测同一输入降到 0.1 ms（64 KB），且**不改变任何行为**
    // ——50 万随机串逐字节比对，`exec` 的全部捕获组与 `parseAttributes` 输出差异均为 0。
    //
    // 两个被否决的方案，都实测过：
    //  - `\s{1,16}`（与同文件 `ATTR_RE` 的有界写法一致）：线性同样好（64 KB 1.6 ms），但属性组
    //    仍能吃空白，于是**超过 16 个空白**时捕获组内容变了——20 万随机串里 13 460 处差异，
    //    `<title` + 20 个空格 + `>` 的捕获组从 `""` 变成 `"    "`（多出的空白落进了属性串）。
    //    `parseAttributes` 的输出恰好没变，但 `exec` 的原始捕获组变了，会改变畸形输入的归类。
    //  - `(?=(\s+))\1`（前视 + 反向引用，原子地吃掉整段空白）：性能最好（0.03 ms），但它把捕获组
    //    整体右移一位，且外层可选组在「有空白但无属性」时匹配失败——实测第二个 `<title>` 再也
    //    匹配不到，20 万随机串里 232 处差异。要用它就得重排全部捕获组编号。
    re = new RegExp(
      `<${escaped}(?:\\s+((?!\\s)(?:[^>"'<]|"[^"]*"|'[^']*')*?))?(\\/)?>`,
      'gi'
    );
    TAG_REGEX_CACHE.set(key, re);
  }
  return re;
}

/** Cached close-tag pattern, `</name\s*>`. */
function getCloseTagRegex(tagName) {
  const key = `close:${tagName}`;
  let re = TAG_REGEX_CACHE.get(key);
  if (!re) {
    re = new RegExp(`<\\/${escapeTagName(tagName)}\\s*>`, 'gi');
    TAG_REGEX_CACHE.set(key, re);
  }
  return re;
}

function escapeTagName(tagName) {
  return tagName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Namespace URIs whose *conventional* prefixes both readers hard-code.
 *
 * An XML prefix is an arbitrary local label; only the URI identifies the namespace. Both readers
 * matched the six conventional spellings literally (`content:encoded`, `dc:creator`, `dc:date`,
 * `itunes:summary`, `itunes:author`, `media:description`), so a valid RSS 2.0 document that
 * declared `xmlns:c="http://purl.org/rss/1.0/modules/content/"` and wrote `<c:encoded>` parsed as
 * if the item had no body at all — a blank article while the usable summary sat right there. The
 * same applies to `dc:date`: under any other prefix the item came out undated, and an undated
 * item is stored as "now", so it jumped to the top of the list as the newest article on *every*
 * parse. That is a data-corruption class, not a display nit.
 */
const NAMESPACE_URIS = {
  content: 'http://purl.org/rss/1.0/modules/content/',
  dc: 'http://purl.org/dc/elements/1.1/',
  itunes: 'http://www.itunes.com/dtds/podcast-1.0.dtd',
  media: 'http://search.yahoo.com/mrss/',
};

// 前缀声明的数量上限，以及每个常规名最多派生一个别名（见 `withNamespaceAliases`）。
//
// 一条 `xmlns:cN="…"` 只要 52 字节，而它派生出的每个别名都让 `firstTag` 对**每个条目**多做一遍
// `extractTags` 全文扫描：单条目代价 O(别名数)，整文档 O(别名数 × 条目数)，两个量都由攻击者控制
// 且都在同一个 5 MB 下载预算里。实测（1000 条目 = MAX_ITEMS_PER_FEED）：别名 0 个 8 ms、5000 个
// 2.5 s、40000 个 29 s；把 5 MB 填满（88000 条声明）76.4 s，而同样大小的无别名文档 21 ms。
//
// 一份真实订阅源不会声明 8 个以上的已知命名空间前缀，所以这是硬上限而不是启发式。
const MAX_NAMESPACE_PREFIXES = 8;

// 只有这四个 URI 能派生别名，绑定到其它 URI 的声明永远不会被用到，因此根本不必存进 Map。
const ALIASABLE_URIS = new Set(Object.values(NAMESPACE_URIS));

// `xmlns:PREFIX="URI"` — one linear scan per document.
//
// The prefix run is bounded and the value must be quoted, for the same reason `ATTR_RE` is
// bounded: an unbounded name run in front of a mandatory `=` backtracks over the whole run at
// every start position. Quotes make the value a unit, so a `>` inside it cannot truncate the
// declaration. Unquoted spellings are not XML and are ignored.
const XMLNS_RE = /xmlns:([a-zA-Z_][\w.-]{0,64})[ \t\n\r\f]{0,8}=[ \t\n\r\f]{0,8}(?:"([^"]*)"|'([^']*)')/g;

/**
 * Prefix -> namespace URI, from the document's own declarations, capped and de-noised.
 *
 * Scanned on the **CDATA-masked** text: a declaration quoted inside a CDATA body is text, not
 * markup, and must not be able to re-point a namespace. First declaration wins, which for a
 * normal feed is the root element's — the one that applies to the whole document.
 *
 * Only declarations that can actually become an alias are kept (a known namespace URI), and
 * **at most one prefix per URI** — `withNamespaceAliases` uses one alias per conventional name,
 * so a second spelling of the same namespace is dead weight that only costs another whole-block
 * scan per item. That also makes the map's size a constant (the four aliasable URIs) instead of a
 * function of the document, which is the whole point: this map is the multiplier in the
 * aliases × items cost. `MAX_NAMESPACE_PREFIXES` stays as a backstop.
 *
 * Per-URI rather than a flat "first N declarations": with a flat cap, a hostile document could
 * spend the whole budget on one namespace (`xmlns:c0…c7` all bound to the content module) and
 * starve the Dublin Core alias that a legitimate neighbour needs. A real feed that declares both
 * keeps both, whatever order it declares them in.
 *
 * @param {string} masked document with CDATA replaced by placeholders
 * @returns {Map<string, string>}
 */
function collectNamespacePrefixes(masked) {
  const prefixes = new Map();
  if (!masked || !masked.includes('xmlns:')) return prefixes;
  const takenUris = new Set();
  XMLNS_RE.lastIndex = 0;
  let match;
  while ((match = XMLNS_RE.exec(masked)) !== null) {
    const prefix = match[1];
    const uri = (match[2] ?? match[3] ?? '').trim();
    if (!uri || prefixes.has(prefix) || !ALIASABLE_URIS.has(uri) || takenUris.has(uri)) continue;
    if (prefixes.size >= MAX_NAMESPACE_PREFIXES) break;
    takenUris.add(uri);
    prefixes.set(prefix, uri);
  }
  return prefixes;
}

/**
 * Expand conventional tag names with the same-namespace spellings *this* document declares.
 *
 * The conventional name stays the **first** candidate, so a feed that declares no namespaces —
 * or the usual ones — parses byte-identically to before; an alias is only ever appended, and
 * only for a prefix bound to the very URI the conventional prefix conventionally means. A prefix
 * bound to something else never becomes an alias (`xmlns:dc="https://example.test/other"` cannot
 * shadow Dublin Core).
 *
 * Aliases are inserted immediately after their conventional spelling so precedence inside a
 * single namespace family is preserved: `['published', 'updated', 'dc:date']` becomes
 * `['published', 'updated', 'dc:date', 'dcterms:date']`, and `updated` still beats a
 * `dcterms:date` the way it beat `dc:date`.
 *
 * **At most one alias per conventional name.** Every alias costs one whole-block `extractTags`
 * scan per item, and a document can declare an unbounded number of prefixes for the same URI, so
 * "one alias per declaration" made the parse linear-in-declarations times items — both attacker
 * controlled, both inside the same 5 MB budget (see `collectNamespacePrefixes`). The first
 * non-conventional prefix bound to the URI is the one kept — document order, so the choice is
 * deterministic and a feed that declares `xmlns:c` once behaves exactly as before.
 *
 * @param {string[]} tagNames conventional names, in precedence order
 * @param {Map<string, string>} prefixes the document's declarations
 * @returns {string[]} the same list, with aliases appended in place
 */
function withNamespaceAliases(tagNames, prefixes) {
  if (prefixes.size === 0) return tagNames;
  const expanded = [];
  for (const tagName of tagNames) {
    expanded.push(tagName);
    const colon = tagName.indexOf(':');
    if (colon <= 0) continue;
    const conventional = tagName.slice(0, colon);
    const uri = NAMESPACE_URIS[conventional];
    if (!uri) continue;
    const localName = tagName.slice(colon + 1);
    for (const [prefix, boundUri] of prefixes) {
      if (boundUri === uri && prefix !== conventional) {
        expanded.push(`${prefix}:${localName}`);
        break;
      }
    }
  }
  return expanded;
}

/**
 * Remove `<name …>…</name>` blocks from a fragment, linearly.
 *
 * Both call sites used `<name(?=[\s/>])[\s\S]*?</name\s*>` with the `g` flag. A lazy body
 * retries its terminator at every position, so one *unclosed* `<source>` or `<image>` made the
 * match rescan to the end of the fragment, and every later occurrence did it again: measured
 * 4× per doubling (256 KB ≈ 1 s, 1 MB ≈ 16 s) and the feed ceiling is 5 MB, i.e. minutes of a
 * blocked service worker that MV3 then kills mid-refresh — the same quadratic shape already
 * removed from the comment, CDATA, prolog and item-block scanners.
 *
 * An opener with no matching close tag is *left alone* (the old regex simply did not match it),
 * and the walk resumes one character past it, so the whole scan is linear and never restarts.
 *
 * @param {string} text fragment to strip from
 * @param {string[]} names element names whose blocks are dropped
 * @returns {string} the fragment without those blocks
 */
function stripElementBlocks(text, names) {
  if (!text) return text;
  const wanted = new Set(names.map((name) => name.toLowerCase()));
  if (!text.includes('<')) return text;
  const parts = [];
  let cursor = 0;
  let i = 0;
  // "No close tag for this name exists at or after this position", per name.
  //
  // The scan only moves forward, so a miss recorded at P makes every later probe with
  // `from >= P` a miss too. Without this memo every *unclosed* opener paid another full
  // scan to EOF — the same quadratic shape the regex had, just in `indexOf` clothing
  // (measured: 16k unclosed markers still took 250 ms and 64k took 4 s).
  const missFrom = new Map();
  for (;;) {
    const lt = text.indexOf('<', i);
    if (lt === -1) break;
    // One whole tag, quote-aware, so a `>` inside an attribute value cannot end it early.
    let k = lt + 1;
    const nameStart = k;
    while (k < text.length) {
      const code = text.charCodeAt(k);
      if (code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d || code === 0x0c
        || code === 0x3e || code === 0x2f) break;
      k += 1;
    }
    const name = text.slice(nameStart, k).toLowerCase();
    // Find this tag's `>`, honouring quotes.
    //
    // The walk also stops at `<`, and that is load-bearing, not cosmetic. A tag body never
    // contains `<` outside a quoted value, so a `<` here means the opener never closes — but
    // this loop used to run past it to the next `>` anywhere in the document. A header made of
    // `'<image '.repeat(n) + '>'` was therefore rescanned to EOF from *every* opener, and the
    // `missFrom` memo below cannot help: it is only consulted *after* this walk. Measured on
    // this module before the fix: n=2 000 33 ms, 4 000 107 ms, 8 000 417 ms, 16 000 1 301 ms —
    // 4× per doubling, i.e. tens of minutes of a blocked service worker at the 5 MB feed
    // ceiling. The same shape with `'<source '` inside one Atom `<entry>` is identical
    // (16 000 → 1.6 s), because this one function serves both strips.
    //
    // Treating it as unterminated (`end = text.length`) is exactly the outcome the `end >=
    // text.length` break below already had for "there is no `>` anywhere", so a well-formed
    // fragment — where every opener closes before the next `<` — behaves byte-identically:
    // `'<image/>'` is still removed on its own, a `>` inside a quoted attribute value still
    // does not end the tag, and an unclosed opener is still left alone.
    let end = k;
    while (end < text.length) {
      const code = text.charCodeAt(end);
      if (code === 0x3e) break;
      if (code === 0x3c) {
        end = text.length;
        break;
      }
      if (code === 0x22 || code === 0x27) {
        const closeQuote = text.indexOf(text[end], end + 1);
        if (closeQuote === -1) {
          end = text.length;
          break;
        }
        end = closeQuote + 1;
        continue;
      }
      end += 1;
    }
    if (end >= text.length) break;
    if (!wanted.has(name)) {
      i = end + 1;
      continue;
    }
    // A self-closing block is removed on its own; `<image/>` carries no body.
    if (text.charCodeAt(end - 1) === 0x2f) {
      parts.push(text.slice(cursor, lt));
      cursor = end + 1;
      i = end + 1;
      continue;
    }
    const missAt = missFrom.get(name);
    if (missAt !== undefined && end + 1 >= missAt) {
      // Known-closed-nowhere: keep the opener and step past it without rescanning.
      i = lt + 1;
      continue;
    }
    const close = getCloseTagRegex(name);
    close.lastIndex = end + 1;
    const match = close.exec(text);
    if (!match) {
      // Unclosed: keep the opener (and whatever follows it) as it was, as the regex did.
      missFrom.set(name, end + 1);
      i = lt + 1;
      continue;
    }
    parts.push(text.slice(cursor, lt));
    cursor = match.index + match[0].length;
    i = cursor;
  }
  if (parts.length === 0) return text;
  parts.push(text.slice(cursor));
  return parts.join('');
}

/**
 * Walk the item/entry blocks of a feed with `indexOf`, not a lazy-star regex.
 *
 * `<item\b[^>]*>([\s\S]*?)</item>` is quadratic on a malformed feed: the lazy body retries its
 * terminator at every position, and every `<item` start position rescans the rest of the
 * document. A document of unclosed `<item>` markers measured 11 ms at 2 000, 179 ms at 8 000 and
 * 1.1 s at 20 000 — and `MAX_FEED_BYTES` is 5 MB, so a truncated download would hold the worker
 * for minutes before MV3 killed it mid-refresh. `indexOf` from an advancing cursor is linear in
 * every case and cannot be made to rescan.
 *
 * The opener's attributes travel with the block body. RFC 4287 §2 allows `xml:base` on *any*
 * element, and an entry that declares its own base is a real pattern (an aggregator re-hosting
 * posts on a CDN prefix); reading only the root `<feed>`'s base resolved such an entry's
 * `posts/1.html` against the wrong host, so "open original" 404'd. Handing the attributes to the
 * callback is the minimal change: the block boundaries are untouched, so this cannot shift what
 * counts as an item.
 *
 * @param {string} xml document (already CDATA-masked)
 * @param {string} name element name, `item` or `entry`
 * @param {number} limit stop after this many blocks
 * @param {(block: string, attrs: object) => void} onBlock receives each block body and the
 *   parsed attributes of its opening tag
 */
function forEachBlock(xml, name, limit, onBlock) {
  // Searched with `gi` patterns on the *original* string, not `xml.toLowerCase()`.
  //
  // The folded-copy form is only valid while the copy has the same length, and it does not:
  // `'\u0130'.toLowerCase()` is two code units, so a single dotted capital I — ordinary Turkish
  // (`İstanbul`, `İletişim`) — shifted every later index by one. A channel title containing one
  // blanked the title of every item after it. A regex keeps `lastIndex` relative to the original.
  const openRe = new RegExp(`<${escapeTagName(name)}(?=[\\s/>])`, 'gi');
  // `</item>` used to be required verbatim, so `</item >` — legal XML, `ETag ::= '</' Name S? '>'`
  // — made the scanner run to the *next* item's close tag: two items merged into one and the
  // second one's title, link and body were lost. `\s*` before `>` accepts both spellings.
  const closeRe = new RegExp(`<\\/${escapeTagName(name)}\\s*>`, 'gi');
  let count = 0;
  let cursor = 0;
  while (count < limit) {
    openRe.lastIndex = cursor;
    const open = openRe.exec(xml);
    if (!open) return;
    const start = open.index;
    const bodyStart = xml.indexOf('>', start);
    if (bodyStart < 0) return;
    // `open[0]` is `<entry` / `<item` (the pattern stops at the first delimiter), so the slice
    // between it and `>` is exactly the attribute run — the tag name itself is never parsed as
    // an attribute because it carries no `=`.
    const attrs = parseAttributes(xml.slice(start + open[0].length, bodyStart));
    // A self-closing `<item/>` is an empty block, not the opening of the next one.
    //
    // Without this the scanner looked for `</item>` and found the *next* item's closing tag, so
    // `<item/><item>…</item>` produced one item whose body was the second one's — the real first
    // item vanished and the second was silently duplicated as its own content.
    if (xml.charCodeAt(bodyStart - 1) === 0x2f) {
      onBlock('', attrs);
      count += 1;
      cursor = bodyStart + 1;
      continue;
    }
    closeRe.lastIndex = bodyStart + 1;
    const close = closeRe.exec(xml);
    // No closing tag left: the rest of the document is not a usable block.
    if (!close) return;
    onBlock(xml.slice(bodyStart + 1, close.index), attrs);
    count += 1;
    cursor = close.index + close[0].length;
  }
}

function firstTag(xml, tagNames) {
  for (const name of tagNames) {
    const matches = extractTags(xml, name);
    for (const item of matches) {
      if (item.text.trim()) {
        return item;
      }
    }
  }
  return null;
}

/**
 * Like `firstTag`, but an element with no text is still a match when it carries attributes.
 *
 * `firstTag` skips empty ones on purpose (an empty `<title>` must not beat a populated one), and
 * that is right for text lookups. It is wrong for the two elements whose whole payload is in
 * their attributes: a self-closing `<content type="text/html" src="…"/>` (RFC 4287 §4.1.3.2 keeps
 * the body out of line) and the root `<feed xml:base="…">`. Both came back `null`, so the
 * out-of-line body rendered as an empty article and `xml:base` was ignored entirely.
 *
 * @param {string} xml
 * @param {string[]} tagNames
 * @returns {{attrs: object, inner: string, text: string}|null}
 */
function firstTagWithAttrs(xml, tagNames) {
  for (const name of tagNames) {
    const matches = extractTags(xml, name);
    for (const item of matches) {
      if (item.text.trim() || Object.keys(item.attrs || {}).length > 0) return item;
    }
  }
  return null;
}

function firstTagText(xml, tagNames) {
  return firstTag(xml, tagNames)?.text.trim() || '';
}

function resolveUrl(href, baseUrl) {
  if (!href) return '';
  const cleaned = asText(href).trim();
  // Checked before the parse: a multi-megabyte data-URL would otherwise be run through the
  // URL parser (and stored) just to be thrown away by the caller's http(s) check.
  if (cleaned.length > MAX_URL_CHARS) return '';
  try {
    return new URL(cleaned, baseUrl || undefined).href;
  } catch (_) {
    return cleaned;
  }
}

// Plausibility window for a numeric epoch. A padded or truncated timestamp (11 digits, say)
// used to be read as milliseconds and parked the article in 1970, where retention deleted it
// first. Anything outside this window is treated as "no date" instead of a wrong date.
const MIN_DATE_MS = Date.UTC(1990, 0, 1);
const MAX_FUTURE_MS = 5 * 365 * 24 * 60 * 60 * 1000;

/**
 * @param {number} value numeric epoch
 * @param {boolean} preferSeconds unit the digit count suggested
 * @returns {number|null} epoch ms, or null when neither unit is plausible
 */
function epochToMs(value, preferSeconds) {
  if (!Number.isFinite(value) || value <= 0) return null;
  const asSeconds = value * 1000;
  const asMillis = value;
  const latest = Date.now() + MAX_FUTURE_MS;
  const sane = (ms) => ms >= MIN_DATE_MS && ms <= latest;
  const candidates = preferSeconds ? [asSeconds, asMillis] : [asMillis, asSeconds];
  for (const candidate of candidates) {
    if (sane(candidate)) return candidate;
  }
  return null;
}

/**
 * Parse a feed date into epoch ms plus whether the item actually declared one.
 *
 * Accepts RFC 822 / RFC 3339 / `YYYY-MM-DD HH:MM(:SS)` (space instead of `T`), and the
 * bare Unix epochs JSON Feed producers emit instead of the RFC 3339 string the spec asks
 * for (10 digits = seconds, 13 = milliseconds). Undated items get "now" so they still sort
 * as new instead of vanishing at the bottom of the list.
 *
 * `dated` matters beyond display: an undated item must never be keyed by that "now" value,
 * or every fetch re-keys it (see `makeFallbackKeyer`).
 */
function parseDateInfo(dateStr) {
  const s = asText(dateStr).trim();
  if (!s) return { ms: Date.now(), dated: false };
  if (/^\d{9,14}$/.test(s)) {
    const ms = epochToMs(Number(s), s.length <= 10);
    if (ms !== null) return { ms, dated: true };
  }
  // `YYYY-MM-DD HH:MM(:SS)` — a space where RFC 3339 wants `T` — is normalised *before*
  // parsing, not as a fallback.
  //
  // V8 happily accepts the space form, but it reads it as **local** time: the same
  // `<pubDate>2024-03-04 10:00:00</pubDate>` stored 10:00Z in UTC, 02:00Z in Asia/Shanghai and
  // 15:00Z in America/New_York, a ±14 h spread for one declared instant. Two readers of the same
  // feed therefore disagreed about when a post was published, and interleaving with feeds that
  // use proper RFC 822/3339 dates (which parse to a fixed instant) sorted items wrongly — and a
  // 23:30 local reading could land in the future. The old repair only ran when `Date.parse`
  // *failed*, which for this shape it never does, so it was unreachable.
  //
  // The value carries no zone designator at all, so it names no instant; the only deterministic
  // reading is UTC (appending `Z`, because a bare `…T10:00` is local time by specification and
  // would reintroduce the same dependence). Only this exact shape is rewritten: `… 10:00 +0800`
  // and `… 10:00Z` already name an instant and keep it.
  //
  // **Both** no-zone shapes, `T` as well as space. The separator was the whole difference: the
  // space form was normalised and the `T` form — the one RFC 3339 actually prescribes, and the
  // one every generator emits — fell straight through to `Date.parse`, which reads a bare
  // `2024-03-04T10:00:00` as *local* time. Measured across zones: 10:00Z in UTC, 02:00Z in
  // Asia/Shanghai, 15:00Z in America/New_York — the same ±14 h spread, and the same
  // re-keying/sorting damage, for a one-character difference in the document. The `$` anchor is
  // what keeps this honest: an offset or `Z` after the time does not match, so those three forms
  // are still handed to `Date.parse` verbatim.
  const zoneLess = /^(\d{4}-\d{2}-\d{2})(?:[ \t]+|T)(\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)$/i.exec(s);
  const spaceForm = zoneLess ? `${zoneLess[1]}T${zoneLess[2]}Z` : '';
  let parsed = spaceForm ? Date.parse(spaceForm) : Date.parse(s);
  if (!Number.isFinite(parsed) && !spaceForm && /^\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}/.test(s)) {
    parsed = Date.parse(s.replace(/\s+/, 'T'));
  }
  // The plausibility window applies to string dates too, not just to numeric epochs.
  //
  // `epochToMs` rejects anything outside 1990…now+5y, but the `Date.parse` path returned whatever
  // V8 accepted: `Fri, 01 Jan 2100 00:00:00 GMT` became a year-2100 item that pinned itself to
  // the top of the list forever and never aged out, and `0001-01-01T00:00:00Z` became an item
  // retention deleted on arrival — while the *same instant* as a numeric epoch was correctly
  // treated as undated. A date outside the window is "no date", which is what the caller already
  // knows how to handle.
  if (!Number.isFinite(parsed)) return { ms: Date.now(), dated: false };
  const latest = Date.now() + MAX_FUTURE_MS;
  if (parsed < MIN_DATE_MS || parsed > latest) return { ms: Date.now(), dated: false };
  return { ms: parsed, dated: true };
}

/**
 * Key generator for items that carry neither a guid nor a link (invalid, but real).
 *
 * The key must not depend on the item's *position*: a feed that prepends a new post shifts
 * every other index, and keying on the index re-added the whole back catalogue as "new" on
 * every refresh. It must not depend on the parse-time clock either — an undated item gets
 * "now" from `parseDateInfo`, which would do exactly the same. What is left is the title
 * (plus the item's own declared timestamp when it has one, so two posts that share a title
 * stay distinct) and an ordinal among identical titles, which keeps three linkless items
 * apart without ever moving.
 *
 * The counter is per feed parse, so callers create one keyer per feed.
 */
function makeFallbackKeyer() {
  const seen = new Map();
  return (title, publishedAt, dated) => {
    const base = `${asText(title).trim() || 'untitled'}#${dated ? publishedAt : 0}`;
    const ordinal = seen.get(base) || 0;
    seen.set(base, ordinal + 1);
    return `${base}#${ordinal}`;
  };
}

/**
 * Stable per-item id.
 *
 * `idBase` is the feed's *identity* (stored on the feed record), not its current download
 * URL: a feed that starts redirecting must not re-key every article and duplicate the
 * whole list. `fallbackKey` is only consulted for items without a guid or a link, and it must be
 * passed as a **thunk** (`() => key`) so that consulting it is the only thing that advances the
 * keyer's per-title counter — see the comment in the body for what passing a string cost.
 *
 * `link` must be the link *as the item declared it*, not the resolved absolute form: a
 * relative `/p/1` resolves against the channel's `<link>`, so keying on the resolved value
 * re-keyed every article the moment the site moved from `http` to `https` or added `www` —
 * the exact failure `idBase` exists to prevent, one level down. Absolute links are already
 * independent of the channel, and using them keeps ids identical to what earlier versions
 * stored for the feeds that dominate in practice.
 */
function buildItemId(idBase, guid, link, fallbackKey) {
  // `guid || link` picked the guid whenever it was *truthy*, and a CDATA-wrapped whitespace guid
  // (`<![CDATA[  ]]>`) is truthy but trims to nothing — so the usable link was thrown away and
  // the title-based fallback key was used instead. Editing the title then re-added the article.
  const stable = asText(guid).trim() || asText(link).trim();
  // `fallbackKey` 是**惰性**的（thunk），只在真的没有 guid/link 时才求值。
  //
  // 它由 `makeFallbackKeyer` 生成，而那个函数是**有副作用的**：每调用一次就给该标题的序号 +1。
  // 旧签名收的是已求值的字符串，三个调用点写的都是 `fallbackKey(title, …)`——于是**每个条目**
  // 都烧掉一个序号，哪怕它有 guid/link、根本用不到 fallback key。后果是序号取决于「同一份源里
  // 还有哪些条目」而不是这篇文章自己，`makeFallbackKeyer` 文档承诺的「key 不能依赖位置」就此
  // 失效。实测（同标题 `Same`，有 pubDate）：
  //   前面有一个同标题带 guid 的条目: 无 guid 的那两个 → art_lqgyev, art_m0gk3u
  //   去掉那个兄弟条目（其余完全不变）: 同一篇文章     → art_lghcpw   ← id 变了
  //   前面插入一个同标题带 guid 的新条目: 原有两个 id 全变
  // 而 id 一变，整段就以「全新未读」重新入库、旧行残留、每轮刷新重复计数并弹通知。
  //
  // 传函数进来（`typeof fallbackKey === 'function'`）才求值，否则按老写法当字符串用——测试与
  // 外部调用者可能直接传一个算好的 key。
  const key = stable || (typeof fallbackKey === 'function' ? fallbackKey() : fallbackKey);
  return `art_${fnv1a(`${idBase}::${key}`)}`;
}

/**
 * The value an item id should be keyed on: the declared link when it is relative (see
 * `buildItemId`), the resolved one otherwise.
 */
function idLinkFor(rawLink, resolvedLink) {
  const raw = asText(rawLink).trim();
  if (!raw) return resolvedLink;
  return /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(raw) ? resolvedLink : raw;
}

// Placeholder wrapper for a masked CDATA section: control characters cannot occur in the
// markup we scan, so a placeholder can never be confused with feed text.
const CDATA_PLACEHOLDER_RE = /\u0000(\d+)\u0000/g;

/**
 * Replace CDATA sections with inert placeholders before the item/entry boundaries are
 * located.
 *
 * A post about XML legitimately contains `</item>` inside its CDATA body; the boundary regex
 * stopped there, so the block was truncated and the article arrived with no content at all.
 * Masking keeps the scan blind to markup that lives inside CDATA.
 *
 * **The caller must keep the masked text masked while it reads tags, and restore only the
 * values it keeps.** Restoring a whole header or item block and *then* running `extractTags`
 * over it let markup inside a channel `<description>` or an entry `<summary>` be parsed as
 * real elements: a CDATA `<link>`/`<title>` there hijacked the feed title and re-pointed every
 * relative item link (and therefore every item id) at an attacker's host. `restore()` exists
 * for field values, not for regions.
 *
 * @param {string} xml
 * @returns {{masked: string, restore: (text: string) => string}}
 */
function maskCdata(xml) {
  // A literal NUL cannot appear in XML (it is not a legal character), but a JSON Feed or a
  // hand-written file can carry one, and this module's placeholders are `\u0000<n>\u0000`. A body
  // containing that shape was restored as *another field's* CDATA: `<item><title>&#0;0&#0;</title>`
  // came back with the channel's `<title>` text, so one field's content leaked into another's.
  // Mapping it to U+FFFD first is what the HTML tokenizer does anyway, and it removes the whole
  // collision class.
  const source = String(xml).replace(/\u0000/g, '\uFFFD');
  // A section is stored as its *content*, without the `<![CDATA[` / `]]>` markers: a restored
  // value is what the author wrote inside the section, verbatim (CDATA is not entity-decoded),
  // and `stripCdata` already reports it that way.
  const sections = [];
  const parts = [];
  let i = 0;
  for (;;) {
    const start = source.indexOf('<![CDATA[', i);
    if (start === -1) {
      parts.push(source.slice(i));
      break;
    }
    const end = source.indexOf(']]>', start + 9);
    parts.push(source.slice(i, start));
    if (end === -1) {
      // Unterminated: the section never closes, so the tail is its content. Masking it keeps
      // the tail from being read as markup — the same reason the terminated case is masked.
      sections.push(source.slice(start + 9));
      parts.push(`\u0000${sections.length - 1}\u0000`);
      break;
    }
    // `source`, not `xml`: the NUL sanitising above is exactly what keeps the
    // `\u0000<n>\u0000` placeholder shape un-forgeable, and reading the section from the raw
    // document let a literal NUL travel into a stored field.
    sections.push(source.slice(start + 9, end));
    parts.push(`\u0000${sections.length - 1}\u0000`);
    i = end + 3;
  }
  const restore = (text) => (text.includes('\u0000')
    ? text.replace(CDATA_PLACEHOLDER_RE, (whole, index) => sections[Number(index)] ?? whole)
    : text);
  return { masked: parts.join(''), restore };
}

/**
 * Discover RSS/Atom/JSON Feed URLs from an HTML page's <link rel="alternate"> tags.
 */
export function discoverFeedsFromHtml(html, baseUrl) {
  if (!html || typeof html !== 'string') return [];
  // The `<head>` window is found with linear scans, not a lazy regex.
  //
  // `/<head\b[^>]*>([\s\S]*?)<\/head>/i` rescans to the end of the document at *every* `<head`
  // when the closing tag is missing, so a hostile page of unclosed `<head` elements was
  // quadratic — 234 KB took 2.6 s, and this runs in the worker on the 5 MB body of a page that
  // failed to parse as a feed.
  //
  // Replacing the *body* search with `indexOf` left the opener itself quadratic: `[^>]*` happily
  // crosses `<`, so at every `<head` with no `>` after it the scan runs to EOF and backtracks
  // before retrying at the next occurrence. Measured on `<head` repeated: 19 KB 21 ms, 39 KB
  // 84 ms, 78 KB 335 ms, 156 KB 1 366 ms — 4× per doubling, i.e. ~25 minutes at the 5 MB
  // ceiling, on the subscribe path where the body did not parse as a feed.
  //
  // The quoted-value shape below bounds the run to one tag (a tag body never contains `<`), and
  // the search is anchored to `<head` followed by a real tag delimiter so `<header>` is not it.
  const headTagRe = /<head(?=[\s/>])((?:[^>"'<]|"[^"]*"|'[^']*')*)>/i;
  const headMatch = headTagRe.exec(html);
  const headOpen = headMatch ? headMatch.index : -1;
  let scope;
  if (headOpen < 0) {
    scope = html.slice(0, 32_768);
  } else {
    const headClose = html.indexOf('</head>', headOpen);
    const headTagEnd = headOpen + headMatch[0].length;
    scope = headClose > headTagEnd
      ? html.slice(headTagEnd, headClose)
      : html.slice(headTagEnd, headTagEnd + 32_768);
  }
  // Quotes are matched as a unit so a `>` inside an attribute value (a title such as
  // "A > B") cannot truncate the tag and hide the feed behind it. `<` is excluded from the
  // unquoted run for the same reason as in `getTagRegex`: a tag body never contains one, and
  // letting it through made a document full of unclosed `<link ` elements rescan the whole
  // remainder at every occurrence (4 s for 20k of them, on the subscribe path).
  //
  // 后面**不能**再跟 `\s*`：贪婪组 `[^>"'<]` 已经包含空白和 `/`，两个量词计量同一批字符，
  // 于是串尾的一长串空白有 O(n) 种切分方式被逐一尝试。实测
  // `discoverFeedsFromHtml('<html><head><link' + ' '.repeat(n) + '</head></html>')`：8 000 个
  // 空白 17.5 ms、16 000 68.2 ms、32 000 275 ms、64 000 1 094 ms（每翻倍 ×4）。有 `</head>`
  // 时 `scope` 是整段 head，没有 32 KB 上限，规模直接受 5 MB 页面体约束——而这正是「订阅一个
  // 不是订阅源的页面」的必经路径。删掉重复的 `\s*` 后同一输入降到 0.5 ms（64 KB），`\/?` 仍在，
  // 自闭合写法照样匹配；15 种形态（`<link>`、`<link/>`、`<link />`、带引号 `>`、换行分隔属性、
  // 裸值属性、`<linkx>` 非链接等）的匹配文本与捕获组逐字节相同。
  const linkRe = /<link\b((?:[^>"'<]|"[^"]*"|'[^']*')*)\/?>/gi;
  const seen = new Set();
  const found = [];

  let lm;
  while ((lm = linkRe.exec(scope)) !== null) {
    const attrs = parseAttributes(lm[1] || '');
    const rel = (attrs.rel || '').toLowerCase().split(/\s+/);
    const type = (attrs.type || '').toLowerCase().split(';')[0].trim();
    if (!rel.includes('alternate') || !FEED_MIME_SET.has(type) || !attrs.href) continue;
    const abs = resolveUrl(attrs.href, baseUrl);
    if (!/^https?:\/\//i.test(abs) || seen.has(abs)) continue;
    seen.add(abs);
    found.push({ url: abs, title: attrs.title || '', type });
  }
  return found;
}

function parseJsonFeed(text, feedUrl, maxItems, idBase) {
  // Wrapped: a truncated download used to escape as a raw `SyntaxError`, which the UI then
  // showed verbatim in English ("Unexpected end of JSON input") because `describeFeedError`
  // only knows the parser's own messages.
  let data;
  try {
    data = JSON.parse(text);
  } catch (_) {
    throw new Error('Invalid JSON Feed');
  }
  if (
    !data
    || typeof data !== 'object'
    || Array.isArray(data)
    || (!Array.isArray(data.items) && !String(data.version || '').toLowerCase().includes('jsonfeed'))
  ) {
    throw new Error('Invalid JSON Feed');
  }
  const siteUrl = httpSiteUrl(resolveUrl(data.home_page_url || '', feedUrl));
  const feedTitle = clampText(asText(data.title || siteUrl || feedUrl).trim(), MAX_TITLE_CHARS);
  const items = Array.isArray(data.items) ? data.items.filter((it) => it && typeof it === 'object') : [];
  const fallbackKey = makeFallbackKeyer();

  return {
    title: feedTitle,
    siteUrl,
    description: asText(data.description).trim(),
    icon: resolveUrl(data.icon || data.favicon || '', siteUrl || feedUrl),
    items: items.slice(0, maxItems).map((item) => {
      const rawLink = item.url || item.external_url || '';
      const link = resolveUrl(rawLink, siteUrl || feedUrl);
      const title = clampText(asText(item.title || link || 'Untitled').trim(), MAX_TITLE_CHARS);
      // `summary` is plain text in JSON Feed (1.0 and 1.1 alike), not HTML.
      //
      // It was stored raw and then tag-stripped by `makeExcerpt`, so a summary that *quoted* a
      // tag lost the words inside it: "Comparing <article> and <section> semantics" reached the
      // card, the reader's fallback text and excerpt search as "Comparing and semantics". It is
      // escaped once here, at the point where the format's contract is known; RSS and Atom
      // summaries really are HTML and must stay raw.
      const rawSummary = asText(item.summary).trim();
      const summary = rawSummary ? escapePlainText(rawSummary) : '';
      const content = asText(item.content_html)
        || (item.content_text ? plainTextToHtml(asText(item.content_text)) : '')
        || (summary ? `<p>${summary}</p>` : '');
      const author = asText(item.author?.name)
        || (Array.isArray(item.authors)
          ? item.authors.map((a) => asText(a?.name)).filter(Boolean).join(', ')
          : '');
      const dateInfo = parseDateInfo(item.date_published || item.date_modified);
      const publishedAt = dateInfo.ms;
      return {
        id: buildItemId(
          idBase || feedUrl,
          item.id,
          // Same rule as RSS/Atom: key on the link as declared, not as resolved, so moving
          // `home_page_url` (http -> https, adding `www`) does not re-key every article and
          // re-insert the whole list as new and unread.
          idLinkFor(rawLink, link),
          // thunk：只有真的没有 guid/link 时才推进序号（见 `buildItemId`）。
          () => fallbackKey(title, publishedAt, dateInfo.dated)
        ),
        title,
        link,
        content,
        summary,
        author: clampText(author.trim(), MAX_AUTHOR_CHARS),
        publishedAt,
      };
    }),
  };
}

/**
 * Render an Atom `<content>`/`<summary>` tag as the HTML the reader stores.
 *
 * RFC 4287 §4.1.3.3 makes the *default* content type `text`, so an untyped `<content>` is
 * text and has to be escaped. It used to fall through to the raw branch, so a post that wrote
 * `&lt;script&gt;` in its content arrived as a real `<script>` tag — safe only because a
 * second sanitiser pass happened to catch it, and wrong on screen either way (`&lt;b&gt;`
 * rendered as bold instead of a literal `<b>`).
 *
 * The three spellings have to stay apart: `text` is entity-decoded and escaped back (so it shows
 * as text), `html` is entity-decoded and used as markup (XML escaping is how HTML gets into an
 * Atom document), and `xhtml` is raw inline markup that was never entity-encoded.
 *
 * @param {object|null} tag extracted tag with `attrs`, `inner`, `text`
 * @param {(text: string) => string} restore un-masks CDATA placeholders
 */
function formatAtomContent(tag, restore = (text) => text) {
  if (!tag) return '';
  const type = (tag.attrs.type || '').toLowerCase().split(';')[0].trim();
  if (type === 'xhtml') {
    return restore(tag.inner).trim();
  }
  const text = restore(tag.text).trim();
  // `html`, `text/html` and the XHTML media type carry markup; `tag.text` is already
  // entity-decoded, which is exactly the HTML the author meant.
  if (type === 'html' || type === 'text/html' || type === 'application/xhtml+xml') return text;
  // `text` is the spec default (RFC 4287 §4.1.3.3), and `text/plain` (and any other text/*) is
  // text by definition.
  //
  // An empty body returns `''`, not `"<p></p>"`. The caller's fallback is
  // `formatAtomContent(...) || (contentSrc ? link : '')`, and `"<p></p>"` is a *non-empty*
  // string — truthy — so the fallback never ran. That made the most common spelling of an
  // out-of-line body the one that lost it: RFC 4287 §4.1.3.2 keeps `<content src="…"/>` empty
  // and §4.1.3.3 makes `type` default to `text`, so `<content src="…"/>` with no `type` (and the
  // explicit `type="text"` spelling) rendered as an empty article, while `type="html"` worked.
  return text ? `<p>${escapePlainText(text)}</p>` : '';
}

/**
 * Turn a JSON Feed `content_text` value into HTML paragraphs.
 *
 * The value is plain text by definition, so it has to be escaped — that part was always right.
 * But the whole body was wrapped in a single `<p>`, and `reader.css` sets no `white-space: pre*`
 * on the reading pane, so the browser collapsed every newline: a two-paragraph post rendered as
 * one run-on line. Blank lines become paragraphs, single newlines become `<br>`.
 *
 * @param {string} text
 * @returns {string} HTML
 */
function plainTextToHtml(text) {
  const str = asText(text);
  if (!str.trim()) return '';
  return str
    .split(/\r?\n\s*\r?\n/)
    .map((para) => `<p>${escapePlainText(para).replace(/\r?\n/g, '<br>')}</p>`)
    .join('');
}

/**
 * The text of a `<title>` element, with markup removed when the element declares itself HTML.
 *
 * Atom allows `type="html"` and `type="xhtml"` on `<title>`. The body path already honours that
 * (see `formatAtomContent`), but the title was always read as plain text — so
 * `<title type="html">A &lt;b&gt;bold&lt;/b&gt; claim</title>` put the literal characters
 * `A <b>bold</b> claim` on the card, in the reading pane and in the document title, and an
 * `xhtml` title showed a raw `<div xmlns=…>` wrapper. Titles are rendered with `textContent`, so
 * the only correct form here is plain text.
 *
 * @param {{text: string, attrs: object}|null} tag the `<title>` element
 * @param {(text: string) => string} restore CDATA/entity restorer
 * @returns {string}
 */
function plainTitle(tag, restore) {
  if (!tag) return '';
  const type = (tag.attrs?.type || '').toLowerCase().split(';')[0].trim();
  const text = restore(tag.text);
  if (type === 'html' || type === 'text/html' || type === 'xhtml' || type === 'application/xhtml+xml') {
    // The html/xhtml contract is "this is markup", so the value arrives *escaped*
    // (`A &lt;b&gt;bold&lt;/b&gt; claim`) or wrapped in a `<div>`; either way the entities have
    // to come off before the tags do. Decoding first also fixes the double-escaped spelling some
    // generators emit (`Alice &amp;amp; Bob` reached the sidebar and the OPML export as
    // `Alice &amp; Bob`), and it cannot introduce markup: what it decodes to is stripped by the
    // very next pass, and the result is rendered with `textContent`.
    //
    // `[^<>]*`, not `[^>]*`: a tag body cannot contain `<`, and letting the class cross one made
    // this scan quadratic. At every `<` the body ran to the end of the text looking for a `>`
    // that is not there, then backtracked, then retried at the next `<`. Measured on this module
    // with `'<'.repeat(n)`: 5 000 → 7.4 ms, 10 000 → 30 ms, 20 000 → 107 ms, 40 000 → 440 ms —
    // 4× per doubling. The 512-character clamp happens *after* this call, so it bounded nothing;
    // a feed could park a multi-second scan in `plainTitle` on every refresh.
    return decodeXmlEntities(text).replace(/<[^<>]*>/g, ' ').replace(/\s+/g, ' ').trim();
  }
  return text.trim();
}

/**
 * The display name of one `<author>` element, or ''.
 *
 * Atom says `<author>` holds `<name>`, `<email>` and `<uri>`. When `<name>` is missing the old
 * fallback took the *whole element's text*, child tags included, so the byline on screen read
 * `<email>jane@a.test</email>` — and that string was also what author-scoped filter rules and
 * author search compared against. A name is the only child worth showing; failing that, the
 * email alone is better than a fragment of XML.
 *
 * @param {(text: string) => string} restore CDATA/entity restorer for the captured values
 * @param {string} inner the `<author>` element's inner markup, already masked
 * @returns {string} plain text, never containing markup
 */
function authorNameFrom(restore, inner) {
  if (!inner) return '';
  const name = restore(firstTagText(inner, ['name'])).trim();
  if (name) return name;
  const email = restore(firstTagText(inner, ['email'])).trim();
  if (email && !email.includes('<')) return email;
  // Last resort: the element's own text, but only if it carries no markup at all.
  const plain = restore(inner).trim();
  return plain.includes('<') ? '' : plain;
}

/**
 * Pick the link that points at the *article*.
 *
 * `rel` is a space-separated token list and is case-insensitive in Atom, so `rel="Alternate"`
 * is the alternate link and `rel="alternate self"` contains it. Falling back to `links[0]`
 * blindly used to hand back the feed's own `<link rel="self">` — every entry then linked to
 * the feed URL — so the fallback skips the relations that are known not to be the article.
 */
function pickAlternateLink(links) {
  if (!Array.isArray(links) || links.length === 0) return null;
  // `via` / `related` / `alternate`-adjacent relations point at *other* pages (the source a post
  // cites, a related article). Treating them as the article link made every item point at the
  // feed's own site when those were the only links a feed carried.
  const NON_ARTICLE_RELS = new Set([
    'self', 'enclosure', 'replies', 'edit', 'edit-media', 'hub', 'via', 'related', 'prev', 'next',
  ]);
  const relsOf = (link) => String(link?.attrs?.rel || '').toLowerCase().split(/\s+/).filter(Boolean);
  const isAlternate = (link) => {
    const rels = relsOf(link);
    return rels.length === 0 || rels.includes('alternate');
  };
  const alternate = links.find(isAlternate);
  if (alternate) return alternate;
  return links.find((link) => !relsOf(link).some((rel) => NON_ARTICLE_RELS.has(rel))) || null;
}

/**
 * @param {string} xml the document, already namespace-stripped; **masked** when the caller
 *   inherited a mask
 * @param {string} feedUrl
 * @param {number} maxItems
 * @param {string} idBase
 * @param {(text: string) => string} [inheritedRestore] the restorer that belongs to `xml` when
 *   `xml` is already CDATA-masked (see `stripNamespacePrefix`)
 */
function parseAtom(xml, feedUrl, maxItems, idBase, inheritedRestore) {
  // 遮罩是**成对**的：谁遮的，谁负责还原。带前缀的 Atom 由 `stripNamespacePrefix` 先遮罩再改写
  // 标签名，那份遮罩必须一路带到这里，否则还原发生在改写之后、重新遮罩之前，CDATA 标记已经没了
  // ——`parseAtom` 再遮一次等于什么都没遮，正文里 `</entry>`、`<link>`、`<title>` 全部被当成
  // 真标记（见 `stripNamespacePrefix`）。没有继承遮罩时行为逐字节不变。
  const { masked, restore } = inheritedRestore
    ? { masked: xml, restore: inheritedRestore }
    : maskCdata(stripXmlComments(xml));
  const firstEntryIdx = masked.search(/<entry(?=[\s/>])/i);
  // Kept *masked* while tags are read: a `<link>`/`<title>` inside a CDATA subtitle is text,
  // and restoring the region first made it overwrite the feed's own fields (see `maskCdata`).
  const headerXml = firstEntryIdx >= 0 ? masked.slice(0, firstEntryIdx) : masked;
  const feedTitle = clampText(plainTitle(firstTag(headerXml, ['title']), restore) || feedUrl, MAX_TITLE_CHARS);
  // `type="html"`/`xhtml` on a feed-level `<title>`/`<subtitle>` is the same contract as on an
  // entry title, and these two reads were the ones still bypassing `plainTitle` — so a feed
  // declared `<title type="html">A &lt;b&gt;bold&lt;/b&gt; claim</title>` put the literal markup
  // in the sidebar, the reader header, the document title and the OPML export, while the same
  // document's *entry* titles were flattened correctly.
  const description = plainTitle(firstTag(headerXml, ['subtitle', 'tagline']), restore);

  // RFC 4287 §2: `xml:base` on the root rebases every relative IRI in the document. Ignoring it
  // resolved `posts/1.html` against the site instead of the CDN prefix the feed declared, so
  // every "open original" click 404'd and the body's relative links pointed at the wrong host.
  //
  // Read from the *document*, not `headerXml`: the header is cut at the first `<entry`, and the
  // root `<feed …>` opening tag is a self-closing-shaped element with no text of its own — it is
  // matched by `extractTags` on the full masked text, where its closing tag still exists.
  const feedBase = resolveUrl(
    restore(extractTags(masked, 'feed')[0]?.attrs?.['xml:base'] || ''),
    feedUrl
  ) || feedUrl;
  const altLink = pickAlternateLink(extractTags(headerXml, 'link'));
  const siteUrl = httpSiteUrl(resolveUrl(restore(altLink?.attrs?.href || ''), feedBase));
  const icon = resolveUrl(restore(firstTagText(headerXml, ['icon', 'logo'])), siteUrl || feedUrl);
  // RFC 4287 §4.1.2: a feed may declare its authors *only* on `<feed>`, and every entry inherits
  // them. Nothing read the header's `<author>`, so a perfectly conformant feed showed no byline at
  // all — and author-scoped filter rules and author search could never match those articles.
  const feedAuthor = authorNameFrom(restore, extractTags(headerXml, 'author')[0]?.inner || '');

  // Prefixes are labels; only the URI identifies the namespace (see `withNamespaceAliases`).
  // Atom's own elements are unprefixed by the time we get here (`stripNamespacePrefix`), but
  // `dc:creator` / `dc:date` arrive under whatever prefix the document declared — a feed that
  // spells them `<dcterms:creator>` was credited to nobody and dated "now", so it sorted as the
  // newest article on every parse.
  const prefixes = collectNamespacePrefixes(masked);
  const creatorTags = withNamespaceAliases(['dc:creator'], prefixes);
  const dateTags = withNamespaceAliases(['published', 'updated', 'dc:date'], prefixes);
  const contentTags = withNamespaceAliases(['content', 'summary', 'media:description'], prefixes);
  const summaryTags = withNamespaceAliases(['summary', 'media:description'], prefixes);

  const items = [];
  const fallbackKey = makeFallbackKeyer();
  forEachBlock(masked, 'entry', maxItems, (block, openerAttrs) => {
    // Same rule as the header: read tags from the masked block, restore only the values.
    //
    // `<source>` describes the *original* feed of a republished entry and carries its own
    // `<title>`, `<link>` and `<id>`. The tag readers are name-based and depth-blind, so an
    // aggregator entry (`<source><title>Original Blog</title></source>` before the entry's own
    // title) was titled after the source feed instead of the article. Dropped before reading.
    const entry = stripElementBlocks(block, ['source']);
    const title = clampText(plainTitle(firstTag(entry, ['title']), restore) || 'Untitled', MAX_TITLE_CHARS);
    const guid = restore(firstTagText(entry, ['id']));
    const links = extractTags(entry, 'link');
    const chosenLink = pickAlternateLink(links);
    const rawLink = restore(chosenLink?.attrs?.href || chosenLink?.text || '');
    // RFC 4287 §2 allows `xml:base` on *any* element, and it is resolved against the enclosing
    // base, so an entry that declares one rebases only its own IRIs. Reading just the root's base
    // resolved a CDN-prefixed entry against the site and every "open original" click 404'd. The
    // entry's own declaration wins; without one the root's base still applies (review-ten pins
    // that), and item ids are untouched because they key on the link *as declared*.
    const entryBase = resolveUrl(restore(openerAttrs?.['xml:base'] || ''), feedBase) || feedBase;
    const link = resolveUrl(rawLink, entryBase || siteUrl || feedUrl);

    const contentTag = firstTagWithAttrs(block, contentTags);
    const summaryTag = firstTag(block, summaryTags);
    // `<content src="…"/>` keeps the body out of line (RFC 4287 §4.1.3.2). It has no text, so
    // the body came out empty and the card showed a bare title with an empty reading pane. The
    // address is the honest substitute, and it goes through the attribute escaper.
    const contentSrc = restore(contentTag?.attrs?.src || '').trim();
    const content = formatAtomContent(contentTag, restore)
      || (contentSrc
        ? `<p><a href="${escapeAttribute(contentSrc)}">${escapePlainText(contentSrc)}</a></p>`
        : '');
    const summary = restore(summaryTag?.text || '').trim();
    // Read from `entry`, not `block`.
    //
    // The `<source>` strip above removed the original feed's `<title>`, `<link>` and `<id>`, but
    // these two reads still went to the un-stripped block — so a `<source>` that also carried
    // `<author>`/`<updated>` (every aggregator emits them) supplied the byline and the date. The
    // article was credited to the source blog and dated by the *source feed's* last update, which
    // put it above genuinely newer items. `content`/`summary` deliberately stay on `block`: the
    // strip regex would also delete a media `<source src="…">` inside an HTML5 `<video>`.
    // RFC 4287 §4.1.2: the feed-level author is inherited **only** by an entry that carries no
    // `<author>` element of its own.
    //
    // The old chain was `entry author || dc:creator || feedAuthor`, and `authorNameFrom` returns
    // '' for an `<author>` that holds only a `<uri>` (round ten: "no name and no email means no
    // byline"). So an entry that deliberately declared an author *without* a name was credited to
    // the feed owner instead — the one reading the spec rules out. Presence of the element is the
    // signal, not the emptiness of the extracted name.
    const authorTags = extractTags(entry, 'author');
    let authorNames = '';
    if (authorTags.length > 0) {
      // `<author>` only ever goes through `authorNameFrom` (its text is child markup).
      authorNames = authorNameFrom(restore, authorTags[0].inner);
    } else {
      authorNames = authorNameFrom(restore, firstTagText(entry, creatorTags)) || feedAuthor;
    }
    const author = clampText(authorNames, MAX_AUTHOR_CHARS);
    const dateInfo = parseDateInfo(restore(firstTagText(entry, dateTags)));
    const publishedAt = dateInfo.ms;

    items.push({
      id: buildItemId(
        idBase || feedUrl,
        guid,
        idLinkFor(rawLink, link),
        // thunk：只有真的没有 guid/link 时才推进序号（见 `buildItemId`）。
        () => fallbackKey(title, publishedAt, dateInfo.dated),
      ),
      title,
      link,
      content: content || summary,
      summary,
      author,
      publishedAt,
    });
  });

  return { title: feedTitle, siteUrl, description, icon, items };
}

function parseRss(xml, feedUrl, maxItems, idBase) {
  const { masked, restore } = maskCdata(stripXmlComments(xml));
  const firstItemIdx = masked.search(/<item(?=[\s/>])/i);
  // Masked, not restored: markup inside a CDATA `<description>` is text, and restoring the
  // region before reading tags let it hijack `<title>`/`<link>` (see `maskCdata`).
  const headerXml = firstItemIdx >= 0 ? masked.slice(0, firstItemIdx) : masked;
  // Read the channel's own fields, not "the first tag of that name anywhere in the header".
  //
  // `<image>` is required by RSS 2.0 to carry a `<title>`, `<link>` and `<url>` of its own, and
  // `<textInput>` carries a `<title>`/`<description>`/`<link>` too. The tag readers are
  // name-based and depth-blind, so a channel whose `<image>` (or `<textInput>`) precedes its
  // `<link>` reported the *image's* address as the site: the feed's `siteUrl` was overwritten on
  // every refresh, its favicon came from another host, relative article links resolved against
  // the wrong domain (`/a` became `https://cdn.test/a`), and the reader used that base for the
  // relative links and images inside every article body. Dropping the sub-blocks before reading
  // the channel fields fixes all four; `imageBlock` is captured first because it is the only
  // legitimate reader of them.
  const channelBlock = extractTags(headerXml, 'channel')[0]?.inner || headerXml;
  const imageBlock = extractTags(channelBlock, 'image')[0]?.inner || '';
  const header = stripElementBlocks(channelBlock, [
    'image', 'textInput', 'textinput', 'cloud', 'skipHours', 'skipDays',
  ]);
  // Prefixes are labels; only the URI identifies the namespace (see `withNamespaceAliases`).
  // Built once for the document, so a feed that binds the content module to `c:` is read the same
  // way as one that uses `content:` — without making the conventional spelling any slower or any
  // less preferred.
  const prefixes = collectNamespacePrefixes(masked);
  const encodedTags = withNamespaceAliases(['content:encoded'], prefixes);
  const descriptionTags = withNamespaceAliases(
    ['description', 'summary', 'itunes:summary', 'media:description'],
    prefixes
  );
  const authorTags = withNamespaceAliases(['dc:creator', 'author', 'itunes:author'], prefixes);
  const dateTags = withNamespaceAliases(['pubDate', 'dc:date', 'published', 'updated'], prefixes);
  // Every value is trimmed **after** `restore()`.
  //
  // `firstTagText` trims the *masked* text, and while a CDATA section is masked it is a
  // placeholder (`\u0000<n>\u0000`) — never empty, so the "skip an empty element" rule never
  // fires for a whitespace-only section. `<title><![CDATA[   ]]></title>` therefore produced the
  // title "   " (which beat the `|| 'Untitled'` fallback because it is truthy), an author of
  // spaces, and a `content:encoded` of spaces that suppressed the perfectly good `<description>`
  // — a blank reading pane while a usable summary sat in `summary`. Atom already trims in
  // `plainTitle` / `formatAtomContent` / `authorNameFrom`; this is the RSS side catching up.
  // The fallbacks are evaluated *after* the trim (`… .trim() || feedUrl`), which is the whole
  // point: a whitespace-only value must lose to the fallback, not win the `||`.
  const feedTitle = clampText(restore(firstTagText(header, ['title'])).trim() || feedUrl, MAX_TITLE_CHARS);
  // http(s) only: this becomes the base for every relative link in the body (see url.js).
  const siteUrl = httpSiteUrl(resolveUrl(restore(firstTagText(header, ['link'])), feedUrl));
  const description = restore(firstTagText(header, ['description'])).trim();

  const icon = resolveUrl(restore(firstTagText(imageBlock, ['url'])), siteUrl || feedUrl);

  const items = [];
  const fallbackKey = makeFallbackKeyer();
  forEachBlock(masked, 'item', maxItems, (block) => {
    // Read tags from the masked block, restore only the values that are kept. Each value is
    // trimmed after the restore for the reason documented on `feedTitle` above.
    const title = clampText(restore(firstTagText(block, ['title'])).trim() || 'Untitled', MAX_TITLE_CHARS);
    const guid = restore(firstTagText(block, ['guid']));
    const rawLink = restore(firstTagText(block, ['link'])) || (/^https?:\/\//i.test(guid) ? guid : '');
    const link = resolveUrl(rawLink, siteUrl || feedUrl);
    const encoded = restore(firstTagText(block, encodedTags)).trim();
    const desc = restore(firstTagText(block, descriptionTags)).trim();
    const content = encoded || desc;
    const author = clampText(
      restore(firstTagText(block, authorTags)).trim(),
      MAX_AUTHOR_CHARS
    );
    const dateInfo = parseDateInfo(restore(firstTagText(block, dateTags)));
    const publishedAt = dateInfo.ms;

    items.push({
      id: buildItemId(
        idBase || feedUrl,
        guid,
        idLinkFor(rawLink, link),
        // thunk：只有真的没有 guid/link 时才推进序号（见 `buildItemId`）。
        () => fallbackKey(title, publishedAt, dateInfo.dated),
      ),
      title,
      link,
      content,
      summary: desc,
      author,
      publishedAt,
    });
  });

  return { title: feedTitle, siteUrl, description, icon, items };
}

/**
 * Which parser handles this document?
 *
 * The document's *root element* decides. A whole-string search for `<feed` used to misread an
 * RSS document whose item body merely mentions the element (a post about XML, inside CDATA):
 * the feed was parsed as Atom, produced zero entries and was stored as an empty subscription.
 */
function detectFeedFormat(xml) {
  // Comments are removed first so a commented-out `<rss>` cannot win. A fixed 8 KB window used
  // to be the whole story, and a feed whose header carried a long comment (a licence blurb, an
  // XSLT preamble) had no root element left inside it: `parseFeed` then threw "Unsupported feed
  // format" on every single refresh, forever. The window is now only a fast path — when it
  // yields nothing, the scan continues over the prolog until the real root element shows up.
  //
  // The fast path is also *fallible*: slicing at 8 KB can cut a long comment in half, leaving an
  // unterminated `<!--` whose body is then scanned as markup — and `<br>` inside a licence blurb
  // became the "root element", so the real `<rss>` was never looked at. The retry below therefore
  // triggers whenever the fast path does not yield a *recognised* root, not merely when it yields
  // no root at all.
  const fast = classifyRoot(findRootElement(xml.slice(0, 8192).replace(/<!--[\s\S]*?-->/g, '')));
  if (fast.format) return fast;
  return classifyRoot(findRootElement(xml));
}

/** Map a root element name (possibly namespace-prefixed) to a parser. */
function classifyRoot(root) {
  if (!root) return { format: '', prefix: '' };
  // Compare the *local* name: a namespace prefix is a serialisation detail, not a format
  // signal, and `<atom:feed xmlns:atom="…Atom">` is a perfectly ordinary Atom document. RSS
  // 1.0's `rdf:RDF` root was already special-cased; this generalises it.
  const parts = root.toLowerCase().split(':');
  const name = parts[parts.length - 1];
  const prefix = parts.length > 1 ? parts[0] : '';
  if (name === 'feed') return { format: 'atom', prefix };
  // RSS 1.0 spells its root `rdf:RDF`; the channel/item elements inside it are unprefixed.
  if (name === 'rss' || name === 'rdf' || name === 'channel') return { format: 'rss', prefix: '' };
  return { format: '', prefix: '' };
}

/**
 * Whitespace run at the cursor, used by `findRootElement`'s prolog walk.
 *
 * Sticky (`y`) so the match starts exactly at `lastIndex` without slicing the string: `slice` would
 * copy the remaining text once per prolog construct, which is quadratic in the number of constructs
 * — the very class this walk exists to avoid. `\s` is the same character set the old anchored
 * whitespace pattern used.
 */
const PROLOG_WS_RE = /\s*/y;

/**
 * First real element name in `text`, skipping the prolog (declaration, DOCTYPE, comments).
 *
 * The declaration and doctype are matched as whole constructs rather than by dropping every
 * `<…>`: a `>` inside a DOCTYPE internal subset is legal and would otherwise truncate it,
 * leaving the subset's own `<` as the "root".
 */
function findRootElement(text) {
  if (!text) return '';
  // A cursor walk, not a lazy-star alternation.
  //
  // The pattern this replaces was `/<\?[\s\S]*?\?>|<!DOCTYPE…|<!--[\s\S]*?-->/gi` re-run from an
  // advancing `lastIndex`. Each alternative restarts at *every* unterminated opener and scans to
  // the end of the document, so the cost is quadratic in the number of markers — the exact class
  // `stripXmlComments` was rewritten to avoid (see its comment above), left behind here. This
  // runs on the *whole* body, up to the 5 MB download ceiling, whenever the root element is not
  // inside the 8 KB fast-path window. Measured: `<!--` × 16 000 (62 KB) 134 ms, × 32 000
  // 525 ms — 4× per doubling, i.e. minutes at the ceiling, inside the MV3 worker, on every
  // refresh of that feed. `<!DOCTYPE` × 16 000 (140 KB) took 2.4 s.
  //
  // Every construct is skipped with `indexOf` from a cursor that only moves forward, so the walk
  // is linear for any input.
  //
  // 空白必须在**每一轮**循环里跳过，不能只在进循环前跳一次。
  //
  // 序言里的构造之间允许有空白（`<?xml …?>\n<!-- … -->` 是最常见的一种），而旧代码只在进入
  // 循环前跳一次空白：循环体跳过 `<?xml?>` 之后 `from` 停在 `\n` 上，三个 `startsWith` 全都不中
  // → `break` → 接着用 `/<([a-zA-Z_][\w:.-]*)[\s/>]/` 从那个位置扫描，于是取到的是**注释里的
  // 第一个标签**（注释里写了 URL 或 HTML 示例就会中招），真正的根元素永远看不到。触发条件是
  // 「8 KB 快路径失败 + 注释里有标签状文本 + 构造之间有空白」——带许可证说明的订阅源就是这个
  // 形态：每轮刷新都抛「Unsupported feed format」，永久、无提示、用户无法自救。
  //
  // 实测（9 KB 注释里含 `<https://example.com/terms>`）：
  //   `<?xml?>` + 换行 + 注释 + 根        → THROW → 现在 OK
  //   `<?xml?>` + 空格 + 注释 + 根        → THROW → 现在 OK
  //   `<!DOCTYPE>` + 换行 + 注释 + 根     → THROW → 现在 OK
  //   `<?xml?>` + 换行 + 注释 + `<!DOCTYPE>` + 根 → THROW → 现在 OK
  // 对照组（注释无标签、短注释、无声明）原本就 OK，现在仍然 OK。
  let from = 0;
  for (;;) {
    // 每轮都跳：构造之间、以及第一个构造之前的空白。
    //
    // 用粘性正则而不是 `text.slice(from)`：后者每轮复制一遍剩余文本，序言里构造一多就是二次方
    // （与这个函数刚刚修掉的病同源）。`y` 标志从 `lastIndex` 精确匹配，语义与原来的 `/^\s*/`
    // 完全一致（包括 `\u00a0`、`\u2028` 这些 `\s` 的成员）。
    PROLOG_WS_RE.lastIndex = from;
    const ws = PROLOG_WS_RE.exec(text);
    // `lastIndex > length` 时粘性匹配返回 null（`=== length` 仍返回空串），而 `from` 只前进不
    // 后退，理论上到不了那里；判一下是为了不让一个空匹配变成 TypeError。
    if (ws) from += ws[0].length;
    if (text.startsWith('<?', from)) {
      const end = text.indexOf('?>', from + 2);
      if (end === -1) return '';
      from = end + 2;
      continue;
    }
    if (text.startsWith('<!--', from)) {
      const end = text.indexOf('-->', from + 4);
      if (end === -1) return '';
      from = end + 3;
      continue;
    }
    if (/^<!doctype/i.test(text.slice(from, from + 9))) {
      // A DOCTYPE may carry an internal subset whose `>` characters are legal: skip to the
      // matching `]` first, then to the closing `>`.
      //
      // 大小写必须不敏感（`/^<!doctype/i`）。XML 规定 DOCTYPE 关键字**任意大小写**都合法，而
      // 旧代码只认 `<!DOCTYPE` 与 `<!doctype` 两种拼写：`<!Doctype rss [<!ENTITY x "<br>">]>`
      // 于是没被当成 DOCTYPE，内部子集里的 `<br>` 被当成根元素，整份源抛「无法识别格式」。
      //
      // `[`/`]` 计数必须跳过引号内的内容。旧代码逐个字符数括号，`<!ENTITY x "a[b">` 里的 `[`
      // 让 `depth` 永远回不到 0，扫描一路跑到文末 → 返回 `''` → THROW；同一份文档写成
      // `"a]b"` 反而正常。实体值里出现 `[` 是完全合法的（`<!ENTITY set "[1,2]">` 这类）。
      let i = from + 9;
      let depth = 0;
      let quote = '';
      for (; i < text.length; i += 1) {
        const ch = text[i];
        if (quote) {
          if (ch === quote) quote = '';
          continue;
        }
        if (ch === '"' || ch === "'") quote = ch;
        else if (ch === '[') depth += 1;
        else if (ch === ']') depth -= 1;
        else if (ch === '>' && depth <= 0) break;
      }
      if (i >= text.length) return '';
      from = i + 1;
      continue;
    }
    break;
  }
  const match = /<([a-zA-Z_][\w:.-]*)[\s/>]/.exec(text.slice(from));
  return match ? match[1] : '';
}

/**
 * Drop one namespace prefix from every tag in the document.
 *
 * Only used for Atom, where the *whole* document is in one namespace: `<atom:feed>` carries
 * `<atom:entry>`, `<atom:title>` and so on, and the tag readers look for unprefixed names. RSS
 * 1.0 does not need this — its channel and item elements are already unprefixed, and its `dc:`
 * prefixes are separate namespaces that must keep their prefixes to stay distinct from the
 * unprefixed equivalents.
 *
 * **Returns the mask, not the restored text.** This function has to mask CDATA sections anyway
 * (a post *about* markup must survive the rewrite), and the rewrite is only a rename of tag
 * names — so the mask is still valid for the document it returns. Restoring here and re-masking
 * inside `parseAtom` is what broke the mask: the restored text no longer contains
 * `<![CDATA[` / `]]>`, so the second mask had nothing to hide and every boundary/`<link>`/`<title>`
 * inside a CDATA body became real markup again. A post about `</entry>` was truncated at that
 * literal, a CDATA `<link rel="alternate">` hijacked the entry's own link (and with it the item
 * id, which points at the hijacked host), and a CDATA `&amp;lt;b&amp;gt;` was entity-decoded a
 * second time into `<b>`.
 *
 * The comment strip happens *here*, before the mask, so this path sees exactly the text
 * `parseAtom`'s own `maskCdata(stripXmlComments(xml))` would have produced. The other order (mask
 * first) would leave comments in the masked text for `parseAtom` to scan.
 *
 * @param {string} xml document
 * @param {string} prefix the root element's prefix, or '' when there is none
 * @returns {{masked: string, restore: (text: string) => string}|null} the renamed document and
 *   the restorer that belongs to it, or null when no rewrite was needed
 */
function stripNamespacePrefix(xml, prefix) {
  if (!prefix) return null;
  // CDATA sections are masked first, so a post *about* markup survives.
  //
  // The rewrite used to run on the raw document, so `content_html` reading
  // `A post about <atom:entry> tags` was rewritten to `A post about <entry> tags` — the reader
  // silently edited the author's text (and the same happened inside any attribute value). Masking
  // keeps CDATA verbatim while the tags around it are still normalised.
  const { masked, restore } = maskCdata(stripXmlComments(xml));
  // `escapeTagName`, not the raw prefix: an NCName may contain `.` (and `-`), and this string
  // comes verbatim from the root element's name. `<a.b:feed>` compiled to `/<(\/?)a.b:/`, whose
  // `.` matches *any* character, so the rewrite also stripped `<axb:title>` and `<axb:link>` — a
  // foreign namespace's elements became the feed's own title and every entry's link, which
  // re-pointed the whole subscription (and, through the link, every article id).
  const open = new RegExp(`<(/?)${escapeTagName(prefix)}:`, 'gi');
  return { masked: masked.replace(open, '<$1'), restore };
}

/**
 * Parse any supported feed.
 *
 * @param {string} rawText response body
 * @param {string} [feedUrl] base URL used to resolve relative item links
 * @param {number} [maxItems] cap on materialised items; never above `MAX_ITEMS_PER_FEED`
 * @param {string} [idBase] stable identity used for item ids; defaults to `feedUrl`.
 *   Pass the feed's stored id base here so a URL change (redirect, http -> https) does
 *   not re-key every article and re-add the whole list as new.
 */
export function parseFeed(rawText, feedUrl = '', maxItems = MAX_ITEMS_PER_FEED, idBase = '') {
  if (!rawText || typeof rawText !== 'string') {
    throw new Error('Empty feed content');
  }
  // `MAX_ITEMS_PER_FEED` is documented as a hard ceiling, so a caller asking for more gets the
  // ceiling rather than more: it exists to bound the worker's memory, and a caller-supplied
  // number must not be able to lift it.
  const limit = Number.isFinite(maxItems) && maxItems > 0
    ? Math.min(Math.floor(maxItems), MAX_ITEMS_PER_FEED)
    : MAX_ITEMS_PER_FEED;
  const trimmed = rawText.replace(/^\uFEFF/, '').trim();
  if (trimmed.startsWith('{')) {
    return parseJsonFeed(trimmed, feedUrl, limit, idBase);
  }
  const { format, prefix } = detectFeedFormat(trimmed);
  if (format === 'atom') {
    const stripped = stripNamespacePrefix(trimmed, prefix);
    return stripped
      ? parseAtom(stripped.masked, feedUrl, limit, idBase, stripped.restore)
      : parseAtom(trimmed, feedUrl, limit, idBase);
  }
  if (format === 'rss') return parseRss(trimmed, feedUrl, limit, idBase);
  throw new Error('Unsupported feed format (expected RSS, Atom, or JSON Feed)');
}
