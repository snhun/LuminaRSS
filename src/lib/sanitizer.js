/**
 * Strict HTML sanitizer and plain-text excerpt utility for RSS article content.
 * Defends against XSS (script/svg/iframe/event handlers, slash-separated attributes,
 * unquoted & entity-encoded javascript: URLs) and CSS UI-spoofing (inline styles and
 * `class`, which would otherwise let a feed paint the reader's own chrome), while
 * operating strictly inside tag boundaries so code snippets in <pre>/<code> stay intact.
 */
import { decodeXmlEntities } from './parser.js';

/**
 * Elements removed wholesale. Lower-case, shared with the reader's DOM scrubber so the
 * regex stage and the DOM stage can never drift apart.
 */
export const FORBIDDEN_TAGS = new Set([
  'script', 'style', 'iframe', 'frame', 'frameset', 'object', 'embed', 'applet',
  'form', 'input', 'button', 'textarea', 'select', 'meta', 'link', 'base',
  'noscript', 'svg', 'math', 'template',
]);

/**
 * Attributes that can execute script, pull remote styles, or hijack navigation.
 * Shared with the reader's DOM scrubber (which additionally drops every `on*` handler).
 */
export const UNSAFE_ATTRIBUTES = new Set([
  'style', 'srcdoc', 'srcset', 'formaction', 'background', 'dynsrc', 'lowsrc', 'autoplay',
  // `ping` fires an extra beacon when a link is clicked and `attributionsrc` triggers an
  // attribution request: both leak that the reader opened the article, and neither has any
  // business in article markup.
  'ping', 'attributionsrc',
]);

const TAG_ALT = [...FORBIDDEN_TAGS].join('|');
const UNSAFE_ATTR_ALT = [...UNSAFE_ATTRIBUTES].join('|');
const DANGEROUS_BLOCK_RE = new RegExp(`<\\s*(${TAG_ALT})\\b[^>]*>[\\s\\S]*?<\\/\\s*\\1\\s*>`, 'gi');
const DANGEROUS_SELF_RE = new RegExp(`<\\s*\\/?\\s*(?:${TAG_ALT})\\b[^>]*\\/?>`, 'gi');
// Value is optional so valueless boolean attributes such as <video autoplay> are dropped
// too; the lookahead keeps longer names (e.g. `background-position`) from being truncated.
const UNSAFE_ATTR_RE = new RegExp(
  `(?:^|[\\s/]+)(?:${UNSAFE_ATTR_ALT})(?=\\s*=|\\s|\\/?>|$)(?:\\s*=\\s*(?:"[^"]*"|'[^']*'|[^\\s/>]+))?`,
  'gi'
);
const EVENT_ATTR_RE = /(?:^|[\s/]+)on[a-z0-9_-]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s/>]+)/gi;
// `class` is dropped from feed markup: article HTML must not reach into the reader's own
// class namespace (a feed could otherwise paint `.modal-backdrop` or `.toast` over the UI).
const CLASS_ATTR_RE = /(?:^|[\s/]+)class\s*=\s*(?:"[^"]*"|'[^']*'|[^\s/>]+)/gi;
const HTML_COMMENT_RE = /<!--[\s\S]*?-->/g;
// A CDATA section that survived the feed parser (a JSON Feed carrying XML, hand-written
// markup). HTML has no CDATA in the body: the browser turns the marker into a bogus comment
// that swallows everything up to the next `>`, so `<p><![CDATA[<b>x</b>]]></p>` rendered as an
// empty paragraph. Unwrapping keeps the text, and the passes below still vet its contents.
const CDATA_WRAPPER_RE = /<!\[CDATA\[([\s\S]*?)\]\]>/g;
const STRIP_BLOCK_RE = /<(script|style|noscript|iframe|object|embed|svg|math)\b[^>]*>[\s\S]*?<\/\1>/gi;
// Attribute values are matched with their quotes, so a legitimate `>` inside a title or a
// URL (`<a href="…?a>b">`) no longer truncates the tag and spills the rest as text.
// `/` is accepted as an attribute separator because browsers treat `<img/onerror=…>` as a
// real attribute; leaving such a tag unmatched would ship the handler through untouched.
const START_TAG_RE = /<([a-zA-Z][a-zA-Z0-9:-]*)((?:[\s/]+[^\s/>=]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+))?)*)\s*(\/?)>/g;
// Excerpts never need more than a few KB of markup; cap the scan on pathological bodies.
const EXCERPT_SCAN_LIMIT = 20_000;
// `"name=` directly after a closing quote: an attribute the parser sees but this pass cannot.
const GLUED_ATTR_RE = /["'][a-zA-Z_:][-a-zA-Z0-9_:.]*\s*=/;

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
  const decoded = decodeXmlEntities(decodeXmlEntities(String(url))).replace(/[\u0000-\u0020]+/g, '');
  return /^https?:\/\//i.test(decoded);
}

function stripHtml(html) {
  if (!html) return '';
  const noBlocks = String(html)
    // Same reason as `sanitizeHtml`: a leftover CDATA marker would otherwise swallow text up
    // to the next `>` and leave `]]>` in the excerpt.
    .replace(CDATA_WRAPPER_RE, '$1')
    .replace(STRIP_BLOCK_RE, ' ')
    .replace(/<[^>]+>/g, ' ');
  return decodeXmlEntities(noBlocks).replace(/\s+/g, ' ').trim();
}

/**
 * Cut a bounded, tag-aligned window out of an oversized body so `stripHtml` never sees
 * a half-open tag (which would leak markup into the excerpt text).
 */
function excerptWindow(src) {
  if (src.length <= EXCERPT_SCAN_LIMIT) return src;
  const window = src.slice(0, EXCERPT_SCAN_LIMIT);
  const lastGt = window.lastIndexOf('>');
  return lastGt > 0 ? window.slice(0, lastGt + 1) : '';
}

export function makeExcerpt(html, maxLen = 140) {
  if (!html) return '';
  const src = String(html);
  let plain = stripHtml(excerptWindow(src));
  // A body whose first window holds no visible text (e.g. a huge data-URI image) needs a full pass.
  if (!plain && src.length > EXCERPT_SCAN_LIMIT) plain = stripHtml(src);
  if (plain.length <= maxLen) return plain;
  return `${plain.slice(0, maxLen).trim()}…`;
}

function isAllowedUrl(rawUrl, attrName) {
  const decoded = decodeXmlEntities(decodeXmlEntities(rawUrl)).replace(/[\u0000-\u0020]+/g, '');
  if (!decoded) return false;
  if (decoded.startsWith('#')) return attrName === 'href';
  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(decoded)) return true;
  if (/^https?:/i.test(decoded)) return true;
  if (attrName === 'href' && /^mailto:/i.test(decoded)) return true;
  if (attrName === 'src' && /^data:image\/(?:png|jpeg|jpg|gif|webp|avif);base64,/i.test(decoded)) {
    return true;
  }
  return false;
}

/**
 * Resolve one URL attribute value against the article's base URL.
 * Shared by the attribute rewrite below and the lazy-image promotion, so both apply exactly
 * the same rules (protocol-relative, relative, fragment).
 */
function resolveUrlValue(rawValue, baseUrl) {
  const decoded = decodeXmlEntities(rawValue).trim();
  if (decoded.startsWith('//')) return `https:${decoded}`;
  if (baseUrl && decoded && !/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(decoded) && !decoded.startsWith('#')) {
    try {
      return new URL(decoded, baseUrl).href;
    } catch (_) {
      return decoded;
    }
  }
  return decoded;
}

/**
 * One cached matcher per attribute name. `readAttribute` runs for every `<img>` in a body
 * (and the lazy-source probe calls it four times per tag), so rebuilding the RegExp each time
 * meant thousands of compilations for an image-heavy article. The names are literals from
 * this module, so nothing user-controlled ever reaches `new RegExp`.
 */
const ATTRIBUTE_READERS = new Map();

function attributeReader(name) {
  let re = ATTRIBUTE_READERS.get(name);
  if (!re) {
    re = new RegExp(`(?:^|[\\s/])${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i');
    ATTRIBUTE_READERS.set(name, re);
  }
  return re;
}

/** Read one attribute value out of the raw attribute string (quoted or bare). */
function readAttribute(attrs, name) {
  const match = attributeReader(name).exec(attrs);
  return match ? (match[1] ?? match[2] ?? match[3] ?? '') : '';
}

// Lazy-loading themes park the real address in one of these and leave `src` empty or as a
// 1x1 spacer, so the image never loads in a reader that drops the theme's JavaScript.
const LAZY_SOURCE_ATTRIBUTES = ['data-src', 'data-original', 'data-lazy-src', 'data-actualsrc'];
// A spacer/tracking pixel is tiny; a real inline image is much larger.
const PLACEHOLDER_SRC_MAX = 200;

/**
 * Promote a lazy-loading attribute to `src` when the current source is missing or is a
 * placeholder. Without this, every `data-src` image in an article body rendered as a broken
 * box (the address was kept, but nothing ever copied it to `src`).
 */
function promoteLazyImageSource(attrs, baseUrl) {
  const current = readAttribute(attrs, 'src');
  const isPlaceholder = !current
    || current === '#'
    || (current.startsWith('data:') && current.length < PLACEHOLDER_SRC_MAX);
  if (!isPlaceholder) return attrs;

  for (const name of LAZY_SOURCE_ATTRIBUTES) {
    const raw = readAttribute(attrs, name).trim();
    if (!raw) continue;
    const resolved = resolveUrlValue(raw, baseUrl);
    // Only an absolute http(s) or data:image source is worth promoting; a bare relative path
    // would resolve against the extension page and 404 there.
    if (!/^https?:\/\//i.test(resolved) && !/^data:image\//i.test(resolved)) continue;
    if (!isAllowedUrl(resolved, 'src')) continue;
    const replacement = `src="${escapeHtml(resolved)}"`;
    if (!current) return `${attrs} ${replacement}`;
    return attrs.replace(
      /(?:^|[\s/])src\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/i,
      ` ${replacement}`
    );
  }
  return attrs;
}

function sanitizeTagAttributes(tagName, rawAttrs, baseUrl) {
  if (!rawAttrs) return '';

  let attrs = rawAttrs
    .replace(EVENT_ATTR_RE, ' ')
    .replace(CLASS_ATTR_RE, ' ')
    .replace(UNSAFE_ATTR_RE, ' ');

  let isFragmentHref = false;
  attrs = attrs.replace(
    /(^|[\s/]+)(href|src|xlink:href|poster|action)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/gi,
    (_match, sep, attr, dVal, sVal, uVal) => {
      const attrLower = attr.toLowerCase();
      const rawVal = (dVal ?? sVal ?? uVal ?? '').trim();
      const prefix = sep.includes('/') ? ' ' : sep;
      if (!isAllowedUrl(rawVal, attrLower)) {
        if (attrLower === 'href') isFragmentHref = true;
        return `${prefix}${attrLower}="#"`;
      }
      const resolved = resolveUrlValue(rawVal, baseUrl);
      if (!isAllowedUrl(resolved, attrLower)) {
        if (attrLower === 'href') isFragmentHref = true;
        return `${prefix}${attrLower}="#"`;
      }
      if (attrLower === 'href' && resolved.startsWith('#')) {
        isFragmentHref = true;
      }
      return `${prefix}${attrLower}="${escapeHtml(resolved)}"`;
    }
  );

  const lowerTag = tagName.toLowerCase();
  // `<img/onerror=…>` is parsed by browsers as a real attribute, so a `/` separator is
  // accepted above; normalise it to a space so the rebuilt tag stays well-formed.
  attrs = attrs.replace(/^[\s/]+/, ' ').replace(/\s+$/, '');
  if (lowerTag === 'a') {
    attrs = attrs
      .replace(/(?:^|[\s/]+)target\s*=\s*(?:"[^"]*"|'[^']*'|[^\s/>]+)/gi, ' ')
      .replace(/(?:^|[\s/]+)rel\s*=\s*(?:"[^"]*"|'[^']*'|[^\s/>]+)/gi, ' ')
      .replace(/^[\s/]+/, ' ')
      .replace(/\s+$/, '');
    if (!isFragmentHref) {
      attrs = `${attrs} target="_blank" rel="noopener noreferrer"`;
    }
  } else if (lowerTag === 'img') {
    attrs = promoteLazyImageSource(attrs, baseUrl);
    attrs = attrs
      .replace(/(?:^|[\s/]+)referrerpolicy\s*=\s*(?:"[^"]*"|'[^']*'|[^\s/>]+)/gi, ' ')
      .replace(/(?:^|[\s/]+)decoding\s*=\s*(?:"[^"]*"|'[^']*'|[^\s/>]+)/gi, ' ')
      .replace(/^[\s/]+/, ' ')
      .replace(/\s+$/, '');
    const hasLoading = /(?:^|\s)loading\s*=/i.test(attrs);
    const extra = `${hasLoading ? '' : ' loading="lazy"'} decoding="async" referrerpolicy="no-referrer"`;
    attrs = `${extra}${attrs}`;
  }

  return attrs;
}

export function sanitizeHtml(rawHtml, baseUrl = '') {
  if (!rawHtml) return '';
  let html = String(rawHtml);

  // 0. Unwrap XML CDATA so its contents are evaluated as the markup they claim to be instead
  //    of being turned into a comment by the browser.
  html = html.replace(CDATA_WRAPPER_RE, '$1');

  // 1. Remove HTML comments *first*. A comment can sit inside a tag name
  //    (`<scr<!-- -->ipt>`): browsers join the halves and run the result, so stripping
  //    comments afterwards re-assembled a live <script> out of a tag the pass below had
  //    already failed to recognise.
  html = html.replace(HTML_COMMENT_RE, '');

  // 2. Remove dangerous block elements and standalone/unclosed dangerous tags
  html = html.replace(DANGEROUS_BLOCK_RE, '');
  html = html.replace(DANGEROUS_SELF_RE, '');

  // 3. Sanitize attributes strictly inside HTML start tags (preserves text inside <pre>/<code>)
  html = html.replace(START_TAG_RE, (_match, tagName, rawAttrs = '', selfClose = '') => {
    // A quoted value glued to the next attribute name (`<img src="x"onerror="…">`) is not
    // valid markup, but browsers parse it as two attributes while every attribute pattern
    // below requires a separator before the name — so the handler would be re-emitted
    // untouched. No real feed writes this; such a tag is dropped instead.
    if (GLUED_ATTR_RE.test(rawAttrs)) return '';
    const safeAttrs = sanitizeTagAttributes(tagName, rawAttrs, baseUrl);
    return `<${tagName}${safeAttrs}${selfClose}>`;
  });

  return html;
}
