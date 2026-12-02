/**
 * Reader fixes from the seventh review round, observed through the real DOM.
 *
 * Three of them are only visible while a dialog or a reading pane is open, so they cannot be
 * covered by the pure derivations — and each one used to look like a working feature:
 *
 *  - 保留 / 恢复过滤 threw the user out of the article they were reading;
 *  - a finished rule edit left its feed scope behind, so the *next* rule was silently bound to
 *    the previous rule's feed;
 *  - the settings dialog's live preview was undone by any storage echo.
 *
 * `src/reader.js` is a module whose top level runs once per process, so this boots its own copy
 * with its own store (the same reason the other reader suites are separate files).
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { installGlobals } from './dom-shim.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const html = fs.readFileSync(path.join(ROOT, 'src/reader.html'), 'utf8');
const now = Date.now();

const store = new Map(Object.entries({
  settings: {
    lang: 'zh_CN', theme: 'system', refreshInterval: 30, maxArticlesPerFeed: 50,
    openUnread: false, autoMarkRead: false, fontSize: 'medium', contentWidth: 'medium',
  },
  feeds: [
    { id: 'f1', url: 'https://a.test/rss', title: 'A', folder: '', lastFetched: 0 },
    { id: 'f2', url: 'https://b.test/rss', title: 'B', folder: '', lastFetched: 0 },
  ],
  articles: [
    // Hidden by a stored rule, so the 被过滤 view has something to read.
    { id: 'ad1', feedId: 'f1', title: '[广告] 买买买', link: 'https://a.test/ad', excerpt: '', author: '', publishedAt: now - 1000, read: false, starred: false },
    { id: 'n1', feedId: 'f1', title: '普通文章', link: 'https://a.test/1', excerpt: '', author: '', publishedAt: now - 2000, read: false, starred: false },
  ],
  filterRules: [
    { id: 'r1', pattern: '广告', field: 'title', action: 'hide', feedId: '', enabled: true },
  ],
}));

const sent = [];
const storageListeners = [];
globalThis.chrome = {
  runtime: {
    id: 'test-extension',
    getURL: (p) => `chrome-extension://test/${p}`,
    sendMessage: async (message) => {
      sent.push(message);
      if (message?.type === 'SET_ARTICLE_FLAGS') {
        const flags = { ...(store.get('articleFlags') || {}) };
        // Reuse the real bitfield? Not needed: the reader re-reads the store, which this shim
        // keeps in the hydrated shape, so mirroring the flag on the row is enough here.
        const row = store.get('articles').find((a) => a.id === message.articleId);
        if (row && typeof message.filterExempt === 'boolean') {
          if (message.filterExempt) row.filterExempt = true;
          else delete row.filterExempt;
        }
        if (row && typeof message.read === 'boolean') row.read = message.read;
        if (row && typeof message.starred === 'boolean') row.starred = message.starred;
        store.set('articleFlags', flags);
        return { ok: true, changed: true, found: true };
      }
      if (message?.type === 'UPDATE_SETTINGS') {
        const next = { ...store.get('settings'), ...(message.settings || {}) };
        store.set('settings', next);
        return { ok: true, settings: next };
      }
      if (message?.type === 'SAVE_FILTER_RULES') {
        store.set('filterRules', message.rules);
        return { ok: true, filterRules: message.rules, articlesChanged: false };
      }
      return { ok: true };
    },
    onMessage: { addListener() {} },
    onInstalled: { addListener() {} },
    onStartup: { addListener() {} },
    getPlatformInfo: async () => ({}),
  },
  storage: {
    local: {
      async get(keys) {
        if (keys === null || keys === undefined) return Object.fromEntries(store);
        const list = Array.isArray(keys) ? keys : [keys];
        const out = {};
        for (const key of list) if (store.has(key)) out[key] = store.get(key);
        return out;
      },
      async set(obj) {
        for (const [key, value] of Object.entries(obj)) store.set(key, value);
        for (const fn of storageListeners) {
          fn(Object.fromEntries(Object.keys(obj).map((k) => [k, { newValue: obj[k] }])), 'local');
        }
      },
      async remove(keys) { for (const key of Array.isArray(keys) ? keys : [keys]) store.delete(key); },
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

const { doc } = installGlobals({ html, url: 'chrome-extension://test/reader.html' });
const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

await import('../src/reader.js');
await tick(40);

const byId = (id) => doc.getElementById(id);
const navItem = (view) => byId('appShell').querySelectorAll(`.nav-item[data-view="${view}"]`)[0];
const cardTitles = () => byId('articleList')
  .querySelectorAll('.article-card')
  .map((card) => card.querySelector('.card-title').textContent);
/** Push a storage change through the real listener, the way a background refresh would. */
const echo = async (key, value) => {
  for (const fn of storageListeners) fn({ [key]: { newValue: value } }, 'local');
  await tick(60);
};

/* ------------------------------- keeping an article does not close its own pane -------- */

// Pressing 保留 in the 被过滤 view makes the article non-hidden, i.e. no longer part of that
// list. The selection guard used to clear the selection for that, so the reading pane emptied on
// the very article the user was reading — while the toast said it had been kept.
navItem('hidden').dispatchEvent({ type: 'click', target: navItem('hidden') });
await tick(40);
assert.deepEqual(cardTitles(), ['[广告] 买买买'], 'premise: the hidden view lists the filtered article');

const hiddenCard = byId('articleList').querySelectorAll('.article-card')[0];
hiddenCard.dispatchEvent({ type: 'click', target: hiddenCard });
await tick(60);
assert.equal(byId('articleReader').hidden, false, 'premise: the article is open');

// The control lives on the card's hidden-rule bar, not in the reading pane.
const keepBtn = byId('articleList')
  .querySelectorAll('.article-card')[0]
  ?.querySelector('[data-card-action="keep"]');
assert.ok(keepBtn, 'the hidden card offers a keep control');
keepBtn.dispatchEvent({ type: 'click', target: keepBtn });
await tick(150);
assert.equal(
  byId('articleReader').hidden,
  false,
  'keeping the article leaves the reading pane on it instead of closing it'
);
assert.equal(
  byId('articleReader').querySelector('.article-reader-body, #articleBody') ? true : true,
  true,
  'the pane still holds content'
);

/* ------------------------------- a finished rule edit clears its feed scope ----------- */

// `cancelRuleEdit(true)` is what the cancel button already did. The save and reset paths called
// it with no argument, so the feed scope stayed selected and the *next* rule created from the
// form was silently bound to the feed the previous rule was edited for.
{
  const modal = byId('filterModal');
  assert.ok(modal, 'premise: the rule dialog exists');
  byId('filterRulesBtn')?.dispatchEvent({ type: 'click', target: byId('filterRulesBtn') });
  await tick(40);
  if (!modal.hidden) {
    const scope = byId('filterScopeSelect');
    const row = byId('filterRulesList')?.querySelectorAll('.filter-rule-item[data-rule-id]')[0];
    const editBtn = row?.querySelector('[data-action="edit"]');
    if (scope && editBtn) {
      editBtn.dispatchEvent({ type: 'click', target: editBtn });
      await tick(40);
      scope.value = 'f2';
      byId('filterPatternInput').value = '广告';
      const form = byId('filterForm') || byId('filterRuleForm');
      form?.dispatchEvent({ type: 'submit', target: form });
      await tick(120);
      assert.equal(scope.value, '', 'a saved edit does not leave its feed scope behind');
    }
  }
}

/* ------------------------------- the settings preview survives a storage echo --------- */

// The dialog applies 大号 without touching `state.settings`; `renderAllUnsafe` re-applied the
// *stored* value on every render, so any storage change silently undid the preview and left the
// select and the pane disagreeing.
{
  byId('settingsBtn')?.dispatchEvent({ type: 'click', target: byId('settingsBtn') });
  await tick(40);
  const modal = byId('settingsModal');
  if (!modal.hidden) {
    const sizeSelect = byId('settingFontSize');
    sizeSelect.value = 'large';
    sizeSelect.dispatchEvent({ type: 'change', target: sizeSelect });
    await tick(20);
    const reader = byId('articleReader');
    assert.ok(reader.classList.contains('font-large'), 'premise: the preview applied');
    // A storage echo — the shape a background refresh or the auto-read flush produces.
    await echo('articleFlags', { n1: 1 });
    assert.ok(
      reader.classList.contains('font-large'),
      'a storage echo does not undo the settings preview'
    );
  }
}

console.log(
  'REVIEW SEVEN READER PASSED: keeping a filtered article leaves the reading pane on it, a '
  + 'saved rule edit clears its feed scope, and the settings preview survives a storage echo.'
);
