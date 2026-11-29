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
