/**
 * Pure JavaScript RSS 2.0, RSS 1.0 (RDF), Atom 1.0, and JSON Feed 1.x parser,
 * plus HTML <link rel="alternate"> feed auto-discovery.
 * Zero DOMParser dependency so it runs identically in Chromium MV3 Service Workers,
 * Firefox MV3 Event Pages, browser UI pages, and Node.js tests.
 */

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
};

const TAG_REGEX_CACHE = new Map();
const ENTITY_RE = /&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g;
const ATTR_RE = /([a-zA-Z0-9_:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
const CDATA_OR_COMMENT_RE = /<!\[CDATA\[[\s\S]*?\]\]>|<!--[\s\S]*?-->/g;
const CDATA_SPLIT_RE = /(<!\[CDATA\[[\s\S]*?\]\]>)/g;
const FEED_MIME_TYPES = new Set([
  'application/rss+xml',
  'application/atom+xml',
  'application/feed+json',
]);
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
    return NAMED_ENTITIES[code] ?? NAMED_ENTITIES[code.toLowerCase()] ?? match;
  });
}

function escapePlainText(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function stripCdata(raw) {
  if (!raw) return '';
  const trimmed = raw.trim();
  if (!trimmed.includes('<![CDATA[')) {
    return decodeXmlEntities(trimmed);
  }
  return trimmed
    .split(CDATA_SPLIT_RE)
    .map((part) => {
      if (part.startsWith('<![CDATA[') && part.endsWith(']]>')) {
        return part.slice(9, -3);
      }
      return decodeXmlEntities(part);
    })
    .join('')
    .trim();
}

export function stripXmlComments(xml) {
  if (!xml || !xml.includes('<!--')) return xml || '';
  return xml.replace(CDATA_OR_COMMENT_RE, (m) =>
    m.startsWith('<![CDATA[') ? m : ''
  );
}

export function parseAttributes(attrStr) {
  const attrs = {};
  if (!attrStr) return attrs;
  ATTR_RE.lastIndex = 0;
  let m;
  while ((m = ATTR_RE.exec(attrStr)) !== null) {
    attrs[m[1].toLowerCase()] = decodeXmlEntities(m[2] ?? m[3] ?? '');
  }
  return attrs;
}

function getTagRegex(tagName) {
  let re = TAG_REGEX_CACHE.get(tagName);
  if (!re) {
    const escaped = tagName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    // Attribute values are matched with their quotes: a `>` inside a URL or a title
    // (`<media:content url="…?a=1>2">`) would otherwise truncate the tag and hide the
    // attributes that follow it. `/` is deliberately *not* accepted as a separator here:
    // feed XML is well-formed, and letting it through makes `<empty/>` swallow the next
    // `<empty>…</empty>`.
    //
    // `<` is excluded from the unquoted run: a tag body never contains one, and without that
    // a document full of unclosed `<title ` elements made every occurrence rescan the whole
    // remainder (1.8 s for 20k of them) — a hang on a malformed feed, inside the parser.
    re = new RegExp(
      `<${escaped}(?:\\s+((?:[^>"'<]|"[^"]*"|'[^']*')*?))?(?:\\/>|>([\\s\\S]*?)<\\/${escaped}\\s*>)`,
      'gi'
    );
    TAG_REGEX_CACHE.set(tagName, re);
  }
  re.lastIndex = 0;
  return re;
}

function extractTags(xml, tagName) {
  const re = getTagRegex(tagName);
  const results = [];
  let m;
  while ((m = re.exec(xml)) !== null) {
    const attrs = parseAttributes(m[1] || '');
    const inner = m[2] !== undefined ? m[2] : '';
    results.push({ attrs, inner, text: stripCdata(inner) });
  }
  return results;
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
  let parsed = Date.parse(s);
  if (!Number.isFinite(parsed) && /^\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}/.test(s)) {
    parsed = Date.parse(s.replace(/\s+/, 'T'));
  }
  return Number.isFinite(parsed) ? { ms: parsed, dated: true } : { ms: Date.now(), dated: false };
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
 * whole list. `fallbackKey` is only consulted for items without a guid or a link.
 */
function buildItemId(idBase, guid, link, fallbackKey) {
  const stable = asText(guid || link).trim();
  const key = stable || fallbackKey;
  let hash = 2166136261;
  const full = `${idBase}::${key}`;
  for (let i = 0; i < full.length; i++) {
    hash ^= full.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return `art_${(hash >>> 0).toString(36)}`;
}

const CDATA_SECTION_RE = /<!\[CDATA\[[\s\S]*?\]\]>/g;
// Placeholder wrapper for a masked CDATA section: control characters cannot occur in the
// markup we scan, so a placeholder can never be confused with feed text.
const CDATA_PLACEHOLDER_RE = /\u0000(\d+)\u0000/g;

/**
 * Replace CDATA sections with inert placeholders before the item/entry boundaries are
 * located.
 *
 * A post about XML legitimately contains `</item>` inside its CDATA body; the boundary regex
 * stopped there, so the block was truncated and the article arrived with no content at all.
 * Masking keeps the scan blind to markup that lives inside CDATA, and the blocks that are
 * actually extracted are restored before their tags are read.
 *
 * @param {string} xml
 * @returns {{masked: string, restore: (text: string) => string}}
 */
function maskCdata(xml) {
  const sections = [];
  const masked = xml.replace(CDATA_SECTION_RE, (match) => {
    sections.push(match);
    return `\u0000${sections.length - 1}\u0000`;
  });
  const restore = (text) => (text.includes('\u0000')
    ? text.replace(CDATA_PLACEHOLDER_RE, (whole, index) => sections[Number(index)] ?? whole)
    : text);
  return { masked, restore };
}

/**
 * Discover RSS/Atom/JSON Feed URLs from an HTML page's <link rel="alternate"> tags.
 */
export function discoverFeedsFromHtml(html, baseUrl) {
  if (!html || typeof html !== 'string') return [];
  const headMatch = html.match(/<head\b[^>]*>([\s\S]*?)<\/head>/i);
  const scope = headMatch ? headMatch[1] : html.slice(0, 32_768);
  // Quotes are matched as a unit so a `>` inside an attribute value (a title such as
  // "A > B") cannot truncate the tag and hide the feed behind it. `<` is excluded from the
  // unquoted run for the same reason as in `getTagRegex`: a tag body never contains one, and
  // letting it through made a document full of unclosed `<link ` elements rescan the whole
  // remainder at every occurrence (4 s for 20k of them, on the subscribe path).
  const linkRe = /<link\b((?:[^>"'<]|"[^"]*"|'[^']*')*)\s*\/?>/gi;
  const seen = new Set();
  const found = [];

  let lm;
  while ((lm = linkRe.exec(scope)) !== null) {
    const attrs = parseAttributes(lm[1] || '');
    const rel = (attrs.rel || '').toLowerCase().split(/\s+/);
    const type = (attrs.type || '').toLowerCase().split(';')[0].trim();
    if (!rel.includes('alternate') || !FEED_MIME_TYPES.has(type) || !attrs.href) continue;
    const abs = resolveUrl(attrs.href, baseUrl);
    if (!/^https?:\/\//i.test(abs) || seen.has(abs)) continue;
    seen.add(abs);
    found.push({ url: abs, title: attrs.title || '', type });
  }
  return found;
}

function parseJsonFeed(text, feedUrl, maxItems, idBase) {
  const data = JSON.parse(text);
  if (
    !data
    || typeof data !== 'object'
    || Array.isArray(data)
    || (!Array.isArray(data.items) && !String(data.version || '').toLowerCase().includes('jsonfeed'))
  ) {
    throw new Error('Invalid JSON Feed');
  }
  const siteUrl = resolveUrl(data.home_page_url || '', feedUrl);
  const feedTitle = clampText(asText(data.title || siteUrl || feedUrl).trim(), MAX_TITLE_CHARS);
  const items = Array.isArray(data.items) ? data.items.filter((it) => it && typeof it === 'object') : [];
  const fallbackKey = makeFallbackKeyer();

  return {
    title: feedTitle,
    siteUrl,
    description: asText(data.description).trim(),
    icon: resolveUrl(data.icon || data.favicon || '', siteUrl || feedUrl),
    items: items.slice(0, maxItems).map((item) => {
      const link = resolveUrl(item.url || item.external_url || '', siteUrl || feedUrl);
      const title = clampText(asText(item.title || link || 'Untitled').trim(), MAX_TITLE_CHARS);
      const summary = asText(item.summary).trim();
      const content = asText(item.content_html)
        || (item.content_text ? `<p>${escapePlainText(asText(item.content_text))}</p>` : '')
        || (summary ? `<p>${escapePlainText(summary)}</p>` : '');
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
          link,
          fallbackKey(title, publishedAt, dateInfo.dated)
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

function formatAtomContent(tag) {
  if (!tag) return '';
  const type = (tag.attrs.type || '').toLowerCase();
  if (type === 'text') {
    return `<p>${escapePlainText(tag.text.trim())}</p>`;
  }
  if (type === 'xhtml') {
    return tag.inner.trim();
  }
  return tag.text.trim();
}

function parseAtom(xml, feedUrl, maxItems, idBase) {
  const { masked, restore } = maskCdata(stripXmlComments(xml));
  const firstEntryIdx = masked.search(/<entry\b/i);
  const headerXml = restore(firstEntryIdx >= 0 ? masked.slice(0, firstEntryIdx) : masked);
  const feedTitle = clampText(firstTagText(headerXml, ['title']) || feedUrl, MAX_TITLE_CHARS);
  const description = firstTagText(headerXml, ['subtitle', 'tagline']);

  const feedLinks = extractTags(headerXml, 'link');
  const altLink = feedLinks.find((l) => !l.attrs.rel || l.attrs.rel === 'alternate') || feedLinks[0];
  const siteUrl = resolveUrl(altLink?.attrs?.href || '', feedUrl);
  const icon = resolveUrl(firstTagText(headerXml, ['icon', 'logo']), siteUrl || feedUrl);

  const entryRe = /<entry\b[^>]*>([\s\S]*?)<\/entry>/gi;
  const items = [];
  const fallbackKey = makeFallbackKeyer();
  let m;
  while (items.length < maxItems && (m = entryRe.exec(masked)) !== null) {
    const block = restore(m[1]);
    const title = clampText(firstTagText(block, ['title']) || 'Untitled', MAX_TITLE_CHARS);
    const guid = firstTagText(block, ['id']);
    const links = extractTags(block, 'link');
    const chosenLink = links.find((l) => !l.attrs.rel || l.attrs.rel === 'alternate') || links[0];
    const link = resolveUrl(chosenLink?.attrs?.href || chosenLink?.text || '', siteUrl || feedUrl);

    const contentTag = firstTag(block, ['content', 'summary', 'media:description']);
    const summaryTag = firstTag(block, ['summary', 'media:description']);
    const content = formatAtomContent(contentTag);
    const summary = summaryTag?.text.trim() || '';
    const authorBlock = extractTags(block, 'author')[0]?.inner || '';
    const author = clampText(
      firstTagText(authorBlock, ['name']) || firstTagText(block, ['dc:creator', 'author']),
      MAX_AUTHOR_CHARS
    );
    const dateInfo = parseDateInfo(firstTagText(block, ['published', 'updated', 'dc:date']));
    const publishedAt = dateInfo.ms;

    items.push({
      id: buildItemId(
        idBase || feedUrl,
        guid,
        link,
        fallbackKey(title, publishedAt, dateInfo.dated)
      ),
      title,
      link,
      content: content || summary,
      summary,
      author,
      publishedAt,
    });
  }

  return { title: feedTitle, siteUrl, description, icon, items };
}

function parseRss(xml, feedUrl, maxItems, idBase) {
  const { masked, restore } = maskCdata(stripXmlComments(xml));
  const firstItemIdx = masked.search(/<item\b/i);
  const headerXml = restore(firstItemIdx >= 0 ? masked.slice(0, firstItemIdx) : masked);
  const feedTitle = clampText(firstTagText(headerXml, ['title']) || feedUrl, MAX_TITLE_CHARS);
  const siteUrl = resolveUrl(firstTagText(headerXml, ['link']), feedUrl);
  const description = firstTagText(headerXml, ['description']);

  const imageBlock = extractTags(headerXml, 'image')[0]?.inner || '';
  const icon = resolveUrl(firstTagText(imageBlock, ['url']), siteUrl || feedUrl);

  const itemRe = /<item\b[^>]*>([\s\S]*?)<\/item>/gi;
  const items = [];
  const fallbackKey = makeFallbackKeyer();
  let m;
  while (items.length < maxItems && (m = itemRe.exec(masked)) !== null) {
    const block = restore(m[1]);
    const title = clampText(firstTagText(block, ['title']) || 'Untitled', MAX_TITLE_CHARS);
    const guid = firstTagText(block, ['guid']);
    const rawLink = firstTagText(block, ['link']) || (/^https?:\/\//i.test(guid) ? guid : '');
    const link = resolveUrl(rawLink, siteUrl || feedUrl);
    const encoded = firstTagText(block, ['content:encoded']);
    const desc = firstTagText(block, ['description', 'summary', 'itunes:summary', 'media:description']);
    const content = encoded || desc;
    const author = clampText(firstTagText(block, ['dc:creator', 'author', 'itunes:author']), MAX_AUTHOR_CHARS);
    const dateInfo = parseDateInfo(firstTagText(block, ['pubDate', 'dc:date', 'published', 'updated']));
    const publishedAt = dateInfo.ms;

    items.push({
      id: buildItemId(
        idBase || feedUrl,
        guid,
        link,
        fallbackKey(title, publishedAt, dateInfo.dated)
      ),
      title,
      link,
      content,
      summary: desc,
      author,
      publishedAt,
    });
  }

  return { title: feedTitle, siteUrl, description, icon, items };
}

/**
 * Parse any supported feed.
 *
 * @param {string} rawText response body
 * @param {string} [feedUrl] base URL used to resolve relative item links
 * @param {number} [maxItems] hard cap on materialised items
 * @param {string} [idBase] stable identity used for item ids; defaults to `feedUrl`.
 *   Pass the feed's stored id base here so a URL change (redirect, http -> https) does
 *   not re-key every article and re-add the whole list as new.
 */
/**
 * Which parser handles this document?
 *
 * The document's *root element* decides. A whole-string search for `<feed` used to misread an
 * RSS document whose item body merely mentions the element (a post about XML, inside CDATA):
 * the feed was parsed as Atom, produced zero entries and was stored as an empty subscription.
 */
function detectFeedFormat(xml) {
  // 8 KB covers any realistic prolog (declaration, DOCTYPE, comments); comments are removed
  // first so a commented-out `<rss>` cannot win.
  const head = xml.slice(0, 8192).replace(/<!--[\s\S]*?-->/g, '');
  const root = head.match(/<([a-zA-Z_][\w:.-]*)[\s/>]/);
  if (!root) return '';
  const name = root[1].toLowerCase();
  if (name === 'feed') return 'atom';
  // RSS 1.0 spells its root `rdf:RDF`; the channel/item elements inside it are unprefixed.
  if (name === 'rss' || name === 'rdf:rdf' || name === 'channel') return 'rss';
  return '';
}

export function parseFeed(rawText, feedUrl = '', maxItems = MAX_ITEMS_PER_FEED, idBase = '') {
  if (!rawText || typeof rawText !== 'string') {
    throw new Error('Empty feed content');
  }
  const limit = Number.isFinite(maxItems) && maxItems > 0
    ? Math.floor(maxItems)
    : MAX_ITEMS_PER_FEED;
  const trimmed = rawText.replace(/^\uFEFF/, '').trim();
  if (trimmed.startsWith('{')) {
    return parseJsonFeed(trimmed, feedUrl, limit, idBase);
  }
  const format = detectFeedFormat(trimmed);
  if (format === 'atom') return parseAtom(trimmed, feedUrl, limit, idBase);
  if (format === 'rss') return parseRss(trimmed, feedUrl, limit, idBase);
  throw new Error('Unsupported feed format (expected RSS, Atom, or JSON Feed)');
}
