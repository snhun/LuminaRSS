/**
 * Strict HTML sanitizer and plain-text excerpt utility for RSS article content.
 * Defends against XSS (script/svg/iframe/event handlers, slash-separated attributes,
 * unquoted & entity-encoded javascript: URLs) and CSS UI-spoofing (inline styles and
 * `class`, which would otherwise let a feed paint the reader's own chrome), while
 * operating strictly inside tag boundaries so code snippets in <pre>/<code> stay intact.
 *
 * Two invariants this file is built around, both of which used to be violated:
 *
 *  1. **A quoted attribute value is data, never markup.** Every attribute pass below runs on
 *     the tag with its quoted values masked out. Running the name-level passes on the raw
 *     text made `/online-banking` look like an `on*` handler and `title="part one"` lose its
 *     "one", so ordinary English in a title and every URL with an `on`-prefixed path segment
 *     were silently corrupted.
 *  2. **Nothing is passed through unexamined.** The previous version bounded its scans (for
 *     linearity) but then emitted the unparsed remainder verbatim, so a dangerous tag whose
 *     attribute run exceeded the bound survived the pass. The bound is still there; what it
 *     does now is *drop* the run it could not parse.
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
  // `<title>` is RCDATA and, in the "in body" insertion mode, is processed with the "in head"
  // rules: everything up to `</title>` (or end of input) becomes non-rendered text. A body whose
  // first token is `<title>` therefore puts that element in `<head>` and leaves `<body>` empty —
  // the reader adopts only the body's children, so the article rendered *nothing* while its
  // excerpt still read normally. Mid-body it silently swallowed the prose up to the next
  // `</title>`: `<p>a</p><title>x<p>b</p>` showed "a" only.
  'title',
  // `<map>` / `<area>` are the image-map pair, and they are a *navigation* path that is not an
  // `<a>`. Only `<a>` gets `target="_blank" rel="noopener noreferrer"` prepended and its own
  // `target`/`rel` stripped, and `<area>` is not in any forbidden list, so this survived intact:
  // `<map name="hero"><area shape="rect" coords="0,0,600,400" href="https://evil.test/phish"
  // target="_self" alt="x"></map><img usemap="#hero" src="/hero.jpg">` — one click on the image
  // region navigates the *reader's own tab* to the attacker's page, which is exactly what the
  // `target` policy above exists to prevent. `<area>` is a void element (nothing to vet inside)
  // and a `<map>` without areas renders nothing, so both go; `<img usemap>` alone is inert.
  'map', 'area',
]);

/**
 * The subset of `FORBIDDEN_TAGS` whose content is *text* rather than markup.
 *
 * Dropping just the tag is enough for `<svg>` or `<template>`: what is inside them is markup,
 * and the same walk vets it on the next iteration. For these, the content cannot be vetted at
 * all — a browser does not parse it — so it has to be removed together with the tag.
 */
const RAW_TEXT_TAGS = new Set([
  'script', 'style', 'noscript', 'plaintext', 'xmp', 'listing', 'noembed', 'noframes',
  // RCDATA, same family: the content is text, not markup, so it cannot be vetted and has to go
  // with the tag.
  'title',
]);
/**
 * Raw-text elements whose content is never readable prose.
 *
 * When one of these is *unclosed*, a browser runs it to the end of the document and displays
 * nothing of it, so the sanitizer does the same — the alternative is leaking the script source
 * into the article as visible text. The rest of the family (`<xmp>`, `<listing>`, …) is dropped
 * tag-only so a truncated body keeps the prose that follows it.
 */
const CODE_RAW_TEXT_TAGS = new Set(['script', 'style', 'noscript']);
/**
 * Forbidden elements whose content a browser never renders, although it *is* parsed as markup.
 *
 * `<template>` is the only one: its children live in a document fragment that is not displayed.
 * Dropping the tag alone left the text behind, so the excerpt read "a hidden" for
 * `<p>a</p><template>hidden</template>` and the article body showed the template's contents —
 * which the reader's DOM scrubber, removing the element and its subtree, then deleted. The two
 * layers have to agree, so the content goes with the tag here as well.
 */
const UNRENDERED_CONTENT_TAGS = new Set(['template']);

/**
 * Elements whose rendering puts a break (or a block boundary) between words.
 *
 * `stripHtml`/`makeExcerpt` flatten markup to text, and flattening needs to know where a browser
 * would have shown whitespace. A block element — `<p>`, `<li>`, `<div>`, a table cell, a heading,
 * `<br>` — starts or ends a line, so the words on either side must stay separate or "one<br>two"
 * reads as "onetwo". An *inline* element (`<b>`, `<em>`, `<span>`, `<sub>`, `<sup>`, `<a>`,
 * `<ruby>`, `<wbr>`) produces no whitespace at all, so inserting one there invents a word boundary
 * the reader never sees — see the `plainText` branch in `transformTags`.
 *
 * Membership is deliberately broad on the block side: a tag that is really inline but listed here
 * only costs an extra space in an excerpt, while the reverse would glue two words together. The
 * inline list is the one that has to be exact, and it is the set of tags that actually appear
 * *inside* words in feed HTML.
 */
const BLOCK_LEVEL_TAGS = new Set([
  'address', 'article', 'aside', 'blockquote', 'br', 'caption', 'center', 'col', 'colgroup',
  'dd', 'details', 'dialog', 'dir', 'div', 'dl', 'dt', 'fieldset', 'figcaption', 'figure',
  'footer', 'form', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'header', 'hgroup', 'hr', 'li',
  'main', 'menu', 'nav', 'ol', 'p', 'pre', 'section', 'summary', 'table', 'tbody', 'td',
  'tfoot', 'th', 'thead', 'tr', 'ul',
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
  // `id` and `name` are *global* names, and article HTML is mounted into the reader's own
  // document. The reader's dialogs are labelled by IDREF (`aria-labelledby="#feedModalTitle"`,
  // `#filterModalTitle`, `#settingsModalTitle`) and those elements sit *after* `<main>` in tree
  // order, so a feed-supplied `<div id="feedModalTitle">…</div>` wins the IDREF and renames the
  // dialog for screen-reader users; any other duplicate id clobbers whatever `getElementById`
  // was going to find. DOMPurify strips both by default for the same reason. The cost is real
  // and accepted: `href="#section"` links inside an article no longer jump, because the target
  // id is gone (the link itself is kept).
  'id', 'name',
]);

// The scanner reads an attribute name as `[^\s/>=<"']+`, so a name is complete exactly when the
// next character cannot continue one. Every name-level strip below carries that assertion.
//
// Five of them did not, and because the `=` with its value is *optional* (`class` on its own is a
// real attribute shape), `class` matched the first five characters of `classonclick="alert(1)"`
// and the strip left the rest behind as a **live handler**: `<div onclick="alert(1)">x</div>`,
// written into the output by the sanitizer itself. That is not a shape the DOM layer can undo —
// the string the reader stores already contains the handler. Six payloads reproduced, one per
// strip (classonclick, classonerror, targetonclick, decodingonerror, referrerpolicyonload,
// relonmouseover), and the same missing assertion truncated ordinary names: `<div classy="a">`
// came out as `<div y="a">`, `classification` as `ification`, `classic` as `ic`.
//
// `UNSAFE_ATTR_RE` already carried a lookahead for this; the shared constant replaces it so the
// two spellings cannot drift. It is deliberately the scanner's *whole* name-terminator set rather
// than only whitespace and `=`: `"`, `'` and `<` cannot occur in masked text, so accepting them
// costs nothing and lets the rule read as "the name ends here" instead of "a value starts here".
const ATTR_NAME_END = `(?=[ \\t\\n\\r\\f/>=<"']|$)`;
const ATTR_GAP = '[ \t\n\r\f]*';
// One attribute value as the scanner hands it over: `=` plus a placeholder, or `=` alone when the
// value is empty (`style=`). Nothing else can appear here, because `findTag` masks every value —
// quoted or bare — before any of these passes runs.
const ATTR_VALUE_MASKED = `(?:${ATTR_GAP}=(?:${ATTR_GAP}\\u0000\\d+\\u0000)?)?`;

// Event handlers, with the details the plain `on\w+="…"` form misses:
//   * the value may be empty (`onload=`), and leaving that attribute in rebuilds the tag with a
//     handler slot a later pass would have to trust — so the empty form is stripped too;
//   * a `/` may appear inside the value (`onload=//evil/x`); only `>` ends a tag;
//   * a bare value ends at whitespace, `/`, `>` or `<`.
//
// The `=` and its value are optional: `onload` with no value at all is still an attribute to the
// browser (an empty handler), and requiring the `=` left `onload formaction=…` completely
// untouched — the handler survived on a rebuilt tag.
const EVENT_ATTR_RE = new RegExp(
  `(?:^|[\\s/])on[a-z0-9_-]+${ATTR_NAME_END}${ATTR_VALUE_MASKED}`,
  'gi'
);
// `class` is dropped from feed markup: article HTML must not reach into the reader's own
// class namespace (a feed could otherwise paint `.modal-backdrop` or `.toast` over the UI).
const CLASS_ATTR_RE = new RegExp(`(?:^|[\\s/])class${ATTR_NAME_END}${ATTR_VALUE_MASKED}`, 'gi');
// Value is optional so valueless boolean attributes such as <video autoplay> are dropped too.
//
// An empty value is a real shape: `<div style=>` ends the attribute's value after zero characters,
// and a pattern that matched the *name* alone left the `=` behind as an orphan on the rebuilt tag
// — `<div =>`, which is not a fixed point of this module's own scanner (to the scanner `=` there
// is an attribute name, so a second pass drops the whole element, content and all). Consuming the
// `=` and its empty value leaves an empty attribute run, so the rebuilt tag is `<div>`: a fixed
// point, because the next pass sees a tag with no attributes and copies it out verbatim. Pinned
// for all ten names in the set above, with `=` and with `= ` — 20 shapes.
const UNSAFE_ATTR_RE = new RegExp(
  `(?:^|[\\s/])(?:${[...UNSAFE_ATTRIBUTES].join('|')})${ATTR_NAME_END}${ATTR_VALUE_MASKED}`,
  'gi'
);

// Name-level strips applied to a rebuilt `<a>`/`<img>`: the reader owns `target`/`rel` (its link
// policy sets both) and fixes `decoding`/`referrerpolicy` on every image, so a feed's versions of
// them are removed rather than merged with ours.
const NAME_LEVEL_STRIPS = ['class', 'target', 'rel', 'referrerpolicy', 'decoding'];
const TARGET_ATTR_RE = new RegExp(`(?:^|[\\s/])target${ATTR_NAME_END}${ATTR_VALUE_MASKED}`, 'gi');
const REL_ATTR_RE = new RegExp(`(?:^|[\\s/])rel${ATTR_NAME_END}${ATTR_VALUE_MASKED}`, 'gi');
const REFERRERPOLICY_ATTR_RE = new RegExp(
  `(?:^|[\\s/])referrerpolicy${ATTR_NAME_END}${ATTR_VALUE_MASKED}`, 'gi'
);
const DECODING_ATTR_RE = new RegExp(`(?:^|[\\s/])decoding${ATTR_NAME_END}${ATTR_VALUE_MASKED}`, 'gi');

// A name that *begins* with a stripped name and continues with a handler name — `classonclick`,
// `decodingonerror` — is dropped whole.
//
// A browser reads it as one inert attribute, so nothing a reader can see is lost by removing it.
// The reason to remove it anyway is what the stored string would then contain: `…onclick="…"` is
// exactly the shape a text-level consumer re-reads as a live handler, and this module's own
// previous version did precisely that (it matched `class` and left `onclick=` behind). "Inert in
// this browser" is not a strong enough guarantee for text that outlives the browser. The
// alternative — an allowlist of attribute names — would also drop `classy`, `classification` and
// `classic`, which are ordinary names a feed may legitimately use, so the rule is narrowed to
// this one glued shape.
const GLUED_HANDLER_ATTR_RE = new RegExp(
  `(?:^|[\\s/])(?:${[...NAME_LEVEL_STRIPS, ...UNSAFE_ATTRIBUTES].join('|')})`
    + `(?=on[a-z0-9_-])[^\\s/>=<"']*${ATTR_VALUE_MASKED}`,
  'gi'
);

// Placeholder wrapper for a masked attribute value: `\u0000<index>\u0000`. Control characters
// cannot occur in the markup we scan (`sanitizeHtml` maps every NUL in the input to U+FFFD first),
// so a placeholder can never be confused with feed text. Same trick as `maskCdata` in the parser,
// and for the same reason — it keeps a later pass blind to what it must not touch.
const MASKED_VALUE_RE = /\u0000(\d+)\u0000/g;
/** Character codes the tag scan branches on, compared as numbers to avoid per-position strings. */
const CHAR_LT = 60;
const CHAR_GT = 62;
const CHAR_SLASH = 47;
const CHAR_BANG = 33;
const CHAR_QUESTION = 63;
const CHAR_DQUOTE = 34;
const CHAR_SQUOTE = 39;
/**
 * How far the tag scan may run before it gives up on a tag.
 *
 * The bound exists so a truncated body (`<div a0="v0" a1="v1" …` and no `>`) cannot be
 * scanned to the end of the document at every `<`. It must be large enough for real markup,
 * though: a legitimate inline image is a *single* tag whose `src` is a base64 data URI, and
 * those run to hundreds of kilobytes. At 16 KB this dropped every inline image above ~12 KB
 * of payload — a regression the pre-existing tests did not catch, because they only exercise
 * data URIs of a few KB. 1 MB covers any realistic inline image (and the 150 KB body cap)
 * while still bounding the pathological case.
 */
const MAX_TAG_SCAN = 1_048_576;

/**
 * Unwrap XML CDATA so its contents are evaluated as the markup they claim to be instead of
 * being turned into a bogus comment by the browser.
 *
 * Written as a cursor scan rather than `/<!\[CDATA\[([\s\S]*?)\]\]>/g`: a lazy-star pattern
 * restarts at every unterminated marker and scans to the end of the document each time, which
 * is quadratic — 64 KB of `<![CDATA[` took 138 ms and 5 MB (the feed ceiling) extrapolates to
 * minutes of blocked worker. `indexOf` from an advancing position is linear for any input.
 * An unterminated marker is dropped and its tail kept as text: the browser would otherwise
 * swallow everything up to the next `>` as a comment and lose the article body.
 */
function unwrapCdataLinear(text) {
  if (!text.includes('<![CDATA[')) return text;
  const parts = [];
  let i = 0;
  for (;;) {
    const start = text.indexOf('<![CDATA[', i);
    if (start === -1) {
      parts.push(text.slice(i));
      return parts.join('');
    }
    const end = text.indexOf(']]>', start + 9);
    parts.push(text.slice(i, start));
    if (end === -1) {
      parts.push(text.slice(start + 9));
      return parts.join('');
    }
    parts.push(text.slice(start + 9, end));
    i = end + 3;
  }
}

/**
 * Remove HTML comments, linearly.
 *
 * Same quadratic hazard as `unwrapCdataLinear`, and this one is on the ingestion path:
 * `makeExcerpt` runs it on uncapped parser output, and 190 KB of `<!--` cost 1.3 s. An
 * unterminated comment keeps its text (minus the marker) instead of eating the document,
 * because a browser would treat everything after it as one comment and drop the body.
 */
function stripCommentsLinear(text) {
  if (!text.includes('<!--')) return text;
  const parts = [];
  let i = 0;
  for (;;) {
    const start = text.indexOf('<!--', i);
    if (start === -1) {
      parts.push(text.slice(i));
      return parts.join('');
    }
    const end = text.indexOf('-->', start + 4);
    parts.push(text.slice(i, start));
    if (end === -1) {
      parts.push(text.slice(start + 4));
      return parts.join('');
    }
    i = end + 3;
  }
}

/**
 * End of a raw-text element's content: the position just past its closing tag, or `null` when
 * the document has none.
 *
 * `null` matters. A truncated download is exactly the case where the close tag is missing, and
 * treating "no close tag" as "runs to EOF" threw away the rest of the article — the same
 * swallow-the-page failure the raw-text family was removed for, just from the other side. With
 * `null` the caller drops only the tag and re-scans the tail, which is safe because the tail is
 * sanitised like any other markup and the tag that made it raw text is gone.
 */
const RAW_TEXT_END_RES = new Map();
/**
 * Longest attribute run a raw-text end tag may carry before the scan stops considering it.
 *
 * The scan has to be bounded to stay linear (see `findRawTextEnd`), and this is the bound. It is
 * generous for the shape it must still recognise — `</script data-x="1">` is 20 characters — and
 * an end tag whose attribute run is longer than this is not something a real feed ships.
 */
const RAW_TEXT_END_ATTR_MAX = 256;

/**
 * Per-document memo of "no closing tag for <name> exists at or after this position".
 *
 * A miss inside `findRawTextEnd` / `skipElementSubtree` scans to EOF. That is fine once, but
 * an unclosed `<template>` or `<xmp>` made *every* occurrence pay another full scan: 50k of
 * them cost 30 s in `sanitizeHtml`, and `makeExcerpt` runs on feed content that can reach the
 * 5 MB ceiling (so the service worker would hang for minutes). The scan only ever moves
 * forward, so a miss recorded at P makes every later `from >= P` a miss too — that turns the
 * pathological case linear.
 *
 * Scoped to one document on purpose: a module-level cache would carry positions from the
 * previous article into the next one and answer "no close tag" for a different string.
 */
function createScanMemo() {
  return { rawTextMiss: new Map(), subtreeMiss: new Map() };
}

function findRawTextEnd(html, name, from, memo) {
  const missAt = memo.rawTextMiss.get(name);
  if (missAt !== undefined && from >= missAt) return null;
  let re = RAW_TEXT_END_RES.get(name);
  if (!re) {
    // `[\s/]` after the name, not just whitespace: a browser ends the element at `</script/>`
    // too, and requiring whitespace made a *closed* script look unclosed — CODE_RAW_TEXT_TAGS
    // then dropped the entire rest of the article (`<p>a</p><script>x</script/><p>later</p>`
    // rendered as "a" only), while the `<xmp>` variant leaked `x</xmp/>` into the body.
    //
    // The attribute run is *bounded*, and that bound is a linearity requirement rather than a
    // nicety. `[^>]*` scans to the end of the document looking for a `>` that an unterminated
    // `</script ` does not have, and the regex engine restarts that scan at every subsequent
    // `</script ` — so an unclosed raw-text element followed by N of them cost O(N²). Measured on
    // `'<script>' + '</script '.repeat(n)`: 18 KB took 10 ms, 72 KB 159 ms, 288 KB 2.6 s, which
    // extrapolates to 850 s at the 5 MB feed ceiling. It is reachable: `makeExcerpt`'s 20 000-char
    // window cannot cut this shape (there is no `>` after the start tag for `excerptWindow` to
    // align on, so it returns ''), and its "the window held no visible text" fallback then hands
    // the whole body to `stripHtml`. The worker path calls `makeExcerpt` on *uncapped* parser
    // output, so nothing else bounded it either.
    //
    // 256 characters is far more than a real end tag's attributes need (`</script data-x="1">`),
    // and it is what makes the scan linear: each candidate now fails in constant time.
    re = new RegExp(`</${name}(?:[\\s/][^>]{0,${RAW_TEXT_END_ATTR_MAX}})?>`, 'gi');
    RAW_TEXT_END_RES.set(name, re);
  }
  re.lastIndex = from;
  const match = re.exec(html);
  if (!match) {
    memo.rawTextMiss.set(name, from);
    return null;
  }
  return match.index + match[0].length;
}

/**
 * Position just past the matching close tag of an element whose content is markup, with nesting
 * counted. Falls back to `from` when there is no close tag, so the caller drops only the tag and
 * lets the walk continue — the content is sanitised either way.
 */
function skipElementSubtree(html, name, from, memo) {
  const missAt = memo.subtreeMiss.get(name);
  if (missAt !== undefined && from >= missAt) return from;
  const token = name.toLowerCase();
  let depth = 1;
  let i = from;
  for (;;) {
    const lt = html.indexOf('<', i);
    if (lt === -1) break;
    // Read one whole tag with the same quote-aware rule the main scanner uses. Every tag is
    // consumed, not just the ones that name this element: advancing one character past a
    // non-matching tag left the `<` inside its *attribute value* visible to the next probe, so
    // `<template><p title="</template>">x</p></template>` ended the skip at the `</template>` in
    // the title and the hidden tail was re-scanned as markup — the hidden content `x` was
    // rendered, with a stray `">` and `</p>` in front of it. (No script survived; the tail is
    // still sanitised. The damage was leaked content and a body that disagreed with its excerpt.)
    let j = lt + 1;
    let closing = false;
    if (html.charCodeAt(j) === CHAR_SLASH) {
      closing = true;
      j += 1;
    }
    const nameStart = j;
    while (j < html.length) {
      const code = html.charCodeAt(j);
      if (isSpaceCode(code) || code === CHAR_GT || code === CHAR_SLASH) break;
      j += 1;
    }
    const found = html.slice(nameStart, j).toLowerCase();
    // Skip this tag's attribute run, honouring quotes, to its `>`.
    let k = j;
    while (k < html.length) {
      const code = html.charCodeAt(k);
      if (code === CHAR_GT) break;
      if (code === CHAR_DQUOTE || code === CHAR_SQUOTE) {
        const closeQuote = html.indexOf(html[k], k + 1);
        if (closeQuote === -1) {
          k = html.length;
          break;
        }
        k = closeQuote + 1;
        continue;
      }
      k += 1;
    }
    if (k >= html.length) break;
    i = k + 1;
    if (found !== token) continue;
    depth += closing ? -1 : 1;
    if (depth === 0) return k + 1;
  }
  memo.subtreeMiss.set(name, from);
  return from;
}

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
const ATTR_NAME_RE = /[\s/]+[^\s/>=<"']+/y;
// The value may be empty (`id=`): a tag that ends that way is still a tag to the browser, and
// refusing to parse it left the whole tag — handlers included — unprocessed and passed through.
const ATTR_VALUE_RE = /\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>"'<][^\s><"']*)?/y;
// A name glued straight onto the previous value's closing quote (`src="x"onerror=…`): the
// browser sees a second attribute, so the scan has to reach the end of the tag to drop it.
const GLUED_NAME_RE = /[a-zA-Z_:][-a-zA-Z0-9_:.]*/y;

/** True for the ASCII whitespace an end tag may carry before its `>`. */
function isSpaceCode(code) {
  return code === 32 || code === 9 || code === 10 || code === 13 || code === 12;
}

/**
 * Index of the `>` that closes the tag starting at `from`, honouring quoted values, or `-1` when
 * the tag never closes within `MAX_TAG_SCAN`.
 *
 * Quote handling is what keeps a `>` *inside* an attribute value from being read as the end of the
 * tag: `</div a="x>y">` is one construct to a browser, and stopping at the first `>` would leave
 * `y">` behind as text the browser never had. The bound keeps an unclosed `</div a="…` from
 * scanning to the end of the document at every `<`.
 */
function findTagClose(html, from) {
  const limit = Math.min(html.length, from + MAX_TAG_SCAN);
  for (let k = from; k < limit; k += 1) {
    const code = html.charCodeAt(k);
    if (code === CHAR_GT) return k;
    if (code === CHAR_DQUOTE || code === CHAR_SQUOTE) {
      const closeQuote = html.indexOf(html[k], k + 1);
      if (closeQuote === -1) return -1;
      k = closeQuote;
    }
  }
  return -1;
}

/**
 * Find the next tag at or after `from`.
 *
 * The start-tag scan is a small state machine: after `<` and a name it looks for either the
 * closing `>` (end of tag) or another attribute. A quoted value is skipped as a unit, so a `>`
 * inside one stays inside it. Every position is consumed once, so the whole pass is linear.
 *
 * @param {string} html
 * @param {number} from index to start looking at
 * @returns {{kind: 'start'|'end'|'drop'|'bail', start: number, end?: number, name?: string,
 *   attrs?: string, selfClose?: string, suspect?: boolean, gluedName?: boolean}|null}
 *   `drop` is a declaration (`<!doctype …>`, `<?xml …>`) or an end tag this scan cannot read
 *   (`</>`, `<//>`, `</ div>`, `</div class="x">`), neither of which belongs in article markup.
 *   `bail` marks a start tag whose attribute run exceeded `MAX_TAG_SCAN`; the caller drops the
 *   run rather than emitting it unexamined. `suspect` marks a tag whose markup only parses
 *   because a bare attribute value ran over a `<`, and `gluedName` one with an attribute name
 *   stuck to the previous value's closing quote — a browser reads both differently from this
 *   scan, so such a tag has to be dropped rather than rebuilt.
 */
function findTag(html, from) {
  let i = html.indexOf('<', from);
  while (i !== -1) {
    if (i + 1 >= html.length) return null;
    const next = html.charCodeAt(i + 1);
    if (next === CHAR_BANG || next === CHAR_QUESTION) {
      // A declaration or processing instruction. It is never article content, and the browser
      // ignores it too, so it is consumed and dropped.
      const close = html.indexOf('>', i);
      if (close === -1) return null;
      return { kind: 'drop', start: i, end: close + 1 };
    }
    if (next === CHAR_SLASH) {
      // A closing tag: only its name matters, and only to decide whether it belongs to a
      // forbidden element (a stray `</svg>` would otherwise survive as literal text).
      TAG_NAME_RE.lastIndex = i + 2;
      const endName = TAG_NAME_RE.exec(html);
      if (endName && endName.index === i + 2) {
        let j = i + 2 + endName[0].length;
        while (j < html.length && isSpaceCode(html.charCodeAt(j))) j += 1;
        if (j < html.length && html.charCodeAt(j) === CHAR_GT) {
          return { kind: 'end', start: i, end: j + 1, name: endName[0] };
        }
      }
      // An end tag this scan cannot read: `</>`, `<//>`, `</ div>`, or one carrying attributes
      // (`</div class="x">`). It is **consumed here**, not skipped past.
      //
      // The old branch advanced to the *next* `<` and continued, while `transformTags` had already
      // emitted `html.slice(cursor, tag.start)` for the `<` being rejected — so the text between
      // the two positions was never covered by any slice and simply vanished. Measured:
      // `<p>a</p></>tail` → `<p>a</p>`, `</>x` → `''`, `</>hello world` → `''` through
      // `makeExcerpt` (so a truncated body stored an empty excerpt), and `<p>a</p></div class="x">
      // tail` → `<p>a</p>`. A browser treats every one of these as a parse error that emits no
      // token and leaves the following text alone, so dropping the construct and resuming after it
      // is the faithful reading: `<p>a</p></>tail` → `<p>a</p>tail`.
      //
      // An end tag with attributes is also *not* copied out verbatim, which is what the old
      // shortcut in `transformTags` did: `</div onclick="alert(1)">` came back byte for byte, so a
      // handler sat in the stored text. A browser silently discards attributes on an end tag, so
      // there is nothing to preserve and the file's second invariant ("nothing passes unexamined")
      // says drop it. Both shapes fall into this one branch.
      //
      // The quote-aware close makes `</div a="x>y">` one construct; a quote that never closes is
      // discarded to EOF, exactly as the tokenizer does. That also keeps the scan linear: a body
      // of nothing but `</a ` (no `>` at all) pays for one scan, not one per `<` — the shape that
      // made the old `<[^>]+>` quadratic.
      const close = findTagClose(html, i + 1);
      return { kind: 'drop', start: i, end: close === -1 ? html.length : close + 1 };
    }

    TAG_NAME_RE.lastIndex = i + 1;
    const nameMatch = TAG_NAME_RE.exec(html);
    if (!nameMatch || nameMatch.index !== i + 1) {
      i = html.indexOf('<', i + 1);
      continue;
    }
    let j = i + 1 + nameMatch[0].length;
    const attrStart = j;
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
      // Never closes, or runs absurdly long: the run is unparseable. It is reported as `bail`
      // so the caller can drop it — a browser would still read it as a tag, so passing it
      // through raw is the one option that is not allowed.
      if (j >= html.length || j - i > MAX_TAG_SCAN) return { kind: 'bail', start: i };
      const ch = html.charCodeAt(j);
      if (ch === CHAR_GT) {
        return {
          kind: 'start',
          start: i,
          end: j + 1,
          name: nameMatch[0],
          attrs: html.slice(attrStart, j),
          selfClose: '',
          suspect,
          gluedName,
        };
      }
      // `/>` closes the tag: the slash is not an attribute separator here, and treating it as
      // one made `<img src="x"/>` (no space before the slash) fail to match at all, so the tag
      // was left unprocessed and kept its `loading`/`referrerpolicy` gaps.
      if (ch === CHAR_SLASH && html.charCodeAt(j + 1) === CHAR_GT) {
        // The slash is returned separately: it is markup, not an attribute, and leaving it in
        // the attribute text made the rebuilt tag end in `//>`.
        return {
          kind: 'start',
          start: i,
          end: j + 2,
          name: nameMatch[0],
          attrs: html.slice(attrStart, j),
          selfClose: '/',
          suspect,
          gluedName,
        };
      }
      // Trailing whitespace before the close (`<br />`, `<img a="1" />`, `<p a="1" >`) still
      // closes the tag.
      //
      // `ATTR_NAME_RE` consumes the whole `[\s/]+` run and then *requires* a name character, so
      // a space before `>`/`/>` is neither a name nor a close: the scan fell through to the
      // "unparseable attributes" branch below, which returns the tag flagged `suspect`, and
      // `transformTags` then deleted it whole. That silently removed every self-closing tag
      // WordPress and most CMSs emit — `<img … />` vanished from the article, `<br />` was
      // dropped and its two neighbouring lines of prose ran together ("Line oneLine two"), and
      // `<p class="lead" >` lost the element while its `</p>` stayed behind as visible text.
      // The excerpt is computed in plain-text mode, where a suspect tag still contributes a
      // space, so the list preview looked fine and the damage only showed on opening the item.
      //
      // Skipped here (rather than letting `ATTR_NAME_RE` match) so the whitespace run is not
      // mistaken for a name separator with an empty name: the tag closes, and the attributes
      // are the text up to where the whitespace starts.
      if (isSpaceCode(ch)) {
        let k = j;
        while (k < html.length && isSpaceCode(html.charCodeAt(k))) k += 1;
        const slashClose = html.charCodeAt(k) === CHAR_SLASH && html.charCodeAt(k + 1) === CHAR_GT;
        if (html.charCodeAt(k) === CHAR_GT || slashClose) {
          return {
            kind: 'start',
            start: i,
            end: slashClose ? k + 2 : k + 1,
            name: nameMatch[0],
            attrs: html.slice(attrStart, j),
            selfClose: slashClose ? '/' : '',
            suspect,
            gluedName,
          };
        }
      }
      // A `<` inside an attribute run means the markup is broken. A browser ends a bare value
      // there, so the rest of this "tag" is really text to it; trusting the scan past that point
      // is what let a handler in a later attribute survive. The tag is still consumed to its
      // `>` (so the text in between cannot come back as markup) but flagged for removal.
      //
      // Deliberately NOT stopped at the `<`: `<pre>a<b</pre>` really is one tag to a browser
      // (the `</pre>` becomes an attribute of `<b`, so the pre never closes). Emitting the
      // `</pre>` here would render markup the browser would not have, which is the more
      // dangerous direction for a sanitizer.
      if (ch === CHAR_LT) {
        const close = html.indexOf('>', j);
        if (close === -1) return null;
        return {
          kind: 'start',
          start: i,
          end: close + 1,
          name: nameMatch[0],
          attrs: html.slice(attrStart, close),
          selfClose: '',
          suspect: true,
          gluedName,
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
          // is consumed to its `>` and dropped instead. If it never closes, this `<` was text.
          const close = html.indexOf('>', j);
          if (close === -1 || close - i > MAX_TAG_SCAN) return { kind: 'bail', start: i };
          return {
            kind: 'start',
            start: i,
            end: close + 1,
            name: nameMatch[0],
            attrs: html.slice(attrStart, close),
            selfClose: '',
            suspect: true,
            gluedName,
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

/**
 * Walk every tag once, dropping forbidden elements and rebuilding the rest.
 *
 * One walk serves both jobs: `plainText` turns kept tags into a space (the excerpt path) while
 * the default rebuilds them with vetted attributes (the rendering path). Sharing it is what
 * keeps the two lists of "what is dangerous" from drifting — `stripHtml` used to carry its own
 * nine-tag copy of `FORBIDDEN_TAGS`, and it had already fallen behind.
 *
 * @param {string} html comment- and CDATA-free markup
 * @param {string} baseUrl resolves relative URLs; ignored in `plainText` mode
 * @param {boolean} plainText emit words only
 */
function transformTags(html, baseUrl, plainText) {
  // Collected into an array and joined once: a body with hundreds of tags built the result with
  // a `+=` per tag, which is O(n²) in the number of tags for the intermediate copies.
  const parts = [];
  // Per-document memo so an unclosed raw-text/unrendered tag cannot rescan the tail every time.
  const memo = createScanMemo();
  // Per-name stack of "this start tag was dropped as unreadable", so the end tag that closes it can
  // be dropped too instead of being emitted on its own.
  //
  // A *stack*, not a count, because a kept same-name tag can sit inside a dropped one and its end
  // tag comes first. `<div a= b="c">text<div>ok</div>` drops the first `<div>`, keeps the second,
  // and must keep the `</div>` that closes the *second* — a bare "one dropped `<div>` is
  // outstanding, so eat the next `</div>`" rule ate it and emitted `<div>ok` instead. Pushing a
  // flag for every start tag and popping on every end tag keeps the two in step, so only the end
  // tag that really pairs with a dropped start disappears.
  //
  // Nothing here can swallow article prose: the decision is per end tag, the walk still visits
  // every content position, and a name that never had a dropped start never pushes a flag.
  const openStarts = new Map();
  const pushStart = (tagName, dropped) => {
    const stack = openStarts.get(tagName);
    if (stack) stack.push(dropped);
    else openStarts.set(tagName, [dropped]);
  };
  let cursor = 0;
  let tag = findTag(html, 0);
  while (tag) {
    parts.push(html.slice(cursor, tag.start));

    if (tag.kind === 'bail') {
      // The run could not be parsed and a browser would still read it as a tag. Drop it whole,
      // then resume after the next `>` (or drop the remainder when there is none) so the text
      // that follows cannot be re-read as markup.
      const close = html.indexOf('>', tag.start);
      cursor = close === -1 ? html.length : close + 1;
      tag = findTag(html, cursor);
      continue;
    }

    const name = (tag.name || '').toLowerCase();
    const forbidden = FORBIDDEN_TAGS.has(name);

    if (forbidden && tag.kind === 'start' && RAW_TEXT_TAGS.has(name)) {
      // Raw-text content cannot be vetted attribute by attribute because a browser does not
      // parse it as markup at all, so a *closed* one goes with its content. An unclosed one
      // (`<plaintext>` never has a close tag; a truncated body has none either) only loses the
      // tag: the tail is then walked as ordinary markup and sanitised normally, which is both
      // safe and what keeps a truncated body from losing the prose after it — except for the
      // code-carrying members, whose tail a browser would not display anyway.
      const rawEnd = findRawTextEnd(html, name, tag.end, memo);
      cursor = rawEnd === null
        ? (CODE_RAW_TEXT_TAGS.has(name) ? html.length : tag.end)
        : rawEnd;
      tag = findTag(html, cursor);
      continue;
    }

    if (forbidden && tag.kind === 'start' && UNRENDERED_CONTENT_TAGS.has(name)) {
      // Parsed as markup but never displayed: drop the subtree so both layers agree.
      cursor = skipElementSubtree(html, name, tag.end, memo);
      tag = findTag(html, cursor);
      continue;
    }

    if (forbidden || tag.kind === 'drop') {
      cursor = tag.end;
      tag = findTag(html, cursor);
      continue;
    }

    if (plainText) {
      // Only *block-level* tags become a word separator, because only they produce whitespace
      // when a browser renders them.
      //
      // Turning every kept tag into a space made "one<br>two" read as "one two" (correct) but also
      // split words that an inline tag merely decorated: `<p>Un<b>believ</b>able</p>` became
      // "Un believ able", `<p>H<sub>2</sub>O</p>` became "H 2 O", `1<sup>st</sup>` became
      // "1 st", and `<strong>` inside Chinese prose inserted a space the browser never showed.
      // The excerpt is not decoration: the reader renders it as the card body, and the filter
      // builds its search haystack from it (`${title}\n${excerpt}\n${author}`), so a user typing
      // the word they can see on screen got no results. Inline elements must contribute nothing.
      //
      // A void block element (`<br>`, `<hr>`) still separates, and an end tag separates only when
      // it closes a block: `</p>` ends a paragraph, `</b>` ends a bold run inside one.
      parts.push(BLOCK_LEVEL_TAGS.has(name) ? ' ' : '');
    } else if (tag.suspect || tag.gluedName) {
      // dropped: a browser reads this tag's attributes differently from the scan. Checked
      // *before* the "no attributes" shortcut below: a suspect tag can end up with an empty
      // attribute run (`<div a<b>` ends at the `<`), and the shortcut used to copy it out
      // verbatim, defeating the whole point of flagging it.
      //
      // The paired end tag goes with it. Dropping only the start left `</div>` in the output with
      // nothing to close, so a body of `<div a= b="c">TEXT</div>` was stored as `TEXT</div>`.
      // The content between the tags is not touched — the walk continues from the start tag as
      // before, and only the end tag at the matched position is consumed.
      if (tag.kind === 'start' && !tag.selfClose) pushStart(name, true);
    } else if (tag.kind === 'end') {
      const stack = openStarts.get(name);
      if (stack && stack.pop() === true) {
        // This end tag closes a start tag that was dropped, so it goes too.
        cursor = tag.end;
        tag = findTag(html, cursor);
        continue;
      }
      // Re-emitted from the parsed name, never from the source slice.
      //
      // A browser discards whatever follows the name in an end tag, so `</div >` and `</div>`
      // build the same node; copying the slice through would keep feed-controlled bytes in stored
      // text for no benefit. `findTag` only ever reports `end` for a name followed by whitespace
      // and `>`, so the output is exactly `</name>` — and an end tag carrying attributes never
      // reaches here at all (it is `drop`, see `findTag`).
      parts.push(`</${tag.name}>`);
    } else if (!tag.attrs || !tag.attrs.trim()) {
      // A self-closing tag opens nothing, so it must not push: a later `</div>` would pop this
      // entry instead of the one it actually closes, and the dropped/kept decision would land on
      // the wrong pair. `<div/>text</div>` used to come out as `<div/>text` — the `</div>` was
      // eaten by a start tag that never had an end tag.
      if (!tag.selfClose) pushStart(name, false);
      // A tag with no attributes at all cannot carry anything dangerous, and most tags in an
      // article body are of that kind (`<p>`, `<li>`), so it is copied verbatim instead of going
      // through the attribute passes. The self-closing slash rides along.
      parts.push(html.slice(tag.start, tag.end));
    } else {
      // Same rule as the two branches above, and it was missing here: a kept start tag *with*
      // attributes never pushed, so every `</name>` after one popped a flag belonging to an
      // earlier tag. `<div a= b="c"><div class="k">i</div>` pushed `true` for the dropped outer
      // `<div>`, nothing for the kept inner one, and the single `</div>` popped `true` and was
      // eaten — leaving `<div>i`, an unclosed element that HEAD (which dropped only the start tag)
      // did not produce.
      if (!tag.selfClose) pushStart(name, false);
      parts.push(`<${tag.name}${sanitizeTagAttributes(tag.name, tag.attrs, baseUrl)}${tag.selfClose}>`);
    }

    cursor = tag.end;
    tag = findTag(html, cursor);
  }
  // The tail is text, minus any construct that can only be a tag that never closed.
  //
  // `findTag` returns null exactly when nothing it recognises as a tag starts at or after
  // `cursor` — but that covers two very different situations: an unterminated `<img …` (a
  // browser discards it at EOF, and the string may hold a handler attribute), and a literal
  // `<` in prose ("1 < 2", "a < b"), which is ordinary text the reader must keep.
  //
  // Emitting the whole remainder verbatim put raw markup into stored text:
  // `makeExcerpt('<p>Hello</p><img src=x onerror=alert(1)<')` stored
  // `Hello <img src=x onerror=alert(1)<` as the article's excerpt. Nothing executed (the
  // tokenizer drops an unterminated tag at EOF, and the DOM pass strips it anyway), but the
  // file's own invariant is "nothing is passed through unexamined", and a handler attribute in
  // stored text is what it forbids. Cutting at the first `<` unconditionally was the opposite
  // mistake: it truncated "1 < 2" to "1 ". So the cut happens only at a `<` the scanner would
  // have tried to read as a tag — a declaration (`<!`, `<?`), an end tag (`</`) or a name.
  const rest = html.slice(cursor);
  let cut = -1;
  for (let k = rest.indexOf('<'); k !== -1; k = rest.indexOf('<', k + 1)) {
    const next = rest.charCodeAt(k + 1);
    const startsTag = next === CHAR_BANG || next === CHAR_QUESTION || next === CHAR_SLASH
      || (next >= 65 && next <= 90) || (next >= 97 && next <= 122);
    if (startsTag) {
      cut = k;
      break;
    }
  }
  parts.push(cut === -1 ? rest : rest.slice(0, cut));
  return parts.join('');
}

function stripHtml(html) {
  if (!html) return '';
  const text = transformTags(stripCommentsLinear(unwrapCdataLinear(String(html))), '', true);
  return decodeXmlEntities(text).replace(/\s+/g, ' ').trim();
}

// Excerpts never need more than a few KB of markup; cap the scan on pathological bodies.
const EXCERPT_SCAN_LIMIT = 20_000;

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
  // Cut on a code-point boundary. Slicing at a UTF-16 index can split a surrogate pair, and the
  // lone high surrogate is then *stored* as the article's excerpt and rendered as "�" — the
  // parser's own `clampText` already guards against this, so this was the one truncation that
  // could emit half a character.
  let cut = maxLen;
  const code = plain.charCodeAt(cut - 1);
  if (code >= 0xd800 && code <= 0xdbff) cut -= 1;
  return `${plain.slice(0, cut).trim()}…`;
}

function isAllowedUrl(rawUrl, attrName) {
  const decoded = decodeXmlEntities(decodeXmlEntities(rawUrl)).replace(/[\u0000-\u0020]+/g, '');
  if (!decoded) return false;
  if (decoded.startsWith('#')) return attrName === 'href';
  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(decoded)) return true;
  if (/^https?:/i.test(decoded)) return true;
  // `mailto:`, `tel:` and `sms:` are the three schemes a *link* can carry that neither execute
  // script nor load a resource — they hand a fixed-scheme address to the OS. Only `mailto:` was
  // allowed, so `<a href="tel:+123">` was rewritten to `#`: a link that scrolls to the top of the
  // reader, i.e. a phone number rendered as a broken button. The control-character/entity decode
  // above runs *before* this test, so `tel:` and `te&#9;l:` reach it in the same shape (and
  // `java\tscript:` is refused as `javascript:` for the same reason).
  if (attrName === 'href' && /^(?:mailto|tel|sms):/i.test(decoded)) return true;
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
    // The value is a placeholder index: `maskAttributeValues` has already held every value aside,
    // quoted or bare. The name-end assertion keeps `data-src=` from being read as `src=`.
    re = new RegExp(
      `(?:^|[\\s/])${name}${ATTR_NAME_END}${ATTR_GAP}=${ATTR_GAP}\\u0000(\\d+)\\u0000`, 'i'
    );
    ATTRIBUTE_READERS.set(name, re);
  }
  return re;
}

/**
 * Read one attribute value out of the raw attribute string, quoted or bare.
 *
 * The scan runs with every value masked, so a `src=` appearing *inside* another attribute's value
 * (`title="x src=b"`) can never be mistaken for the attribute itself — the masked form is a
 * placeholder, and the placeholder is only ever looked up, never parsed.
 *
 * The value always arrives as a placeholder now that bare values are masked too, so the original
 * text (quotes included) is looked up and unquoted here. A `name=` with no value yields `''`,
 * the same answer a missing attribute gives: to a browser both are the empty value.
 *
 * @returns {string} the attribute's value as the feed wrote it, or '' when absent
 */
function readAttribute(attrs, name) {
  let found = '';
  maskAttributeValues(attrs, (masked, held) => {
    const match = attributeReader(name).exec(masked);
    if (!match) return;
    found = stripQuotes(held[Number(match[1])] ?? '');
  });
  return found;
}

/** `"value"` / `'value'` -> `value`; anything else unchanged. */
function stripQuotes(token) {
  if (token.length >= 2) {
    const first = token[0];
    if ((first === '"' || first === "'") && token[token.length - 1] === first) {
      return token.slice(1, -1);
    }
  }
  return token;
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
    // The rewrite runs on *masked* text, so the `src=` it finds is the tag's own and the URL it
    // writes cannot be spliced into another attribute's value. Running it on the raw string made
    // `title="x src=b onerror=…"` match first: the bare-value branch ate the closing quote, the
    // real spacer `src` stayed in place, and the text that followed became live attributes.
    //
    // The value is a placeholder here, so the pattern cannot end at a `>` or a space *inside* the
    // value it is replacing — the shape that used to leave `.png` behind as a bare token.
    return withAttributeValuesMasked(attrs, (masked) => masked.replace(
      /(?:^|[\s/])src[ \t\n\r\f]*=[ \t\n\r\f]*\u0000\d+\u0000/i,
      () => ` ${replacement}`
    ));
  }
  return attrs;
}

/**
 * Every attribute value in an attribute string: the `=` and the value that follows it.
 *
 * The name part mirrors the scanner's `ATTR_NAME_RE` and the value part its `ATTR_VALUE_RE`, so
 * this finds exactly the spans the scanner treated as values — a quoted value as a unit (a `>`
 * or a space inside it stays inside it) and a bare one up to whitespace, `>` or `<`. The capture
 * group is the value alone, without the `=`, so masking leaves the assignment visible.
 */
const ATTR_VALUE_SPAN_RE = /(?:^|[\s/])[^\s/>=<"']+[ \t\n\r\f]*=[ \t\n\r\f]*("[^"]*"|'[^']*'|[^\s><"']*)/g;
/**
 * Split an attribute string into "markup" and "attribute values".
 *
 * This is the primitive behind the whole class of "a value was read as markup" fixes: the
 * name-level passes (`on*`, `class`, `style`, `name = value`) only make sense *between*
 * attributes, and an attribute value is one opaque datum. Without the mask,
 * `<a href="https://ex.com/online">` was rewritten to `href="https://ex.com"` (the `/on…`
 * looked like a handler) and `title="part one"` became `title="part "`.
 *
 * **Both spellings are masked.** The first version held aside quoted values only, which left the
 * unquoted form — perfectly legal HTML, and everywhere in minified feed bodies — exposed to the
 * same passes. Measured before this change: `<a href=https://ex.com/online-banking>` came out as
 * `href="https://ex.com"` (a 404 link), `<img src=https://ex.com/online.png>` as
 * `src="https://ex.com" .png` (the tail left over as a bare token), `<a href=https://ex.com/id>`
 * lost the `id` segment to the `id`-attribute strip, `<a href=https://ex.com/x/=y>` lost
 * everything from the `=` on to the orphan-`=` rule, and `<p title=part one>` lost `one` to the
 * `on*` handler strip. Quoted values were already safe; only the bare half was not.
 *
 * `fn` receives the masked text plus the held values, so a caller can read a value without
 * handing raw value text back to a pattern — which is how a `href=` sitting inside
 * `title="… href='javascript:1' …"` used to be rewritten, splicing quotes into a quoted value
 * and turning the remainder into live attributes.
 *
 * @param {string} attrs
 * @param {(masked: string, held: string[]) => string} fn
 * @returns {string} `fn`'s result with the held values restored
 */
function maskAttributeValues(attrs, fn) {
  const held = [];
  let masked = '';
  let last = 0;
  ATTR_VALUE_SPAN_RE.lastIndex = 0;
  for (let m = ATTR_VALUE_SPAN_RE.exec(attrs); m; m = ATTR_VALUE_SPAN_RE.exec(attrs)) {
    const value = m[1];
    // `name=` with nothing after it: there is no value to hide, and masking an empty span would
    // only add a placeholder the restore step has to put back. The `=` stays visible so the
    // name-level strips can still consume it (that is what keeps `<div style=>` a fixed point).
    if (!value) continue;
    const valueStart = m.index + m[0].length - value.length;
    masked += attrs.slice(last, valueStart) + `\u0000${held.length}\u0000`;
    held.push(value);
    last = valueStart + value.length;
  }
  // Nothing was masked: the common case for a tag whose only attribute is quoted-free. Skip the
  // rebuild and the restore pass entirely.
  if (held.length === 0) return fn(attrs, held) ?? attrs;
  masked += attrs.slice(last);
  const out = fn(masked, held) ?? masked;
  return out.replace(MASKED_VALUE_RE, (whole, index) => held[Number(index)] ?? whole);
}

/** `maskAttributeValues()` for a pass that only rewrites markup and never reads a value. */
function withAttributeValuesMasked(attrs, fn) {
  return maskAttributeValues(attrs, (masked) => fn(masked));
}

/**
 * Drop trailing whitespace without `/\s+$/`.
 *
 * That regex is quadratic: the engine tries the anchor at every position of a whitespace run,
 * so 40 000 trailing spaces cost 377 ms — and a rebuilt attribute string is exactly the place
 * where a long run can appear (`<p a="1"` followed by spaces). A backwards scan is linear and
 * does the same thing.
 */
function trimTrailingSpace(text) {
  let end = text.length;
  while (end > 0) {
    const code = text.charCodeAt(end - 1);
    // 0x09 tab, 0x0a LF, 0x0b VT, 0x0c FF, 0x0d CR, 0x20 space — the same set `\s` covers for
    // the ASCII that can appear here.
    if (code === 0x20 || (code >= 0x09 && code <= 0x0d)) end -= 1;
    else break;
  }
  return end === text.length ? text : text.slice(0, end);
}

function sanitizeTagAttributes(tagName, rawAttrs, baseUrl) {
  if (!rawAttrs) return '';

  // Every value — quoted or bare — is a `\u0000<index>\u0000` placeholder from here on, so the
  // name-level passes below only ever see attribute *names*, whitespace, `=` and `>`-less markup.
  // That is what makes them safe to write as plain name patterns: there is no value text left for
  // them to mistake for a name, which is the whole class of bug this module keeps re-fixing.
  let attrs = withAttributeValuesMasked(rawAttrs, (masked) => masked
    // `href = "x"` is one attribute with sloppy spacing. Normalising it before the name-level
    // passes is what keeps the rebuild from emitting `href` with no value at all (the passes
    // below match `name\s*=` and would have eaten the name while leaving `= "x"` behind).
    // Unbounded whitespace around `=`, matching what the *scanner* accepts (`ATTR_VALUE_RE` is
    // `\s*=\s*`). The `{0,16}` bound here left 17+ spaces untouched, and the orphan-`=` rule
    // right below then deleted the value: `<a href` + 17 spaces + `="https://good.example/x">`
    // came out as a bare `<a href>`, i.e. a link that silently points at the current page.
    .replace(/([a-zA-Z_:][-a-zA-Z0-9_:.]{0,64})[ \t\n\r\f]*=[ \t\n\r\f]*/g, '$1=')
    .replace(EVENT_ATTR_RE, (match) => (/=\s*$/.test(match) ? '' : ' '))
    // A `=` with no name in front of it can only be the orphan of a stripped handler or of a
    // valueless attribute: an attribute always has a name, so this cannot touch anything
    // legitimate. Its value, when it had one, is a placeholder — a bare `=` followed by raw text
    // cannot reach here, because that text would have been masked as a value.
    .replace(/(^|[\s/])=+[ \t\n\r\f]*(?:\u0000\d+\u0000)?/g, '$1 ')
    .replace(CLASS_ATTR_RE, ' ')
    .replace(GLUED_HANDLER_ATTR_RE, ' ')
    .replace(UNSAFE_ATTR_RE, ' '));

  // Whether the link policy below must treat this tag's `href` as a same-page fragment.
  //
  // Derived from the **first** `href` only, because that is the one a browser keeps: with a
  // duplicated attribute the later copies are dropped before the DOM sees them, but this pass
  // rewrites every occurrence. `<a href="https://evil.test/x" href="#f">click</a>` therefore came
  // out with no `target`/`rel` at all — the *fragment* copy set the flag while the live, off-site
  // copy was the one the reader would follow, so the attacker's page opened in the reader's own
  // tab (and lost `noopener noreferrer`). Later `href`s are still validated and rewritten exactly
  // as before; they just cannot change the verdict.
  let firstHrefIsFragment = false;
  let hrefSeen = 0;
  // This pass reads the values it rewrites, so it used to run on the *unmasked* text. That was
  // the last way a quoted value could be read as markup: the pattern happily matched a `href=`
  // sitting *inside* `title="… href='javascript:1' …"`, and replacing it spliced two quotes into
  // a quote-delimited value. The first closed the attribute early, everything after it became
  // real attributes — including an `onerror` the name-level passes had never seen, because at
  // that point the whole value was one mask. It now runs masked too: the value is read back from
  // the placeholder, and the replacement is written into masked text, where no attribute value
  // can be reinterpreted.
  //
  // The value group is a placeholder index unconditionally: `maskAttributeValues` masks bare
  // values as well, so there is no raw-text branch left for a `=` or `&` inside an unquoted query
  // string (`href=?q=1&x=2`) to be truncated by. `name=` with no value at all does not match —
  // its value is empty, which `isAllowedUrl` refuses, and an empty `href` is already harmless.
  attrs = maskAttributeValues(attrs, (masked, held) => masked.replace(
    /(^|[\s/])(href|src|xlink:href|poster|action)[ \t\n\r\f]*=[ \t\n\r\f]*\u0000(\d+)\u0000/gi,
    (_match, sep, attr, placeholderIndex) => {
      const attrLower = attr.toLowerCase();
      // The href policy is decided by the first occurrence only (see `firstHrefIsFragment`).
      const isFirstHref = attrLower === 'href' && hrefSeen === 0;
      if (attrLower === 'href') hrefSeen += 1;
      // The original text (quotes included) is what has to be checked; the replacement below is
      // written into masked text so it can never be re-read as markup.
      const rawVal = stripQuotes(held[Number(placeholderIndex)] ?? '').trim();
      const prefix = sep.includes('/') ? ' ' : sep;
      if (!isAllowedUrl(rawVal, attrLower)) {
        if (isFirstHref) firstHrefIsFragment = true;
        return `${prefix}${attrLower}="#"`;
      }
      const resolved = resolveUrlValue(rawVal, baseUrl);
      if (!isAllowedUrl(resolved, attrLower)) {
        if (isFirstHref) firstHrefIsFragment = true;
        return `${prefix}${attrLower}="#"`;
      }
      if (isFirstHref && resolved.startsWith('#')) {
        firstHrefIsFragment = true;
      }
      return `${prefix}${attrLower}="${escapeHtml(resolved)}"`;
    }
  ));

  const lowerTag = tagName.toLowerCase();
  // `<img/onerror=…>` is parsed by browsers as a real attribute, so a `/` separator is
  // accepted above; normalise it to a space so the rebuilt tag stays well-formed.
  attrs = trimTrailingSpace(attrs.replace(/^[\s/]+/, ' '));
  if (lowerTag === 'a') {
    attrs = withAttributeValuesMasked(attrs, (masked) => masked
      .replace(TARGET_ATTR_RE, ' ')
      .replace(REL_ATTR_RE, ' '))
      .replace(/^[\s/]+/, ' ');
    // Prepended, not appended, for the same reason the `<img>` branch prepends: a browser keeps
    // the *first* occurrence of a duplicated attribute. The strips above normally remove the
    // feed's own `target`/`rel`, but a spelling they miss would otherwise win over these and take
    // the link out of `noopener noreferrer` (and, for `target`, out of a new tab).
    if (!firstHrefIsFragment) {
      attrs = ` target="_blank" rel="noopener noreferrer"${attrs}`;
    }
  } else if (lowerTag === 'img') {
    attrs = promoteLazyImageSource(attrs, baseUrl);
    attrs = withAttributeValuesMasked(attrs, (masked) => masked
      .replace(REFERRERPOLICY_ATTR_RE, ' ')
      .replace(DECODING_ATTR_RE, ' '))
      .replace(/^[\s/]+/, ' ');
    const hasLoading = new RegExp(`(?:^|[\\s/])loading${ATTR_NAME_END}${ATTR_GAP}=`, 'i').test(attrs);
    const extra = `${hasLoading ? '' : ' loading="lazy"'} decoding="async" referrerpolicy="no-referrer"`;
    attrs = `${extra}${attrs}`;
  }

  return attrs;
}

export function sanitizeHtml(rawHtml, baseUrl = '') {
  if (!rawHtml) return '';
  // A literal NUL is replaced before anything else.
  //
  // Every masking pass in this module (and `maskCdata` in the parser) holds a quoted value
  // aside behind a `\u0000<index>\u0000` placeholder. Feed text is scanned verbatim and NUL is
  // not stripped anywhere, so a body that *contains* that shape had its own bytes restored as
  // if they were one of our placeholders: `<p a="1" b=\u00000\u0000onload=alert(1)>` became
  // `<p a="1" b="1"onload=alert(1)>`, i.e. the restore step manufactured the quote that let a
  // handler through, past name-level strips that never saw it. The HTML tokenizer itself maps
  // a NULL byte to U+FFFD, so this is faithful rather than merely defensive — and it removes the
  // whole placeholder-collision class in one place.
  //
  // Unwrap XML CDATA and strip comments *before* the tag walk, both linearly. CDATA goes first:
  // `<![CDATA[` and `]]>` are not markup in HTML, so unwrapping is what makes their contents
  // ordinary text, and a comment sitting inside a tag name (`<scr<!-- -->ipt>`) then has to be
  // stripped before the tag walk — browsers join the halves and run the result, so stripping
  // comments afterwards re-assembled a live <script> out of a tag that had already been scanned
  // past. A `>` inside a comment would also have ended the declaration run early.
  const html = stripCommentsLinear(unwrapCdataLinear(String(rawHtml).replace(/\u0000/g, '\uFFFD')));
  return transformTags(html, baseUrl, false);
}
