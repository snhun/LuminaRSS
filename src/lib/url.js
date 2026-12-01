/**
 * Feed address canonicalisation.
 *
 * Deliberately dependency-free and free of any WebExtension API: the OPML parser and both UI
 * pages need exactly this rule, and a module that only manipulates strings must not drag the
 * storage layer — which snapshots `extApi` when it is evaluated — into every importer. The
 * OPML module is imported before any browser mock exists (in the tests, and in the build's
 * module graph), so importing `storage.js` from it used to dereference an undefined API.
 */

/**
 * Canonical form of a feed address: trimmed, fragment dropped, scheme/host normalised by the
 * URL parser. `https://Example.com/rss` and `https://example.com/rss#top` are the same
 * subscription as `https://example.com/rss`, and the store must not hold both.
 */
export function normalizeFeedUrl(raw) {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) return '';
  try {
    const url = new URL(trimmed);
    // A fragment is never sent to the server, so it cannot select a different feed.
    url.hash = '';
    return url.href;
  } catch (_) {
    return trimmed;
  }
}

/**
 * Canonical http(s) address for a URL the user typed (or an OPML file declared).
 *
 * `feed://`, `feed:https://…` and the podcast spellings (`itpc:`, `pcast:`) all mean "the HTTP
 * URL that follows" — older readers and podcast directories export them, and pasting one into
 * the add box used to be rejected as "not an http(s) URL". Everything else goes through
 * `normalizeFeedUrl()` unchanged.
 *
 * @param {string} raw
 * @returns {string} absolute http(s) URL, or '' when nothing usable was left
 */
export function normalizeFeedInputUrl(raw) {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) return '';
  const prefixed = trimmed.match(/^(?:feed|itpc|pcast):(.*)$/i);
  if (!prefixed) return normalizeFeedUrl(trimmed);
  // `feed: https://…` and `feed: //host/rss` are both seen in the wild, so the separator is
  // whatever run of slashes/whitespace follows the scheme. Trimming it is not cosmetic: leaving
  // a space produced `https:// legacy.example/rss`, which passes the callers' `^https?://` gate
  // (a space is not a scheme character) but is not a URL at all, so it was stored as a
  // subscription that could never be fetched and never reported why.
  const rest = prefixed[1].replace(/^[\s/]+/, '').trim();
  if (!rest) return '';
  const candidate = /^https?:\/\//i.test(rest) ? rest : `https://${rest}`;
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    // A URL parser happily accepts `https://` + a host with spaces in it; the fetch never can.
    if (/\s/.test(parsed.hostname) || !parsed.hostname) return '';
    return normalizeFeedUrl(candidate);
  } catch (_) {
    return '';
  }
}

/**
 * The key two addresses must share to count as one subscription.
 *
 * `normalizeFeedUrl()` keeps a trailing slash because it is a faithful canonical form of the
 * address — but for *deduplication* `/rss` and `/rss/` are the same feed far more often than
 * not, and the OPML parser has always collapsed them for that reason. The store did not, so a
 * file that declared both was deduped by the parser and then re-expanded by the importer into
 * two subscriptions: two fetches of one address, every article stored twice under two feed ids,
 * and no later pass able to merge them.
 *
 * This is the single rule every duplicate check uses (`importFeedList`, `addFeed`,
 * `isSameFeedUrl`, the OPML parser), so they cannot drift apart again.
 *
 * Only the **host** is lower-cased. A URL's path and query are case-sensitive (RFC 3986 §6.2.2.1
 * — the scheme and host are case-insensitive, nothing else is), so folding them made
 * `?id=AbC` and `?id=abc`, or `/RSS` and `/rss`, collapse into one subscription and silently
 * dropped one of two genuinely different feeds on import.
 *
 * @param {string} raw
 * @returns {string} address without a trailing slash, host lower-cased; '' when there is nothing
 */
export function feedDedupeKey(raw) {
  const normalized = normalizeFeedUrl(raw);
  if (!normalized) return '';
  let key = normalized;
  try {
    const parsed = new URL(normalized);
    key = `${parsed.protocol}//${parsed.host}${parsed.pathname}${parsed.search}`;
  } catch (_) {
    // Not a URL the parser understands: fall back to the whole string, which is what the
    // caller will store anyway.
  }
  // Only strip the slash after a path: `https://example.com/` is the site root, and turning it
  // into `https://example.com` is the same address to every server, so one rule covers both.
  return key.replace(/\/+$/, '');
}
