// Zero-dependency click-to-apply dual-layer hot updater for agy-hyper (Node >= 22 ESM).
// - Checks GitHub Releases API (default luck7x/agy-hyper) with explicit/env/Windows system proxy support
// - NEVER silently mutates disk on background checks; applies ONLY on explicit user click (`applyUpdate`)
// - Pure Node zlib + USTAR/PAX tar.gz packer & safe extractor (rejects traversal, symlinks, hardlinks, bombs)
// - Strict SHA-256 verification against release SHA256SUMS using constant-time digest comparison
// - Windows-safe in-place overwrite (never rmSync(pluginDir)) + rollback snapshot in plugin_data/agy-hyper/rollback/
// - Dual-layer impact classification:
//   * 'frontend-only'  -> immediate CDP hot re-injection (zero sidecar or Antigravity restart)
//   * 'sidecar-restart' -> graceful sidecar exit so Antigravity respawns new sidecar (zero App restart)
// - Automatic startup rollback guard if a newly applied sidecar fails to boot cleanly twice

import { execFile } from 'node:child_process';
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs';
import https from 'node:https';
import { dirname, join, resolve, win32 as win32Path } from 'node:path';
import { promisify } from 'node:util';
import { gunzipSync, gzipSync } from 'node:zlib';
import { atomicWriteJson } from './settings-store.mjs';

const execFileAsync = promisify(execFile);

export const DEFAULT_GITHUB_REPO = 'luck7x/agy-hyper';
export const DEFAULT_CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000; // 6 hours
export const DEFAULT_ERROR_BACKOFF_MS = 30 * 60 * 1000; // 30 minutes
export const DEFAULT_MAX_ARCHIVE_BYTES = 24 * 1024 * 1024; // 24 MiB compressed
export const DEFAULT_MAX_UNCOMPRESSED_BYTES = 48 * 1024 * 1024; // 48 MiB uncompressed
export const DEFAULT_MAX_TAR_FILES = 512;
const MAX_ROLLBACK_SNAPSHOTS = 3;
const WIN_INET_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings';

const ALLOWED_GITHUB_HOSTS = new Set([
  'api.github.com',
  'github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
  'codeload.github.com',
  'raw.githubusercontent.com'
]);

const REQUIRED_RUNTIME_PATHS = Object.freeze([
  'plugin.json',
  'sidecars/hyper/sidecar.json',
  'sidecars/hyper/main.mjs',
  'renderer/dist/bootstrap.min.js'
]);

export function sha256Hex(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

export function normalizeRepoSlug(raw, fallback = DEFAULT_GITHUB_REPO) {
  const s = String(raw || '').trim();
  if (!s) return fallback;
  const fromUrl = s.match(/^https?:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git|\/.*)?$/i);
  const candidate = fromUrl ? fromUrl[1] : s.replace(/^\/+|\/+$/g, '');
  return /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(candidate) ? candidate : fallback;
}

export function readPluginManifest(pluginDir) {
  try {
    const p = join(pluginDir, 'plugin.json');
    if (!existsSync(p)) return null;
    const obj = JSON.parse(readFileSync(p, 'utf8'));
    return obj && typeof obj === 'object' ? obj : null;
  } catch {
    return null;
  }
}

export function readInstalledVersion(pluginDir, fallback = '1.0.0') {
  const manifest = readPluginManifest(pluginDir);
  const v = typeof manifest?.version === 'string' ? manifest.version.trim() : '';
  return v || fallback;
}

export function parseSemver(raw) {
  const clean = String(raw || '').trim().replace(/^v/i, '').split('+')[0];
  const m = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(clean);
  if (!m) return null;
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    prerelease: m[4] ? m[4].split('.').filter(Boolean) : []
  };
}

export function compareSemver(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa && !pb) return 0;
  if (!pa) return -1;
  if (!pb) return 1;

  for (const field of ['major', 'minor', 'patch']) {
    if (pa[field] !== pb[field]) return pa[field] > pb[field] ? 1 : -1;
  }

  const aPre = pa.prerelease;
  const bPre = pb.prerelease;
  if (aPre.length === 0 && bPre.length === 0) return 0;
  if (aPre.length === 0) return 1; // stable > prerelease
  if (bPre.length === 0) return -1;

  const len = Math.max(aPre.length, bPre.length);
  for (let i = 0; i < len; i++) {
    const ai = aPre[i];
    const bi = bPre[i];
    if (ai === undefined) return -1;
    if (bi === undefined) return 1;
    if (ai === bi) continue;
    const aNum = /^\d+$/.test(ai);
    const bNum = /^\d+$/.test(bi);
    if (aNum && bNum) return Number(ai) > Number(bi) ? 1 : -1;
    if (aNum && !bNum) return -1;
    if (!aNum && bNum) return 1;
    return ai > bi ? 1 : -1;
  }
  return 0;
}

export function parseSha256Sums(text) {
  const map = new Map();
  for (const rawLine of String(text || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const m = /^([a-fA-F0-9]{64})\s+\*?(.+)$/.exec(line);
    if (!m) continue;
    const hex = m[1].toLowerCase();
    const name = m[2].trim().replace(/^\.\//, '');
    if (name) map.set(name, hex);
  }
  return map;
}

export function verifyBufferSha256(buf, expectedHex) {
  const cleanExpected = String(expectedHex || '').trim().toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(cleanExpected)) {
    return { ok: false, actual: '', expected: cleanExpected, reason: 'invalid_expected_sha256' };
  }
  const actualBuf = createHash('sha256').update(buf).digest();
  const expectedBuf = Buffer.from(cleanExpected, 'hex');
  const match = actualBuf.byteLength === expectedBuf.byteLength && timingSafeEqual(actualBuf, expectedBuf);
  return {
    ok: match,
    actual: actualBuf.toString('hex'),
    expected: cleanExpected,
    reason: match ? '' : 'sha256_mismatch'
  };
}

export function isAllowedRuntimeRelPath(relPath) {
  if (typeof relPath !== 'string' || !relPath) return false;
  if (relPath === 'plugin.json' || relPath === 'README.md' || relPath === 'LICENSE') return true;
  if (relPath.startsWith('assets/')) return true;
  if (relPath.startsWith('rules/')) return true;
  if (relPath.startsWith('skills/')) return true;
  if (relPath.startsWith('sidecars/hyper/')) return true;
  if (relPath.startsWith('renderer/dist/')) return true;
  return false;
}

function normalizeAndValidateTarPath(rawPath) {
  if (typeof rawPath !== 'string') {
    throw Object.assign(new Error('Invalid tar path'), { code: 'ERR_TAR_UNSAFE_PATH' });
  }
  if (rawPath.includes('\0') || rawPath.includes('\\')) {
    throw Object.assign(new Error(`Unsafe tar path characters: ${rawPath}`), { code: 'ERR_TAR_UNSAFE_PATH' });
  }
  let p = rawPath.replace(/^(?:\.\/)+/, '').replace(/\/+$/, '');
  if (!p) return '';
  if (p.startsWith('/') || /^[A-Za-z]:/.test(p)) {
    throw Object.assign(new Error(`Absolute tar path rejected: ${rawPath}`), { code: 'ERR_TAR_UNSAFE_PATH' });
  }
  const parts = p.split('/');
  for (const seg of parts) {
    if (!seg || seg === '.' || seg === '..') {
      throw Object.assign(new Error(`Path traversal segment rejected: ${rawPath}`), { code: 'ERR_TAR_UNSAFE_PATH' });
    }
  }
  return parts.join('/');
}

function writeOctalField(buf, offset, length, value) {
  const oct = Math.max(0, Math.floor(Number(value) || 0)).toString(8);
  const padded = oct.padStart(length - 1, '0');
  if (padded.length > length - 1) {
    throw new Error(`Octal value overflow for tar header field (${value})`);
  }
  buf.write(padded, offset, length - 1, 'ascii');
  buf[offset + length - 1] = 0;
}

function readOctalField(buf, offset, length) {
  const slice = buf.subarray(offset, offset + length);
  const nul = slice.indexOf(0);
  const text = (nul >= 0 ? slice.subarray(0, nul) : slice).toString('ascii').trim();
  if (!text) return 0;
  const val = Number.parseInt(text, 8);
  if (!Number.isFinite(val) || val < 0) {
    throw Object.assign(new Error(`Invalid tar octal field: ${text}`), { code: 'ERR_TAR_CORRUPT' });
  }
  return val;
}

function readNullTerminatedUtf8(buf, offset, length) {
  const slice = buf.subarray(offset, offset + length);
  const nul = slice.indexOf(0);
  return (nul >= 0 ? slice.subarray(0, nul) : slice).toString('utf8');
}

function splitUstarName(relPath) {
  const utf8Len = Buffer.byteLength(relPath, 'utf8');
  if (utf8Len <= 100) return { name: relPath, prefix: '' };
  const idx = relPath.lastIndexOf('/');
  if (idx > 0) {
    const prefix = relPath.slice(0, idx);
    const name = relPath.slice(idx + 1);
    if (Buffer.byteLength(prefix, 'utf8') <= 155 && Buffer.byteLength(name, 'utf8') <= 100) {
      return { name, prefix };
    }
  }
  return null;
}

function buildTarHeader({ name, prefix = '', size = 0, mode = 0o644, typeflag = '0', mtimeSec = 1_700_000_000 }) {
  const header = Buffer.alloc(512, 0);
  header.write(name, 0, Math.min(100, Buffer.byteLength(name, 'utf8')), 'utf8');
  writeOctalField(header, 100, 8, mode);
  writeOctalField(header, 108, 8, 0);
  writeOctalField(header, 116, 8, 0);
  writeOctalField(header, 124, 12, size);
  writeOctalField(header, 136, 12, mtimeSec);
  header.fill(0x20, 148, 156); // checksum placeholder spaces
  header.write(typeflag, 156, 1, 'ascii');
  header.write('ustar\0', 257, 6, 'ascii');
  header.write('00', 263, 2, 'ascii');
  if (prefix) {
    header.write(prefix, 345, Math.min(155, Buffer.byteLength(prefix, 'utf8')), 'utf8');
  }
  let sum = 0;
  for (let i = 0; i < 512; i++) sum += header[i];
  const sumStr = sum.toString(8).padStart(6, '0');
  header.write(sumStr, 148, 6, 'ascii');
  header[154] = 0;
  header[155] = 0x20;
  return header;
}

function padTarBlock(buf) {
  const rem = buf.byteLength % 512;
  if (rem === 0) return buf;
  return Buffer.concat([buf, Buffer.alloc(512 - rem, 0)]);
}

/**
 * Deterministically packs an array of `{ path, data, mode? }` entries into a USTAR `.tar.gz` buffer.
 */
export function packTarGz(entries, { mtimeSec = 1_700_000_000 } = {}) {
  const sorted = [...entries].sort((a, b) => String(a.path).localeCompare(String(b.path)));
  const chunks = [];

  for (const entry of sorted) {
    const relPath = normalizeAndValidateTarPath(String(entry.path || ''));
    if (!relPath) continue;
    const data = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data || '');
    const mode = Number.isInteger(entry.mode) ? entry.mode : 0o644;

    const split = splitUstarName(relPath);
    if (split) {
      chunks.push(buildTarHeader({ name: split.name, prefix: split.prefix, size: data.byteLength, mode, typeflag: '0', mtimeSec }));
    } else {
      const longNameBuf = Buffer.from(`${relPath}\0`, 'utf8');
      chunks.push(buildTarHeader({ name: '././@LongLink', size: longNameBuf.byteLength, mode: 0o644, typeflag: 'L', mtimeSec }));
      chunks.push(padTarBlock(longNameBuf));
      chunks.push(buildTarHeader({ name: relPath.slice(0, 99), size: data.byteLength, mode, typeflag: '0', mtimeSec }));
    }
    if (data.byteLength > 0) {
      chunks.push(padTarBlock(data));
    }
  }

  chunks.push(Buffer.alloc(1024, 0)); // Two 512-byte EOF zero blocks
  return gzipSync(Buffer.concat(chunks), { level: 9 });
}

function parsePaxRecords(buf) {
  const out = {};
  const text = buf.toString('utf8');
  let pos = 0;
  while (pos < text.length) {
    const sp = text.indexOf(' ', pos);
    if (sp <= pos) break;
    const len = Number.parseInt(text.slice(pos, sp), 10);
    if (!Number.isFinite(len) || len <= 0 || pos + len > text.length) break;
    const record = text.slice(sp + 1, pos + len - 1);
    const eq = record.indexOf('=');
    if (eq > 0) {
      out[record.slice(0, eq)] = record.slice(eq + 1);
    }
    pos += len;
  }
  return out;
}

/**
 * Safely extracts a `.tar.gz` buffer in memory, rejecting path traversal, symlinks,
 * hardlinks, header corruption, decompression bombs, and non-allowlisted runtime paths.
 */
export function extractTarGzSafely(gzBuf, {
  maxUncompressedBytes = DEFAULT_MAX_UNCOMPRESSED_BYTES,
  maxFiles = DEFAULT_MAX_TAR_FILES,
  enforceAllowlist = true
} = {}) {
  if (!Buffer.isBuffer(gzBuf) || gzBuf.byteLength === 0) {
    throw Object.assign(new Error('Empty archive buffer'), { code: 'ERR_TAR_EMPTY' });
  }

  let tarBuf;
  try {
    tarBuf = gunzipSync(gzBuf, { maxOutputLength: maxUncompressedBytes });
  } catch (err) {
    throw Object.assign(new Error(`Archive gunzip failed: ${err?.message || 'corrupt'}`), { code: 'ERR_TAR_GUNZIP' });
  }

  if (tarBuf.byteLength < 512 || tarBuf.byteLength % 512 !== 0) {
    throw Object.assign(new Error('Invalid tar block alignment'), { code: 'ERR_TAR_CORRUPT' });
  }

  const rawEntries = [];
  let offset = 0;
  let pendingLongName = '';
  let pendingPax = null;

  while (offset + 512 <= tarBuf.byteLength) {
    const header = tarBuf.subarray(offset, offset + 512);
    offset += 512;

    // Detect zero-filled EOF blocks
    let allZero = true;
    for (let i = 0; i < 512; i++) {
      if (header[i] !== 0) {
        allZero = false;
        break;
      }
    }
    if (allZero) break;

    const storedSum = readOctalField(header, 148, 8);
    let computedSum = 0;
    for (let i = 0; i < 512; i++) {
      computedSum += (i >= 148 && i < 156) ? 0x20 : header[i];
    }
    if (storedSum !== computedSum) {
      throw Object.assign(new Error('Tar header checksum mismatch'), { code: 'ERR_TAR_CHECKSUM' });
    }

    const typeflag = String.fromCharCode(header[156] || 0x30);
    const size = pendingPax && pendingPax.size !== undefined
      ? Number(pendingPax.size)
      : readOctalField(header, 124, 12);

    if (!Number.isFinite(size) || size < 0 || offset + size > tarBuf.byteLength) {
      throw Object.assign(new Error('Tar entry size exceeds archive bounds'), { code: 'ERR_TAR_CORRUPT' });
    }

    const data = tarBuf.subarray(offset, offset + size);
    const paddedSize = Math.ceil(size / 512) * 512;
    offset += paddedSize;

    // Reject symlinks, hardlinks, device nodes, FIFOs immediately
    if (['1', '2', '3', '4', '6'].includes(typeflag)) {
      throw Object.assign(new Error(`Unsafe tar entry type '${typeflag}' rejected`), { code: 'ERR_TAR_UNSAFE_ENTRY' });
    }

    if (typeflag === 'L') {
      pendingLongName = readNullTerminatedUtf8(data, 0, data.byteLength);
      continue;
    }
    if (typeflag === 'x') {
      pendingPax = parsePaxRecords(data);
      continue;
    }
    if (typeflag === 'g') {
      continue; // global PAX header
    }

    const namePart = readNullTerminatedUtf8(header, 0, 100);
    const prefixPart = readNullTerminatedUtf8(header, 345, 155);
    const rawName = pendingPax?.path || pendingLongName || (prefixPart ? `${prefixPart}/${namePart}` : namePart);
    pendingLongName = '';
    pendingPax = null;

    if (typeflag === '5') {
      // Directory entry: still validate path safety, no file payload
      normalizeAndValidateTarPath(rawName);
      continue;
    }
    if (typeflag !== '0' && typeflag !== '\0') {
      throw Object.assign(new Error(`Unsupported tar entry type '${typeflag}'`), { code: 'ERR_TAR_UNSAFE_ENTRY' });
    }

    const cleanPath = normalizeAndValidateTarPath(rawName);
    if (!cleanPath) continue;
    rawEntries.push({ path: cleanPath, data: Buffer.from(data) });
    if (rawEntries.length > maxFiles) {
      throw Object.assign(new Error(`Archive exceeds max file limit (${maxFiles})`), { code: 'ERR_TAR_TOO_MANY_FILES' });
    }
  }

  // Strip optional common top-level wrapper folder (e.g. `agy-hyper/plugin.json` -> `plugin.json`)
  let stripPrefix = '';
  if (rawEntries.length > 0 && !rawEntries.some(e => e.path === 'plugin.json')) {
    const firstSeg = rawEntries[0].path.split('/')[0];
    if (
      firstSeg &&
      rawEntries.every(e => e.path.startsWith(`${firstSeg}/`)) &&
      rawEntries.some(e => e.path === `${firstSeg}/plugin.json`)
    ) {
      stripPrefix = `${firstSeg}/`;
    }
  }

  const files = new Map();
  for (const item of rawEntries) {
    const rel = stripPrefix ? item.path.slice(stripPrefix.length) : item.path;
    const validated = normalizeAndValidateTarPath(rel);
    if (!validated) continue;
    if (enforceAllowlist && !isAllowedRuntimeRelPath(validated)) {
      throw Object.assign(new Error(`Non-allowlisted path in release archive: ${validated}`), { code: 'ERR_TAR_UNSAFE_PATH' });
    }
    if (files.has(validated)) {
      throw Object.assign(new Error(`Duplicate archive entry: ${validated}`), { code: 'ERR_TAR_DUPLICATE' });
    }
    files.set(validated, item.data);
  }

  return files;
}

export function validateExtractedBundle(files) {
  for (const reqPath of REQUIRED_RUNTIME_PATHS) {
    const buf = files.get(reqPath);
    if (!buf || buf.byteLength === 0) {
      throw Object.assign(new Error(`Release archive missing required file: ${reqPath}`), { code: 'ERR_BUNDLE_INCOMPLETE' });
    }
  }

  let manifest;
  try {
    manifest = JSON.parse(files.get('plugin.json').toString('utf8'));
  } catch {
    throw Object.assign(new Error('Release plugin.json is not valid JSON'), { code: 'ERR_BUNDLE_INVALID_MANIFEST' });
  }
  if (manifest?.name !== 'agy-hyper' || typeof manifest?.version !== 'string' || !parseSemver(manifest.version)) {
    throw Object.assign(new Error('Release plugin.json failed identity/version validation'), { code: 'ERR_BUNDLE_INVALID_MANIFEST' });
  }

  return { manifest, version: manifest.version.trim() };
}

function isSidecarRestartSensitivePath(relPath) {
  if (relPath === 'sidecars/hyper/sidecar.json') return true;
  if (relPath.startsWith('sidecars/hyper/') && !relPath.startsWith('sidecars/hyper/webui/') && relPath.endsWith('.mjs')) {
    return true;
  }
  return false;
}

/**
 * Classifies whether an update can take effect via zero-restart frontend hot-reload (`frontend-only`)
 * or requires a graceful Sidecar auto-respawn (`sidecar-restart`).
 */
export function classifyUpdateImpact(pluginDir, extractedFiles) {
  const changedSidecarFiles = [];
  const changedFrontendFiles = [];

  for (const [relPath, nextBuf] of extractedFiles.entries()) {
    const currentPath = join(pluginDir, relPath);
    const nextHash = sha256Hex(nextBuf);
    let curHash = '';
    if (existsSync(currentPath)) {
      try {
        curHash = sha256Hex(readFileSync(currentPath));
      } catch {}
    }
    if (curHash !== nextHash) {
      if (isSidecarRestartSensitivePath(relPath)) {
        changedSidecarFiles.push(relPath);
      } else {
        changedFrontendFiles.push(relPath);
      }
    }
  }

  // Also check if any existing sidecar .mjs file would remain stale / was removed in new release
  const sidecarDir = join(pluginDir, 'sidecars', 'hyper');
  if (existsSync(sidecarDir)) {
    try {
      for (const ent of readdirSync(sidecarDir, { withFileTypes: true })) {
        if (ent.isFile() && ent.name.endsWith('.mjs')) {
          const rel = `sidecars/hyper/${ent.name}`;
          if (!extractedFiles.has(rel)) {
            changedSidecarFiles.push(rel);
          }
        }
      }
    } catch {}
  }

  return {
    mode: changedSidecarFiles.length > 0 ? 'sidecar-restart' : 'frontend-only',
    changedSidecarFiles,
    changedFrontendFiles
  };
}

function writeBufferInPlace(targetPath, buf) {
  mkdirSync(dirname(targetPath), { recursive: true });
  const tmpPath = `${targetPath}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(tmpPath, buf);
  try {
    renameSync(tmpPath, targetPath);
  } catch (err) {
    if (err && ['EPERM', 'EACCES', 'EBUSY', 'EEXIST'].includes(err.code)) {
      try {
        writeFileSync(targetPath, buf);
        rmSync(tmpPath, { force: true });
        return;
      } catch (innerErr) {
        try { rmSync(tmpPath, { force: true }); } catch {}
        throw innerErr;
      }
    }
    try { rmSync(tmpPath, { force: true }); } catch {}
    throw err;
  }
}

function walkRelativeFiles(baseDir, prefix = '', out = []) {
  if (!existsSync(baseDir)) return out;
  for (const ent of readdirSync(baseDir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${ent.name}` : ent.name;
    const full = join(baseDir, ent.name);
    if (ent.isDirectory()) {
      walkRelativeFiles(full, rel, out);
    } else if (ent.isFile() && isAllowedRuntimeRelPath(rel)) {
      out.push(rel);
    }
  }
  return out;
}

export function createRollbackSnapshot(pluginDir, dataDir, versionTag = 'unknown') {
  const rollbackRoot = join(dataDir, 'rollback');
  mkdirSync(rollbackRoot, { recursive: true });
  const safeVer = String(versionTag || 'unknown').replace(/[^A-Za-z0-9._-]/g, '_');
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const backupDir = join(rollbackRoot, `${safeVer}_${stamp}`);
  mkdirSync(backupDir, { recursive: true });

  const relFiles = walkRelativeFiles(pluginDir);
  const backedUp = [];
  for (const rel of relFiles) {
    const src = join(pluginDir, rel);
    const dst = join(backupDir, rel);
    mkdirSync(dirname(dst), { recursive: true });
    copyFileSync(src, dst);
    backedUp.push(rel);
  }

  atomicWriteJson(join(rollbackRoot, 'latest-backup.json'), {
    version: versionTag,
    backupDir,
    createdAt: new Date().toISOString(),
    fileCount: backedUp.length
  });

  // Prune old snapshots beyond MAX_ROLLBACK_SNAPSHOTS
  try {
    const dirs = readdirSync(rollbackRoot, { withFileTypes: true })
      .filter(d => d.isDirectory())
      .map(d => ({ name: d.name, full: join(rollbackRoot, d.name), mtime: statSync(join(rollbackRoot, d.name)).mtimeMs }))
      .sort((a, b) => b.mtime - a.mtime);
    for (const stale of dirs.slice(MAX_ROLLBACK_SNAPSHOTS)) {
      rmSync(stale.full, { recursive: true, force: true });
    }
  } catch {}

  return { backupDir, files: backedUp };
}

export function restoreRollbackSnapshot(backupDir, pluginDir) {
  if (!backupDir || !existsSync(backupDir)) {
    return { ok: false, reason: 'backup_missing', restoredCount: 0 };
  }
  const relFiles = walkRelativeFiles(backupDir);
  if (relFiles.length === 0) {
    return { ok: false, reason: 'backup_empty', restoredCount: 0 };
  }
  for (const rel of relFiles) {
    const src = join(backupDir, rel);
    const dst = join(pluginDir, rel);
    writeBufferInPlace(dst, readFileSync(src));
  }
  return { ok: true, restoredCount: relFiles.length };
}

function sanitizeProxyUrl(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  const withScheme = /^https?:\/\//i.test(s) ? s : `http://${s}`;
  try {
    const u = new URL(withScheme);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
    return u.toString();
  } catch {
    return '';
  }
}

async function detectWindowsProxy(env = process.env) {
  if (process.platform !== 'win32') return '';
  const sysRoot = String(env?.SystemRoot || env?.SYSTEMROOT || 'C:\\Windows').trim();
  const regExe = win32Path.join(sysRoot, 'System32', 'reg.exe');
  try {
    const { stdout } = await execFileAsync(regExe, ['query', WIN_INET_KEY], {
      timeout: 1500,
      windowsHide: true,
      encoding: 'utf8'
    });
    const text = String(stdout || '');
    const enableMatch = text.match(/^[ \t]+ProxyEnable[ \t]+REG_\w+[ \t]+([^\r\n]+?)[ \t]*$/im);
    if (!enableMatch) return '';
    const rawEnable = enableMatch[1].trim();
    const enabled = /^0x/i.test(rawEnable) ? Number.parseInt(rawEnable, 16) : Number.parseInt(rawEnable, 10);
    if (enabled !== 1) return '';
    const server = text.match(/^[ \t]+ProxyServer[ \t]+REG_\w+[ \t]+([^\r\n]+?)[ \t]*$/im)?.[1]?.trim() || '';
    if (!server) return '';
    if (!server.includes('=')) return sanitizeProxyUrl(server);
    for (const part of server.split(';')) {
      const m = part.trim().match(/^https\s*=\s*(.+)$/i);
      if (m) return sanitizeProxyUrl(m[1]);
    }
    for (const part of server.split(';')) {
      const m = part.trim().match(/^http\s*=\s*(.+)$/i);
      if (m) return sanitizeProxyUrl(m[1]);
    }
    return '';
  } catch {
    return '';
  }
}

async function resolveUpdateProxyUrl(settings = {}, env = process.env) {
  if (settings?.proxyEnabled && settings?.proxyUrl) {
    const clean = sanitizeProxyUrl(settings.proxyUrl);
    if (clean) return clean;
  }
  const envProxy = sanitizeProxyUrl(env?.HTTPS_PROXY || env?.https_proxy || env?.HTTP_PROXY || env?.http_proxy || '');
  if (envProxy) return envProxy;
  return await detectWindowsProxy(env);
}

/**
 * Built-in Node HTTPS GET with GitHub host allowlist, redirect following (up to 5 hops),
 * proxy support via `https.Agent({ proxyEnv })`, strict TLS verification, and byte ceiling.
 */
export async function githubHttpsGet(urlStr, {
  headers = {},
  timeoutMs = 15_000,
  maxBytes = DEFAULT_MAX_ARCHIVE_BYTES,
  proxyUrl = '',
  maxRedirects = 5
} = {}) {
  let currentUrl = String(urlStr || '');
  for (let hop = 0; hop <= maxRedirects; hop++) {
    const parsed = new URL(currentUrl);
    if (parsed.protocol !== 'https:') {
      throw Object.assign(new Error(`Non-HTTPS update URL rejected: ${parsed.protocol}`), { code: 'ERR_UPDATE_UNSAFE_URL' });
    }
    if (!ALLOWED_GITHUB_HOSTS.has(parsed.hostname.toLowerCase())) {
      throw Object.assign(new Error(`Untrusted update host rejected: ${parsed.hostname}`), { code: 'ERR_UPDATE_UNTRUSTED_HOST' });
    }

    const agent = proxyUrl
      ? new https.Agent({ proxyEnv: { HTTPS_PROXY: proxyUrl, https_proxy: proxyUrl }, keepAlive: false })
      : undefined;

    const resp = await new Promise((resolvePromise, rejectPromise) => {
      let settled = false;
      let timer = null;
      const done = (err, val) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        if (agent) try { agent.destroy(); } catch {}
        if (err) rejectPromise(err);
        else resolvePromise(val);
      };

      const req = https.request(
        {
          protocol: parsed.protocol,
          hostname: parsed.hostname,
          port: parsed.port || 443,
          path: `${parsed.pathname}${parsed.search}`,
          method: 'GET',
          servername: parsed.hostname,
          rejectUnauthorized: true,
          agent,
          headers: {
            'User-Agent': 'agy-hyper-updater/1.0',
            ...headers
          }
        },
        res => {
          const status = res.statusCode || 0;
          if ([301, 302, 303, 307, 308].includes(status) && res.headers.location) {
            res.resume();
            done(null, { redirect: new URL(res.headers.location, parsed).toString(), status });
            return;
          }
          const chunks = [];
          let total = 0;
          res.on('data', chunk => {
            total += chunk.byteLength;
            if (total > maxBytes) {
              req.destroy(Object.assign(new Error(`Response exceeded ${maxBytes} bytes`), { code: 'ERR_UPDATE_TOO_LARGE' }));
              return;
            }
            chunks.push(chunk);
          });
          res.on('end', () => {
            done(null, {
              status,
              ok: status >= 200 && status < 300,
              headers: res.headers,
              body: Buffer.concat(chunks)
            });
          });
          res.on('error', err => done(err));
        }
      );

      timer = setTimeout(() => {
        req.destroy(Object.assign(new Error(`Update request timed out after ${timeoutMs}ms`), { code: 'ERR_UPDATE_TIMEOUT' }));
      }, timeoutMs);
      timer.unref?.();

      req.on('error', err => done(err));
      req.end();
    });

    if (resp.redirect) {
      currentUrl = resp.redirect;
      continue;
    }
    return resp;
  }

  throw Object.assign(new Error('Too many redirects while fetching update'), { code: 'ERR_UPDATE_REDIRECTS' });
}

function summarizeReleaseNotes(body, maxLen = 280) {
  const clean = String(body || '')
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map(l => l.trim())
    .filter(l => l && !l.startsWith('<!--'))
    .join(' · ');
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, maxLen - 1)}…`;
}

function findReleaseAssets(releaseJson, version) {
  const assets = Array.isArray(releaseJson?.assets) ? releaseJson.assets : [];
  const exactTarName = `agy-hyper-v${version}.tar.gz`;
  const tarAsset =
    assets.find(a => a?.name === exactTarName) ||
    assets.find(a => /^agy-hyper-v?[0-9].*\.tar\.gz$/i.test(String(a?.name || ''))) ||
    null;
  const shaAsset =
    assets.find(a => /^SHA256SUMS(?:\.txt)?$/i.test(String(a?.name || ''))) ||
    null;
  return { tarAsset, shaAsset };
}

/**
 * Startup safety guard: if a previously applied sidecar update crashed before reaching
 * healthy boot 2+ times, automatically restores the previous rollback snapshot in-place.
 */
export function guardStartupRollback({ pluginDir, dataDir } = {}) {
  const statePath = join(dataDir, 'update-state.json');
  if (!existsSync(statePath)) return { rolledBack: false };
  try {
    const st = JSON.parse(readFileSync(statePath, 'utf8'));
    if (!st || !st.pendingVersion || !st.backupDir) return { rolledBack: false };
    const attempts = Number(st.bootAttempts || 0) + 1;
    if (attempts >= 2) {
      const restored = restoreRollbackSnapshot(st.backupDir, pluginDir);
      atomicWriteJson(statePath, {
        ...st,
        pendingVersion: '',
        bootAttempts: attempts,
        rolledBackAt: new Date().toISOString(),
        rollbackResult: restored
      });
      return { rolledBack: restored.ok, fromVersion: st.pendingVersion, toVersion: st.previousVersion, restored };
    }
    atomicWriteJson(statePath, { ...st, bootAttempts: attempts });
    return { rolledBack: false, pendingVersion: st.pendingVersion, bootAttempts: attempts };
  } catch {
    return { rolledBack: false };
  }
}

export function createUpdater({
  pluginDir,
  dataDir,
  currentVersion,
  repo,
  getSettings = () => ({ autoCheckUpdates: true }),
  syncOptionalRules = null,
  fetchImpl = null,
  onStatusChange = null,
  onFrontendUpdated = null,
  onRequestRestart = null,
  checkIntervalMs = DEFAULT_CHECK_INTERVAL_MS,
  errorBackoffMs = DEFAULT_ERROR_BACKOFF_MS,
  env = process.env
} = {}) {
  const manifest = readPluginManifest(pluginDir);
  const resolvedRepo = normalizeRepoSlug(
    repo || manifest?.githubRepo || manifest?.repository || DEFAULT_GITHUB_REPO,
    DEFAULT_GITHUB_REPO
  );
  const statePath = join(dataDir, 'update-state.json');

  let state = {
    repo: resolvedRepo,
    currentVersion: currentVersion || readInstalledVersion(pluginDir, '1.0.0'),
    latestVersion: '',
    releaseName: '',
    releaseNotes: '',
    releaseUrl: '',
    publishedAt: '',
    assetName: '',
    assetSize: 0,
    updateAvailable: false,
    checking: false,
    applying: false,
    lastCheckedAt: 0,
    lastError: '',
    lastAppliedMode: '',
    lastAppliedVersion: '',
    restartPending: false
  };

  let latestAssetInfo = null; // { tarUrl, tarName, shaUrl, version }
  let checkPromise = null;
  let applyPromise = null;
  let initialTimer = null;
  let intervalTimer = null;
  let nextAllowedCheckAt = 0;
  let stopped = false;

  const getPublicStatus = () => ({
    ok: true,
    ...state,
    autoCheckUpdates: getSettings()?.autoCheckUpdates !== false
  });

  const emitStatus = () => {
    if (typeof onStatusChange === 'function') {
      try { onStatusChange(getPublicStatus()); } catch {}
    }
  };

  async function doFetch(url, opts = {}) {
    if (typeof fetchImpl === 'function') {
      return await fetchImpl(url, opts);
    }
    const proxyUrl = await resolveUpdateProxyUrl(getSettings?.() || {}, env);
    return await githubHttpsGet(url, { ...opts, proxyUrl });
  }

  function markBootHealthy() {
    if (!existsSync(statePath)) return;
    try {
      const st = JSON.parse(readFileSync(statePath, 'utf8'));
      if (st && st.pendingVersion) {
        atomicWriteJson(statePath, {
          ...st,
          pendingVersion: '',
          bootHealthyAt: new Date().toISOString()
        });
      }
    } catch {}
  }

  async function checkForUpdates({ force = false } = {}) {
    if (stopped) return getPublicStatus();
    if (checkPromise) return checkPromise;
    if (!force && Date.now() < nextAllowedCheckAt) {
      return getPublicStatus();
    }

    checkPromise = (async () => {
      state.currentVersion = readInstalledVersion(pluginDir, state.currentVersion);
      state.checking = true;
      state.lastError = '';
      emitStatus();

      try {
        const apiUrl = `https://api.github.com/repos/${resolvedRepo}/releases/latest`;
        const res = await doFetch(apiUrl, {
          headers: { Accept: 'application/vnd.github+json' },
          timeoutMs: 12_000,
          maxBytes: 512 * 1024
        });

        if (res.status === 404) {
          // Repo has no published releases yet
          state.updateAvailable = false;
          state.latestVersion = state.currentVersion;
          state.lastCheckedAt = Date.now();
          state.lastError = '';
          latestAssetInfo = null;
          nextAllowedCheckAt = Date.now() + checkIntervalMs;
          return getPublicStatus();
        }
        if (!res.ok) {
          throw new Error(`GitHub Releases API returned HTTP ${res.status}`);
        }

        const release = JSON.parse(res.body.toString('utf8'));
        const tagVer = String(release?.tag_name || '').trim().replace(/^v/i, '');
        if (!parseSemver(tagVer)) {
          throw new Error(`Invalid release tag semver: ${release?.tag_name || '<empty>'}`);
        }

        const { tarAsset, shaAsset } = findReleaseAssets(release, tagVer);
        const isNewer = compareSemver(tagVer, state.currentVersion) > 0;
        const canInstall = Boolean(isNewer && tarAsset?.browser_download_url && shaAsset?.browser_download_url);

        state.latestVersion = tagVer;
        state.releaseName = String(release?.name || `v${tagVer}`);
        state.releaseNotes = summarizeReleaseNotes(release?.body || '');
        state.releaseUrl = String(release?.html_url || '');
        state.publishedAt = String(release?.published_at || '');
        state.assetName = String(tarAsset?.name || '');
        state.assetSize = Number(tarAsset?.size || 0);
        state.updateAvailable = canInstall;
        state.lastCheckedAt = Date.now();
        state.lastError = isNewer && !canInstall ? 'Release missing .tar.gz or SHA256SUMS asset' : '';

        latestAssetInfo = canInstall
          ? {
              version: tagVer,
              tarName: tarAsset.name,
              tarUrl: tarAsset.browser_download_url,
              shaUrl: shaAsset.browser_download_url
            }
          : null;

        nextAllowedCheckAt = Date.now() + checkIntervalMs;
        return getPublicStatus();
      } catch (err) {
        state.lastCheckedAt = Date.now();
        state.lastError = err?.message || 'Update check failed';
        nextAllowedCheckAt = Date.now() + errorBackoffMs;
        return getPublicStatus();
      } finally {
        state.checking = false;
        emitStatus();
        checkPromise = null;
      }
    })();

    return checkPromise;
  }

  async function applyUpdate() {
    if (stopped) {
      return { ok: false, code: 'ERR_UPDATER_STOPPED', error: 'Updater stopped' };
    }
    if (applyPromise) return applyPromise;

    applyPromise = (async () => {
      state.applying = true;
      state.lastError = '';
      emitStatus();

      try {
        if (!latestAssetInfo) {
          await checkForUpdates({ force: true });
        }
        if (!state.updateAvailable || !latestAssetInfo) {
          return {
            ok: false,
            code: 'ERR_NO_UPDATE',
            error: state.lastError || 'Already on latest version',
            status: getPublicStatus()
          };
        }

        const { version: targetVer, tarName, tarUrl, shaUrl } = latestAssetInfo;
        const [shaRes, tarRes] = await Promise.all([
          doFetch(shaUrl, { timeoutMs: 15_000, maxBytes: 128 * 1024 }),
          doFetch(tarUrl, { timeoutMs: 45_000, maxBytes: DEFAULT_MAX_ARCHIVE_BYTES })
        ]);

        if (!shaRes.ok) {
          throw Object.assign(new Error(`Failed to download SHA256SUMS (HTTP ${shaRes.status})`), { code: 'ERR_DOWNLOAD_SHA' });
        }
        if (!tarRes.ok) {
          throw Object.assign(new Error(`Failed to download ${tarName} (HTTP ${tarRes.status})`), { code: 'ERR_DOWNLOAD_ARCHIVE' });
        }

        const sums = parseSha256Sums(shaRes.body.toString('utf8'));
        const expectedSha = sums.get(tarName);
        if (!expectedSha) {
          throw Object.assign(new Error(`SHA256SUMS missing digest for ${tarName}`), { code: 'ERR_SHA_MISSING' });
        }
        const verified = verifyBufferSha256(tarRes.body, expectedSha);
        if (!verified.ok) {
          throw Object.assign(
            new Error(`SHA-256 verification failed for ${tarName}`),
            { code: 'ERR_SHA_MISMATCH' }
          );
        }

        const extracted = extractTarGzSafely(tarRes.body, { enforceAllowlist: true });
        const { version: bundleVer } = validateExtractedBundle(extracted);
        if (compareSemver(bundleVer, targetVer) !== 0) {
          throw Object.assign(
            new Error(`Archive version (${bundleVer}) does not match release (${targetVer})`),
            { code: 'ERR_VERSION_MISMATCH' }
          );
        }

        const previousVersion = readInstalledVersion(pluginDir, state.currentVersion);
        const impact = classifyUpdateImpact(pluginDir, extracted);

        // Snapshot current runtime files BEFORE mutating pluginDir (never touches plugin_data/)
        const { backupDir } = createRollbackSnapshot(pluginDir, dataDir, previousVersion);

        // Windows-safe in-place overwrite (never rmSync(pluginDir)!)
        for (const [relPath, fileBuf] of extracted.entries()) {
          writeBufferInPlace(join(pluginDir, relPath), fileBuf);
        }

        // Respect user's disabled optional rules (#3/#4/#18)
        if (typeof syncOptionalRules === 'function') {
          try { syncOptionalRules(); } catch {}
        }

        state.currentVersion = bundleVer;
        state.latestVersion = bundleVer;
        state.updateAvailable = false;
        state.lastAppliedMode = impact.mode;
        state.lastAppliedVersion = bundleVer;
        state.lastError = '';
        state.restartPending = impact.mode === 'sidecar-restart';
        latestAssetInfo = null;

        atomicWriteJson(statePath, {
          previousVersion,
          appliedVersion: bundleVer,
          mode: impact.mode,
          backupDir,
          appliedAt: new Date().toISOString(),
          pendingVersion: impact.mode === 'sidecar-restart' ? bundleVer : '',
          bootAttempts: 0
        });

        emitStatus();

        if (impact.mode === 'frontend-only') {
          if (typeof onFrontendUpdated === 'function') {
            try { await onFrontendUpdated({ version: bundleVer, previousVersion, impact }); } catch {}
          }
          return {
            ok: true,
            applied: true,
            mode: 'frontend-only',
            previousVersion,
            version: bundleVer,
            backupDir,
            restarting: false,
            changedFrontendCount: impact.changedFrontendFiles.length,
            status: getPublicStatus()
          };
        }

        // Sidecar files changed: respond first, then let Sidecar exit gracefully so Antigravity respawns it
        if (typeof onRequestRestart === 'function') {
          const t = setTimeout(() => {
            try { onRequestRestart({ version: bundleVer, previousVersion, backupDir }); } catch {}
          }, 450);
          t.unref?.();
        }

        return {
          ok: true,
          applied: true,
          mode: 'sidecar-restart',
          previousVersion,
          version: bundleVer,
          backupDir,
          restarting: true,
          changedSidecarCount: impact.changedSidecarFiles.length,
          status: getPublicStatus()
        };
      } catch (err) {
        state.lastError = err?.message || 'Update apply failed';
        emitStatus();
        return {
          ok: false,
          code: err?.code || 'ERR_UPDATE_APPLY',
          error: state.lastError,
          status: getPublicStatus()
        };
      } finally {
        state.applying = false;
        emitStatus();
        applyPromise = null;
      }
    })();

    return applyPromise;
  }

  function startAutoCheck({ initialDelayMs = 25_000 } = {}) {
    if (stopped || initialTimer || intervalTimer) return;
    const tick = () => {
      if (stopped) return;
      if (getSettings()?.autoCheckUpdates === false) return;
      void checkForUpdates({ force: false });
    };
    initialTimer = setTimeout(() => {
      initialTimer = null;
      tick();
    }, Math.max(0, initialDelayMs));
    initialTimer.unref?.();

    if (checkIntervalMs > 0) {
      intervalTimer = setInterval(tick, checkIntervalMs);
      intervalTimer.unref?.();
    }
  }

  function stop() {
    stopped = true;
    if (initialTimer) { clearTimeout(initialTimer); initialTimer = null; }
    if (intervalTimer) { clearInterval(intervalTimer); intervalTimer = null; }
  }

  return {
    getStatus: getPublicStatus,
    checkForUpdates,
    applyUpdate,
    markBootHealthy,
    startAutoCheck,
    stop
  };
}
