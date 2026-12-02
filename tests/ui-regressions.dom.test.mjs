/**
 * UI regression suite: the reader/popup behaviours that only show up *across* an async
 * boundary, on a second visit, or from the keyboard.
 *
 * Everything here was reproduced as a defect first: a divider that stored a split it never
 * painted, a list that dropped keyboard focus on every repaint, an accessible name that kept
 * saying "未读" after the article was read, an overlay that let go of a read mark while its own
 * write was still in flight, a `resizing` flag that could stick for the whole session, a popup
 * that reported success for a refused settings write, and two write paths that could be
 * double-submitted into losing data. None of them is reachable from a pure-module test, so this
 * file drives `src/reader.js` and `src/popup.js` through the DOM shim the other suites use.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { installGlobals, Element as ShimElement } from './dom-shim.mjs';
import { nextArticleId } from '../src/lib/view.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const readerHtml = fs.readFileSync(path.join(ROOT, 'src/reader.html'), 'utf8');
const popupHtml = fs.readFileSync(path.join(ROOT, 'src/popup.html'), 'utf8');

// ---------------------------------------------------------------- storage fixture
const now = Date.now();
const FLAG_READ = 1;
const FLAG_STARRED = 2;

const store = new Map();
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
    icon: '', etag: '', lastModified: '', lastFetched: 0, lastError: '', failCount: 0,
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
  {
    id: 'a3', feedId: 'f2', title: '第三篇文章', link: 'https://b.test/3',
    excerpt: '', author: '', publishedAt: now - 7_200_000, read: false, starred: false,
  },
]);
// One custom rule, so the rule list has a row whose controls the in-flight guard can disable.
store.set('filterRules', [
  { id: 'r1', pattern: '广告', field: 'all', feedId: '', action: 'hide', enabled: true },
]);

// ---------------------------------------------------------------- chrome mock
const sent = [];
const storageListeners = [];
/** Store reads that fetch the whole article/feed set (`getStorageState`), not one body. */
let fullStoreReads = 0;
/** Message types whose next reply is held open until the test releases it. */
const heldReplies = new Map();
/** Message types answered with `{ ok: false }`, like a restarting worker. */
const refusedTypes = new Set();

/**
 * Hold the next reply of `type` open until the returned function is called.
 *
 * A held reply is the only way to look at the state the UI paints *while* a write is still in
 * flight — which is exactly where the defects below lived.
 */
function holdNextReply(type) {
  let release;
  const promise = new Promise((resolve) => { release = resolve; });
  const queue = heldReplies.get(type) || [];
  queue.push(promise);
  heldReplies.set(type, queue);
  return () => release();
}

function replyFor(message) {
  const type = message?.type;
  if (refusedTypes.has(type)) return { ok: false, error: 'WORKER_RESTARTING' };
  if (type === 'UPDATE_SETTINGS') {
    const next = { ...store.get('settings'), ...(message.settings || {}) };
    store.set('settings', next);
    return { ok: true, settings: next };
  }
  if (type === 'SAVE_FILTER_RULES') {
    const rules = message.rules || [];
    store.set('filterRules', rules);
    return { ok: true, filterRules: rules, articlesChanged: false };
  }
  if (type === 'ADD_FEED') return { ok: true, feed: { title: '新订阅源' } };
  if (type === 'REFRESH_FEEDS') return { ok: true, newCount: 0, errors: [], skipped: 0 };
  return { ok: true };
}

globalThis.chrome = {
  runtime: {
    id: 'test-extension',
    getURL: (p) => `chrome-extension://test/${p}`,
    sendMessage: async (message) => {
      sent.push(message);
      const queue = heldReplies.get(message?.type);
      if (queue && queue.length > 0) await queue.shift();
      return replyFor(message);
    },
    onMessage: { addListener() {} },
    onInstalled: { addListener() {} },
    onStartup: { addListener() {} },
  },
  storage: {
    local: {
      async get(keys) {
        const list = keys === null || keys === undefined
          ? [...store.keys()]
          : (Array.isArray(keys) ? keys : [keys]);
        // A body read (`articleBody:…`) is not a store read; only a full snapshot counts.
        if (list.includes('articles') && list.includes('feeds')) fullStoreReads += 1;
        const out = {};
        for (const key of list) if (store.has(key)) out[key] = store.get(key);
        return out;
      },
      async set(obj) {
        for (const [key, value] of Object.entries(obj)) store.set(key, value);
        // Real `chrome.storage.onChanged` events carry `{newValue}`; both pages rely on it.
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
  alarms: {
    get: async () => undefined,
    create: async () => {},
    clear: async () => {},
    onAlarm: { addListener() {} },
  },
  notifications: { create: async () => {}, onClicked: { addListener() {} } },
  tabs: {
    query: async () => [],
    update: async () => ({}),
    create: async () => ({ id: 1 }),
    sendMessage: async () => ({ ok: true }),
  },
  windows: { update: async () => ({}) },
  scripting: { executeScript: async () => [] },
};

// ---------------------------------------------------------------- reader boot
const { doc } = installGlobals({ html: readerHtml, url: 'chrome-extension://test/reader.html' });
const readerDoc = doc;
const byId = (id) => readerDoc.getElementById(id);

const handlerErrors = [];
const originalError = console.error;
console.error = (...args) => {
  if (String(args[0]).includes('[Lumina RSS]')) handlerErrors.push(args[1]);
  originalError(...args);
};
process.on('unhandledRejection', (err) => handlerErrors.push(err));

const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

await import('../src/reader.js');
await tick(30);

const toast = byId('toast');
const widthVar = (name) => Number.parseInt(byId('appShell').style.getPropertyValue(name), 10);
const cardFor = (id) => byId('articleList')
  .querySelector(`.article-card[data-article-id="${id}"]`);
const feedRowFor = (id) => byId('feedTree').querySelector(`.feed-row[data-feed-id="${id}"]`);
const unreadCount = () => Number(byId('countUnread').textContent);
const columnWidthWrites = () => sent
  .filter((m) => m.type === 'UPDATE_SETTINGS' && m.settings?.columnWidths);

/**
 * Publish a flags table the way the background does after a read/star write.
 *
 * `{}` clears every flag, which is also the shape of a removed key — the cheapest way to put the
 * fixture back into a known all-unread state between sections.
 */
async function publishFlags(table, ms = 30) {
  for (const fn of storageListeners) fn({ articleFlags: { newValue: table } }, 'local');
  await tick(ms);
}

assert.equal(byId('articleList').querySelectorAll('.article-card[data-article-id]').length, 3,
  'the fixture renders three cards');

// ---------------------------------------------------------------- 1. j/k sort order
// Pure assertion on the rule `j` / `k` uses when the selection is *not* one of the rendered
// cards: the date fallback hard-coded "forward means older", which is only true while the list
// is painted newest-first. With 最早优先 it walked the selection the wrong way up the list.
{
  const at = { n1: 100, n2: 200, n3: 300, gap: 250 };
  const publishedAt = (id) => at[id] || 0;
  // Oldest-first, as 最早优先 paints it: the article at 250 sits between n2 and n3.
  const oldestFirst = ['n1', 'n2', 'n3'];
  assert.equal(
    nextArticleId(oldestFirst, 'gap', true, publishedAt, false),
    'n3',
    'j on a 最早优先 list moves down to the newer neighbour, not up to the older one'
  );
  assert.equal(
    nextArticleId(oldestFirst, 'gap', false, publishedAt, false),
    'n2',
    'k on a 最早优先 list moves up to the older neighbour'
  );
  // The default keeps the newest-first direction every existing caller relies on.
  const newestFirst = ['n3', 'n2', 'n1'];
  assert.equal(nextArticleId(newestFirst, 'gap', true, publishedAt), 'n2',
    'j with the default (newest-first) order still moves towards the older article');
  assert.equal(nextArticleId(newestFirst, 'gap', false, publishedAt), 'n3',
    'k with the default order still moves towards the newer article');
}

// ---------------------------------------------------------------- 2. fitted-width drags
// On a window narrower than the stored split the panes on screen are the *fitted* ones, while a
// drag used to start from the stored value: the divider then did not follow the pointer, and the
// value written on release was a split the user had never seen.
{
  globalThis.window.innerWidth = 960;
  readerDoc.dispatchEvent({ type: 'resize' });
  await tick(30);
  assert.deepEqual(
    [widthVar('--sidebar-w'), widthVar('--list-w')],
    [260, 320],
    'a 960px window fits the stored 340px list down to 320px'
  );

  const listHandle = byId('resizeList');
  // One keyboard step from the painted 320 has to move the pane by one step. Starting from the
  // stored 340 turned the same press into 324, which the fit shrank straight back to 320.
  listHandle.dispatchEvent({ type: 'keydown', key: 'ArrowLeft' });
  await tick(20);
  assert.equal(widthVar('--list-w'), 304, 'one ArrowLeft step moves the pane from the painted width');
  await tick(450); // the keyboard path persists once the key repeat settles
  assert.equal(store.get('settings').columnWidths.list, 304,
    'the keyboard step persists the width it actually painted');

  // Double-click resets the stored split, which restores the mismatch (stored 340 / painted 320).
  listHandle.dispatchEvent({ type: 'dblclick' });
  await tick(20);
  assert.deepEqual(
    [store.get('settings').columnWidths.sidebar, store.get('settings').columnWidths.list],
    [260, 340],
    'double-click restores the default split'
  );
  assert.equal(widthVar('--list-w'), 320, 'and the pane on screen is the fitted 320, not the stored 340');

  const writesBeforeDrag = columnWidthWrites().length;
  listHandle.dispatchEvent({
    type: 'pointerdown', button: 0, pointerId: 11, clientX: 900, target: listHandle,
  });
  listHandle.dispatchEvent({ type: 'pointermove', pointerId: 11, clientX: 860, target: listHandle });
  assert.equal(widthVar('--list-w'), 280,
    'a 40px drag moves the pane 40px from what is on screen, not from the stored 340');
  listHandle.dispatchEvent({ type: 'pointerup', pointerId: 11, target: listHandle });
  assert.equal(columnWidthWrites().length, writesBeforeDrag + 1, 'a real drag persists once');
  assert.equal(store.get('settings').columnWidths.list, 280,
    'and the persisted width is the one the drag started from plus its movement');

  // A press that ends where it started is not a resize: nothing moved, so nothing is written.
  const writesBeforeIdleDrag = columnWidthWrites().length;
  listHandle.dispatchEvent({
    type: 'pointerdown', button: 0, pointerId: 12, clientX: 900, target: listHandle,
  });
  listHandle.dispatchEvent({ type: 'pointermove', pointerId: 12, clientX: 900, target: listHandle });
  listHandle.dispatchEvent({ type: 'pointerup', pointerId: 12, target: listHandle });
  assert.equal(columnWidthWrites().length, writesBeforeIdleDrag,
    'a drag with no net movement must not rewrite the stored split');
}

// ---------------------------------------------------------------- 3. resizing cannot stick
// `resizing` gates every later width re-apply. It used to be cleared only by a pointerup that
// actually reached the handle, so a release elsewhere froze the layout for the rest of the
// session — the reading column never got its floor back on a wider window.
{
  const handle = byId('resizeSidebar');
  globalThis.window.innerWidth = 700;
  readerDoc.dispatchEvent({ type: 'resize' });
  await tick(30);
  const squeezed = widthVar('--sidebar-w');
  assert.ok(squeezed < 260, `a 700px window squeezes the sidebar (got ${squeezed}px)`);

  // The release happens somewhere the handle never hears about: only the window listener can
  // end the drag.
  handle.dispatchEvent({ type: 'pointerdown', button: 0, pointerId: 21, clientX: 300, target: handle });
  assert.equal(handle.classList.contains('is-active'), true, 'a pressed divider marks itself active');
  readerDoc.dispatchEvent({ type: 'pointerup' });
  assert.equal(handle.classList.contains('is-active'), false,
    'a pointerup on the window still ends the drag');

  handle.dispatchEvent({ type: 'pointerdown', button: 0, pointerId: 22, clientX: 300, target: handle });
  handle.dispatchEvent({ type: 'lostpointercapture', pointerId: 22, target: handle });
  assert.equal(handle.classList.contains('is-active'), false,
    'losing the pointer capture ends the drag too');

  handle.dispatchEvent({ type: 'pointerdown', button: 0, pointerId: 23, clientX: 300, target: handle });
  readerDoc.dispatchEvent({ type: 'blur' });
  assert.equal(handle.classList.contains('is-active'), false,
    'a window blur ends the drag (the pointer can be released outside the page)');
  // Idempotent: a second release of the same gesture must not throw or persist anything.
  readerDoc.dispatchEvent({ type: 'pointerup' });

  globalThis.window.innerWidth = 1440;
  readerDoc.dispatchEvent({ type: 'resize' });
  await tick(30);
  const stored = store.get('settings').columnWidths;
  assert.deepEqual(
    [widthVar('--sidebar-w'), widthVar('--list-w')],
    [stored.sidebar, stored.list],
    'the stored split is re-applied after the aborted drag: `resizing` was not left set'
  );
}

// ---------------------------------------------------------------- 4. list focus on repaint
// The list used to rebuild on every flag change, which `replaceChildren` turned into "keyboard
// focus lands on the body". Cards are now patched in place when only their flags moved, so focus
// cannot be lost in the first place — and when the list *is* rebuilt (a card leaving the view),
// focus still has to come back to the right card.
{
  await publishFlags({});
  const before = cardFor('a2');
  before.focus();
  // Identity, not `assert.equal`: a strict-equality failure on a DOM node makes the assertion
  // library inspect the whole shim document graph (slow enough to look like a hang).
  assert.ok(readerDoc.activeElement === before, 'premise: the second card holds focus');

  // A flags write that keeps every card in the view: no rebuild, no focus loss.
  await publishFlags({ a1: FLAG_READ });
  assert.ok(cardFor('a2') === before, 'a flags-only change patches the existing card');
  assert.ok(readerDoc.activeElement === before, 'so the focused card keeps focus');

  // A write that changes *membership* — the unread view drops the card that just became read.
  // The list is rebuilt, and focus must come back to a real card in it rather than to the body.
  doc.querySelector('.nav-item[data-view="unread"]').dispatchEvent({ type: 'click' });
  await tick(40);
  const stillListed = cardFor('a1');
  if (stillListed) {
    stillListed.focus();
    assert.ok(readerDoc.activeElement === stillListed, 'premise: a listed card holds focus');
    await publishFlags({ a1: FLAG_READ, a2: FLAG_READ });
    const rebuilt = cardFor('a1');
    if (rebuilt) {
      assert.ok(rebuilt !== stillListed, 'premise: this write really did rebuild the list');
      assert.ok(readerDoc.activeElement === rebuilt,
        'focus returns to the same article card after the list is rebuilt');
      assert.ok(
        byId('articleList').querySelectorAll('.article-card[data-article-id]').includes(readerDoc.activeElement),
        'and it is the rebuilt card in the list, not the detached one'
      );
    }
  }
  doc.querySelector('.nav-item[data-view="all"]').dispatchEvent({ type: 'click' });
  await tick(40);
}

// ---------------------------------------------------------------- 5. card name on flags
// The accessible name is built once, when the card is created, while a read/star toggle patches
// the card in place. A screen reader kept hearing "未读" after the article had been read.
{
  await publishFlags({});
  const card = cardFor('a1');
  assert.ok(card.getAttribute('aria-label').endsWith('· 未读'),
    'premise: an unread card says so in its accessible name');

  // autoMarkRead: selecting the card is what marks it read (dot removed, counter decremented).
  card.dispatchEvent({ type: 'click', target: card });
  await tick(30);
  const readCard = cardFor('a1');
  assert.equal(readCard.classList.contains('is-read'), true, 'premise: the card is painted as read');
  assert.ok(readCard.querySelector('.unread-dot') === null, 'premise: its unread dot is gone');
  assert.equal(
    readCard.getAttribute('aria-label').includes('未读'),
    false,
    'the accessible name stops saying 未读 once the article is read'
  );

  const starBtn = readCard.querySelector('[data-card-action="star"]');
  starBtn.dispatchEvent({ type: 'click', target: starBtn });
  await tick(30);
  assert.ok(
    cardFor('a1').getAttribute('aria-label').includes('我的收藏'),
    'starring adds 我的收藏 to the accessible name without a full repaint'
  );
}

// ---------------------------------------------------------------- 6. copy link reports
// "Copy link" ignored a clipboard refusal while the sibling "copy feed address" action toasted:
// a keyboard user got no feedback at all that nothing had been copied.
{
  toast.textContent = '';
  const original = globalThis.navigator;
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: { clipboard: { writeText: async () => { throw new Error('denied'); } } },
  });
  try {
    byId('copyLinkBtn').dispatchEvent({ type: 'click' });
    await tick(30);
    assert.equal(toast.textContent, '操作失败，请稍后重试',
      'a refused clipboard write reports failure instead of leaving the button silently dead');
  } finally {
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: original });
  }
}

// ---------------------------------------------------------------- 7. feed badges
// `applyFeedBadges` runs on every read toggle and on every j/k with auto-mark-read, over every
// feed. It used to rebuild each feed's tooltip (relative time + several translations) even when
// that feed's number had not moved.
{
  // Everything read (a2 keeps its star), so both feed rows sit at zero unread.
  await publishFlags({ a1: FLAG_READ, a2: FLAG_READ | FLAG_STARRED, a3: FLAG_READ });
  assert.equal(unreadCount(), 0, 'premise: nothing is unread');
  const f1Name = feedRowFor('f1').querySelector('.feed-name');
  const f2Name = feedRowFor('f2').querySelector('.feed-name');
  // Sentinels: whatever still rewrites `title` shows up here.
  f1Name.title = 'sentinel-f1';
  f2Name.title = 'sentinel-f2';

  // a3 becomes unread again: f2's number moves 0 → 1 while f1's stays at 0.
  await publishFlags({ a1: FLAG_READ, a2: FLAG_READ });
  assert.equal(unreadCount(), 1, 'premise: a3 is unread again');
  assert.equal(f1Name.title, 'sentinel-f1',
    'a count update leaves a feed whose unread number did not change untouched');
  assert.notEqual(f2Name.title, 'sentinel-f2',
    'and still refreshes the tooltip of the feed whose number did change');

  await publishFlags({});
}

// ---------------------------------------------------------------- 8. per-feed refresh button
// The refresh affordance was a `<span>`: pointer-only. A keyboard user could reach it only
// through Shift+F10 → 刷新此订阅源.
{
  const refreshBtn = feedRowFor('f1').querySelector('[data-feed-refresh]');
  assert.ok(refreshBtn, 'the row exposes a refresh control');
  assert.equal(refreshBtn.tagName, 'BUTTON', 'the refresh affordance is a real button');
  assert.equal(refreshBtn.getAttribute('type'), 'button', 'and it is a plain (non-submit) button');
  assert.equal(refreshBtn.getAttribute('aria-label'), '点击图标刷新此订阅源',
    'the button carries an accessible name');

  const viewBefore = byId('currentViewTitle').textContent;
  // Enter on the button belongs to the button: the row handler must not open the feed view.
  refreshBtn.dispatchEvent({ type: 'keydown', key: 'Enter', target: refreshBtn });
  await tick(20);
  assert.equal(byId('currentViewTitle').textContent, viewBefore,
    'Enter on the refresh button does not open the feed view');

  const refreshesBefore = sent.filter((m) => m.type === 'REFRESH_FEEDS' && m.feedId === 'f1').length;
  refreshBtn.dispatchEvent({ type: 'click', target: refreshBtn });
  await tick(60);
  assert.equal(
    sent.filter((m) => m.type === 'REFRESH_FEEDS' && m.feedId === 'f1').length,
    refreshesBefore + 1,
    'activating the button refreshes that one feed'
  );
  assert.equal(byId('currentViewTitle').textContent, viewBefore,
    'and clicking it does not also open the feed view');
}

// ---------------------------------------------------------------- 9. OPML export anchor
// The export used to click a *detached* `<a download>`: current Chromium honours that, older
// builds and other Firefox versions ignore it, so the export silently did nothing there.
{
  const clicked = [];
  const originalClick = ShimElement.prototype.click;
  ShimElement.prototype.click = function patchedClick(...args) {
    // The shim has no `download` setter, so the property (not an attribute) is what the handler
    // assigns; recording the parent *at click time* is the whole point of this check.
    if (this.tagName === 'A' && this.download) clicked.push({ node: this, parent: this.parentNode });
    return originalClick.apply(this, args);
  };
  try {
    byId('exportOpmlBtn').dispatchEvent({ type: 'click' });
  } finally {
    ShimElement.prototype.click = originalClick;
  }
  assert.equal(clicked.length, 1, 'the export clicks exactly one download anchor');
  assert.ok(clicked[0].parent === readerDoc.body,
    'and that anchor is attached to the document when it is clicked');
  assert.ok(clicked[0].node.parentNode === null, 'the anchor is removed again afterwards');
}

// ---------------------------------------------------------------- 10. sidebar focus vs. menu
// `renderSidebar` captured `document.activeElement` *after* closing the feed menu. While the
// menu owned the focus that element is a menu item, so the rebuilt row could not be re-focused
// and the keyboard position was lost.
{
  const row = feedRowFor('f1');
  byId('feedTree').dispatchEvent({
    type: 'contextmenu', target: row, clientX: 40, clientY: 60,
  });
  await tick(20);
  assert.equal(byId('feedMenu').hidden, false, 'premise: the feed menu is open');
  assert.ok(readerDoc.activeElement === byId('feedMenu').querySelector('[data-menu-action]'),
    'premise: the menu item holds focus');

  // A feed record change repaints the sidebar while the menu is still open.
  store.set('feeds', store.get('feeds').map((f) => (
    f.id === 'f1' ? { ...f, title: 'A 订阅源 2' } : f
  )));
  for (const fn of storageListeners) fn({ feeds: {} }, 'local');
  await tick(200);

  assert.equal(byId('feedMenu').hidden, true, 'the menu is closed by the repaint');
  assert.ok(readerDoc.activeElement === feedRowFor('f1'),
    'focus lands on the rebuilt row of the feed whose menu was open');
}

// ---------------------------------------------------------------- 11. pending-read overlay
// `flushPendingReads` drained the queue before awaiting the write, so during that window the
// optimistic read protected nothing: a flags write from another context made the just-opened
// article unread again (badge up, dot back), and then read again.
{
  // Let any batch queued by the sections above reach the background first.
  await tick(900);
  await publishFlags({});
  assert.equal(unreadCount(), 3, 'premise: every article starts unread');

  const release = holdNextReply('MARK_ARTICLES_READ');
  const card = cardFor('a3');
  card.dispatchEvent({ type: 'click', target: card });
  await tick(20);
  await tick(900); // AUTO_READ_FLUSH_MS
  const batch = sent.filter((m) => m.type === 'MARK_ARTICLES_READ').pop();
  assert.ok(batch && batch.articleIds.includes('a3'),
    'the queued read reached the background and is held open there');
  const unreadWhileInFlight = unreadCount();
  assert.equal(unreadWhileInFlight, 2, 'premise: the opened article is not counted as unread');

  // Another context writes its flags table while our read is still in flight.
  await publishFlags({});
  assert.equal(unreadCount(), unreadWhileInFlight,
    'a flags write landing during the read flush does not flip the article back to unread');
  assert.equal(cardFor('a3').classList.contains('is-read'), true,
    'the card stays painted as read for the whole in-flight window');

  release();
  await tick(60);
  await publishFlags({});
  assert.equal(unreadCount(), 3,
    'once the write settles the overlay lets go and the store wins again');
  assert.equal(cardFor('a3').classList.contains('is-read'), false,
    'and the card follows the store rather than a stale optimistic mark');
}

// ---------------------------------------------------------------- 11b. a flag toggle patches cards in place
// `renderArticleList` rebuilt the whole window whenever a card's read/star state changed, so a
// read toggle on a 1000-card window replaced ~10 000 nodes to change one class name — and the
// in-place `paintReadState` the toggle path had just done was undone by its own write echo.
{
  // "All articles" with no search or filter: every card stays in the list whatever its flags say,
  // so the only thing a flag write changes is what each card paints.
  doc.querySelector('.nav-item[data-view="all"]').dispatchEvent({ type: 'click' });
  await tick(40);
  const before = byId('articleList').querySelector('.article-card[data-article-id="a2"]');
  assert.ok(before, 'premise: the card is rendered');
  assert.equal(byId('articleList').querySelectorAll('.article-card').length, 3, 'premise: all three cards are listed');

  // Flip a2's read state from another context.
  await publishFlags({ a1: FLAG_READ, a2: FLAG_STARRED, a3: FLAG_READ });
  const after = byId('articleList').querySelector('.article-card[data-article-id="a2"]');
  assert.equal(after === before, true,
    'a flags-only change reuses the existing card node instead of rebuilding the window');
  assert.equal(after.classList.contains('is-read'), false, 'and the card paints the new state');
  await publishFlags({});
}

// The accessible name names the read state, the star state and the kept state, so a patch that
// only rebuilt it on a read change left a card announcing the opposite of what it showed.
{
  const card = cardFor('a1');
  const before = card.getAttribute('aria-label');
  await publishFlags({ a1: FLAG_STARRED, a2: FLAG_READ | FLAG_STARRED });
  const starredCard = cardFor('a1');
  assert.equal(starredCard === card, true, 'premise: the star toggle patches in place');
  assert.notEqual(starredCard.getAttribute('aria-label'), before, 'a star toggle updates the accessible name');
  assert.ok(
    starredCard.querySelector('[data-card-action="star"]').classList.contains('starred'),
    'and the star control paints the new state'
  );
  await publishFlags({});
}

// ---------------------------------------------------------------- 12. subscribe in flight
// Only the submit button was disabled: Esc, ×, 取消 and a backdrop click dismissed the dialog
// while the fetch was still running, and the held reply then announced a subscription for a form
// the user believed they had abandoned.
{
  byId('addFeedBtn').dispatchEvent({ type: 'click' });
  await tick(20);
  assert.equal(byId('feedModal').hidden, false, 'premise: the subscribe dialog is open');
  byId('feedUrlInput').value = 'https://new.test/feed.xml';

  const release = holdNextReply('ADD_FEED');
  byId('feedForm').dispatchEvent({ type: 'submit' });
  await tick(30);
  assert.equal(byId('feedSubmitBtn').disabled, true, 'premise: the submit button is disabled');

  const feedModal = byId('feedModal');
  // Esc (focus is in the URL field, so this is the "input" branch of the key handler).
  readerDoc.dispatchEvent({ type: 'keydown', key: 'Escape' });
  assert.equal(feedModal.hidden, false, 'Esc cannot dismiss the dialog while the subscribe is in flight');
  // Backdrop click (a press and a release on the backdrop itself).
  feedModal.dispatchEvent({ type: 'pointerdown', target: feedModal });
  feedModal.dispatchEvent({ type: 'click', target: feedModal });
  assert.equal(feedModal.hidden, false,
    'a backdrop click cannot dismiss the dialog while the subscribe is in flight');
  // The × button.
  feedModal.querySelector('[data-close="feedModal"]').dispatchEvent({ type: 'click' });
  assert.equal(feedModal.hidden, false,
    'the close button cannot dismiss the dialog while the subscribe is in flight');

  release();
  await tick(80);
  assert.equal(feedModal.hidden, true, 'the dialog closes itself once the reply lands');
  assert.ok(toast.textContent.includes('已成功订阅'),
    `the outcome is reported after the dialog closes (toast: "${toast.textContent}")`);
}

// ---------------------------------------------------------------- 13. rule write in flight
// Every rule path posts the *whole* rule array built from `state.filterRules`. Two submits that
// overlap both carry the same snapshot, so the second overwrote the first and a rule was lost.
{
  byId('filterRulesBtn').dispatchEvent({ type: 'click' });
  await tick(20);
  assert.equal(byId('filterModal').hidden, false, 'premise: the rule dialog is open');
  byId('filterPatternInput').value = '促销';

  const ruleRow = byId('filterRulesList').querySelector('.filter-rule-item[data-rule-id]');
  assert.ok(ruleRow, 'premise: the existing rule has a row with controls');

  const writesBefore = sent.filter((m) => m.type === 'SAVE_FILTER_RULES').length;
  const release = holdNextReply('SAVE_FILTER_RULES');
  byId('filterRuleForm').dispatchEvent({ type: 'submit' });
  await tick(30);
  assert.equal(byId('filterSubmitBtn').disabled, true,
    'the submit button is out of play while the rule array write is in flight');
  assert.equal(ruleRow.querySelector('input[type="checkbox"]').disabled, true,
    'the row toggle is out of play too');
  assert.equal(ruleRow.querySelector('button[data-rule-action="delete"]').disabled, true,
    'and so is the row delete button');

  // A second submit during the write must not post the same snapshot again.
  byId('filterPatternInput').value = '秒杀';
  byId('filterRuleForm').dispatchEvent({ type: 'submit' });
  await tick(30);
  assert.equal(
    sent.filter((m) => m.type === 'SAVE_FILTER_RULES').length,
    writesBefore + 1,
    'a second submit while the write is in flight is dropped instead of overwriting the first'
  );

  release();
  await tick(60);
  assert.equal(byId('filterSubmitBtn').disabled, false,
    'the submit button is restored once the write settles');
  const savedRules = store.get('filterRules');
  assert.equal(savedRules.length, 2, 'the first rule was written');
  assert.ok(savedRules.some((rule) => rule.pattern === '促销'), 'and it is the one from the first submit');
  assert.equal(savedRules.some((rule) => rule.pattern === '秒杀'), false,
    'the dropped second submit left no trace');
}

// ---------------------------------------------------------------- 14. popup
// The popup reported success for a refused settings write (theme/language), and it re-read the
// whole store on every read/star flag write.
{
  // A second page in the same process: re-install the globals, then boot popup.js against the
  // popup document. `extApi` is the same chrome mock, so `sent`/`storageListeners` stay shared.
  const popupGlobals = installGlobals({ html: popupHtml, url: 'chrome-extension://test/popup.html' });
  const popupDoc = popupGlobals.doc;
  await import('../src/popup.js');
  await tick(60);

  const popupToast = popupDoc.getElementById('toast');
  assert.equal(popupDoc.getElementById('unreadBadge').textContent, '2', 'the popup counts the unread articles');

  refusedTypes.add('UPDATE_SETTINGS');
  // Theme: applyTheme('system') leaves no data-theme attribute at all.
  assert.equal(popupDoc.documentElement.getAttribute('data-theme'), null, 'premise: the theme is "system"');
  popupDoc.getElementById('themeToggleBtn').dispatchEvent({ type: 'click' });
  await tick(40);
  assert.equal(popupDoc.documentElement.getAttribute('data-theme'), null,
    'a refused theme write restores the previous theme instead of leaving the popup on it');
  assert.equal(popupToast.textContent, '操作失败，请稍后重试',
    'and the popup says the write failed instead of reporting a switch that did not happen');

  const langBtn = popupDoc.getElementById('langToggleBtn');
  assert.equal(langBtn.textContent, 'EN', 'premise: the language toggle offers English');
  langBtn.dispatchEvent({ type: 'click' });
  await tick(40);
  assert.equal(langBtn.textContent, 'EN',
    'a refused language write reverts the label instead of leaving the popup in a language storage rejected');
  assert.equal(popupToast.textContent, '操作失败，请稍后重试',
    'and it reports the failure');
  refusedTypes.delete('UPDATE_SETTINGS');

  // Flags-only change from another context: recompute in place, do not re-read the store.
  const readsBefore = fullStoreReads;
  for (const fn of storageListeners) fn({ articleFlags: { newValue: {} } }, 'local');
  await tick(40);
  assert.equal(fullStoreReads, readsBefore,
    'a flags-only change updates the popup without re-reading the whole store');
  assert.equal(popupDoc.getElementById('unreadBadge').textContent, '3',
    'the unread badge is recomputed from the flag table in place');
}

assert.equal(handlerErrors.length, 0,
  `no reader handler may throw (got: ${handlerErrors.map(String).join(' | ')})`);

console.log(
  'UI REGRESSIONS PASSED: j/k sort direction, fitted-width drags, resizing recovery, list focus, '
  + `card names, badge caching, refresh button, OPML anchor, sidebar focus, pending-read overlay, `
  + 'subscribe/rule in-flight guards, in-place card patching on a flags-only change, '
  + `popup write reporting and flags fast path (${sent.length} background messages).`
);
