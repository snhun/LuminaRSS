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

    const manifestPath = path.join(MANIFESTS_DIR, target.manifest);
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    manifest.version = version;
    fs.writeFileSync(path.join(outDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');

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
