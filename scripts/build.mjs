#!/usr/bin/env node
/**
 * Zero-dependency cross-browser build & packaging script (pure Node.js + node:zlib).
 * Works identically on Linux, macOS, Windows, and GitHub Actions without external CLI tools.
 *
 * Usage:
 *   node scripts/build.mjs                  # builds v1.0.0
 *   node scripts/build.mjs --version 1.2.3  # builds v1.2.3
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const SRC_DIR = path.join(ROOT, 'src');
const MANIFESTS_DIR = path.join(ROOT, 'manifests');
const DIST_DIR = path.join(ROOT, 'dist');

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
    const stat = fs.statSync(full);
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

/**
 * Fail the build when a manifest points at a file that is not in the package.
 * Shipping a bundle with a missing icon or background entry is silently broken
 * in the browser, so this is cheaper to catch here than after publishing.
 */
export function validateManifest(manifest, outDir) {
  const missing = collectManifestRefs(manifest).filter((rel) => !fs.existsSync(path.join(outDir, rel)));
  if (missing.length > 0) {
    throw new Error(`manifest references missing file(s): ${missing.join(', ')}`);
  }
  return true;
}

/**
 * Fail the build when an HTML page references a local asset that is not packaged.
 */
export function validateHtmlAssets(dir) {
  const problems = [];
  for (const page of fs.readdirSync(dir).filter((name) => name.endsWith('.html'))) {
    const html = fs.readFileSync(path.join(dir, page), 'utf8');
    const refs = [...html.matchAll(/\b(?:src|href)="([^"]+)"/g)].map((m) => m[1]);
    for (const ref of refs) {
      if (/^(?:[a-z]+:|#|\/\/)/i.test(ref)) continue;
      const clean = ref.split(/[?#]/)[0];
      if (!clean) continue;
      if (!fs.existsSync(path.join(dir, clean))) problems.push(`${page} -> ${ref}`);
    }
  }
  if (problems.length > 0) {
    throw new Error(`HTML references missing asset(s): ${problems.join(', ')}`);
  }
  return true;
}

/**
 * Fail the build when a packaged module imports a relative file that is not in the
 * package (a renamed/removed module otherwise only shows up as a blank extension page).
 */
export function validateModuleImports(dir) {
  const problems = [];
  const walk = (current) => {
    for (const name of fs.readdirSync(current).sort()) {
      const full = path.join(current, name);
      if (fs.statSync(full).isDirectory()) {
        walk(full);
        continue;
      }
      if (!name.endsWith('.js') && !name.endsWith('.mjs')) continue;
      const code = fs.readFileSync(full, 'utf8');
      for (const match of code.matchAll(/(?:\bimport|\bexport)\b[^'"]*\bfrom\s*['"](\.[^'"]+)['"]/g)) {
        if (!fs.existsSync(path.resolve(path.dirname(full), match[1]))) {
          problems.push(`${path.relative(dir, full)} -> ${match[1]}`);
        }
      }
    }
  };
  walk(dir);
  if (problems.length > 0) {
    throw new Error(`module imports missing file(s): ${problems.join(', ')}`);
  }
  return true;
}

function parseVersionArg(argv) {
  let version = '1.0.0';
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--version' && argv[i + 1]) {
      version = argv[i + 1].trim().replace(/^v/i, '');
      break;
    }
    if (argv[i].startsWith('--version=')) {
      version = argv[i].slice('--version='.length).trim().replace(/^v/i, '');
      break;
    }
  }
  if (!/^\d+\.\d+\.\d+(?:\.\d+)?$/.test(version)) {
    throw new Error(`Invalid extension version "${version}". Expected numeric SemVer like 1.0.0`);
  }
  return version;
}

export function buildAll(version = '1.0.0') {
  fs.rmSync(DIST_DIR, { recursive: true, force: true });
  fs.mkdirSync(DIST_DIR, { recursive: true });

  const targets = [
    { name: 'chromium', manifest: 'chromium.json' },
    { name: 'firefox', manifest: 'firefox.json' },
  ];

  const artifacts = [];
  for (const target of targets) {
    const outDir = path.join(DIST_DIR, target.name);
    fs.cpSync(SRC_DIR, outDir, { recursive: true });
    // MIT requires the notice to travel with the distributed copy.
    fs.copyFileSync(path.join(ROOT, 'LICENSE'), path.join(outDir, 'LICENSE'));

    const manifestPath = path.join(MANIFESTS_DIR, target.manifest);
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    manifest.version = version;
    fs.writeFileSync(path.join(outDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');

    // Fail fast on dangling references instead of shipping a broken package.
    validateManifest(manifest, outDir);
    validateHtmlAssets(outDir);
    validateModuleImports(outDir);

    const zipName = `lumina-rss-reader-${target.name}-v${version}.zip`;
    const zipPath = path.join(DIST_DIR, zipName);
    zipDirectory(outDir, zipPath);
    artifacts.push({ target: target.name, dir: outDir, zipPath, zipName });
  }

  return { version, artifacts };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const version = parseVersionArg(process.argv.slice(2));
  const result = buildAll(version);
  console.log(`Built Lumina RSS Reader v${result.version}:`);
  for (const a of result.artifacts) {
    const sizeKb = (fs.statSync(a.zipPath).size / 1024).toFixed(1);
    console.log(`  - ${a.zipName} (${sizeKb} KB)`);
  }
}
