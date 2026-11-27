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
  hellip: '…',
  copy: '©',
};

export function decodeXmlEntities(str) {
  if (!str) return '';
  return String(str).replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g, (match, code) => {
    if (code[0] === '#') {
      const isHex = code[1] === 'x' || code[1] === 'X';
      const num = parseInt(code.slice(isHex ? 2 : 1), isHex ? 16 : 10);
      return Number.isFinite(num) && num >= 0 && num <= 0x10ffff
        ? String.fromCodePoint(num)
        : match;
    }
    return NAMED_ENTITIES[code] ?? match;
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
  if (trimmed.includes('<![CDATA[')) {
    return trimmed.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1').trim();
  }
  return decodeXmlEntities(trimmed);
}

function stripXmlComments(xml) {
  return xml.replace(/<!\[CDATA\[[\s\S]*?\]\]>|<!--[\s\S]*?-->/g, (m) =>
    m.startsWith('<![CDATA[') ? m : ''
  );
}

function parseAttributes(attrStr) {
  const attrs = {};
  if (!attrStr) return attrs;
  const re = /([a-zA-Z0-9_:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let m;
  while ((m = re.exec(attrStr)) !== null) {
    attrs[m[1].toLowerCase()] = decodeXmlEntities(m[2] ?? m[3] ?? '');
  }
  return attrs;
}

function extractTags(xml, tagName) {
  const escaped = tagName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(
    `<${escaped}(?:\\s+([^>]*?))?(?:\\/>|>([\\s\\S]*?)<\\/${escaped}\\s*>)`,
    'gi'
  );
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
  const cleaned = href.trim();
  try {
    return new URL(cleaned, baseUrl || undefined).href;
  } catch (_) {
    return cleaned;
  }
}

function parseDateMs(dateStr) {
  if (!dateStr) return Date.now();
  const s = dateStr.trim();
  let parsed = Date.parse(s);
  if (!Number.isFinite(parsed) && /^\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}/.test(s)) {
    parsed = Date.parse(s.replace(/\s+/, 'T'));
  }
  return Number.isFinite(parsed) ? parsed : Date.now();
}

function buildItemId(feedUrl, guid, link, title, publishedAt, index) {
  const key = (guid || link || title || `${publishedAt}:${index}`).trim();
  let hash = 2166136261;
  const full = `${feedUrl}::${key}`;
  for (let i = 0; i < full.length; i++) {
    hash ^= full.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return `art_${(hash >>> 0).toString(36)}`;
}

function extractImageFromHtml(html) {
  if (!html) return '';
  const m = html.match(/<img[^>]+src=["']([^"']+)["']/i);
  return m ? decodeXmlEntities(m[1]) : '';
}

/**
 * Discover RSS/Atom/JSON Feed URLs from an HTML page's <link rel="alternate"> tags.
 */
export function discoverFeedsFromHtml(html, baseUrl) {
  if (!html || typeof html !== 'string') return [];
  const headMatch = html.match(/<head\b[^>]*>([\s\S]*?)<\/head>/i);
  const scope = headMatch ? headMatch[1] : html.slice(0, 32_768);
  const links = [];
  const linkRe = /<link\b([^>]*?)\/?>/gi;
  let lm;
  while ((lm = linkRe.exec(scope)) !== null) {
    links.push({ attrs: parseAttributes(lm[1] || '') });
  }
  const feedTypes = new Set([
    'application/rss+xml',
    'application/atom+xml',
    'application/feed+json',
  ]);
  const seen = new Set();
  const found = [];

  for (const link of links) {
    const rel = (link.attrs.rel || '').toLowerCase().split(/\s+/);
    const type = (link.attrs.type || '').toLowerCase().split(';')[0].trim();
    if (!rel.includes('alternate') || !feedTypes.has(type) || !link.attrs.href) continue;
    const abs = resolveUrl(link.attrs.href, baseUrl);
    if (!/^https?:\/\//i.test(abs) || seen.has(abs)) continue;
    seen.add(abs);
    found.push({ url: abs, title: link.attrs.title || '', type });
  }
  return found;
}

function parseJsonFeed(text, feedUrl) {
  const data = JSON.parse(text);
  const siteUrl = resolveUrl(data.home_page_url || '', feedUrl);
  const feedTitle = (data.title || siteUrl || feedUrl).trim();
  const items = Array.isArray(data.items) ? data.items : [];

  return {
    title: feedTitle,
    siteUrl,
    description: (data.description || '').trim(),
    icon: resolveUrl(data.icon || data.favicon || '', siteUrl || feedUrl),
    items: items.map((item, idx) => {
      const link = resolveUrl(item.url || item.external_url || '', siteUrl || feedUrl);
      const content = item.content_html
        || (item.content_text ? `<p>${escapePlainText(item.content_text)}</p>` : '')
        || item.summary
        || '';
      const author = item.author?.name || item.authors?.[0]?.name || '';
      const publishedAt = parseDateMs(item.date_published || item.date_modified);
      return {
        id: buildItemId(feedUrl, item.id, link, item.title, publishedAt, idx),
        title: (item.title || link || 'Untitled').trim(),
        link,
        content,
        summary: (item.summary || '').trim(),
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
  return tag.text.trim();
}

function parseAtom(xml, feedUrl) {
  const cleaned = stripXmlComments(xml);
  const headerXml = cleaned.replace(/<entry\b[\s\S]*?<\/entry>/gi, '');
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
  while ((m = entryRe.exec(cleaned)) !== null) {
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
      || extractTags(block, 'media:content')[0]?.attrs?.url
      || '';

    items.push({
      id: buildItemId(feedUrl, guid, link, title, publishedAt, idx++),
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

function parseRss(xml, feedUrl) {
  const cleaned = stripXmlComments(xml);
  const headerXml = cleaned.replace(/<item\b[\s\S]*?<\/item>/gi, '');
  const feedTitle = firstTagText(headerXml, ['title']) || feedUrl;
  const siteUrl = resolveUrl(firstTagText(headerXml, ['link']), feedUrl);
  const description = firstTagText(headerXml, ['description']);

  const imageBlock = extractTags(headerXml, 'image')[0]?.inner || '';
  const icon = resolveUrl(firstTagText(imageBlock, ['url']), siteUrl || feedUrl);

  const itemRe = /<item\b[^>]*>([\s\S]*?)<\/item>/gi;
  const items = [];
  let m;
  let idx = 0;
  while ((m = itemRe.exec(cleaned)) !== null) {
    const block = m[1];
    const title = firstTagText(block, ['title']) || 'Untitled';
    const guid = firstTagText(block, ['guid']);
    const link = resolveUrl(firstTagText(block, ['link', 'guid']), siteUrl || feedUrl);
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
      id: buildItemId(feedUrl, guid, link, title, publishedAt, idx++),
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

export function parseFeed(rawText, feedUrl = '') {
  if (!rawText || typeof rawText !== 'string') {
    throw new Error('Empty feed content');
  }
  const trimmed = rawText.replace(/^\uFEFF/, '').trim();
  if (trimmed.startsWith('{')) {
    return parseJsonFeed(trimmed, feedUrl);
  }
  if (/<feed[\s>]/i.test(trimmed)) {
    return parseAtom(trimmed, feedUrl);
  }
  if (/<rss[\s>]|<rdf:RDF[\s>]|<channel[\s>]/i.test(trimmed)) {
    return parseRss(trimmed, feedUrl);
  }
  throw new Error('Unsupported feed format (expected RSS, Atom, or JSON Feed)');
}
