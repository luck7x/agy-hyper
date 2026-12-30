#!/usr/bin/env node
/**
 * agy-hyper 零依赖部署、增量同步与一键回滚工具
 *
 * 用法：
 *   node agy-hyper/scripts/deploy.mjs --cutover   # 部署运行时文件 + 备份 config.json + 启用 agy-hyper / 停用 agy-powertools
 *   node agy-hyper/scripts/deploy.mjs --sync      # 仅同步最新运行时文件到 plugins/agy-hyper（不改 config.json）
 *   node agy-hyper/scripts/deploy.mjs --rollback  # 一键切回 agy-powertools（禁用 agy-hyper，保留所有数据）
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC_ROOT = path.resolve(HERE, '..');
const HOME = os.homedir();
const CONFIG_JSON = path.join(HOME, '.gemini', 'config', 'config.json');
const PLUGINS_DIR = path.join(HOME, '.gemini', 'config', 'plugins');
const DEST_ROOT = path.join(PLUGINS_DIR, 'agy-hyper');
const BACKUPS_ROOT = path.join(HOME, '.gemini', 'antigravity', 'governance_backups');

const RUNTIME_ENTRIES = [
  'plugin.json',
  'assets',
  'rules',
  'skills',
  'sidecars',
  path.join('renderer', 'dist'),
];

function stamp() {
  return new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
}

function copyTree(src, dest) {
  const st = fs.statSync(src);
  if (st.isDirectory()) {
    fs.mkdirSync(dest, { recursive: true });
    let count = 0;
    let bytes = 0;
    for (const ent of fs.readdirSync(src, { withFileTypes: true })) {
      const sub = copyTree(path.join(src, ent.name), path.join(dest, ent.name));
      count += sub.count;
      bytes += sub.bytes;
    }
    return { count, bytes };
  }
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(src, dest);
  return { count: 1, bytes: st.size };
}

function atomicWriteJson(filePath, obj) {
  const tmp = `${filePath}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, `${JSON.stringify(obj, null, 2)}\n`, 'utf8');
  fs.renameSync(tmp, filePath);
}

function backupConfig(tag) {
  const dir = path.join(BACKUPS_ROOT, `${stamp()}_${tag}`);
  fs.mkdirSync(dir, { recursive: true });
  const backupPath = path.join(dir, 'config.json');
  fs.copyFileSync(CONFIG_JSON, backupPath);
  return backupPath;
}

function syncRuntime() {
  const required = [
    path.join(SRC_ROOT, 'plugin.json'),
    path.join(SRC_ROOT, 'sidecars', 'hyper', 'sidecar.json'),
    path.join(SRC_ROOT, 'sidecars', 'hyper', 'main.mjs'),
    path.join(SRC_ROOT, 'renderer', 'dist', 'bootstrap.min.js'),
  ];
  for (const p of required) {
    if (!fs.existsSync(p)) {
      throw new Error(`缺少必需运行时产物: ${p}`);
    }
  }

  fs.mkdirSync(PLUGINS_DIR, { recursive: true });
  fs.mkdirSync(DEST_ROOT, { recursive: true });

  let totalFiles = 0;
  let totalBytes = 0;
  for (const rel of RUNTIME_ENTRIES) {
    const src = path.join(SRC_ROOT, rel);
    if (!fs.existsSync(src)) continue;
    const res = copyTree(src, path.join(DEST_ROOT, rel));
    totalFiles += res.count;
    totalBytes += res.bytes;
  }
  return { totalFiles, totalBytes };
}

function updatePluginsConfig({ enableHyper, enablePowertools, backupTag }) {
  if (!fs.existsSync(CONFIG_JSON)) {
    throw new Error(`未找到配置文件: ${CONFIG_JSON}`);
  }
  const backupPath = backupConfig(backupTag);
  const cfg = JSON.parse(fs.readFileSync(CONFIG_JSON, 'utf8'));
  cfg.plugins = cfg.plugins && typeof cfg.plugins === 'object' ? cfg.plugins : {};
  cfg.plugins['agy-hyper'] = { ...(cfg.plugins['agy-hyper'] || {}), enabled: enableHyper };
  cfg.plugins['agy-powertools'] = { ...(cfg.plugins['agy-powertools'] || {}), enabled: enablePowertools };
  atomicWriteJson(CONFIG_JSON, cfg);
  return { backupPath, plugins: cfg.plugins };
}

const args = new Set(process.argv.slice(2));
if (args.has('--rollback')) {
  const { backupPath, plugins } = updatePluginsConfig({
    enableHyper: false,
    enablePowertools: true,
    backupTag: 'agy-hyper-rollback',
  });
  console.log(`[回滚完成] agy-hyper.enabled=${plugins['agy-hyper'].enabled}, agy-powertools.enabled=${plugins['agy-powertools'].enabled}`);
  console.log(`[配置备份] ${backupPath}`);
  console.log('重启 Antigravity 后即恢复旧版 agy-powertools。');
} else if (args.has('--sync')) {
  const { totalFiles, totalBytes } = syncRuntime();
  console.log(`[同步完成] ${DEST_ROOT} (${totalFiles} 文件, ${(totalBytes / 1024).toFixed(1)} KB)`);
} else if (args.has('--cutover')) {
  const { totalFiles, totalBytes } = syncRuntime();
  const { backupPath, plugins } = updatePluginsConfig({
    enableHyper: true,
    enablePowertools: false,
    backupTag: 'agy-hyper-cutover',
  });
  console.log(`[部署完成] ${DEST_ROOT} (${totalFiles} 文件, ${(totalBytes / 1024).toFixed(1)} KB)`);
  console.log(`[配置切换] agy-hyper.enabled=${plugins['agy-hyper'].enabled}, agy-powertools.enabled=${plugins['agy-powertools'].enabled}`);
  console.log(`[配置备份] ${backupPath}`);
  console.log('[回滚命令] node agy-hyper/scripts/deploy.mjs --rollback');
} else {
  console.error('请指定参数: --cutover | --sync | --rollback');
  process.exit(1);
}
