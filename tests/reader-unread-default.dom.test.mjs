/**
 * "Open the unread view by default" + the list-header counter.
 *
 * A separate file because `src/reader.js` is a module: its top-level code runs once per
 * process, so the opening view can only be observed on the first boot. The main reader smoke
 * test covers the default (`openUnread: false`); this one boots with the setting on and also
 * pins what the two counters mean, because they used to disagree on screen.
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
    openUnread: true, autoMarkRead: false,
  },
  // A corrupt/hand-edited record must not become an arbitrary URL in the chrome: only http(s)
  // icons are rendered, everything else falls back to the bundled glyph.
  feeds: [{ id: 'f1', url: 'https://a.test/rss', title: 'A', folder: '', icon: 'javascript:alert(1)', lastFetched: 0 }],
  articles: [
    { id: 'u1', feedId: 'f1', title: '未读一', link: 'https://a.test/1', excerpt: '', author: '', publishedAt: now - 1000, read: false, starred: false },
    { id: 'u2', feedId: 'f1', title: '未读二', link: 'https://a.test/2', excerpt: '', author: '', publishedAt: now - 2000, read: false, starred: false },
    { id: 'r1', feedId: 'f1', title: '已读一', link: 'https://a.test/3', excerpt: '', author: '', publishedAt: now - 3000, read: true, starred: false },
  ],
  filterRules: [],
}));

const sent = [];
const storageListeners = [];
globalThis.chrome = {
  runtime: {
    id: 'test-extension',
    getURL: (p) => `chrome-extension://test/${p}`,
    sendMessage: async (message) => {
      sent.push(message);
      if (message?.type === 'UPDATE_SETTINGS') {
        const next = { ...store.get('settings'), ...(message.settings || {}) };
        store.set('settings', next);
        return { ok: true, settings: next };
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
const titles = () => byId('articleList')
  .querySelectorAll('.article-card')
  .map((card) => card.querySelector('.card-title').textContent);
const navItem = (view) => byId('appShell').querySelectorAll(`.nav-item[data-view="${view}"]`)[0];

// ---------------------------------------------------------------- opening view
assert.equal(byId('currentViewTitle').textContent, '未读文章', 'the reader opens on Unread');
assert.deepEqual(titles(), ['未读一', '未读二'], 'and lists only what is unread');
assert.equal(navItem('unread').classList.contains('active'), true, 'the Unread row is highlighted');
assert.equal(navItem('unread').getAttribute('aria-current'), 'true');
assert.equal(navItem('all').getAttribute('aria-current'), 'false');
assert.equal(byId('countUnread').textContent, '2', 'the sidebar badge counts unread');
assert.equal(
  byId('feedTree').querySelector('.feed-favicon').src,
  'icons/icon16.png',
  'a non-http(s) stored icon falls back to the bundled glyph'
);

// ---------------------------------------------------------------- the two counters
// Header: the section holds 2 articles and the query shows all of them -> one number, the
// same one the sidebar badge shows.
assert.equal(byId('listCount').textContent, '2');
assert.equal(byId('listCount').title, '本栏共 2 篇');
assert.equal(byId('countAll').textContent, '3', 'the All badge keeps counting the whole library');

// A search narrows the list: the header now states the pair instead of looking like a stale
// copy of the sidebar badge.
byId('searchInput').value = '未读一';
byId('searchInput').dispatchEvent({ type: 'input', target: byId('searchInput') });
await tick(180);
assert.deepEqual(titles(), ['未读一']);
assert.equal(byId('listCount').textContent, '1 / 2', 'the header shows matched / section total');
assert.equal(
  byId('markAllReadBtn').textContent,
  '本列表已读',
  'and the bulk action stops claiming "all" once a query narrows the list'
);
assert.equal(byId('listCount').title, '筛选命中 1 篇，本栏共 2 篇');
assert.equal(byId('listCount').getAttribute('aria-label'), '筛选命中 1 篇，本栏共 2 篇');
assert.equal(byId('countUnread').textContent, '2', 'searching never changes the sidebar counter');

// Switching section keeps the search, and the denominator follows the new section.
navItem('all').dispatchEvent({ type: 'click', target: navItem('all') });
await tick(20);
assert.equal(byId('currentViewTitle').textContent, '全部文章');
assert.equal(byId('listCount').textContent, '1 / 3', 'the denominator is the new section size');
assert.equal(navItem('all').getAttribute('aria-current'), 'true');
assert.equal(navItem('unread').getAttribute('aria-current'), 'false');

// Clearing the search collapses the pair back to a single number, and the bulk action is
// called "all" again because it now really is all of this section.
byId('searchInput').value = '';
byId('searchInput').dispatchEvent({ type: 'input', target: byId('searchInput') });
await tick(180);
assert.equal(byId('listCount').textContent, '3');
assert.equal(byId('listCount').title, '本栏共 3 篇');
assert.equal(byId('markAllReadBtn').textContent, '全部已读');

// ---------------------------------------------------------------- refused bulk write
// Mark-all-read paints first and writes after. A refused write must put the rows back:
// leaving them "read" in one tab while the store says unread is the kind of divergence that
// makes the badge and the list disagree.
const bulkBackup = globalThis.chrome.runtime.sendMessage;
globalThis.chrome.runtime.sendMessage = async (message) => (
  message?.type === 'MARK_ARTICLES_READ' ? { ok: false, error: 'no context' } : bulkBackup(message)
);
navItem('unread').dispatchEvent({ type: 'click', target: navItem('unread') });
await tick(20);
byId('markAllReadBtn').dispatchEvent({ type: 'click', target: byId('markAllReadBtn') });
await tick(60);
assert.equal(byId('countUnread').textContent, '2', 'a refused mark-all-read is rolled back');
assert.deepEqual(titles(), ['未读一', '未读二'], 'and the rows come back as unread');
assert.notEqual(byId('toast').textContent, '', 'and the failure is reported');
globalThis.chrome.runtime.sendMessage = bulkBackup;

// ---------------------------------------------------------------- caught up
navItem('unread').dispatchEvent({ type: 'click', target: navItem('unread') });
await tick(20);
assert.equal(byId('listCount').textContent, '2', 'the unread section holds two articles again');

byId('markAllReadBtn').dispatchEvent({ type: 'click', target: byId('markAllReadBtn') });
await tick(40);
assert.deepEqual(titles(), [], 'mark-all-read empties the unread view');
assert.equal(
  byId('articleList').querySelector('.list-empty').textContent,
  '没有未读文章，全部读完了',
  'an empty section says so instead of blaming a filter'
);
// An empty section says "0", not nothing.
//
// `#listCount` is the list pane's only live region, and clearing a live region is not an
// "addition" — so this exact moment (the unread view going empty) announced nothing at all: the
// user heard the toast and then silence, with no way to tell an empty list from a broken one.
assert.equal(byId('listCount').textContent, '0', 'an empty section says so');
assert.equal(byId('countUnread').textContent, '0', 'the sidebar badge follows');

// …and it offers the way out: the whole library is one click away, not a dead end.
const showAllBtn = byId('articleList').querySelector('[data-list-action="show-all"]');
assert.ok(showAllBtn, 'a caught-up unread view offers "show all"');
assert.equal(showAllBtn.textContent, '查看全部文章');
showAllBtn.dispatchEvent({ type: 'click', target: showAllBtn });
await tick(30);
assert.equal(byId('currentViewTitle').textContent, '全部文章', 'and clicking it switches section');
assert.equal(byId('articleList').querySelectorAll('.article-card').length, 3, 'where every article is listed');
assert.equal(
  byId('articleList').querySelector('[data-list-action="show-all"]'),
  null,
  'the escape button only exists in the empty unread view'
);
assert.equal(byId('listCount').textContent, '3', 'the all-sections count is back');

// ---------------------------------------------------------------- the setting itself
byId('settingsBtn').dispatchEvent({ type: 'click', target: byId('settingsBtn') });
await tick(20);
assert.equal(byId('settingsModal').hidden, false, 'the settings dialog opens');
assert.equal(byId('settingOpenUnread').checked, true, 'the switch reflects the saved value');

byId('settingOpenUnread').checked = false;
byId('saveSettingsBtn').dispatchEvent({ type: 'click', target: byId('saveSettingsBtn') });
await tick(30);
const saved = sent.filter((m) => m.type === 'UPDATE_SETTINGS').pop();
assert.ok(saved, 'saving sends UPDATE_SETTINGS');
assert.equal(saved.settings.openUnread, false, 'the switch is written back');
assert.equal(store.get('settings').openUnread, false, 'and the store has it');
assert.equal(byId('settingsModal').hidden, true, 'the dialog closes after a successful save');

// ---------------------------------------------------------------- custom refresh interval
// A stored interval the dropdown does not offer (an older build, a hand-edited store) must
// stay visible and re-savable instead of silently snapping back to the first option.
store.set('settings', { ...store.get('settings'), refreshInterval: 45 });
for (const listener of storageListeners) listener({ settings: {} }, 'local');
await tick(160);
byId('settingsBtn').dispatchEvent({ type: 'click', target: byId('settingsBtn') });
await tick(20);
const intervalOption = byId('settingInterval').options.find((opt) => opt.value === '45');
assert.ok(intervalOption, 'the stored interval is offered as an option');
assert.equal(intervalOption.dataset.custom, '1', 'and it is marked as the injected one');
assert.equal(intervalOption.textContent, '每 45 分钟');
assert.equal(byId('settingInterval').value, '45', 'and selected');
byId('saveSettingsBtn').dispatchEvent({ type: 'click', target: byId('saveSettingsBtn') });
await tick(30);
const intervalSaved = sent.filter((m) => m.type === 'UPDATE_SETTINGS').pop();
// The contract is "saving something else does not reset it", not "the payload repeats it".
//
// This used to assert the full ten-key snapshot went out on every save. That snapshot is exactly
// what reverted a change made in another tab while the dialog was open (the dialog's values are
// frozen at open time), so the save now posts only the keys that actually differ. The interval is
// therefore *absent* from this payload — which keeps it, instead of re-asserting a stale copy.
assert.equal(
  intervalSaved.settings.refreshInterval,
  undefined,
  'an untouched interval is not re-asserted by an unrelated save'
);
assert.equal(store.get('settings').refreshInterval, 45, 'and the stored custom interval survives');

// Picking a standard value again drops the injected entry, so the list cannot grow.
byId('settingsBtn').dispatchEvent({ type: 'click', target: byId('settingsBtn') });
await tick(20);
byId('settingInterval').value = '60';
byId('saveSettingsBtn').dispatchEvent({ type: 'click', target: byId('saveSettingsBtn') });
await tick(30);
byId('settingsBtn').dispatchEvent({ type: 'click', target: byId('settingsBtn') });
await tick(20);
assert.deepEqual(
  byId('settingInterval').options.map((opt) => opt.value),
  ['0', '15', '30', '60', '120'],
  'the custom option is gone once a standard interval is chosen'
);
assert.equal(byId('settingInterval').value, '60');


// ---------------------------------------------------------------- own write leaves the view
// The flags echo for this tab's *own* read write arrives with the rows already patched in
// memory, so "did anything change" is false. Skipping the render on that signal left the
// article the user had just opened sitting in the Unread list for the rest of the session,
// while the sidebar badge (and the toolbar badge) counted it as read — two counters on one
// screen disagreeing. The list has to be repainted even when the overlay itself was a no-op.
{
  // Back to a known state: three unread rows, unread view, nothing selected.
  for (const article of store.get('articles')) article.read = false;
  store.set('articleFlags', {});
  for (const listener of storageListeners) {
    listener({ articles: {}, articleFlags: { newValue: {} }, feeds: {} }, 'local');
  }
  await tick(200);
  navItem('unread').dispatchEvent({ type: 'click', target: navItem('unread') });
  await tick(40);
  assert.equal(titles().length, 3, 'premise: the unread view lists all three again');

  const firstCard = byId('articleList').querySelectorAll('.article-card[data-article-id]')[0];
  const openedId = firstCard.dataset.articleId;
  const openedTitle = firstCard.querySelector('.card-title').textContent;
  firstCard.dispatchEvent({ type: 'click', target: firstCard });
  await tick(40);

  // The background now echoes the write it made for this tab. Its table matches what the tab
  // already applied optimistically, so `applyFlagsTable` reports no change — the exact case
  // the early return used to short-circuit.
  for (const article of store.get('articles')) {
    if (article.id === openedId) article.read = true;
  }
  store.set('articleFlags', { [openedId]: 1 });
  for (const listener of storageListeners) {
    listener({ articleFlags: { newValue: { [openedId]: 1 } } }, 'local');
  }
  await tick(60);

  // The row stays listed while it is being read.
  //
  // Opening an article marks it read, so the unread section no longer "contains" it — and the
  // row used to disappear from under the reading pane the instant it was clicked, taking the
  // selection and the j/k anchor with it. The article being read is exempt (`stickyArticleId`);
  // it leaves the list on the next view change or when the reading pane closes.
  assert.equal(
    titles().includes(openedTitle),
    true,
    'the article being read keeps its row in the unread list, even on this tab\'s own echo'
  );
  assert.equal(
    byId('articleList').querySelector(`.article-card[data-article-id="${openedId}"]`)
      ?.classList.contains('selected'),
    true,
    'and it is still the selected card, so j/k keep their anchor'
  );

  // A view change is what ends the exception: switching away and back must drop it.
  navItem('all').dispatchEvent({ type: 'click', target: navItem('all') });
  await tick(60);
  navItem('unread').dispatchEvent({ type: 'click', target: navItem('unread') });
  await tick(60);
  assert.equal(
    titles().includes(openedTitle),
    false,
    'after a view change the read article is gone from the unread list'
  );
  assert.equal(
    byId('listCount').textContent,
    byId('countUnread').textContent,
    'and the header count agrees with the sidebar badge again'
  );
}

// ---------------------------------------------------------------- sticky row, precisely
// The full contract, in one place: the row being read survives a read-flag write, its counter
// stays consistent with the sidebar, and it leaves the moment the section changes or the
// reading pane closes.
{
  for (const article of store.get('articles')) article.read = false;
  store.set('articleFlags', {});
  for (const listener of storageListeners) {
    listener({ articles: {}, articleFlags: { newValue: {} }, feeds: {} }, 'local');
  }
  await tick(200);
  navItem('unread').dispatchEvent({ type: 'click', target: navItem('unread') });
  await tick(40);
  assert.equal(titles().length, 3, 'premise: three unread rows');

  // Open the newest article with auto-mark-read ON, which is what makes it leave the section.
  store.set('settings', { ...store.get('settings'), autoMarkRead: true });
  for (const listener of storageListeners) {
    listener({ settings: { newValue: store.get('settings') } }, 'local');
  }
  await tick(150);
  const target = byId('articleList').querySelector('.article-card[data-article-id]');
  const targetId = target.dataset.articleId;
  const targetTitle = target.querySelector('.card-title').textContent;
  target.dispatchEvent({ type: 'click', target });
  await tick(120);

  assert.equal(titles().includes(targetTitle), true,
    'opening an article keeps its row, so the reading pane and the list agree on the selection');
  assert.equal(
    byId('articleList').querySelector(`.article-card[data-article-id="${targetId}"]`)
      ?.classList.contains('selected'),
    true,
    'and the row stays selected, which is what J/K need as an anchor'
  );
  assert.equal(
    byId('listCount').textContent,
    String(titles().length),
    'the header count matches the rows actually listed (no "2 / 1")'
  );

  // Closing the reading pane ends the exception too.
  navItem('starred').dispatchEvent({ type: 'click', target: navItem('starred') });
  await tick(60);
  navItem('unread').dispatchEvent({ type: 'click', target: navItem('unread') });
  await tick(60);
  assert.equal(titles().includes(targetTitle), false,
    'after leaving and re-entering the section the read article is gone');
}

console.log('UNREAD-BY-DEFAULT SMOKE PASSED: opening view, section counters, matched/total pair, refused bulk writes, caught-up escape button, settings round trip, custom interval, own-write repaint, and the sticky row being read (kept while open, counted consistently, dropped on a view change).');
