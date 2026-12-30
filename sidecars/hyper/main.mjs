// agy-hyper Sidecar entrypoint:
// - Serves Antigravity Sidecar SDK HTTP endpoints (ANTIGRAVITY_SIDECAR_WEB_PORT + ANTIGRAVITY_SIDECAR_UI_TOKEN)
// - Constant-time token auth (crypto.timingSafeEqual) on X-Sidecar-Token / ?token=
// - GET /preload.js, GET / (loads webui/index.html when present, or clean AUX_PANE placeholder HTML), /api/*
// - Orchestrates db-worker.mjs & translate-worker.mjs connected via direct MessageChannel
// - Wires single CDP channel (cdp-channel.mjs) and file-actions.mjs with graceful shutdown

import { timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MessageChannel, Worker } from 'node:worker_threads';
import {
  HTTP_API_ROUTES,
  HYPER_VERSION,
  PUSH_EVENTS
} from './protocol.mjs';
import {
  createSettingsStore,
  resolveAppDataDir,
  resolveHyperDataDir
} from './settings-store.mjs';
import { createFileActionsService } from './file-actions.mjs';
import { createCdpChannel } from './cdp-channel.mjs';
import { readPowertoolsSettingsForMigration } from './migrate-powertools.mjs';
import { createUpdater, guardStartupRollback, readInstalledVersion } from './updater.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = resolve(HERE, '..', '..');
const WEBUI_ROOT = join(HERE, 'webui');
const VALID_ACTIVE_CID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_~-]{0,127}$/;
const RAW_TRAVERSAL_RE = /(?:\x00|\\|%(?:00|5c|2e%2e|2e\.|\.%2e)|(?:^|\/)\.\.(?:\/|$))/i;

const STATIC_MIME_TYPES = Object.freeze({
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8'
});

function isContainedInWebuiRoot(realRoot, realCandidate) {
  const prefix = realRoot.endsWith(sep) ? realRoot : `${realRoot}${sep}`;
  if (process.platform === 'win32') {
    return realCandidate.toLowerCase().startsWith(prefix.toLowerCase());
  }
  return realCandidate.startsWith(prefix);
}

function findHostPreloadJs(env = process.env, home = homedir()) {
  const candidates = [
    env?.ANTIGRAVITY_APP_DATA_DIR && join(env.ANTIGRAVITY_APP_DATA_DIR, 'lib', 'node_modules', 'sidecar_sdk', 'preload.js'),
    join(home, '.gemini', 'antigravity', 'lib', 'node_modules', 'sidecar_sdk', 'preload.js')
  ].filter(Boolean);

  for (const p of candidates) {
    if (existsSync(p)) {
      try { return readFileSync(p, 'utf8'); } catch {}
    }
  }
  return '// Antigravity Sidecar SDK preload stub\n';
}

let loggedMissingBundle = false;

function loadRendererBootstrapBundle() {
  const builtPath = join(PLUGIN_ROOT, 'renderer', 'dist', 'bootstrap.min.js');
  if (existsSync(builtPath)) {
    try {
      const src = readFileSync(builtPath, 'utf8');
      if (src.trim()) {
        loggedMissingBundle = false;
        return src;
      }
    } catch {}
  }
  // Never fall back to raw ESM `renderer/bootstrap.js` inside CDP's classic IIFE wrapper!
  if (!loggedMissingBundle) {
    loggedMissingBundle = true;
    console.error(`[agy-hyper] Built renderer bundle missing at ${builtPath}; skipping CDP injection.`);
  }
  return null;
}

function isNonRootDirectory(dirPath) {
  if (typeof dirPath !== 'string' || !dirPath.trim()) return false;
  try {
    const resolved = resolve(dirPath.trim());
    if (dirname(resolved) === resolved) return false;
    return existsSync(resolved) && statSync(resolved).isDirectory();
  } catch {
    return false;
  }
}

function renderAuxPaneHtml({ version = HYPER_VERSION, language = 'zh-CN' } = {}) {
  const webuiIndexPath = join(HERE, 'webui', 'index.html');
  if (existsSync(webuiIndexPath)) {
    try {
      return readFileSync(webuiIndexPath, 'utf8');
    } catch {}
  }

  const isZh = String(language || 'zh-CN').startsWith('zh');
  const title = isZh ? 'Agy Hyper 运行中' : 'Agy Hyper Active';
  const subtitle = isZh
    ? '单通道 CDP 桥、一致性优先 WAL OLAP 引擎与零断点作用域探针已就绪。'
    : 'Single-channel CDP bridge, consistency-first WAL OLAP engine, and zero-pause scope probe are ready.';

  return `<!doctype html>
<html lang="${language}">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Agy Hyper</title>
  <script src="/preload.js"></script>
  <style>
    :root { color-scheme: light dark; }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      padding: 16px;
      background: var(--background, #0f172a);
      color: var(--foreground, #f8fafc);
      font: 13px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    }
    .card {
      border: 1px solid var(--border, rgba(148, 163, 184, 0.22));
      background: var(--card, rgba(30, 41, 59, 0.45));
      border-radius: 12px;
      padding: 16px;
      display: flex;
      flex-direction: column;
      gap: 10px;
    }
    .badge {
      display: inline-flex;
      align-items: center;
      gap: 8px;
      font-size: 12px;
      font-weight: 600;
      color: var(--muted-foreground, #94a3b8);
    }
    .dot {
      width: 8px;
      height: 8px;
      border-radius: 50%;
      background: #22c55e;
    }
    .dot[data-connected="false"] { background: #f59e0b; }
    h1 { margin: 0; font-size: 14px; font-weight: 600; }
    p { margin: 0; font-size: 12px; color: var(--muted-foreground, #94a3b8); }
    .meta {
      font: 11px/1.4 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      color: var(--muted-foreground, #94a3b8);
    }
  </style>
</head>
<body>
  <section class="card">
    <div class="badge"><span class="dot" id="dot"></span><span>Agy Hyper v${version}</span></div>
    <h1>${title}</h1>
    <p>${subtitle}</p>
    <div class="meta" id="meta">Checking sidecar status…</div>
  </section>
  <script>
    (() => {
      const token = new URLSearchParams(location.search).get('token') || '';
      const dot = document.getElementById('dot');
      const meta = document.getElementById('meta');
      async function refresh() {
        try {
          const res = await fetch('/api/status', {
            headers: token ? { 'X-Sidecar-Token': token } : {}
          });
          if (!res.ok) {
            meta.textContent = 'Auth status: HTTP ' + res.status;
            return;
          }
          const st = await res.json();
          dot.dataset.connected = String(Boolean(st.cdp?.connected));
          meta.textContent = 'CDP sessions: ' + (st.cdp?.sessionCount ?? 0) + ' | Enabled: ' + Boolean(st.settings?.enabled);
        } catch (err) {
          meta.textContent = 'Status check failed';
        }
      }
      void refresh();
    })();
  </script>
</body>
</html>`;
}

export function verifySidecarToken(providedToken, expectedToken) {
  const cleanExpected = typeof expectedToken === 'string' ? expectedToken.trim() : '';
  if (!cleanExpected) return false;
  const cleanProvided = typeof providedToken === 'string' ? providedToken : '';
  const a = Buffer.from(cleanProvided, 'utf8');
  const b = Buffer.from(cleanExpected, 'utf8');
  if (a.byteLength !== b.byteLength) return false;
  return timingSafeEqual(a, b);
}

function readJsonBody(req, maxBytes = 262_144) {
  return new Promise((resolvePromise, rejectPromise) => {
    const chunks = [];
    let bytes = 0;
    req.on('data', chunk => {
      bytes += chunk.byteLength;
      if (bytes > maxBytes) {
        rejectPromise(Object.assign(new Error('Request body too large'), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (bytes === 0) {
        resolvePromise({});
        return;
      }
      try {
        resolvePromise(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        rejectPromise(Object.assign(new Error('Malformed JSON request body'), { statusCode: 400 }));
      }
    });
    req.on('error', rejectPromise);
  });
}

function createWorkerRpcBridge(workerPath, workerData, { onPush } = {}) {
  const worker = new Worker(workerPath, { workerData });
  const pending = new Map();
  let seq = 0;

  worker.on('message', msg => {
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'push' && typeof onPush === 'function') {
      try {
        onPush(msg.event, msg.data, {
          targetId: msg.targetId || '',
          contextId: Number.isInteger(msg.contextId) ? msg.contextId : null
        });
      } catch {}
      return;
    }
    if (msg.id !== undefined && pending.has(msg.id)) {
      const entry = pending.get(msg.id);
      pending.delete(msg.id);
      clearTimeout(entry.timer);
      if (msg.ok === false) {
        entry.reject(Object.assign(new Error(msg.error || 'Worker RPC failed'), { code: msg.code }));
      } else {
        entry.resolve(msg.result);
      }
    }
  });

  const failAll = err => {
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(err);
    }
    pending.clear();
  };

  let exited = false;
  worker.on('error', err => failAll(err));
  worker.on('exit', code => {
    exited = true;
    if (code !== 0) failAll(new Error(`Worker exited with code ${code}`));
  });

  return {
    worker,
    call(action, payload = {}, timeoutMs = 20_000) {
      if (exited) return Promise.reject(new Error(`Worker already exited before ${action}`));
      return new Promise((res, rej) => {
        const id = ++seq;
        const timer = setTimeout(() => {
          pending.delete(id);
          rej(new Error(`Worker action ${action} timed out after ${timeoutMs}ms`));
        }, timeoutMs);
        timer.unref?.();
        pending.set(id, { resolve: res, reject: rej, timer });
        worker.postMessage({ id, action, payload });
      });
    },
    transferPort(type, port) {
      return new Promise((res, rej) => {
        const id = ++seq;
        const timer = setTimeout(() => {
          pending.delete(id);
          rej(new Error(`Worker port transfer ${type} timed out`));
        }, 5000);
        timer.unref?.();
        pending.set(id, { resolve: res, reject: rej, timer });
        worker.postMessage({ id, type, port }, [port]);
      });
    },
    async close() {
      if (exited) return;
      const exitWait = new Promise(resolveExit => {
        if (exited) {
          resolveExit(true);
          return;
        }
        const t = setTimeout(() => resolveExit(false), 600);
        t.unref?.();
        worker.once('exit', () => {
          clearTimeout(t);
          resolveExit(true);
        });
      });
      try {
        await this.call('shutdown', {}, 1500);
      } catch {}
      const cleanExited = await exitWait;
      if (!cleanExited && !exited) {
        await worker.terminate();
      }
    }
  };
}

export async function startHyperSidecar({
  port = Number(process.env.ANTIGRAVITY_SIDECAR_WEB_PORT || 0),
  token = process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN || '',
  dataDir,
  appDataDir,
  pluginDir = PLUGIN_ROOT,
  workspaceRoots = [],
  requireWorkspaceContainment = true,
  autoMigratePowertools = true,
  enableCdpPolling = true,
  enableAutoUpdateCheck = false,
  allowProcessRestart = false,
  updaterOptions = {},
  cdpOptions = {},
  env = process.env,
  home = homedir()
} = {}) {
  const resolvedAppDir = appDataDir ? resolve(appDataDir) : resolveAppDataDir({ env, home });
  const resolvedDataDir = resolveHyperDataDir({ dataDir, env, home });
  const resolvedHome = resolve(home);

  // Startup rollback safeguard: if a newly updated sidecar crashed before healthy boot twice, auto-restore
  try {
    const rb = guardStartupRollback({ pluginDir, dataDir: resolvedDataDir });
    if (rb?.rolledBack) {
      console.error(`[agy-hyper] Auto-rolled back failed update ${rb.fromVersion} -> ${rb.toVersion}`);
    }
  } catch {}

  const settingsStore = createSettingsStore({
    dataDir: resolvedDataDir,
    pluginDir,
    env,
    home
  });
  const initSettings = settingsStore.get();

  const explicitRoots = Array.isArray(workspaceRoots) ? workspaceRoots.filter(Boolean).map(r => resolve(String(r))) : [];
  const knownWorkspaceRoots = new Set(explicitRoots);
  // Authorize Antigravity's own artifact/brain and config read/preview trees
  knownWorkspaceRoots.add(join(resolvedAppDir, 'brain'));
  knownWorkspaceRoots.add(join(resolvedHome, '.gemini', 'config'));
  // In normal Sidecar boot (no explicit test root override), include current workspace cwd if non-root
  if (explicitRoots.length === 0) {
    const cwd = process.cwd();
    if (isNonRootDirectory(cwd)) {
      knownWorkspaceRoots.add(resolve(cwd));
    }
  }

  const registerTrustedProjectRoot = candidate => {
    if (isNonRootDirectory(candidate)) {
      knownWorkspaceRoots.add(resolve(candidate.trim()));
    }
  };

  const fileActions = createFileActionsService({
    dataDir: resolvedDataDir,
    getWorkspaceRoots: () => [...knownWorkspaceRoots],
    requireWorkspaceContainment,
    env,
    home
  });

  let cdpChannel = null;
  let lastActiveConversationId = '';
  let stopSidecarRef = null;

  const updater = createUpdater({
    pluginDir,
    dataDir: resolvedDataDir,
    currentVersion: readInstalledVersion(pluginDir, HYPER_VERSION),
    getSettings: () => settingsStore.get(),
    syncOptionalRules: () => settingsStore.syncRulesNow(),
    onStatusChange: status => {
      try { cdpChannel?.pushEvent(PUSH_EVENTS.UPDATE_STATUS, status); } catch {}
    },
    onFrontendUpdated: async () => {
      try { await cdpChannel?.pollTargetsOnce?.(); } catch {}
    },
    onRequestRestart: () => {
      if (!allowProcessRestart) return;
      const stopFn = typeof stopSidecarRef === 'function' ? stopSidecarRef : () => Promise.resolve();
      void Promise.resolve(stopFn()).finally(() => process.exit(0));
    },
    env,
    ...updaterOptions
  });

  const trackActiveConversationId = (rawCid, { fromCdp = false, isSubagent = false } = {}) => {
    if (isSubagent || typeof rawCid !== 'string') return;
    const trimmed = rawCid.trim();
    if (!VALID_ACTIVE_CID_RE.test(trimmed)) return;
    // Prefer live CDP chat tab signals; only accept HTTP fallback if no active conversation is known yet
    if (fromCdp || !lastActiveConversationId) {
      lastActiveConversationId = trimmed;
    }
  };

  // Spawn db-worker (sole writer to metrics.db) first and wait for it to finish WAL recovery & schema init
  // BEFORE spawning translate-worker so Windows SQLite WAL never races with an early read-only handle.
  const dbWorker = createWorkerRpcBridge(new URL('./db-worker.mjs', import.meta.url), {
    dataDir: resolvedDataDir,
    appDataDir: resolvedAppDir,
    home: resolvedHome,
    pricingMode: initSettings.pricingMode,
    includeCliUsage: initSettings.includeCliUsage,
    runMaintenanceOnBoot: true
  });

  const { port1, port2 } = new MessageChannel();
  await dbWorker.transferPort('init:translatePort', port1);

  const translateWorker = createWorkerRpcBridge(
    new URL('./translate-worker.mjs', import.meta.url),
    {
      dataDir: resolvedDataDir,
      metricsDbPath: join(resolvedDataDir, 'metrics.db'),
      settings: initSettings
    },
    {
      onPush(eventName, data, routeMeta = {}) {
        const pushOpts = {};
        if (routeMeta.targetId) pushOpts.targetId = routeMeta.targetId;
        if (Number.isInteger(routeMeta.contextId)) pushOpts.contextId = routeMeta.contextId;
        cdpChannel?.pushEvent(eventName, data, pushOpts);
      }
    }
  );

  await translateWorker.transferPort('init:dbPort', port2);

  /**
   * Unified honest Powertools migration: persists Powertools `settings.json` on the main
   * thread via `settingsStore.set(...)` BEFORE `db-worker` commits the `kv_meta` marker.
   */
  async function runPowertoolsMigration({ force = false } = {}) {
    if (!force) {
      const statusCheck = await dbWorker.call('migrate.status', {});
      if (statusCheck?.migrated) {
        return {
          ok: true,
          skipped: true,
          reason: 'already_migrated',
          marker: statusCheck.marker
        };
      }
    }

    const ptProbe = readPowertoolsSettingsForMigration({
      appDataDir: resolvedAppDir,
      env,
      home: resolvedHome
    });

    let settingsPersisted = false;
    let effectiveSettings = settingsStore.get();
    if (ptProbe.rawSettings && (force || !existsSync(settingsStore.settingsPath))) {
      effectiveSettings = settingsStore.set(ptProbe.rawSettings, { syncFiles: true });
      settingsPersisted = true;
      await Promise.allSettled([
        dbWorker.call('config.update', {
          pricingMode: effectiveSettings.pricingMode,
          includeCliUsage: effectiveSettings.includeCliUsage
        }),
        translateWorker.call('settings.update', effectiveSettings)
      ]);
      cdpChannel?.pushEvent(PUSH_EVENTS.SETTINGS_UPDATED, effectiveSettings);
    }

    return await dbWorker.call('migrate.importPowertools', {
      force: Boolean(force),
      effectiveSettings,
      settingsPersisted
    });
  }

  if (autoMigratePowertools) {
    try {
      await runPowertoolsMigration({ force: false });
    } catch {}
  }

  async function dispatchRpcMethod(method, params = {}, rpcMeta = null) {
    const fromCdp = Boolean(rpcMeta && rpcMeta.targetId && Number.isInteger(rpcMeta.contextId));
    const contextKey = fromCdp ? `${rpcMeta.targetId}:${rpcMeta.contextId}` : '';

    switch (method) {
      case 'settings.get':
        return settingsStore.get();
      case 'settings.set': {
        const patch = params.settings && typeof params.settings === 'object' ? params.settings : params;
        const updated = settingsStore.set(patch);
        await Promise.allSettled([
          dbWorker.call('config.update', {
            pricingMode: updated.pricingMode,
            includeCliUsage: updated.includeCliUsage
          }),
          translateWorker.call('settings.update', updated)
        ]);
        cdpChannel?.pushEvent(PUSH_EVENTS.SETTINGS_UPDATED, updated);
        return updated;
      }
      case 'metrics.conversation': {
        // NEVER trigger `translateWorker.conversation.switch` here: #20 subagent badges
        // and AUX WebUI history inspection call `metrics.conversation` and must never drop active chat translations!
        trackActiveConversationId(params.conversationId, { fromCdp, isSubagent: params.subagent === true });
        const res = await dbWorker.call('metrics.conversation', {
          conversationId: params.conversationId,
          force: params.force === true,
          ...(typeof params.source === 'string' ? { source: params.source } : {})
        });
        if (res?.projectPath) registerTrustedProjectRoot(res.projectPath);
        return res;
      }
      case 'metrics.dashboard': {
        const res = await dbWorker.call('metrics.dashboard', {
          range: params.range,
          email: params.email,
          includeCliUsage: params.includeCliUsage,
          scanBeforeQuery: params.scanBeforeQuery === true
        });
        if (Array.isArray(res?.projects)) {
          for (const proj of res.projects) {
            if (proj?.project_path) registerTrustedProjectRoot(proj.project_path);
          }
        }
        return res;
      }
      case 'progress.get':
        trackActiveConversationId(params.conversationId, { fromCdp });
        return await dbWorker.call('progress.get', {
          conversationId: params.conversationId
        });
      case 'translate.request': {
        trackActiveConversationId(params.conversationId, { fromCdp });
        const reqPayload = {
          reqId: params.reqId,
          text: params.text,
          conversationId: params.conversationId,
          targetLang: params.targetLang,
          engine: params.engine,
          model: params.model,
          category: params.category,
          contextKey,
          targetId: fromCdp ? rpcMeta.targetId : '',
          contextId: fromCdp ? rpcMeta.contextId : null
        };
        let onAbort = null;
        if (rpcMeta?.signal) {
          onAbort = () => {
            if (params.reqId) {
              void translateWorker.call('translate.cancel', { reqId: params.reqId, contextKey }).catch(() => {});
            }
          };
          if (rpcMeta.signal.aborted) {
            onAbort();
            return { ok: false, reqId: params.reqId, cancelled: true, code: 'ABORT_ERR', error: 'Context destroyed' };
          }
          rpcMeta.signal.addEventListener('abort', onAbort, { once: true });
        }
        try {
          return await translateWorker.call('translate.request', reqPayload);
        } finally {
          if (onAbort && rpcMeta?.signal) {
            rpcMeta.signal.removeEventListener('abort', onAbort);
          }
        }
      }
      case 'translate.cancel':
        return await translateWorker.call('translate.cancel', {
          reqId: params.reqId,
          conversationId: params.conversationId,
          contextKey,
          targetId: fromCdp ? rpcMeta.targetId : '',
          contextId: fromCdp ? rpcMeta.contextId : null
        });
      case 'quota.get':
        return await dbWorker.call('quota.get', { email: params.email });
      case 'quota.recordSample': {
        const res = await dbWorker.call('quota.recordSample', {
          sampleId: params.sampleId,
          accountEmail: params.accountEmail,
          bucketId: params.bucketId,
          windowType: params.windowType,
          window: params.window,
          remainingFraction: params.remainingFraction,
          resetTimeMs: params.resetTimeMs,
          active: params.active,
          observedAtMs: params.observedAtMs,
          payload: params.payload
        });
        cdpChannel?.pushEvent(PUSH_EVENTS.QUOTA_UPDATED, res);
        return res;
      }
      case 'file.openWithList':
        return { ok: true, apps: fileActions.listOpenWithApps({ force: params.force === true }) };
      case 'file.action':
        // Security invariant: strip any untrusted `workspaceRoots` parameter at RPC/HTTP boundary!
        return await fileActions.executeFileAction({
          action: params.action,
          uri: params.uri,
          path: params.path,
          appId: params.appId,
          line: params.line,
          column: params.column,
          base64: params.base64
        });
      case 'branch.exportMarkdown':
        return await dbWorker.call('branch.exportMarkdown', {
          conversationId: params.conversationId,
          includeTools: params.includeTools === true,
          includeThinking: params.includeThinking === true,
          title: params.title,
          turnLimit: params.turnLimit
        });
      case 'autoAllow.audit':
        return await dbWorker.call('autoAllow.audit', {
          conversationId: params.conversationId,
          stepIdentity: params.stepIdentity,
          requestId: params.requestId,
          actionKind: params.actionKind,
          kind: params.kind,
          summary: params.summary,
          scope: params.scope,
          turboOnly: params.turboOnly
        });
      case 'migrate.importPowertools':
        return await runPowertoolsMigration({ force: params.force === true });
      case 'update.status':
        return updater.getStatus();
      case 'update.check':
        return await updater.checkForUpdates({ force: params.force !== false });
      case 'update.apply':
        return await updater.applyUpdate();
      default:
        throw Object.assign(new Error(`Unsupported RPC method: ${method}`), { code: 'ERR_METHOD_NOT_ALLOWED' });
    }
  }

  let boundWebPort = Number.isInteger(port) && port > 0 ? port : 0;
  let httpServer = null;
  const preloadJs = findHostPreloadJs(env, home);

  if (Number.isInteger(port) && port >= 0) {
    httpServer = createServer(async (req, res) => {
      const rawUrl = String(req.url || '/');
      const rawPathOnly = rawUrl.split('?')[0].split('#')[0] || '/';
      let url;
      try {
        url = new URL(rawUrl, `http://127.0.0.1:${boundWebPort || 80}`);
      } catch {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: 'bad_request' }));
        return;
      }

      const isApiRoute = url.pathname === '/api' || url.pathname.startsWith('/api/');

      // Static SDK & WebUI asset handler (strictly before /api/* token guard)
      if (!isApiRoute) {
        if (RAW_TRAVERSAL_RE.test(rawPathOnly)) {
          res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
          res.end(JSON.stringify({ ok: false, error: 'forbidden' }));
          return;
        }

        let decodedPathname = '';
        try {
          decodedPathname = decodeURIComponent(rawPathOnly);
        } catch {
          res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
          res.end(JSON.stringify({ ok: false, error: 'forbidden' }));
          return;
        }

        if (
          decodedPathname.includes('\0') ||
          decodedPathname.includes('\\') ||
          decodedPathname.split('/').some(seg => seg === '..' || seg === '.')
        ) {
          res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
          res.end(JSON.stringify({ ok: false, error: 'forbidden' }));
          return;
        }

        if (req.method !== 'GET' && req.method !== 'HEAD') {
          res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
          res.end(JSON.stringify({ ok: false, error: 'not_found' }));
          return;
        }

        const isHead = req.method === 'HEAD';

        if (decodedPathname === HTTP_API_ROUTES.PRELOAD) {
          res.writeHead(200, {
            'Content-Type': 'application/javascript; charset=utf-8',
            'Cache-Control': 'no-store'
          });
          res.end(isHead ? undefined : preloadJs);
          return;
        }

        if (decodedPathname === HTTP_API_ROUTES.ROOT) {
          const cur = settingsStore.get();
          const html = renderAuxPaneHtml({ version: readInstalledVersion(pluginDir, HYPER_VERSION), language: cur.language });
          res.writeHead(200, {
            'Content-Type': 'text/html; charset=utf-8',
            'Cache-Control': 'no-store'
          });
          res.end(isHead ? undefined : html);
          return;
        }

        if (existsSync(WEBUI_ROOT)) {
          const relSubpath = decodedPathname.replace(/^\/+/, '');
          if (relSubpath) {
            const candidate = resolve(WEBUI_ROOT, relSubpath);
            let realRoot = '';
            try {
              realRoot = realpathSync(WEBUI_ROOT);
            } catch {}

            if (realRoot && existsSync(candidate)) {
              let realCandidate = '';
              try {
                realCandidate = realpathSync(candidate);
              } catch {}

              if (!realCandidate || !isContainedInWebuiRoot(realRoot, realCandidate)) {
                res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
                res.end(JSON.stringify({ ok: false, error: 'forbidden' }));
                return;
              }

              let st = null;
              try { st = statSync(realCandidate); } catch {}
              const mime = STATIC_MIME_TYPES[extname(realCandidate).toLowerCase()];
              if (st?.isFile() && mime) {
                res.writeHead(200, {
                  'Content-Type': mime,
                  'Cache-Control': 'no-store'
                });
                res.end(isHead ? undefined : readFileSync(realCandidate));
                return;
              }
            }
          }
        }

        res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(isHead ? undefined : JSON.stringify({ ok: false, error: 'not_found' }));
        return;
      }

      // All /api/* endpoints enforce constant-time X-Sidecar-Token / ?token= verification
      const headerVal = req.headers['x-sidecar-token'];
      const provided = String((Array.isArray(headerVal) ? headerVal[0] : headerVal) || url.searchParams.get('token') || '');
      if (!verifySidecarToken(provided, token)) {
        res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: 'unauthorized' }));
        return;
      }

      const sendJson = (code, payload) => {
        res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(payload));
      };

      try {
        if (req.method === 'GET' && url.pathname === HTTP_API_ROUTES.STATUS) {
          const cdpStatus = cdpChannel ? cdpChannel.getStatus() : null;
          sendJson(200, {
            ok: true,
            version: readInstalledVersion(pluginDir, HYPER_VERSION),
            activeConversationId: lastActiveConversationId,
            settings: settingsStore.get(),
            update: updater.getStatus(),
            cdp: cdpStatus ? { ...cdpStatus, activeConversationId: lastActiveConversationId } : null
          });
          return;
        }
        if (url.pathname === HTTP_API_ROUTES.SETTINGS) {
          if (req.method === 'GET') {
            sendJson(200, { ok: true, settings: settingsStore.get() });
            return;
          }
          if (req.method === 'POST') {
            const body = await readJsonBody(req, 65_536);
            const updated = await dispatchRpcMethod('settings.set', body);
            sendJson(200, { ok: true, settings: updated });
            return;
          }
        }
        if (req.method === 'GET' && url.pathname === HTTP_API_ROUTES.METRICS_DASHBOARD) {
          const range = url.searchParams.get('range') || settingsStore.get().overviewRange || 'weeklyQuota';
          const includeCli = url.searchParams.get('includeCli') !== '0';
          const scanBeforeQuery = url.searchParams.get('scan') === '1';
          const data = await dispatchRpcMethod('metrics.dashboard', {
            range,
            includeCliUsage: includeCli,
            scanBeforeQuery
          });
          sendJson(200, data);
          return;
        }
        if (req.method === 'GET' && url.pathname === HTTP_API_ROUTES.METRICS_CONVERSATION) {
          const conversationId = url.searchParams.get('conversationId') || '';
          const data = await dispatchRpcMethod('metrics.conversation', { conversationId });
          sendJson(200, data);
          return;
        }
        if (req.method === 'GET' && url.pathname === HTTP_API_ROUTES.PROGRESS) {
          const conversationId = url.searchParams.get('conversationId') || '';
          const data = await dispatchRpcMethod('progress.get', { conversationId });
          sendJson(200, data);
          return;
        }
        if (req.method === 'GET' && url.pathname === HTTP_API_ROUTES.QUOTA) {
          const email = url.searchParams.get('email') || '';
          const data = await dispatchRpcMethod('quota.get', { email });
          sendJson(200, data);
          return;
        }
        if (req.method === 'POST' && url.pathname === HTTP_API_ROUTES.QUOTA_SAMPLE) {
          const body = await readJsonBody(req, 65_536);
          const data = await dispatchRpcMethod('quota.recordSample', body);
          sendJson(200, data);
          return;
        }
        if (req.method === 'GET' && url.pathname === HTTP_API_ROUTES.OPEN_WITH) {
          const data = await dispatchRpcMethod('file.openWithList', { force: url.searchParams.get('force') === '1' });
          sendJson(200, data);
          return;
        }
        if (req.method === 'POST' && url.pathname === HTTP_API_ROUTES.FILE_ACTION) {
          const body = await readJsonBody(req, 65_536);
          const data = await dispatchRpcMethod('file.action', body);
          sendJson(200, data);
          return;
        }
        if (req.method === 'POST' && url.pathname === HTTP_API_ROUTES.BRANCH_EXPORT) {
          const body = await readJsonBody(req, 16_384);
          const data = await dispatchRpcMethod('branch.exportMarkdown', body);
          sendJson(200, data);
          return;
        }
        if (req.method === 'POST' && url.pathname === HTTP_API_ROUTES.MIGRATE_POWERTOOLS) {
          const body = await readJsonBody(req, 8192);
          const data = await dispatchRpcMethod('migrate.importPowertools', body);
          sendJson(200, data);
          return;
        }
        if (req.method === 'GET' && url.pathname === HTTP_API_ROUTES.UPDATE_STATUS) {
          sendJson(200, updater.getStatus());
          return;
        }
        if (req.method === 'POST' && url.pathname === HTTP_API_ROUTES.UPDATE_CHECK) {
          const body = await readJsonBody(req, 4096);
          const data = await updater.checkForUpdates({ force: body.force !== false });
          sendJson(200, data);
          return;
        }
        if (req.method === 'POST' && url.pathname === HTTP_API_ROUTES.UPDATE_APPLY) {
          const data = await updater.applyUpdate();
          sendJson(200, data);
          return;
        }

        sendJson(404, { ok: false, error: 'not_found' });
      } catch (err) {
        const status = Number.isInteger(err?.statusCode) ? err.statusCode : 500;
        sendJson(status, { ok: false, code: err?.code || 'ERR_INTERNAL', error: err?.message || 'Internal error' });
      }
    });

    if (port > 0 || cdpOptions.bindEphemeralHttp === true) {
      await new Promise((res, rej) => {
        httpServer.once('error', rej);
        httpServer.listen(port, '127.0.0.1', () => {
          boundWebPort = httpServer.address().port;
          res();
        });
      });
    }
  }

  cdpChannel = createCdpChannel({
    sidecarWebPort: boundWebPort,
    getBootstrapSource: () => loadRendererBootstrapBundle(),
    getInitialSettings: () => settingsStore.get(),
    onRpc: (method, params, rpcMeta) => dispatchRpcMethod(method, params, rpcMeta),
    onContextDestroyed: ({ targetId, contextId } = {}) => {
      if (targetId && Number.isInteger(contextId)) {
        void translateWorker
          .call('translate.cancel', {
            contextKey: `${targetId}:${contextId}`,
            targetId,
            contextId,
            clearContextState: true
          })
          .catch(() => {});
      }
    },
    env,
    home,
    ...cdpOptions
  });

  if (enableCdpPolling) {
    cdpChannel.startPolling();
  }

  updater.markBootHealthy();
  if (enableAutoUpdateCheck) {
    updater.startAutoCheck();
  }

  let stopped = false;
  async function stop() {
    if (stopped) return;
    stopped = true;
    updater.stop();
    await cdpChannel.stop();
    if (httpServer && httpServer.listening) {
      httpServer.closeIdleConnections?.();
      httpServer.closeAllConnections?.();
      await new Promise(done => httpServer.close(() => done()));
    }
    try { await translateWorker.close(); } catch {}
    try { await dbWorker.close(); } catch {}
  }
  stopSidecarRef = stop;

  return {
    version: readInstalledVersion(pluginDir, HYPER_VERSION),
    webPort: boundWebPort,
    webOrigin: boundWebPort ? `http://127.0.0.1:${boundWebPort}` : '',
    settingsStore,
    fileActions,
    updater,
    cdpChannel,
    dbWorker,
    translateWorker,
    dispatchRpcMethod,
    stop
  };
}

// Direct CLI / Antigravity Sidecar process execution
const isDirectRun = (() => {
  if (!process.argv[1]) return false;
  const norm = p => {
    let resolved = p;
    try { resolved = realpathSync(p); } catch {}
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  };
  return norm(fileURLToPath(import.meta.url)) === norm(process.argv[1]);
})();

if (isDirectRun) {
  const runtime = await startHyperSidecar({
    enableAutoUpdateCheck: true,
    allowProcessRestart: true
  });
  console.log(`[agy-hyper] v${runtime.version} ready (webPort=${runtime.webPort || 0})`);
  const shutdown = () => {
    void runtime.stop().finally(() => process.exit(0));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
