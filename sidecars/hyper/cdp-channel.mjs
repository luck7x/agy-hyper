// Single lifecycle-managed CDP communication channel between Antigravity chat renderer and Sidecar.
// - Built-in global WebSocket client (zero npm dependencies)
// - Main chat target discovery (excludes ANTIGRAVITY_SIDECAR_WEB_PORT and /devtools/)
// - Tracks mainFrameId & isDefault === true execution contexts
// - Idempotent bootstrap bundle injection per trusted context
// - Strict Runtime.bindingCalled validation (origin + mainFrameId + defaultContext + whitelist + payload limits + side-effect idempotency)
// - 16 ms coalesced Runtime.callFunctionOn downstream push + queue/inflight cleanup on context destroy
// - Zero-pause Runtime.getProperties([[Scopes]]) + callFunctionOn fast path for native Mention scope helpers

import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import http from 'node:http';
import { homedir } from 'node:os';
import { join, posix, win32 } from 'node:path';
import {
  DOWNSTREAM_COALESCE_MS,
  HYPER_BINDING_NAME,
  HYPER_DISPATCH_GLOBAL,
  HYPER_VERSION,
  IDEMPOTENCY_CACHE_MAX,
  IDEMPOTENCY_TTL_MS,
  PUSH_EVENT_SET,
  validateRpcEnvelope
} from './protocol.mjs';

const VALID_IDENT_RE = /^[A-Za-z_$][\w$]*$/;
const HUB_TITLE_RE = /(?:(?:^| - |\(\d+\) )Antigravity(?:\s*(?:\([^)]+\)|\[[^\]]+\]))?|(?:\s|^)(?:\((?:SSH|WSL):\s*[^)]+\)|\[(?:SSH|WSL):\s*[^\]]+\]))$/i;
const HUB_PATH_RE = /^\/(?:c\/[^/?#]+|hyper|powertools|customizations|automations|onboarding|login|signin|welcome)(?:\/|$)/;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

const ANCHOR_EXPRESSION = `(() => {
  if (typeof globalThis.createFileRoute === 'function') return globalThis.createFileRoute;
  if (typeof globalThis.createLazyFileRoute === 'function') return globalThis.createLazyFileRoute;
  const router = globalThis.__TSR_ROUTER__;
  if (typeof router?.options?.routeTree?.options?.component === 'function') return router.options.routeTree.options.component;
  const root = typeof document !== 'undefined' ? document.getElementById('root') : null;
  if (root) {
    const key = Object.keys(root).find(k => k.startsWith('__reactContainer$') || k.startsWith('__reactFiber$'));
    let node = key ? root[key]?.current || root[key] : null;
    for (let i = 0; i < 64 && node; i += 1) {
      if (typeof node.elementType === 'function') return node.elementType;
      node = node.child || node.sibling;
    }
  }
  return null;
})()`;

export function resolveDevToolsPortFile({
  portFile,
  platform = process.platform,
  env = process.env,
  home = homedir()
} = {}) {
  if (portFile) return portFile;
  if (env?.ANTIGRAVITY_CDP_PORT_FILE) return env.ANTIGRAVITY_CDP_PORT_FILE;
  if (env?.AGY_BROWSER_ACTIVE_PORT_FILE) return env.AGY_BROWSER_ACTIVE_PORT_FILE;
  if (env?.ANTIGRAVITY_USER_DATA_DIR) {
    return (platform === 'win32' ? win32 : posix).join(env.ANTIGRAVITY_USER_DATA_DIR, 'DevToolsActivePort');
  }
  if (platform === 'win32') {
    const appData = env?.APPDATA || win32.join(home, 'AppData', 'Roaming');
    return win32.join(appData, 'Antigravity', 'DevToolsActivePort');
  }
  if (platform === 'darwin') {
    return posix.join(home, 'Library', 'Application Support', 'Antigravity', 'DevToolsActivePort');
  }
  const xdg = env?.XDG_CONFIG_HOME || posix.join(home, '.config');
  return posix.join(xdg, 'Antigravity', 'DevToolsActivePort');
}

export function isMainChatPageTarget(target, { sidecarWebPort = 0 } = {}) {
  if (!target || target.type !== 'page' || typeof target.url !== 'string') return false;
  if (/^devtools:\/\//i.test(target.url)) return false;

  let parsed;
  try {
    parsed = new URL(target.url);
  } catch {
    return false;
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
  if (!LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) return false;

  // Exclude our own Sidecar WebUI port and any /devtools/ inspector frame
  if (Number.isInteger(sidecarWebPort) && sidecarWebPort > 0 && Number(parsed.port) === sidecarWebPort) {
    return false;
  }
  if (parsed.pathname.startsWith('/devtools/')) {
    return false;
  }

  const title = String(target.title || '');
  return (
    HUB_TITLE_RE.test(title) ||
    HUB_PATH_RE.test(parsed.pathname) ||
    (parsed.pathname === '/' && /\bAntigravity\b/i.test(title))
  );
}

/**
 * Direct loopback HTTP JSON GET bypassing any ambient proxy variables (`agent: false`).
 */
export function fetchLoopbackTargets(port, { timeoutMs = 3000 } = {}) {
  return new Promise((resolvePromise, rejectPromise) => {
    const req = http.get(
      {
        hostname: '127.0.0.1',
        port,
        path: '/json/list',
        agent: false,
        timeout: timeoutMs
      },
      res => {
        if (res.statusCode !== 200) {
          res.resume();
          rejectPromise(new Error(`CDP /json/list returned HTTP ${res.statusCode}`));
          return;
        }
        const chunks = [];
        res.on('data', c => chunks.push(c));
        res.on('end', () => {
          try {
            const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            if (!Array.isArray(parsed)) {
              rejectPromise(new Error('CDP /json/list payload is not an array'));
              return;
            }
            resolvePromise(parsed);
          } catch (err) {
            rejectPromise(err);
          }
        });
      }
    );
    req.on('timeout', () => {
      req.destroy(new Error('CDP /json/list timed out'));
    });
    req.on('error', rejectPromise);
  });
}

export function connectCdpWebSocket(wsUrl, {
  WebSocketImpl = globalThis.WebSocket,
  connectTimeoutMs = 4000
} = {}) {
  if (typeof WebSocketImpl !== 'function') {
    return Promise.reject(new Error('Built-in WebSocket client is unavailable'));
  }
  return new Promise((resolvePromise, rejectPromise) => {
    const socket = new WebSocketImpl(wsUrl);
    const pending = new Map();
    const listeners = new Set();
    let seq = 0;
    let opened = false;

    const timer = setTimeout(() => {
      try { socket.close(); } catch {}
      rejectPromise(new Error('CDP WebSocket connection timed out'));
    }, connectTimeoutMs);
    timer.unref?.();

    const failAllPending = reason => {
      for (const entry of pending.values()) {
        clearTimeout(entry.timer);
        entry.reject(new Error(reason));
      }
      pending.clear();
    };

    socket.addEventListener('open', () => {
      opened = true;
      clearTimeout(timer);
      resolvePromise({
        socket,
        onEvent(fn) {
          listeners.add(fn);
          return () => { listeners.delete(fn); };
        },
        send(method, params = {}, timeoutMs = 8000) {
          // Hard architectural guard: zero V8 pause domain calls permitted
          if (String(method || '').startsWith('Debugger.')) {
            return Promise.reject(new Error(`Forbidden CDP domain call blocked: ${method}`));
          }
          if (socket.readyState !== 1 /* OPEN */) {
            return Promise.reject(new Error('CDP WebSocket is not open'));
          }
          return new Promise((res, rej) => {
            const id = ++seq;
            const cmdTimer = setTimeout(() => {
              pending.delete(id);
              rej(new Error(`CDP ${method} timed out after ${timeoutMs}ms`));
            }, timeoutMs);
            cmdTimer.unref?.();
            pending.set(id, { resolve: res, reject: rej, timer: cmdTimer });
            socket.send(JSON.stringify({ id, method, params }));
          });
        },
        close() {
          failAllPending('CDP WebSocket closed by sidecar');
          try { socket.close(); } catch {}
        }
      });
    });

    socket.addEventListener('error', err => {
      if (!opened) {
        clearTimeout(timer);
        rejectPromise(new Error(err?.message || 'CDP WebSocket connection failed'));
      }
    });

    socket.addEventListener('close', () => {
      clearTimeout(timer);
      failAllPending('CDP WebSocket disconnected');
      for (const listener of listeners) {
        try { listener({ method: '__socket.closed', params: {} }); } catch {}
      }
    });

    socket.addEventListener('message', event => {
      let msg;
      try {
        const raw = typeof event.data === 'string' ? event.data : Buffer.from(event.data).toString('utf8');
        msg = JSON.parse(raw);
      } catch {
        return;
      }
      if (msg && msg.id !== undefined && pending.has(msg.id)) {
        const entry = pending.get(msg.id);
        pending.delete(msg.id);
        clearTimeout(entry.timer);
        if (msg.error) {
          entry.reject(Object.assign(new Error(msg.error.message || 'CDP error'), { cdpCode: msg.error.code }));
        } else {
          entry.resolve(msg.result);
        }
        return;
      }
      for (const listener of listeners) {
        try { listener(msg); } catch {}
      }
    });
  });
}

/**
 * Zero-pause `Runtime.getProperties([[Scopes]])` + `Runtime.callFunctionOn` fast path
 * for resolving closed Closure-Compiler IIFE symbols onto `globalThis.__agyHyperScopeExports`.
 */
export async function exportScopeViaScopesFastPath(client, { contextId } = {}) {
  const objectGroup = `__agy_hyper_scopes_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  try {
    const anchor = await client.send('Runtime.evaluate', {
      expression: ANCHOR_EXPRESSION,
      ...(Number.isInteger(contextId) ? { contextId } : {}),
      returnByValue: false,
      silent: true,
      objectGroup
    });
    const anchorId = anchor?.result?.objectId;
    if (!anchorId) {
      return { ok: false, exported: 0, reason: 'anchor_missing', mode: 'scopes' };
    }

    const anchorProps = await client.send('Runtime.getProperties', {
      objectId: anchorId,
      ownProperties: false,
      generatePreview: false
    });
    const scopesProp = (anchorProps?.internalProperties || []).find(p => p.name === '[[Scopes]]');
    const scopesId = scopesProp?.value?.objectId;
    if (!scopesId) {
      return { ok: false, exported: 0, reason: 'scopes_missing', mode: 'scopes' };
    }

    const scopesList = await client.send('Runtime.getProperties', {
      objectId: scopesId,
      ownProperties: true,
      generatePreview: false
    });
    const closureScopes = (scopesList?.result || []).filter(entry =>
      entry?.value?.objectId &&
      (entry.value.subtype === 'internal#scope' || entry.value.type === 'object') &&
      typeof entry.value.description === 'string' &&
      entry.value.description.startsWith('Closure')
    );
    if (!closureScopes.length) {
      return { ok: false, exported: 0, reason: 'closure_scope_missing', mode: 'scopes' };
    }

    const copied = await client.send('Runtime.callFunctionOn', {
      objectId: anchorId,
      functionDeclaration: `function(...scopes) {
        const target = Object.create(null);
        for (const scope of scopes) {
          const bindings = scope && scope.object;
          if (!bindings) continue;
          for (const name of Object.keys(bindings)) {
            if (name.startsWith('__agy') || !${VALID_IDENT_RE}.test(name) || Object.hasOwn(target, name)) continue;
            const value = Object.getOwnPropertyDescriptor(bindings, name)?.value;
            if (typeof value === 'function' || (value && typeof value === 'object' && !Array.isArray(value))) {
              target[name] = value;
            }
          }
        }
        const count = Object.keys(target).length;
        if (count > 0) {
          globalThis.__agyHyperScopeExports = target;
          globalThis.__agyScopeExports = target;
        }
        return count;
      }`,
      arguments: closureScopes.map(s => ({ objectId: s.value.objectId })),
      returnByValue: true,
      silent: true
    });

    const exported = copied?.result?.value;
    if (!Number.isInteger(exported) || exported < 1) {
      return { ok: false, exported: 0, reason: 'scope_copy_failed', mode: 'scopes' };
    }
    return { ok: true, exported, scopes: closureScopes.length, mode: 'scopes' };
  } finally {
    await client.send('Runtime.releaseObjectGroup', { objectGroup }).catch(() => {});
  }
}

function buildDefaultBootstrapStub(expectedOrigin, initialSettings = {}) {
  const payload = JSON.stringify({
    version: HYPER_VERSION,
    bindingName: HYPER_BINDING_NAME,
    dispatchGlobal: HYPER_DISPATCH_GLOBAL,
    settings: initialSettings
  });
  return `(() => {
    if (location.origin !== ${JSON.stringify(expectedOrigin)} || window !== window.top) return false;
    const init = ${payload};
    if (!globalThis.${HYPER_DISPATCH_GLOBAL}) {
      const listeners = new Set();
      const pending = new Map();
      globalThis.${HYPER_DISPATCH_GLOBAL} = function(packet) {
        if (!packet || typeof packet !== 'object') return false;
        if (packet.kind === 'reply' && pending.has(packet.id)) {
          const entry = pending.get(packet.id);
          pending.delete(packet.id);
          if (packet.ok === false) entry.reject(Object.assign(new Error(packet.error || 'RPC failed'), { code: packet.code }));
          else entry.resolve(packet.result);
          return true;
        }
        for (const fn of listeners) {
          try { fn(packet); } catch {}
        }
        return true;
      };
      globalThis.__agyHyperBridge = {
        version: init.version,
        settings: init.settings,
        subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
        call(method, params = {}, opts = {}) {
          return new Promise((resolve, reject) => {
            const bind = globalThis.${HYPER_BINDING_NAME};
            if (typeof bind !== 'function') {
              reject(new Error('CDP binding unavailable'));
              return;
            }
            const id = opts.id ?? ('r-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8));
            const idempotencyKey = opts.idempotencyKey || (method + ':' + id);
            pending.set(id, { resolve, reject });
            bind(JSON.stringify({ id, method, params, idempotencyKey }));
          });
        }
      };
    } else if (globalThis.__agyHyperBridge) {
      globalThis.__agyHyperBridge.settings = init.settings;
    }
    return true;
  })()`;
}

function defaultCoalesceKey(eventName, data) {
  if (eventName === 'settings:updated') return 'settings:updated';
  if (eventName === 'quota:updated') return 'quota:updated';
  if (eventName === 'translate:chunk') return `translate:chunk:${data?.reqId || ''}`;
  return '';
}

export function createCdpChannel({
  sidecarWebPort = 0,
  portFile,
  getBootstrapSource = null,
  getInitialSettings = () => ({}),
  onRpc = async () => ({ ok: true }),
  onContextDestroyed = null,
  requireIdempotencyKey = false,
  coalesceMs = DOWNSTREAM_COALESCE_MS,
  pollIntervalMs = 4000,
  connectWebSocket = connectCdpWebSocket,
  listTargets = fetchLoopbackTargets,
  platform = process.platform,
  env = process.env,
  home = homedir(),
  now = Date.now
} = {}) {
  const resolvedPortFile = resolveDevToolsPortFile({ portFile, platform, env, home });

  // targetId -> session object
  const sessions = new Map();
  // `${targetId}:${method}:${idempotencyKey}` -> { expiresAt, promise, settledValue }
  const idempotencyCache = new Map();

  let stopped = false;
  let pollTimer = null;
  let polling = false;

  const stats = {
    attachedTargets: 0,
    rejectedBindings: 0,
    rejectedReasons: Object.create(null),
    dedupedSideEffects: 0,
    coalescedBatchesSent: 0,
    coalescedEventsSent: 0,
    destroyedContextCleanups: 0,
    injectionFailures: 0,
    skippedMissingBundle: 0
  };

  function recordRejection(reason) {
    stats.rejectedBindings++;
    stats.rejectedReasons[reason] = (stats.rejectedReasons[reason] || 0) + 1;
  }

  function pruneIdempotencyCache(nowMs) {
    for (const [k, entry] of idempotencyCache.entries()) {
      if (entry.expiresAt <= nowMs) idempotencyCache.delete(k);
    }
    while (idempotencyCache.size > IDEMPOTENCY_CACHE_MAX) {
      idempotencyCache.delete(idempotencyCache.keys().next().value);
    }
  }

  function resolveBootstrapSource(expectedOrigin) {
    if (typeof getBootstrapSource === 'function') {
      const provided = getBootstrapSource({ origin: expectedOrigin, settings: getInitialSettings() });
      // Explicit null or empty string from production loader means built bundle is missing — NEVER inject raw ESM or mark ready!
      if (provided === null || (typeof provided === 'string' && !provided.trim())) {
        return null;
      }
      return provided;
    }
    return buildDefaultBootstrapStub(expectedOrigin, getInitialSettings());
  }

  function buildWrappedBootstrap(expectedOrigin, baseBody) {
    if (typeof baseBody !== 'string' || !baseBody.trim()) return null;
    const trimmedBody = baseBody.trim().replace(/;\s*$/, '');
    const bundleHash = createHash('sha256').update(trimmedBody).digest('hex').slice(0, 16);
    return {
      bundleHash,
      expression: `(() => {
        if (location.origin !== ${JSON.stringify(expectedOrigin)} || window !== window.top) {
          return { ok: false, reason: 'origin_or_frame_mismatch' };
        }
        if (
          globalThis.__agyHyperBootHash === ${JSON.stringify(bundleHash)} &&
          typeof globalThis.${HYPER_DISPATCH_GLOBAL} === 'function'
        ) {
          return { ok: true, alreadyBooted: true };
        }
        ${trimmedBody};
        if (typeof globalThis.${HYPER_DISPATCH_GLOBAL} !== 'function') {
          return { ok: false, reason: 'dispatch_not_installed' };
        }
        globalThis.__agyHyperBootHash = ${JSON.stringify(bundleHash)};
        return { ok: true, alreadyBooted: false };
      })()`
    };
  }

  async function ensureReceiverObjectId(session, ctx) {
    if (ctx.receiverObjectId) return ctx.receiverObjectId;
    if (!session.trustedContexts.has(ctx.id)) return null;
    try {
      const res = await session.client.send('Runtime.evaluate', {
        expression: `typeof globalThis.${HYPER_DISPATCH_GLOBAL} === 'function' ? globalThis.${HYPER_DISPATCH_GLOBAL} : null`,
        contextId: ctx.id,
        returnByValue: false,
        silent: true,
        objectGroup: '__agy_hyper_rx'
      });
      const objId = res?.result?.objectId || null;
      if (objId && session.trustedContexts.has(ctx.id)) {
        ctx.receiverObjectId = objId;
      }
      return ctx.receiverObjectId;
    } catch {
      return null;
    }
  }

  async function deliverPacketToContext(session, ctx, packet) {
    if (!session.trustedContexts.has(ctx.id)) return false;
    let objectId = await ensureReceiverObjectId(session, ctx);
    if (objectId) {
      try {
        const res = await session.client.send('Runtime.callFunctionOn', {
          objectId,
          functionDeclaration: 'function(pkt) { return this(pkt); }',
          arguments: [{ value: packet }],
          returnByValue: true,
          silent: true
        });
        if (!res?.exceptionDetails) return true;
      } catch {
        // Stale receiver object handle — reset and retry once
      }
      ctx.receiverObjectId = null;
      objectId = await ensureReceiverObjectId(session, ctx);
      if (objectId) {
        try {
          const res = await session.client.send('Runtime.callFunctionOn', {
            objectId,
            functionDeclaration: 'function(pkt) { return this(pkt); }',
            arguments: [{ value: packet }],
            returnByValue: true,
            silent: true
          });
          if (!res?.exceptionDetails) return true;
        } catch {}
      }
    }
    return false;
  }

  async function flushContextPushQueue(session, ctx) {
    if (ctx.pushTimer) {
      clearTimeout(ctx.pushTimer);
      ctx.pushTimer = null;
    }
    if (!session.trustedContexts.has(ctx.id) || ctx.pushQueue.length === 0) {
      ctx.pushQueue.length = 0;
      return false;
    }
    const events = ctx.pushQueue.splice(0, ctx.pushQueue.length);
    const ok = await deliverPacketToContext(session, ctx, { kind: 'push', events });
    if (ok) {
      stats.coalescedBatchesSent++;
      stats.coalescedEventsSent += events.length;
    }
    return ok;
  }

  function destroyContextState(session, contextId, reason = 'context_destroyed') {
    const ctx = session.trustedContexts.get(contextId);
    if (!ctx) return;
    session.trustedContexts.delete(contextId);

    // 1. Immediately clear 16 ms coalescing timer & pending push queue
    if (ctx.pushTimer) {
      clearTimeout(ctx.pushTimer);
      ctx.pushTimer = null;
    }
    ctx.pushQueue.length = 0;

    // 2. Cancel all in-flight RPC AbortControllers bound to this context
    for (const ctrl of ctx.inflightAborts.values()) {
      try { ctrl.abort(reason); } catch {}
    }
    ctx.inflightAborts.clear();

    // 3. Release receiver remote object handle best-effort
    if (ctx.receiverObjectId) {
      const objId = ctx.receiverObjectId;
      ctx.receiverObjectId = null;
      void session.client.send('Runtime.releaseObject', { objectId: objId }).catch(() => {});
    }

    stats.destroyedContextCleanups++;
    if (typeof onContextDestroyed === 'function') {
      try { onContextDestroyed({ targetId: session.targetId, contextId, reason }); } catch {}
    }
  }

  async function syncNewDocumentScript(session, wrapped) {
    if (!wrapped || !session?.client || session.scriptBundleHash === wrapped.bundleHash) return;
    const prevId = session.scriptIdentifier;
    session.scriptBundleHash = wrapped.bundleHash;
    if (prevId) {
      session.scriptIdentifier = '';
      await session.client
        .send('Page.removeScriptToEvaluateOnNewDocument', { identifier: prevId })
        .catch(() => {});
    }
    const docRes = await session.client
      .send('Page.addScriptToEvaluateOnNewDocument', { source: wrapped.expression })
      .catch(() => null);
    session.scriptIdentifier = docRes?.identifier || '';
  }

  async function injectTrustedContext(session, ctx) {
    if (ctx.injecting || !session.trustedContexts.has(ctx.id)) return false;
    const src = resolveBootstrapSource(session.expectedOrigin);
    const wrapped = buildWrappedBootstrap(session.expectedOrigin, src);
    if (!wrapped) {
      stats.skippedMissingBundle++;
      return false;
    }
    if (ctx.injected && ctx.injectedHash === wrapped.bundleHash) return false;
    ctx.injecting = true;
    try {
      const evalRes = await session.client.send('Runtime.evaluate', {
        expression: wrapped.expression,
        contextId: ctx.id,
        returnByValue: true,
        silent: true
      });
      const val = evalRes?.result?.value;
      if (evalRes?.exceptionDetails || !val || val.ok !== true) {
        ctx.injected = false;
        ctx.injectedHash = '';
        stats.injectionFailures++;
        const exText = evalRes?.exceptionDetails?.exception?.description || evalRes?.exceptionDetails?.text || val?.reason || 'unknown';
        console.error(`[agy-hyper] CDP inject failed (target=${session.targetId}, ctx=${ctx.id}): ${exText}`);
        return false;
      }
      ctx.injected = true;
      ctx.injectedHash = wrapped.bundleHash;
      ctx.receiverObjectId = null;
      void syncNewDocumentScript(session, wrapped);
      if (session.trustedContexts.has(ctx.id)) {
        const currentSettings = getInitialSettings();
        if (currentSettings && typeof currentSettings === 'object') {
          enqueuePushEvent('settings:updated', currentSettings, {
            targetId: session.targetId,
            contextId: ctx.id
          });
        }
      }
      return true;
    } catch {
      ctx.injected = false;
      ctx.injectedHash = '';
      stats.injectionFailures++;
      return false;
    } finally {
      ctx.injecting = false;
    }
  }

  async function handleBindingCalled(session, event) {
    const params = event?.params;
    if (!params || params.name !== HYPER_BINDING_NAME) return;

    const contextId = params.executionContextId;
    const ctx = session.trustedContexts.get(contextId);

    // Strict origin + mainFrameId + defaultContext gate!
    if (!ctx || ctx.origin !== session.expectedOrigin || ctx.frameId !== session.mainFrameId || !ctx.isDefault) {
      recordRejection('untrusted_context');
      return;
    }

    const validated = validateRpcEnvelope(params.payload, { requireIdempotencyKey });
    if (!validated.ok) {
      recordRejection(validated.code || 'invalid_envelope');
      if (validated.id !== null) {
        await deliverPacketToContext(session, ctx, {
          kind: 'reply',
          id: validated.id,
          ok: false,
          code: validated.code,
          error: validated.error
        });
      }
      return;
    }

    const { request, spec } = validated;
    const nowMs = Number(now()) || Date.now();
    pruneIdempotencyCache(nowMs);

    // Built-in scope.probe handler using zero-Debugger [[Scopes]] fast path
    const runMethod = async signal => {
      if (request.method === 'scope.probe') {
        const res = await exportScopeViaScopesFastPath(session.client, { contextId });
        if (res.ok) {
          enqueuePushEvent('scope:ready', res, { targetId: session.targetId, contextId });
        }
        return res;
      }
      if (request.method === 'health.ping') {
        const pong = {
          ok: true,
          version: HYPER_VERSION,
          ts: Number(now()) || Date.now(),
          targetId: session.targetId,
          contextId
        };
        enqueuePushEvent('health:pong', pong, { targetId: session.targetId, contextId });
        return pong;
      }
      return await onRpc(request.method, request.params, {
        requestId: request.id,
        idempotencyKey: request.idempotencyKey,
        targetId: session.targetId,
        contextId,
        origin: session.expectedOrigin,
        signal,
        client: session.client
      });
    };

    const dedupKey = spec.sideEffect
      ? `${session.targetId}:${request.method}:${request.idempotencyKey || `req:${contextId}:${request.id}`}`
      : '';

    if (dedupKey && idempotencyCache.has(dedupKey)) {
      const existing = idempotencyCache.get(dedupKey);
      if (existing.expiresAt > nowMs) {
        stats.dedupedSideEffects++;
        try {
          const cachedResult = await existing.promise;
          await deliverPacketToContext(session, ctx, {
            kind: 'reply',
            id: request.id,
            ok: true,
            deduplicated: true,
            result: cachedResult
          });
        } catch (err) {
          await deliverPacketToContext(session, ctx, {
            kind: 'reply',
            id: request.id,
            ok: false,
            code: err?.code || 'ERR_RPC',
            error: err?.message || String(err)
          });
        }
        return;
      }
      idempotencyCache.delete(dedupKey);
    }

    const abortCtrl = new AbortController();
    const inflightToken = `${request.id}:${nowMs}:${Math.random()}`;
    ctx.inflightAborts.set(inflightToken, abortCtrl);

    const execPromise = runMethod(abortCtrl.signal);
    if (dedupKey) {
      idempotencyCache.set(dedupKey, {
        expiresAt: nowMs + IDEMPOTENCY_TTL_MS,
        promise: execPromise
      });
      execPromise.catch(() => {
        // Allow retry if the first execution failed with an error
        if (idempotencyCache.get(dedupKey)?.promise === execPromise) {
          idempotencyCache.delete(dedupKey);
        }
      });
    }

    try {
      const result = await execPromise;
      if (!session.trustedContexts.has(contextId)) return;
      await deliverPacketToContext(session, ctx, {
        kind: 'reply',
        id: request.id,
        ok: true,
        result
      });
    } catch (err) {
      if (!session.trustedContexts.has(contextId)) return;
      await deliverPacketToContext(session, ctx, {
        kind: 'reply',
        id: request.id,
        ok: false,
        code: err?.code || 'ERR_RPC',
        error: err?.message || String(err)
      });
    } finally {
      ctx.inflightAborts.delete(inflightToken);
    }
  }

  async function attachTarget(target) {
    if (stopped || !target?.id || !target?.webSocketDebuggerUrl) return null;
    const expectedOrigin = new URL(target.url).origin;

    const existing = sessions.get(target.id);
    if (existing) {
      if (existing.expectedOrigin === expectedOrigin && existing.wsUrl === target.webSocketDebuggerUrl) {
        return existing;
      }
      await detachTarget(target.id, 'target_reassigned');
    }

    const client = await connectWebSocket(target.webSocketDebuggerUrl);
    if (stopped) {
      client.close();
      return null;
    }

    const session = {
      targetId: target.id,
      title: String(target.title || ''),
      wsUrl: target.webSocketDebuggerUrl,
      expectedOrigin,
      mainFrameId: '',
      scriptIdentifier: '',
      scriptBundleHash: '',
      client,
      trustedContexts: new Map()
    };

    // Subscribe BEFORE Runtime.enable so synchronous executionContextCreated events are captured
    client.onEvent(event => {
      if (!event || typeof event.method !== 'string') return;

      if (event.method === '__socket.closed') {
        for (const cid of [...session.trustedContexts.keys()]) {
          destroyContextState(session, cid, 'socket_closed');
        }
        if (sessions.get(target.id) === session) {
          sessions.delete(target.id);
        }
        return;
      }

      if (event.method === 'Page.frameNavigated') {
        const frame = event.params?.frame;
        if (frame && !frame.parentId && (!session.mainFrameId || frame.id === session.mainFrameId)) {
          session.mainFrameId = frame.id;
          try {
            const nextOrigin = new URL(frame.url).origin;
            if (nextOrigin !== session.expectedOrigin) {
              for (const cid of [...session.trustedContexts.keys()]) {
                destroyContextState(session, cid, 'origin_changed');
              }
            }
          } catch {}
        }
        return;
      }

      if (event.method === 'Runtime.executionContextCreated') {
        const context = event.params?.context;
        if (!context || !Number.isInteger(context.id)) return;
        const isDefault = context.auxData?.isDefault === true;
        const frameId = context.auxData?.frameId || '';
        if (
          session.mainFrameId &&
          frameId === session.mainFrameId &&
          isDefault &&
          context.origin === session.expectedOrigin
        ) {
          // Clear any superseded top-frame default context on reload/navigation
          for (const oldId of [...session.trustedContexts.keys()]) {
            if (oldId !== context.id) {
              destroyContextState(session, oldId, 'context_superseded');
            }
          }
          const ctxRecord = {
            id: context.id,
            origin: context.origin,
            frameId,
            isDefault: true,
            injected: false,
            injectedHash: '',
            injecting: false,
            receiverObjectId: null,
            pushQueue: [],
            pushTimer: null,
            inflightAborts: new Map()
          };
          session.trustedContexts.set(context.id, ctxRecord);
          void injectTrustedContext(session, ctxRecord);
        }
        return;
      }

      if (event.method === 'Runtime.executionContextDestroyed') {
        const cid = event.params?.executionContextId;
        if (Number.isInteger(cid)) {
          destroyContextState(session, cid, 'executionContextDestroyed');
        }
        return;
      }

      if (event.method === 'Runtime.executionContextsCleared') {
        for (const cid of [...session.trustedContexts.keys()]) {
          destroyContextState(session, cid, 'executionContextsCleared');
        }
        return;
      }

      if (event.method === 'Runtime.bindingCalled') {
        void handleBindingCalled(session, event);
      }
    });

    try {
      const frameTreeRes = await client.send('Page.getFrameTree');
      session.mainFrameId = frameTreeRes?.frameTree?.frame?.id || '';
      if (!session.mainFrameId) {
        throw new Error('Page.getFrameTree did not return a main frame id');
      }

      await client.send('Page.enable');
      await client.send('Runtime.addBinding', { name: HYPER_BINDING_NAME });
      await client.send('Runtime.enable');

      const src = resolveBootstrapSource(expectedOrigin);
      const wrapped = buildWrappedBootstrap(expectedOrigin, src);
      if (wrapped) {
        await syncNewDocumentScript(session, wrapped);
      } else {
        stats.skippedMissingBundle++;
      }

      sessions.set(target.id, session);
      stats.attachedTargets++;

      for (const ctx of session.trustedContexts.values()) {
        await injectTrustedContext(session, ctx);
      }

      return session;
    } catch (err) {
      client.close();
      throw err;
    }
  }

  async function detachTarget(targetId, reason = 'detached') {
    const session = sessions.get(targetId);
    if (!session) return;
    sessions.delete(targetId);
    for (const cid of [...session.trustedContexts.keys()]) {
      destroyContextState(session, cid, reason);
    }
    if (session.scriptIdentifier) {
      await session.client
        .send('Page.removeScriptToEvaluateOnNewDocument', { identifier: session.scriptIdentifier })
        .catch(() => {});
    }
    session.client.close();
  }

  function enqueuePushEvent(eventName, data, {
    targetId = '',
    contextId = null,
    coalesceKey
  } = {}) {
    if (!PUSH_EVENT_SET.has(eventName)) {
      throw new Error(`Attempted to push non-whitelisted event: ${eventName}`);
    }
    const resolvedCoalesceKey = coalesceKey !== undefined ? coalesceKey : defaultCoalesceKey(eventName, data);
    let queuedCount = 0;

    for (const session of sessions.values()) {
      if (targetId && session.targetId !== targetId) continue;
      for (const ctx of session.trustedContexts.values()) {
        if (contextId !== null && ctx.id !== contextId) continue;
        const entry = {
          event: eventName,
          data,
          ts: Number(now()) || Date.now(),
          ...(resolvedCoalesceKey ? { _ck: resolvedCoalesceKey } : {})
        };

        if (resolvedCoalesceKey) {
          const existingIdx = ctx.pushQueue.findIndex(item => item._ck === resolvedCoalesceKey);
          if (existingIdx >= 0) {
            if (eventName === 'translate:chunk') {
              const prevDelta = ctx.pushQueue[existingIdx].data?.delta || '';
              entry.data = {
                ...data,
                delta: `${prevDelta}${data?.delta || ''}`
              };
            }
            ctx.pushQueue[existingIdx] = entry;
          } else {
            ctx.pushQueue.push(entry);
          }
        } else {
          ctx.pushQueue.push(entry);
        }

        queuedCount++;
        if (!ctx.pushTimer) {
          ctx.pushTimer = setTimeout(() => {
            void flushContextPushQueue(session, ctx).catch(() => {});
          }, Math.max(1, coalesceMs));
          ctx.pushTimer.unref?.();
        }
      }
    }
    return queuedCount;
  }

  async function flushAllQueues() {
    const tasks = [];
    for (const session of sessions.values()) {
      for (const ctx of session.trustedContexts.values()) {
        tasks.push(flushContextPushQueue(session, ctx));
      }
    }
    await Promise.allSettled(tasks);
  }

  async function pollTargetsOnce() {
    if (stopped || polling) return { ok: false, skipped: true };
    polling = true;
    try {
      if (!existsSync(resolvedPortFile)) {
        return { ok: false, reason: 'port_file_missing', portFile: resolvedPortFile };
      }
      const rawPort = readFileSync(resolvedPortFile, 'utf8').split(/\r?\n/)[0]?.trim();
      const port = Number(rawPort);
      if (!Number.isInteger(port) || port < 1 || port > 65535) {
        return { ok: false, reason: 'invalid_port' };
      }

      const allTargets = await listTargets(port);
      if (stopped) return { ok: false, reason: 'stopped' };

      const matching = allTargets.filter(t => isMainChatPageTarget(t, { sidecarWebPort }));
      const activeIds = new Set(matching.map(t => t.id));

      for (const existingId of [...sessions.keys()]) {
        if (!activeIds.has(existingId)) {
          await detachTarget(existingId, 'target_closed');
        }
      }

      for (const target of matching) {
        if (stopped) break;
        const existing = sessions.get(target.id);
        if (!existing) {
          await attachTarget(target).catch(() => null);
        } else {
          const src = resolveBootstrapSource(existing.expectedOrigin);
          const wrapped = buildWrappedBootstrap(existing.expectedOrigin, src);
          if (wrapped && wrapped.bundleHash !== existing.scriptBundleHash) {
            await syncNewDocumentScript(existing, wrapped);
            for (const ctx of existing.trustedContexts.values()) {
              await injectTrustedContext(existing, ctx).catch(() => false);
            }
          }
        }
      }

      return { ok: true, port, matchedTargets: matching.length, connectedSessions: sessions.size };
    } catch (err) {
      return { ok: false, reason: err?.message || 'poll_failed' };
    } finally {
      polling = false;
    }
  }

  function startPolling() {
    if (stopped || pollTimer) return;
    void pollTargetsOnce();
    if (pollIntervalMs > 0) {
      pollTimer = setInterval(() => {
        void pollTargetsOnce();
      }, pollIntervalMs);
      pollTimer.unref?.();
    }
  }

  function getStatus() {
    const activeTargets = [];
    for (const s of sessions.values()) {
      activeTargets.push({
        targetId: s.targetId,
        origin: s.expectedOrigin,
        mainFrameId: s.mainFrameId,
        trustedContextCount: s.trustedContexts.size
      });
    }
    return {
      connected: sessions.size > 0,
      sessionCount: sessions.size,
      portFile: resolvedPortFile,
      targets: activeTargets,
      stats: {
        ...stats,
        rejectedReasons: { ...stats.rejectedReasons }
      }
    };
  }

  async function stop() {
    if (stopped) return;
    stopped = true;
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    for (const targetId of [...sessions.keys()]) {
      await detachTarget(targetId, 'channel_stopped');
    }
    idempotencyCache.clear();
  }

  return {
    attachTarget,
    detachTarget,
    pollTargetsOnce,
    startPolling,
    pushEvent: enqueuePushEvent,
    flushAllQueues,
    probeScopes: (client, opts) => exportScopeViaScopesFastPath(client, opts),
    getStatus,
    stop
  };
}
