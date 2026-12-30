#!/usr/bin/env node
/**
 * agy-hyper 零依赖发布打包器 (Node >= 22)
 * - 自动构建并校验 renderer/dist/bootstrap.min.js
 * - 生成确定性 USTAR 归档: release-dist/agy-hyper-v<version>.tar.gz
 * - 生成 SHA256SUMS 并使用 updater.mjs 的校验与解包器做全量自验
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildRenderer } from '../renderer/build.mjs';
import {
  extractTarGzSafely,
  packTarGz,
  parseSha256Sums,
  readPluginManifest,
  sha256Hex,
  validateExtractedBundle,
  verifyBufferSha256
} from '../sidecars/hyper/updater.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const OUT_DIR = path.join(ROOT, 'release-dist');

const INCLUDE_FILES = [
  'plugin.json',
  'README.md',
  'renderer/dist/bootstrap.min.js',
  'renderer/dist/kernel.min.js',
  'renderer/dist/manifest.json'
];

const INCLUDE_DIRS = [
  'assets',
  'rules',
  'skills',
  'sidecars/hyper'
];

function walkDirFiles(absDir, relPrefix, out = []) {
  if (!fs.existsSync(absDir)) return out;
  for (const ent of fs.readdirSync(absDir, { withFileTypes: true })) {
    if (ent.name.startsWith('.test-') || ent.name.endsWith('.tmp') || ent.name.endsWith('.log')) continue;
    const rel = `${relPrefix}/${ent.name}`;
    const abs = path.join(absDir, ent.name);
    if (ent.isDirectory()) walkDirFiles(abs, rel, out);
    else if (ent.isFile()) out.push(rel);
  }
  return out;
}

export async function buildReleaseArchive({ skipRendererBuild = false } = {}) {
  if (!skipRendererBuild) {
    await buildRenderer();
  }

  const manifest = readPluginManifest(ROOT);
  if (!manifest || manifest.name !== 'agy-hyper' || !manifest.version) {
    throw new Error('无效的 plugin.json');
  }
  const version = String(manifest.version).trim();

  const relPaths = new Set();
  for (const f of INCLUDE_FILES) {
    if (fs.existsSync(path.join(ROOT, f))) relPaths.add(f);
  }
  for (const d of INCLUDE_DIRS) {
    for (const rel of walkDirFiles(path.join(ROOT, d), d)) {
      relPaths.add(rel);
    }
  }

  const sortedPaths = [...relPaths].sort();
  const entries = sortedPaths.map(rel => ({
    path: `agy-hyper/${rel}`,
    data: fs.readFileSync(path.join(ROOT, rel)),
    mode: 0o644
  }));

  const tarName = `agy-hyper-v${version}.tar.gz`;
  const gzBuf = packTarGz(entries);
  const digest = sha256Hex(gzBuf);
  const sumsText = `${digest}  ${tarName}\n`;

  fs.mkdirSync(OUT_DIR, { recursive: true });
  const tarPath = path.join(OUT_DIR, tarName);
  const sumsPath = path.join(OUT_DIR, 'SHA256SUMS');
  fs.writeFileSync(tarPath, gzBuf);
  fs.writeFileSync(sumsPath, sumsText, 'utf8');

  // Self-verify using the exact same updater security pipeline
  const parsedSums = parseSha256Sums(fs.readFileSync(sumsPath, 'utf8'));
  const verifyRes = verifyBufferSha256(fs.readFileSync(tarPath), parsedSums.get(tarName));
  if (!verifyRes.ok) {
    throw new Error(`发布包自验失败: ${verifyRes.reason}`);
  }
  const extracted = extractTarGzSafely(fs.readFileSync(tarPath), { enforceAllowlist: true });
  const validated = validateExtractedBundle(extracted);
  if (validated.version !== version) {
    throw new Error(`发布包版本不一致: ${validated.version} !== ${version}`);
  }

  return {
    version,
    tarName,
    tarPath,
    sumsPath,
    sha256: digest,
    archiveBytes: gzBuf.byteLength,
    fileCount: extracted.size
  };
}

const isDirectRun = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun) {
  const skipBuild = process.argv.includes('--skip-build');
  const res = await buildReleaseArchive({ skipRendererBuild: skipBuild });
  console.log(`=== Agy Hyper Release v${res.version} ===`);
  console.log(`Archive:    ${res.tarPath} (${(res.archiveBytes / 1024).toFixed(1)} KB, ${res.fileCount} files)`);
  console.log(`SHA256SUMS: ${res.sumsPath}`);
  console.log(`SHA-256:    ${res.sha256}`);
  console.log('Self-verify: SHA-256=PASS | TarAllowlist=PASS | Manifest=PASS');
}
