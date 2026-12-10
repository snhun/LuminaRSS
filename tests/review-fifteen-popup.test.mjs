/**
 * 审查（十五）—— 弹窗与文案的七条缺陷。
 *
 * 每一条都不是「功能没写」，而是**同一个决定被两处各写一遍**，其中一处漏了：
 *
 *  P1 主题/语言按钮没有在途守卫。`UPDATE_SETTINGS` 要等 worker 唤醒，那几十到几百毫秒里
 *     每次点击都在闭包里各拍一份 `previous`，失败时无条件回滚到**自己**那一份。只要两次
 *     写入结果不同，界面与存储就永久相反，toast 还与事实相反。
 *  P2 读取失败的错误态用默认语言渲染。`setLanguage()` 只在**成功**路径上，于是 en 用户的
 *     「订阅数据加载失败」是中文，`<html lang>` 也说 zh-CN，主题同样没应用。
 *  P3 重绘把「正在订阅」按钮的 `class` 清空。`paintDetectedButton()` 三个空闲态都设
 *     `className`，`renderAll()` 的 subscribing 分支一个都不设 —— 同一状态两种外观。
 *  P4 嗅探面板订阅成功后焦点落到 `<body>`。文章列表有三级兜底，嗅探列表只有一句
 *     `restoreRowFocus()` 且返回值被丢弃；而它恰好会跳过 disabled 的「已订阅」行。
 *  P5 已删订阅源留下的「保留」文章，feed 名渲染成空串。阅读器对同一行说 `unknownFeed`
 *     （已取消订阅），弹窗里 `unknownFeed` 零命中。
 *  P6 扩展更新后从不说「请刷新此页面」。`describeFeedError()` 认得
 *     `Extension context invalidated.`，弹窗的主题/语言路径却不调用它。
 *  P7 语言按钮的可访问名不含可见标签。`applyI18nToDOM` 把 `data-i18n-title` 无条件镜像到
 *     `aria-label`，而有可见文字的按钮，`aria-label` 会**取代**可见标签（WCAG 2.5.3）。
 *
 * 风格是 `tests/popup-regressions.dom.test.mjs`：DOM shim + 每个场景一份全新页面。
 *
 * ## 两条本文件必须自己负责的模拟
 *
 * 1. **`extApi` 只在模块求值时捕获一次**，所以「上下文失效」不能靠换 mock 来造：`sendMessage`
 *    的 catch 会把它变成 `{ ok: false, error }`，而 `runtime.id` 还在。这里让 mock 真的丢掉
 *    `runtime.id`（Chromium 更新扩展后正是这个状态），于是 `isExtensionAlive()` 说假。
 * 2. **浏览器在控件被禁用的那一刻就把它 blur 掉**。shim 的 `disabled` setter 不碰
 *    `activeElement`，而 P4 的整个前提就是这个规则；不补它，坏的那棵树也会「通过」。所以
 *    `Element.prototype` 上装了一条最小补丁（与 `review-fifteen-ui.dom.test.mjs` 同一条规则），
 *    它只复现浏览器对 `activeElement` 的处理，不改页面走的任何代码路径。
 *
 * 每条缺陷都**双向**断言：坏的那一侧被拦住，本该正常的那一侧没被改坏。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { installGlobals, Element as ShimElement } from './dom-shim.mjs';
import {
  t,
  setLanguage,
  getLanguage,
  MESSAGES,
  languageSwitchLabel,
} from '../src/lib/i18n.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const popupHtml = fs.readFileSync(path.join(ROOT, 'src/popup.html'), 'utf8');
const popupSource = fs.readFileSync(path.join(ROOT, 'src/popup.js'), 'utf8');
const i18nSource = fs.readFileSync(path.join(ROOT, 'src/lib/i18n.js'), 'utf8');

const failures = [];
process.on('unhandledRejection', (err) => failures.push(err));

const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

// 身份比较一律写成布尔：shim 的 `Element` 是环状对象图，`assert.equal` 失败时 Node 会不限
// 深度地检查两边，于是报错变成分配几个 GB 的挂起。同一个理由写在 `popup-regressions` 里。

/* ---------------------------------------------------------------- browser focus rule ====
 *
 * A browser moves the focus to `<body>` when the focused control becomes disabled. The shim does
 * not implement that, and P4 is entirely about what happens *after* it: the click disables the
 * button, the reply rebuilds the list, and without a fallback the next Tab restarts at the top of
 * the popup. Without this rule the broken tree keeps `activeElement` pointing at a detached node
 * and every P4 assertion would pass on it.
 */
{
  const proto = ShimElement.prototype;
  const descriptor = Object.getOwnPropertyDescriptor(proto, 'disabled');
  Object.defineProperty(proto, 'disabled', {
    configurable: true,
    get() { return descriptor.get.call(this); },
    set(value) {
      descriptor.set.call(this, value);
      const active = this.ownerDocument?.activeElement;
      if (value && active && (active === this || this.contains?.(active))) {
        this.ownerDocument.activeElement = null;
      }
    },
  });
}

/* ---------------------------------------------------------------- chrome mock ==== */
const FLAG_READ = 1;
const now = Date.now();
const DETECTED = { url: 'https://blog.test/feed.xml', title: 'Blog feed', type: '' };
const BASE_SETTINGS = {
  lang: 'zh_CN', theme: 'system', refreshInterval: 30, maxArticlesPerFeed: 50,
};

const sent = [];
const changeListeners = [];
let store = new Map();
/** Make the *whole-store* read fail while `settings` stays readable (the P2 case). */
let fullReadFails = false;
/** Make every read fail, settings included. */
let allReadsFail = false;
/** Fail the next N single-key reads, then answer normally (a transient settings read). */
let settingsReadsFail = 0;
let replyFor = () => ({ ok: true, feed: { title: '新订阅源' } });
let pageFeeds = [{ ...DETECTED }];

const readKeys = (keys) => (keys === null || keys === undefined
  ? [...store.keys()]
  : (Array.isArray(keys) ? keys : [keys]));

globalThis.chrome = {
  runtime: {
    id: 'test-extension',
    getURL: (p) => `chrome-extension://test/${p}`,
    sendMessage: async (message) => {
      sent.push(message);
      return replyFor(message);
    },
    onMessage: { addListener() {} },
  },
  storage: {
    local: {
      async get(keys) {
        const list = readKeys(keys);
        if (allReadsFail) throw new Error('storage unavailable');
        // `getStorageState()` asks for five keys; `getSettings()` asks for one. That difference
        // is exactly what P2's fix relies on, so the mock has to keep it visible.
        if (fullReadFails && list.length > 1) throw new Error('storage unavailable');
        if (settingsReadsFail > 0 && list.length === 1) {
          settingsReadsFail -= 1;
          throw new Error('storage unavailable');
        }
        const out = {};
        for (const key of list) if (store.has(key)) out[key] = store.get(key);
        return out;
      },
      async set(obj) { for (const [k, v] of Object.entries(obj)) store.set(k, v); },
      async remove(keys) { for (const key of readKeys(keys)) store.delete(key); },
      async getKeys() { return [...store.keys()]; },
      async getBytesInUse() { return 512; },
    },
    onChanged: { addListener: (fn) => changeListeners.push(fn) },
  },
  action: {
    setBadgeText: async () => {},
    setBadgeBackgroundColor: async () => {},
    setBadgeTextColor: async () => {},
    setPopup: async () => {},
  },
  tabs: {
    query: async () => ([{ id: 11, url: 'https://blog.test/post', active: true, currentWindow: true }]),
    update: async () => ({}),
    create: async () => ({ id: 7 }),
    sendMessage: async () => ({ ok: true }),
  },
  windows: { update: async () => ({}) },
  scripting: {
    executeScript: async () => {
      if (pageFeeds === null) throw new Error('cannot inspect this page');
      return [{ frameId: 0, result: pageFeeds }];
    },
  },
};

// Several scenarios break the store on purpose and the popup logs the failed read. Capture those
// lines; anything that is *not* one of these deliberate failures must fail the run.
const logged = [];
const realConsoleError = console.error;
console.error = (...args) => { logged.push(args.map(String).join(' ')); };

const feedRow = (id, url, extra = {}) => ({ id, url, title: id.toUpperCase(), folder: '', icon: '', ...extra });
const article = (feedId, extra = {}) => ({
  id: `a-${feedId}-${Math.random().toString(36).slice(2, 8)}`,
  feedId,
  title: '未读文章',
  read: false,
  starred: false,
  publishedAt: now - 60_000,
  ...extra,
});

let pageCount = 0;
/**
 * Boot one popup page. A fresh document plus a fresh copy of the module — which is what opening
 * the popup again does, and the only way to get a new `DEFAULT_LANG` module state (P2).
 */
async function bootPopup({
  feeds = [],
  articles = [],
  filterRules = [],
  settings = {},
  detected = [{ ...DETECTED }],
  fullReadFails: failFull = false,
  allReadsFail: failAll = false,
} = {}) {
  store = new Map([
    ['settings', { ...BASE_SETTINGS, ...settings }],
    ['feeds', feeds],
    ['articles', articles],
    ['filterRules', filterRules],
  ]);
  changeListeners.length = 0;
  sent.length = 0;
  logged.length = 0;
  pageFeeds = detected;
  fullReadFails = failFull;
  allReadsFail = failAll;
  settingsReadsFail = 0;
  replyFor = () => ({ ok: true, feed: { title: '新订阅源' } });
  // Each page must start from the module default, or a previous scenario's language would leak
  // into the next one and P2's premise ("a new popup is a fresh module") would not hold.
  setLanguage('zh_CN');
  const { doc } = installGlobals({ html: popupHtml, url: 'chrome-extension://test/popup.html' });
  await import(`../src/popup.js?page=${++pageCount}`);
  await tick(40);
  return doc;
}

const byId = (doc, id) => doc.getElementById(id);
const articleRows = (doc) => doc.querySelectorAll('#articleList .article-item[data-article-id]');
const detectedButtons = (doc) => doc.querySelectorAll('#detectedList button[data-detected-index]');
const classesOf = (el) => String(el.className || '').split(/\s+/).filter(Boolean).sort();
const themeOf = (doc) => doc.documentElement.getAttribute('data-theme');

/* ============================================================ P1 · 在途守卫与过期回滚 ====
 *
 * 双向：
 *   ① 同一按钮连点 → 只有一个 `UPDATE_SETTINGS`，且在途期间按钮 disabled；
 *   ② 第 1 个写入被拒 + 第 2 个写入成功 ⇒ 界面与存储一致（都是第 2 个的值），toast 不说失败；
 *   ③ 全部被拒 ⇒ 界面回到存储里的值（不是存储从未接受过的中间态）；
 *   ④ 正常单次点击的行为不变：成功静默、失败回滚并说明；
 *   ⑤ 在途写入被拒时，另一个标签页改过的值不能被过期的回滚抹掉。
 */
{
  // ---------------------------------------------------------------- ① 连点只发一次
  {
    const doc = await bootPopup({ detected: null });
    const btn = byId(doc, 'themeToggleBtn');
    const gates = [];
    replyFor = (m) => (m.type !== 'UPDATE_SETTINGS' ? { ok: true } : new Promise((r) => gates.push(r)));

    btn.dispatchEvent({ type: 'click' });
    await tick(5);
    assert.equal(btn.disabled, true, 'a preference write disables its own button while in flight');
    assert.equal(byId(doc, 'langToggleBtn').disabled, false,
      'and does not disable the other preference button: they are independent settings');

    btn.dispatchEvent({ type: 'click' });
    await tick(5);
    const writes = sent.filter((m) => m.type === 'UPDATE_SETTINGS');
    assert.equal(writes.length, 1, `a second click while the first is in flight sends nothing (got ${writes.length})`);
    assert.equal(writes[0].settings.theme, 'light', 'the one request is the first click\'s value');

    gates.forEach((g) => g({ ok: false, error: 'NO_RESPONSE' }));
    await tick(40);
    assert.equal(btn.disabled, false, 'the button is usable again once the reply lands');
  }

  // ---------------------------------------------------------------- ② 混合结果
  // The measured defect: click 1 refused, click 2 succeeds ⇒ storage holds the second value but
  // the interface was rolled back to the first click's `previous`, and the toast said 失败.
  {
    const doc = await bootPopup({ detected: null });
    const btn = byId(doc, 'themeToggleBtn');
    const toast = byId(doc, 'toast');
    const gates = [];
    replyFor = (m) => {
      if (m.type !== 'UPDATE_SETTINGS') return { ok: true };
      // The mock writes through on success, like the background does.
      return new Promise((resolve) => gates.push((reply) => {
        if (reply.ok) store.set('settings', { ...store.get('settings'), ...m.settings });
        resolve(reply);
      }));
    };

    btn.dispatchEvent({ type: 'click' });
    await tick(5);
    assert.equal(themeOf(doc), 'light', 'premise: the first click painted 浅色 optimistically');

    // The guard refuses the second click, which is the whole point: there is no second request
    // whose reply could disagree. The double-click race is closed by construction.
    btn.dispatchEvent({ type: 'click' });
    await tick(5);
    assert.equal(gates.length, 1, 'premise: exactly one write is in flight');

    gates[0]({ ok: false, error: 'NO_RESPONSE' });
    await tick(40);
    // `system` is the absence of the attribute, which is what the CSS media query keys off.
    assert.equal(themeOf(doc), null, 'a refused write rolls the interface back to storage\'s value');
    assert.equal(themeOf(doc), store.get('settings').theme === 'system' ? null : store.get('settings').theme,
      'so the interface and storage agree');
    assert.equal(toast.textContent, t('genericError'), 'and the refusal is reported');
  }

  // ---------------------------------------------------------------- ②b 两次都发得出去
  // The same mixed-result shape, driven the way it is actually reachable once the guard exists:
  // a first request that is refused *after* a second one has been sent. `commitPreference()`
  // refuses to overlap a field, so this needs the sequence counter to be advanced by an
  // authoritative read instead — another tab's settings echo, which repaints the newer value.
  {
    const doc = await bootPopup({ detected: null });
    const btn = byId(doc, 'themeToggleBtn');
    const toast = byId(doc, 'toast');
    const gates = [];
    replyFor = (m) => (m.type !== 'UPDATE_SETTINGS' ? { ok: true } : new Promise((r) => gates.push(r)));

    btn.dispatchEvent({ type: 'click' });   // system → light
    await tick(5);
    assert.equal(themeOf(doc), 'light', 'premise: the click painted 浅色');

    // Another tab switches to dark; the popup rereads settings and repaints dark.
    store.set('settings', { ...store.get('settings'), theme: 'dark' });
    for (const fn of changeListeners) fn({ settings: { newValue: store.get('settings') } }, 'local');
    await tick(40);
    assert.equal(themeOf(doc), 'dark', 'premise: the external change is painted');
    assert.equal(store.get('settings').theme, 'dark', 'premise: and it is what storage holds');

    // The stale request is now refused. It must not roll the interface back to its own `previous`.
    gates[0]({ ok: false, error: 'NO_RESPONSE' });
    await tick(40);
    assert.equal(themeOf(doc), 'dark',
      'a refusal for a request overtaken by a newer settings read does not undo the newer value');
    assert.equal(themeOf(doc), store.get('settings').theme,
      'the interface still matches storage after the stale refusal');
    assert.notEqual(toast.textContent, t('genericError'),
      'and the popup does not claim the newer, stored value failed');
    assert.equal(btn.disabled, false, 'the button is usable again (the guard is not stuck)');
  }

  // ---------------------------------------------------------------- ③ 全部被拒
  // Every write refused used to leave the interface on a theme storage never accepted, because
  // the last rollback won. With the guard there is one write; this pins the rollback target.
  {
    const doc = await bootPopup({ detected: null, settings: { theme: 'system' } });
    const btn = byId(doc, 'themeToggleBtn');
    const toast = byId(doc, 'toast');
    let release;
    replyFor = (m) => (m.type !== 'UPDATE_SETTINGS'
      ? { ok: true }
      : new Promise((r) => { release = r; }));

    btn.dispatchEvent({ type: 'click' });
    await tick(5);
    release({ ok: false, error: 'NO_RESPONSE' });
    await tick(40);
    assert.equal(themeOf(doc), null,
      'a refused write from "system" leaves no data-theme attribute, i.e. the stored mode');
    assert.equal(store.get('settings').theme, 'system', 'premise: storage still says system');
    assert.equal(toast.textContent, t('genericError'), 'and the failure is reported');
  }

  // ---------------------------------------------------------------- ④ 正常单次点击不变
  {
    const doc = await bootPopup({ detected: null, settings: { theme: 'system' } });
    const btn = byId(doc, 'themeToggleBtn');
    const toast = byId(doc, 'toast');
    replyFor = (m) => {
      if (m.type !== 'UPDATE_SETTINGS') return { ok: true };
      store.set('settings', { ...store.get('settings'), ...m.settings });
      return { ok: true, settings: store.get('settings') };
    };
    btn.dispatchEvent({ type: 'click' });
    await tick(40);
    assert.equal(themeOf(doc), 'light', 'a successful write keeps the painted theme');
    assert.equal(store.get('settings').theme, 'light', 'and storage agrees');
    assert.equal(toast.textContent, t('themeSwitched', { mode: t('themeLight') }),
      'the success toast is the switch confirmation, not an error');
    assert.equal(btn.disabled, false, 'and the button is usable again');
  }

  // ---------------------------------------------------------------- ④b 语言按钮同样双向
  {
    const doc = await bootPopup({ detected: null });
    const btn = byId(doc, 'langToggleBtn');
    const toast = byId(doc, 'toast');
    assert.equal(getLanguage(), 'zh_CN', 'premise: the page starts in the default language');

    replyFor = (m) => (m.type !== 'UPDATE_SETTINGS'
      ? { ok: true }
      : { ok: false, error: 'NO_RESPONSE' });
    btn.dispatchEvent({ type: 'click' });
    await tick(40);
    assert.equal(getLanguage(), 'zh_CN',
      'a refused language write reverts the copy to the language storage still holds');
    assert.equal(btn.textContent, 'EN', 'and the toggle label follows it');
    // Rendered *after* the revert, so it is written in the language the popup is showing again.
    assert.equal(toast.textContent, t('genericError'),
      'the refusal is reported in the restored language, not the one that was rolled back');
    assert.equal(btn.disabled, false, 'the button is usable again');

    // The good side: a successful switch sticks.
    replyFor = (m) => {
      if (m.type !== 'UPDATE_SETTINGS') return { ok: true };
      store.set('settings', { ...store.get('settings'), ...m.settings });
      return { ok: true, settings: store.get('settings') };
    };
    btn.dispatchEvent({ type: 'click' });
    await tick(40);
    assert.equal(getLanguage(), 'en', 'a successful language write keeps the new language');
    assert.equal(store.get('settings').lang, 'en', 'and storage agrees');
    assert.equal(btn.textContent, '中文', 'the toggle now offers the other language back');
    assert.equal(btn.disabled, false, 'and is usable again');
  }
}

/* ============================================================ P2 · 错误态的语言与主题 ====
 *
 * The error state is copy, and copy is in a language. `setLanguage()` used to run only on the
 * successful read path, so a *failed* read painted the error state in `DEFAULT_LANG`: an English
 * user got 订阅数据加载失败, `<html lang>` said zh-CN, and the stored theme was not applied either.
 *
 * 双向：en 用户读取失败 ⇒ 英文错误态 + lang="en" + 主题正确；zh 用户不变；设置也读不到 ⇒
 * 维持默认且不抛错。
 */
{
  // ---------------------------------------------------------------- ① en 用户的错误态
  {
    const doc = await bootPopup({
      settings: { lang: 'en', theme: 'dark' },
      detected: null,
      fullReadFails: true,
    });
    assert.equal(byId(doc, 'emptyState').hidden, false, 'premise: a failed read paints the error state');
    assert.equal(byId(doc, 'emptyText').textContent, MESSAGES.en.loadFailed,
      'an English user sees the error state in English, not in the shipped default');
    assert.notEqual(byId(doc, 'emptyText').textContent, MESSAGES.zh_CN.loadFailed,
      'and specifically not the Chinese copy');
    assert.equal(byId(doc, 'retryLoadBtn').textContent, MESSAGES.en.retry,
      'the retry affordance is in the same language as the copy it belongs to');
    assert.equal(doc.documentElement.getAttribute('lang'), 'en',
      'the document language says what the page is actually written in');
    assert.equal(themeOf(doc), 'dark', 'and the stored theme is applied, not the default');
    assert.equal(byId(doc, 'retryLoadBtn').hidden, false, 'the error state still offers a way back');
  }

  // ---------------------------------------------------------------- ② zh 用户不变
  {
    const doc = await bootPopup({
      settings: { lang: 'zh_CN', theme: 'light' },
      detected: null,
      fullReadFails: true,
    });
    assert.equal(byId(doc, 'emptyText').textContent, MESSAGES.zh_CN.loadFailed,
      'a Chinese user keeps the Chinese error copy (the fix is not an English default)');
    assert.equal(byId(doc, 'retryLoadBtn').textContent, MESSAGES.zh_CN.retry, 'and the Chinese retry label');
    assert.equal(doc.documentElement.getAttribute('lang'), 'zh-CN', 'with the matching document language');
    assert.equal(themeOf(doc), 'light', 'and the stored theme applied');
  }

  // ---------------------------------------------------------------- ③ 设置也读不到
  // The only thing left to fall back on is the shipped default, and it must not throw: the error
  // state is already the last resort.
  {
    const doc = await bootPopup({
      settings: { lang: 'en', theme: 'dark' },
      detected: null,
      allReadsFail: true,
    });
    assert.equal(byId(doc, 'emptyState').hidden, false, 'a store that answers nothing still paints the error state');
    assert.equal(byId(doc, 'emptyText').textContent, MESSAGES.zh_CN.loadFailed,
      'with the shipped default language, which is all that is left');
    assert.equal(doc.documentElement.getAttribute('lang'), 'zh-CN', 'and the default document language');
    assert.equal(themeOf(doc), null, 'and no theme override, i.e. the shipped "system"');
    assert.equal(byId(doc, 'retryLoadBtn').hidden, false, 'the retry affordance survives too');
    assert.deepEqual(failures, [], `a doubly-unreadable store must not reject: ${failures.map(String).join(' | ')}`);
  }

  // ---------------------------------------------------------------- ④ 设置回显失败也不回退语言
  // `reloadSettingsOnly()` had the same hole: its catch repainted without knowing the language.
  // Both the settings-only read *and* the fallback read fail here, so there is nothing new to
  // learn — the page must keep painting the language it last read, not the module default.
  {
    const doc = await bootPopup({
      settings: { lang: 'zh_CN' },
      feeds: [feedRow('f1', 'https://a.test/rss', { title: 'A' })],
      articles: [article('f1', { id: 'a1' })],
      detected: null,
    });
    assert.equal(getLanguage(), 'zh_CN', 'premise: the page loaded in Chinese');
    assert.equal(articleRows(doc).length, 1, 'premise: one unread article is rendered');
    // The in-memory language has moved on (as it would after a successful switch), and now a
    // settings echo arrives whose reread fails all the way down.
    setLanguage('en');
    settingsReadsFail = 2;
    for (const fn of changeListeners) fn({ settings: { newValue: { lang: 'en' } } }, 'local');
    await tick(40);
    assert.equal(settingsReadsFail, 0, 'premise: both the settings read and the fallback read failed');
    assert.equal(getLanguage(), 'en',
      'a settings echo whose reread fails keeps the language the page is already showing, '
      + 'rather than snapping back to the module default');
    assert.equal(byId(doc, 'emptyState').hidden, true,
      'and the failure does not replace a good render with the error state');
  }
}

/* ============================================================ P3 · 「正在订阅」的 class ====
 *
 * `renderAll()` rebuilds the detected list, and the subscribing branch set only
 * `disabled`/`textContent`/`aria-label` — never a class. The same state therefore had two
 * appearances: `btn btn-primary btn-sm` painted in place by the click, and `className=""` (a bare
 * browser-default button) after any unrelated storage echo.
 *
 * 双向：重绘前后 class 相同；三个空闲态的现有外观不变。
 */
{
  const doc = await bootPopup({
    feeds: [feedRow('f1', 'https://a.test/rss', { title: 'A' })],
    articles: [article('f1', { id: 'a1' })],
    detected: [{ url: 'https://slow.test/feed', title: 'Slow feed', type: '' }],
  });

  // Premise: the idle subscribe state is the primary one.
  const idle = detectedButtons(doc)[0];
  assert.deepEqual(classesOf(idle), ['btn', 'btn-primary', 'btn-sm'],
    'premise: an idle subscribe button is the primary small button');

  let release;
  replyFor = (m) => {
    if (m.type !== 'ADD_FEED') return { ok: true };
    return new Promise((r) => {
      release = () => {
        // The store really gains the feed, so the follow-up read paints 已订阅.
        store.set('feeds', [...store.get('feeds'), {
          id: 'new', url: m.payload.url, title: 'Slow feed', folder: '', icon: '',
        }]);
        r({ ok: true, feed: { title: '慢订阅源' } });
      };
    });
  };

  idle.dispatchEvent({ type: 'click', target: idle });
  await tick(20);
  const clicked = detectedButtons(doc)[0];
  assert.equal(clicked.textContent, t('subscribing'), 'premise: the click paints 正在订阅 in place');
  assert.equal(clicked.disabled, true, 'premise: and disables it');
  const inPlaceClasses = classesOf(clicked);
  assert.deepEqual(inPlaceClasses, ['btn', 'btn-primary', 'btn-sm'],
    'the in-flight state keeps the primary emphasis: the click did not fail, it is still running');

  // Any unrelated repaint — another tab marking an article read is enough.
  for (const fn of changeListeners) fn({ articleFlags: { newValue: { a1: FLAG_READ } } }, 'local');
  await tick(20);
  const repainted = detectedButtons(doc)[0];
  assert.equal(repainted.textContent, t('subscribing'), 'premise: the rebuild keeps 正在订阅');
  assert.deepEqual(classesOf(repainted), inPlaceClasses,
    `a rebuild paints the in-flight state with the same classes as the click did (got ${JSON.stringify(repainted.className)})`);
  assert.ok(classesOf(repainted).includes('btn-primary'),
    'and does not demote it to a bare <button>, which is what an empty className renders as');
  assert.equal(repainted.getAttribute('aria-label'), `${t('subscribing')}: Slow feed`,
    'the in-flight accessible name still says which feed is being subscribed');

  release();
  await tick(40);

  // The two idle states are unchanged by the refactor: same classes, same emphasis split.
  const subscribed = detectedButtons(doc)[0];
  assert.deepEqual(classesOf(subscribed), ['btn', 'btn-sm'],
    'the subscribed state keeps no primary emphasis, exactly as before');
  assert.equal(subscribed.disabled, true, 'and stays disabled');

  // The other idle state, on a page whose feed is not subscribed yet.
  {
    const fresh = await bootPopup({ detected: [{ url: 'https://other.test/feed', title: 'Other', type: '' }] });
    const btn = detectedButtons(fresh)[0];
    assert.deepEqual(classesOf(btn), ['btn', 'btn-primary', 'btn-sm'],
      'an unsubscribed row is still the primary small button');
    assert.equal(btn.disabled, false, 'and still clickable');
    assert.equal(btn.getAttribute('aria-label'), `${t('subscribe')}: Other`, 'and still names its feed');
  }
}

/* ============================================================ P4 · 嗅探列表的焦点兜底 ====
 *
 * `restoreRowFocus()` skips disabled rows — and the row a successful subscribe lands on is exactly
 * the disabled 已订阅 one. So it always returned false, the return value was dropped, and the
 * focus fell to `<body>`: the next Tab restarted at the top of the popup.
 *
 * 双向：订阅成功后焦点落在相邻行或 `#openReaderBtn`，**不**在 `<body>`；行仍可聚焦时焦点回到
 * 那一行。
 */
{
  // ---------------------------------------------------------------- ① 订阅成功 → 相邻行
  {
    const doc = await bootPopup({
      detected: [
        { url: 'https://blog.test/feed.xml', title: 'Blog feed', type: '' },
        { url: 'https://blog.test/notes.xml', title: 'Notes feed', type: '' },
      ],
    });
    const buttons = detectedButtons(doc);
    assert.equal(buttons.length, 2, 'premise: two advertised feeds');
    buttons[0].focus();
    assert.ok(doc.activeElement === buttons[0], 'premise: the first subscribe button holds the focus');

    // The store really gains the feed, so the rebuilt row is the disabled 已订阅 one.
    replyFor = (m) => {
      if (m.type !== 'ADD_FEED') return { ok: true };
      store.set('feeds', [...store.get('feeds'), {
        id: 'new', url: m.payload.url, title: 'Blog feed', folder: '', icon: '',
      }]);
      return { ok: true, feed: { title: 'Blog feed' } };
    };
    buttons[0].dispatchEvent({ type: 'click', target: buttons[0] });
    await tick(60);

    const rebuilt = detectedButtons(doc);
    assert.equal(rebuilt[0].disabled, true, 'premise: the clicked row is now the disabled 已订阅 one');
    assert.equal(rebuilt[0].textContent, t('subscribed'), 'premise: and says 已订阅');
    assert.notEqual(doc.activeElement, doc.body, 'the focus does not fall to <body>');
    assert.ok(doc.activeElement === rebuilt[1],
      'the neighbour row at the same index takes the focus instead');
  }

  // ---------------------------------------------------------------- ② 没有相邻行 → #openReaderBtn
  {
    const doc = await bootPopup({ detected: [{ url: 'https://solo.test/feed', title: 'Solo', type: '' }] });
    const btn = detectedButtons(doc)[0];
    btn.focus();
    assert.ok(doc.activeElement === btn, 'premise: the only subscribe button holds the focus');
    replyFor = (m) => {
      if (m.type !== 'ADD_FEED') return { ok: true };
      store.set('feeds', [...store.get('feeds'), {
        id: 'new', url: m.payload.url, title: 'Solo', folder: '', icon: '',
      }]);
      return { ok: true, feed: { title: 'Solo' } };
    };
    btn.dispatchEvent({ type: 'click', target: btn });
    await tick(60);
    assert.equal(detectedButtons(doc)[0].disabled, true, 'premise: the row is now disabled');
    assert.notEqual(doc.activeElement, doc.body,
      'with no neighbour left, the focus still does not fall to <body>');
    assert.ok(doc.activeElement === byId(doc, 'openReaderBtn'),
      'it goes to the toolbar button, the same last resort the article list uses');
  }

  // ---------------------------------------------------------------- ③ 行仍可聚焦 → 回到那一行
  // The other half: a repaint that does *not* disable the row must still return the focus to it.
  {
    const doc = await bootPopup({
      feeds: [feedRow('f1', 'https://a.test/rss', { title: 'A' })],
      articles: [article('f1', { id: 'a1' })],
      detected: [
        { url: 'https://blog.test/feed.xml', title: 'Blog feed', type: '' },
        { url: 'https://blog.test/notes.xml', title: 'Notes feed', type: '' },
      ],
    });
    const buttons = detectedButtons(doc);
    buttons[1].focus();
    assert.ok(doc.activeElement === buttons[1], 'premise: the second subscribe button holds the focus');
    for (const fn of changeListeners) fn({ articleFlags: { newValue: { a1: FLAG_READ } } }, 'local');
    await tick(40);
    const rebuilt = detectedButtons(doc);
    assert.ok(rebuilt[1] !== buttons[1], 'premise: the list was rebuilt');
    assert.ok(doc.activeElement === rebuilt[1],
      'a row that came back focusable receives the focus back (the fallback does not steal it)');
  }
}

/* ============================================================ P5 · 孤儿文章的 feed 名 ====
 *
 * `deleteFeed()` deliberately keeps starred / filter-exempt rows, so an unread article can point
 * at a feed that no longer exists. `feedMap.get(art.feedId)?.title || ''` rendered an empty
 * metadata cell and dropped the segment from the accessible name; the reader says 已取消订阅 for
 * the same row.
 *
 * 双向：孤儿行的 feed 名是 `unknownFeed` 且出现在 aria-label 里；正常行不变。
 */
{
  const doc = await bootPopup({
    feeds: [feedRow('f2', 'https://alive.test/rss', { title: '还在的源' })],
    articles: [
      { id: 'a1', feedId: 'f2', title: '正常文章', read: false, starred: false, publishedAt: now - 60_000 },
      // `deleteFeed()` keeps `isPinnedArticle` rows (starred || filterExempt).
      { id: 'a2', feedId: 'gone-feed', title: '来自已删除订阅源的收藏', read: false, starred: true, publishedAt: now - 120_000 },
    ],
    detected: null,
  });

  const rows = articleRows(doc);
  assert.equal(rows.length, 2, 'premise: both articles are unread and listed');
  const byTitle = (title) => rows.find((row) => row.querySelector('.article-title').textContent === title);

  const normal = byTitle('正常文章');
  assert.ok(normal, 'premise: the normal article is rendered');
  assert.equal(normal.querySelector('.article-feed').textContent, '还在的源',
    'a live feed still renders its own title (the fallback does not swallow real names)');
  assert.equal(normal.getAttribute('aria-label'), '正常文章 · 还在的源 · 1 分钟前',
    'and the accessible name is unchanged: title · feed · time');

  const orphan = byTitle('来自已删除订阅源的收藏');
  assert.ok(orphan, 'premise: the kept article of a deleted feed is rendered');
  assert.equal(orphan.querySelector('.article-feed').textContent, t('unknownFeed'),
    'an article whose feed is gone says 已取消订阅 instead of rendering an empty cell');
  assert.notEqual(orphan.querySelector('.article-feed').textContent, '',
    'and specifically not an empty string');
  const orphanLabel = orphan.getAttribute('aria-label');
  assert.ok(orphanLabel.includes(t('unknownFeed')),
    `the orphan's accessible name carries the same stand-in (got ${JSON.stringify(orphanLabel)})`);
  assert.equal(orphanLabel, `来自已删除订阅源的收藏 · ${t('unknownFeed')} · 2 分钟前`,
    'and keeps the title · feed · time shape');

  // The reader's wording is the same key, so the two pages cannot drift apart again.
  assert.equal(t('unknownFeed'), MESSAGES.zh_CN.unknownFeed, 'premise: the key resolves');
  assert.equal(MESSAGES.en.unknownFeed, 'Unsubscribed', 'and the English wording is the reader\'s');

  // The name is derived once: two lookups and two `formatRelativeTime()` calls was the old shape.
  assert.equal((popupSource.match(/feedMap\.get\(art\.feedId\)/g) || []).length, 1,
    'the feed title is looked up once per row, not twice');
}

/* ============================================================ P6 · 上下文失效的文案 ====
 *
 * After the extension is updated or reloaded, every `runtime.sendMessage` from an already-open
 * popup rejects with `Extension context invalidated.`. The popup said 操作失败，请稍后重试 — an
 * invitation to retry something that can never succeed — while the reader says 请刷新此页面.
 *
 * 双向：上下文失效 ⇒ 主题/语言两条路径都说 `contextInvalidated`；上下文仍活 ⇒ 仍是
 * `genericError`。
 */
{
  // ---------------------------------------------------------------- ① 上下文失效
  // The transport rejection is modelled the way Chromium produces it: the API object is still
  // there, but `runtime.id` is gone, and `sendMessage()` wraps the throw into `{ ok: false }`.
  {
    const doc = await bootPopup({ detected: null });
    const realId = globalThis.chrome.runtime.id;
    globalThis.chrome.runtime.id = undefined;
    replyFor = () => { throw new Error('Extension context invalidated.'); };

    for (const [id, label] of [['themeToggleBtn', 'theme'], ['langToggleBtn', 'language']]) {
      const btn = byId(doc, id);
      btn.dispatchEvent({ type: 'click' });
      await tick(40);
      assert.equal(byId(doc, 'toast').textContent, t('contextInvalidated'),
        `the ${label} path says the extension was updated instead of inviting a retry`);
      assert.notEqual(byId(doc, 'toast').textContent, t('genericError'),
        `and the ${label} path does not claim a retryable failure`);
      assert.equal(btn.disabled, false, `the ${label} button is usable again`);
    }
    globalThis.chrome.runtime.id = realId;
  }

  // ---------------------------------------------------------------- ② 上下文仍活
  // The other direction: a genuinely retryable refusal must keep saying so. Telling a user to
  // reload the page for a transient worker restart is the same class of lie, mirrored.
  {
    const doc = await bootPopup({ detected: null });
    replyFor = (m) => (m.type !== 'UPDATE_SETTINGS'
      ? { ok: true }
      : { ok: false, error: 'WORKER_RESTARTING' });
    const btn = byId(doc, 'themeToggleBtn');
    btn.dispatchEvent({ type: 'click' });
    await tick(40);
    assert.equal(byId(doc, 'toast').textContent, t('genericError'),
      'a live extension keeps the retryable failure copy');
    assert.notEqual(byId(doc, 'toast').textContent, t('contextInvalidated'),
      'and does not tell the user to reload a page that still works');
    assert.equal(btn.disabled, false, 'the button is usable again');
  }

  // ---------------------------------------------------------------- ③ 与阅读器同一套判断
  // Both pages must answer the same rejection the same way; `isExtensionAlive()` is the shared
  // signal and the popup had zero references to it.
  assert.match(popupSource, /isExtensionAlive\(\)/,
    'the popup asks whether its extension is still alive instead of guessing from the error text');
  assert.match(popupSource, /t\('contextInvalidated'\)/,
    'and it can say the thing the reader says');
  assert.equal(i18nSource.includes("contextInvalidated: 'The extension was updated"), true,
    'premise: the shared key exists for both pages');
}

/* ============================================================ P7 · 语言按钮的可访问名 ====
 *
 * `applyI18nToDOM` mirrored every `data-i18n-title` onto `aria-label`, but `aria-label` *replaces*
 * the accessible name rather than adding to it. The language toggle visibly says "EN" / "中文", so
 * WCAG 2.5.3 (Label in Name) failed — a voice-control user saying the word on the button could not
 * reach it — and the one thing the label says (which language the click switches to) was gone.
 *
 * 双向：语言按钮的可访问名包含可见标签（zh 界面含「EN」，en 界面含「中文」）；纯图标按钮的
 * 可访问名不变。
 */
{
  // ---------------------------------------------------------------- ① 两个语言方向
  for (const lang of ['zh_CN', 'en']) {
    const doc = await bootPopup({ settings: { lang }, detected: null });
    const btn = byId(doc, 'langToggleBtn');
    const visible = btn.textContent.trim();
    assert.equal(visible, languageSwitchLabel(), `premise: the ${lang} page shows the target language`);
    const name = btn.getAttribute('aria-label');
    assert.ok(name && name.includes(visible),
      `the ${lang} language button's accessible name contains its visible label (name ${JSON.stringify(name)}, label ${JSON.stringify(visible)})`);
    // It has to say what the click does as well: the label alone is a language, not an action.
    assert.ok(name.includes(t('switchLanguage')) || name.includes(MESSAGES[lang].switchLanguage),
      `and it still says what pressing it does (name ${JSON.stringify(name)})`);
    assert.equal(btn.title, t('switchLanguage'), 'the tooltip is unchanged');
  }

  // ---------------------------------------------------------------- ② 切语言之后仍然成立
  // The label and the name both come from the current language, so a switch has to move both.
  {
    const doc = await bootPopup({ settings: { lang: 'zh_CN' }, detected: null });
    const btn = byId(doc, 'langToggleBtn');
    assert.ok(btn.getAttribute('aria-label').includes('EN'), 'premise: zh page offers EN');
    replyFor = (m) => {
      if (m.type !== 'UPDATE_SETTINGS') return { ok: true };
      store.set('settings', { ...store.get('settings'), ...m.settings });
      return { ok: true, settings: store.get('settings') };
    };
    btn.dispatchEvent({ type: 'click' });
    await tick(40);
    assert.equal(btn.textContent.trim(), '中文', 'premise: the toggle now offers 中文');
    assert.ok(btn.getAttribute('aria-label').includes('中文'),
      `the name follows the label across a language switch (got ${JSON.stringify(btn.getAttribute('aria-label'))})`);
    assert.ok(btn.getAttribute('aria-label').includes('Switch language'),
      'and the action half is in the new language too');
  }

  // ---------------------------------------------------------------- ③ 纯图标按钮不变
  // The mirroring exists for these: they have no text, so `aria-label` is their only name.
  {
    const doc = await bootPopup({ detected: null });
    // `#themeToggleBtn` names the *current* mode as well (`主题: 跟随浏览器/系统`), written by
    // `updateThemeButton()`; the mirroring pass must not flatten it back to the bare tooltip.
    const themeBtn = byId(doc, 'themeToggleBtn');
    assert.equal(themeBtn.textContent.trim(), '', 'premise: #themeToggleBtn carries no visible text');
    assert.ok(themeBtn.getAttribute('aria-label').startsWith(t('themeLabel')),
      `#themeToggleBtn keeps its accessible name (got ${JSON.stringify(themeBtn.getAttribute('aria-label'))})`);
    assert.ok(themeBtn.getAttribute('aria-label').includes(t('themeSystem')),
      'including which mode is currently on');
    assert.ok(themeBtn.title.startsWith(t('themeLabel')),
      `#themeToggleBtn keeps its tooltip (got ${JSON.stringify(themeBtn.title)})`);

    const refreshBtn = byId(doc, 'refreshBtn');
    assert.equal(refreshBtn.textContent.trim(), '', 'premise: #refreshBtn carries no visible text');
    assert.equal(refreshBtn.getAttribute('aria-label'), t('refreshAll'),
      '#refreshBtn keeps the tooltip as its accessible name');
    assert.equal(refreshBtn.title, t('refreshAll'), '#refreshBtn keeps its tooltip');

    // A control whose visible text the tooltip already carries keeps the tooltip as its name —
    // no duplicated "打开完整阅读器: 打开完整阅读器".
    const openReader = byId(doc, 'openReaderBtn');
    assert.equal(openReader.textContent.trim(), t('openReader'), 'premise: the reader button shows its label');
  }

  // ---------------------------------------------------------------- ④ 共享逻辑，两个页面都吃
  // The fix lives in `applyI18nToDOM`, which both pages call, so the reader's `#langQuickBtn`
  // needs no separate implementation — only its own repaint of the visible label (unchanged).
  {
    const { doc: readerDoc } = installGlobals({
      html: fs.readFileSync(path.join(ROOT, 'src/reader.html'), 'utf8'),
      url: 'chrome-extension://test/reader.html',
    });
    setLanguage('zh_CN');
    const { applyI18nToDOM } = await import('../src/lib/i18n.js');
    applyI18nToDOM(readerDoc);
    const quick = readerDoc.getElementById('langQuickBtn');
    assert.ok(quick, 'premise: the reader has the same language button');
    // `reader.js` writes the visible label right after this pass; the name is already right.
    quick.textContent = languageSwitchLabel();
    assert.ok(quick.getAttribute('aria-label').includes('EN'),
      `the reader's language button gets the same treatment from the shared pass (got ${JSON.stringify(quick.getAttribute('aria-label'))})`);
    // The reader's icon-only buttons are untouched.
    for (const id of ['themeQuickBtn', 'settingsBtn', 'refreshAllBtn']) {
      const el = readerDoc.getElementById(id);
      if (!el) continue;
      assert.equal(el.getAttribute('aria-label'), t(el.getAttribute('data-i18n-title')),
        `#${id} keeps the tooltip as its name`);
    }
  }

  // ---------------------------------------------------------------- ⑤ 键与占位符一致
  assert.deepEqual(Object.keys(MESSAGES.zh_CN).sort(), Object.keys(MESSAGES.en).sort(),
    'the two dictionaries still define exactly the same keys');
  const placeholders = (text) => [...String(text).matchAll(/\{([a-zA-Z0-9_]+)\}/g)].map((m) => m[1]).sort();
  assert.deepEqual(placeholders(MESSAGES.zh_CN.switchLanguageNamed), ['label'],
    'the zh named-switch copy takes the label placeholder');
  assert.deepEqual(placeholders(MESSAGES.en.switchLanguageNamed), ['label'],
    'and so does the English one');
  for (const key of Object.keys(MESSAGES.zh_CN)) {
    assert.deepEqual(placeholders(MESSAGES.zh_CN[key]), placeholders(MESSAGES.en[key]),
      `"${key}" must use the same placeholders in both languages`);
  }
}

/* ============================================================ 收尾 ==================== */
console.error = realConsoleError;

// Only the deliberate store failures may reach `console.error`. Anything else is a real error the
// popup swallowed, which would otherwise pass silently.
const unexpected = logged.filter((line) => !/storage unavailable/.test(line));
assert.deepEqual(unexpected, [], `only the deliberate storage failures may be logged (got: ${unexpected.join(' | ')})`);
assert.deepEqual(failures, [], `no popup handler may reject: ${failures.map(String).join(' | ')}`);

console.log(
  'REVIEW FIFTEEN POPUP PASSED: preference writes are guarded per field and a stale refusal no '
  + 'longer rolls the interface back over a newer value, the error state is rendered in the user\'s '
  + 'language and theme (and falls back to the shipped defaults when even the settings are '
  + 'unreadable), the in-flight subscribe button keeps one appearance across a repaint, a detected '
  + 'row that becomes 已订阅 hands the focus to its neighbour or the toolbar instead of <body>, an '
  + 'article whose feed was deleted says 已取消订阅 like the reader does, a dead extension context '
  + 'is reported as "refresh this page" instead of "try again", and the language toggle\'s '
  + 'accessible name contains the label a person reads off it.'
);
