/**
 * FNV-1a, base 36 — the one short, stable identity this extension uses for strings.
 *
 * There were three hand-copied loops of this: `storage.js` (feed ids and the body fingerprint),
 * `parser.js` (item ids) and `filters.js` (repaired rule ids). They had already started to drift
 * — one used `i += 1`, another `i++` — and a change of seed or of the final radix in any one of
 * them would silently re-key a whole class of stored records (every article of a feed, or every
 * rule) without any test being able to tell "the id changed" from "the item is new".
 *
 * Deliberately dependency-free and free of any WebExtension API: `parser.js` and `filters.js`
 * are imported before any browser mock exists (in the tests, and in the build's module graph), so
 * this module must not pull in `storage.js` — which snapshots `extApi` when it is evaluated.
 */

/**
 * 32-bit FNV-1a of a string, as an unsigned base-36 number.
 *
 * @param {string} str
 * @returns {string} short, stable, lowercase-alphanumeric identity
 */
export function fnv1a(str) {
  let hash = 2166136261;
  for (let i = 0; i < str.length; i += 1) {
    hash ^= str.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36);
}
