/**
 * Reader smoke test: executes src/reader.js against a minimal DOM shim so UI wiring,
 * render passes and click handlers are actually exercised (they are not reachable from
 * the pure-module tests). Fails on any handler error, which surfaces as a toast.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { installGlobals } from './dom-shim.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const html = fs.readFileSync(path.join(ROOT, 'src/reader.html'), 'utf8');

// ---------------------------------------------------------------- storage mock
const store = new Map();
const now = Date.now();
store.set('settings', {
  lang: 'zh_CN',
  theme: 'system',
  fontSize: 'medium',
  contentWidth: 'medium',
  clickAction: 'popup',
  listCollapsed: true,
  columnWidths: { sidebar: 260, list: 340 },
  refreshInterval: 30,
  notifyNew: false,
  autoMarkRead: true,
  maxArticlesPerFeed: 80,
});
store.set('feeds', [
  {
    id: 'f1', url: 'https://a.test/rss', title: 'A 订阅源', folder: '科技',
    icon: '', etag: '', lastModified: '', lastFetched: 0, lastError: '', failCount: 0,
  },
  {
    id: 'f2', url: 'https://b.test/rss', title: 'B 订阅源', folder: '科技',
    icon: '', etag: '', lastModified: '', lastFetched: 0, lastError: 'HTTP 404', failCount: 3,
  },
]);
store.set('articles', [
  {
    id: 'a1', feedId: 'f1', title: '第一篇文章', link: 'https://a.test/1',
    excerpt: '摘要一', author: '作者', publishedAt: now - 60_000, read: false, starred: false,
  },
  {
    id: 'a2', feedId: 'f1', title: '第二篇文章', link: 'https://a.test/2',
    excerpt: '摘要二', author: '', publishedAt: now - 3_600_000, read: true, starred: true,
  },
]);
store.set('filterRules', []);

const sent = [];
const storageListeners = [];
// Every `storage.local.get` is counted: the flags-only fast path must not read the store.
let storageReads = 0;

globalThis.chrome = {
  runtime: {
    id: 'test-extension',
    getURL: (p) => `chrome-extension://test/${p}`,
    sendMessage: async (message) => {
      sent.push(message);
      if (message?.type === 'UPDATE_SETTINGS') {
        // Deep-merge the two nested fields the way `saveSettings()` does. A shallow spread here
        // would replace the whole `builtinRuleState` map and hide the very race the concurrent
        // toggle test exists to catch.
        const patch = message.settings || {};
        const stored = store.get('settings') || {};
        // `builtinRuleEdits` is reconciled entry by entry, exactly like `saveSettings()` does:
        // an explicit `null` removes that rule's override, an absent key leaves it alone. A
        // shallow spread here would hide the "恢复默认 does nothing" defect this mock exists to
        // be able to catch.
        const edits = { ...(stored.builtinRuleEdits || {}) };
        for (const [ruleId, edit] of Object.entries(patch.builtinRuleEdits || {})) {
          if (edit === null) delete edits[ruleId];
          else if (edit && typeof edit === 'object') edits[ruleId] = edit;
        }
        const next = {
          ...stored,
          ...patch,
          columnWidths: { ...(stored.columnWidths || {}), ...(patch.columnWidths || {}) },
          builtinRuleState: {
            ...(stored.builtinRuleState || {}),
            ...(patch.builtinRuleState || {}),
          },
          builtinRuleEdits: edits,
        };
        store.set('settings', next);
        return { ok: true, settings: next };
      }
      return { ok: true };
    },
    onMessage: { addListener() {} },
    onInstalled: { addListener() {} },
    onStartup: { addListener() {} },
  },
  storage: {
    local: {
      async get(keys) {
        storageReads += 1;
        if (keys === null || keys === undefined) return Object.fromEntries(store);
        const list = Array.isArray(keys) ? keys : [keys];
        const out = {};
        for (const key of list) if (store.has(key)) out[key] = store.get(key);
        return out;
      },
      async set(obj) {
        for (const [key, value] of Object.entries(obj)) store.set(key, value);
        // Real `chrome.storage.onChanged` events carry `{newValue}`; the reader relies on it
        // to apply a flags write without re-reading the store.
        for (const fn of storageListeners) {
          fn(Object.fromEntries(Object.keys(obj).map((k) => [k, { newValue: obj[k] }])), 'local');
        }
      },
      async remove(keys) {
        for (const key of Array.isArray(keys) ? keys : [keys]) store.delete(key);
      },
      async getKeys() { return [...store.keys()]; },
      async getBytesInUse() { return 1024; },
    },
    onChanged: { addListener(fn) { storageListeners.push(fn); } },
  },
  action: {
    setBadgeText: async () => {},
    setBadgeBackgroundColor: async () => {},
    setBadgeTextColor: async () => {},
    setPopup: async () => {},
    onClicked: { addListener() {} },
  },
  alarms: { get: async () => undefined, create: async () => {}, clear: async () => {}, onAlarm: { addListener() {} } },
  notifications: { create: async () => {}, onClicked: { addListener() {} } },
  tabs: { query: async () => [], update: async () => ({}), create: async () => ({ id: 1 }), sendMessage: async () => ({ ok: true }) },
  windows: { update: async () => ({}) },
  scripting: { executeScript: async () => [] },
};

// ---------------------------------------------------------------- DOM + module
const { doc } = installGlobals({ html, url: 'chrome-extension://test/reader.html' });

const handlerErrors = [];
const originalError = console.error;
console.error = (...args) => {
  if (String(args[0]).includes('[Lumina RSS]')) handlerErrors.push(args[1]);
  originalError(...args);
};

const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

await import('../src/reader.js');
await tick(20);

const toast = doc.getElementById('toast');
const byId = (id) => doc.getElementById(id);

function assertNoToast(label) {
  assert.equal(
    toast.textContent,
    '',
    `${label} must not surface an error toast (got "${toast.textContent}")`
  );
  assert.equal(handlerErrors.length, 0, `${label} threw: ${handlerErrors.map(String).join(' | ')}`);
}

// ---------------------------------------------------------------- initial render
assert.equal(byId('feedTree').querySelectorAll('.feed-row[data-feed-id]').length, 2, 'sidebar renders every feed');
const errorDot = byId('feedTree').querySelector('.feed-error-dot');
assert.ok(errorDot, 'a failing feed shows an error marker');
assert.equal(errorDot.textContent, '3', 'the marker counts consecutive failures');
assert.ok(errorDot.classList.contains('is-persistent'), 'a long-running failure is escalated');
assert.ok(
  errorDot.getAttribute('title').includes('服务器返回 404'),
  'the tooltip shows the error in the UI language, not the stored English token'
);
assert.equal(byId('countAll').textContent, '2');
assert.equal(byId('countUnread').textContent, '1');
// The row badge is an unread count while the list header counts the whole section, so the row
// says which one it is — in its accessible name and in the tooltip.
const f1Row = byId('feedTree').querySelector('[data-feed-id="f1"]');
const f2Row = byId('feedTree').querySelector('[data-feed-id="f2"]');
assert.equal(f1Row.getAttribute('aria-label'), 'A 订阅源 · 1 篇未读', 'the row name explains its badge');
assert.match(f1Row.querySelector('.feed-name').title, /1 篇未读/, 'and so does the tooltip');
assert.equal(
  f2Row.getAttribute('aria-label'),
  'B 订阅源 · 服务器返回 404',
  'a failing feed says so in the same name'
);
assert.equal(byId('articleList').querySelectorAll('.article-card[data-article-id]').length, 2, 'list should render both cards');
// Card anatomy: meta row (feed + time), star, title, excerpt — the "·" separator is CSS only.
const firstCard = byId('articleList').querySelector('.article-card[data-article-id]');
assert.ok(firstCard.querySelector('.card-meta [data-card-time]'), 'the card shows its time');
assert.equal(
  [...firstCard.querySelectorAll('span')].some((el) => el.textContent === '·'),
  false,
  'the separator is drawn by CSS, not by an extra node'
);
assert.ok(firstCard.querySelector('.card-excerpt'), 'a card with an excerpt renders it');
assert.equal(byId('listCount').textContent, '2', 'the header shows how many articles match');

// Cards are operable without a mouse. Every other interactive row (feed rows, rule rows, popup
// items) already sets `tabIndex = 0`; cards were the exception, so a keyboard-only user could
// only reach an article by knowing the J/K shortcuts — Tab never landed on one.
const allCards = [...byId('articleList').querySelectorAll('.article-card[data-article-id]')];
for (const card of allCards) {
  assert.equal(card.tabIndex, 0, 'a card is in the tab order');
  assert.equal(card.getAttribute('role'), 'button', 'and announces itself as a button');
  assert.ok(card.getAttribute('aria-label'), 'and has a name that is more than concatenated text');
}
assert.match(allCards[0].getAttribute('aria-label'), /·/, 'the name separates title, source and state');
for (const id of ['feedModal', 'filterModal', 'settingsModal']) {
  assert.equal(byId(id).hidden, true, `${id} must start closed`);
}
assert.equal(byId('listControls').hidden, true, 'controls start collapsed');
assert.equal(byId('controlsToggle').classList.contains('is-collapsed'), true);
assert.equal(byId('controlsToggle').getAttribute('aria-expanded'), 'false');
assert.ok(byId('controlsToggle').querySelector('svg'), 'the toggle renders an SVG chevron');
assert.equal(
  byId('appShell').style.getPropertyValue('--sidebar-w'),
  '260px',
  'saved pane widths must be applied on load'
);
assert.ok(
  byId('articleReader').classList.contains('width-medium'),
  'saved article width must be applied on load'
);
assert.equal(
  byId('appShell').classList.contains('narrow-sidebar'),
  false,
  'a 260px sidebar keeps the wordmark'
);
assertNoToast('initial render');

// The row tooltip names the feed, its address, the last refresh and the last failure; it is
// rebuilt on hover so it cannot go stale between sidebar repaints.
const failingName = byId('feedTree').querySelector('[data-feed-id="f2"] .feed-name');
assert.match(failingName.getAttribute('title'), /https:\/\/b\.test\/rss/);
assert.match(failingName.getAttribute('title'), /服务器返回 404/, 'the tooltip explains the failure in zh');
store.set('feeds', store.get('feeds').map((f) => (
  f.id === 'f2' ? { ...f, lastFetched: Date.now() - 5 * 60_000 } : f
)));
for (const listener of storageListeners) listener({ feeds: {} }, 'local');
await tick(200);
const hoverTarget = byId('feedTree').querySelector('[data-feed-id="f2"] .feed-name');
byId('feedTree').dispatchEvent({ type: 'mouseover', target: hoverTarget });
assert.match(
  hoverTarget.getAttribute('title'),
  /上次刷新：5 分钟前/,
  'hovering refreshes the tooltip with the new last-refresh time'
);
assertNoToast('feed tooltip');

// ---------------------------------------------------------------- interactions
byId('controlsToggle').dispatchEvent({ type: 'click' });
await tick(10);
assert.equal(byId('listControls').hidden, false, 'toggle expands the controls');
assertNoToast('collapse toggle');

byId('langQuickBtn').dispatchEvent({ type: 'click' });
await tick(10);
assert.equal(byId('langQuickBtn').textContent, '中文', 'language switch flips the label');
assert.ok(byId('currentViewTitle').textContent.includes('Articles') || byId('currentViewTitle').textContent.length > 0);
assertNoToast('language switch');

byId('langQuickBtn').dispatchEvent({ type: 'click' });
await tick(10);
assertNoToast('language switch back');

const card = byId('articleList').querySelector('.article-card[data-article-id]');
card.dispatchEvent({ type: 'click', target: card });
await tick(20);
assert.equal(byId('articleReader').hidden, false, 'selecting an article opens the reader pane');
assert.equal(doc.title, '第一篇文章 · 流光 RSS', 'the tab title follows the open article');
assertNoToast('article selection');

byId('markAllReadBtn').dispatchEvent({ type: 'click' });
await tick(20);
assert.equal(byId('countUnread').textContent, '0', 'mark-all-read clears the unread count');
assertNoToast('mark all read');

byId('settingsBtn').dispatchEvent({ type: 'click' });
await tick(10);
assert.equal(byId('settingsModal').hidden, false, 'settings modal opens');
assert.match(
  byId('storageSummary').textContent,
  /2 篇文章 · 2 个订阅源 · 本地占用 1\.0 KB/,
  'settings report the stored article/feed counts and the store size'
);
assertNoToast('open settings');

byId('saveSettingsBtn').dispatchEvent({ type: 'click' });
await tick(20);
assertNoToast('save settings');

byId('settingsBtn').dispatchEvent({ type: 'click' });
await tick(10);
assert.equal(byId('settingContentWidth').value, 'medium', 'settings show the stored article width');
assert.equal(byId('settingClickAction').value, 'popup', 'settings show the stored click action');
byId('settingContentWidth').value = 'wide';
byId('settingClickAction').value = 'reader';
byId('saveSettingsBtn').dispatchEvent({ type: 'click' });
await tick(30);
assert.ok(
  byId('articleReader').classList.contains('width-wide'),
  'saved article width must take effect immediately'
);
assert.equal(store.get('settings').contentWidth, 'wide', 'article width must be persisted');
assert.equal(store.get('settings').clickAction, 'reader', 'click action must be persisted');

// Re-opening the modal must show what was saved, not the first option
byId('settingsBtn').dispatchEvent({ type: 'click' });
await tick(10);
assert.equal(byId('settingContentWidth').value, 'wide');
assert.equal(byId('settingClickAction').value, 'reader');
assertNoToast('settings round trip');

// One Escape closes a dialog even from a field inside it, and focus lands in the dialog
byId('settingsBtn').dispatchEvent({ type: 'click' });
await tick(10);
assert.equal(doc.activeElement, byId('settingFontSize'), 'opening settings moves focus into the dialog');
doc.dispatchEvent({ type: 'keydown', key: 'Escape' });
await tick(10);
assert.equal(byId('settingsModal').hidden, true, 'Esc closes the dialog in one press');
byId('filterRulesBtn').dispatchEvent({ type: 'click' });
await tick(10);
byId('filterPatternInput').focus();
doc.dispatchEvent({ type: 'keydown', key: 'Escape' });
await tick(10);
assert.equal(byId('filterModal').hidden, true, 'Esc closes the rules dialog from its input');
assertNoToast('escape closes dialogs');

// Tab stays inside an open dialog instead of walking into the page behind the backdrop.
byId('settingsBtn').dispatchEvent({ type: 'click' });
await tick(10);
const settingsModalEl = byId('settingsModal');
const firstControl = settingsModalEl.querySelector('button');
byId('saveSettingsBtn').focus();
settingsModalEl.dispatchEvent({ type: 'keydown', key: 'Tab' });
assert.equal(doc.activeElement, firstControl, 'Tab from the last control wraps to the first');
// A press that starts inside the dialog and ends on the backdrop must not discard the form.
const settingsCard = settingsModalEl.querySelector('.modal-card');
settingsCard.dispatchEvent({ type: 'pointerdown', target: settingsCard });
settingsModalEl.dispatchEvent({ type: 'click', target: settingsModalEl });
await tick(10);
assert.equal(settingsModalEl.hidden, false, 'a selection drag that ends on the backdrop keeps the dialog');
settingsModalEl.dispatchEvent({ type: 'pointerdown', target: settingsModalEl });
settingsModalEl.dispatchEvent({ type: 'click', target: settingsModalEl });
await tick(10);
assert.equal(settingsModalEl.hidden, true, 'a real backdrop press still closes it');
assertNoToast('dialog focus and backdrop');

// Every icon is inline SVG (no text glyphs, no emoji) and every placeholder is hydrated
const { ICON_NAMES, createIcon, themeIconName } = await import('../src/lib/icons.js');
assert.ok(ICON_NAMES.length >= 12, 'the icon set is defined');
for (const name of ICON_NAMES) {
  const svg = createIcon(name);
  assert.equal(svg.tagName, 'SVG', `${name} builds an <svg>`);
  assert.ok(svg.childNodes.length > 0, `${name} has geometry`);
}
assert.equal(themeIconName('light'), 'sun');
assert.equal(themeIconName('dark'), 'moon');
assert.equal(themeIconName('system'), 'contrast');

const placeholders = doc.querySelectorAll('[data-icon]');
assert.ok(placeholders.length >= 8, 'the markup declares its icons');
for (const el of placeholders) {
  assert.ok(el.querySelector('svg'), `icon "${el.getAttribute('data-icon')}" was not hydrated`);
}
assert.ok(byId('feedTree').querySelector('.feed-icon-btn .feed-favicon'), 'the feed icon is rendered');
assert.equal(
  byId('feedTree').querySelectorAll('.feed-actions').length,
  0,
  'the hover action buttons moved into the right-click menu'
);
assert.ok(byId('articleList').querySelector('.card-star-btn svg'), 'generated star buttons use SVG');
for (const id of ['refreshAllBtn', 'settingsBtn', 'importOpmlBtn', 'exportOpmlBtn', 'themeQuickBtn']) {
  assert.ok(byId(id).querySelector('svg'), `${id} renders an icon`);
  assert.equal(byId(id).textContent.trim(), '', `${id} carries no text glyph`);
}

// Live preview, cancel revert, and survival across a storage-driven reload
byId('settingContentWidth').value = 'narrow';
byId('settingContentWidth').dispatchEvent({ type: 'change' });
await tick(5);
assert.ok(byId('articleReader').classList.contains('width-narrow'), 'width previews immediately');
doc.querySelector('[data-close="settingsModal"]').dispatchEvent({ type: 'click' });
await tick(5);
assert.ok(byId('articleReader').classList.contains('width-wide'), 'cancel restores the saved width');

byId('settingsBtn').dispatchEvent({ type: 'click' });
await tick(10);
byId('settingContentWidth').value = 'narrow';
byId('saveSettingsBtn').dispatchEvent({ type: 'click' });
await tick(30);
assert.equal(store.get('settings').contentWidth, 'narrow', 'saved width is stored');
for (const listener of storageListeners) listener({ settings: {} }, 'local');
await tick(200);
assert.ok(byId('articleReader').classList.contains('width-narrow'), 'saved width survives a reload');
assertNoToast('content width round trip');

byId('filterRulesBtn').dispatchEvent({ type: 'click' });
await tick(10);
assert.equal(byId('filterModal').hidden, false, 'filter modal opens');
assertNoToast('open filter rules');

// Built-in rule pack: listed, individually switchable, never deletable
const builtinRows = byId('filterBuiltinList').querySelectorAll('.filter-rule-item');
assert.equal(builtinRows.length, 5, 'the whole built-in pack is listed');
assert.equal(
  byId('filterBuiltinList').querySelectorAll('[data-rule-action="delete"]').length,
  0,
  'built-in rules carry no delete button'
);
assert.ok(Number(byId('filterRuleCount').textContent) >= 3, 'the rule badge counts the active built-ins');
assert.match(
  byId('filterRulesBtn').getAttribute('aria-label') || '',
  /过滤规则：共 \d+ 条生效（内置 \d+ 条）/,
  'the badge spells out how much of it is the shipped pack: a bare number on a fresh install reads like rules the user made'
);
const adRow = byId('filterBuiltinList').querySelector('[data-rule-id="builtinAd"]');
assert.ok(adRow, 'the ads rule is rendered');
assert.ok(adRow.classList.contains('is-builtin'), 'built-in rows are marked for styling');
const adToggle = adRow.querySelector('input[data-builtin-action="toggle"]');
assert.equal(adToggle.checked, true, 'the ads rule is on by default');
adToggle.checked = false;
adToggle.dispatchEvent({ type: 'change' });
await tick(30);
assert.equal(
  store.get('settings').builtinRuleState.builtinAd,
  false,
  'switching a built-in rule off is persisted to settings'
);
assert.ok(
  byId('filterBuiltinList').querySelector('[data-rule-id="builtinAd"]').classList.contains('is-disabled'),
  'the disabled row is struck through'
);
const adToggleAgain = byId('filterBuiltinList')
  .querySelector('[data-rule-id="builtinAd"]')
  .querySelector('input[data-builtin-action="toggle"]');
adToggleAgain.checked = true;
adToggleAgain.dispatchEvent({ type: 'change' });
await tick(30);
assert.equal(store.get('settings').builtinRuleState.builtinAd, true, 'switching it back on is persisted');
assert.ok(
  !byId('filterBuiltinList').querySelector('[data-rule-id="builtinAd"]').classList.contains('is-disabled'),
  'the row is active again'
);
assertNoToast('toggle a built-in rule');

// Two toggles a moment apart must both survive. The handler used to post the whole
// `builtinRuleState` map built from the settings as they were when the click was handled, so the
// second message carried the first rule's *old* value; `saveSettings()` deep-merges the field, so
// the second one won wholesale and the first switch silently reverted. Only the key that changed
// is sent now, which makes the two writes order-independent.
{
  // An explicit map is what any profile that has ever toggled a rule holds. Without one, the
  // "whole map" write and the "one key" write happen to agree, and the race is invisible.
  store.get('settings').builtinRuleState = { builtinAd: true, builtinPromo: true };
  for (const listener of storageListeners) listener({ settings: {} }, 'local');
  await tick(200);
  const otherRow = byId('filterBuiltinList').querySelector('[data-rule-id="builtinPromo"]');
  const adRowNow = byId('filterBuiltinList').querySelector('[data-rule-id="builtinAd"]');
  if (otherRow && adRowNow) {
    const adBox = adRowNow.querySelector('input[data-builtin-action="toggle"]');
    const otherBox = otherRow.querySelector('input[data-builtin-action="toggle"]');
    adBox.checked = false;
    adBox.dispatchEvent({ type: 'change' });
    // Deliberately not awaited: both writes are in flight together, which is the failing case.
    otherBox.checked = !otherBox.checked;
    otherBox.dispatchEvent({ type: 'change' });
    await tick(60);
    const persisted = store.get('settings').builtinRuleState;
    assert.equal(persisted.builtinAd, false, 'the first toggle is not undone by the second one');
    assert.equal(
      persisted.builtinPromo,
      otherBox.checked,
      'and the second toggle landed too'
    );
    // Restore the shipped default (every switch on): the "N/5 active" summary further down
    // counts them, and this block is the only place that turns two of them off.
    store.get('settings').builtinRuleState = { builtinAd: true, builtinPromo: true, builtinSpamTag: true };
    for (const listener of storageListeners) listener({ settings: {} }, 'local');
    await tick(200);
  }
}

// The built-in pack has no master switch any more: its per-rule switches are the only control,
// and the settings panel no longer carries a second, redundant on/off for the whole group.
assert.equal(
  byId('filterBuiltinList').querySelector('input[data-builtin-action="toggle"]').disabled,
  false,
  'per-rule switches are always operable'
);
assertNoToast('built-in rules stay switchable');

byId('searchInput').value = '第一';
byId('searchInput').dispatchEvent({ type: 'input' });
await tick(200);
assertNoToast('search input');

// Feed icons can be turned off: every row then uses the neutral RSS glyph
byId('settingsBtn').dispatchEvent({ type: 'click' });
await tick(10);
byId('settingShowFavicons').checked = false;
byId('saveSettingsBtn').dispatchEvent({ type: 'click' });
await tick(40);
assert.equal(store.get('settings').showFavicons, false, 'the favicon toggle is persisted');
assert.ok(
  byId('feedTree').querySelectorAll('.feed-favicon-fallback').length >= 1,
  'rows fall back to the neutral RSS glyph'
);
assert.equal(
  byId('feedTree').querySelectorAll('img.feed-favicon').length,
  0,
  'no remote favicons are requested while the toggle is off'
);
assertNoToast('favicon toggle');
byId('settingsBtn').dispatchEvent({ type: 'click' });
await tick(10);
byId('settingShowFavicons').checked = true;
byId('saveSettingsBtn').dispatchEvent({ type: 'click' });
await tick(40);
assert.ok(byId('feedTree').querySelectorAll('img.feed-favicon').length >= 1, 'icons come back');

// A narrow window shrinks the split so the reading column keeps its documented floor — the side
// panes may go below their *drag* floors, which exist to keep a stored choice usable — while the
// stored widths stay untouched and the header switches into compact mode.
const widthVar = (name) => parseInt(byId('appShell').style.getPropertyValue(name), 10);
const readingWidth = () => 820 - widthVar('--sidebar-w') - widthVar('--list-w') - 20;
globalThis.window.innerWidth = 820;
doc.dispatchEvent({ type: 'resize' });
await tick(30);
assert.equal(readingWidth(), 360, 'the article column keeps its 360px floor');
assert.ok(widthVar('--sidebar-w') >= 120 && widthVar('--list-w') >= 120, 'neither pane collapses to nothing');
assert.deepEqual(store.get('settings').columnWidths, { sidebar: 260, list: 340 }, 'the stored split is never rewritten');
assert.equal(byId('appShell').classList.contains('narrow-sidebar'), true, 'narrow sidebar switches the header to compact');
// Far below the floor the panes stop shrinking; the article column simply gets the remainder.
globalThis.window.innerWidth = 600;
doc.dispatchEvent({ type: 'resize' });
await tick(30);
assert.equal(widthVar('--sidebar-w'), 120, 'a side pane stops at the hard display floor');
assert.equal(widthVar('--list-w'), 120);
globalThis.window.innerWidth = 1440;
doc.dispatchEvent({ type: 'resize' });
await tick(30);
assert.equal(byId('appShell').classList.contains('narrow-sidebar'), false, 'widening restores the wordmark');
assert.deepEqual(
  [widthVar('--sidebar-w'), widthVar('--list-w')],
  [260, 340],
  'and the stored split comes back unchanged'
);

// Repeated arrow presses on a divider have to accumulate: they used to restart from the last
// *persisted* width, so holding the key moved the pane exactly one step.
byId('resizeSidebar').dispatchEvent({ type: 'keydown', key: 'ArrowRight' });
byId('resizeSidebar').dispatchEvent({ type: 'keydown', key: 'ArrowRight' });
await tick(20);
assert.equal(
  byId('appShell').style.getPropertyValue('--sidebar-w'),
  '292px',
  'two presses move two steps (260 + 16 + 16)'
);
await tick(450);
assert.equal(store.get('settings').columnWidths.sidebar, 292, 'and the final width is persisted once');

// The panel reports real hits, so an over-eager rule is visible before it is annoying
store.set('articles', [
  ...store.get('articles'),
  {
    id: 'a3', feedId: 'f1', title: '[推广] 加群领福利', link: 'https://a.test/3',
    excerpt: '', author: '', publishedAt: Date.now() - 30_000, read: false, starred: false,
  },
]);
for (const listener of storageListeners) listener({ articles: {} }, 'local');
await tick(200);
assert.equal(byId('countHidden').textContent, '1', 'the new promo post is hidden by the built-in pack');

// The earlier search test left a query in place; drop it so the list shows everything again.
byId('searchInput').value = '';
byId('searchInput').dispatchEvent({ type: 'input' });
await tick(200);

// Switching a built-in rule off has to recompile on the spot: before this it only changed a
// setting, and everything the rule hid stayed hidden until some unrelated flag write. (This
// used to go through the pack's master switch; that switch is gone, so the per-rule switch is
// what has to take effect immediately.)
byId('filterRulesBtn').dispatchEvent({ type: 'click' });
await tick(10);
// `a3` is "[推广] 加群领福利", which the spam-tag rule hides — switch that one, not the ad rule.
const tagSwitch = byId('filterBuiltinList').querySelector('[data-rule-id="builtinSpamTag"] input[data-builtin-action="toggle"]');
assert.ok(tagSwitch, 'premise: the spam-tag rule has a switch');
tagSwitch.checked = false;
tagSwitch.dispatchEvent({ type: 'change', target: tagSwitch });
await tick(60);
assert.equal(byId('countHidden').textContent, '0', 'switching the rule off releases its matches');
assert.ok(
  byId('articleList').querySelector('.article-card[data-article-id="a3"]'),
  'the released card is back in the list'
);
const tagSwitch2 = byId('filterBuiltinList').querySelector('[data-rule-id="builtinSpamTag"] input[data-builtin-action="toggle"]');
tagSwitch2.checked = true;
tagSwitch2.dispatchEvent({ type: 'change', target: tagSwitch2 });
await tick(60);
assert.equal(byId('countHidden').textContent, '1', 'and switching it on hides them again');
assert.equal(
  byId('articleList').querySelector('.article-card[data-article-id="a3"]'),
  null,
  'the card leaves the list again'
);
byId('filterModal').querySelector('[data-close="filterModal"]').dispatchEvent({ type: 'click' });
toast.textContent = '';

byId('filterRulesBtn').dispatchEvent({ type: 'click' });
await tick(10);
assert.equal(byId('filterBuiltinList').hidden, true, 'the built-in group starts collapsed');
assert.equal(byId('filterBuiltinToggle').getAttribute('aria-expanded'), 'false');
assert.equal(byId('filterBuiltinHint').textContent.includes('3/5'), true, 'the header summarises the pack');
byId('filterBuiltinToggle').dispatchEvent({ type: 'click' });
await tick(40);
assert.equal(byId('filterBuiltinList').hidden, false, 'the header expands the group');
assert.equal(byId('filterBuiltinToggle').getAttribute('aria-expanded'), 'true');
assert.equal(store.get('settings').builtinRulesExpanded, true, 'expansion is remembered');

const spamTagRow = byId('filterBuiltinList').querySelector('[data-rule-id="builtinSpamTag"]');
const countTags = spamTagRow.querySelectorAll('.rule-tag-count');
assert.equal(countTags.length, 1, 'the rule reports how many stored articles it hides');
assert.match(countTags[0].textContent, /1/, 'the count is the real number of matches');
assert.match(spamTagRow.title, /推广/, 'the tooltip names an example title');
assertNoToast('built-in hit counts');

// Clicking a row loads it into the form, and saving stores only what changed
spamTagRow.dispatchEvent({ type: 'click' });
await tick(10);
assert.equal(byId('filterEditBanner').hidden, false, 'the form switches into edit mode');
assert.equal(byId('filterSubmitBtn').textContent, '保存修改');
assert.ok(byId('filterPatternInput').value.includes('推广'), 'the rule pattern is loaded');
assert.equal(byId('filterResetBtn').hidden, true, 'nothing to reset on an unmodified rule');

byId('filterScopeSelect').value = 'f1';
byId('filterRuleForm').dispatchEvent({ type: 'submit' });
await tick(40);
const savedEdit = store.get('settings').builtinRuleEdits.builtinSpamTag;
assert.deepEqual(savedEdit, { feedId: 'f1' }, 'only the changed field is stored');
assert.equal(byId('filterEditBanner').hidden, true, 'the form returns to create mode');
const editedRow = byId('filterBuiltinList').querySelector('[data-rule-id="builtinSpamTag"]');
assert.equal(editedRow.querySelectorAll('.rule-tag-edited').length, 1, 'the row is marked as edited');
assert.equal(toast.textContent, '已更新内置规则');

// Restoring the default drops the override
editedRow.dispatchEvent({ type: 'click' });
await tick(10);
assert.equal(byId('filterResetBtn').hidden, false, 'an edited rule offers "restore default"');
byId('filterResetBtn').dispatchEvent({ type: 'click' });
await tick(40);
assert.deepEqual(store.get('settings').builtinRuleEdits, {}, 'the override is gone');
assert.equal(
  byId('filterBuiltinList').querySelector('[data-rule-id="builtinSpamTag"]').querySelectorAll('.rule-tag-edited').length,
  0,
  'the edited tag disappears'
);
assert.equal(toast.textContent, '已恢复默认规则');
toast.textContent = '';
byId('filterModal').querySelector('[data-close="filterModal"]').dispatchEvent({ type: 'click' });

// Cancelling an edit resets the feed scope too.
//
// `startRuleEdit` writes the edited rule's `feedId` into the scope control, and `cancelRuleEdit`
// reset the pattern / field / action but not the scope. "cancel edit → type a new keyword → 添加
// 规则" therefore created a rule silently bound to the *previous* rule's feed, which never matched
// anything else and showed no hint about why.
{
  byId('filterRulesBtn').dispatchEvent({ type: 'click' });
  await tick(10);
  // The scope control is seeded from the *current view* when the panel opens; the edit path then
  // writes the edited rule's own `feedId` into it, which is what must be reset on cancel.
  byId('filterScopeSelect').value = 'f1';
  const scopedRow = byId('filterBuiltinList').querySelector('[data-rule-id="builtinSpamTag"]');
  scopedRow.dispatchEvent({ type: 'click' });
  await tick(10);
  assert.equal(byId('filterEditBanner').hidden, false, 'premise: the row is being edited');
  byId('filterCancelEditBtn').dispatchEvent({ type: 'click' });
  await tick(10);
  assert.equal(byId('filterEditBanner').hidden, true, 'the form returns to create mode');
  assert.equal(byId('filterScopeSelect').value, '', 'and the feed scope is reset with the other fields');
  assert.equal(byId('filterPatternInput').value, '', 'the pattern is cleared');
  byId('filterModal').querySelector('[data-close="filterModal"]').dispatchEvent({ type: 'click' });
}

// Hidden view: the full loop — see what was filtered, keep one, undo the keep
// Clear the search left behind by the earlier search test: the hidden view still honours it.
byId('searchInput').value = '';
byId('searchInput').dispatchEvent({ type: 'input' });
await tick(200);
doc.querySelector('.nav-item[data-view="hidden"]').dispatchEvent({ type: 'click' });
await tick(20);
assert.equal(byId('currentViewTitle').textContent, '被过滤', 'the hidden view has its own title');
assert.equal(byId('countHidden').textContent, '1', 'the sidebar counts what the rules suppress');
const hiddenCards = byId('articleList').querySelectorAll('.article-card');
assert.equal(hiddenCards.length, 1, 'the suppressed article is listed here');
const ruleChip = hiddenCards[0].querySelector('.card-rule-chip');
assert.ok(ruleChip && ruleChip.textContent.includes('论坛引流标签'), 'the row names the rule that hid it');

// Reading a filtered article must survive the write of its read flag: everything listed in
// this view is hidden by definition, so the "not in the current view" guard used to close the
// reading pane the moment the flag landed.
hiddenCards[0].dispatchEvent({ type: 'click', target: hiddenCards[0] });
// Wait for the batched auto-mark-read to flush, so the write below is the only pending change.
await tick(900);
assert.equal(byId('readerTitle').textContent, '[推广] 加群领福利', 'the filtered article opens');
for (const listener of storageListeners) listener({ articleFlags: { newValue: { a3: 1 } } }, 'local');
await tick(60);
assert.equal(byId('articleReader').hidden, false, 'a flags write keeps the filtered article open');
assert.equal(byId('readerTitle').textContent, '[推广] 加群领福利');
assert.equal(
  byId('articleList').querySelectorAll('.article-card').length,
  1,
  'and it is still listed in the hidden view'
);
toast.textContent = '';

byId('articleList').querySelector('.article-card[data-article-id="a3"]')
  .querySelector('[data-card-action="keep"]').dispatchEvent({ type: 'click' });
await tick(40);
assert.ok(
  sent.some((m) => m.type === 'SET_ARTICLE_FLAGS' && m.filterExempt === true),
  'keep is persisted through the background'
);
assert.equal(byId('articleList').querySelectorAll('.article-card').length, 0, 'a kept article leaves the hidden view');
assert.equal(toast.textContent, '已保留这篇，不再被过滤');

doc.querySelector('.nav-item[data-view="all"]').dispatchEvent({ type: 'click' });
await tick(20);
const keptCard = byId('articleList').querySelector('.article-card[data-article-id="a3"]');
assert.ok(keptCard, 'a kept article returns to the normal list');
assert.ok(keptCard.querySelector('.card-exempt-chip'), 'and is marked as exempt');
keptCard.querySelector('.card-exempt-chip').dispatchEvent({ type: 'click' });
await tick(40);
assert.equal(
  byId('articleList').querySelector('.article-card[data-article-id="a3"]'),
  null,
  'undoing the exemption hides it again'
);
assert.equal(toast.textContent, '已恢复过滤');

assert.equal(handlerErrors.length, 0, `hidden view threw: ${handlerErrors.map(String).join(' | ')}`);
// Both success toasts are asserted above; clear the last one so later steps can still
// prove that unrelated actions surface nothing.
toast.textContent = '';

// ---------------------------------------------------------------- feed actions
// The row icon refreshes; everything else in the row opens the feed.
const refreshCalls = () => sent.filter((m) => m.type === 'REFRESH_FEEDS' && m.feedId === 'f1').length;
const feedRow = byId('feedTree').querySelector('[data-feed-id="f1"]');
const feedIcon = feedRow.querySelector('.feed-icon-btn');
assert.ok(feedIcon, 'the row exposes an icon control');
let before = refreshCalls();
feedIcon.dispatchEvent({ type: 'click', target: feedIcon });
await tick(40);
assert.ok(refreshCalls() > before, 'clicking the feed icon refreshes that feed without opening it');

// Right-click opens the three actions, and Escape closes the menu again.
byId('feedTree').dispatchEvent({ type: 'contextmenu', target: feedRow, clientX: 40, clientY: 60 });
await tick(10);
const feedMenu = byId('feedMenu');
assert.equal(feedMenu.hidden, false, 'right-click opens the feed menu');
assert.equal(
  feedMenu.querySelectorAll('[data-menu-action]').length,
  5,
  'refresh / mark all read / copy address / edit / delete'
);
doc.dispatchEvent({ type: 'keydown', key: 'Escape' });
await tick(10);
assert.equal(feedMenu.hidden, true, 'Esc closes the feed menu');
assert.equal(doc.activeElement, byId('feedTree').querySelector('[data-feed-id="f1"]'), 'focus returns to the row');

// "Edit" loads that feed into the existing dialog
const menuItem = (action) => feedMenu.querySelector(`[data-menu-action="${action}"]`);
byId('feedTree').dispatchEvent({ type: 'contextmenu', target: feedRow, clientX: 40, clientY: 60 });
await tick(10);
menuItem('edit').dispatchEvent({ type: 'click', target: menuItem('edit') });
await tick(20);
assert.equal(byId('feedModal').hidden, false, 'menu "edit" opens the feed dialog');
assert.equal(byId('feedUrlInput').value, 'https://a.test/rss');
byId('feedModal').querySelector('[data-close="feedModal"]').dispatchEvent({ type: 'click' });
await tick(10);
assert.equal(feedMenu.hidden, true, 'choosing an action closes the menu');

// Bulk actions in the same menu: "mark all read" is one batched write for that feed only,
// and "copy address" never touches the background.
// The flags table is overlaid in place (the store keeps the fixture rows as they are, so a
// later full reload still sees the original inline flags).
for (const listener of storageListeners) listener({ articleFlags: { newValue: {} } }, 'local');
await tick(200);
assert.equal(byId('countUnread').textContent, '2', 'the fixtures are unread again');
// The rows were not rebuilt (only the badge was), so this is the sync path: whatever the badge
// now says, the row's own name has to agree with it.
const restoredBadge = byId('feedTree').querySelector('[data-feed-id="f1"] .badge');
assert.ok(restoredBadge, 'the badge came back after the overlay');
assert.equal(
  byId('feedTree').querySelector('[data-feed-id="f1"]').getAttribute('aria-label'),
  `A 订阅源 · ${restoredBadge.textContent} 篇未读`,
  'a badge that comes back also updates the row name'
);
byId('feedTree').dispatchEvent({ type: 'contextmenu', target: feedRow, clientX: 40, clientY: 60 });
await tick(10);
menuItem('markRead').dispatchEvent({ type: 'click', target: menuItem('markRead') });
await tick(40);
const markReadMessage = sent.filter((m) => m.type === 'MARK_ARTICLES_READ').pop();
assert.ok(markReadMessage, 'marking a feed read goes through one batched message');
assert.equal(markReadMessage.articleIds.length, 3, 'every unread article of that feed is included');
assert.equal(byId('countUnread').textContent, '0', 'and the unread counter drops to zero');
assert.match(toast.textContent, /3/, 'the toast reports how many articles were marked');
toast.textContent = '';

let copiedFeedUrl = '';
Object.defineProperty(globalThis, 'navigator', {
  configurable: true,
  value: { clipboard: { writeText: async (text) => { copiedFeedUrl = text; } } },
});
byId('feedTree').dispatchEvent({ type: 'contextmenu', target: feedRow, clientX: 40, clientY: 60 });
await tick(10);
menuItem('copyUrl').dispatchEvent({ type: 'click', target: menuItem('copyUrl') });
await tick(20);
assert.equal(copiedFeedUrl, 'https://a.test/rss', 'the row menu copies the feed address');
assert.equal(toast.textContent, '订阅地址已复制');
toast.textContent = '';
assertNoToast('feed menu bulk actions');

// The card still selects on click; the feed label is plain text again (no refresh control).
const cardFeedName = byId('articleList').querySelector('.card-feed-name');
assert.ok(cardFeedName, 'cards show the feed name');
assert.equal(cardFeedName.tagName, 'SPAN', 'the feed label is not an action any more');
assert.equal(cardFeedName.getAttribute('data-card-refresh'), null);

// Keyboard focus survives a sidebar rebuild (a feed title arriving from the server, say)
const focusedRow = byId('feedTree').querySelector('[data-feed-id="f2"]');
focusedRow.focus();
assert.equal(doc.activeElement, focusedRow, 'rows are focusable');
store.set('feeds', store.get('feeds').map((f) => (
  f.id === 'f2' ? { ...f, title: 'B 订阅源（更新）' } : f
)));
for (const listener of storageListeners) listener({ feeds: {} }, 'local');
await tick(200);
const rebuiltRow = byId('feedTree').querySelector('[data-feed-id="f2"]');
assert.notEqual(rebuiltRow, focusedRow, 'the row was rebuilt');
assert.equal(doc.activeElement, rebuiltRow, 'focus stays on the same feed');

// "Delete" unsubscribes after the confirmation
toast.textContent = '';
byId('feedTree').dispatchEvent({ type: 'contextmenu', target: feedRow, clientX: 40, clientY: 90 });
await tick(10);
menuItem('delete').dispatchEvent({ type: 'click', target: menuItem('delete') });
await tick(40);
assert.ok(sent.some((m) => m.type === 'DELETE_FEED' && m.feedId === 'f1'), 'menu "delete" unsubscribes');
assert.equal(byId('feedTree').querySelector('[data-feed-id="f1"]'), null, 'the row is gone');
// The background rewrote the stored rows when the feed went away. Mirror that in the mock
// store, or the next flags event would be judged against a state no browser can have.
store.set(
  'articles',
  (store.get('articles') || []).filter((a) => a.feedId !== 'f1' || a.starred)
);
assertNoToast('feed menu actions');

// A read/star change written by another tab only touches the flags key; it must still repaint.
// Everything is marked read before this point, so clearing the table has to flip the count:
// the surviving a2 (starred, and therefore kept when its feed was deleted) is unread again.
assert.equal(byId('countUnread').textContent, '0', 'precondition: the list starts fully read');
store.set('articleFlags', {});
const readsBeforeFlags = storageReads;
for (const listener of storageListeners) listener({ articleFlags: { newValue: {} } }, 'local');
await tick(200);
assert.equal(
  byId('countUnread').textContent,
  '1',
  'a flags-only change from another tab is applied'
);
assert.equal(byId('countStarred').textContent, '0', 'and its star changes show up too');
assert.equal(
  storageReads,
  readsBeforeFlags,
  'a flags-only change is applied in place instead of re-reading the whole store'
);
const revivedCard = byId('articleList').querySelector('.article-card[data-article-id="a2"]');
assert.ok(revivedCard, 'the revived article is still listed');
assert.equal(revivedCard.classList.contains('is-read'), false, 'and it is repainted as unread');

// A settings-only change repaints without reloading the article store.
const settingsBeforeTheme = store.get('settings');
store.set('settings', { ...settingsBeforeTheme, theme: 'dark' });
for (const listener of storageListeners) listener({ settings: {} }, 'local');
await tick(200);
assert.equal(doc.documentElement.getAttribute('data-theme'), 'dark', 'a settings-only change is applied');
store.set('settings', settingsBeforeTheme);
for (const listener of storageListeners) listener({ settings: {} }, 'local');
await tick(200);
assert.equal(doc.documentElement.getAttribute('data-theme'), null, 'back to system clears the override');

// A data change and a settings change inside the same debounce window must both land: the
// settings-only fast path must never downgrade the pending full reload.
const themeNow = store.get('settings');
store.set('feeds', store.get('feeds').map((f) => (f.id === 'f2' ? { ...f, title: 'B 二次更新' } : f)));
store.set('settings', { ...themeNow, theme: 'light' });
for (const listener of storageListeners) listener({ feeds: {} }, 'local');
for (const listener of storageListeners) listener({ settings: {} }, 'local');
await tick(200);
assert.equal(doc.documentElement.getAttribute('data-theme'), 'light', 'the settings change landed');
assert.equal(
  byId('feedTree').querySelector('[data-feed-id="f2"] .feed-name').textContent,
  'B 二次更新',
  'and the feed change did too'
);
store.set('settings', themeNow);
for (const listener of storageListeners) listener({ settings: {} }, 'local');
await tick(200);

// A malformed stored record must not blank the list or raise a toast
store.set('articles', [
  {
    id: 'bad1', feedId: 'f1', title: 123, excerpt: null, author: {},
    link: 42, publishedAt: '2026-01-01', read: 'yes', starred: 0,
  },
  {
    id: 'a1', feedId: 'f1', title: '第一篇文章', link: 'https://a.test/1',
    excerpt: '摘要一', author: '作者', publishedAt: Date.now() - 60_000, read: false, starred: false,
  },
]);
for (const listener of storageListeners) listener({ articles: {} }, 'local');
await tick(200);
assert.ok(
  byId('articleList').querySelectorAll('.article-card').length >= 1,
  'malformed records must be repaired, not blank the list'
);
const repairedCard = byId('articleList').querySelector('.article-card[data-article-id="bad1"]');
assert.ok(repairedCard, 'the repaired record still renders');
assert.equal(
  repairedCard.querySelector('.card-excerpt'),
  null,
  'an article without an excerpt gets no empty excerpt box'
);
assertNoToast('malformed article');

// A flag write that is still in flight must survive another context's flags write: the row
// used to lose its star (and its count) while the click was in flight, because the incoming
// table was applied over the article the user had just toggled.
byId('searchInput').value = '';
byId('searchInput').dispatchEvent({ type: 'input', target: byId('searchInput') });
for (const nav of byId('appShell').querySelectorAll('.nav-item[data-view]')) {
  if (nav.dataset.view === 'all') nav.dispatchEvent({ type: 'click', target: nav });
}
await tick(160);
const starTarget = byId('articleList').querySelector('.article-card[data-article-id="a1"]');
assert.ok(starTarget, 'article a1 is listed again before the flag write is exercised');
let releaseFlagWrite;
const heldFlagWrite = new Promise((resolve) => { releaseFlagWrite = resolve; });
const heldBackup = globalThis.chrome.runtime.sendMessage;
globalThis.chrome.runtime.sendMessage = async (message) => (
  message?.type === 'SET_ARTICLE_FLAGS' ? heldFlagWrite : heldBackup(message)
);
const starButton = starTarget.querySelector('[data-card-action="star"]');
starButton.dispatchEvent({ type: 'click', target: starButton });
await tick(20);
assert.equal(
  byId('articleList').querySelector('.article-card[data-article-id="a1"] [data-card-action="star"]')
    .classList.contains('starred'),
  true,
  'the click paints immediately, before the write settles'
);
for (const listener of storageListeners) listener({ articleFlags: { newValue: {} } }, 'local');
await tick(20);
assert.equal(
  byId('articleList').querySelector('.article-card[data-article-id="a1"] [data-card-action="star"]')
    .classList.contains('starred'),
  true,
  'an in-flight star is not erased by another context writing the flags table'
);
assert.equal(byId('countStarred').textContent, '1', 'and the sidebar count agrees with the card');
releaseFlagWrite({ ok: true });
await tick(20);
globalThis.chrome.runtime.sendMessage = heldBackup;

// A rejected flag write must be rolled back instead of leaving the reader claiming a state
// the store never accepted (the extension was reloaded underneath the tab).
const rejectBackup = globalThis.chrome.runtime.sendMessage;
globalThis.chrome.runtime.sendMessage = async (message) => (
  message?.type === 'SET_ARTICLE_FLAGS'
    ? { ok: false, error: 'no context' }
    : rejectBackup(message)
);
const revertedCard = byId('articleList').querySelector('.article-card[data-article-id="a1"]');
const revertedStar = revertedCard.querySelector('[data-card-action="star"]');
revertedStar.dispatchEvent({ type: 'click', target: revertedStar });
await tick(20);
assert.equal(
  byId('articleList').querySelector('.article-card[data-article-id="a1"] [data-card-action="star"]')
    .classList.contains('starred'),
  true,
  'a rejected un-star is rolled back to the starred state'
);
assert.notEqual(toast.textContent, '', 'a rejected write tells the user instead of failing silently');
globalThis.chrome.runtime.sendMessage = rejectBackup;

// A tab left open across an extension update must say so instead of failing silently
delete globalThis.chrome.runtime.id;
doc.visibilityState = 'visible';
doc.dispatchEvent({ type: 'visibilitychange' });
await tick(10);
assert.equal(toast.textContent, '扩展已更新，请刷新此页面');

console.error = originalError;
console.log(`READER DOM SMOKE PASSED: initial render, collapse toggle, language switch, article selection, mark-all-read, feed menu actions, live rule recompilation, rule-badge breakdown, feed-row labels, filtered-article reading, dialog focus/backdrop, resizer keys, optimistic flag writes (kept and rolled back), settings and filter modals, search (${sent.length} background messages).`);
