// Sibling ~/.gemini/antigravity-cli conversation scanner with dev:ino file dedup
// and event-semantic deduplication.
// Zero external dependencies.

import { createHash } from 'node:crypto';
import { existsSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';

export const DB_FILE_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9_~-]{0,127}\.db$/;
const DESKTOP_APP_DIR_NAME = 'antigravity';
const CLI_APP_DIR_NAME = 'antigravity-cli';

export function normalizeCanonicalPath(filePath) {
  let resolved = resolve(String(filePath || ''));
  try {
    resolved = realpathSync.native(resolved);
  } catch {}
  resolved = resolved.replace(/\\/g, '/').replace(/\/+$/, '');
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

export function getFileIdentity(filePath) {
  try {
    const st = statSync(filePath, { bigint: true });
    if (!st.isFile() && !st.isDirectory()) return null;
    const canonPath = normalizeCanonicalPath(filePath);
    const hasIno = st.ino !== 0n;
    const devIno = hasIno ? `${st.dev}:${st.ino}` : '';
    return {
      isFile: st.isFile(),
      isDirectory: st.isDirectory(),
      canonPath,
      devIno,
      size: Number(st.size),
      mtimeMs: Number(st.mtimeNs) / 1e6
    };
  } catch {
    return null;
  }
}

export function resolveSiblingCliDataDir(appDataDir, { cliDataDir, env = process.env } = {}) {
  const explicit = typeof cliDataDir === 'string'
    ? cliDataDir
    : env?.ANTIGRAVITY_CLI_DATA_DIR;
  if (typeof explicit === 'string') {
    return explicit.trim() ? resolve(explicit.trim()) : '';
  }
  if (!appDataDir || typeof appDataDir !== 'string') return '';
  const resolvedPrimary = resolve(appDataDir.trim());
  if (basename(resolvedPrimary).toLowerCase() === DESKTOP_APP_DIR_NAME) {
    return join(dirname(resolvedPrimary), CLI_APP_DIR_NAME);
  }
  return '';
}

/**
 * Discovers conversation `.db` files across primary `appDataDir` and optional sibling
 * `antigravity-cli` directory, deduplicating aliased/symlinked/junctioned directories
 * and `.db` files by `dev:ino` + canonical realpath.
 */
export function discoverConversationDbFiles(appDataDir, {
  includeCliUsage = true,
  cliDataDir,
  extraDataDirs = [],
  env = process.env
} = {}) {
  const sources = [];
  const seenDirKeys = new Set();

  const addSourceDir = (dirPath, source) => {
    if (!dirPath || typeof dirPath !== 'string' || !dirPath.trim()) return;
    const ident = getFileIdentity(dirPath);
    if (!ident || !ident.isDirectory) return;
    const key = ident.devIno || ident.canonPath;
    if (seenDirKeys.has(key) || seenDirKeys.has(ident.canonPath)) return;
    seenDirKeys.add(key);
    seenDirKeys.add(ident.canonPath);
    sources.push({ dataDir: resolve(dirPath), source });
  };

  addSourceDir(appDataDir, 'app');
  if (includeCliUsage) {
    const cliDir = resolveSiblingCliDataDir(appDataDir, { cliDataDir, env });
    if (cliDir && existsSync(cliDir)) addSourceDir(cliDir, 'cli');
  }
  for (const extra of Array.isArray(extraDataDirs) ? extraDataDirs : []) {
    addSourceDir(extra, 'extra');
  }

  const seenFileKeys = new Set();
  const discovered = [];

  for (const { dataDir, source } of sources) {
    const convDir = join(dataDir, 'conversations');
    if (!existsSync(convDir)) continue;
    let entries = [];
    try {
      entries = readdirSync(convDir);
    } catch {
      continue;
    }
    for (const file of entries) {
      if (!DB_FILE_NAME_RE.test(file)) continue;
      const dbPath = join(convDir, file);
      const ident = getFileIdentity(dbPath);
      if (!ident || !ident.isFile) continue;
      const fileKey = ident.devIno || ident.canonPath;
      if (seenFileKeys.has(fileKey) || seenFileKeys.has(ident.canonPath)) {
        continue;
      }
      seenFileKeys.add(fileKey);
      seenFileKeys.add(ident.canonPath);
      discovered.push({
        conversationId: file.slice(0, -3),
        source,
        dataDir,
        dbPath,
        devIno: ident.devIno || ident.canonPath,
        dbSize: ident.size,
        dbMtimeMs: ident.mtimeMs
      });
    }
  }

  return discovered;
}

/**
 * Computes a collision-resistant semantic deduplication key for a usage event so that
 * an identical request logged across both Desktop `antigravity` and `antigravity-cli`
 * (or re-imported archives) is counted strictly once.
 */
export function computeEventSemanticKey(event) {
  const reqId = typeof event?.requestId === 'string' && event.requestId.trim()
    ? event.requestId.trim()
    : (typeof event?.id === 'string' && !event.id.includes(':') ? event.id.trim() : '');

  if (reqId) {
    return `req:${reqId}`;
  }

  const payload = [
    String(event?.conversationId || ''),
    Number.isInteger(event?.stepIndex) ? event.stepIndex : -1,
    String(event?.kind || 'generation'),
    String(event?.role || ''),
    String(event?.modelEnum || event?.model || ''),
    Number.isFinite(event?.timestampMs) ? Math.trunc(event.timestampMs) : 0,
    Number(event?.inputTokens) || 0,
    Number(event?.cacheReadTokens) || 0,
    Number(event?.outputTokens) || 0,
    Number(event?.thinkingTokens) || 0
  ];
  return `sem:${createHash('sha256').update(JSON.stringify(payload)).digest('hex').slice(0, 32)}`;
}

export function deduplicateUsageEvents(events = []) {
  const seenIds = new Set();
  const seenSemantic = new Set();
  const out = [];
  for (const evt of events) {
    if (!evt || typeof evt !== 'object') continue;
    const id = String(evt.eventId || evt.id || '');
    const semKey = evt.semanticKey || computeEventSemanticKey(evt);
    if ((id && seenIds.has(id)) || seenSemantic.has(semKey)) continue;
    if (id) seenIds.add(id);
    seenSemantic.add(semKey);
    out.push({ ...evt, semanticKey: semKey });
  }
  return out;
}
