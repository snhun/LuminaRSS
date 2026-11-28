/**
 * OPML 2.0 Importer and Exporter (pure JS, no DOMParser dependency).
 */
import { parseAttributes, stripXmlComments } from './parser.js';

function escapeXml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/**
 * `feed://` (and its podcast cousins) is a common spelling in exports from older readers.
 * It means "the HTTP URL that follows", not a distinct protocol, so it is normalised instead
 * of being dropped as a non-http(s) entry.
 */
function normalizeXmlUrl(raw) {
  const url = String(raw || '').trim();
  if (!url) return '';
  const prefixed = url.match(/^(?:feed|itpc|pcast):(.*)$/i);
  if (!prefixed) return url;
  const rest = prefixed[1].replace(/^\/\//, '');
  return /^https?:\/\//i.test(rest) ? rest : `https://${rest}`;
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
  // that follows it.
  const tokenRe = /<(\/?)outline\b((?:[^>"']|"[^"]*"|'[^']*')*?)\s*(\/?)>/gi;
  const folderStack = [];
  let m;
  while ((m = tokenRe.exec(cleaned)) !== null) {
    const isClose = m[1] === '/';
    const attrStr = m[2] || '';
    const isSelfClosing = m[3] === '/';

    if (isClose) {
      if (folderStack.length > 0) folderStack.pop();
      continue;
    }

    const attrs = parseAttributes(attrStr);
    const xmlUrl = normalizeXmlUrl(attrs.xmlurl);
    const title = (attrs.title || attrs.text || '').trim();

    if (xmlUrl) {
      // One file often lists the same feed twice with and without a trailing slash; treating
      // those as two subscriptions would store every article of that feed twice.
      const normalizedKey = xmlUrl.replace(/\/+$/, '').toLowerCase();
      if (/^https?:\/\//i.test(xmlUrl) && !seen.has(normalizedKey)) {
        seen.add(normalizedKey);
        results.push({
          url: xmlUrl,
          title: title || xmlUrl,
          siteUrl: (attrs.htmlurl || '').trim(),
          folder: folderStack[folderStack.length - 1] || defaultFolder,
        });
      }
      if (!isSelfClosing) {
        folderStack.push(folderStack[folderStack.length - 1] || defaultFolder);
      }
    } else if (!isSelfClosing) {
      folderStack.push(title || defaultFolder);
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
          `      <outline type="rss" text="${escapeXml(f.title)}" title="${escapeXml(f.title)}" xmlUrl="${escapeXml(f.url)}" htmlUrl="${escapeXml(f.siteUrl || '')}" />`
        );
      }
      lines.push('    </outline>');
    } else {
      for (const f of list) {
        lines.push(
          `    <outline type="rss" text="${escapeXml(f.title)}" title="${escapeXml(f.title)}" xmlUrl="${escapeXml(f.url)}" htmlUrl="${escapeXml(f.siteUrl || '')}" />`
        );
      }
    }
  }

  lines.push('  </body>', '</opml>');
  return lines.join('\n');
}
