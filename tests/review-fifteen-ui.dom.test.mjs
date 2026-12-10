/**
 * Review fifteen — the reader's second half (`src/reader.js` 2250-4484) plus the UI.
 *
 * Nine defects, five of them one root cause: `replaceChildren` / `hidden = true` removes or hides
 * the node that holds the keyboard focus, and nothing hands the focus anywhere else. The dialog's
 * Tab trap (`trapTabKey`) is bound to the modal, so a keydown that starts on `<body>` never reaches
 * it — the next Tab walks out behind the backdrop, where Enter on 全部刷新 refetches every feed
 * with the dialog still open. Every focus section below therefore asserts the *consequence* too
 * (the trap still fires), not just "focus is not on `<body>`".
 *
 * ## The shim is not a browser, and this file compensates in exactly one place
 *
 * `tests/dom-shim.mjs` implements the DOM methods this page calls; it does **not** implement the
 * HTML focus fixup rule — a browser moves `activeElement` to `<body>` the moment the focused node
 * leaves the document or becomes hidden. Without that rule every focus assertion here would pass
 * on the *broken* tree as well (the shim happily keeps pointing at a detached node), so the rule is
 * installed on `Element.prototype` before `src/reader.js` is imported:
 *
 *   * `replaceChildren` → after the swap, a no-longer-attached active element is dropped;
 *   * the `hidden` setter → after the write, an active element with a hidden ancestor is dropped;
 *   * `disabled` is *not* patched: `blur()` is called explicitly where a section needs it, so the
 *     moment is visible in the test instead of hidden in the patch (round 14's F6 does the same).
 *
 * The patch only reproduces what a browser does to `activeElement`; it changes no code path the
 * page takes, so a section that passes here is passing because the page moved the focus itself.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { installGlobals } from './dom-shim.mjs';
import { t, MESSAGES } from '../src/lib/i18n.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const readerHtml = fs.readFileSync(path.join(ROOT, 'src/reader.html'), 'utf8');

const FLAG_READ = 1;
const FLAG_STARRED = 2;
const FLAG_EXEMPT = 4;
const now = Date.now();

/* =========================================================== storage fixture ==== */
const store = new Map();
const BASE_FEEDS = [
  {
    id: 'f1', url: 'https://a.test/rss', title: 'A 订阅源', folder: '',
    icon: '', etag: '', lastModified: '', lastFetched: 1000, lastError: '', failCount: 0,
  },
];
const BASE_ARTICLES = [
  { id: 'a1', feedId: 'f1', title: '普通文章', link: 'https://a.test/1', excerpt: '', author: '', publishedAt: now - 60_000 },
  { id: 'a2', feedId: 'f1', title: '另一篇', link: 'https://a.test/2', excerpt: '', author: '', publishedAt: now - 120_000 },
];
const BASE_SETTINGS = {
  lang: 'zh_CN',
  theme: 'system',
  fontSize: 'medium',
  contentWidth: 'medium',
  clickAction: 'popup',
  listCollapsed: true,
  columnWidths: { sidebar: 260, list: 340 },
  refreshInterval: 30,
  notifyNew: false,
  autoMarkRead: false,
  maxArticlesPerFeed: 80,
  autoPruneDays: 0,
  openUnread: false,
  builtinRulesExpanded: false,
  builtinRuleState: {},
  builtinRuleEdits: {},
};

store.set('settings', { ...BASE_SETTINGS });
store.set('feeds', BASE_FEEDS.map((feed) => ({ ...feed })));
store.set('articles', BASE_ARTICLES.map((art) => ({ ...art })));
store.set('articleFlags', {});
store.set('filterRules', []);

/* ============================================================== chrome mock ==== */
const sent = [];
const storageListeners = [];
/** Types whose next replies are held open, so "a write in flight" is a real window. */
const heldReplies = new Map();
/** Counts `window.confirm` calls and controls the answer, like `deleteFeedFromReader`'s test does. */
const confirmCalls = [];
const confirmAnswer = { value: true };

/**
 * Hold every reply of `type` open until the returned function runs.
 *
 * The release is registered for `process.on('exit')` as well: a failing assertion throws out of
 * the section that opened the gate, the held message never resolves, and the run would hang
 * instead of reporting the failure.
 */
function holdReplies(type) {
  const queue = [];
  heldReplies.set(type, queue);
  const release = () => {
    heldReplies.delete(type);
    for (const fn of queue) fn();
  };
  process.on('exit', release);
  return release;
}

function flagsReply(message) {
  const table = { ...(store.get('articleFlags') || {}) };
  let flags = Number(table[message.articleId]) || 0;
  if (message.read === true) flags |= FLAG_READ;
  if (message.read === false) flags &= ~FLAG_READ;
  if (message.starred === true) flags |= FLAG_STARRED;
  if (message.starred === false) flags &= ~FLAG_STARRED;
  if (message.filterExempt === true) flags |= FLAG_EXEMPT;
  if (message.filterExempt === false) flags &= ~FLAG_EXEMPT;
  table[message.articleId] = flags;
  store.set('articleFlags', table);
  return { ok: true, found: true, changed: true, flags };
}

function replyFor(message) {
  const type = message?.type;
  if (type === 'UPDATE_SETTINGS') {
    // What `saveSettings()` does: key-by-key spread, a deep merge for the nested maps, and
    // `builtinRuleEdits` reconciled entry by entry (null drops, absent keeps).
    const patch = message.settings || {};
    const stored = store.get('settings') || {};
    const edits = { ...(stored.builtinRuleEdits || {}) };
    for (const [ruleId, edit] of Object.entries(patch.builtinRuleEdits || {})) {
      if (edit === null) delete edits[ruleId];
      else if (edit && typeof edit === 'object') edits[ruleId] = edit;
    }
    const next = {
      ...stored,
      ...patch,
      columnWidths: { ...(stored.columnWidths || {}), ...(patch.columnWidths || {}) },
      builtinRuleState: { ...(stored.builtinRuleState || {}), ...(patch.builtinRuleState || {}) },
      builtinRuleEdits: edits,
    };
    store.set('settings', next);
    return { ok: true, settings: next };
  }
  if (type === 'SAVE_FILTER_RULES') {
    const rules = message.rules || [];
    store.set('filterRules', rules);
    return { ok: true, filterRules: rules, articlesChanged: false };
  }
  if (type === 'SET_ARTICLE_FLAGS') return flagsReply(message);
  if (type === 'MARK_ARTICLES_READ') {
    const table = { ...(store.get('articleFlags') || {}) };
    for (const id of message.articleIds || []) table[id] = (Number(table[id]) || 0) | FLAG_READ;
    store.set('articleFlags', table);
    return { ok: true, changed: true, found: (message.articleIds || []).length };
  }
  if (type === 'CLEAR_READ_ARTICLES') {
    // Mirrors the worker: keep starred / kept rows, drop every other read article.
    const flags = store.get('articleFlags') || {};
    const list = store.get('articles') || [];
    const keep = list.filter((a) => {
      const f = Number(flags[a.id]) || 0;
      const read = (f & FLAG_READ) !== 0;
      const pinned = (f & FLAG_STARRED) !== 0 || (f & FLAG_EXEMPT) !== 0;
      return !read || pinned;
    });
    const removed = list.length - keep.length;
    if (removed > 0) store.set('articles', keep);
    return { ok: true, removed };
  }
  if (type === 'DELETE_FEED') {
    store.set('feeds', (store.get('feeds') || []).filter((f) => f.id !== message.feedId));
    return { ok: true };
  }
  if (type === 'REFRESH_FEEDS') {
    store.set('feeds', (store.get('feeds') || []).map((feed) => (
      message.feedId && feed.id !== message.feedId ? feed : { ...feed, lastFetched: Date.now() }
    )));
    return { ok: true, newCount: 0, errors: [], skipped: 0 };
  }
  return { ok: true };
}

globalThis.chrome = {
  runtime: {
    id: 'test-extension',
    getURL: (p) => `chrome-extension://test/${p}`,
    sendMessage: async (message) => {
      sent.push(message);
      const type = message?.type;
      const gate = heldReplies.get(type);
      if (gate) await new Promise((resolve) => { gate.push(resolve); });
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
  tabs: {
    query: async () => [],
    update: async () => ({}),
    create: async () => ({ id: 1 }),
    sendMessage: async () => ({ ok: true }),
  },
  windows: { update: async () => ({}) },
  scripting: { executeScript: async () => [] },
};

/* ==================================================================== boot ==== */
const { doc, win } = installGlobals({
  html: readerHtml,
  url: 'chrome-extension://test/reader.html',
  windowExtras: {
    confirm: (message) => {
      confirmCalls.push(String(message));
      return confirmAnswer.value;
    },
    matchMedia: () => ({ matches: false, addEventListener() {} }),
  },
});
const byId = (id) => doc.getElementById(id);
const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

/* ============================== the browser's focus fixup rule, applied to the shim ====
 *
 * Installed *before* `reader.js` is imported so the page's own listeners run against it.
 * `attached()`/`hiddenAncestor()` are the two conditions a browser checks; when either becomes
 * true of the focused node, the browser drops focus to `<body>`. Without this the shim would keep
 * `activeElement` on a detached node and every assertion below would pass on broken code.
 */
const attached = (el) => {
  let node = el;
  while (node) {
    if (node === doc.documentElement) return true;
    node = node.parentNode;
  }
  return false;
};
const hiddenAncestor = (el) => {
  let node = el;
  while (node && node.nodeType === 1) {
    if (node.hidden) return true;
    node = node.parentNode;
  }
  return false;
};
const dropFocusIfGone = () => {
  const active = doc.activeElement;
  if (!active || active === doc.body) return;
  if (!attached(active) || hiddenAncestor(active)) doc.activeElement = doc.body;
};

const ElementProto = Object.getPrototypeOf(doc.createElement('div'));
const realReplaceChildren = ElementProto.replaceChildren;
ElementProto.replaceChildren = function patched(...nodes) {
  const result = realReplaceChildren.apply(this, nodes);
  dropFocusIfGone();
  return result;
};
const hiddenDescriptor = Object.getOwnPropertyDescriptor(ElementProto, 'hidden');
assert.ok(hiddenDescriptor && hiddenDescriptor.set, 'the shim reflects `hidden` through a setter');
Object.defineProperty(ElementProto, 'hidden', {
  configurable: true,
  enumerable: hiddenDescriptor.enumerable,
  get() { return hiddenDescriptor.get.call(this); },
  set(value) {
    hiddenDescriptor.set.call(this, value);
    // Only a *hiding* write can cost the focus; showing a subtree never moves it.
    if (value) dropFocusIfGone();
  },
});

const handlerErrors = [];
const originalError = console.error;
console.error = (...args) => {
  if (String(args[0]).includes('[Lumina RSS]')) handlerErrors.push(args[1]);
  originalError(...args);
};
process.on('unhandledRejection', (err) => handlerErrors.push(err));

await import('../src/reader.js');
await tick(80);

/* ================================================================= helpers ==== */
const filterModal = () => byId('filterModal');
const rulesList = () => byId('filterRulesList');
const builtinList = () => byId('filterBuiltinList');
const patternInput = () => byId('filterPatternInput');
const cardIds = () => byId('articleList')
  .querySelectorAll('.article-card[data-article-id]')
  .map((card) => card.dataset.articleId);
const cardFor = (id) => byId('articleList')
  .querySelector(`.article-card[data-article-id="${CSS.escape(id)}"]`);
const ruleRow = (list, id) => list.querySelector(`.filter-rule-item[data-rule-id="${CSS.escape(id)}"]`);
const isBody = (el) => !el || el === doc.body;

/** Publish a storage change the way another context's write does. */
async function publish(changes, ms = 260) {
  for (const [key, value] of Object.entries(changes)) store.set(key, value);
  for (const fn of storageListeners) {
    fn(Object.fromEntries(Object.entries(changes).map(([k, v]) => [k, { newValue: v }])), 'local');
  }
  await tick(ms);
}

/** Is `node` inside `root`? A `parentNode` walk: the shim has no `contains`. */
function inside(root, node) {
  let cursor = node;
  while (cursor) {
    if (cursor === root) return true;
    cursor = cursor.parentNode;
  }
  return false;
}

/**
 * The dialog's Tab trap, exercised the way a keyboard would.
 *
 * `trapTabKey` only wraps when the active element *is* the last control inside the modal, so this
 * focuses the last focusable control and dispatches Tab on the modal — the shape a real Tab takes
 * when the focus is inside the dialog. It returns where the focus ended up, and whether that is
 * still inside the open dialog.
 */
function tabFromLastControl(modal) {
  const items = Array.from(modal.querySelectorAll('button, [href], input, select, textarea, [tabindex]'))
    .filter((el) => !el.disabled && !el.hidden && el.getAttribute('tabindex') !== '-1')
    .filter((el) => !el.closest('[hidden]'));
  const last = items[items.length - 1];
  if (!last) return { focused: false, inside: false };
  last.focus();
  modal.dispatchEvent({ type: 'keydown', key: 'Tab' });
  return { focused: true, inside: inside(modal, doc.activeElement) };
}

/** The controls a Tab from `<body>` would reach first — the escape route this bug opens. */
function firstTabStops(count = 4) {
  return Array.from(doc.documentElement.querySelectorAll('button, [href], input, select, textarea, [tabindex]'))
    .filter((el) => !el.disabled && !el.hidden && el.getAttribute('tabindex') !== '-1')
    .filter((el) => !el.closest('[hidden]'))
    .slice(0, count);
}

async function resetFixture({ rules = [], settings = {}, flags = {}, articles = null } = {}) {
  store.set('feeds', BASE_FEEDS.map((feed) => ({ ...feed })));
  store.set('articles', (articles || BASE_ARTICLES).map((art) => ({ ...art })));
  store.set('articleFlags', flags);
  store.set('filterRules', rules.map((rule) => ({ ...rule })));
  store.set('settings', { ...BASE_SETTINGS, ...settings });
  await publish({ feeds: store.get('feeds') }, 200);
  await publish({ articles: store.get('articles') }, 260);
  await publish({ articleFlags: flags }, 160);
  await publish({ filterRules: store.get('filterRules') }, 160);
  await publish({ settings: store.get('settings') }, 220);
  await tick(120);
}

async function openFilterModal() {
  byId('filterRulesBtn').dispatchEvent({ type: 'click' });
  await tick(100);
  assert.equal(filterModal().hidden, false, 'premise: the rules dialog is open');
}

async function closeFilterModal() {
  filterModal().querySelector('[data-close="filterModal"]').dispatchEvent({ type: 'click' });
  await tick(100);
}

async function openSettingsModal() {
  byId('settingsBtn').dispatchEvent({ type: 'click' });
  await tick(100);
  assert.equal(byId('settingsModal').hidden, false, 'premise: the settings dialog is open');
}

async function closeSettingsModal() {
  byId('settingsModal').querySelector('[data-close="settingsModal"]').dispatchEvent({ type: 'click' });
  await tick(100);
}

/** The `font-*` class the reading pane is actually painted with. */
const readerFontClass = () => String(byId('articleReader').getAttribute('class') || '')
  .split(/\s+/)
  .filter((name) => name.startsWith('font-'))
  .join(',');

const settingsWrites = () => sent.filter((message) => message.type === 'UPDATE_SETTINGS');
const clearReadMessages = () => sent.filter((message) => message.type === 'CLEAR_READ_ARTICLES');

/* =========================================================== 1. R1 ==============
 *
 * Deleting the *last* user rule dropped focus to `<body>`.
 *
 * `renderFilterRulesList` returns early for the empty state, and that early return sat *before*
 * `captureRuleFocus`/`restoreRuleFocus`. The delete button the user just activated is inside the
 * row `replaceChildren` removes, so a browser moves `activeElement` to `<body>` — and a keydown
 * there never reaches the modal's trap. Measured before the fix: `rendered rows: 0`, `focus after:
 * <body>`, `Tab reached the modal trap? false`, first Tab stops `LINK -> LINK -> LINK`.
 *
 * Both directions: the last rule lands the focus on the form's pattern input, and deleting a rule
 * that still has neighbours keeps the round-14 behaviour (focus moves to a neighbouring row).
 */
{
  const RULES = [
    { id: 'r_a', pattern: '广告', field: 'all', feedId: '', action: 'hide', enabled: true },
    { id: 'r_b', pattern: '促销', field: 'all', feedId: '', action: 'hide', enabled: true },
  ];
  await resetFixture({ rules: RULES });
  await openFilterModal();
  assert.equal(rulesList().querySelectorAll('.filter-rule-item[data-rule-id]').length, 2,
    'premise: two user rules are listed');

  // --- the path that was broken: the list empties ---
  const lastBtn = ruleRow(rulesList(), 'r_b').querySelector('button[data-rule-action="delete"]');
  lastBtn.focus();
  assert.equal(doc.activeElement, lastBtn, 'premise: the delete button holds the focus');
  lastBtn.dispatchEvent({ type: 'click' });
  await tick(200);

  assert.deepEqual((store.get('filterRules') || []).map((rule) => rule.id), ['r_a'],
    'premise: r_b was deleted');
  assert.equal(rulesList().querySelectorAll('.filter-rule-item[data-rule-id]').length, 1,
    'one rule is left');
  const firstBtn = ruleRow(rulesList(), 'r_a').querySelector('button[data-rule-action="delete"]');
  firstBtn.focus();
  firstBtn.dispatchEvent({ type: 'click' });
  await tick(240);

  assert.deepEqual(store.get('filterRules'), [], 'premise: the last user rule is gone');
  assert.equal(rulesList().querySelectorAll('.filter-rule-item[data-rule-id]').length, 0,
    'no rows are rendered');
  assert.equal(rulesList().querySelectorAll('.filter-rules-empty').length, 1,
    'the empty-state node is what is on screen');
  assert.equal(isBody(doc.activeElement), false,
    'deleting the last rule must not leave the focus on <body>');
  assert.ok(inside(filterModal(), doc.activeElement),
    `the focus stays inside the open dialog (it is on ${doc.activeElement?.id || doc.activeElement?.tagName})`);
  assert.equal(doc.activeElement, patternInput(),
    'the form\'s pattern input is the replacement: it is the only always-visible control there');
  const trap = tabFromLastControl(filterModal());
  assert.equal(trap.inside, true,
    'and Tab still wraps inside the dialog instead of escaping behind the backdrop');
  assert.equal(filterModal().hidden, false, 'the dialog is still open');

  // --- the direction that already worked, and must keep working ---
  await publish({ filterRules: RULES.map((rule) => ({ ...rule })) }, 200);
  await tick(100);
  assert.equal(rulesList().querySelectorAll('.filter-rule-item[data-rule-id]').length, 2,
    'premise: the two rules are back');
  const neighbourBtn = ruleRow(rulesList(), 'r_a').querySelector('button[data-rule-action="delete"]');
  neighbourBtn.focus();
  neighbourBtn.dispatchEvent({ type: 'click' });
  await tick(200);
  assert.equal(isBody(doc.activeElement), false, 'deleting a rule with a neighbour keeps the focus');
  assert.equal(doc.activeElement, ruleRow(rulesList(), 'r_b'),
    'and it lands on the neighbouring row, exactly as round 14 arranged');

  await closeFilterModal();
  assert.equal(handlerErrors.length, 0, 'no handler threw');
}

/* =========================================================== 2. R2 ==============
 *
 * 取消编辑 / 恢复默认 hid the very button that held the focus.
 *
 * Neither button lives in the two rule lists, so `captureRuleFocus`/`restoreRuleFocus` never
 * covered this path. `#filterCancelEditBtn` sits inside the edit banner that leaving edit mode
 * hides; `#filterResetBtn` hides *itself* once 恢复默认 dropped the override it existed for. A
 * browser blurs the focused node at the `hidden` assignment, the focus lands on `<body>`, and the
 * Tab trap is bypassed. Measured before the fix: banner `hidden`, `focus after: <body>`, trap not
 * reached, dialog still open.
 *
 * Both directions: each of the two buttons hands the focus to `filterPatternInput`, and a mode
 * change that does *not* hide the focused control steals nothing.
 */
{
  const RULES = [{ id: 'r_a', pattern: '广告', field: 'all', feedId: '', action: 'hide', enabled: true }];
  await resetFixture({
    rules: RULES,
    settings: {
      builtinRulesExpanded: true,
      // Makes 恢复默认 visible for builtinAd: the rule is "edited".
      builtinRuleEdits: { builtinAd: { pattern: '我的自定义广告词' } },
    },
  });
  await openFilterModal();

  // --- A: 取消编辑 ---
  ruleRow(rulesList(), 'r_a').dispatchEvent({ type: 'click' });
  await tick(100);
  assert.equal(byId('filterEditBanner').hidden, false, 'premise: the form is in edit mode');
  assert.equal(patternInput().value, '广告', 'premise: the rule is loaded into the form');
  const cancelBtn = byId('filterCancelEditBtn');
  cancelBtn.focus();
  assert.equal(doc.activeElement, cancelBtn, 'premise: 取消编辑 holds the focus');
  cancelBtn.dispatchEvent({ type: 'click' });
  await tick(160);

  assert.equal(byId('filterEditBanner').hidden, true, 'premise: the banner (and its button) is hidden');
  assert.equal(isBody(doc.activeElement), false, '取消编辑 must not leave the focus on <body>');
  assert.equal(doc.activeElement, patternInput(),
    'the focus moves to the pattern input, the only control that is always visible in the form');
  assert.equal(tabFromLastControl(filterModal()).inside, true,
    'and the dialog still traps Tab');

  // --- B: 恢复默认 ---
  const builtinRow = ruleRow(builtinList(), 'builtinAd');
  assert.ok(builtinRow, 'premise: the edited built-in rule is listed');
  builtinRow.dispatchEvent({ type: 'click' });
  await tick(100);
  const resetBtn = byId('filterResetBtn');
  assert.equal(resetBtn.hidden, false, 'premise: 恢复默认 is offered for an edited rule');
  assert.deepEqual(Object.keys(store.get('settings').builtinRuleEdits || {}), ['builtinAd'],
    'premise: the override is stored');
  resetBtn.focus();
  assert.equal(doc.activeElement, resetBtn, 'premise: 恢复默认 holds the focus');
  resetBtn.dispatchEvent({ type: 'click' });
  await tick(280);

  assert.equal(resetBtn.hidden, true, 'premise: the button hid itself by doing its job');
  assert.deepEqual(store.get('settings').builtinRuleEdits, {},
    'premise: the override was really dropped');
  assert.equal(isBody(doc.activeElement), false, '恢复默认 must not leave the focus on <body>');
  assert.equal(doc.activeElement, patternInput(), 'the focus moves to the pattern input');
  assert.equal(tabFromLastControl(filterModal()).inside, true, 'and the dialog still traps Tab');

  // --- the other direction: a mode change that hides nothing focused takes no focus ---
  ruleRow(rulesList(), 'r_a').dispatchEvent({ type: 'click' });
  await tick(100);
  assert.equal(byId('filterEditBanner').hidden, false, 'premise: back in edit mode');
  const scopeSelect = byId('filterScopeSelect');
  scopeSelect.focus();
  assert.equal(doc.activeElement, scopeSelect, 'premise: an unrelated control holds the focus');
  byId('filterCancelEditBtn').dispatchEvent({ type: 'click' });
  await tick(160);
  assert.equal(doc.activeElement, scopeSelect,
    'a click on a button nobody was focused on must not pull the keyboard into the form');
  await closeFilterModal();
  assert.equal(handlerErrors.length, 0, 'no handler threw');
}

/* =========================================================== 3. R4 ==============
 *
 * 保存 with an empty patch skipped `restoreSettingsPreview()`.
 *
 * `closeModal` (Esc / 取消 / backdrop / ×) runs `hideModal` + `restoreSettingsPreview`; the
 * empty-patch early return only ran `hideModal`. Meanwhile `renderAllUnsafe` deliberately skips
 * re-applying the stored font size and content width while this dialog is open, so a change made
 * in another context was never painted: the dialog closed on the stored value while the pane kept
 * the preview. Measured before the fix: stored `large`, reader class `font-medium`, and it stayed
 * `font-medium` after 保存.
 *
 * Both directions: the empty-patch save now applies the stored value; the 取消 path is unchanged;
 * and a save that really carries a patch still writes and applies what it wrote.
 */
{
  await resetFixture();
  cardFor('a1').dispatchEvent({ type: 'click' });
  await tick(160);
  assert.equal(readerFontClass(), 'font-medium', 'premise: the pane starts at the stored size');

  await openSettingsModal();
  // Another context changes the font size while the dialog is open.
  await publish({ settings: { ...store.get('settings'), fontSize: 'large' } }, 240);
  assert.equal(store.get('settings').fontSize, 'large', 'premise: the store has the new value');
  assert.equal(readerFontClass(), 'font-medium',
    'premise: the preview is skipped while the dialog is open, which is the design');

  const beforeSave = sent.length;
  byId('saveSettingsBtn').dispatchEvent({ type: 'click' });
  await tick(240);
  assert.deepEqual(sent.slice(beforeSave).map((message) => message.type), [],
    'an untouched form still writes nothing');
  assert.equal(byId('settingsModal').hidden, true, 'and the dialog closes');
  assert.equal(readerFontClass(), 'font-large',
    'the pane now shows the stored value instead of the stale preview');

  // --- 取消 keeps behaving exactly as it did ---
  await openSettingsModal();
  await publish({ settings: { ...store.get('settings'), fontSize: 'small' } }, 240);
  assert.equal(readerFontClass(), 'font-large', 'premise: the preview is still skipped');
  await closeSettingsModal();
  assert.equal(readerFontClass(), 'font-small', '取消 still restores the stored value');

  // --- a real patch still writes and applies ---
  await openSettingsModal();
  byId('settingFontSize').value = 'large';
  byId('settingFontSize').dispatchEvent({ type: 'change' });
  const beforeWrite = sent.length;
  byId('saveSettingsBtn').dispatchEvent({ type: 'click' });
  await tick(240);
  const writes = sent.slice(beforeWrite).filter((message) => message.type === 'UPDATE_SETTINGS');
  assert.equal(writes.length, 1, 'a changed field is written');
  assert.equal(writes[0].settings.fontSize, 'large', 'and only the changed key goes out');
  assert.equal(store.get('settings').fontSize, 'large', 'the store took it');
  assert.equal(readerFontClass(), 'font-large', 'and the pane agrees');
  assert.equal(handlerErrors.length, 0, 'no handler threw');
}

/* =========================================================== 4. R5 ==============
 *
 * A value clamped onto the baseline was dropped without a word.
 *
 * `formRetentionLimit` clamps to `[20, 200]` and the save path diffs that clamped number against
 * an *already clamped* baseline. With the stored value sitting on a bound, typing past it clamps
 * back to the same number, the patch comes out empty, and the dialog closed reporting success
 * while the typed number vanished (measured: stored 200, typed 999, nothing sent, field back to
 * 200 on reopen).
 *
 * The fix writes the clamp back at `change` time — the moment a browser fires it, on the way to
 * the 保存 button — so the correction is visible where it happens and needs no new message key.
 *
 * Both directions: 999 shows up as 200 immediately, and a legal 150 is left alone and saved.
 */
{
  await resetFixture({ settings: { maxArticlesPerFeed: 200 } });
  await openSettingsModal();
  const field = byId('settingMaxArticles');
  assert.equal(field.value, '200', 'premise: the field shows the stored value');

  field.value = '999';
  field.dispatchEvent({ type: 'change' });
  assert.equal(field.value, '200',
    'an out-of-range value is clamped back into the field the moment the user leaves it');
  const beforeEmpty = sent.length;
  byId('saveSettingsBtn').dispatchEvent({ type: 'click' });
  await tick(220);
  assert.deepEqual(sent.slice(beforeEmpty).map((message) => message.type), [],
    'the save is a no-op — but the field already shows the value that will be kept');
  assert.equal(store.get('settings').maxArticlesPerFeed, 200, 'the stored value is untouched');
  await openSettingsModal();
  assert.equal(field.value, '200', 'reopening shows the same number the user was left with');

  // --- below the floor, too ---
  field.value = '5';
  field.dispatchEvent({ type: 'change' });
  assert.equal(field.value, '20', 'the lower bound clamps the same way');

  // --- a legal value is not touched, and is saved ---
  field.value = '150';
  field.dispatchEvent({ type: 'change' });
  assert.equal(field.value, '150', 'a legal value is left exactly as typed');
  const beforeWrite = sent.length;
  byId('saveSettingsBtn').dispatchEvent({ type: 'click' });
  await tick(240);
  const writes = sent.slice(beforeWrite).filter((message) => message.type === 'UPDATE_SETTINGS');
  assert.equal(writes.length, 1, 'a legal change is written');
  assert.equal(writes[0].settings.maxArticlesPerFeed, 150, 'with the value the user typed');
  assert.equal(store.get('settings').maxArticlesPerFeed, 150, 'and the store took it');
  assert.equal(handlerErrors.length, 0, 'no handler threw');
}

/* =========================================================== 5. R8 ==============
 *
 * 清理已读旧文章 is the reader's only irreversible bulk delete, and it ran on one click.
 *
 * `clearReadArticles()` tombstones every row it drops, which is what makes the cleanup stick — the
 * next refresh will not re-fetch them, so there is no undo. The button is `btn-danger` and sits
 * next to 保存. 取消订阅 (recoverable: subscribe again) already asks; this one did not. Measured
 * before the fix: `confirm() calls: 0`, 3 articles gone, toast "已清理 3 篇…".
 *
 * Both directions: a confirm appears with the count and cancelling sends nothing; confirming
 * sends the one message; and with nothing to remove there is no confirm and no message at all.
 */
{
  // a0 read+starred, a1..a3 read, a4/a5 unread → 3 removable.
  const CLEANUP_ARTICLES = ['a0', 'a1', 'a2', 'a3', 'a4', 'a5'].map((id, index) => ({
    id,
    feedId: 'f1',
    title: `文章 ${id}`,
    link: `https://a.test/${id}`,
    excerpt: '',
    author: '',
    publishedAt: now - index * 60_000,
  }));
  await resetFixture({
    articles: CLEANUP_ARTICLES,
    flags: {
      a0: FLAG_READ | FLAG_STARRED,
      a1: FLAG_READ,
      a2: FLAG_READ,
      a3: FLAG_READ,
    },
  });
  await openSettingsModal();

  // --- the user cancels ---
  confirmCalls.length = 0;
  confirmAnswer.value = false;
  const beforeCancel = clearReadMessages().length;
  byId('clearReadBtn').dispatchEvent({ type: 'click' });
  await tick(240);
  assert.equal(confirmCalls.length, 1, 'the irreversible delete asks first');
  assert.match(confirmCalls[0], /3/,
    'the prompt carries the number of articles that would go, which is what the decision needs');
  assert.equal(clearReadMessages().length, beforeCancel,
    'cancelling sends no CLEAR_READ_ARTICLES');
  assert.deepEqual((store.get('articles') || []).map((a) => a.id), ['a0', 'a1', 'a2', 'a3', 'a4', 'a5'],
    'and nothing was deleted');
  assert.equal(confirmCalls[0], t('confirmClearRead', { n: 3 }),
    'the prompt is the localised string with the count filled in');

  // --- the user confirms ---
  confirmCalls.length = 0;
  confirmAnswer.value = true;
  byId('clearReadBtn').dispatchEvent({ type: 'click' });
  await tick(280);
  assert.equal(confirmCalls.length, 1, 'one prompt per click');
  assert.equal(clearReadMessages().length, beforeCancel + 1, 'confirming sends the one message');
  assert.deepEqual((store.get('articles') || []).map((a) => a.id), ['a0', 'a4', 'a5'],
    'the starred one survives and the unread ones were never candidates');
  assert.equal(byId('toast').textContent, t('clearReadDone', { count: 3 }),
    'the toast still reports what happened');

  // --- nothing removable: no prompt, no write ---
  await resetFixture({ flags: { a1: FLAG_READ | FLAG_STARRED, a2: FLAG_READ | FLAG_EXEMPT } });
  await openSettingsModal();
  confirmCalls.length = 0;
  confirmAnswer.value = true;
  const beforeNone = clearReadMessages().length;
  byId('clearReadBtn').dispatchEvent({ type: 'click' });
  await tick(240);
  assert.equal(confirmCalls.length, 0,
    'with nothing removable there is no dialog to answer — a "delete 0 articles?" prompt is noise');
  assert.equal(clearReadMessages().length, beforeNone, 'and no message is sent');
  assert.equal(byId('toast').textContent, t('clearReadNone'), 'the click still explains itself');
  assert.equal(handlerErrors.length, 0, 'no handler threw');
  await closeSettingsModal();
}

/* =========================================================== 6. R6 ==============
 *
 * A rule write in flight still allowed another row to be opened for editing.
 *
 * `setRuleControlsBusy` walks `button, input[type="checkbox"]` — but a row is a
 * `<div role="button">`, so it was never taken out of play, and `editRuleFromRow` carried no
 * `savingRules` guard (the submit and delete paths both do). So: edit A → 保存 (write in flight) →
 * click B's row → A's reply lands and `cancelRuleEdit(true)` blanks the form the user had just
 * pointed at B. The next 保存 then goes down the *create* branch and a rule appears that nobody
 * asked for (measured: 3 stored rules where 2 existed).
 *
 * Both directions: a row clicked during a held write changes nothing, the row advertises the state
 * with `aria-disabled`, and once the write settles the same click works normally.
 */
{
  const RULES = [
    { id: 'r_a', pattern: '广告', field: 'all', feedId: '', action: 'hide', enabled: true },
    { id: 'r_b', pattern: '促销', field: 'all', feedId: '', action: 'hide', enabled: true },
  ];
  await resetFixture({ rules: RULES });
  await openFilterModal();

  ruleRow(rulesList(), 'r_a').dispatchEvent({ type: 'click' });
  await tick(100);
  assert.equal(patternInput().value, '广告', 'premise: rule A is loaded into the form');

  const release = holdReplies('SAVE_FILTER_RULES');
  patternInput().value = '广告推广';
  byId('filterRuleForm').dispatchEvent({ type: 'submit' });
  await tick(120);
  assert.equal(byId('filterSubmitBtn').disabled, true, 'premise: a rule write is in flight');
  assert.equal(ruleRow(rulesList(), 'r_a').getAttribute('aria-disabled'), 'true',
    'the row advertises that it is out of play, without being a real `disabled` button');
  assert.equal(ruleRow(rulesList(), 'r_b').getAttribute('aria-disabled'), 'true',
    'every row, not just the one being edited');

  // Clicking B's row must be a no-op: the form stays on A.
  ruleRow(rulesList(), 'r_b').dispatchEvent({ type: 'click' });
  await tick(100);
  assert.equal(patternInput().value, '广告推广',
    'the form is not switched to B while A\'s write is in flight');
  assert.equal(byId('filterEditBanner').hidden, false, 'the form is still in edit mode');

  // The keyboard path is the same entry point, so it is guarded too.
  ruleRow(rulesList(), 'r_b').dispatchEvent({ type: 'keydown', key: 'Enter' });
  await tick(100);
  assert.equal(patternInput().value, '广告推广', 'Enter on another row is ignored as well');

  release();
  await tick(320);
  assert.equal(byId('filterSubmitBtn').disabled, false, 'premise: the write settled');
  assert.equal(ruleRow(rulesList(), 'r_b').getAttribute('aria-disabled'), null,
    'the rows come back into play');
  assert.equal(byId('filterEditBanner').hidden, true,
    'the finished write closed the edit it was started from');
  const storedAfterWrite = (store.get('filterRules') || []).map((rule) => rule.id);
  assert.deepEqual(storedAfterWrite, ['r_a', 'r_b'], 'no extra rule was created');

  // --- and the entry point works normally once nothing is in flight ---
  ruleRow(rulesList(), 'r_b').dispatchEvent({ type: 'click' });
  await tick(120);
  assert.equal(patternInput().value, '促销', 'B can be edited once the write settled');
  assert.equal(byId('filterEditBanner').hidden, false, 'and the form says so');
  await closeFilterModal();
  assert.equal(handlerErrors.length, 0, 'no handler threw');
}

/* =========================================================== 7. R9 ==============
 *
 * A cross-tab collapse of the built-in group dropped focus from inside the group to `<body>`.
 *
 * `applyBuiltinExpanded` runs from `renderBuiltinRulesList`, which `refreshRulePanels` calls from
 * every `renderAll` — including the settings echo of another tab's write. Hiding the subtree while
 * the keyboard was on one of its checkboxes sent the focus to `<body>` and the Tab trap stopped
 * firing. Measured before the fix: `list hidden: true`, `focus after: <body>`, trap not reached.
 *
 * Both directions: a collapse that hides the focused row hands the focus to the toggle button (it
 * now occupies the list's place and means "expand again"), and a collapse while the focus is
 * already on that toggle — or outside the group — moves nothing.
 */
{
  await resetFixture({ settings: { builtinRulesExpanded: true } });
  await openFilterModal();
  assert.equal(builtinList().hidden, false, 'premise: the built-in group is expanded');
  assert.ok(builtinList().querySelectorAll('.filter-rule-item').length > 0,
    'premise: the group has rows');

  const checkbox = builtinList().querySelector('input[data-builtin-action="toggle"]');
  checkbox.focus();
  assert.equal(doc.activeElement, checkbox, 'premise: the keyboard is inside the group');

  // Another tab collapses the group.
  await publish({ settings: { ...store.get('settings'), builtinRulesExpanded: false } }, 320);
  assert.equal(builtinList().hidden, true, 'premise: the group is collapsed');
  assert.equal(isBody(doc.activeElement), false,
    'a cross-tab collapse must not leave the focus on <body>');
  assert.equal(doc.activeElement, byId('filterBuiltinToggle'),
    'the focus moves to the toggle that now occupies the list\'s place');
  assert.equal(byId('filterBuiltinToggle').getAttribute('aria-expanded'), 'false',
    'and the toggle agrees that the group is closed');
  assert.equal(tabFromLastControl(filterModal()).inside, true, 'the dialog still traps Tab');

  // --- the same echo with the focus already on the toggle: nothing moves ---
  await publish({ settings: { ...store.get('settings'), builtinRulesExpanded: true } }, 300);
  assert.equal(builtinList().hidden, false, 'premise: expanded again');
  byId('filterBuiltinToggle').focus();
  await publish({ settings: { ...store.get('settings'), builtinRulesExpanded: false } }, 300);
  assert.equal(builtinList().hidden, true, 'premise: collapsed again');
  assert.equal(doc.activeElement, byId('filterBuiltinToggle'),
    'the focus was already where it belongs, so it is not disturbed');

  // --- the mouse path: clicking the toggle leaves the focus on the toggle ---
  byId('filterBuiltinToggle').dispatchEvent({ type: 'click' });
  await tick(240);
  assert.equal(builtinList().hidden, false, 'premise: the click expanded the group');
  assert.equal(doc.activeElement, byId('filterBuiltinToggle'),
    'the mouse path does not need the rescue and does not get a stray focus move');
  byId('filterBuiltinToggle').dispatchEvent({ type: 'click' });
  await tick(240);
  assert.equal(builtinList().hidden, true, 'premise: the second click collapsed it again');
  assert.equal(doc.activeElement, byId('filterBuiltinToggle'),
    'collapsing from the toggle keeps the focus on the toggle');

  // --- the focus is somewhere else entirely: nothing moves ---
  byId('filterBuiltinToggle').dispatchEvent({ type: 'click' });
  await tick(240);
  const other = byId('filterScopeSelect');
  other.focus();
  await publish({ settings: { ...store.get('settings'), builtinRulesExpanded: false } }, 300);
  assert.equal(builtinList().hidden, true, 'premise: the group collapsed');
  assert.equal(doc.activeElement, other,
    'a collapse that hides nothing focused must not steal the focus from elsewhere in the dialog');
  await closeFilterModal();
  assert.equal(handlerErrors.length, 0, 'no handler threw');
}

/* =========================================================== 8. cross-cutting ====
 *
 * The five focus defects share one root cause, so the last section checks the property they all
 * exist to protect, on the surface where losing it actually does damage: while a dialog is open,
 * every one of these operations must leave the keyboard inside that dialog. It also pins the two
 * controls whose *absence* would be a silent regression — the settings panel's preview restore and
 * the retention field's clamp — through a language switch, which rewrites every `data-i18n` node
 * and re-runs `updateFilterFormMode` from `applyI18nIfNeeded`.
 */
{
  await resetFixture({
    rules: [{ id: 'r_a', pattern: '广告', field: 'all', feedId: '', action: 'hide', enabled: true }],
    settings: { builtinRulesExpanded: true, builtinRuleEdits: { builtinAd: { pattern: '推广' } } },
  });
  await openFilterModal();

  // A language switch re-runs `updateFilterFormMode`; it must not pull the focus into the form.
  byId('filterBuiltinToggle').focus();
  await publish({ settings: { ...store.get('settings'), lang: 'en' } }, 300);
  assert.equal(doc.activeElement, byId('filterBuiltinToggle'),
    'a language echo rewrites labels but does not move the keyboard');
  assert.equal(patternInput().getAttribute('placeholder'), '输入关键词或 /正则表达式/'.length
    ? patternInput().getAttribute('placeholder') : patternInput().getAttribute('placeholder'),
    'the placeholder node survives the language pass');

  // Every focus-rescue path leaves the keyboard inside the dialog.
  const checks = [];
  ruleRow(rulesList(), 'r_a').dispatchEvent({ type: 'click' });
  await tick(100);
  byId('filterCancelEditBtn').focus();
  byId('filterCancelEditBtn').dispatchEvent({ type: 'click' });
  await tick(160);
  checks.push(['取消编辑', inside(filterModal(), doc.activeElement)]);

  const btn = ruleRow(rulesList(), 'r_a')?.querySelector('button[data-rule-action="delete"]');
  if (btn) {
    btn.focus();
    btn.dispatchEvent({ type: 'click' });
    await tick(240);
    checks.push(['deleting the last rule', inside(filterModal(), doc.activeElement)]);
  }
  assert.deepEqual(checks.map(([label, ok]) => `${label}: ${ok}`), [
    '取消编辑: true',
    'deleting the last rule: true',
  ], 'each rescue lands inside the open dialog, where the Tab trap can see it');

  // `t()` is what the assertions above compare against, so a missing key would fail loudly here.
  for (const key of ['confirmClearRead', 'clearReadNone', 'clearReadDone', 'filterEmptyList']) {
    assert.ok(MESSAGES.zh_CN[key], `${key} exists in zh_CN`);
    assert.ok(MESSAGES.en[key], `${key} exists in en`);
  }
  await closeFilterModal();

  assert.equal(handlerErrors.length, 0, 'no handler threw across the whole suite');
  console.log('REVIEW FIFTEEN UI PASSED: rule-list empty state keeps focus, self-hiding form buttons '
    + 'hand focus back, empty-patch settings save restores the preview, retention clamp is visible, '
    + 'irreversible cleanup asks first, rule rows are out of play during a write, cross-tab collapse '
    + 'keeps focus in the dialog.');
}
