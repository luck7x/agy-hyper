// Shared IPC & HTTP contract between agy-hyper Sidecar, Renderer (Stage 2A), and WebUI (Stage 2B).
// Zero external dependencies.

export const PROTOCOL_VERSION = 1;
export const HYPER_VERSION = '1.0.0';

// Upstream CDP Runtime.addBinding name (Renderer -> Sidecar)
export const HYPER_BINDING_NAME = '__agyHyperBinding';

// Downstream CDP Runtime.callFunctionOn receiver on globalThis (Sidecar -> Renderer)
export const HYPER_DISPATCH_GLOBAL = '__agyHyperDispatch';

// Frame coalescing interval for downstream CDP push batches
export const DOWNSTREAM_COALESCE_MS = 16;

// Payload & idempotency limits
export const DEFAULT_MAX_PAYLOAD_BYTES = 262_144; // 256 KiB
export const PASTE_MAX_FILE_BYTES = 32 * 1024 * 1024; // 32 MiB raw decoded
export const PASTE_MAX_PAYLOAD_BYTES = 45 * 1024 * 1024; // Base64 + JSON envelope ceiling
export const FILE_ACTION_STANDARD_MAX_BYTES = 32_768; // Non-paste file actions
export const MAX_REQUEST_ID_LENGTH = 128;
export const MAX_IDEMPOTENCY_KEY_LENGTH = 128;
export const IDEMPOTENCY_TTL_MS = 60_000;
export const IDEMPOTENCY_CACHE_MAX = 1024;

export const RPC_METHOD_SPECS = Object.freeze({
  'settings.get': Object.freeze({ idempotent: true, sideEffect: false, maxBytes: 4096 }),
  'settings.set': Object.freeze({ idempotent: false, sideEffect: true, maxBytes: 65_536 }),
  'metrics.conversation': Object.freeze({ idempotent: true, sideEffect: false, maxBytes: 32_768 }),
  'metrics.dashboard': Object.freeze({ idempotent: true, sideEffect: false, maxBytes: 16_384 }),
  'progress.get': Object.freeze({ idempotent: true, sideEffect: false, maxBytes: 32_768 }),
  'translate.request': Object.freeze({ idempotent: false, sideEffect: true, maxBytes: 262_144 }),
  'translate.cancel': Object.freeze({ idempotent: true, sideEffect: false, maxBytes: 4096 }),
  'quota.get': Object.freeze({ idempotent: true, sideEffect: false, maxBytes: 8192 }),
  'quota.recordSample': Object.freeze({ idempotent: false, sideEffect: true, maxBytes: 65_536 }),
  'file.action': Object.freeze({ idempotent: false, sideEffect: true, maxBytes: PASTE_MAX_PAYLOAD_BYTES }),
  'file.openWithList': Object.freeze({ idempotent: true, sideEffect: false, maxBytes: 4096 }),
  'branch.exportMarkdown': Object.freeze({ idempotent: true, sideEffect: false, maxBytes: 16_384 }),
  'autoAllow.audit': Object.freeze({ idempotent: false, sideEffect: true, maxBytes: 32_768 }),
  'migrate.importPowertools': Object.freeze({ idempotent: false, sideEffect: true, maxBytes: 8192 }),
  'update.status': Object.freeze({ idempotent: true, sideEffect: false, maxBytes: 4096 }),
  'update.check': Object.freeze({ idempotent: true, sideEffect: false, maxBytes: 4096 }),
  'update.apply': Object.freeze({ idempotent: false, sideEffect: true, maxBytes: 4096 }),
  'scope.probe': Object.freeze({ idempotent: true, sideEffect: false, maxBytes: 8192 }),
  'health.ping': Object.freeze({ idempotent: true, sideEffect: false, maxBytes: 4096 })
});

export const RPC_METHODS = Object.freeze(Object.keys(RPC_METHOD_SPECS));
export const RPC_METHOD_SET = new Set(RPC_METHODS);

export const IDEMPOTENT_METHODS = Object.freeze(
  RPC_METHODS.filter(m => RPC_METHOD_SPECS[m].idempotent)
);

export const SIDE_EFFECT_METHODS = Object.freeze(
  RPC_METHODS.filter(m => RPC_METHOD_SPECS[m].sideEffect)
);

export const SIDE_EFFECT_METHOD_SET = new Set(SIDE_EFFECT_METHODS);

export const PUSH_EVENTS = Object.freeze({
  SETTINGS_UPDATED: 'settings:updated',
  TRANSLATE_CHUNK: 'translate:chunk',
  TRANSLATE_DONE: 'translate:done',
  TRANSLATE_ERROR: 'translate:error',
  QUOTA_UPDATED: 'quota:updated',
  SCOPE_READY: 'scope:ready',
  UPDATE_STATUS: 'update:status',
  HEALTH_PONG: 'health:pong'
});

export const PUSH_EVENT_NAMES = Object.freeze(Object.values(PUSH_EVENTS));
export const PUSH_EVENT_SET = new Set(PUSH_EVENT_NAMES);

export const HTTP_API_ROUTES = Object.freeze({
  PRELOAD: '/preload.js',
  ROOT: '/',
  STATUS: '/api/status',
  SETTINGS: '/api/settings',
  METRICS_DASHBOARD: '/api/metrics/dashboard',
  METRICS_CONVERSATION: '/api/metrics/conversation',
  PROGRESS: '/api/progress',
  QUOTA: '/api/quota',
  QUOTA_SAMPLE: '/api/quota/sample',
  OPEN_WITH: '/api/open-with',
  FILE_ACTION: '/api/file/action',
  BRANCH_EXPORT: '/api/branch/export',
  MIGRATE_POWERTOOLS: '/api/migrate/powertools',
  UPDATE_STATUS: '/api/update/status',
  UPDATE_CHECK: '/api/update/check',
  UPDATE_APPLY: '/api/update/apply'
});

export function isValidRequestId(id) {
  if (Number.isInteger(id)) return true;
  return typeof id === 'string' && id.length > 0 && id.length <= MAX_REQUEST_ID_LENGTH && !/[\x00-\x1f\x7f]/.test(id);
}

export function isValidIdempotencyKey(key) {
  return typeof key === 'string'
    && key.length > 0
    && key.length <= MAX_IDEMPOTENCY_KEY_LENGTH
    && !/[\x00-\x1f\x7f]/.test(key);
}

/**
 * Validates a raw JSON string payload arriving over `Runtime.bindingCalled`.
 * Returns `{ ok: true, request, spec }` or `{ ok: false, code, error, id }`.
 */
export function validateRpcEnvelope(rawPayload, { requireIdempotencyKey = false } = {}) {
  if (typeof rawPayload !== 'string' || !rawPayload) {
    return { ok: false, code: 'ERR_INVALID_PAYLOAD', error: 'Payload must be a non-empty JSON string', id: null };
  }
  if (rawPayload.length > PASTE_MAX_PAYLOAD_BYTES) {
    return { ok: false, code: 'ERR_PAYLOAD_TOO_LARGE', error: 'Payload exceeds global ceiling', id: null };
  }
  const byteLength = Buffer.byteLength(rawPayload, 'utf8');
  if (byteLength > PASTE_MAX_PAYLOAD_BYTES) {
    return { ok: false, code: 'ERR_PAYLOAD_TOO_LARGE', error: 'Payload byte size exceeds global ceiling', id: null };
  }

  let parsed;
  try {
    parsed = JSON.parse(rawPayload);
  } catch {
    return { ok: false, code: 'ERR_INVALID_JSON', error: 'Malformed JSON envelope', id: null };
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, code: 'ERR_INVALID_ENVELOPE', error: 'Envelope must be a JSON object', id: null };
  }

  const reqId = isValidRequestId(parsed.id) ? parsed.id : null;
  if (reqId === null) {
    return { ok: false, code: 'ERR_INVALID_ID', error: 'Invalid or missing request id', id: null };
  }

  const method = typeof parsed.method === 'string' ? parsed.method : '';
  if (!RPC_METHOD_SET.has(method)) {
    return { ok: false, code: 'ERR_METHOD_NOT_ALLOWED', error: `Method not whitelisted: ${method || '<empty>'}`, id: reqId };
  }

  const spec = RPC_METHOD_SPECS[method];
  if (byteLength > spec.maxBytes) {
    return {
      ok: false,
      code: 'ERR_PAYLOAD_TOO_LARGE',
      error: `Payload (${byteLength}B) exceeds limit (${spec.maxBytes}B) for ${method}`,
      id: reqId
    };
  }

  const params = parsed.params !== undefined
    ? parsed.params
    : (() => {
        const { id: _id, method: _m, idempotencyKey: _ik, ...rest } = parsed;
        return rest;
      })();

  if (params === null || typeof params !== 'object' || Array.isArray(params)) {
    return { ok: false, code: 'ERR_INVALID_PARAMS', error: 'Params must be an object', id: reqId };
  }

  if (method === 'file.action' && params.action !== 'savePastedText' && byteLength > FILE_ACTION_STANDARD_MAX_BYTES) {
    return {
      ok: false,
      code: 'ERR_PAYLOAD_TOO_LARGE',
      error: `file.action (${String(params.action || '')}) exceeds ${FILE_ACTION_STANDARD_MAX_BYTES}B limit`,
      id: reqId
    };
  }

  let idempotencyKey = null;
  if (parsed.idempotencyKey !== undefined && parsed.idempotencyKey !== null && parsed.idempotencyKey !== '') {
    if (!isValidIdempotencyKey(parsed.idempotencyKey)) {
      return { ok: false, code: 'ERR_INVALID_IDEMPOTENCY_KEY', error: 'Invalid idempotencyKey format', id: reqId };
    }
    idempotencyKey = parsed.idempotencyKey;
  } else if (spec.sideEffect && requireIdempotencyKey) {
    return { ok: false, code: 'ERR_MISSING_IDEMPOTENCY_KEY', error: `Side-effect method ${method} requires idempotencyKey`, id: reqId };
  }

  return {
    ok: true,
    spec,
    request: {
      id: reqId,
      method,
      params,
      idempotencyKey
    }
  };
}

/**
 * Helper for Stage 2A Renderer / clients to build valid envelopes.
 */
export function createRpcEnvelope(method, params = {}, { id, idempotencyKey } = {}) {
  if (!RPC_METHOD_SET.has(method)) {
    throw new Error(`Unsupported RPC method: ${method}`);
  }
  const spec = RPC_METHOD_SPECS[method];
  const resolvedId = id !== undefined ? id : Date.now();
  const resolvedKey = idempotencyKey || (spec.sideEffect ? `${method}:${resolvedId}:${Math.random().toString(36).slice(2, 10)}` : undefined);
  return {
    id: resolvedId,
    method,
    params,
    ...(resolvedKey ? { idempotencyKey: resolvedKey } : {})
  };
}
