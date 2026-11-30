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
  const rest = prefixed[1].replace(/^\/{2}/, '');
  if (!rest) return '';
  return normalizeFeedUrl(/^https?:\/\//i.test(rest) ? rest : `https://${rest}`);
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
 * @param {string} raw
 * @returns {string} lower-cased address without a trailing slash; '' when there is nothing
 */
export function feedDedupeKey(raw) {
  const normalized = normalizeFeedUrl(raw);
  if (!normalized) return '';
  // Only strip the slash after a path: `https://example.com/` is the site root, and turning it
  // into `https://example.com` is the same address to every server, so one rule covers both.
  return normalized.replace(/\/+$/, '').toLowerCase();
}
