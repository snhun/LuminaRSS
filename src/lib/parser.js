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
    re = new RegExp(
      `<${escaped}(?:\\s+((?:[^>"']|"[^"]*"|'[^']*')*?))?(?:\\/>|>([\\s\\S]*?)<\\/${escaped}\\s*>)`,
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
  try {
    return new URL(cleaned, baseUrl || undefined).href;
  } catch (_) {
    return cleaned;
  }
}

/**
 * Parse a feed date into epoch ms.
 *
 * Accepts RFC 822 / RFC 3339 / `YYYY-MM-DD HH:MM(:SS)` (space instead of `T`), and the
 * bare Unix epochs JSON Feed producers emit instead of the RFC 3339 string the spec asks
 * for (10 digits = seconds, 13 = milliseconds). Undated items get "now" so they still sort
 * as new instead of vanishing at the bottom of the list.
 */
function parseDateMs(dateStr) {
  const s = asText(dateStr).trim();
  if (!s) return Date.now();
  if (/^\d{9,14}$/.test(s)) {
    const numeric = Number(s);
    const asMs = s.length <= 10 ? numeric * 1000 : numeric;
    if (Number.isFinite(asMs) && asMs > 0) return asMs;
  }
  let parsed = Date.parse(s);
  if (!Number.isFinite(parsed) && /^\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}/.test(s)) {
    parsed = Date.parse(s.replace(/\s+/, 'T'));
  }
  return Number.isFinite(parsed) ? parsed : Date.now();
}

/**
 * Stable per-item id.
 *
 * `idBase` is the feed's *identity* (stored on the feed record), not its current download
 * URL: a feed that starts redirecting must not re-key every article and duplicate the
 * whole list. Items that carry neither a guid nor a link (invalid, but real) fall back to
 * their position so three linkless items do not collapse into one row.
 */
function buildItemId(idBase, guid, link, title, publishedAt, index) {
  const stable = asText(guid || link).trim();
  const key = stable || `${asText(title).trim()}#${publishedAt}:${index}`;
  let hash = 2166136261;
  const full = `${idBase}::${key}`;
  for (let i = 0; i < full.length; i++) {
    hash ^= full.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return `art_${(hash >>> 0).toString(36)}`;
}

function extractImageFromHtml(html) {
  if (!html) return '';
  const m = String(html).match(/<img\b[^>]*?(?:^|[\s/])src\s*=\s*["']([^"']+)["']/i)
    || html.match(/<img\b[^>]*?\bdata-src\s*=\s*["']([^"']+)["']/i);
  return m ? decodeXmlEntities(m[1]) : '';
}

/**
 * Discover RSS/Atom/JSON Feed URLs from an HTML page's <link rel="alternate"> tags.
 */
export function discoverFeedsFromHtml(html, baseUrl) {
  if (!html || typeof html !== 'string') return [];
  const headMatch = html.match(/<head\b[^>]*>([\s\S]*?)<\/head>/i);
  const scope = headMatch ? headMatch[1] : html.slice(0, 32_768);
  // Quotes are matched as a unit so a `>` inside an attribute value (a title such as
  // "A > B") cannot truncate the tag and hide the feed behind it.
  const linkRe = /<link\b((?:[^>"']|"[^"]*"|'[^']*')*?)\s*\/?>/gi;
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
  const feedTitle = asText(data.title || siteUrl || feedUrl).trim();
  const items = Array.isArray(data.items) ? data.items.filter((it) => it && typeof it === 'object') : [];

  return {
    title: feedTitle,
    siteUrl,
    description: asText(data.description).trim(),
    icon: resolveUrl(data.icon || data.favicon || '', siteUrl || feedUrl),
    items: items.slice(0, maxItems).map((item, idx) => {
      const link = resolveUrl(item.url || item.external_url || '', siteUrl || feedUrl);
      const summary = asText(item.summary).trim();
      const content = asText(item.content_html)
        || (item.content_text ? `<p>${escapePlainText(asText(item.content_text))}</p>` : '')
        || (summary ? `<p>${escapePlainText(summary)}</p>` : '');
      const author = asText(item.author?.name)
        || (Array.isArray(item.authors)
          ? item.authors.map((a) => asText(a?.name)).filter(Boolean).join(', ')
          : '');
      const publishedAt = parseDateMs(item.date_published || item.date_modified);
      return {
        id: buildItemId(idBase || feedUrl, item.id, link, item.title, publishedAt, idx),
        title: asText(item.title || link || 'Untitled').trim(),
        link,
        content,
        summary,
        author: author.trim(),
        publishedAt,
        image: resolveUrl(item.image || item.banner_image || extractImageFromHtml(content), link || siteUrl),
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
  const cleaned = stripXmlComments(xml);
  const firstEntryIdx = cleaned.search(/<entry\b/i);
  const headerXml = firstEntryIdx >= 0 ? cleaned.slice(0, firstEntryIdx) : cleaned;
  const feedTitle = firstTagText(headerXml, ['title']) || feedUrl;
  const description = firstTagText(headerXml, ['subtitle', 'tagline']);

  const feedLinks = extractTags(headerXml, 'link');
  const altLink = feedLinks.find((l) => !l.attrs.rel || l.attrs.rel === 'alternate') || feedLinks[0];
  const siteUrl = resolveUrl(altLink?.attrs?.href || '', feedUrl);
  const icon = resolveUrl(firstTagText(headerXml, ['icon', 'logo']), siteUrl || feedUrl);

  const entryRe = /<entry\b[^>]*>([\s\S]*?)<\/entry>/gi;
  const items = [];
  let m;
  let idx = 0;
  while (items.length < maxItems && (m = entryRe.exec(cleaned)) !== null) {
    const block = m[1];
    const title = firstTagText(block, ['title']) || 'Untitled';
    const guid = firstTagText(block, ['id']);
    const links = extractTags(block, 'link');
    const chosenLink = links.find((l) => !l.attrs.rel || l.attrs.rel === 'alternate') || links[0];
    const link = resolveUrl(chosenLink?.attrs?.href || chosenLink?.text || '', siteUrl || feedUrl);

    const contentTag = firstTag(block, ['content', 'summary', 'media:description']);
    const summaryTag = firstTag(block, ['summary', 'media:description']);
    const content = formatAtomContent(contentTag);
    const summary = summaryTag?.text.trim() || '';
    const authorBlock = extractTags(block, 'author')[0]?.inner || '';
    const author = firstTagText(authorBlock, ['name']) || firstTagText(block, ['dc:creator', 'author']);
    const publishedAt = parseDateMs(firstTagText(block, ['published', 'updated', 'dc:date']));

    const mediaThumb = extractTags(block, 'media:thumbnail')[0]?.attrs?.url
      || extractTags(block, 'media:content').find((e) => !e.attrs.type || e.attrs.type.startsWith('image/'))?.attrs?.url
      || '';

    items.push({
      id: buildItemId(idBase || feedUrl, guid, link, title, publishedAt, idx++),
      title,
      link,
      content: content || summary,
      summary,
      author,
      publishedAt,
      image: resolveUrl(mediaThumb || extractImageFromHtml(content || summary), link || siteUrl),
    });
  }

  return { title: feedTitle, siteUrl, description, icon, items };
}

function parseRss(xml, feedUrl, maxItems, idBase) {
  const cleaned = stripXmlComments(xml);
  const firstItemIdx = cleaned.search(/<item\b/i);
  const headerXml = firstItemIdx >= 0 ? cleaned.slice(0, firstItemIdx) : cleaned;
  const feedTitle = firstTagText(headerXml, ['title']) || feedUrl;
  const siteUrl = resolveUrl(firstTagText(headerXml, ['link']), feedUrl);
  const description = firstTagText(headerXml, ['description']);

  const imageBlock = extractTags(headerXml, 'image')[0]?.inner || '';
  const icon = resolveUrl(firstTagText(imageBlock, ['url']), siteUrl || feedUrl);

  const itemRe = /<item\b[^>]*>([\s\S]*?)<\/item>/gi;
  const items = [];
  let m;
  let idx = 0;
  while (items.length < maxItems && (m = itemRe.exec(cleaned)) !== null) {
    const block = m[1];
    const title = firstTagText(block, ['title']) || 'Untitled';
    const guid = firstTagText(block, ['guid']);
    const rawLink = firstTagText(block, ['link']) || (/^https?:\/\//i.test(guid) ? guid : '');
    const link = resolveUrl(rawLink, siteUrl || feedUrl);
    const encoded = firstTagText(block, ['content:encoded']);
    const desc = firstTagText(block, ['description', 'summary', 'itunes:summary', 'media:description']);
    const content = encoded || desc;
    const author = firstTagText(block, ['dc:creator', 'author', 'itunes:author']);
    const publishedAt = parseDateMs(firstTagText(block, ['pubDate', 'dc:date', 'published', 'updated']));

    const enclosure = extractTags(block, 'enclosure').find((e) => (e.attrs.type || '').startsWith('image/'));
    const mediaThumb = extractTags(block, 'media:thumbnail')[0]?.attrs?.url
      || extractTags(block, 'media:content').find((e) => !e.attrs.type || e.attrs.type.startsWith('image/'))?.attrs?.url
      || enclosure?.attrs?.url
      || '';

    items.push({
      id: buildItemId(idBase || feedUrl, guid, link, title, publishedAt, idx++),
      title,
      link,
      content,
      summary: desc,
      author,
      publishedAt,
      image: resolveUrl(mediaThumb || extractImageFromHtml(content), link || siteUrl),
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
  if (/<feed[\s>]/i.test(trimmed)) {
    return parseAtom(trimmed, feedUrl, limit, idBase);
  }
  if (/<rss[\s>]|<rdf:RDF[\s>]|<channel[\s>]/i.test(trimmed)) {
    return parseRss(trimmed, feedUrl, limit, idBase);
  }
  throw new Error('Unsupported feed format (expected RSS, Atom, or JSON Feed)');
}
