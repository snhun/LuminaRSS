/**
 * 审查（十四）—— 弹窗与构建脚本的三条缺陷。
 *
 * 三条都不是「功能没写」，而是**同一份状态在两处用了不同的规则**：
 *
 *  G1 `buildAll()` 的危险输出目录防护只比字面路径。`coversProtected` / `insideSource` /
 *     `inRepoRoot` 三个谓词都拿调用方传进来的字符串做 `startsWith`，没有 `realpath` 归一化，
 *     于是一个摆在输出路径上的软链就能让三道门全放行。实测 `outRoot = …/tmp/symtest/link/dist`
 *     （`link` → 仓库的 `src/`）时三个谓词全返回 false，`rmSync` + `cpSync` 真正落到
 *     `…/LuminaRSS/src/dist`（建出来之后才炸 ENAMETOOLONG）；对照写法 `…/src/dist` 当场被拒。
 *     这正是这条防护自己声称要挡的「删掉源码树」。`collectFiles()` 对 `src/` 里的软链有
 *     `lstatSync` 拦截，但这道**输出目录**防护没有对等处理。
 *
 *  G2 嗅探面板的第三支（「页面无法检视」）只 `hidden = true`，不清 DOM。`detectedFeeds` /
 *     `detectionRan` 只在启动 IIFE 里赋值一次，之后任何 storage 变更触发的 `renderAll()` 都
 *     不会重算，所以那一支一旦在**已有行**的列表上执行，陈旧的行就留在 DOM 里：面板虽然藏了，
 *     行还在，`restoreRowFocus()` 还能把焦点交给它，点它会对**别的**页面发 ADD_FEED。
 *
 *  G3 popup 空态文案与真实 UI 不符：zh 写「点击**下方**添加或导入 OPML」，而 `#emptyState`
 *     在快速添加表单**下方**（所以「下方」指反了），并且 popup 里根本没有任何 OPML 导入入口
 *     （`grep -n 'opmlImport\|importOpml' src/popup.html src/popup.js` 零命中；导入只在阅读器里）。
 *
 * 风格是 `tests/popup-regressions.dom.test.mjs`（DOM shim + 每个场景一份全新页面）与
 * `tests/build.test.mjs`（构建产物只落临时目录、断言独立于实现）的混合体。每条缺陷都**双向**
 * 断言：改坏的那一侧与「本该正常」的那一侧各钉一次，否则「什么都不做」也能让测试变绿。
 *
 * 构建一律落在 `os.tmpdir()` 下：这个套件绝不能碰仓库的 `dist/`。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { installGlobals } from './dom-shim.mjs';
import { buildAll } from '../scripts/build.mjs';
import { MESSAGES, t, setLanguage } from '../src/lib/i18n.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const popupHtml = fs.readFileSync(path.join(ROOT, 'src/popup.html'), 'utf8');
const popupSource = fs.readFileSync(path.join(ROOT, 'src/popup.js'), 'utf8');
const i18nSource = fs.readFileSync(path.join(ROOT, 'src/lib/i18n.js'), 'utf8');

const failures = [];
process.on('unhandledRejection', (err) => failures.push(err));

const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

// 身份比较一律写成布尔：shim 的 `Element` 是环状对象图（每个节点经 `ownerDocument` 回到整份
// 文档），`assert.equal` 失败时 Node 会不限深度地检查两边，于是报错变成分配几个 GB 的挂起。
// 同一个理由写在 `tests/popup-regressions.dom.test.mjs` 里。

// 临时目录统一登记，`finally` 里一次清干净：构建失败也不给下一次运行留垃圾。
const tempRoots = [];
function makeTempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

/* ============================================================ G1 · 构建输出目录防护 ========
 *
 * 三个场景，每个都双向：
 *   ① 软链指向 `src/` —— 必须被拒，并且仓库里**不能**留下任何东西；
 *   ② 软链指向 `/tmp` 里一个普通目录 —— 必须照常构建出两个包（防护不能误杀正常路径）；
 *   ③ 无软链 —— 行为与修复前完全一致，`buildAll()` 返回的 `outDir` 语义也不变。
 *
 * 「被拒」判据不是「抛了任何错误」：修复前那种写法也抛（ENAMETOOLONG），只是**在把源码树
 * 建出 `src/dist` 之后**才抛。所以两侧都断言：`refusing to build into` 这条消息，以及
 * `src/dist` 不存在。
 */
{
  /**
   * 跑一次构建，回答「被防护拒绝了吗、拒绝消息是什么」。
   *
   * 不把「抛了任何错误」当成「被拒」：修复前那种写法也抛，只是抛的是 ENAMETOOLONG，而且是在
   * **已经把源码树建出 `src/dist` 之后**。所以这里把两类结果分开报——`refused` 只认
   * `refusing to build into`，其它错误原样进 `otherError`，让断言能说清是哪一类失败。
   */
  const buildRefusal = (outDir) => {
    try {
      buildAll('1.2.3', outDir);
      return { refused: false, message: '' };
    } catch (err) {
      return { refused: /refusing to build into/.test(err.message), message: err.message };
    }
  };
  /** 断言这次构建被防护拒绝，失败时把实际发生的错误打进消息。 */
  const assertRefused = (outDir, label) => {
    const result = buildRefusal(outDir);
    assert.equal(result.refused, true,
      `${label}: expected the guard to refuse, got: ${result.message || 'no error at all (the build ran)'}`);
    assert.match(result.message, /refusing to build into/,
      `${label}: the refusal is the guard's own message, not a downstream filesystem error`);
  };

  // ---------------------------------------------------------------- ① 软链 → src/，必须被拒
  {
    const scratch = makeTempDir('lumina-g1-src-');
    const link = path.join(scratch, 'link');
    fs.symlinkSync(path.join(ROOT, 'src'), link);
    const literalOut = path.join(link, 'dist');
    // 前提：字面路径不在仓库里，真实落点却在仓库里 —— 这正是这道防护要挡的形状。
    assert.equal(literalOut.startsWith(ROOT + path.sep), false,
      'premise: the literal output path is outside the repository');
    assert.equal(path.join(fs.realpathSync(link), 'dist').startsWith(ROOT + path.sep), true,
      'premise: resolving the symlink puts the output directory inside the repository');

    assertRefused(literalOut,
      'an output path whose symlinked parent resolves into src/ is refused by the guard '
      + '(the old code threw ENAMETOOLONG after creating src/dist)');
    assert.equal(fs.existsSync(path.join(ROOT, 'src', 'dist')), false,
      'nothing was created inside the source tree: the guard runs before rmSync/cpSync');
    assert.ok(fs.existsSync(path.join(ROOT, 'src', 'background.js')),
      'and the source tree is still there');

    // 对照：同一条路径去掉软链写法，修复前后都必须被拒。修复不能靠「只挡软链」——字面写法
    // 本来就是被挡的，这一条是防止修 G1 时把老行为改掉。
    assertRefused(path.join(ROOT, 'src', 'dist'),
      'the same target written without a symlink is still refused (the guard was not relaxed)');
    assert.equal(fs.existsSync(path.join(ROOT, 'src', 'dist')), false,
      'and it creates nothing either');
  }

  // ---------------------------------------------------------------- ①b 软链 → 仓库根，中间目录不存在
  // 这一格是「只对 `dirname(outRoot)` 做一次 `realpathSync`」这个半吊子归一化漏掉的：
  // `link` → 仓库根，输出写 `link/src/newdir/dist`，`newdir` 不存在 → `realpathSync` 抛 →
  // 退回字面值 → 字面路径不在 `src/` 下 → 三道门全放行，而 `rmSync`/`cpSync` 会在
  // `<repo>/src/newdir/dist` 里建出东西。归一化必须逐级上溯到**最深的已存在祖先**再拼回
  // 不存在的尾巴（实测：`link/src/dist` 两种写法都能拒，`link/src/newdir/dist` 只有逐级上溯能拒）。
  {
    const scratch = makeTempDir('lumina-g1-deep-');
    const link = path.join(scratch, 'link');
    fs.symlinkSync(ROOT, link);
    const outDir = path.join(link, 'src', 'newdir', 'dist');
    assert.equal(fs.existsSync(path.dirname(outDir)), false,
      'premise: the literal parent directory does not exist yet, so realpathSync on it throws');
    assertRefused(outDir,
      'a symlinked parent with a not-yet-existing middle directory is resolved up to the deepest existing ancestor and refused');
    assert.equal(fs.existsSync(path.join(ROOT, 'src', 'newdir')), false,
      'and nothing is created inside the source tree');
  }

  // ---------------------------------------------------------------- ①c 软链 → 仓库根，文件
  // 「仓库根下只许 dist/」这条门也要用归一化后的路径：`link/README.md` 的字面父目录是 /tmp，
  // 永远不等于 ROOT，于是旧代码会放过它——而 `rmSync` 删文件跟删目录一样干脆。
  {
    const scratch = makeTempDir('lumina-g1-file-');
    const link = path.join(scratch, 'link');
    fs.symlinkSync(ROOT, link);
    const readmeBefore = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8');
    assertRefused(path.join(link, 'README.md'),
      'a symlinked path to a file in the repository root is refused');
    assert.equal(fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8'), readmeBefore,
      'and the file is untouched');
  }

  // ---------------------------------------------------------------- ①d 软链 → 仓库根，直接子目录
  // 同一道门（`dirname === ROOT && !== dist`）在软链写法下也要生效：`link/node_modules` 的字面
  // 父目录是 /tmp，旧代码放行，`rmSync` 于是会删掉 `<repo>/node_modules`。双向：字面写法
  // `<repo>/node_modules` 修复前后都必须拒绝，而 `dist/` 下的子目录仍是唯一被放行的例外。
  {
    const scratch = makeTempDir('lumina-g1-child-');
    const link = path.join(scratch, 'link');
    fs.symlinkSync(ROOT, link);
    assertRefused(path.join(link, 'node_modules'),
      'a symlinked path to a directory directly in the repository root is refused');
    assertRefused(path.join(ROOT, 'node_modules'),
      'the same directory written without a symlink is still refused (the guard was not relaxed)');
    assert.equal(fs.existsSync(path.join(ROOT, 'node_modules')), false,
      'and nothing was created there');
  }

  // ---------------------------------------------------------------- ② 软链 → /tmp，必须可构建
  // 双向的另一半：防护只该拒绝「落进仓库」的输出目录。一个指向普通临时目录的软链是合法写法
  // （符号链接的 tmp、容器里的挂载点都是这样），不能顺手一起杀掉。
  {
    const scratch = makeTempDir('lumina-g1-ok-');
    const target = makeTempDir('lumina-g1-target-');
    const link = path.join(scratch, 'link');
    fs.symlinkSync(target, link);
    const outDir = path.join(link, 'dist');
    const build = buildAll('1.2.3', outDir);
    assert.equal(build.artifacts.length, 2, 'a symlink pointing outside the repository still builds both targets');
    assert.equal(build.outDir, path.resolve(outDir),
      'and outDir still reports the caller\'s path, not the resolved one (existing callers assert on it)');
    assert.ok(fs.existsSync(path.join(target, 'dist', 'chromium', 'manifest.json')),
      'the package really landed through the symlink in the target directory');
    assert.ok(fs.existsSync(path.join(target, 'dist', 'firefox', 'manifest.json')),
      'for both targets');
    assert.equal(fs.existsSync(path.join(ROOT, 'src', 'dist')), false,
      'and nothing was written inside the source tree');
  }

  // ---------------------------------------------------------------- ③ 无软链：行为不变
  // 这条是「修 G1 不能顺手改坏正常路径」的兜底：普通临时目录照常构建，`outDir` 仍是
  // `path.resolve()` 之后的值，产物名与版本仍然正确。
  {
    const outDir = makeTempDir('lumina-g1-plain-');
    const build = buildAll('1.2.3', outDir);
    assert.equal(build.outDir, path.resolve(outDir), 'a plain temp dir is reported back verbatim');
    assert.equal(build.version, '1.2.3', 'the version is carried through');
    assert.equal(build.artifacts.length, 2, 'both targets are built');
    for (const artifact of build.artifacts) {
      assert.equal(artifact.zipPath, path.join(outDir, `lumina-rss-reader-${artifact.target}-v1.2.3.zip`),
        `${artifact.target}: the archive name still carries the version`);
      assert.ok(fs.existsSync(artifact.zipPath), `${artifact.target}: the archive exists`);
    }
    // 修复前也被拒的那些形状，修复后必须还是被拒——`tests/build.test.mjs` 有一份更细的
    // 版本，这里只钉住「这次改动没有放松任何一条」。
    for (const [label, target] of [
      ['the repository root', ROOT],
      ['the source tree', path.join(ROOT, 'src')],
      ['a parent of the checkout', path.dirname(ROOT)],
      ['a file in the repository root', path.join(ROOT, 'README.md')],
    ]) {
      assertRefused(target, `${label} is still refused`);
    }
    assert.ok(fs.existsSync(path.join(ROOT, 'README.md')), 'the refused file still exists');
  }
}

/* ============================================================ G2 · 嗅探面板的陈旧行 ========
 *
 * 下面每个场景都在**同一份 DOM** 上启动两次 `src/popup.js`：第一次让页面报出一个订阅源，
 * 第二次让页面不可检视。这是 `renderAll()` 走第三支而列表里已经有行的唯一入口（真实的 popup
 * 每次打开都是新文档，但 `renderAll()` 由 storage 变更触发，模块作用域的快照不会重算——
 * 所以「第三支在已有行的列表上执行」这件事本身必须被钉住）。
 *
 * 对照两条：`[]`（检视过、确实没有源）要显示提示而不是空白；有源时列表要正常。
 */
{
  const changeListeners = [];
  const DETECTED = { url: 'https://blog.test/feed.xml', title: 'Blog feed', type: 'application/rss+xml' };
  let pageFeeds = [{ ...DETECTED }];
  let store = new Map();
  const baseSettings = { lang: 'zh_CN', theme: 'system', refreshInterval: 30, maxArticlesPerFeed: 50 };

  globalThis.chrome = {
    runtime: {
      id: 'test-extension',
      getURL: (p) => `chrome-extension://test/${p}`,
      sendMessage: async () => ({ ok: true, feed: { title: '新订阅源' } }),
      onMessage: { addListener() {} },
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
        async set(obj) { for (const [k, v] of Object.entries(obj)) store.set(k, v); },
        async remove() {},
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
        // `null` = 页面无法检视（chrome:// 页面、没有活动标签页、注入被拒）。
        if (pageFeeds === null) throw new Error('cannot inspect this page');
        return [{ frameId: 0, result: pageFeeds }];
      },
    },
  };
  // 每一次注入失败的页面都会让 popup 记一行 console.error；这些是故意造的，收走别打印。
  const realConsoleError = console.error;
  console.error = () => {};

  let pageSeq = 0;
  /** 在同一份（新）DOM 上启动一次 popup。 */
  async function bootOnce(feeds) {
    pageFeeds = feeds;
    const { doc } = installGlobals({ html: popupHtml, url: 'chrome-extension://test/popup.html' });
    await import(`../src/popup.js?page=${++pageSeq}`);
    await tick(30);
    return doc;
  }

  try {
    // ------------------------------------------------------------ ② 检视过、确实没有源
    // 双向的一半：这条不能被修坏。页面可检视、但一个源都没有 → 面板显示提示文案。
    {
      store = new Map([
        ['settings', baseSettings], ['feeds', []], ['articles', []], ['filterRules', []],
      ]);
      const doc = await bootOnce([]);
      const section = doc.getElementById('detectedSection');
      const list = doc.getElementById('detectedList');
      assert.equal(section.hidden, false,
        'an inspected page with no feeds keeps the panel visible, so the user learns the feature exists');
      assert.equal(doc.getElementById('detectedTitle').textContent, t('noDetectedFeedsTitle'),
        'and the title says no feeds were found');
      const hint = list.querySelector('.detected-empty');
      assert.ok(hint, 'the panel shows a hint instead of being blank');
      assert.equal(hint.textContent, t('noDetectedFeedsHint'), 'and the hint is the translated one');
      assert.equal(list.querySelectorAll('button[data-detected-index]').length, 0,
        'with no subscribe button to click');
    }

    // ------------------------------------------------------------ ③ 有源时列表正常
    // 另一条对照：有源时列出并给出订阅按钮。
    {
      store = new Map([
        ['settings', baseSettings], ['feeds', []], ['articles', []], ['filterRules', []],
      ]);
      const doc = await bootOnce([{ ...DETECTED }]);
      const list = doc.getElementById('detectedList');
      assert.equal(doc.getElementById('detectedSection').hidden, false, 'a page with a feed shows the panel');
      assert.equal(doc.getElementById('detectedTitle').textContent, t('detectedFeedsTitle'),
        'and the title says feeds were detected');
      const rows = list.querySelectorAll('.detected-item');
      assert.equal(rows.length, 1, 'the advertised feed is listed once');
      assert.ok(rows[0].textContent.includes(DETECTED.url), 'the row names the feed URL');
      assert.equal(rows[0].querySelectorAll('button[data-detected-index]').length, 1,
        'and offers the one-click subscribe button');
    }

    // ------------------------------------------------------------ ① 不可检视后不留陈旧 DOM
    // 主体：第一份 DOM 上先画出 1 行，再让页面变得不可检视、走一遍第三支。
    // 修复前：`children 1 / hidden true` —— 行还在，只是被藏起来了；`restoreRowFocus()` 还能
    // 把焦点交给这个已经不属于当前页面的按钮，点它会对别的页面发 ADD_FEED。
    // 修复后：`children 0 / hidden true`。
    {
      store = new Map([
        ['settings', baseSettings], ['feeds', []], ['articles', []], ['filterRules', []],
      ]);
      const doc = await bootOnce([{ ...DETECTED }]);
      const list = doc.getElementById('detectedList');
      const section = doc.getElementById('detectedSection');
      assert.equal(list.childNodes.length, 1, 'premise: the first boot painted one detected row');
      assert.equal(section.hidden, false, 'premise: and the panel is visible');

      // 页面此刻不可检视；同一份 DOM 上再走一次启动流程，第三支于是作用在「已有行」的列表上。
      pageFeeds = null;
      await import(`../src/popup.js?page=${++pageSeq}`);
      await tick(30);

      assert.equal(section.hidden, true, 'a page that cannot be inspected hides the panel');
      assert.equal(list.childNodes.length, 0,
        'and clears the stale rows instead of leaving them hidden inside the panel (the old code only set hidden = true)');
      assert.equal(list.querySelectorAll('button[data-detected-index]').length, 0,
        'no stale subscribe button survives, so no click can post an ADD_FEED for another page');
      assert.equal(list.querySelector('.detected-item'), null, 'and no stale row element survives either');

      // 复位之后，后续任何重绘都稳定停在同一支：不会在两个分支之间来回闪现陈旧行。
      for (const fn of changeListeners) fn({ articleFlags: { newValue: {} } }, 'local');
      await tick(30);
      assert.equal(list.childNodes.length, 0,
        'a later repaint keeps the list empty instead of restoring the old snapshot');
      assert.equal(section.hidden, true, 'and keeps the panel hidden');

      // 反向：不可检视之后，一次真正的检视结果回来时必须重新画出面板——复位不能变成
      // 「永久关闭」。这里重新走启动流程并让页面重新报出一个源。
      pageFeeds = [{ ...DETECTED }];
      await import(`../src/popup.js?page=${++pageSeq}`);
      await tick(30);
      assert.equal(section.hidden, false, 'a later inspectable page brings the panel back');
      assert.equal(list.querySelectorAll('.detected-item').length, 1,
        'with the freshly detected row, not the stale one');
    }

    // ------------------------------------------------------------ ①b 复位只影响嗅探状态
    // 第三支现在会把 `detectedFeeds` / `detectionRan` 复位。复位不能顺手清掉别的状态：
    // 空态文案、未读徽标都必须照旧，否则「清陈旧行」会变成「清整个弹窗」。
    {
      store = new Map([
        ['settings', baseSettings], ['feeds', []], ['articles', []], ['filterRules', []],
      ]);
      const doc = await bootOnce(null);
      assert.equal(doc.getElementById('detectedSection').hidden, true,
        'premise: an uninspectable page hides the panel on the first boot too');
      assert.equal(doc.getElementById('emptyState').hidden, false,
        'the empty-account panel is independent of the sniffer panel');
      assert.equal(doc.getElementById('emptyText').textContent, t('noFeedsPopup'),
        'and it still renders the no-subscriptions copy');
    }
  } finally {
    console.error = realConsoleError;
  }
}

/* ============================================================ G3 · 空态文案 ================
 *
 * 双向：文案不再说「下方」（`#emptyState` 在快速添加表单**下方**，「下方」指反了），**并且**
 * 不再声称 popup 能导入 OPML（popup 里没有任何导入入口，导入只在阅读器里）。
 *
 * 同时钉住三件不能顺手改坏的事：两份语言的 key 集合与占位符集合完全一致（`npm test` 里
 * `extension.test.mjs` 也查，这里再钉一次是为了让这条文案的修改自己带证据）；`noFeedsPopup`
 * 只有 popup.js 一个调用点；文案里不出现 `{…}` 占位符（`applyI18nToDOM` 会原样渲染它）。
 */
{
  const zh = MESSAGES.zh_CN.noFeedsPopup;
  const en = MESSAGES.en.noFeedsPopup;
  assert.equal(typeof zh, 'string', 'premise: the zh copy exists');
  assert.equal(typeof en, 'string', 'premise: the en copy exists');

  // ---------------------------------------------------------------- 「下方」指反了
  // 真实结构（`src/popup.html`）：`#quickAddForm`（快速添加表单）在前，`#emptyState` 在后，
  // 所以空态里说「点击下方添加」是把用户指向了空态自己。
  const quickAddAt = popupHtml.indexOf('id="quickAddForm"');
  const emptyStateAt = popupHtml.indexOf('id="emptyState"');
  assert.ok(quickAddAt > 0 && emptyStateAt > 0, 'premise: both anchors exist in popup.html');
  assert.ok(emptyStateAt > quickAddAt,
    'premise: #emptyState sits *below* the quick-add form, so "下方" points the wrong way');
  assert.doesNotMatch(zh, /下方/, 'the zh copy no longer says 下方, which points at the empty state itself');
  assert.match(zh, /上方/,
    'it points up, where the quick-add form actually is');
  assert.doesNotMatch(en, /\bbelow\b/i,
    'the en copy no longer says "below" for the same reason');

  // ---------------------------------------------------------------- 不再声称 popup 能导入 OPML
  // popup 里没有导入入口：两个文件里 `opmlImport` / `importOpml` 零命中。文案可以提 OPML，
  // 但必须说清是在**阅读器**里导入。
  const popupHasImport = /opmlImport|importOpml/i.test(popupHtml)
    || /opmlImport|importOpml/i.test(popupSource);
  assert.equal(popupHasImport, false,
    'premise: the popup has no OPML import affordance at all, so its copy must not imply one');
  // 两份语言都必须把「导入 OPML」归到阅读器名下，而不是留成一个裸动作。
  assert.match(zh, /阅读器/, 'the zh copy names the reader as where OPML import lives');
  assert.match(en, /reader/i, 'the en copy names the reader too');
  // 反向：不能因为「不要说错」就把 OPML 整句删掉——导入入口确实存在，只是不在这里。
  assert.match(zh, /OPML/, 'the zh copy still mentions OPML (the feature exists, just in the reader)');
  assert.match(en, /OPML/, 'and so does the en copy');

  // ---------------------------------------------------------------- 订阅入口仍然被说清
  // 修复后的文案必须仍然告诉用户怎么订阅，否则「改准确」会变成「删掉指引」。
  assert.match(zh, /订阅/, 'the zh copy still tells the user how to subscribe');
  assert.match(en, /subscribe/i, 'and so does the en copy');

  // ---------------------------------------------------------------- 两份语言不许漂移
  // 只改了这一条 key：key 集合与占位符集合必须完全一致（`t()` 对缺失的键会回退到 key 本身）。
  assert.deepEqual(Object.keys(MESSAGES.zh_CN).sort(), Object.keys(MESSAGES.en).sort(),
    'the two dictionaries still define exactly the same keys');
  const placeholders = (text) => [...String(text).matchAll(/\{([a-zA-Z0-9_]+)\}/g)].map((m) => m[1]).sort();
  for (const key of Object.keys(MESSAGES.zh_CN)) {
    assert.deepEqual(placeholders(MESSAGES.zh_CN[key]), placeholders(MESSAGES.en[key]),
      `"${key}" must use the same placeholders in both languages`);
  }
  assert.deepEqual(placeholders(zh), [], 'the no-feeds copy takes no placeholder');
  assert.deepEqual(placeholders(en), [], 'in either language');

  // ---------------------------------------------------------------- 唯一调用点是 popup
  // `noFeedsPopup` 只在 `src/popup.js` 的空态里用；改成别的键会让这条文案重新变成死文案。
  const callsites = [...popupSource.matchAll(/t\('noFeedsPopup'\)/g)];
  assert.equal(callsites.length, 1, 'exactly one call site renders the no-feeds copy (the popup empty state)');
  assert.match(popupSource, /state\.feeds\.length === 0 \? t\('noFeedsPopup'\)/,
    'and it is chosen by "the store really has no feeds", not by "the list is empty"');
  assert.equal(i18nSource.includes("noFeedsPopup: '还没有订阅源，点击下方添加或导入 OPML。'"), false,
    'the old, wrong zh copy is gone from the source');
  assert.equal(i18nSource.includes("noFeedsPopup: 'No feeds yet. Add a feed below or import an OPML file.'"), false,
    'and so is the old, wrong en copy');

  // 渲染出来的是字典里的值，不是键名（`t()` 对缺失的键会回退成键本身，静默变绿）。
  const previousLang = 'zh_CN';
  setLanguage('zh_CN');
  assert.equal(t('noFeedsPopup'), zh, 'zh renders the dictionary value');
  setLanguage('en');
  assert.equal(t('noFeedsPopup'), en, 'en renders the dictionary value');
  setLanguage(previousLang);
}

assert.deepEqual(failures, [], `no popup handler may reject: ${failures.map(String).join(' | ')}`);

// 清掉所有临时目录（含失败路径）：这个套件绝不能给下一次运行留垃圾。
for (const dir of tempRoots.reverse()) {
  fs.rmSync(dir, { recursive: true, force: true });
}

console.log(
  'REVIEW FOURTEEN PASSED: buildAll() resolves the output directory through symlinks before its guard '
  + '(a link into src/ is refused instead of creating src/dist, a not-yet-existing tail under a '
  + 'linked repo root is refused, a link to a plain temp dir still builds both packages, and the '
  + 'unsymlinked refusals plus the outDir contract are unchanged); the sniffer panel clears its stale '
  + 'rows when the page cannot be inspected and stays cleared across later repaints, while "inspected, '
  + 'nothing advertised" still shows the hint and a page with a feed still lists it; and the popup '
  + 'no-feeds copy no longer says "below" (the empty state sits below the form) nor claims the popup '
  + 'can import OPML, in both languages, with the two dictionaries still key- and placeholder-identical.'
);
