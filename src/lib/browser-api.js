/**
 * Cross-browser WebExtension API wrapper (Chromium MV3 & Firefox MV3)
 * and shared UI helpers (theme auto-sync, toast).
 */
export const extApi = typeof globalThis.browser !== 'undefined'
  ? globalThis.browser
  : globalThis.chrome;

const THEME_ORDER = ['system', 'light', 'dark'];
const THEME_ICONS = { system: '◐', light: '☀', dark: '☾' };

/**
 * True while this page can still talk to its extension (false after the extension was
 * reloaded/updated underneath an already-open tab).
 */
export function isExtensionAlive() {
  try {
    return Boolean(extApi?.runtime?.id);
  } catch (_) {
    return false;
  }
}

/**
 * Safely send a runtime message. Never throws on worker wake-up or context errors;
 * always resolves to `{ ok: boolean, ... }`.
 */
export async function sendMessage(payload) {
  try {
    const res = await extApi.runtime.sendMessage(payload);
    return res ?? { ok: false, error: 'No response from background' };
  } catch (err) {
    return { ok: false, error: err?.message || 'Connection failed' };
  }
}

/**
 * Apply 'system' | 'light' | 'dark' theme to the document root.
 * When set to 'system', removes explicit data-theme override so CSS
 * `@media (prefers-color-scheme: dark)` tracks Browser & OS appearance automatically.
 */
export function applyTheme(theme = 'system') {
  if (typeof document === 'undefined') return;
  if (theme === 'light' || theme === 'dark') {
    document.documentElement.setAttribute('data-theme', theme);
  } else {
    document.documentElement.removeAttribute('data-theme');
  }
}

export function nextTheme(current = 'system') {
  const idx = THEME_ORDER.indexOf(current);
  return THEME_ORDER[(idx + 1) % THEME_ORDER.length];
}

export function getThemeIcon(theme = 'system') {
  return THEME_ICONS[theme] || THEME_ICONS.system;
}

export function getThemeI18nKey(theme = 'system') {
  if (theme === 'light') return 'themeLight';
  if (theme === 'dark') return 'themeDark';
  return 'themeSystem';
}

export function createToast(el, durationMs = 2400) {
  let timer = null;
  return (msg) => {
    if (!el) return;
    el.textContent = msg;
    el.classList.add('show');
    clearTimeout(timer);
    timer = setTimeout(() => el.classList.remove('show'), durationMs);
  };
}

/**
 * Open (or focus) the full reader page, optionally jumping straight to one article.
 * Never throws: any tab/window API failure degrades to opening a fresh tab, because a
 * throw here would abort the popup's `window.close()` and leave the popup stuck open.
 */
/**
 * Find an already-open reader tab.
 *
 * Listing every tab and matching `tab.url` ourselves is deliberately preferred over
 * `tabs.query({ url: ... })`: the URL *filter* needs the "tabs" permission in some
 * browsers, while the URL of the extension's own pages is always readable. A failed
 * lookup would otherwise open a second reader tab on every click.
 */
async function findReaderTab(baseUrl) {
  try {
    const tabs = await extApi.tabs.query({});
    if (!Array.isArray(tabs)) return null;
    return tabs.find((tab) => typeof tab.url === 'string' && tab.url.startsWith(baseUrl)) || null;
  } catch (_) {
    return null;
  }
}

export async function openReaderPage(articleId = '') {
  const baseUrl = extApi.runtime.getURL('reader.html');
  const url = articleId ? `${baseUrl}?article=${encodeURIComponent(articleId)}` : baseUrl;
  const existing = await findReaderTab(baseUrl);

  if (existing && existing.id !== undefined) {
    try {
      let switched = false;
      if (articleId) {
        try {
          const res = await extApi.tabs.sendMessage(existing.id, { type: 'SELECT_ARTICLE', articleId });
          switched = Boolean(res?.ok);
        } catch (_) {
          switched = false;
        }
      }
      await extApi.tabs.update(existing.id, switched ? { active: true } : { active: true, url });
      if (typeof existing.windowId === 'number') {
        try {
          await extApi.windows.update(existing.windowId, { focused: true });
        } catch (_) {
          // Window may already be focused or gone; not fatal.
        }
      }
      return existing;
    } catch (_) {
      // Tab vanished or was not reachable -> fall through and open a new one.
    }
  }

  try {
    return await extApi.tabs.create({ url });
  } catch (_) {
    return null;
  }
}

export async function detectActiveTabFeeds() {
  try {
    const [tab] = await extApi.tabs.query({ active: true, currentWindow: true });
    if (!tab || !tab.id || !tab.url || !/^https?:\/\//i.test(tab.url)) {
      return [];
    }
    const results = await extApi.scripting.executeScript({
      target: { tabId: tab.id },
      func: () => {
        const feedTypes = new Set([
          'application/rss+xml',
          'application/atom+xml',
          'application/feed+json',
        ]);
        const nodes = document.querySelectorAll('link[rel~="alternate"][href]');
        const seen = new Set();
        const found = [];
        for (const el of nodes) {
          const type = (el.getAttribute('type') || '').toLowerCase().split(';')[0].trim();
          if (!feedTypes.has(type)) continue;
          const href = el.getAttribute('href');
          if (!href) continue;
          try {
            const abs = new URL(href, document.baseURI).href;
            if (!/^https?:\/\//i.test(abs) || seen.has(abs)) continue;
            seen.add(abs);
            found.push({
              url: abs,
              title: (el.getAttribute('title') || document.title || abs).trim(),
              type,
            });
          } catch (_) {
            // Ignore malformed URLs
          }
        }
        return found;
      },
    });
    return results?.[0]?.result || [];
  } catch (_) {
    return [];
  }
}
