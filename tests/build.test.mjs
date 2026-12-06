/**
 * Build / packaging tests.
 *
 * The build script is the last thing between a src/ change and a store submission, yet nothing
 * verified the archive it produces: corrupting the EOCD central-directory offset, a stored
 * CRC-32 or the UTF-8 filename flag all left the previous suite green. These tests read the ZIP
 * back the way an unpacking browser would (EOCD, central directory, every local header,
 * inflate, CRC) and pin each validator to the exact breakage it exists to catch: unresolvable
 * __MSG_ keys, invalid locale JSON, single-quoted or nested asset references, CSS url()/@import,
 * side-effect and dynamic module imports, and Chrome's version-number rules.
 *
 * Everything is built into a throwaway directory so the suite can never delete or race a
 * <repo>/dist that another build is writing.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import {
  buildAll,
  validateManifest,
  validateHtmlAssets,
  validateModuleImports,
  parseVersionArg,
} from '../scripts/build.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'lumina-build-'));

// Same IEEE 802.3 polynomial as the writer, duplicated on purpose: a CRC check that borrows the
// writer's own routine proves nothing when that routine is the thing that might be wrong.
const CRC_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  CRC_TABLE[i] = c >>> 0;
}
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/**
 * Independent ZIP reader. Locates the EOCD at EOF, walks the central directory to its exact end,
 * then validates every central entry against its local header: signature pair, matching name,
 * matching method/flags/CRC, bounded payload, and a payload that really inflates to the declared
 * size and CRC. Returns Map<name, { method, raw }>.
 */
function readZip(zipPath) {
  const buf = fs.readFileSync(zipPath);
  const label = path.basename(zipPath);
  const eocdOffset = buf.length - 22; // the writer never emits an archive comment
  assert.equal(buf.readUInt32LE(eocdOffset), 0x06054b50, `${label}: EOCD signature must sit at EOF`);
  assert.equal(buf.readUInt16LE(eocdOffset + 20), 0, `${label}: the archive has no comment, so EOCD ends the file`);
  const entryCount = buf.readUInt16LE(eocdOffset + 10);
  assert.equal(buf.readUInt16LE(eocdOffset + 8), entryCount, `${label}: single-disk entry counts agree`);
  const centralSize = buf.readUInt32LE(eocdOffset + 12);
  const centralOffset = buf.readUInt32LE(eocdOffset + 16);
  assert.equal(
    centralOffset + centralSize,
    eocdOffset,
    `${label}: the central directory must end exactly where the EOCD begins`
  );
  assert.ok(centralOffset > 0 && centralOffset < eocdOffset, `${label}: the central directory offset points inside the file`);

  const entries = new Map();
  const spans = [];
  let cursor = centralOffset;
  for (let i = 0; i < entryCount; i++) {
    assert.equal(buf.readUInt32LE(cursor), 0x02014b50, `${label}: central header #${i} signature`);
    const flags = buf.readUInt16LE(cursor + 8);
    const method = buf.readUInt16LE(cursor + 10);
    const crc = buf.readUInt32LE(cursor + 16);
    const compressedSize = buf.readUInt32LE(cursor + 20);
    const unpackedSize = buf.readUInt32LE(cursor + 24);
    const nameLen = buf.readUInt16LE(cursor + 28);
    const extraLen = buf.readUInt16LE(cursor + 30);
    const commentLen = buf.readUInt16LE(cursor + 32);
    const localOffset = buf.readUInt32LE(cursor + 42);
    const name = buf.subarray(cursor + 46, cursor + 46 + nameLen).toString('utf8');

    assert.equal(flags & 0x0800, 0x0800, `${label}: ${name} must carry the UTF-8 filename flag`);
    assert.ok(name.length > 0 && !name.startsWith('/') && !name.includes('\\'), `${label}: ${name} is a relative entry name`);
    assert.equal(entries.has(name), false, `${label}: ${name} appears once`);

    assert.ok(localOffset < centralOffset, `${label}: ${name} local header sits before the central directory`);
    assert.equal(buf.readUInt32LE(localOffset), 0x04034b50, `${label}: ${name} local header signature`);
    assert.equal(buf.readUInt16LE(localOffset + 6) & 0x0800, 0x0800, `${label}: ${name} local header repeats the UTF-8 flag`);
    assert.equal(buf.readUInt16LE(localOffset + 8), method, `${label}: ${name} compression method agrees`);
    const localNameLen = buf.readUInt16LE(localOffset + 26);
    const localExtraLen = buf.readUInt16LE(localOffset + 28);
    const localName = buf.subarray(localOffset + 30, localOffset + 30 + localNameLen).toString('utf8');
    assert.equal(localName, name, `${label}: ${name} local header repeats its own name`);
    assert.equal(buf.readUInt32LE(localOffset + 14), crc, `${label}: ${name} local CRC agrees with the central one`);

    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    assert.ok(dataStart <= centralOffset, `${label}: ${name} payload starts before the central directory`);
    assert.ok(method === 0 || method === 8, `${label}: ${name} uses STORE or DEFLATE, not method ${method}`);
    const payload = buf.subarray(dataStart, dataStart + compressedSize);
    assert.equal(payload.length, compressedSize, `${label}: ${name} payload is inside the file`);
    const raw = method === 8 ? zlib.inflateRawSync(payload) : Buffer.from(payload);
    assert.equal(raw.length, unpackedSize, `${label}: ${name} inflates to the declared size`);
    assert.equal(crc32(raw), crc, `${label}: ${name} CRC-32 matches the stored bytes`);

    spans.push([localOffset, dataStart + compressedSize]);
    entries.set(name, { method, raw });
    cursor += 46 + nameLen + extraLen + commentLen;
  }
  assert.equal(cursor, eocdOffset, `${label}: the central-directory walk lands exactly on the EOCD`);

  // Local headers are written back to back, so the entries must tile [0, centralOffset) with no
  // gap and no overlap: a shifted local-header offset cannot hide behind a self-consistent walk.
  spans.sort((a, b) => a[0] - b[0]);
  let expected = 0;
  for (const [start, end] of spans) {
    assert.equal(start, expected, `${label}: entry data is contiguous (no gap/overlap at byte ${expected})`);
    expected = end;
  }
  assert.equal(expected, centralOffset, `${label}: every byte before the central directory belongs to an entry`);
  return entries;
}

/** Relative POSIX paths of every file in a directory tree, sorted. */
function treeOf(dir) {
  const files = [];
  const walk = (current) => {
    for (const name of fs.readdirSync(current).sort()) {
      const full = path.join(current, name);
      if (fs.statSync(full).isDirectory()) walk(full);
      else files.push(path.relative(dir, full).split(path.sep).join('/'));
    }
  };
  walk(dir);
  return files.sort();
}

// Cleanup runs even when an assertion above fails: a failed build test must not leave a temp
// tree behind for the next run to trip over.
try {
  // ------------------------------------------------------------ 1. build into a temp dir
  const VERSION = '1.2.3';
  assert.throws(
    () => buildAll(VERSION, ROOT),
    /refusing to build into/,
    'buildAll() wipes its target directory, so it must never be pointed at the repo root'
  );
  // …and not at anything the build *reads* either. `outRoot === ROOT` alone let
  // `buildAll(v, '<repo>/src')` delete the source tree (and then fail with "Cannot copy … to a
  // subdirectory of self"), and `<parent of the checkout>` delete the checkout including `.git`.
  assert.throws(
    () => buildAll(VERSION, path.join(ROOT, 'src')),
    /refusing to build into/,
    'the source tree must survive a mistyped output directory'
  );
  assert.throws(
    () => buildAll(VERSION, path.dirname(ROOT)),
    /refusing to build into/,
    'an output directory that contains the checkout must be refused'
  );
  assert.ok(fs.existsSync(path.join(ROOT, 'src', 'background.js')), 'the source tree is still there');
  const build = buildAll(VERSION, TMP);
  assert.equal(build.artifacts.length, 2, 'both browser targets are built');
  assert.equal(build.outDir, path.resolve(TMP), 'buildAll() honours the requested target directory');
  for (const artifact of build.artifacts) {
    assert.ok(artifact.zipPath.startsWith(path.resolve(TMP) + path.sep), `${artifact.target}: the archive lands in the temp dir, not <repo>/dist`);
    assert.equal(artifact.zipPath, path.join(TMP, `lumina-rss-reader-${artifact.target}-v${VERSION}.zip`), `${artifact.target}: the archive name carries the version`);
  }

  // ------------------------------------------------------------ 2. ZIP contents are real
  for (const artifact of build.artifacts) {
    const zip = readZip(artifact.zipPath);
    const onDisk = treeOf(artifact.dir);
    assert.deepEqual([...zip.keys()].sort(), onDisk, `${artifact.target}: the archive holds exactly the packaged file tree`);

    for (const name of onDisk) {
      // Both directions matter: a correct CRC over the wrong bytes still ships a broken file.
      assert.equal(
        zip.get(name).raw.equals(fs.readFileSync(path.join(artifact.dir, name))),
        true,
        `${artifact.target}: ${name} round-trips byte for byte`
      );
    }

    const methods = new Set([...zip.values()].map((entry) => entry.method));
    assert.deepEqual([...methods].sort((a, b) => a - b), [0, 8], `${artifact.target}: incompressible assets are stored and text is deflated`);
    assert.equal(zip.get('icons/icon16.png').method, 0, `${artifact.target}: a PNG that deflate cannot shrink is stored, not inflated`);
    assert.equal(zip.get('background.js').method, 8, `${artifact.target}: the background module is deflated`);

    const packedManifest = JSON.parse(zip.get('manifest.json').raw.toString('utf8'));
    assert.equal(packedManifest.version, VERSION, `${artifact.target}: the packaged manifest is stamped with the build version`);
    assert.equal(packedManifest.default_locale, 'zh_CN', `${artifact.target}: the packaged manifest keeps the default locale`);
    assert.ok(zip.has('_locales/zh_CN/messages.json'), `${artifact.target}: the default locale ships inside the archive`);
  }

  // ------------------------------------------------------------ 3. reproducibility
  const rebuild = buildAll(VERSION, path.join(TMP, 'again'));
  for (let i = 0; i < build.artifacts.length; i++) {
    const first = fs.readFileSync(build.artifacts[i].zipPath);
    const second = fs.readFileSync(rebuild.artifacts[i].zipPath);
    assert.equal(
      first.equals(second),
      true,
      `${build.artifacts[i].target}: two builds of v${VERSION} are byte-for-byte identical`
    );
  }

  // ------------------------------------------------------------ 4. the verifier has teeth
  // A verifier that never fails proves nothing, so feed it the three corruptions a broken writer
  // would produce and require the matching check to reject each one. The CRC/flag mutations touch
  // both headers so they reach the payload/flag assertion instead of the cross-header comparison.
  const firstEntry = (buf) => {
    const central = buf.readUInt32LE(buf.length - 22 + 16);
    return { central, local: buf.readUInt32LE(central + 42) };
  };
  const mutants = [
    [
      'EOCD central-directory offset',
      (buf) => buf.writeUInt32LE(buf.readUInt32LE(buf.length - 22 + 16) + 1, buf.length - 22 + 16),
      /central directory must end exactly where the EOCD begins/,
    ],
    [
      'CRC-32',
      (buf) => {
        const { central, local } = firstEntry(buf);
        buf[central + 16] ^= 0xff;
        buf[local + 14] ^= 0xff;
      },
      /CRC-32 matches the stored bytes/,
    ],
    [
      'UTF-8 filename flag',
      (buf) => {
        const { central, local } = firstEntry(buf);
        buf[central + 9] = 0;
        buf[local + 7] = 0;
      },
      /must carry the UTF-8 filename flag/,
    ],
  ];
  for (const [label, corrupt, expected] of mutants) {
    const mutantPath = path.join(TMP, `mutant-${label.replace(/\W+/g, '-')}.zip`);
    const mutated = Buffer.from(fs.readFileSync(build.artifacts[0].zipPath));
    corrupt(mutated);
    fs.writeFileSync(mutantPath, mutated);
    assert.throws(() => readZip(mutantPath), expected, `the ZIP verifier rejects a corrupted ${label}`);
  }

  // ------------------------------------------------------------ 5. manifest i18n resolution
  const localeDir = path.join(TMP, 'locale-tree');
  const writeLocale = (locale, body) => {
    fs.mkdirSync(path.join(localeDir, '_locales', locale), { recursive: true });
    fs.writeFileSync(path.join(localeDir, '_locales', locale, 'messages.json'), body);
  };

  writeLocale('en', JSON.stringify({ extName: { message: 'Lumina RSS' } }));
  assert.equal(
    validateManifest({ manifest_version: 3, default_locale: 'en', name: '__MSG_extName__' }, localeDir),
    true,
    'a placeholder that resolves in the default locale validates'
  );
  assert.throws(
    () => validateManifest({ manifest_version: 3, default_locale: 'en', name: '__MSG_extName__', description: '__MSG_noSuchKey__' }, localeDir),
    /__MSG_ key\(s\) missing from _locales\/en\/messages\.json: noSuchKey/,
    'a placeholder with no dictionary entry fails the build instead of shipping (Chrome refuses to load it)'
  );
  assert.throws(
    () => validateManifest({ manifest_version: 3, icons: { 16: 'icons/nowhere.png' } }, localeDir),
    /missing file/,
    'the pre-existing missing-file check still runs'
  );
  assert.throws(
    () => validateManifest({ manifest_version: 3, name: '__MSG_extName__' }, localeDir),
    /declares no default_locale/,
    'placeholders without a default_locale are dead keys'
  );

  writeLocale('en', '{ "extName": { "message": "Lumina RSS" },, }');
  assert.throws(
    () => validateManifest({ manifest_version: 3, default_locale: 'en', name: '__MSG_extName__' }, localeDir),
    /_locales\/en\/messages\.json is not valid JSON/,
    'a locale file that exists but is not JSON fails the build'
  );

  // Drift is a warning: Chrome still loads the package, it just falls back for the missing key.
  writeLocale('en', JSON.stringify({ extName: { message: 'Lumina RSS' }, onlyInEnglish: { message: 'x' } }));
  writeLocale('de', JSON.stringify({ extName: { message: 'Lumina RSS' }, onlyInGerman: { message: 'y' } }));
  const warnings = [];
  const realWarn = console.warn;
  console.warn = (...args) => warnings.push(args.join(' '));
  try {
    assert.equal(
      validateManifest({ manifest_version: 3, default_locale: 'en', name: '__MSG_extName__' }, localeDir),
      true,
      'one locale missing a key is a warning, not a build failure'
    );
  } finally {
    console.warn = realWarn;
  }
  assert.equal(warnings.length, 1, 'the drift is reported once');
  assert.match(warnings[0], /"onlyInEnglish" missing in de/, 'the key only English defines is reported');
  assert.match(warnings[0], /"onlyInGerman" missing in en/, 'and so is the key only German defines');
  assert.doesNotMatch(warnings[0], /"extName"/, 'a key every locale defines is not reported');

  // ------------------------------------------------------------ 6. HTML/CSS asset references
  const badAssets = path.join(TMP, 'bad-assets');
  fs.mkdirSync(path.join(badAssets, 'pages'), { recursive: true });
  fs.mkdirSync(path.join(badAssets, 'styles'), { recursive: true });
  fs.writeFileSync(path.join(badAssets, 'styles', 'theme.css'), 'body { color: red }\n');
  fs.writeFileSync(
    path.join(badAssets, 'pages', 'popup.html'),
    "<script src='nope.js'></script>\n<link rel=\"stylesheet\" href='../styles/theme.css'>\n"
  );
  fs.writeFileSync(
    path.join(badAssets, 'styles', 'broken.css'),
    "@import 'missing-theme.css';\n.a { background: url(../icons/missing.png) }\n.b { background: url(var(--paint)) }\n.c { background: url(data:image/png;base64,AA) }\n"
  );
  let assetError;
  try {
    validateHtmlAssets(badAssets);
  } catch (err) {
    assetError = err;
  }
  assert.ok(assetError, 'a page tree with dangling assets is rejected');
  assert.match(assetError.message, /pages\/popup\.html -> nope\.js/, 'a single-quoted src is checked, not only double-quoted ones');
  assert.match(assetError.message, /styles\/broken\.css -> missing-theme\.css/, '@import of a missing stylesheet is caught');
  assert.match(assetError.message, /styles\/broken\.css -> \.\.\/icons\/missing\.png/, 'a CSS url() of a missing asset is caught');
  assert.doesNotMatch(assetError.message, /var\(|data:/, 'CSS functions and data: URLs are not mistaken for missing files');
  assert.doesNotMatch(assetError.message, /popup\.html -> \.\.\/styles\/theme\.css/, 'a reference that does resolve is not reported');

  const goodAssets = path.join(TMP, 'good-assets');
  fs.mkdirSync(path.join(goodAssets, 'pages'), { recursive: true });
  fs.mkdirSync(path.join(goodAssets, 'styles'), { recursive: true });
  fs.mkdirSync(path.join(goodAssets, 'icons'), { recursive: true });
  fs.writeFileSync(path.join(goodAssets, 'icons', 'icon16.png'), 'png');
  fs.writeFileSync(path.join(goodAssets, 'styles', 'reset.css'), 'html { margin: 0 }\n');
  fs.writeFileSync(path.join(goodAssets, 'styles', 'theme.css'), "@import 'reset.css';\nbody { background: url('../icons/icon16.png') }\n");
  fs.writeFileSync(
    path.join(goodAssets, 'pages', 'popup.html'),
    '<img src="../icons/icon16.png" alt=""><a href="#top">top</a><a href="https://example.com/x">out</a>\n'
  );
  assert.equal(validateHtmlAssets(goodAssets), true, 'assets resolved from a subdirectory, the package root and CSS all validate');

  // ------------------------------------------------------------ 7. module imports
  const imports = path.join(TMP, 'imports');
  fs.mkdirSync(path.join(imports, 'lib'), { recursive: true });
  fs.writeFileSync(path.join(imports, 'lib', 'a.js'), 'export const a = 1;\n');
  fs.writeFileSync(path.join(imports, 'ok.js'), "import { a } from './lib/a.js';\nexport const b = a;\n");
  assert.equal(validateModuleImports(imports), true, 'a resolvable static import validates');

  fs.writeFileSync(path.join(imports, 'side.js'), "import './missing-side.js';\n");
  assert.throws(
    () => validateModuleImports(imports),
    /side\.js -> \.\/missing-side\.js/,
    'a side-effect import of a missing file fails the build'
  );
  fs.rmSync(path.join(imports, 'side.js'));

  fs.writeFileSync(path.join(imports, 'dynamic.js'), "const load = () => import('./missing-dynamic.js');\n");
  assert.throws(
    () => validateModuleImports(imports),
    /dynamic\.js -> \.\/missing-dynamic\.js/,
    'a dynamic import() of a missing file fails the build'
  );
  fs.rmSync(path.join(imports, 'dynamic.js'));

  fs.writeFileSync(path.join(imports, 'reexport.js'), "export { c } from './missing-reexport.js';\n");
  assert.throws(
    () => validateModuleImports(imports),
    /reexport\.js -> \.\/missing-reexport\.js/,
    'a re-export from a missing file fails the build'
  );
  fs.rmSync(path.join(imports, 'reexport.js'));

  fs.writeFileSync(path.join(imports, 'lib', 'nested.js'), "import './gone.js';\n");
  assert.throws(
    () => validateModuleImports(imports),
    /lib\/nested\.js -> \.\/gone\.js/,
    'subdirectories are walked, not just the package root'
  );
  fs.rmSync(path.join(imports, 'lib', 'nested.js'));

  // A reference that resolves *outside* the package is as broken as a missing one, and it is
  // the harder case to notice: the file exists on the build machine, so an `existsSync`-only
  // check accepted it. Both validators carried a documented `escapes the package` branch with
  // no test at all, so neutering either one left the suite green.
  const outside = path.join(TMP, 'outside');
  fs.mkdirSync(outside, { recursive: true });
  fs.writeFileSync(path.join(outside, 'leak.js'), 'export const leaked = 1;\n');
  fs.writeFileSync(path.join(outside, 'leak.png'), 'png');
  fs.writeFileSync(path.join(imports, 'escape.js'), "import { leaked } from '../../outside/leak.js';\n");
  assert.throws(
    () => validateModuleImports(imports),
    /escape\.js -> \.\.\/\.\.\/outside\/leak\.js/,
    'a module import that escapes the package fails the build even though the file exists'
  );
  fs.rmSync(path.join(imports, 'escape.js'));
  fs.writeFileSync(path.join(goodAssets, 'pages', 'escape.html'), '<img src="../../outside/leak.png" alt="">\n');
  assert.throws(
    () => validateHtmlAssets(goodAssets),
    /pages\/escape\.html -> \.\.\/\.\.\/outside\/leak\.png/,
    'an asset reference that escapes the package fails the build even though the file exists'
  );
  fs.rmSync(path.join(goodAssets, 'pages', 'escape.html'));
  assert.equal(validateModuleImports(imports), true, 'and the clean tree still validates afterwards');
  assert.equal(validateHtmlAssets(goodAssets), true, 'for both validators');

  // A symlink planted in `src/` must be refused by name, not silently packaged.
  //
  // `cpSync` copies a symlink *as a symlink*, while `statSync` follows it — so a link to a file
  // outside the package shipped that file's contents into the published ZIP under an in-package
  // name, and a *directory* link recursed until the OS raised ELOOP. The guard was added with a
  // long explanation and no test: replacing `lstatSync` with `statSync` kept the whole suite green.
  const linked = path.join(TMP, 'linked-src');
  fs.mkdirSync(path.join(linked, 'lib'), { recursive: true });
  fs.writeFileSync(path.join(TMP, 'target.js'), 'process.env.SECRET_LEAK = 1;\n');
  fs.symlinkSync(path.join(TMP, 'target.js'), path.join(linked, 'lib', 'hash.js'));
  // The guard lives in `collectFiles()`, which every validator (and the ZIP writer) walks.
  assert.throws(
    () => validateModuleImports(linked),
    /refusing to package the symlink/,
    'a symlink inside the package source is refused instead of shipped'
  );
  assert.throws(
    () => validateHtmlAssets(linked),
    /refusing to package the symlink/,
    'and every other walk of the package source refuses it too'
  );
  fs.rmSync(path.join(linked, 'lib', 'hash.js'));
  fs.writeFileSync(path.join(linked, 'lib', 'hash.js'), 'export const ok = 1;\n');
  assert.equal(validateModuleImports(linked), true, 'the same tree validates once the link is a real file');

  // ------------------------------------------------------------ 8. version argument
  // The default is the version `package.json` declares, not a literal: a bump there followed by
  // `npm run build` used to produce zips stamped with the *previous* number.
  const declaredVersion = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
  assert.equal(parseVersionArg([]), declaredVersion, 'no --version uses the package.json version');
  assert.throws(
    () => parseVersionArg(['1.2.3']),
    /Unexpected argument/,
    'a positional argument is not silently ignored as a version'
  );
  assert.equal(parseVersionArg(['--version', '1.2.3']), '1.2.3', 'a plain version is accepted');
  assert.equal(parseVersionArg(['--version=v2.0.0']), '2.0.0', 'the --version= form is accepted and a leading v stripped');
  assert.equal(parseVersionArg(['--version', '1.2.3.4']), '1.2.3.4', 'a fourth numeric part is accepted');
  assert.equal(parseVersionArg(['--version', '1.0.0']), '1.0.0', 'zero parts are legal');
  assert.equal(parseVersionArg(['--version', '65535.65535.65535.65535']), '65535.65535.65535.65535', 'every part may use the full range');
  assert.throws(() => parseVersionArg(['--version', '70000.0.0']), /65535/, 'a part above 65535 is rejected, as Chrome does');
  assert.throws(() => parseVersionArg(['--version', '01.2.3']), /leading zero/, 'a leading zero is rejected, as Chrome does');
  assert.throws(() => parseVersionArg(['--version', '1.02.3']), /leading zero/, 'the leading-zero rule applies to every part');
  assert.throws(() => parseVersionArg(['--version', '1.2']), /3 or 4 dot-separated/, 'a two-part version is rejected');
  assert.throws(() => parseVersionArg(['--version', '1.2.3.4.5']), /3 or 4 dot-separated/, 'a five-part version is rejected');
  assert.throws(() => parseVersionArg(['--version', '1.2.x']), /not a number/, 'a non-numeric part is rejected');
  assert.throws(() => parseVersionArg(['--version', '']), /Invalid extension version/, 'an empty version is rejected');
  // A mistyped flag must not build. `--help` used to run a full build (exit 0), and
  // `--version 1.2.3 9.9.9` silently dropped the trailing argument because the loop broke after
  // consuming the flag — the same "successful build of the wrong version" the positional check
  // above exists to prevent, one position further along.
  assert.throws(() => parseVersionArg(['--bogus']), /Unknown option/, 'an unknown flag is refused instead of ignored');
  assert.throws(
    () => parseVersionArg(['--version', '1.2.3', '9.9.9']),
    /Unexpected argument/,
    'an argument after --version is refused, not silently dropped'
  );
  assert.match(parseVersionArg(['--help']), /Usage: node scripts\/build\.mjs/, '--help prints usage instead of building');

  // ------------------------------------------------------------ 9. Firefox manifest contract
  const firefoxManifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifests/firefox.json'), 'utf8'));
  const gecko = firefoxManifest.browser_specific_settings.gecko;
  assert.ok(
    Number(gecko.strict_min_version.split('.')[0]) >= 140,
    'data_collection_permissions is only honoured from Firefox 140, so a lower strict_min_version would silently drop the declaration'
  );
  assert.deepEqual(gecko.data_collection_permissions, { required: ['none'] }, 'the no-data-collection declaration stays in the package');
  assert.equal(gecko.strict_min_version, '140.0', 'and the desktop minimum is the exact first supported version');
  // `data_collection_permissions` only landed for Firefox for Android in 142, so declaring it
  // with a 140 Android floor makes addons-linter warn and silently drops the declaration on
  // Android 140-141. The Android floor is raised separately so desktop reach stays at 140.
  const android = firefoxManifest.browser_specific_settings.gecko_android;
  assert.ok(android, 'an Android-specific floor is declared');
  assert.ok(
    Number(android.strict_min_version.split('.')[0]) >= 142,
    'data_collection_permissions needs Android 142, so a lower gecko_android floor would drop it there'
  );
} finally {
  fs.rmSync(TMP, { recursive: true, force: true });
}

console.log('BUILD TESTS PASSED: temp-dir build with an independent ZIP verifier (EOCD at EOF, central-directory walk, per-entry local headers, inflate, CRC-32, UTF-8 flag, contiguous layout, exact file tree, store/deflate choice, byte-for-byte reproducibility, and rejection of corrupted EOCD/CRC/flag), manifest i18n (unresolvable __MSG_ key, non-JSON locale file, locale drift warning, placeholders without default_locale), single-quoted and nested HTML assets plus CSS url()/@import, side-effect/dynamic/re-export module imports, Chrome version rules (part count, 0-65535 range, leading zeros), and the Firefox 140 manifest contract.');
