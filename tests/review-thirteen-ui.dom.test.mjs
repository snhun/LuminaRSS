/**
 * Review thirteen — the UI half.
 *
 * Ten defects that only exist *between* two renders of the real page: a settings dialog that
 * wrote back values nobody touched, a card that outlived its sticky exemption, a sidebar rebuild
 * that handed focus to the wrong control, a timer that `pagehide` cleared and nothing re-armed, a
 * popup row whose disappearance dropped focus onto `<body>`, a fluid CSS template whose minima
 * did not fit the window it was designed for, a built-in rule whose broken pattern was invisible,
 * and the DOM half of the sanitiser. Every one of them was reproduced first by driving
 * `src/reader.js` / `src/popup.js` against `tests/dom-shim.mjs`; the shim is not a browser, so
 * anything that depends on real layout is tested on the code path this repo controls and says so
 * at the point where that matters.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { installGlobals } from './dom-shim.mjs';
import { t } from '../src/lib/i18n.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const readerHtml = fs.readFileSync(path.join(ROOT, 'src/reader.html'), 'utf8');
const popupHtml = fs.readFileSync(path.join(ROOT, 'src/popup.html'), 'utf8');
const readerCss = fs.readFileSync(path.join(ROOT, 'src/reader.css'), 'utf8');
const readerSource = fs.readFileSync(path.join(ROOT, 'src/reader.js'), 'utf8');

const FLAG_READ = 1;
const FLAG_STARRED = 2;
const FLAG_EXEMPT = 4;
const now = Date.now();

/* ==================================================================== 7. the CSS budget ====
 *
 * Below 900px `reader.css` replaces `grid-template-columns` with a fluid template. Its comment
 * claimed the minima "sum to 610px, so a window between 610 and 900 no longer pushes the reading
 * column past the viewport edge", while the declaration was
 * `minmax(140px, .55fr) 10px minmax(200px, 1fr) 10px minmax(270px, 1.6fr)`: the two 10px divider
 * tracks are hard tracks too, so the real floor was 630px. `.app-shell` keeps the horizontal
 * overflow hidden at `width: 100vw`, so a 621–629px window — the single-column block has not
 * kicked in yet — clipped up to 9px off the right edge of the reading pane with no scrollbar to
 * reach it.
 *
 * The assertions below are exact arithmetic on the stylesheet text, in both directions: the
 * minima plus the divider tracks must fit the documented 610px budget, *and* the single-column
 * breakpoint must sit at or above that floor. The second direction is the one that matters here:
 * the fluid rule only ever applies to windows *wider* than the single-column breakpoint, so a
 * floor below the breakpoint is a floor that is only ever asked for where it fits. (Asserting the
 * opposite — "breakpoint ≤ floor" — would be satisfied by moving the phone layout *down* to the
 * floor, which is exactly what `tests/review-ten.test.mjs` forbids: that suite pins
 * `@media (max-width: 620px)` and a band sum under 620. So the two numbers are pinned as a
 * relationship, with the breakpoint where the older suite requires it.)
 */
{
  const mediaStart = readerCss.indexOf('@media (max-width: 900px)');
  assert.ok(mediaStart > 0, 'premise: the ≤900px fluid template exists');
  const mediaEnd = readerCss.indexOf('\n}', mediaStart);
  const fluidBlock = readerCss.slice(mediaStart, mediaEnd);
  const template = fluidBlock.match(/grid-template-columns:\s*([^;]+);/);
  assert.ok(template, 'premise: the fluid template replaces grid-template-columns');
  // Every `px` length in the value is a hard commitment: three pane minima plus two divider
  // tracks. (The `fr` maxima carry no `px`, so a plain px scan is exactly this sum.)
  const tracks = [...template[1].matchAll(/(\d+(?:\.\d+)?)px/g)].map((m) => Number(m[1]));
  assert.equal(
    tracks.length,
    5,
    `the ≤900px template must still be three panes and two dividers (got ${JSON.stringify(tracks)})`
  );
  const total = tracks.reduce((sum, n) => sum + n, 0);
  assert.ok(
    total <= 610,
    `the ≤900px template asks for ${total}px of hard minimum (${tracks.join(' + ')}), `
    + 'which a window narrower than that clips with no scrollbar; the budget is 610px'
  );

  const rowsIndex = readerCss.indexOf('grid-template-rows: minmax(0, 0.42fr)');
  assert.ok(rowsIndex > 0, 'premise: the phone-sized single-column layout exists');
  const breakpoints = [...readerCss.slice(0, rowsIndex).matchAll(/@media \(max-width: (\d+)px\)/g)]
    .map((m) => Number(m[1]));
  const singleColumnFrom = breakpoints[breakpoints.length - 1];
  assert.equal(
    singleColumnFrom,
    620,
    'the single-column breakpoint is the one tests/review-ten.test.mjs pins for the phone layout'
  );
  assert.ok(
    total <= singleColumnFrom,
    `the fluid template needs ${total}px but the single-column layout only takes over at `
    + `${singleColumnFrom}px: windows between them would clip`
  );
  // …and the band the older suite measures (its three `minmax` minima, without the divider
  // tracks) stays under the same breakpoint, so the two suites cannot drift apart either.
  const bandMinima = [...fluidBlock.matchAll(/minmax\((\d+)px/g)].map((m) => Number(m[1]));
  assert.ok(
    bandMinima.reduce((sum, n) => sum + n, 0) <= singleColumnFrom,
    `the pane minima (${bandMinima.join(' + ')}) must fit the narrowest window the band applies to`
  );

  // The neighbours this renumbering must not disturb: the reading column keeps its own 360px
  // floor in the base template, and the phone layout still stacks the list *and* the reader
  // instead of hiding the list (a pointer user could otherwise not open a single article).
  assert.match(
    readerCss,
    /grid-template-columns: var\(--sidebar-w\) 10px var\(--list-w\) 10px minmax\(360px, 1fr\);/,
    'the three-pane template keeps the reading column floor'
  );
  assert.doesNotMatch(
    readerCss.slice(rowsIndex - 400, rowsIndex + 800),
    /\.app-shell > \.list-pane[^{]*\{\s*display: none/,
    'the phone layout still stacks the list instead of hiding it'
  );
}

/* ================================================================== storage fixture ==== */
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
  // Section 4 needs it off so a row can be marked read *without* a write of its own; the
  // auto-mark-read half of the same section turns it back on.
  autoMarkRead: false,
  maxArticlesPerFeed: 80,
  autoPruneDays: 0,
  openUnread: false,
});
store.set('feeds', [
  {
    id: 'f1', url: 'https://a.test/rss', title: 'A 订阅源', folder: '科技',
    icon: '', etag: '', lastModified: '', lastFetched: 1000, lastError: '', failCount: 0,
  },
  {
    id: 'f2', url: 'https://b.test/rss', title: 'B 订阅源', folder: '科技',
    icon: '', etag: '', lastModified: '', lastFetched: 2000, lastError: '', failCount: 0,
  },
]);
store.set('articles', [
  { id: 'u1', feedId: 'f1', title: '未读一', link: 'https://a.test/1', excerpt: '摘要一', author: '作者', publishedAt: now - 60_000 },
  { id: 'u2', feedId: 'f1', title: '未读二', link: 'https://a.test/2', excerpt: '摘要二', author: '', publishedAt: now - 120_000 },
  { id: 'u3', feedId: 'f1', title: '未读三', link: 'https://a.test/3', excerpt: '', author: '', publishedAt: now - 180_000 },
  { id: 'u4', feedId: 'f2', title: '未读四', link: 'https://b.test/4', excerpt: '', author: '', publishedAt: now - 240_000 },
  { id: 'u5', feedId: 'f2', title: '未读五', link: 'https://b.test/5', excerpt: '', author: '', publishedAt: now - 300_000 },
  { id: 'inked', feedId: 'f1', title: '正文链接', link: 'https://news.test/post/1', excerpt: '', author: '', publishedAt: now - 360_000 },
  { id: 'r1', feedId: 'f1', title: '已读一', link: 'https://a.test/6', excerpt: '', author: '', publishedAt: now - 3_600_000 },
]);
store.set('articleFlags', { r1: FLAG_READ });
store.set('filterRules', []);
// The article body section 9 inspects: every way an in-article link can be written, plus the
// id/name and image-map spellings the shared `FORBIDDEN_TAGS` / `UNSAFE_ATTRIBUTES` sets now
// cover.
store.set('body:inked', [
  '<p>',
  '<a href="https://news.test/a" target="_self" rel="opener">absolute</a>',
  '<a href="#section">fragment</a>',
  '<a href="tel:+15551234567">tel</a>',
  '<a href="sms:+15551234567">sms</a>',
  '<a href="mailto:desk@news.test">mail</a>',
  '<a href="javascript:alert(1)">js</a>',
  '<a href="data:text/html;base64,PHNjcmlwdD4=">data</a>',
  '</p>',
  '<div id="readerBody" name="page-clobber">named</div>',
  '<map name="hero"><area shape="rect" coords="0,0,9,9" href="https://evil.test/phish" '
    + 'target="_self" alt="x"></map>',
  '<img usemap="#hero" src="https://news.test/hero.png" alt="hero">',
].join(''));

/* ============================================================== chrome mock (reader) ==== */
const sent = [];
const storageListeners = [];

function replyFor(message) {
  const type = message?.type;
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
  if (type === 'SET_ARTICLE_FLAGS') {
    // A realistic flags write: the background rewrites the one entry and echoes the whole table.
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
  if (type === 'MARK_ARTICLES_READ') {
    const table = { ...(store.get('articleFlags') || {}) };
    for (const id of message.articleIds || []) table[id] = (Number(table[id]) || 0) | FLAG_READ;
    store.set('articleFlags', table);
    return { ok: true, changed: true };
  }
  if (type === 'REFRESH_FEEDS') {
    // A refresh always moves `lastFetched`, which is part of the sidebar's signature: the tree
    // is rebuilt right after the click, which is the window section 3 is about.
    store.set('feeds', store.get('feeds').map((feed) => (
      message.feedId && feed.id !== message.feedId ? feed : { ...feed, lastFetched: Date.now() }
    )));
    return { ok: true, newCount: 0, errors: [], skipped: 0 };
  }
  if (type === 'ADD_FEED') return { ok: true, feed: { title: '新订阅源' } };
  return { ok: true };
}

globalThis.chrome = {
  runtime: {
    id: 'test-extension',
    getURL: (p) => `chrome-extension://test/${p}`,
    sendMessage: async (message) => {
      sent.push(message);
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
  alarms: {
    get: async () => undefined,
    create: async () => {},
    clear: async () => {},
    onAlarm: { addListener() {} },
  },
  notifications: { create: async () => {}, onClicked: { addListener() {} } },
  tabs: {
    // The popup section inspects the active tab; one advertised feed is enough to give
    // `#detectedList` a row whose focus behaviour can be pinned.
    query: async () => ([{ id: 11, url: 'https://blog.test/post', active: true, currentWindow: true }]),
    update: async () => ({}),
    create: async () => ({ id: 1 }),
    sendMessage: async () => ({ ok: true }),
  },
  windows: { update: async () => ({}) },
  scripting: {
    executeScript: async () => ([{
      frameId: 0,
      result: [{ url: 'https://blog.test/feed.xml', title: 'Blog feed', type: 'application/rss+xml' }],
    }]),
  },
};

/* ====================================================== the interval registry (section 5) ==
 *
 * The 60s relative-time pass is a `setInterval` started at module scope, so the only way to see
 * it from a test is to count the timers the page creates. The shim has no registry of its own;
 * this wraps the real pair *before* `reader.js` is imported. The real `Timeout` object is
 * returned (not a wrapper) because the page calls `.unref?.()` on it, and an armed 60s interval
 * would otherwise keep this process alive forever.
 */
const liveIntervals = [];
const realSetInterval = globalThis.setInterval;
const realClearInterval = globalThis.clearInterval;
globalThis.setInterval = (fn, ms, ...rest) => {
  const timer = realSetInterval(fn, ms, ...rest);
  liveIntervals.push({ timer, ms });
  return timer;
};
globalThis.clearInterval = (timer) => {
  const index = liveIntervals.findIndex((entry) => entry.timer === timer);
  if (index >= 0) liveIntervals.splice(index, 1);
  return realClearInterval(timer);
};
const armedIntervals = () => liveIntervals.filter((entry) => entry.ms === 60_000);

/* ==================================================================== reader boot ==== */
// The shim has no layout engine, so "the stylesheet owns the columns" is a switch this test
// throws: in a browser `(max-width: 900px)` matches from the window width alone.
let fluidLayout = false;
const { doc } = installGlobals({
  html: readerHtml,
  url: 'chrome-extension://test/reader.html',
  windowExtras: {
    matchMedia: (query) => ({
      matches: fluidLayout && /max-width:\s*900px/.test(query),
      addEventListener() {},
    }),
  },
});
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
await tick(40);

const cardIds = () => byId('articleList')
  .querySelectorAll('.article-card[data-article-id]')
  .map((card) => card.dataset.articleId);
const cardFor = (id) => byId('articleList')
  .querySelector(`.article-card[data-article-id="${CSS.escape(id)}"]`);
const feedRowFor = (id) => byId('feedTree')
  .querySelector(`.feed-row[data-feed-id="${CSS.escape(id)}"]`);
const navItem = (view) => byId('appShell').querySelectorAll(`.nav-item[data-view="${view}"]`)[0];
const widthVar = (name) => Number.parseInt(byId('appShell').style.getPropertyValue(name), 10);

/** Settings change coming from another context (or from storage), the way the page sees it. */
async function publishSettings(next, ms = 200) {
  store.set('settings', next);
  for (const fn of storageListeners) fn({ settings: { newValue: next } }, 'local');
  await tick(ms);
}

/** Publish a flags table the way the background does after a read/star write. */
async function publishFlags(table, ms = 40) {
  store.set('articleFlags', table);
  for (const fn of storageListeners) fn({ articleFlags: { newValue: table } }, 'local');
  await tick(ms);
}

const unreadFlags = () => Object.fromEntries(
  store.get('articles').map((art) => [art.id, art.id === 'r1' ? FLAG_READ : 0])
);

/* ================================================== 7b. narrow-sidebar below 900px ====
 *
 * `narrow-sidebar` (which collapses the wordmark/「添加订阅源」 button so the header's actions
 * stay on one line) is decided from the *JS-fitted* widths — `widths.sidebar < 240`. Between 880
 * and 900px the stylesheet's fluid template renders the sidebar at 0.55fr (~150px), while the
 * fitted number is still 250px, so the class was off exactly where it was needed and the header
 * clipped. Whenever the stylesheet owns the columns the sidebar is narrow by construction.
 */
{
  assert.equal(byId('appShell').classList.contains('narrow-sidebar'), false,
    'premise: a 1440px window with the 260px default sidebar is not narrow');

  fluidLayout = true;
  globalThis.window.innerWidth = 890;
  readerDoc.dispatchEvent({ type: 'resize' });
  await tick(40);
  const fitted = widthVar('--sidebar-w');
  assert.ok(fitted >= 240,
    `premise: the JS-fitted sidebar is still ${fitted}px, so the old rule cannot fire`);
  assert.equal(byId('appShell').classList.contains('narrow-sidebar'), true,
    'below 900px the fluid template squeezes the sidebar, so the narrow header must be in force');

  fluidLayout = false;
  globalThis.window.innerWidth = 1440;
  readerDoc.dispatchEvent({ type: 'resize' });
  await tick(40);
  assert.equal(byId('appShell').classList.contains('narrow-sidebar'), false,
    'above the breakpoint the wordmark and the labelled button come back');

  // …and the rule that was already there still holds: a sidebar the user really narrowed.
  await publishSettings({ ...store.get('settings'), columnWidths: { sidebar: 200, list: 340 } });
  assert.equal(widthVar('--sidebar-w'), 200, 'premise: the stored 200px sidebar is painted');
  assert.equal(byId('appShell').classList.contains('narrow-sidebar'), true,
    'a 200px sidebar is narrow above the breakpoint too');
  await publishSettings({ ...store.get('settings'), columnWidths: { sidebar: 260, list: 340 } });
  assert.equal(byId('appShell').classList.contains('narrow-sidebar'), false,
    'and widening it again restores the full header');
}

/* ============================================ 1. the settings dialog writes only edits ====
 *
 * 保存 posts "only the keys that differ" — but it diffed the form against `state.settings` as it
 * stands *at the click*, and `state.settings` is replaced by every settings echo. A key the
 * dialog never touched but another context changed while it was open therefore looked
 * "different", and the stale form value was written back over the concurrent change.
 *
 * The invariant is about the *user's* edits: a field nobody touched is never written, so a
 * concurrent write from any context survives. The baseline has to be a snapshot of the form as
 * it opened, not a pointer to the live settings object.
 */
{
  const writes = () => sent.filter((m) => m.type === 'UPDATE_SETTINGS');
  const openDialog = async () => {
    byId('settingsBtn').dispatchEvent({ type: 'click' });
    await tick(30);
    assert.equal(byId('settingsModal').hidden, false, 'premise: the settings dialog is open');
  };

  assert.equal(store.get('settings').fontSize, 'medium', 'premise: the dialog opens showing 中号');
  await openDialog();
  assert.equal(byId('settingFontSize').value, 'medium', 'premise: the form shows the stored value');

  // Another tab changes the font size while the dialog is open. The echo replaces
  // `state.settings`; the form keeps showing what it was opened with.
  const beforeIdleSave = writes().length;
  await publishSettings({ ...store.get('settings'), fontSize: 'large' });
  assert.equal(store.get('settings').fontSize, 'large', 'premise: the other context really wrote 大号');

  byId('saveSettingsBtn').dispatchEvent({ type: 'click' });
  await tick(40);
  assert.equal(writes().length, beforeIdleSave,
    'saving an untouched dialog writes nothing at all');
  assert.equal(store.get('settings').fontSize, 'large',
    'and the concurrent change survives the click instead of being reverted to the stale form value');
  assert.equal(byId('settingsModal').hidden, true, 'the dialog still closes as if saved');

  // The other direction: an edit the user *did* make is written — and only that one.
  await openDialog();
  assert.equal(byId('settingFontSize').value, 'large',
    'premise: reopening the dialog shows the value the other context wrote');
  byId('settingFontSize').value = 'small';
  byId('saveSettingsBtn').dispatchEvent({ type: 'click' });
  await tick(40);
  const edited = writes().pop();
  assert.ok(edited, 'an edited dialog posts one settings write');
  assert.deepEqual(
    Object.keys(edited.settings),
    ['fontSize'],
    'the patch carries exactly the edited field, so nothing else is re-asserted'
  );
  assert.equal(edited.settings.fontSize, 'small', 'and it carries the value the user picked');
  assert.equal(store.get('settings').fontSize, 'small', 'which the store now holds');
  assert.equal(store.get('settings').columnWidths.sidebar, 260,
    'the untouched pane widths are still the ones from storage');

  // "Nothing changed" still means "no write", including right after a successful save.
  await openDialog();
  const beforeIdle = writes().length;
  byId('saveSettingsBtn').dispatchEvent({ type: 'click' });
  await tick(30);
  assert.equal(writes().length, beforeIdle, 'a dialog nobody edited posts nothing');
  assert.equal(byId('settingsModal').hidden, true, 'but it closes');
}

/* ============================================== 4. renderArticleList stops shadowing window ====
 *
 * `const window = listWindow(ui.visibleLimit, filtered.length)` shadowed the global for the rest
 * of `renderArticleList`. It works only because nothing later in that function touches the real
 * `window`, which makes the name a trap for the next edit: a `window.matchMedia` or
 * `window.innerWidth` call there would hit a `{ shown, hidden, capped }` object instead of the
 * page. There is no observable behaviour to assert — the fix is the name — so this is pinned on
 * the source, the same way this suite pins the other "shape" invariants.
 */
{
  const start = readerSource.indexOf('function renderArticleList()');
  const end = readerSource.indexOf('function patchRenderedCardFlags');
  assert.ok(start > 0 && end > start, 'premise: renderArticleList exists');
  const body = readerSource.slice(start, end);
  assert.doesNotMatch(
    body,
    /(?:const|let|var)\s+window\s*=/,
    'no local named `window` shadows the global inside renderArticleList'
  );
  const local = body.match(/const\s+(\w+)\s*=\s*listWindow\(/);
  assert.ok(local, 'premise: the render window is still computed from listWindow()');
  assert.notEqual(local[1], 'window', 'and it is not named after the global it used to shadow');
  assert.match(body, new RegExp(`\\b${local[1]}\\.shown\\b`), 'its values are still consumed');
  assert.match(body, new RegExp(`\\b${local[1]}\\.hidden\\b`), 'including the hidden count');
}

/* ================================= 2. a card that lost its sticky exemption leaves the list ==
 *
 * `selectArticle()` sets `ui.stickyArticleId` and repaints exactly two cards; membership is
 * re-decided only by `renderArticleList()`. With auto-mark-read off, opening an article and then
 * pressing `m` marks it read — the row survives on the sticky exemption — and moving the
 * selection to another article retires that exemption without re-deciding membership, so the row
 * stayed on screen although `selectArticles()` no longer returned it. The list then contradicted
 * `#listCount` until some unrelated render.
 */
{
  await publishFlags(unreadFlags());
  navItem('unread').dispatchEvent({ type: 'click' });
  await tick(40);
  assert.deepEqual(cardIds(), ['u1', 'u2', 'u3', 'u4', 'u5', 'inked'],
    'premise: the unread section lists six rows');
  assert.equal(byId('listCount').textContent, '6', 'premise: and says so');

  cardFor('u2').click();
  await tick(60);
  assert.ok(cardFor('u2')?.classList.contains('selected'), 'premise: u2 is the open article');
  // A real click focuses the card (it carries `tabindex="0"`); the shim's `click()` does not, and
  // the document-level key handler deliberately ignores keys typed into a form control — so
  // without this the `m` below would land in whatever control the previous section left focused.
  cardFor('u2').focus();
  readerDoc.dispatchEvent({ type: 'keydown', key: 'm' });
  await tick(60);
  assert.equal(cardIds().includes('u2'), true,
    'premise: the article being read keeps its row (the documented sticky exemption)');
  assert.equal(cardFor('u2').classList.contains('is-read'), true,
    'premise: `m` really marked it read');

  // The selection moves on. u2 is read, is no longer the open article, and nothing about this
  // selection produced a write — exactly the shape that used to leave the row behind.
  cardFor('u3').click();
  await tick(80);
  assert.deepEqual(cardIds(), ['u1', 'u3', 'u4', 'u5', 'inked'],
    'the row of the article the selection left is gone as soon as it stops being exempt');
  assert.equal(byId('listCount').textContent, String(cardIds().length),
    'and the header count matches the rows actually listed');
  assert.equal(cardIds().includes('u2'), false, 'the read article is not listed any more');

  // The neighbour that must keep working: an article that is still in scope keeps its row, and
  // keeps the *same node* — the departure check must not turn every move into a rebuild.
  const stillListed = cardFor('u3');
  cardFor('u1').click();
  await tick(60);
  assert.ok(cardFor('u3') === stillListed,
    'moving to an article that stays in scope does not rebuild the window');
  assert.deepEqual(cardIds(), ['u1', 'u3', 'u4', 'u5', 'inked'], 'and nothing leaves the list');

  // J/K are the keyboard's version of the same move and have to agree with it.
  readerDoc.dispatchEvent({ type: 'keydown', key: 'j' });
  await tick(60);
  assert.equal(byId('listCount').textContent, String(cardIds().length),
    'j moves the selection without the list and its counter disagreeing');
  assert.equal(cardIds().includes('u1'), true, 'u1 is unread, so it stays listed');

  // With auto-mark-read on, the row the user is *reading* still holds its place (the documented
  // transient), and it is dropped when the selection moves to another article.
  await publishSettings({ ...store.get('settings'), autoMarkRead: true });
  await publishFlags(unreadFlags());
  navItem('unread').dispatchEvent({ type: 'click' });
  await tick(60);
  assert.equal(cardIds().length, 6, 'premise: six unread rows again');
  cardFor('u4').click();
  await tick(80);
  assert.equal(cardIds().includes('u4'), true,
    'auto-mark-read keeps the row of the article being read');
  cardFor('u5').click();
  await tick(80);
  assert.equal(cardIds().includes('u4'), false,
    'and the row leaves as soon as another article is opened');
  assert.equal(cardIds().includes('u5'), true, 'while the new one keeps its own row');
  assert.equal(byId('listCount').textContent, String(cardIds().length),
    'the counter agrees with the list in this shape too');
  await tick(900); // let the auto-read batch settle before the next section
  await publishSettings({ ...store.get('settings'), autoMarkRead: false });
  await publishFlags(unreadFlags());
}

/* =============================================== 3. the sidebar hands focus back correctly ==
 *
 * `renderSidebar` remembered only `.feed-row[data-feed-id]`, and a successful refresh always
 * moves `lastFetched` — so the tree is rebuilt right after the click and focus landed on the row
 * instead of the refresh button. Enter then opened the feed instead of refreshing it again.
 */
{
  navItem('all').dispatchEvent({ type: 'click' });
  await tick(40);
  const icon = feedRowFor('f1').querySelector('[data-feed-refresh]');
  assert.ok(icon, 'premise: the row exposes a refresh control');
  icon.focus();
  assert.ok(readerDoc.activeElement === icon, 'premise: the refresh icon holds the focus');

  const clickedRow = feedRowFor('f1');
  icon.dispatchEvent({ type: 'click', target: icon });
  await tick(200);
  assert.ok(feedRowFor('f1') !== clickedRow, 'premise: the refresh rebuilt the sidebar');
  const rebuiltIcon = feedRowFor('f1').querySelector('[data-feed-refresh]');
  assert.ok(readerDoc.activeElement === rebuiltIcon,
    'focus returns to the refresh button, not to the row it lives in');

  // The row itself is still restored when it is what had the focus.
  const row = feedRowFor('f1');
  row.focus();
  assert.ok(readerDoc.activeElement === row, 'premise: the row holds the focus');
  store.set('feeds', store.get('feeds').map((feed) => (
    feed.id === 'f1' ? { ...feed, title: 'A 订阅源 2' } : feed
  )));
  for (const fn of storageListeners) fn({ feeds: { newValue: store.get('feeds') } }, 'local');
  await tick(250);
  assert.equal(feedRowFor('f1').querySelector('.feed-name').textContent, 'A 订阅源 2',
    'premise: the rename rebuilt the row');
  assert.ok(readerDoc.activeElement === feedRowFor('f1'),
    'focus on the row still comes back to the row');

  // …and a rebuild never steals focus from outside the tree.
  byId('searchInput').focus();
  assert.ok(readerDoc.activeElement === byId('searchInput'), 'premise: the search box holds the focus');
  store.set('feeds', store.get('feeds').map((feed) => (
    feed.id === 'f1' ? { ...feed, title: 'A 订阅源 3' } : feed
  )));
  for (const fn of storageListeners) fn({ feeds: { newValue: store.get('feeds') } }, 'local');
  await tick(250);
  assert.equal(feedRowFor('f1').querySelector('.feed-name').textContent, 'A 订阅源 3',
    'premise: the sidebar really was rebuilt');
  assert.ok(readerDoc.activeElement === byId('searchInput'),
    'a rebuild leaves focus alone when it was not in the tree');
}

/* ================================= 11. a folder-only feed edit never touches the name ======
 *
 * `UPDATE_FEED` used to carry `title: titleChanged ? nextTitle : ''` — and `''` is the one value
 * the worker reads as "clear the custom name" (it then re-fetches the feed's own title to replace
 * it). So editing *only the folder* of a feed the user had renamed silently dropped that name,
 * with the row quietly going back to whatever the site calls itself. The key now has to be absent
 * for "no opinion" and present as `''` only when the user really cleared the field.
 */
{
  // A feed the user renamed: `customTitle` is what tells the worker the stored name is theirs.
  store.set('feeds', [...store.get('feeds'), {
    id: 'f9', url: 'https://renamed.test/rss', title: '我起的名字', folder: '科技',
    icon: '', etag: '', lastModified: '', lastFetched: 1000, lastError: '', failCount: 0,
    customTitle: true,
  }]);
  for (const fn of storageListeners) fn({ feeds: { newValue: store.get('feeds') } }, 'local');
  await tick(250);
  assert.equal(feedRowFor('f9').querySelector('.feed-name').textContent, '我起的名字',
    'premise: the renamed feed is in the sidebar');

  const updateMessages = () => sent.filter((m) => m.type === 'UPDATE_FEED');
  // The edit dialog is reached the way a user reaches it: the row's context menu.
  const openEditDialog = async () => {
    const row = feedRowFor('f9');
    byId('feedTree').dispatchEvent({ type: 'contextmenu', target: row, clientX: 40, clientY: 60 });
    await tick(30);
    assert.equal(byId('feedMenu').hidden, false, 'premise: the feed menu is open');
    byId('feedMenu').querySelector('[data-menu-action="edit"]').dispatchEvent({ type: 'click' });
    await tick(30);
    assert.equal(byId('feedModal').hidden, false, 'premise: the edit dialog is open');
    assert.equal(byId('feedTitleInput').value, '我起的名字',
      'premise: the form is prefilled with the custom name');
    assert.equal(byId('feedUrlInput').disabled, true, 'premise: an edit cannot change the address');
  };

  await openEditDialog();
  byId('feedFolderInput').value = '新分组';
  const beforeFolderEdit = updateMessages().length;
  byId('feedForm').dispatchEvent({ type: 'submit' });
  await tick(60);
  const folderEdit = updateMessages()[beforeFolderEdit];
  assert.ok(folderEdit, 'the folder edit posts one UPDATE_FEED');
  assert.equal(folderEdit.folder, '新分组', 'it carries the new folder');
  assert.equal(
    Object.hasOwn(folderEdit, 'title'),
    false,
    'and it does not carry a `title` key at all: `\'\'` means "clear the custom name", not "unchanged"'
  );

  // The other direction: clearing the field *is* a request to drop the custom name, and that is
  // spelled with an explicit empty string.
  await openEditDialog();
  byId('feedTitleInput').value = '';
  const beforeClear = updateMessages().length;
  byId('feedForm').dispatchEvent({ type: 'submit' });
  await tick(60);
  const cleared = updateMessages()[beforeClear];
  assert.ok(cleared, 'clearing the name posts one UPDATE_FEED');
  assert.equal(
    cleared.title,
    '',
    'a cleared title is sent as an explicit empty string, which is what clears the custom name'
  );
  assert.ok(Object.hasOwn(cleared, 'title'), 'the key is present, not omitted');

  // Put the fixture back the way the later sections expect it.
  store.set('feeds', store.get('feeds').filter((feed) => feed.id !== 'f9'));
  for (const fn of storageListeners) fn({ feeds: { newValue: store.get('feeds') } }, 'local');
  await tick(250);
}

/* ================================================== 5. pagehide / pageshow and the timer ==
 *
 * The 60s relative-time pass is cleared on `pagehide` and nothing re-armed it: a reader tab that
 * went through the back/forward cache came back with no timer, so "3 分钟前" froze for the rest
 * of the session. `pageshow` re-arms it — with the same "hidden tabs do no work" guard the
 * interval itself carries.
 */
{
  assert.equal(armedIntervals().length, 1, 'premise: exactly one 60s timer is armed at boot');

  readerDoc.dispatchEvent({ type: 'pagehide' });
  assert.equal(armedIntervals().length, 0, 'pagehide clears the timer (unchanged)');

  readerDoc.dispatchEvent({ type: 'pageshow' });
  assert.equal(armedIntervals().length, 1,
    'pageshow re-arms it, so the labels come back to life after a bfcache restore');

  readerDoc.dispatchEvent({ type: 'pageshow' });
  assert.equal(armedIntervals().length, 1, 'a second pageshow does not arm a second timer');

  // A hidden tab is not re-armed: the whole point of the timer is that it only paints what the
  // user can see, and a background tab has no reason to hold one.
  readerDoc.dispatchEvent({ type: 'pagehide' });
  readerDoc.visibilityState = 'hidden';
  readerDoc.dispatchEvent({ type: 'pageshow' });
  assert.equal(armedIntervals().length, 0, 'a hidden tab is not re-armed');
  readerDoc.visibilityState = 'visible';
  readerDoc.dispatchEvent({ type: 'pageshow' });
  assert.equal(armedIntervals().length, 1, 'and it is armed again once the tab is visible');
}

/* ============================================ 10. the rule badge counts only rules that run ==
 *
 * A rule the engine refuses (`v`/`y` flags) compiles to `applied: 'none'`: it is reported on
 * `compiledRules.problems` and never reaches `compiledRules.all`. The badge reads `all`, so a
 * rule that cannot run must not inflate it — and a rule that *does* run must still count.
 */
{
  // Three of the five shipped rules are on out of the box (the digest and jobs rules are opt-in),
  // which is the number the badge shows on a fresh install.
  assert.equal(byId('filterRuleCount').textContent, '3',
    'premise: the built-in pack alone shows three active rules');
  assert.equal(byId('filterRuleCount').hidden, false, 'premise: and the badge is visible');

  byId('filterRulesBtn').dispatchEvent({ type: 'click' });
  await tick(30);
  assert.equal(byId('filterModal').hidden, false, 'premise: the rule dialog is open');
  const addRule = async (pattern) => {
    byId('filterPatternInput').value = pattern;
    byId('filterRuleForm').dispatchEvent({ type: 'submit' });
    await tick(60);
  };

  await addRule('/广告/v');
  assert.equal(
    store.get('filterRules').some((rule) => rule.pattern === '/广告/v'),
    true,
    'premise: the refused rule was stored'
  );
  assert.equal(byId('filterRuleCount').textContent, '3',
    'a rule that cannot run at all does not inflate the badge');

  await addRule('促销');
  assert.equal(byId('filterRuleCount').textContent, '4',
    'a rule that does run counts (the fallback for an unsafe pattern counts too)');

  await addRule('/a+a+a+a+b/');
  assert.equal(byId('filterRuleCount').textContent, '5',
    'and a rule downgraded to a plain-text search still counts, because it still matches');
  assert.match(
    byId('filterRulesBtn').getAttribute('aria-label'),
    /共 5 条生效（内置 3 条）/,
    'the tooltip spells out the same split, so the number next to "过滤规则" is not all user rules'
  );
}

/* ============================== 8. a broken built-in pattern is visible on its own row ====
 *
 * `compiledRules.problems` was rendered only by the *user* rule list. A built-in edited into
 * something the engine refuses (or downgrades) looked exactly like a healthy rule with no hits:
 * for refused flags it did nothing at all, and for an unsafe pattern it became a literal search
 * that can never match what the user meant. The panel now says so, using the same ids the user
 * rows already use.
 */
{
  await publishSettings({
    ...store.get('settings'),
    builtinRulesExpanded: true,
    // A pattern the ReDoS guard downgrades to a literal search, and one whose flags cannot be
    // honoured at all. Both are edits of shipped rules, neither is in `compiledRules.all`.
    builtinRuleEdits: {
      builtinAd: { pattern: '/a+a+a+a+b/' },
      builtinPromo: { pattern: '/限时优惠/v' },
    },
  }, 260);

  const builtinRow = (id) => byId('filterBuiltinList')
    .querySelector(`.filter-rule-item[data-rule-id="${CSS.escape(id)}"]`);
  const problemTag = (row) => row?.querySelector('.rule-tag-problem') || null;

  const unsafeRow = builtinRow('builtinAd');
  assert.ok(unsafeRow, 'premise: the edited built-in rule has a row');
  assert.ok(unsafeRow.querySelector('.rule-tag-edited'),
    'premise: it is marked 已修改');
  assert.equal(problemTag(unsafeRow)?.textContent, t('ruleProblemUnsafe'),
    'a built-in downgraded to a literal search says so on its own row');

  const refusedRow = builtinRow('builtinPromo');
  assert.equal(problemTag(refusedRow)?.textContent, t('ruleProblemFlags'),
    'and a built-in whose flags are refused says the rule does not run');

  // The untouched built-ins stay clean: a problem tag on a healthy rule would be noise.
  for (const id of ['builtinSpamTag', 'builtinDigest', 'builtinJobs']) {
    const row = builtinRow(id);
    assert.ok(row, `premise: ${id} has a row`);
    assert.equal(problemTag(row), null, `an untouched built-in rule (${id}) shows no problem tag`);
  }

  // The user rows are untouched by this: the refused rule added above still explains itself, and
  // an ordinary keyword rule still shows nothing but its own tags.
  const userRow = (pattern) => byId('filterRulesList')
    .querySelectorAll('.filter-rule-item[data-rule-id]')
    .find((row) => row.querySelector('.filter-rule-pattern')?.textContent === pattern);
  assert.equal(problemTag(userRow('/广告/v'))?.textContent, t('ruleProblemFlags'),
    'a user rule that cannot run still explains itself (unchanged)');
  assert.equal(problemTag(userRow('促销')), null, 'a healthy user rule shows no problem tag');
  assert.equal(problemTag(userRow('/a+a+a+a+b/'))?.textContent, t('ruleProblemUnsafe'),
    'and a downgraded user rule still says so (unchanged)');

  byId('filterModal').querySelector('[data-close="filterModal"]').dispatchEvent({ type: 'click' });
  await tick(30);
  assert.equal(byId('filterModal').hidden, true, 'the rule dialog closes again');
}

/* ============================ 9. the DOM sanitising layer: anchors, ids/names, image maps ==
 *
 * `scrubElement` is the second sanitiser stage, the one that only sees the parsed tree. Three
 * things it has to agree with the regex stage about:
 *   * an `<a>` with an absolute href opens in a new tab without handing over the opener — the
 *     reader's own tab must never be the navigation target of feed content;
 *   * `tel:` / `sms:` are legitimate link schemes (the regex stage already keeps them), and
 *     dropping them turned a phone number into a dead link;
 *   * the `id` / `name` attributes are global names in the reader's own document, and `<map>` /
 *     `<area>` is a second navigation path that is not an `<a>`.
 */
{
  navItem('all').dispatchEvent({ type: 'click' });
  await tick(40);
  cardFor('inked').click();
  await tick(120);
  assert.equal(byId('articleReader').hidden, false, 'premise: the reading pane opened');

  const pane = byId('readerBody');
  const anchors = pane.querySelectorAll('a');
  const byText = (label) => anchors.find((a) => a.textContent === label);
  const hrefOf = (label) => byText(label)?.getAttribute('href') ?? null;

  const absolute = byText('absolute');
  assert.ok(absolute, 'premise: the absolute link survived the two passes');
  assert.equal(absolute.getAttribute('target'), '_blank',
    'an absolute href always ends up opening in a new tab, whatever the stored markup said');
  const rel = String(absolute.getAttribute('rel') || '').split(/\s+/);
  assert.ok(rel.includes('noopener') && rel.includes('noreferrer'),
    `and the rel carries both tokens (got "${absolute.getAttribute('rel')}")`);

  const fragment = byText('fragment');
  assert.equal(fragment.getAttribute('target'), null,
    'a fragment link is a jump inside the article, so it gets no target');
  assert.equal(fragment.getAttribute('rel'), null, 'and no rel');

  // tel: / sms: are kept, next to the mailto: that always was.
  assert.equal(hrefOf('tel'), 'tel:+15551234567', 'a tel: link keeps its href');
  assert.equal(hrefOf('sms'), 'sms:+15551234567', 'a sms: link keeps its href');
  assert.equal(hrefOf('mail'), 'mailto:desk@news.test', 'and mailto: is unchanged');
  // The two schemes that can execute script or load a document are never kept as written: the
  // regex stage rewrites them to a fragment, and the DOM stage would drop the attribute outright
  // if it ever saw the raw scheme.
  assert.equal(hrefOf('js'), '#', 'a javascript: href never survives as a script URL');
  assert.equal(hrefOf('data'), '#', 'and neither does a data:text/html one');
  for (const anchor of anchors) {
    const href = String(anchor.getAttribute('href') || '');
    assert.doesNotMatch(href, /^(?:javascript|data|vbscript):/i,
      'no mounted anchor keeps an executable or document-loading scheme');
  }

  // id / name are stripped: the dialogs are labelled by IDREF and article HTML is mounted into
  // the reader's own document.
  assert.equal(pane.querySelector('#readerBody'), null,
    'a feed-supplied id cannot shadow one of the reader\'s own ids');
  for (const el of pane.querySelectorAll('*')) {
    assert.equal(el.hasAttribute('id'), false, `<${el.tagName.toLowerCase()}> keeps no id`);
    assert.equal(el.hasAttribute('name'), false, `<${el.tagName.toLowerCase()}> keeps no name`);
  }

  // <map> / <area>: a click region that navigates the reader's own tab, with no <a> involved.
  assert.equal(pane.querySelector('map'), null, 'a <map> is removed');
  assert.equal(pane.querySelector('area'), null, 'and so is every <area>, the navigation itself');
  // `<img usemap="#hero">` is kept: pointing at a map that no longer exists navigates nowhere, so
  // the attribute is inert and stripping it would be churn on every image-bearing article.
  assert.ok(pane.querySelector('img'), 'the image itself survives');

  // `href="#section"` cannot jump any more because the target id is gone (accepted cost, see
  // UNSAFE_ATTRIBUTES); the link itself is what has to survive, and it does.
  assert.equal(fragment.getAttribute('href'), '#section', 'the fragment link itself is kept');

  // The DOM stage's own enforcement, which no end-to-end case can isolate: the regex stage runs
  // first and already produces `target`/`rel`, so the layer that fixes *legacy or missed* markup
  // is pinned where it lives.
  const scrub = readerSource.slice(
    readerSource.indexOf('function scrubElement('),
    readerSource.indexOf('function scrubDomSubtree(')
  );
  assert.match(scrub, /hardenAnchorElement\(element\)/,
    'the DOM stage enforces the link policy itself instead of trusting the string stage');
  const harden = readerSource.slice(readerSource.indexOf('function hardenAnchorElement('));
  assert.match(harden.slice(0, 900), /target/, 'the DOM stage sets target on a non-fragment href');
  assert.match(harden.slice(0, 900), /noopener/, 'and adds noopener');
  assert.match(harden.slice(0, 900), /noreferrer/, 'and noreferrer');
  assert.match(harden.slice(0, 900), /startsWith\('#('\)|\))|\^#|#/,
    'while leaving a fragment href alone');
  assert.match(
    readerSource.slice(
      readerSource.indexOf('function scrubElement('),
      readerSource.indexOf('const safeDataImg')
    ),
    /mailto\|tel\|sms/,
    'and keeps tel:/sms: alongside mailto: in the href check'
  );
}

/* ================================================================== 6. popup focus ====
 *
 * `restoreRowFocus` looked the focused row up by id and returned silently when it was gone: the
 * empty-list branch had a fallback (`#openReaderBtn`), the non-empty branch did not. When the
 * focused article becomes read (another window, an auto-read batch, a markRead rule during a
 * scheduled refresh) the row is replaced, the browser blurs it, and the next Tab restarts at the
 * top of the popup. This section runs last: it re-installs the globals for a second page.
 */
{
  // A clean, readable store for the popup: three unread rows and one advertised feed.
  store.set('articles', [
    { id: 'p1', feedId: 'f1', title: '弹窗一', link: 'https://a.test/p1', excerpt: '', author: '', publishedAt: now - 60_000 },
    { id: 'p2', feedId: 'f1', title: '弹窗二', link: 'https://a.test/p2', excerpt: '', author: '', publishedAt: now - 120_000 },
    { id: 'p3', feedId: 'f1', title: '弹窗三', link: 'https://a.test/p3', excerpt: '', author: '', publishedAt: now - 180_000 },
  ]);
  store.set('articleFlags', {});
  store.set('feeds', [{
    id: 'f1', url: 'https://a.test/rss', title: 'A 订阅源', folder: '',
    icon: '', etag: '', lastModified: '', lastFetched: 1000, lastError: '', failCount: 0,
  }]);

  const popupGlobals = installGlobals({ html: popupHtml, url: 'chrome-extension://test/popup.html' });
  const popupDoc = popupGlobals.doc;
  await import('../src/popup.js');
  await tick(80);

  const rows = () => popupDoc.getElementById('articleList')
    .querySelectorAll('.article-item[data-article-id]');
  assert.deepEqual(rows().map((row) => row.dataset.articleId), ['p1', 'p2', 'p3'],
    'premise: the popup lists three unread articles');

  // The focused row disappears: p2 is marked read from another window.
  rows()[1].focus();
  assert.ok(popupDoc.activeElement === rows()[1], 'premise: the second row holds the focus');
  for (const fn of storageListeners) fn({ articleFlags: { newValue: { p2: FLAG_READ } } }, 'local');
  await tick(60);
  assert.deepEqual(rows().map((row) => row.dataset.articleId), ['p1', 'p3'],
    'premise: the row that was focused is gone');
  assert.ok(popupDoc.activeElement === rows()[1],
    'focus moves to the row at the same index (here the last one) instead of falling to <body>');
  assert.notEqual(popupDoc.activeElement, popupDoc.body, 'and never to <body>');

  // The same rule for the first row, which leaves a single survivor behind it.
  rows()[0].focus();
  for (const fn of storageListeners) fn(
    { articleFlags: { newValue: { p1: FLAG_READ, p2: FLAG_READ } } },
    'local'
  );
  await tick(60);
  assert.deepEqual(rows().map((row) => row.dataset.articleId), ['p3'], 'premise: one row left');
  assert.ok(popupDoc.activeElement === rows()[0],
    'the surviving row takes the focus when the focused one disappears');

  // A repaint must not steal focus from outside the list: `key === ''` is the early return.
  const openReader = popupDoc.getElementById('openReaderBtn');
  openReader.focus();
  assert.ok(popupDoc.activeElement === openReader, 'premise: the toolbar button holds the focus');
  for (const fn of storageListeners) fn(
    { articleFlags: { newValue: { p1: FLAG_READ, p2: FLAG_READ, p3: FLAG_STARRED } } },
    'local'
  );
  await tick(60);
  assert.ok(popupDoc.activeElement === openReader,
    'a repaint leaves focus alone when it was outside the list');

  // A row that comes back disabled must never receive focus — the detected-feed button is the
  // one control in the popup that can be disabled by its own data.
  const detectedBtn = () => popupDoc.getElementById('detectedList')
    .querySelector('button[data-detected-index]');
  assert.ok(detectedBtn(), 'premise: the page advertised a feed');
  assert.equal(detectedBtn().disabled, false, 'premise: it offers 订阅');
  detectedBtn().focus();
  assert.ok(popupDoc.activeElement === detectedBtn(), 'premise: the detected button holds the focus');
  store.set('feeds', [{
    id: 'f1', url: 'https://blog.test/feed.xml', title: 'Blog feed', folder: '',
    icon: '', etag: '', lastModified: '', lastFetched: 1000, lastError: '', failCount: 0,
  }]);
  for (const fn of storageListeners) fn({ feeds: { newValue: store.get('feeds') } }, 'local');
  await tick(80);
  assert.equal(detectedBtn().disabled, true, 'premise: the row is now 已订阅 and disabled');
  assert.notEqual(popupDoc.activeElement, detectedBtn(),
    'a disabled row never receives the focus back');
}

assert.equal(
  handlerErrors.length,
  0,
  `no reader/popup handler may throw (got: ${handlerErrors.map(String).join(' | ')})`
);

console.log(
  'REVIEW THIRTEEN UI PASSED: the ≤900px CSS budget and the single-column breakpoint agree, '
  + 'narrow-sidebar below the breakpoint, the settings dialog writes only what was edited, '
  + 'a card that lost its sticky exemption leaves the list, sidebar focus returns to the refresh '
  + 'button / the row / neither, the 60s timer re-arms on pageshow (and not for a hidden tab), '
  + 'the rule badge counts only rules that run, a broken built-in pattern says so on its row, '
  + 'the DOM sanitiser enforces the link policy (tel:/sms: kept, id/name/map/area gone), '
  + 'a folder-only feed edit omits the title (an explicit \'\' clears the custom name), '
  + `and the popup hands focus to a neighbour instead of <body> (${sent.length} background messages).`
);
