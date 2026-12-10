/**
 * 第十五轮 · 样式表与打包卫生（本轮由主审直接负责的域）
 *
 * 1. `.app-shell` 的 `overflow` 两值顺序写反了。
 * 2. 两份深色调色板之外，`reader.css` 自己的三条深色覆盖也要成对。
 * 3. 构建产物与仓库 `dist/` 的契约。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const readerCss = fs.readFileSync(path.join(ROOT, 'src/reader.css'), 'utf8');
const strip = (source) => source.replace(/\/\*[\s\S]*?\*\//g, '');

/* ==================================================================== 1. .app-shell 的溢出轴 ====
 *
 * `overflow` 的两值语法是 `<overflow-x> <overflow-y>`，所以 `overflow: hidden auto` 是
 * **横向裁掉、纵向滚动**。`reader.css` 里那行下面挂着的注释写的是「a horizontal scrollbar is
 * the honest fallback when the window is narrower than the panes allow」——它要的是横向滚动条，
 * 声明给出的却是横向裁剪。第八轮写下这行时把两个值写反了，于是一条声称修好了「被挤扁的布局
 * 无法恢复」的改动，恰恰复现了那个状态。
 *
 * 具体的窗口区间：基础模板把三栏钉死在 260 + 10 + 340 + 10 + 360 = 980px（`minmax(360px, 1fr)`
 * 的下限是硬承诺），所以在 `applyColumnWidths()` 跑 `fitColumnsToViewport()` 之前，窗口比 980px
 * 窄就会横向溢出；≤900px 由流式模板接管，>980px 不溢出，于是被裁掉的区间是 **901–979px**。
 * `html, body` 也是 `overflow: hidden`，所以横向滚动条只能由 `.app-shell` 自己提供。
 */
{
  // Comments first: a `/* … overflow: hidden … */` inside the block would otherwise be read as the
  // declaration (the reason this rule exists is written right there).
  const shell = strip(readerCss).match(/\.app-shell\s*\{([\s\S]*?)\n\}/);
  assert.ok(shell, 'premise: .app-shell block exists');
  const body = shell[1];
  const declaration = body.match(/overflow:\s*([^;]+);/);
  assert.ok(declaration, 'premise: .app-shell declares overflow');

  const parts = declaration[1].trim().split(/\s+/);
  assert.ok(
    parts.length === 2,
    `the declaration must name both axes explicitly, so the order is checkable (got ${JSON.stringify(declaration[1].trim())})`
  );
  const [x, y] = parts;
  assert.equal(
    x,
    'auto',
    'the horizontal axis must scroll: `overflow: <x> <y>`, and a hidden x crops the reading pane '
    + 'with no scrollbar in the 901–979px band'
  );
  assert.equal(
    y,
    'hidden',
    'the vertical axis stays hidden: the shell is exactly 100vh, so a vertical scrollbar would '
    + 'only ever be a second, empty track'
  );

  // The band this protects, recomputed from the declaration rather than hard-coded: the three
  // pane minima plus the two divider tracks are all hard commitments.
  const template = body.match(/grid-template-columns:\s*([^;]+);/);
  assert.ok(template, 'premise: the base template exists');
  const sidebarW = Number(body.match(/--sidebar-w:\s*(\d+)px/)[1]);
  const listW = Number(body.match(/--list-w:\s*(\d+)px/)[1]);
  const dividers = [...template[1].matchAll(/(?:^|\s)(\d+)px(?=\s)/g)].map((m) => Number(m[1]));
  const readingFloor = Number(template[1].match(/minmax\((\d+)px/)[1]);
  const committed = sidebarW + listW + dividers.reduce((a, b) => a + b, 0) + readingFloor;
  assert.equal(
    dividers.length,
    2,
    `the base template must still have two divider tracks (got ${JSON.stringify(dividers)})`
  );
  assert.ok(
    committed > 900,
    `the committed width (${committed}px) must exceed the ≤900px fluid breakpoint, otherwise the `
    + 'band this rule protects does not exist and the assertion is vacuous'
  );

  // `html, body` cannot rescue a hidden x on the shell, which is why the shell itself must scroll.
  const htmlBody = strip(readerCss).match(/html,\s*body\s*\{([\s\S]*?)\n\}/);
  assert.ok(htmlBody, 'premise: html, body block exists');
  assert.match(
    htmlBody[1],
    /overflow:\s*hidden\s*;/,
    'premise: the document itself clips, so .app-shell is the only element that can offer the scrollbar'
  );
}

/* ================================================= 2. reader.css 自己的深色覆盖必须成对 ====
 *
 * `tests/extension.test.mjs` 36b 比对的是 `styles/theme.css` 里两份调色板。`reader.css` 里还有
 * 三条**同形**的覆盖（`.feed-error-dot.is-persistent` / `.card-rule-chip` / `.source-pill:hover`），
 * 它们同样写成「显式 `data-theme="dark"` 一份 + `@media (prefers-color-scheme: dark)` 一份」，
 * 却没有任何测试比对。漂移的后果与调色板完全一样：用户显式选深色与跟随系统深色会得到两种颜色。
 */
{
  const strip = (source) => source.replace(/\/\*[\s\S]*?\*\//g, '');
  const body = strip(readerCss);

  const explicit = new Map();
  for (const m of body.matchAll(/:root\[data-theme="dark"\]\s*([^{]*)\{([\s\S]*?)\n\s*\}/g)) {
    explicit.set(m[1].trim(), m[2].replace(/\s+/g, ' ').trim());
  }
  const media = new Map();
  for (const m of body.matchAll(
    /@media\s*\(prefers-color-scheme:\s*dark\)\s*\{\s*:root:not\(\[data-theme="light"\]\)\s*([^{]*)\{([\s\S]*?)\n\s*\}/g
  )) {
    media.set(m[1].trim(), m[2].replace(/\s+/g, ' ').trim());
  }

  assert.ok(explicit.size > 0, 'premise: reader.css carries explicit dark overrides');
  assert.deepEqual(
    [...media.keys()].sort(),
    [...explicit.keys()].sort(),
    'every explicit dark override in reader.css needs a prefers-color-scheme twin, and vice versa'
  );
  for (const [selector, decls] of explicit) {
    assert.equal(
      media.get(selector),
      decls,
      `\`${selector}\` differs between the explicit dark theme and the system-dark fallback`
    );
  }

  // The twin has to actually be reachable: the media query must scope to the same
  // `:root:not([data-theme="light"])` the palette uses, or an explicit *light* choice would be
  // repainted by the system-dark copy.
  const mediaBlock = body.slice(body.indexOf('@media (prefers-color-scheme: dark)'));
  for (const m of mediaBlock.matchAll(/@media\s*\(prefers-color-scheme:\s*dark\)\s*\{\s*([^{]+)\{/g)) {
    assert.match(
      m[1],
      /:root:not\(\[data-theme="light"\]\)/,
      'the system-dark override must not apply when the user explicitly chose light'
    );
  }
}

/* ============================================================ 3. 清单里的 CSP 两侧一致 ====
 *
 * 两个清单都带显式 CSP（第十一轮加的），它们是逐字相同的硬编码副本。`npm test` 已经断言
 * 「两个清单不能漂移」，这里补的是那条断言没覆盖的方向：CSP 的**指令集合**本身要等于仓库
 * 声明的那一句，少一条 `base-uri` 就是一次静默的策略降级。
 */
{
  const expected = "script-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'";
  for (const file of ['manifests/chromium.json', 'manifests/firefox.json']) {
    const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, file), 'utf8'));
    assert.equal(
      manifest.content_security_policy?.extension_pages,
      expected,
      `${file} must carry the full extension-page CSP`
    );
  }
}

console.log('REVIEW FIFTEEN CSS PASSED: the app-shell overflow axes are ordered as documented (the '
  + '901–979px band gets its horizontal scrollbar instead of being cropped), every explicit dark '
  + 'override in reader.css has a byte-identical prefers-color-scheme twin that an explicit light '
  + 'choice cannot be repainted by, and both manifests still carry the complete extension-page CSP.');
