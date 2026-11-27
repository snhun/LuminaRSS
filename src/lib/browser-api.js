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

export function watchSystemTheme(getCurrentTheme) {
  if (typeof window === 'undefined' || !window.matchMedia) return;
  const mq = window.matchMedia('(prefers-color-scheme: dark)');
  mq.addEventListener?.('change', () => {
    if (getCurrentTheme() === 'system') applyTheme('system');
  });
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

export async function openReaderPage(queryParams = '') {
  const url = extApi.runtime.getURL(`reader.html${queryParams}`);
  const tabs = await extApi.tabs.query({ url: extApi.runtime.getURL('reader.html*') });
  if (tabs && tabs.length > 0) {
    const existing = tabs[0];
    await extApi.tabs.update(existing.id, { active: true, url });
    if (existing.windowId !== undefined) {
      await extApi.windows.update(existing.windowId, { focused: true }).catch(() => {});
    }
    return existing;
  }
  return await extApi.tabs.create({ url });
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
        const selectors = [
          'link[rel~="alternate"][type="application/rss+xml"]',
          'link[rel~="alternate"][type="application/atom+xml"]',
          'link[rel~="alternate"][type="application/feed+json"]',
          'link[rel~="alternate"][type="application/json"]',
          'link[rel~="alternate"][type="text/xml"]',
          'link[rel~="alternate"][type="application/xml"]',
        ];
        const nodes = document.querySelectorAll(selectors.join(','));
        const seen = new Set();
        const found = [];
        for (const el of nodes) {
          const href = el.getAttribute('href');
          if (!href) continue;
          try {
            const abs = new URL(href, document.baseURI).href;
            if (seen.has(abs)) continue;
            seen.add(abs);
            found.push({
              url: abs,
              title: (el.getAttribute('title') || document.title || abs).trim(),
              type: el.getAttribute('type') || 'rss',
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
