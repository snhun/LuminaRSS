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
 * An http(s) site address, or '' for anything else.
 *
 * A feed's `<link>`/`home_page_url` is untrusted markup, and `resolveUrl()` returns whatever
 * scheme it parsed — including `javascript:`. That value becomes the base every relative link and
 * image in the article body resolves against (`reader.js`), the OPML `htmlUrl` on export, and the
 * site the favicon is derived from. It was gated on import (`opml.js` has always used exactly
 * this rule) but never at ingestion, so a `javascript:` channel link was stored, exported, and
 * then silently dropped by our own importer on the way back in.
 *
 * Lives here so the parser, the importer and the store share one rule instead of three.
 *
 * The test is a **parse**, not a prefix match. `/^https?:\/\//` accepted `https://` and `http://`
 * (no host at all) and `https://a b/c` (a host the URL parser rejects), and every one of them is
 * "usable" as far as the callers are concerned: `resolveUrl('/posts/1.html', 'https://')` throws
 * and returns the raw relative path, which `isSafeHttpUrl` then refuses forever; the refresh merge
 * (`parsed.siteUrl || feed.siteUrl`) keeps the broken value and throws away the good stored one;
 * `getFaviconUrl` derives a favicon from nothing. Credentials are refused for the same reason as
 * `requireFetchableHttpUrl`: a site URL with a password in it would be exported in plain text.
 *
 * Deliberately **not** `normalizeFeedUrl()`: the contract here is "the value as declared, gated".
 * OPML export writes `htmlUrl` from this value, and rewriting it (dropping a fragment, re-casing
 * the host) would edit the publisher's declared address. This is a gate, not a canonicalisation.
 *
 * @param {string} raw
 * @returns {string} absolute http(s) URL, or ''
 */
export function httpSiteUrl(raw) {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) return '';
  // The scheme test stays in front of the parse: `new URL('javascript:alert(1)')` succeeds, so
  // the parse alone would let every scheme through, and a scheme-less value must not be repaired
  // here (that is `normalizeFeedInputUrl`'s job, and it would turn `example.com` into a site URL
  // the feed never declared).
  if (!/^https?:\/\//i.test(trimmed)) return '';
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    if (!parsed.hostname || /\s/.test(parsed.hostname)) return '';
    if (parsed.username || parsed.password) return '';
  } catch (_) {
    return '';
  }
  return trimmed;
}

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
  // The unprefixed case goes through the same validation, not straight to `normalizeFeedUrl()`:
  // that shortcut is what let a credentialed URL (`https://user:pw@host/feed`) into the store
  // even after the check was added to the other branch.
  //
  // It still gets the same scheme repair the `feed:` branch has: a bare `example.com/feed.xml` is
  // what people paste, and `new URL()` rejects it outright, so without this the typed form that
  // the add box and its error message are both built around stopped working.
  if (!prefixed) {
    // Only a *missing* scheme may be repaired. A string that already declares one is taken as
    // written, so `file:///etc/passwd` is refused instead of being glued onto `https://` and
    // stored as `https://file///etc/passwd` — a subscription that can never be fetched.
    //
    // `host:port/path` looks exactly like a scheme (`example.com:8080/feed` matches the scheme
    // shape), so it used to be taken as written, parsed as protocol `example.com:` and refused:
    // the add box answered "地址无效" for a perfectly good self-hosted FreshRSS/Miniflux address,
    // and `parseOpml` dropped such an outline *silently* (the user imported a file and a
    // subscription was missing with no error). A colon followed by a bare port number is not a
    // scheme — no real scheme's remainder starts with digits — so that shape gets the `https://`
    // repair the rest of the "missing scheme" case gets.
    const scheme = trimmed.match(/^([a-z][a-z0-9+.-]*):(.*)$/i);
    if (scheme && !/^\d+(?:[/?#]|$)/.test(scheme[2])) return requireFetchableHttpUrl(trimmed);
    return requireFetchableHttpUrl(`https://${trimmed}`);
  }
  // `feed: https://…` and `feed: //host/rss` are both seen in the wild, so the separator is
  // whatever run of slashes/whitespace follows the scheme. Trimming it is not cosmetic: leaving
  // a space produced `https:// legacy.example/rss`, which passes the callers' `^https?://` gate
  // (a space is not a scheme character) but is not a URL at all, so it was stored as a
  // subscription that could never be fetched and never reported why.
  const rest = prefixed[1].replace(/^[\s/]+/, '').trim();
  if (!rest) return '';
  const candidate = /^https?:\/\//i.test(rest) ? rest : `https://${rest}`;
  return requireFetchableHttpUrl(candidate);
}

/**
 * Canonical form of an http(s) address that `fetch()` can actually request, or `''`.
 *
 * Two rejections, both of which used to reach the store:
 *
 *  - A host the URL parser accepts but the network cannot (`https://a b/c`).
 *  - **Credentials.** `https://user:pw@host/feed` is a perfectly valid URL and passes every
 *    scheme check, but Fetch forbids it outright — `new Request()` throws
 *    `TypeError: Request cannot be constructed from a URL that includes credentials`. The
 *    subscription was therefore stored, never fetched, and the failure surfaced as the raw engine
 *    message *including the password* in the popup's toast (`describeFeedError` has no mapping
 *    for a TypeError and returns it verbatim). Rejecting it here turns a silent, leaking failure
 *    into the ordinary INVALID_URL message.
 *
 * Basic-auth feeds are not supported; supporting them would mean moving the credentials into an
 * `Authorization` header, which is a feature, not a normalisation.
 */
function requireFetchableHttpUrl(candidate) {
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    if (/\s/.test(parsed.hostname) || !parsed.hostname) return '';
    if (parsed.username || parsed.password) return '';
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
 * **Precondition, enforced here**: the value is compared in its *stored* form, which is an
 * absolute http(s) address. Every caller passes one, but the rule documents itself as the single
 * duplicate check, so it must not depend on that: a scheme-less address produced a key that could
 * never equal the stored form — `a.test:8080/f` parsed as the protocol `a.test:` and hashed as
 * `a.test://8080/f`, while the store holds `https://a.test:8080/f`, so the same subscription was
 * added twice. Anything that is not already an absolute http(s) URL goes through
 * `normalizeFeedInputUrl()` first (the same repair the add box and the OPML parser use), and a
 * value that yields nothing there returns '' — every caller already skips an empty key.
 *
 * @param {string} raw
 * @returns {string} address without a trailing slash, host lower-cased; '' when there is nothing
 */
export function feedDedupeKey(raw) {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) return '';
  // An already-absolute http(s) address keeps the exact old path (`normalizeFeedUrl`), so every
  // stored value produces a byte-identical key; only the forms the store would never hold are
  // repaired.
  const normalized = /^https?:\/\//i.test(trimmed)
    ? normalizeFeedUrl(trimmed)
    : normalizeFeedInputUrl(trimmed);
  if (!normalized) return '';
  let key = normalized;
  try {
    const parsed = new URL(normalized);
    // The slash is stripped from the *path* before the key is composed, never from the finished
    // string: a trailing `/` that belongs to the query (`?p=/`) is data, and stripping it there
    // made `https://ex.com/f?p=/` and `https://ex.com/f?p=` the same key — so the second feed was
    // refused on add and silently dropped by the importer, while `normalizeFeedUrl` (what the
    // store actually holds) kept them apart.
    key = `${parsed.protocol}//${parsed.host}${parsed.pathname.replace(/\/+$/, '')}${parsed.search}`;
  } catch (_) {
    // Not a URL the parser understands: fall back to the whole string, which is what the
    // caller will store anyway.
  }
  // `https://example.com/` is the site root, and turning it into `https://example.com` is the
  // same address to every server, so the path strip above already covers both spellings.
  return key;
}
