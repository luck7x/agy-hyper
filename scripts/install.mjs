#!/usr/bin/env node
/**
 * agy-hyper 零依赖跨平台安装 / 远程更新 / 卸载工具 (Node >= 22)
 *
 * 用法：
 *   node scripts/install.mjs                 # 从当前仓库目录安装/覆盖运行时文件到 ~/.gemini/config/plugins/agy-hyper
 *   node scripts/install.mjs --from-github   # 直接从 GitHub Releases 下载最新 Release 并校验 SHA-256 后安装/更新
 *   node scripts/install.mjs --check         # 检查本地已装版本与 GitHub 最新 Release
 *   node scripts/install.mjs --uninstall     # 卸载插件目录（保留 plugin_data/agy-hyper 历史数据与设置）
 *
 * 安全红线：
 * - 绝不修改 ~/.gemini/config/config.json（请在 Antigravity -> Plugins 中手动开启/关闭）
 * - 绝不触碰 agy-powertools 或其他插件目录
 * - 绝不整目录删除目标插件文件夹（Windows 句柄锁安全，仅目录内原地覆写）
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_GITHUB_REPO,
  createUpdater,
  readInstalledVersion
} from '../sidecars/hyper/updater.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC_ROOT = path.resolve(HERE, '..');
const HOME = os.homedir();
const PLUGINS_DIR = path.join(HOME, '.gemini', 'config', 'plugins');
const TARGET_DIR = path.join(PLUGINS_DIR, 'agy-hyper');
const DATA_DIR = path.join(HOME, '.gemini', 'antigravity', 'plugin_data', 'agy-hyper');

const RUNTIME_ENTRIES = [
  'plugin.json',
  'README.md',
  'assets',
  'rules',
  'skills',
  'sidecars',
  path.join('renderer', 'dist')
];

function copyTreeInPlace(src, dest) {
  const st = fs.statSync(src);
  if (st.isDirectory()) {
    fs.mkdirSync(dest, { recursive: true });
    let count = 0;
    let bytes = 0;
    for (const ent of fs.readdirSync(src, { withFileTypes: true })) {
      const sub = copyTreeInPlace(path.join(src, ent.name), path.join(dest, ent.name));
      count += sub.count;
      bytes += sub.bytes;
    }
    return { count, bytes };
  }
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(src, dest);
  return { count: 1, bytes: st.size };
}

function installFromLocal() {
  const required = [
    path.join(SRC_ROOT, 'plugin.json'),
    path.join(SRC_ROOT, 'sidecars', 'hyper', 'sidecar.json'),
    path.join(SRC_ROOT, 'sidecars', 'hyper', 'main.mjs'),
    path.join(SRC_ROOT, 'renderer', 'dist', 'bootstrap.min.js')
  ];
  for (const p of required) {
    if (!fs.existsSync(p)) {
      throw new Error(`缺少必需运行时产物: ${p}\n请先执行: node renderer/build.mjs`);
    }
  }

  fs.mkdirSync(TARGET_DIR, { recursive: true });
  let totalFiles = 0;
  let totalBytes = 0;
  for (const rel of RUNTIME_ENTRIES) {
    const src = path.join(SRC_ROOT, rel);
    if (!fs.existsSync(src)) continue;
    const res = copyTreeInPlace(src, path.join(TARGET_DIR, rel));
    totalFiles += res.count;
    totalBytes += res.bytes;
  }

  const ver = readInstalledVersion(TARGET_DIR, '1.0.0');
  console.log(`[安装完成] Agy Hyper v${ver} -> ${TARGET_DIR} (${totalFiles} 文件, ${(totalBytes / 1024).toFixed(1)} KB)`);
  console.log('[下一步] 打开 Antigravity -> Plugins（插件） -> 启用 Agy Hyper（不会自动改写 config.json）。');
  console.log('[热更新] 后续新版本可在左侧 Hyper 页面或右侧 Hyper 面板点击「立即更新」一键热生效。');
}

async function runGithubAction(mode) {
  fs.mkdirSync(TARGET_DIR, { recursive: true });
  fs.mkdirSync(DATA_DIR, { recursive: true });

  const hasExisting = fs.existsSync(path.join(TARGET_DIR, 'plugin.json'));
  const currentVersion = hasExisting ? readInstalledVersion(TARGET_DIR, '0.0.0') : '0.0.0';
  const updater = createUpdater({
    pluginDir: TARGET_DIR,
    dataDir: DATA_DIR,
    currentVersion,
    repo: DEFAULT_GITHUB_REPO
  });

  const status = await updater.checkForUpdates({ force: true });
  if (mode === 'check') {
    console.log(`仓库: ${status.repo}`);
    console.log(`已安装版本: ${hasExisting ? `v${status.currentVersion}` : '未安装'}`);
    console.log(`GitHub 最新版本: ${status.latestVersion ? `v${status.latestVersion}` : '暂无 Release'}`);
    console.log(`可更新: ${status.updateAvailable ? '是' : '否'}`);
    if (status.lastError) console.log(`提示: ${status.lastError}`);
    return;
  }

  if (!status.updateAvailable) {
    console.log(status.lastError
      ? `[检查异常] ${status.lastError}`
      : `[无需更新] 当前已是最新版本 v${status.currentVersion}`);
    return;
  }

  console.log(`[下载并校验] 正在从 ${status.repo} 获取 v${status.latestVersion} (${status.assetName})…`);
  const res = await updater.applyUpdate();
  if (!res.ok) {
    throw new Error(`更新失败 (${res.code}): ${res.error}`);
  }
  console.log(`[更新完成] Agy Hyper v${res.version} 已安全安装到 ${TARGET_DIR} (mode=${res.mode})`);
  if (!hasExisting) {
    console.log('[下一步] 打开 Antigravity -> Plugins（插件） -> 启用 Agy Hyper。');
  }
}

function uninstallPlugin({ purgeData = false } = {}) {
  if (!fs.existsSync(TARGET_DIR)) {
    console.log(`[已跳过] 未找到插件目录: ${TARGET_DIR}`);
  } else {
    for (const rel of RUNTIME_ENTRIES) {
      const target = path.join(TARGET_DIR, rel);
      if (fs.existsSync(target)) {
        fs.rmSync(target, { recursive: true, force: true });
      }
    }
    console.log(`[卸载完成] 已清理运行时文件: ${TARGET_DIR}（未修改 config.json）`);
  }

  if (purgeData && fs.existsSync(DATA_DIR)) {
    fs.rmSync(DATA_DIR, { recursive: true, force: true });
    console.log(`[数据已清理] ${DATA_DIR}`);
  } else if (fs.existsSync(DATA_DIR)) {
    console.log(`[数据已保留] 设置与历史统计保留在 ${DATA_DIR}（加 --purge-data 可一并删除）`);
  }
}

const args = new Set(process.argv.slice(2));
if (args.has('--help') || args.has('-h')) {
  console.log('用法: node scripts/install.mjs [--install | --from-github | --check | --uninstall [--purge-data]]');
} else if (args.has('--uninstall')) {
  uninstallPlugin({ purgeData: args.has('--purge-data') });
} else if (args.has('--check')) {
  await runGithubAction('check');
} else if (args.has('--from-github')) {
  await runGithubAction('from-github');
} else {
  installFromLocal();
}
