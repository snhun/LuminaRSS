/**
 * OPML 2.0 Importer and Exporter (pure JS, no DOMParser dependency).
 */
import { decodeXmlEntities } from './parser.js';

function escapeXml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function parseOutlineAttrs(attrStr) {
  const attrs = {};
  const re = /([a-zA-Z0-9_:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let m;
  while ((m = re.exec(attrStr)) !== null) {
    attrs[m[1].toLowerCase()] = decodeXmlEntities(m[2] ?? m[3] ?? '');
  }
  return attrs;
}

export function parseOpml(xmlText, defaultFolder = '默认分组') {
  if (!xmlText || typeof xmlText !== 'string') return [];
  const results = [];
  const seen = new Set();

  const tokenRe = /<(\/?)outline\b([^>]*?)(\/?)>/gi;
  const folderStack = [];
  let m;
  while ((m = tokenRe.exec(xmlText)) !== null) {
    const isClose = m[1] === '/';
    const attrStr = m[2] || '';
    const isSelfClosing = m[3] === '/';

    if (isClose) {
      if (folderStack.length > 0) folderStack.pop();
      continue;
    }

    const attrs = parseOutlineAttrs(attrStr);
    const xmlUrl = (attrs.xmlurl || '').trim();
    const title = (attrs.title || attrs.text || '').trim();

    if (xmlUrl) {
      if (!seen.has(xmlUrl)) {
        seen.add(xmlUrl);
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
