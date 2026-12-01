/**
 * Inline SVG icon set.
 *
 * Why SVG instead of text glyphs or emoji: these inherit `currentColor`, so the accent
 * colour on active rows, the star colour and the danger colour keep working; they render
 * identically on Windows / macOS / Linux and in both browsers; and they stay crisp at any
 * DPI. Emoji would ignore `color` entirely and look different per platform.
 *
 * Every icon is a 24x24 stroke drawing; `fill` is applied per-shape where an icon needs a
 * solid part.
 */

const SVG_NS = 'http://www.w3.org/2000/svg';

/** name -> list of [tagName, attributes] children. */
const ICONS = {
  refresh: [
    ['path', { d: 'M20.5 12a8.5 8.5 0 1 1-2.7-6.2' }],
    ['path', { d: 'M20.5 4.6V10h-5.4' }],
  ],
  plus: [
    ['path', { d: 'M12 5v14' }],
    ['path', { d: 'M5 12h14' }],
  ],
  list: [
    ['path', { d: 'M4 6.5h16' }],
    ['path', { d: 'M4 12h16' }],
    ['path', { d: 'M4 17.5h16' }],
  ],
  unread: [
    ['circle', { cx: 12, cy: 12, r: 8.5 }],
    ['circle', { cx: 12, cy: 12, r: 3.2, fill: 'currentColor', stroke: 'none' }],
  ],
  star: [
    ['path', { d: 'M12 3.8l2.55 5.17 5.7.83-4.13 4.02.98 5.68L12 16.82l-5.1 2.68.98-5.68L3.75 9.8l5.7-.83z' }],
  ],
  download: [
    ['path', { d: 'M12 4v10' }],
    ['path', { d: 'M7.5 10.5L12 15l4.5-4.5' }],
    ['path', { d: 'M5 19.5h14' }],
  ],
  upload: [
    ['path', { d: 'M12 20V10' }],
    ['path', { d: 'M7.5 13.5L12 9l4.5 4.5' }],
    ['path', { d: 'M5 4.5h14' }],
  ],
  sun: [
    ['circle', { cx: 12, cy: 12, r: 4 }],
    ['path', {
      d: 'M12 2.6v2.1M12 19.3v2.1M2.6 12h2.1M19.3 12h2.1'
        + 'M5.3 5.3l1.5 1.5M17.2 17.2l1.5 1.5M18.7 5.3l-1.5 1.5M6.8 17.2l-1.5 1.5',
    }],
  ],
  moon: [
    ['path', { d: 'M20.5 14.6A8.6 8.6 0 0 1 9.4 3.5a8.6 8.6 0 1 0 11.1 11.1z' }],
  ],
  contrast: [
    ['circle', { cx: 12, cy: 12, r: 8.5 }],
    ['path', { d: 'M12 3.5a8.5 8.5 0 0 1 0 17z', fill: 'currentColor', stroke: 'none' }],
  ],
  settings: [
    ['path', { d: 'M4 7.5h8.4' }],
    ['path', { d: 'M17.6 7.5H20' }],
    ['circle', { cx: 15, cy: 7.5, r: 2.1 }],
    ['path', { d: 'M4 16.5h2.4' }],
    ['path', { d: 'M11.6 16.5H20' }],
    ['circle', { cx: 9, cy: 16.5, r: 2.1 }],
  ],
  edit: [
    ['path', { d: 'M5 19h3.4L19 8.4a2.1 2.1 0 0 0-3-3L5.4 16z' }],
  ],
  close: [
    ['path', { d: 'M6.6 6.6l10.8 10.8' }],
    ['path', { d: 'M17.4 6.6L6.6 17.4' }],
  ],
  chevron: [
    ['path', { d: 'M6.5 9.5L12 15l5.5-5.5' }],
  ],
  arrowUp: [
    ['path', { d: 'M12 19.5V5' }],
    ['path', { d: 'M6 11L12 5l6 6' }],
  ],
  filter: [
    ['path', { d: 'M3.5 5.2h17l-6.6 7.9v6.6l-3.8 1.9v-8.5z' }],
  ],
  check: [
    ['path', { d: 'M5 12.5l4.6 4.5L19 7' }],
  ],
  arrowDown: [
    ['path', { d: 'M12 4.5V19' }],
    ['path', { d: 'M6 13l6 6 6-6' }],
  ],
  // Neutral subscription glyph, shown instead of a site favicon when the user turns icons
  // off. The dot inherits `fill` from the caller's CSS, so it stays solid there.
  link: [
    ['path', { d: 'M10 13.5a4 4 0 0 0 5.7 0l2.6-2.6a4 4 0 0 0-5.7-5.7l-1.3 1.3' }],
    ['path', { d: 'M14 10.5a4 4 0 0 0-5.7 0l-2.6 2.6a4 4 0 0 0 5.7 5.7l1.3-1.3' }],
  ],
  rss: [
    ['circle', { cx: 6.5, cy: 17.5, r: 2.4 }],
    ['path', { d: 'M4 10a10 10 0 0 1 10 10' }],
    ['path', { d: 'M4.5 4a15.5 15.5 0 0 1 15.5 15.5' }],
  ],
};

// Geometry for a name that is not in the set. A typo in `data-icon="…"` used to render a
// 24x24 empty box: invisible, unexplained, and impossible to tell from a CSS problem. A
// placeholder at least looks intentional and is tagged for a test to find.
const UNKNOWN_ICON = [
  ['rect', { x: 4, y: 4, width: 16, height: 16, rx: 3 }],
  ['path', { d: 'M9.7 9.8a2.4 2.4 0 0 1 4.7.7c0 1.6-2.4 1.9-2.4 3.4' }],
  ['circle', { cx: 12, cy: 16.8, r: 0.9, fill: 'currentColor', stroke: 'none' }],
];

// Warn once per name: `createIcon` runs inside render loops, and a typo must not flood the
// console on every list rebuild.
const warnedIconNames = new Set();

/** Build an `<svg>` element for `name` (an unknown name yields the placeholder and one warning). */
export function createIcon(name, className = '') {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  svg.setAttribute('class', className ? `ui-icon ${className}` : 'ui-icon');
  // `Object.hasOwn`, not a plain lookup: `ICONS` is an object literal, so `ICONS['constructor']`
  // resolves through `Object.prototype` to a function and the geometry loop then throws
  // "geometry is not iterable". Not reachable from today's call sites (all literals), but the
  // sanitizer deliberately keeps `data-icon` on feed markup, so a future `hydrateIcons(body)`
  // would let a crafted article crash the render.
  let geometry = Object.hasOwn(ICONS, name) ? ICONS[name] : null;
  if (!geometry) {
    geometry = UNKNOWN_ICON;
    svg.setAttribute('data-icon-unknown', String(name));
    if (!warnedIconNames.has(name)) {
      warnedIconNames.add(name);
      if (typeof console !== 'undefined' && typeof console.warn === 'function') {
        console.warn(`icons: unknown icon "${name}"`);
      }
    }
  }
  for (const [tag, attrs] of geometry) {
    const node = document.createElementNS(SVG_NS, tag);
    for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, String(value));
    svg.appendChild(node);
  }
  return svg;
}

/** Replace `el`'s contents with the named icon. */
export function setIcon(el, name, className = '') {
  if (!el) return;
  el.replaceChildren(createIcon(name, className));
}

/** Map the theme setting to its icon name. */
export function themeIconName(theme) {
  if (theme === 'light') return 'sun';
  if (theme === 'dark') return 'moon';
  return 'contrast';
}

/**
 * Turn static `<span data-icon="name"></span>` placeholders into real icons.
 * Called once per page so the markup stays free of path data.
 *
 * An element is hydrated exactly once. The `data-icon` attribute stays (the markup contract and
 * the CSS rules still read it) and `data-icon-hydrated` records the work as done — without that
 * marker a second call re-imposed the markup name over an icon the code had already replaced:
 * `setIcon(btn, 'moon')` followed by `hydrateIcons()` flipped the theme button back to
 * "contrast". Newly created placeholders (a language switch may rebuild markup) have no marker,
 * so they are hydrated as before.
 */
export function hydrateIcons(root = document) {
  if (!root || typeof root.querySelectorAll !== 'function') return;
  for (const el of root.querySelectorAll('[data-icon]')) {
    if (el.hasAttribute('data-icon-hydrated')) continue;
    const name = el.getAttribute('data-icon');
    if (!name) continue;
    el.replaceChildren(createIcon(name));
    el.setAttribute('data-icon-hydrated', '');
  }
}

export const ICON_NAMES = Object.keys(ICONS);
