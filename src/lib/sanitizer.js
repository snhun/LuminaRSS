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
  // Raw-text elements. Their content is *not* parsed as markup, and `<plaintext>` has no
  // closing tag at all: everything after it becomes text. Left in, `<p>a</p><plaintext><p>b</p>`
  // renders as "a" plus a literal "<p>b</p>", so one such tag swallowed the rest of the article
  // and the reader's own chrome that followed it. `<xmp>`, `<listing>`, `<noembed>` and
  // `<noframes>` are the same family (obsolete, but still honoured by every browser).
  'plaintext', 'xmp', 'listing', 'noembed', 'noframes',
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
// The attribute run inside a dangerous tag is bounded. Unbounded `[^>]*` on a body that never
// closes the tag (`<script` repeated) made every occurrence scan to the end of the document,
// which is quadratic in the very pass that runs before the sanitizer on every excerpt.
const DANGEROUS_BLOCK_RE = new RegExp(`<\\s*(${TAG_ALT})\\b[^>]{0,4096}>[\\s\\S]*?<\\/\\s*\\1\\s*>`, 'gi');
const DANGEROUS_SELF_RE = new RegExp(`<\\s*\\/?\\s*(?:${TAG_ALT})\\b[^>]{0,4096}\\/?>`, 'gi');
// Value is optional so valueless boolean attributes such as <video autoplay> are dropped
// too; the lookahead keeps longer names (e.g. `background-position`) from being truncated.
//
// A `/` is allowed inside a bare value (`formaction=/submit`): excluding it made the name match
// on its own and left `=/submit` behind as an orphan token on the rebuilt tag. Only `>` ends a
// value, exactly as in the scanner.
const UNSAFE_ATTR_RE = new RegExp(
  `(?:^|[\\s/]+)(?:${UNSAFE_ATTR_ALT})(?=\\s*=|\\s|\\/?>|$)(?:\\s*=\\s*(?:"[^"]*"|'[^']*'|[^\\s><]+))?`,
  'gi'
);
// Event handlers, with three details the plain `on\w+="…"` form misses:
//   * the value may be empty (`onload=`), and leaving that attribute in rebuilds the tag with a
//     handler slot a later pass would have to trust — so the empty form is stripped too, and
//     the whitespace after its `=` goes with it (otherwise the leftover text became a fresh
//     bare attribute of the rebuilt tag);
//   * a `/` may appear inside the value (`onload=//evil/x`); only `>` ends a tag;
//   * a bare value ends at whitespace, `/`, `>` or `<` — the scanner treats a `<` inside an
//     attribute run as a broken tag, and letting this pattern run past one left a handler
//     behind on a tag that had already been rebuilt (`onload=>3`).
//
// The `=` and its value are optional: `onload` with no value at all is still an attribute to
// the browser (an empty handler), and requiring the `=` left `onload formaction=…` completely
// untouched — the handler survived on a rebuilt tag.
const EVENT_ATTR_RE = /(?:^|[\s/]+)on[a-z0-9_-]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s><]+)?)?/gi;
/**
 * Remove handler attributes, swallowing the gap a valueless one leaves behind.
 *
 * `onload` with no value consumes only the name, so the following `=value` stayed behind as a
 * bare token (`<keygen onload formaction=x>` became `<keygen =x>`). That is inert to a browser
 * but it is markup nobody wrote, so the stray `=` and its value go too.
 */
function stripEventAttributes(attrs) {
  return attrs
    .replace(EVENT_ATTR_RE, (match) => (/=\s*$/.test(match) ? '' : ' '))
    // A `=` with no name in front of it can only be the orphan of a stripped handler: an
    // attribute always has a name, so this cannot touch anything legitimate.
    .replace(/(^|[\s/])=+\s*(?:"[^"]*"|'[^']*'|[^\s><]*)/g, '$1 ');
}
// `class` is dropped from feed markup: article HTML must not reach into the reader's own
// class namespace (a feed could otherwise paint `.modal-backdrop` or `.toast` over the UI).
const CLASS_ATTR_RE = /(?:^|[\s/]+)class\s*=\s*(?:"[^"]*"|'[^']*'|[^\s/>]+)/gi;
const HTML_COMMENT_RE = /<!--[\s\S]*?-->/g;
// A CDATA section that survived the feed parser (a JSON Feed carrying XML, hand-written
// markup). HTML has no CDATA in the body: the browser turns the marker into a bogus comment
// that swallows everything up to the next `>`, so `<p><![CDATA[<b>x</b>]]></p>` rendered as an
// empty paragraph. Unwrapping keeps the text, and the passes below still vet its contents.
const CDATA_WRAPPER_RE = /<!\[CDATA\[([\s\S]*?)\]\]>/g;
// Same bound as `DANGEROUS_BLOCK_RE` below: an unclosed `<script` must not scan to the end of
// the body at every occurrence.
const STRIP_BLOCK_RE = /<(script|style|noscript|iframe|object|embed|svg|math)\b[^>]{0,4096}>[\s\S]*?<\/\1>/gi;
// Attribute values are matched with their quotes, so a legitimate `>` inside a title or a URL
// (`<a href="…?a>b">`) does not truncate the tag and spill the rest as text.
//
// The tag scan is deliberately hand-written rather than one regex. The regex alternated a
// quoted value with a bare one, which made the two overlap, and a tag that never closes
// (`<div a0="v0" a1="v1" …` — the shape a truncated feed body takes) then had exponentially
// many ways to split its attributes: 20 attributes took 84 ms, 24 took 1.4 s, 30 never
// returned. The reader called it on a body it had already stored, so a single such item froze
// the page. The scan below consumes one character at a time and never re-reads a position, so
// it is linear for any input; the attribute work stays in the passes further down, which are
// linear by construction.
//
// Sticky (`y`) so each token is matched in place instead of against a fresh `slice()` of the
// document: the scan runs over every byte of every rendered body, and the slicing cost ~12%
// of the whole `sanitizeHtml` call on ordinary articles.
const TAG_NAME_RE = /[a-zA-Z][a-zA-Z0-9:-]*/y;
// One attribute separator plus one name: `/` counts because browsers read `<img/onerror=…>`
// as a real handler, and leaving such a tag unprocessed would ship it through untouched.
// `<` is excluded from both the name and the bare value: it can never appear in either, and
// letting it through made `<div <div <div …` consume the rest of the document as one "name" —
// quadratic again, from the other side.
const ATTR_NAME_RE = /[\s/]+[^\s/>=<]+/y;
// The value may be empty (`id=`): a tag that ends that way is still a tag to the browser, and
// refusing to parse it left the whole tag — handlers included — unprocessed and passed through.
const ATTR_VALUE_RE = /\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>"'<][^\s><]*)?/y;
// A name glued straight onto the previous value's closing quote (`src="x"onerror=…`): the
// browser sees a second attribute, so the scan has to reach the end of the tag to drop it.
const GLUED_NAME_RE = /[a-zA-Z_:][-a-zA-Z0-9_:.]*/y;
// Char codes for the three delimiters the scan branches on, compared as numbers so the inner
// loop does not allocate a one-character string per position.
const CHAR_LT = 60;
const CHAR_GT = 62;
const CHAR_SLASH = 47;
// A tag that never closes within this distance is treated as text instead of being scanned to
// the end of the document. Real tags are far shorter; this keeps the failure path linear.
const MAX_TAG_SCAN = 16_384;

/**
 * Find the next `<name …>` start tag, at or after `from`.
 *
 * The scan is a small state machine: after `<` and a name it looks for either the closing
 * `>` (end of tag) or another attribute. A quoted value is skipped as a unit, so a `>` inside
 * one stays inside it. Every position is consumed once, so the whole pass is linear.
 *
 * @param {string} html
 * @param {number} from index to start looking at
 * @returns {{start: number, end: number, name: string, attrs: string, selfClose: string,
 *   suspect: boolean, gluedName: boolean}|null} `suspect` marks a tag whose markup only parses
 *   because a bare attribute value ran over a `<`, and `gluedName` one with an attribute name
 *   stuck to the previous value's closing quote. A browser reads both differently from this
 *   scan, so such a tag has to be dropped rather than rebuilt.
 */
function findStartTag(html, from) {
  let i = html.indexOf('<', from);
  while (i !== -1) {
    TAG_NAME_RE.lastIndex = i + 1;
    const nameMatch = TAG_NAME_RE.exec(html);
    if (!nameMatch || nameMatch.index !== i + 1) {
      i = html.indexOf('<', i + 1);
      continue;
    }
    let j = i + 1 + nameMatch[0].length;
    let attrStart = j;
    let suspect = false;
    // A name that began straight after a value's closing quote (`src="x"onerror=…`). The scan
    // knows this for certain, so the tag is flagged here instead of by re-parsing its attribute
    // text later — a pattern that looked for `="…"name=` also fired on ordinary values
    // (`href="…?a=1&b=2"`), which silently dropped perfectly good links.
    let gluedName = false;
    // Every iteration consumes at least one character (name or value), so this is linear.
    // A *name* must be preceded by whitespace or `/`; only a name glued to the previous value's
    // closing quote may start immediately at `j` (`src="x"onerror=…`), which the attribute
    // passes then catch. Anything else at `j` means this `<` was text (`<p>1 < 2`).
    let allowGluedName = false;
    for (;;) {
      // Whitespace and `/` are separators; the name regex below absorbs them.
      // Never closes (or runs absurdly long): treat this `<` as text and move on, so one
      // truncated tag cannot swallow the rest of the document.
      if (j >= html.length || j - i > MAX_TAG_SCAN) return null;
      const ch = html.charCodeAt(j);
      if (ch === CHAR_GT) {
        return {
          start: i, end: j + 1, name: nameMatch[0], attrs: html.slice(attrStart, j), selfClose: '', suspect, gluedName,
        };
      }
      // `/>` closes the tag: the slash is not an attribute separator here, and treating it as
      // one made `<img src="x"/>` (no space before the slash) fail to match at all, so the tag
      // was left unprocessed and kept its `loading`/`referrerpolicy` gaps.
      if (ch === CHAR_SLASH && html.charCodeAt(j + 1) === CHAR_GT) {
        // The slash is returned separately: it is markup, not an attribute, and leaving it in
        // the attribute text made the rebuilt tag end in `//>`.
        return {
          start: i, end: j + 2, name: nameMatch[0], attrs: html.slice(attrStart, j), selfClose: '/', suspect, gluedName,
        };
      }
      // A `<` inside an attribute run means the markup is broken. A browser ends a bare value
      // there, so the rest of this "tag" is really text to it; trusting the scan past that point
      // is what let a handler in a later attribute survive. The tag is still consumed to its
      // `>` (so the text in between cannot come back as markup) but flagged for removal.
      if (ch === CHAR_LT) {
        const close = html.indexOf('>', j);
        if (close === -1) return null;
        return {
          start: i, end: close + 1, name: nameMatch[0], attrs: html.slice(attrStart, close), selfClose: '', suspect: true, gluedName,
        };
      }
      ATTR_NAME_RE.lastIndex = j;
      const namePart = ATTR_NAME_RE.exec(html);
      if (!namePart || namePart.index !== j) {
        GLUED_NAME_RE.lastIndex = j;
        const glued = allowGluedName ? GLUED_NAME_RE.exec(html) : null;
        if (!glued || glued.index !== j) {
          // Attributes this scan cannot parse. A browser would still treat `<name …>` as a tag,
          // so passing it through raw is exactly the hole that lets a handler survive; the tag
          // is consumed to its `>` and dropped instead. If it never closes within the limit,
          // this `<` was text after all.
          const close = html.indexOf('>', j);
          if (close === -1 || close - i > MAX_TAG_SCAN) return null;
          return {
            start: i, end: close + 1, name: nameMatch[0], attrs: html.slice(attrStart, close), selfClose: '', suspect: true, gluedName,
          };
        }
        gluedName = true;
        j += glued[0].length;
      } else {
        j += namePart[0].length;
      }
      ATTR_VALUE_RE.lastIndex = j;
      const valuePart = ATTR_VALUE_RE.exec(html);
      // The value group always matches (it may be empty, `id=`), so the position only advances
      // past `=` and any value; `allowGluedName` then permits a name glued to its closing quote.
      if (valuePart && valuePart.index === j) j += valuePart[0].length;
      allowGluedName = true;
    }
  }
  return null;
}
// Excerpts never need more than a few KB of markup; cap the scan on pathological bodies.
const EXCERPT_SCAN_LIMIT = 20_000;
// Tag run for the plain-text excerpt: see `stripHtml`. Excluding `<` from the class is what
// keeps it linear — a run can never contain another candidate start, so a body with no `>` at
// all fails immediately at each `<` instead of rescanning the remainder.
const TAG_STRIP_RE = /<[^<>]*>/g;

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
    // Strip comments first, exactly like `sanitizeHtml`: `<scr<!-- -->ipt>` is a script tag to
    // the browser, and leaving the marker in made the excerpt read "scr ipt>alert(1)".
    .replace(HTML_COMMENT_RE, '')
    .replace(STRIP_BLOCK_RE, ' ')
    // `<[^>]+>` looks harmless but is quadratic on a body with no `>` at all: every `<`
    // rescans the whole remainder before failing. A truncated body of 100k `<div ` took
    // 514 ms here — on the worker's ingestion path, for an excerpt of 140 characters. The
    // bounded tag run below is linear and covers the same markup.
    .replace(TAG_STRIP_RE, ' ');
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

  let attrs = stripEventAttributes(rawAttrs)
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
  return rewriteStartTags(html, baseUrl);
}

/**
 * Rebuild every start tag in `html` with vetted attributes, leaving all other text alone.
 *
 * Walks tags one at a time so a tag this pass cannot parse is simply left as text rather than
 * re-scanning the rest of the document for it (which is what made the regex version
 * quadratic on input like `<div <div <div …`).
 */
function rewriteStartTags(html, baseUrl) {
  // Collected into an array and joined once: a body with hundreds of tags built the result with
  // a `+=` per tag, which is O(n²) in the number of tags for the intermediate copies.
  const parts = [];
  let cursor = 0;
  let tag = findStartTag(html, 0);
  while (tag) {
    parts.push(html.slice(cursor, tag.start));
    // A tag whose attributes cannot be parsed is dropped whole; anything else is rebuilt. The
    // self-closing slash is passed through so `<img …/>` stays valid markup.
    //
    // A tag with no attributes at all cannot carry anything dangerous, and most tags in an
    // article body are of that kind (`<p>`, `</div>`, `<li>`), so it is copied verbatim instead
    // of going through the attribute passes.
    if (tag.suspect || tag.gluedName) {
      // dropped
    } else if (!tag.attrs.trim()) {
      parts.push(html.slice(tag.start, tag.end));
    } else {
      parts.push(`<${tag.name}${sanitizeTagAttributes(tag.name, tag.attrs, baseUrl)}${tag.selfClose}>`);
    }
    cursor = tag.end;
    tag = findStartTag(html, cursor);
  }
  parts.push(html.slice(cursor));
  return parts.join('');
}
