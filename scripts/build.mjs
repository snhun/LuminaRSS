#!/usr/bin/env node
/**
 * Zero-dependency cross-browser build & packaging script (pure Node.js + node:zlib).
 * Works identically on Linux, macOS, Windows, and GitHub Actions without external CLI tools.
 *
 * Usage:
 *   node scripts/build.mjs                  # builds the package.json version
 *   node scripts/build.mjs --version 1.2.3  # builds v1.2.3
 *
 * Tests import buildAll(version, outDir) and build into a temp dir, so a test run never
 * deletes or races the <repo>/dist an unrelated build is writing.
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const SRC_DIR = path.join(ROOT, 'src');

/** Printed by `--help`; also the text a mistyped flag points at. */
const USAGE_TEXT = `Usage: node scripts/build.mjs [--version <1.2.3>]

  --version <v>   build v<v> instead of the version in package.json
  -h, --help      show this message
`;
const MANIFESTS_DIR = path.join(ROOT, 'manifests');
const DIST_DIR = path.join(ROOT, 'dist');

/**
 * The version declared by `package.json`.
 *
 * `package.json`, both manifests and the CLI default are four copies of one number; making this
 * one the source means a bump cannot leave a stale default behind. Read lazily so importing this
 * module (the tests do) never depends on the file being present.
 */
function packageVersion() {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
    if (typeof pkg.version === 'string' && /^\d+\.\d+\.\d+(?:\.\d+)?$/.test(pkg.version.trim())) {
      return pkg.version.trim();
    }
  } catch (_) {
    // Reported below as "no valid version"; a build must not invent one.
  }
  // Fail loudly instead of defaulting.
  //
  // This used to return the historical `'1.0.0'`. A merge-mangled or hand-edited `version` then
  // produced a publishable package whose `manifest.version` was 1.0.0 with exit code 0 and no
  // diagnostic at all — the exact silent-wrong-number failure the surrounding comment says was
  // fixed (it was fixed only for the *flag*, the fallback survived). `1.0.0` is also the release
  // workflow's pre-filled default, so both silent paths converged on the same wrong number.
  throw new Error(
    'package.json has no valid numeric "version" (expected 1.2.3). Fix it, or pass --version explicitly.'
  );
}

// Standard IEEE 802.3 CRC-32 table
const CRC_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let k = 0; k < 8; k++) {
    c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  }
  CRC_TABLE[i] = c >>> 0;
}

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function collectFiles(dir, baseDir = dir) {
  const entries = [];
  for (const name of fs.readdirSync(dir).sort()) {
    if (name.startsWith('.')) continue; // editor/OS droppings (.DS_Store, .swp, ...)
    const full = path.join(dir, name);
    // `lstatSync`, not `statSync`: `cpSync` copies a symlink *as a symlink* (dereference is off
    // by default), while `statSync` follows it. A link planted in `src/` therefore shipped its
    // target's contents into the published ZIP under an in-package name — a file that is not
    // part of the package at all — and a *directory* link recursed until the OS raised ELOOP,
    // failing the build with a raw error. The packaged file list must be exactly the regular
    // files under `src/`, so anything else is refused by name.
    const stat = fs.lstatSync(full);
    if (stat.isSymbolicLink()) {
      throw new Error(
        `refusing to package the symlink "${path.relative(ROOT, full)}": the build only ships regular files from src/`
      );
    }
    if (stat.isDirectory()) {
      entries.push(...collectFiles(full, baseDir));
    } else if (stat.isFile()) {
      const rel = path.relative(baseDir, full).split(path.sep).join('/');
      entries.push({ full, rel });
    }
  }
  return entries;
}

/**
 * Pure Node.js ZIP archive writer (auto store/deflate, UTF-8 filenames).
 */
function zipDirectory(sourceDir, outZipPath) {
  const files = collectFiles(sourceDir);
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const { full, rel } of files) {
    const nameBuf = Buffer.from(rel, 'utf8');
    const raw = fs.readFileSync(full);
    const deflated = zlib.deflateRawSync(raw, { level: 9 });
    // Use STORE (method 0) if deflate does not reduce size (e.g. PNG icons)
    const useDeflate = deflated.length < raw.length;
    const method = useDeflate ? 8 : 0;
    const data = useDeflate ? deflated : raw;
    const checksum = crc32(raw);

    // Local file header (30 bytes + filename)
    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);     // signature
    lfh.writeUInt16LE(20, 4);             // version needed
    lfh.writeUInt16LE(0x0800, 6);         // UTF-8 flag
    lfh.writeUInt16LE(method, 8);         // compression: deflate or store
    lfh.writeUInt16LE(0, 10);             // mod time
    lfh.writeUInt16LE(0x5421, 12);        // mod date (deterministic)
    lfh.writeUInt32LE(checksum, 14);
    lfh.writeUInt32LE(data.length, 18);
    lfh.writeUInt32LE(raw.length, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    lfh.writeUInt16LE(0, 28);             // extra len

    localParts.push(lfh, nameBuf, data);

    // Central directory header (46 bytes + filename)
    const cdh = Buffer.alloc(46);
    cdh.writeUInt32LE(0x02014b50, 0);     // signature
    cdh.writeUInt16LE(20, 4);             // version made by
    cdh.writeUInt16LE(20, 6);             // version needed
    cdh.writeUInt16LE(0x0800, 8);         // UTF-8 flag
    cdh.writeUInt16LE(method, 10);        // compression: deflate or store
    cdh.writeUInt16LE(0, 12);             // mod time
    cdh.writeUInt16LE(0x5421, 14);        // mod date
    cdh.writeUInt32LE(checksum, 16);
    cdh.writeUInt32LE(data.length, 20);
    cdh.writeUInt32LE(raw.length, 24);
    cdh.writeUInt16LE(nameBuf.length, 28);
    cdh.writeUInt16LE(0, 30);             // extra len
    cdh.writeUInt16LE(0, 32);             // comment len
    cdh.writeUInt16LE(0, 34);             // disk start
    cdh.writeUInt16LE(0, 36);             // internal attrs
    cdh.writeUInt32LE(0, 38);             // external attrs
    cdh.writeUInt32LE(offset, 42);        // local header offset

    centralParts.push(cdh, nameBuf);
    offset += lfh.length + nameBuf.length + data.length;
  }

  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);      // signature
  eocd.writeUInt16LE(0, 4);               // disk number
  eocd.writeUInt16LE(0, 6);               // central dir disk
  eocd.writeUInt16LE(files.length, 8);    // entries on disk
  eocd.writeUInt16LE(files.length, 10);   // total entries
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);              // comment len

  fs.writeFileSync(outZipPath, Buffer.concat([...localParts, centralBuf, eocd]));
}

/**
 * Collect every file path a manifest points at (icons, popup, background entry,
 * default locale). `__MSG_*` placeholders are not paths, so they are ignored.
 */
function collectManifestRefs(manifest) {
  const refs = new Set();
  const add = (value) => {
    if (typeof value === 'string' && value && !value.startsWith('__MSG_')) refs.add(value);
  };
  const addIconMap = (value) => {
    if (typeof value === 'string') {
      add(value);
    } else if (value && typeof value === 'object') {
      for (const icon of Object.values(value)) add(icon);
    }
  };

  addIconMap(manifest.icons);
  if (manifest.action) {
    add(manifest.action.default_popup);
    addIconMap(manifest.action.default_icon);
  }
  if (manifest.background) {
    add(manifest.background.service_worker);
    add(manifest.background.page);
    if (Array.isArray(manifest.background.scripts)) {
      for (const script of manifest.background.scripts) add(script);
    }
  }
  if (manifest.default_locale) add(`_locales/${manifest.default_locale}/messages.json`);
  return [...refs];
}

// ---------------------------------------------------------------- manifest / i18n checks

const MSG_PLACEHOLDER = /__MSG_([A-Za-z0-9_]+)__/g;

function collectPlaceholders(value, found) {
  if (typeof value === 'string') {
    for (const match of value.matchAll(MSG_PLACEHOLDER)) found.add(match[1]);
  } else if (Array.isArray(value)) {
    for (const item of value) collectPlaceholders(item, found);
  } else if (value && typeof value === 'object') {
    for (const item of Object.values(value)) collectPlaceholders(item, found);
  }
  return found;
}

/** A key only resolves when the dictionary entry carries a string `message`. */
function hasMessage(messages, key) {
  const entry = messages[key];
  return Boolean(entry) && typeof entry.message === 'string';
}

/**
 * Parse every packaged `_locales/<locale>/messages.json`. Chrome aborts loading the whole
 * package when one of them is not valid JSON (it does not quietly fall back), and a
 * malformed file is invisible to `fs.existsSync` checks elsewhere, so it gets parsed here.
 */
function readLocaleDictionaries(outDir) {
  const localesDir = path.join(outDir, '_locales');
  const dictionaries = new Map();
  if (!fs.existsSync(localesDir)) return dictionaries;
  for (const locale of fs.readdirSync(localesDir).sort()) {
    const messagesPath = path.join(localesDir, locale, 'messages.json');
    if (!fs.statSync(path.join(localesDir, locale)).isDirectory() || !fs.existsSync(messagesPath)) continue;
    let parsed;
    try {
      parsed = JSON.parse(fs.readFileSync(messagesPath, 'utf8'));
    } catch (err) {
      throw new Error(`_locales/${locale}/messages.json is not valid JSON: ${err.message}`);
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error(`_locales/${locale}/messages.json must be a JSON object of message keys`);
    }
    dictionaries.set(locale, parsed);
  }
  return dictionaries;
}

/**
 * Fail the build when a manifest points at a file that is not in the package, or when one of
 * its `__MSG_key__` placeholders cannot be resolved. Shipping a bundle with a missing icon,
 * background entry or message key is silently broken in the browser (Chrome refuses to load
 * such a package at all), so this is cheaper to catch here than after publishing.
 */
export function validateManifest(manifest, outDir) {
  const missing = collectManifestRefs(manifest).filter((rel) => !fs.existsSync(path.join(outDir, rel)));
  if (missing.length > 0) {
    throw new Error(`manifest references missing file(s): ${missing.join(', ')}`);
  }

  const placeholders = collectPlaceholders(manifest, new Set());
  if (placeholders.size === 0) return true;
  if (!manifest.default_locale) {
    // Placeholders are only expanded through default_locale, so without one every key is dead.
    throw new Error(
      `manifest uses __MSG_ placeholder(s) ${[...placeholders].join(', ')} but declares no default_locale`
    );
  }

  const dictionaries = readLocaleDictionaries(outDir);
  const defaultMessages = dictionaries.get(manifest.default_locale);
  if (!defaultMessages) {
    // collectManifestRefs() already requires the file to exist, so this is a locale dir
    // without a messages.json: nothing can resolve, which is the same failure.
    throw new Error(
      `_locales/${manifest.default_locale}/messages.json is missing, so __MSG_ placeholders cannot resolve`
    );
  }
  const unresolved = [...placeholders].filter((key) => !hasMessage(defaultMessages, key));
  if (unresolved.length > 0) {
    throw new Error(
      `manifest uses __MSG_ key(s) missing from _locales/${manifest.default_locale}/messages.json: ${unresolved.join(', ')}`
    );
  }

  // A key that exists in one locale but not another only costs a fallback for the locales
  // that lack it — Chrome still loads the package, so this stays a warning, not a failure.
  const allKeys = new Set();
  for (const messages of dictionaries.values()) for (const key of Object.keys(messages)) allKeys.add(key);
  const drift = [];
  for (const key of allKeys) {
    const missingIn = [...dictionaries.keys()].filter((locale) => !hasMessage(dictionaries.get(locale), key));
    if (missingIn.length > 0) drift.push(`"${key}" missing in ${missingIn.join(', ')}`);
  }
  if (drift.length > 0) {
    console.warn(`warn: locale drift in _locales (fallback is ${manifest.default_locale}): ${drift.join('; ')}`);
  }
  return true;
}

// ---------------------------------------------------------------- asset reference checks

// Attribute references in all three HTML spellings: double-quoted, single-quoted and unquoted
// (`<script src=nope.js>` is valid HTML and was never checked at all).
//
// The boundary is `(?:^|\s)`, not `\b`: `\b` matches after a `-`, so `data-src="placeholder.json"`
// — a runtime placeholder, not a packaged file — was validated as an asset and failed the build.
// `xlink:href` is excluded by the same boundary, which is what we want for `<use href="#id">`.
const HTML_ASSET_ATTR = /(?:^|\s)(?:src|href)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g;
// `url(...)` in all three CSS forms, plus the bare `@import "…"` form that has no url().
const CSS_URL_REF = /\burl\(\s*(?:"([^"]*)"|'([^']*)'|([^)\s"']*))\s*\)/g;
const CSS_IMPORT_REF = /@import\s+(?:url\(\s*)?(?:"([^"]*)"|'([^']*)')/g;

/**
 * Point a reference at the file the browser would load. Returning null means "not a local
 * path" and is skipped: anchors, data:/http(s):/moz-extension: URLs, and CSS functions such
 * as `url(var(--x))` that only resolve at paint time.
 */
function resolveLocalRef(rootDir, baseDir, ref) {
  const clean = ref.trim().split(/[?#]/)[0];
  if (!clean) return null;
  if (/^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(clean)) return null;
  if (/[(){}]/.test(clean)) return null;
  // A leading `/` is the package root in an extension page, not the filesystem root.
  return clean.startsWith('/') ? path.join(rootDir, clean) : path.resolve(baseDir, clean);
}

/**
 * Fail the build when a packaged page or stylesheet references a local asset that is not in
 * the package. Only top-level, double-quoted `src`/`href` were checked before, so a page in
 * a subdirectory (or `src='…'`, or a CSS `url()`) could reference a file that never shipped.
 */
export function validateHtmlAssets(dir) {
  const problems = [];
  const reported = new Set();

  const check = (relFile, baseDir, rawRef) => {
    const ref = (rawRef || '').trim();
    if (!ref || ref.startsWith('#')) return;
    const target = resolveLocalRef(dir, baseDir, ref);
    if (!target) return;
    // A reference that resolves *outside* the package is just as broken as a missing one: the
    // file exists on the build machine, so `existsSync` alone accepted `../../lib/x.js` — which
    // the browser can never load from inside the extension.
    const inside = path.relative(dir, target);
    const escapes = !inside || inside.startsWith('..') || path.isAbsolute(inside);
    if (!escapes && fs.existsSync(target)) return;
    const problem = `${relFile} -> ${ref}`;
    if (reported.has(problem)) return;
    reported.add(problem);
    problems.push(problem);
  };

  for (const { full, rel } of collectFiles(dir)) {
    if (rel.endsWith('.html')) {
      const html = fs.readFileSync(full, 'utf8');
      for (const match of html.matchAll(HTML_ASSET_ATTR)) {
        check(rel, path.dirname(full), match[1] ?? match[2] ?? match[3]);
      }
    } else if (rel.endsWith('.css')) {
      const css = fs.readFileSync(full, 'utf8');
      for (const match of css.matchAll(CSS_URL_REF)) check(rel, path.dirname(full), match[1] ?? match[2] ?? match[3]);
      for (const match of css.matchAll(CSS_IMPORT_REF)) check(rel, path.dirname(full), match[1] ?? match[2]);
    }
  }
  if (problems.length > 0) {
    throw new Error(`HTML/CSS references missing asset(s): ${problems.join(', ')}`);
  }
  return true;
}

/**
 * Every shape of module reference: `import x from '…'`, `export … from '…'`, the side-effect
 * `import '…'` and the dynamic `import('…')`. All of them fail identically at runtime when
 * the target is not in the package (a blank page, or a rejected promise nobody handles), and
 * matching only `… from '…'` let the last two through.
 */
const MODULE_IMPORT_PATTERNS = [
  /(?:\bimport|\bexport)\b[^'"]*\bfrom\s*['"](\.{1,2}\/[^'"]+)['"]/g,
  /\bimport\s*['"](\.{1,2}\/[^'"]+)['"]/g,
  /\bimport\s*\(\s*['"](\.{1,2}\/[^'"]+)['"]\s*\)/g,
  // Root-relative specifiers (`/lib/x.js`) are valid in an extension page: they resolve against
  // the package root. They were not checked at all, so a page could import a file that never
  // shipped and only fail at runtime.
  /(?:\bimport|\bexport)\b[^'"]*\bfrom\s*['"](\/[^'"]+)['"]/g,
  /\bimport\s*['"](\/[^'"]+)['"]/g,
  /\bimport\s*\(\s*['"](\/[^'"]+)['"]\s*\)/g,
];

/**
 * Fail the build when a packaged module imports a relative file that is not in the package.
 */
export function validateModuleImports(dir) {
  const problems = new Set();
  for (const { full, rel } of collectFiles(dir)) {
    if (!rel.endsWith('.js') && !rel.endsWith('.mjs')) continue;
    const code = fs.readFileSync(full, 'utf8');
    for (const pattern of MODULE_IMPORT_PATTERNS) {
      for (const match of code.matchAll(pattern)) {
        // A leading `/` is the package root, exactly as it is in `resolveLocalRef`.
        const target = match[1].startsWith('/')
          ? path.join(dir, match[1])
          : path.resolve(path.dirname(full), match[1]);
        const inside = path.relative(dir, target);
        // An import that resolves outside the package is unreachable in the browser even when
        // the file happens to exist on the build machine.
        const escapes = !inside || inside.startsWith('..') || path.isAbsolute(inside);
        if (escapes || !fs.existsSync(target)) problems.add(`${rel} -> ${match[1]}`);
      }
    }
  }
  if (problems.size > 0) {
    throw new Error(`module imports missing file(s): ${[...problems].join(', ')}`);
  }
  return true;
}

/**
 * Chrome requires each dotted part of the extension version to be a plain decimal 0-65535
 * with no leading zeros. `70000.0.0` and `01.2.3` used to be accepted here and only failed
 * at install time, after the ZIP had already been published.
 */
export function parseVersionArg(argv) {
  // Default to the version the repository already declares.
  //
  // This was a hardcoded `'1.0.0'`. Bumping `package.json` (and the manifests) and running
  // `npm run build` then produced zips named `…-v1.0.0.zip` whose `manifest.version` was
  // `1.0.0` — a release candidate stamped with the previous number, and no test caught it
  // because every suite passes an explicit version to `buildAll()`.
  //
  // Read *after* the flags, and only when no `--version` was given: `packageVersion()` now
  // throws on a corrupt `package.json`, and an explicit `--version 2.0.0` has to keep working
  // even then (that is the documented escape hatch in its error message).
  let version = '';
  let sawVersionFlag = false;
  for (let i = 0; i < argv.length; i++) {
    // `--version ''` is a value the user did pass, so it goes through validation (and fails).
    // A bare trailing `--version` has no value at all: it used to fall through to the unknown-flag
    // branch below and report `Unknown option "--version"`, which points at the wrong problem.
    if (argv[i] === '--version') {
      if (i + 1 >= argv.length) {
        throw new Error('--version needs a value, e.g. --version 1.2.3 (or --version=1.2.3)');
      }
      version = argv[i + 1].trim().replace(/^v/i, '');
      sawVersionFlag = true;
      i += 1;
      continue;
    }
    if (argv[i].startsWith('--version=')) {
      version = argv[i].slice('--version='.length).trim().replace(/^v/i, '');
      sawVersionFlag = true;
      continue;
    }
    // A positional argument is not a version. `npm run build -- 1.1.0` used to be silently
    // ignored, which looked exactly like a successful build of the wrong version.
    if (!argv[i].startsWith('-')) {
      throw new Error(
        `Unexpected argument "${argv[i]}". Pass the version as --version ${argv[i]} (or --version=${argv[i]}).`
      );
    }
    // An unknown flag is a typo, and a typo must not build.
    //
    // `--help` used to run a full build (exit 0) and `--version 1.2.3 9.9.9` silently dropped the
    // trailing argument because the loop `break`ed after consuming the flag — the same
    // "looks like a successful build of the wrong version" failure the positional check above
    // exists to prevent, just one position further along.
    if (argv[i] !== '--help' && argv[i] !== '-h') {
      throw new Error(`Unknown option "${argv[i]}". Usage: node scripts/build.mjs [--version <1.2.3>]`);
    }
    if (argv[i] === '--help' || argv[i] === '-h') {
      return USAGE_TEXT;
    }
  }
  if (!sawVersionFlag) version = packageVersion();
  version = version.trim().replace(/^v/i, '');
  const parts = version.split('.');
  if (parts.length < 3 || parts.length > 4) {
    throw new Error(`Invalid extension version "${version}". Expected 3 or 4 dot-separated numbers like 1.0.0`);
  }
  for (const part of parts) {
    if (!/^\d+$/.test(part)) {
      throw new Error(
        `Invalid extension version "${version}": part "${part}" is not a number. Expected 3 or 4 dot-separated numbers like 1.1.0`
      );
    }
    if (part.length > 1 && part.startsWith('0')) {
      throw new Error(
        `Invalid extension version "${version}": part "${part}" has a leading zero, which Chrome rejects (write ${Number(part)})`
      );
    }
    if (Number(part) > 65535) {
      throw new Error(
        `Invalid extension version "${version}": part "${part}" is above 65535, the largest number Chrome accepts in a version part`
      );
    }
  }
  return version;
}

export function buildAll(version = packageVersion(), outDir = DIST_DIR) {
  const outRoot = path.resolve(outDir);
  // 下面所有防护都在比**字面路径**，而字面路径可以被软链骗过去：`outRoot` 写成
  // `…/tmp/symtest/link/dist`（`link` → 仓库的 `src/`）时，三个谓词看到的都是 `/tmp/...`，
  // 于是 `coversProtected=false`、`insideSource=false`、`isFilesystemRoot=false` —— 三道门
  // 全放行，`rmSync` + `cpSync` 真正落到 `…/LuminaRSS/src/dist`（实测 `src/dist` 被建出来，
  // 随后 ENAMETOOLONG 才炸；对照组写 `…/src/dist` 则被当场拒绝）。这正是这条防护自己声称
  // 要挡的「删掉源码树」。所以先把路径归一化到真实落点，再拿它去算三个谓词。
  //
  // 归一化从**父目录**开始递归：`realpathSync(outRoot)` 会穿过 outRoot 自己的软链，把「输出
  // 目录本身是软链」那一格也一起放过——那一格已经由下面的 `lstatSync` 拒绝，必须保持原样。
  // 父目录不存在是正常情况（新建），一路向上找到最深的**已存在**祖先再拼回不存在的尾巴：
  // 只对 `dirname(outRoot)` 做一次 realpath 会漏掉「中间目录还不存在」那一格（`link` → 仓库根，
  // 输出写 `link/src/newdir/dist`：`newdir` 不存在 → realpathSync 抛 → catch 退回字面值 →
  // 字面路径不在 `src/` 下 → 三道门全放行，而 `cpSync` 会在 `<repo>/src/newdir/dist` 里建出
  // 东西）。实测：`link/src/dist` 两种写法都能拒，`link/src/newdir/dist` 只有逐级上溯能拒。
  // 全部祖先都不存在（含根）时退回字面值，行为与旧代码一致。
  const realOut = (() => {
    let probe = path.dirname(outRoot);
    const tail = [path.basename(outRoot)];
    for (;;) {
      try {
        return path.join(fs.realpathSync(probe), ...tail);
      } catch (_) {
        const parent = path.dirname(probe);
        if (parent === probe) return outRoot;
        tail.unshift(path.basename(probe));
        probe = parent;
      }
    }
  })();
  // The target dir is wiped before every build, and it is caller-supplied — so it must be
  // refused when it *is*, or *contains*, anything the build reads from.
  //
  // Checking only `outRoot === ROOT` was not enough: `buildAll(v, '<repo>/src')` deleted `src/`
  // and then failed with "Cannot copy … to a subdirectory of self", leaving an empty source
  // tree; `buildAll(v, '<parent of the checkout>')` deleted the whole checkout including `.git`.
  // A mistyped temp path in a test, or a future `--out` flag, is all it takes.
  const protectedDirs = [
    ROOT,
    SRC_DIR,
    MANIFESTS_DIR,
    path.join(ROOT, 'scripts'),
    path.join(ROOT, 'tests'),
    path.join(ROOT, '.git'),
    path.join(ROOT, '.github'),
  ];
  const coversProtected = protectedDirs.some(
    (dir) => realOut === dir || dir.startsWith(realOut + path.sep)
  );
  // Two holes the predicate above leaves, both reachable from a mistyped path:
  //
  //  - A filesystem root never matches, because `outRoot + path.sep` turns '/' into '//'.
  //  - An output dir *inside* the source tree (`<repo>/src/dist`) is not "a dir the build reads
  //    from", so it passed — and then `cpSync(SRC_DIR, …)` copied the source into its own
  //    subtree and threw ERR_FS_CP_EINVAL, leaving junk inside `src/` after `rmSync` had already
  //    deleted the target.
  const isFilesystemRoot = path.parse(realOut).root === realOut;
  const insideSource = realOut.startsWith(SRC_DIR + path.sep)
    || realOut.startsWith(MANIFESTS_DIR + path.sep)
    || realOut.startsWith(path.join(ROOT, 'scripts') + path.sep)
    || realOut.startsWith(path.join(ROOT, 'tests') + path.sep)
    || realOut.startsWith(path.join(ROOT, '.git') + path.sep)
    || realOut.startsWith(path.join(ROOT, '.github') + path.sep);
  if (coversProtected || isFilesystemRoot || insideSource) {
    throw new Error(
      `refusing to build into "${outRoot}": it is, or contains, part of the repository. Pass a dedicated output directory.`
    );
  }
  // Two more shapes the predicates above cannot see, both reachable from a mistyped path:
  //
  //  - A *file*. Every comparison above is against a directory, and `fs.rmSync` deletes a regular
  //    file as happily as a tree: `buildAll(v, '<repo>/README.md')` destroyed the file, then
  //    built over it and exited 0 — and with `package.json` the next build could not even read
  //    its version. A symlink is refused for the same reason: `rmSync` would unlink it, and a
  //    directory behind it is not ours to wipe.
  //  - Anything else sitting directly in the repository root (`node_modules/`,
  //    `web-ext-artifacts/`, a scratch directory). Only `dist/` is a build output.
  let targetStat = null;
  try {
    targetStat = fs.lstatSync(outRoot);
  } catch (_) {
    // Does not exist yet: that is the normal case.
  }
  if (targetStat && !targetStat.isDirectory()) {
    throw new Error(
      `refusing to build into "${outRoot}": it is a file, not a directory. Pass a dedicated output directory.`
    );
  }
  // 这一格用的是 `realOut`：`path.dirname()` 是纯字符串操作，`link/node_modules`（`link` →
  // 仓库根）的字面父目录是 `/tmp/...`，永远不等于 `ROOT`，于是「仓库根下只许 `dist/`」这道门
  // 对软链写法完全不生效——而它实际落点是 `<repo>/node_modules`，正好是这道门要挡的东西
  // （`rmSync` 会连 `node_modules` 一起删）。实测修复前 `link/node_modules` 放行、修复后拒绝，
  // 而字面写法 `<repo>/node_modules` 修复前后都拒绝；`link/dist` 仍是唯一被放行的例外。
  if (path.dirname(realOut) === ROOT && realOut !== DIST_DIR) {
    throw new Error(
      `refusing to build into "${outRoot}": inside the repository root only "${DIST_DIR}" may be wiped.`
    );
  }
  // Rebuild from scratch: a stale target dir would keep modules deleted from src/ and hide
  // exactly the dangling reference the validators below exist to catch.
  //
  // `rmSync`/`mkdirSync` 用 `outRoot` 而不是 `realOut`：两者指向同一处（realOut 只是把已存在
  // 的祖先换成真实路径，尾巴原样拼回），但 `outRoot` 是调用方给的那个名字，删它才是删调用方
  // 指定的东西；换成 realOut 会让「软链本身是输出目录」的语义变掉（那一格由上面的
  // `lstatSync` 拒绝，`rmSync` 走不到）。返回值里的 `outDir` 也保持 `outRoot`，现有断言
  // `build.outDir === path.resolve(TMP)` 依赖它。
  fs.rmSync(outRoot, { recursive: true, force: true });
  fs.mkdirSync(outRoot, { recursive: true });

  const targets = [
    { name: 'chromium', manifest: 'chromium.json' },
    { name: 'firefox', manifest: 'firefox.json' },
  ];

  const artifacts = [];
  for (const target of targets) {
    const targetDir = path.join(outRoot, target.name);
    fs.cpSync(SRC_DIR, targetDir, { recursive: true });

    const manifestPath = path.join(MANIFESTS_DIR, target.manifest);
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    manifest.version = version;
    fs.writeFileSync(path.join(targetDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');

    // Fail fast on dangling references instead of shipping a broken package.
    validateManifest(manifest, targetDir);
    validateHtmlAssets(targetDir);
    validateModuleImports(targetDir);

    const zipName = `lumina-rss-reader-${target.name}-v${version}.zip`;
    const zipPath = path.join(outRoot, zipName);
    zipDirectory(targetDir, zipPath);
    artifacts.push({ target: target.name, dir: targetDir, zipPath, zipName });
  }

  return { version, outDir: outRoot, artifacts };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const version = parseVersionArg(process.argv.slice(2));
  // `--help` answers with the usage text instead of building. It is a *string*, and a version
  // never contains a newline, so the two are unambiguous.
  if (version === USAGE_TEXT) {
    process.stdout.write(USAGE_TEXT);
  } else {
    const result = buildAll(version);
    console.log(`Built Lumina RSS Reader v${result.version}:`);
    for (const a of result.artifacts) {
      const sizeKb = (fs.statSync(a.zipPath).size / 1024).toFixed(1);
      console.log(`  - ${a.zipName} (${sizeKb} KB)`);
    }
  }
}
