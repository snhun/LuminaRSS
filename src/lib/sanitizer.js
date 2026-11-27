/**
 * Strict HTML sanitizer and plain-text excerpt utility for RSS article content.
 * Defends against XSS (script/svg/iframe/event handlers, unquoted & entity-encoded
 * javascript: URLs) and CSS UI-spoofing / dark-mode contrast breakage.
 */
import { decodeXmlEntities } from './parser.js';

export function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function isSafeHttpUrl(url) {
  if (!url) return false;
  const decoded = decodeXmlEntities(String(url)).replace(/[\u0000-\u0020]+/g, '');
  return /^https?:\/\//i.test(decoded);
}

function stripHtml(html) {
  if (!html) return '';
  const noBlocks = String(html)
    .replace(/<(script|style|noscript|iframe|object|embed|svg|math)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<[^>]+>/g, ' ');
  return decodeXmlEntities(noBlocks).replace(/\s+/g, ' ').trim();
}

export function makeExcerpt(html, maxLen = 140) {
  const plain = stripHtml(html);
  if (plain.length <= maxLen) return plain;
  return `${plain.slice(0, maxLen).trim()}…`;
}

function isAllowedUrl(rawUrl, attrName) {
  const decoded = decodeXmlEntities(rawUrl).replace(/[\u0000-\u0020]+/g, '');
  if (!decoded) return false;
  if (decoded.startsWith('#')) return attrName === 'href';
  // Relative URL without scheme
  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(decoded)) return true;
  if (/^https?:/i.test(decoded)) return true;
  if (attrName === 'href' && /^mailto:/i.test(decoded)) return true;
  if (attrName === 'src' && /^data:image\/(?:png|jpeg|jpg|gif|webp|avif);base64,/i.test(decoded)) {
    return true;
  }
  return false;
}

export function sanitizeHtml(rawHtml, baseUrl = '') {
  if (!rawHtml) return '';
  let html = String(rawHtml);

  // 1. Remove dangerous block elements completely
  html = html.replace(
    /<\s*(script|style|iframe|frame|frameset|object|embed|applet|form|input|button|textarea|select|meta|link|base|noscript|svg|math|template)\b[^>]*>[\s\S]*?<\/\s*\1\s*>/gi,
    ''
  );
  // Remove self-closing / unclosed dangerous tags
  html = html.replace(
    /<\s*(script|style|iframe|frame|object|embed|meta|link|base|input|svg|math|template)\b[^>]*\/?>/gi,
    ''
  );

  // 2. Remove HTML comments
  html = html.replace(/<!--[\s\S]*?-->/g, '');

  // 3. Strip inline event handlers (on*), style, srcdoc, srcset, and formaction
  html = html.replace(/\s+on[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '');
  html = html.replace(/\s+(?:style|srcdoc|srcset|formaction)\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '');

  // 4. Sanitize href/src/xlink:href (quoted AND unquoted) using strict allowlist + entity decode
  html = html.replace(
    /\b(href|src|xlink:href)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/gi,
    (_match, attr, dVal, sVal, uVal) => {
      const attrLower = attr.toLowerCase();
      const rawVal = (dVal ?? sVal ?? uVal ?? '').trim();
      if (!isAllowedUrl(rawVal, attrLower)) {
        return `${attrLower}="#"`;
      }
      const decoded = decodeXmlEntities(rawVal).trim();
      let resolved = decoded;
      if (baseUrl && decoded && !/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(decoded) && !decoded.startsWith('#')) {
        try {
          resolved = new URL(decoded, baseUrl).href;
        } catch (_) {
          resolved = decoded;
        }
      }
      return `${attrLower}="${escapeHtml(resolved)}"`;
    }
  );

  // 5. Force external links to open safely in a new tab
  html = html.replace(/<a\b([^>]*)>/gi, (_match, attrs) => {
    const cleaned = attrs
      .replace(/\s+target\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '')
      .replace(/\s+rel\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '');
    return `<a${cleaned} target="_blank" rel="noopener noreferrer">`;
  });

  // 6. Add lazy loading and no-referrer policy to images
  html = html.replace(/<img\b([^>]*)>/gi, (match, attrs) => {
    if (/\bloading\s*=/i.test(attrs)) return match;
    return `<img loading="lazy" referrerpolicy="no-referrer"${attrs}>`;
  });

  return html;
}
