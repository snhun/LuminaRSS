/**
 * Cross-browser WebExtension API wrapper (Chromium MV3 & Firefox MV3)
 * and shared UI helpers (theme auto-sync, toast).
 */
import { FEED_MIME_TYPES, MAX_TITLE_CHARS, MAX_URL_CHARS } from './parser.js';

export const extApi = typeof globalThis.browser !== 'undefined'
  ? globalThis.browser
  : globalThis.chrome;

const THEME_ORDER = ['system', 'light', 'dark'];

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
 * Whether the extension still holds the host permission it needs to fetch `feeds`.
 *
 * `<all_urls>` is granted at install time, but both browsers let the user revoke it (Firefox's
 * per-site add-on controls, Chromium's "site access"). Without it every fetch rejects with the
 * same "Failed to fetch" a broken network produces, so the reader reports "网络连接失败" for
 * every subscription and the popup claims the page advertises no feed — a diagnosable
 * configuration problem presented as a network outage.
 *
 * "All or nothing" is the wrong question once a user narrows access to *specific* sites
 * (Chromium's "On specific sites"): those feeds are fetchable, but `contains({ origins:
 * ['<all_urls>'] })` answers false, and the whole refresh was refused with "re-grant access" for
 * a configuration that works. So the all-or-nothing answer is asked first (one call, and by far
 * the common case); only when it is false is each feed's own origin asked about, and access to
 * any one of them is enough to run the refresh — the feeds that are not granted then fail
 * individually, which is what the per-feed error list is for.
 *
 * Resolves `true` when the API is unavailable, so an older engine never blocks a refresh on a
 * check it cannot perform.
 *
 * @param {Array<{url?: string}>} [feeds] the subscriptions about to be fetched
 */
export async function hasFeedAccess(feeds = []) {
  // The namespace, not a method lifted off it: both engines bind these APIs, and a detached call
  // throws ("Illegal invocation") — the rule `storage.js` records for `storage.local`, because
  // Firefox injects the API through a proxy that rejects it. Reading the property can itself throw
  // on a page whose extension context is gone, which is the same "no API to ask" case.
  let permissions;
  try {
    permissions = extApi.permissions;
  } catch (_) {
    return true;
  }
  if (typeof permissions?.contains !== 'function') return true;

  const list = Array.isArray(feeds) ? feeds : [];

  // The feeds whose host can be asked about at all. Anything else is a row the refresh will not
  // fetch (a non-http(s) scheme) or one it cannot parse, so it neither holds a grant nor needs one.
  const askable = [];
  for (const feed of list) {
    try {
      const url = new URL(String(feed?.url || ''));
      if (url.protocol === 'http:' || url.protocol === 'https:') askable.push(url);
    } catch (_) {
      // A malformed row is a data problem, not an engine that refused to answer: skip it and let
      // the other feeds decide, rather than reading it as "no access".
    }
  }

  // Nothing needs granting — no subscriptions at all, or none the refresh would fetch. The loop
  // below has nothing to ask about, and answering `false` made the caller report `NO_HOST_ACCESS`:
  // a fresh install, or one whose last feed was just removed, was told to re-grant a permission it
  // never needed, for a refresh that has nothing to fetch.
  if (askable.length === 0) return true;

  // Whether any question was answered at all.
  //
  // A throw means "this engine could not answer", which is neither a grant nor a refusal. The old
  // code had the two catches disagree: a throw on the all-URLs query returned `true` (= "access
  // held"), while a throw on a per-feed query was skipped — and because the first one returned
  // early, the whole per-feed fallback was unreachable whenever the binding rejected the detached
  // call, which is what a bound API does. So a revoked grant was reported as a grant, the refresh
  // gate passed, every feed then failed with "Failed to fetch", and the reader described a
  // permission problem as a network outage — the exact confusion this function exists to remove.
  //
  // Now: an answered `true` is a grant; if every question that got an answer was answered `false`
  // the answer is `false`; only an install where *no* question could be answered (a broken or
  // older binding) falls through to `true`, so a check that cannot run never blocks a refresh it
  // cannot vet.
  let answered = false;

  try {
    if (await permissions.contains({ origins: ['<all_urls>'] })) return true;
    answered = true;
  } catch (_) {
    // The engine did not answer, so nothing was learned from this call. The per-feed questions
    // below are still worth asking: a binding can refuse one query and answer another.
  }

  for (const url of askable) {
    try {
      // The pattern's host part is `protocol` + `hostname`, not `url.origin`: a match pattern's
      // host may not carry a port (MDN, Match patterns), and a granted host permission is stored
      // without one (`http://host/*` covers every port). Building it from `origin` therefore made
      // the question unanswerable for every self-hosted reader on `:8080`/`:3000`/`:1200` —
      // Chromium rejects the pattern outright, Gecko parses it and matches no URL — so the
      // narrowed-access fallback silently failed for exactly the users it was added for.
      // `URL.hostname` keeps an IPv6 literal's brackets, which is also what a pattern needs.
      if (await permissions.contains({ origins: [`${url.protocol}//${url.hostname}/*`] })) return true;
      answered = true;
    } catch (_) {
      // This engine refused the query: nothing was learned about this feed, but the next one may
      // still be answerable, so keep going instead of returning on the first refusal.
    }
  }
  return !answered;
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
    timer = setTimeout(() => {
      el.classList.remove('show');
      // Clearing the text is not cosmetic.
      //
      // `#toast` is `role="status" aria-live="polite"`, and hiding it only drops a class that
      // sets `opacity: 0` — the node stays laid out and *in the accessibility tree*, so the last
      // message ("已成功订阅「…」", "操作失败，请稍后重试") lingered as page content a screen-reader
      // user would still encounter, with nothing saying it was a past transient status. It also
      // makes a repeated message a real content change again: assigning the same string left the
      // live region unchanged, so the second identical toast ("已是最新，暂无新文章" after clicking
      // 刷新 twice) had nothing new to announce.
      el.textContent = '';
    }, durationMs);
  };
}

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

/**
 * An open/focus in flight, and the article id it is honouring.
 *
 * `openReaderPage` has to *look* for a reader tab before it can create one, and a double-click
 * (or Enter plus click) runs both lookups before either has created anything: both see "no
 * reader tab yet" and both open one, leaving two readers whose optimistic flag queues and
 * auto-read batches know nothing about each other.
 *
 * The in-flight id is tracked so joining does not silently drop it: the toolbar click opens the
 * reader with *no* article, and a popup click for a specific one can arrive while that is still
 * running. Returning the bare in-flight promise in that case opened the plain reader and lost
 * the deep link.
 */
let openingReader = null;
let openingReaderArticle = '';

/**
 * Open (or focus) the full reader page, optionally jumping straight to one article.
 * Never throws: any tab/window API failure degrades to opening a fresh tab, because a
 * throw here would abort the popup's `window.close()` and leave the popup stuck open.
 */
export function openReaderPage(articleId = '') {
  if (openingReader) {
    const pending = openingReaderArticle;
    // Joining the same request (or one that carries no article) needs no follow-up. A *different*
    // article has to be honoured once the tab exists, which is exactly what a second
    // `openReaderPageOnce` does — by then the lookup finds the tab and sends SELECT_ARTICLE.
    return openingReader.then((tab) => (
      articleId && articleId !== pending ? openReaderPageOnce(articleId) : tab
    ));
  }
  const job = openReaderPageOnce(articleId).finally(() => {
    openingReader = null;
    openingReaderArticle = '';
  });
  openingReader = job;
  openingReaderArticle = articleId;
  return job;
}

async function openReaderPageOnce(articleId = '') {
  // `runtime.getURL` sits outside the tab-API try below and throws once the extension has been
  // reloaded or updated underneath an open page. The popup calls this right before
  // `window.close()`, so a throw there was an unhandled rejection: a dead click with the popup
  // stuck open. Resolving to null lets the caller close the popup either way.
  let baseUrl;
  try {
    baseUrl = extApi.runtime.getURL('reader.html');
  } catch (_) {
    return null;
  }
  // Address of a reader that has to be loaded from scratch (no tab yet, or one that could
  // not be reached). A tab that already shows the reader and answered the message must not
  // be navigated: a plain `reader.html` URL reloaded the page and discarded the article the
  // user was reading.
  const deepLinkUrl = articleId ? `${baseUrl}?article=${encodeURIComponent(articleId)}` : baseUrl;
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
      } else {
        // No article to jump to: this is the popup's plain "open full reader". A reader tab
        // that is already open already ran `applyOpeningView` at *its* first load, so without
        // this it stayed wherever the user had last navigated and the "start on unread"
        // preference looked broken. A fresh tab below gets the view from its own first load,
        // so this message is only needed on the reuse path. Best-effort: a reader that is
        // still booting simply answers later or not at all.
        try {
          await extApi.tabs.sendMessage(existing.id, { type: 'SHOW_OPENING_VIEW' });
        } catch (_) {
          // Reader not reachable yet; it will land on the right view when it finishes loading.
        }
      }
      // `switched` is false when the reader did not confirm the jump (still booting, or
      // reloaded underneath us): only then does a navigation help. With no article id at
      // all the tab is already showing the right page, so it is merely focused.
      const navigateTo = articleId && !switched ? deepLinkUrl : '';
      await extApi.tabs.update(existing.id, navigateTo ? { active: true, url: navigateTo } : { active: true });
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
    return await extApi.tabs.create({ url: deepLinkUrl });
  } catch (_) {
    return null;
  }
}

/**
 * Feeds advertised by the page in the active tab.
 *
 * Returns `null` when the page cannot be inspected at all (nothing to report), and an array
 * otherwise — an empty array means "inspected, the page advertises no feed", which the popup
 * shows as a hint instead of an empty panel.
 */
export async function detectActiveTabFeeds() {
  try {
    const [tab] = await extApi.tabs.query({ active: true, currentWindow: true });
    if (!tab || !tab.id || typeof tab.url !== 'string' || !/^https?:\/\//i.test(tab.url)) {
      return null;
    }
    const results = await extApi.scripting.executeScript({
      target: { tabId: tab.id },
      // `func` is serialised and runs in the *page's* context, so it cannot close over module
      // scope: the type list and the field caps are passed in as arguments instead of being
      // copied inline. The inline copy had already drifted from `parser.js` (it was missing the
      // RDF/XML labels), and the caps were duplicated as literals here — so changing a limit in
      // `parser.js` silently left the sniffer enforcing the old one, while README says the two
      // apply the same limits to the same fields. The MIME-type cap stays a local constant: it is
      // a property of this function, not a parser limit (the parser has no type field).
      args: [FEED_MIME_TYPES, MAX_TITLE_CHARS, MAX_URL_CHARS],
      func: (feedMimeTypes, maxTitleChars, maxUrlChars) => {
        const FEED_TYPES = new Set(feedMimeTypes);
        // Anything else is only a guess, so it has to look like a feed by path as well.
        const FEED_PATH_RE = /(^|\/)(feed|rss|atom|index\.xml|feed\.xml|rss\.xml|atom\.xml|feed\.json)\/?$/i;
        const MAX = 8;
        // Every one of these strings is chosen by the *page*, and it crosses into the popup.
        //
        // Without a cap, eight `<a href="/feed" title="…">` (or one anchor wrapping the whole
        // body, whose `textContent` becomes the title) carried tens of megabytes into the popup's
        // renderer on a single toolbar click — no code execution, but a frozen or killed popup.
        // The caps are the same ones the parser applies to the same fields on the way in.
        const MAX_TITLE = maxTitleChars;
        const MAX_URL = maxUrlChars;
        const MAX_TYPE = 64;
        const clamp = (value, limit) => String(value ?? '').slice(0, limit);
        const seen = new Set();
        const found = [];
        const add = (href, title, type) => {
          if (found.length >= MAX || !href) return;
          try {
            const abs = new URL(clamp(href, MAX_URL), document.baseURI).href;
            if (!/^https?:\/\//i.test(abs) || abs.length > MAX_URL || seen.has(abs)) return;
            seen.add(abs);
            found.push({
              url: abs,
              title: clamp(title, MAX_TITLE).trim() || abs,
              type: clamp(type, MAX_TYPE),
            });
          } catch (_) {
            // Malformed URL: ignore this candidate.
          }
        };

        // 1. the authoritative declaration
        for (const el of document.querySelectorAll('link[rel~="alternate"][href]')) {
          const type = (el.getAttribute('type') || '').toLowerCase().split(';')[0].trim();
          if (!FEED_TYPES.has(type)) continue;
          add(el.getAttribute('href'), el.getAttribute('title') || document.title, type);
        }

        // 2. feeds that are only linked in the page body/footer (`<a href="/feed">`)
        for (const el of document.querySelectorAll('a[href]')) {
          if (found.length >= MAX) break;
          const type = (el.getAttribute('type') || '').toLowerCase().split(';')[0].trim();
          let pathname = '';
          try {
            pathname = new URL(el.getAttribute('href'), document.baseURI).pathname;
          } catch (_) {
            continue;
          }
          if (!FEED_TYPES.has(type) && !FEED_PATH_RE.test(pathname)) continue;
          add(el.getAttribute('href'), el.getAttribute('title') || el.textContent, type);
        }

        return found;
      },
    });
    const found = results?.[0]?.result;
    return Array.isArray(found) ? found : null;
  } catch (_) {
    return null;
  }
}
