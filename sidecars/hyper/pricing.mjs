// Model pricing, Orchestrator planner/execution split pricing, cache savings,
// USD/multi-currency formatting, and weekly quota pool attribution.
// Zero external dependencies.

const OFFICIAL_SOURCE = 'https://aistudio.google.com/docs/pricing';
const PARTNER_SOURCE = 'https://cloud.google.com/model-garden/partner-models/pricing';
const VERIFIED_AT = '2026-11-19';

const DAY_DURATION_MS = 86_400_000;
export const WEEKLY_QUOTA_DURATION_MS = 7 * DAY_DURATION_MS;

// Official Standard API prices, USD per 1M tokens. Output includes thinking tokens.
export const BASELINE_RATES = Object.freeze([
  Object.freeze({
    model: 'gemini-carbon',
    input: 2,
    cache: 0.1,
    output: 10,
    until: '2026-12-01',
    next: Object.freeze({ input: 4, cache: 0.2, output: 20 }),
    source: OFFICIAL_SOURCE,
    verifiedAt: VERIFIED_AT
  }),
  Object.freeze({
    model: 'gemini-argon',
    input: 2,
    cache: 0.1,
    output: 10,
    until: '2026-12-01',
    next: Object.freeze({ input: 4, cache: 0.2, output: 20 }),
    source: OFFICIAL_SOURCE,
    verifiedAt: VERIFIED_AT
  }),
  Object.freeze({
    model: 'gemini-neon',
    input: 3,
    cache: 0.15,
    output: 15,
    source: OFFICIAL_SOURCE,
    verifiedAt: VERIFIED_AT
  }),
  Object.freeze({
    model: 'gemini-hydrogen',
    input: 1.5,
    cache: 0.075,
    output: 7.5,
    source: OFFICIAL_SOURCE,
    verifiedAt: VERIFIED_AT
  }),
  Object.freeze({
    model: 'gemini-helium',
    input: 1.5,
    cache: 0.075,
    output: 7.5,
    source: OFFICIAL_SOURCE,
    verifiedAt: '2026-12-19'
  }),
  Object.freeze({
    model: 'gemini-3.1-pro',
    input: 2,
    cache: 0.2,
    output: 12,
    source: OFFICIAL_SOURCE,
    verifiedAt: VERIFIED_AT
  }),
  Object.freeze({
    model: 'gemini-3.8-flash',
    input: 0.5,
    cache: 0.05,
    output: 3,
    source: OFFICIAL_SOURCE,
    verifiedAt: VERIFIED_AT
  }),
  Object.freeze({
    model: 'gemini-3.7-flash',
    input: 0.5,
    cache: 0.05,
    output: 3,
    source: OFFICIAL_SOURCE,
    verifiedAt: VERIFIED_AT
  }),
  Object.freeze({
    model: 'gemini-3.6-flash',
    input: 0.5,
    cache: 0.05,
    output: 3,
    source: OFFICIAL_SOURCE,
    verifiedAt: VERIFIED_AT
  }),
  Object.freeze({
    model: 'gemini-3.5-flash',
    input: 0.5,
    cache: 0.05,
    output: 3,
    source: OFFICIAL_SOURCE,
    verifiedAt: VERIFIED_AT
  }),
  Object.freeze({
    model: 'claude-opus-5-5',
    input: 4,
    cache: 0.2,
    output: 20,
    cacheWrite: 5,
    cacheWriteTtl: '5m',
    source: PARTNER_SOURCE,
    verifiedAt: VERIFIED_AT
  }),
  Object.freeze({
    model: 'claude-sonnet-5-5',
    input: 2,
    cache: 0.1,
    output: 10,
    cacheWrite: 2.5,
    cacheWriteTtl: '5m',
    source: PARTNER_SOURCE,
    verifiedAt: VERIFIED_AT
  }),
  Object.freeze({
    model: 'claude-opus-4-6',
    input: 5,
    cache: 0.5,
    output: 25,
    source: PARTNER_SOURCE,
    verifiedAt: VERIFIED_AT
  }),
  Object.freeze({
    model: 'claude-sonnet-4-6',
    input: 3,
    cache: 0.3,
    output: 15,
    source: PARTNER_SOURCE,
    verifiedAt: VERIFIED_AT
  })
]);

export function modelKey(label) {
  return String(label || '')
    .toLowerCase()
    .replace(/\([^)]*\)/g, '')
    .trim()
    .replace(/\s+/g, '-')
    .replace(/(claude-(?:opus|sonnet|haiku)-\d+)\.(\d+)/, '$1-$2');
}

export function canonicalRateModel(model) {
  return String(model || '').replace(/^gemini-4-(?=[a-z])/, 'gemini-');
}

/**
 * Resolves canonical pricing model key, honoring Orchestrator planner vs execution role split:
 * - `Orchestrator (Neon)` with `role === 'execution'` -> `'gemini-hydrogen'` ($1.5 / $0.075 / $7.5)
 * - `Orchestrator (Neon)` with `role === 'planner'` (or unset) -> `'gemini-neon'` ($3 / $0.15 / $15)
 * - `Orchestrator (Carbon)` with `role === 'execution'` -> `'gemini-hydrogen'`
 * - `Orchestrator (Carbon)` with `role === 'planner'` -> `'gemini-carbon'`
 */
export function pricingKey(request) {
  const raw = String(request?.model || request?.modelName || '').trim();
  if (/orchestrator/i.test(raw)) {
    if (request?.role === 'execution' && /^orchestrator\b/i.test(raw)) {
      return 'gemini-hydrogen';
    }
    const claude = raw.match(/claude[\s-]*(opus|sonnet|haiku)[\s-]*(\d+)[.-](\d+)/i);
    if (claude) return `claude-${claude[1].toLowerCase()}-${claude[2]}-${claude[3]}`;
    const gFlash = raw.match(/gemini[\s-]*(\d+(?:\.\d+)?)[\s-]*flash/i);
    if (gFlash) return `gemini-${gFlash[1]}-flash`;
    if (/helium/i.test(raw)) return 'gemini-helium';
    if (/hydrogen/i.test(raw)) return 'gemini-hydrogen';
    if (/neon/i.test(raw)) return 'gemini-neon';
    if (/argon/i.test(raw)) return 'gemini-argon';
    if (/carbon/i.test(raw)) return 'gemini-carbon';
    if (request?.role === 'execution') return 'gemini-hydrogen';
    return 'gemini-carbon';
  }
  return canonicalRateModel(modelKey(raw));
}

export function modelIdentity(label = '') {
  const raw = String(label || '').trim();
  const effort = raw.match(/\((low|medium|high|xhigh|extra\s+high|max|minimal|thinking)\)|[-_\s](low|medium|high|xhigh|extra\s+high|max|minimal)$/i);
  const depth = (effort?.[1] || effort?.[2] || '').toLowerCase().replace(/^extra\s+high$/, 'xhigh');
  const orch = raw.match(/^orchestrator(?:\s*\(([^)]+)\)|\s+(.+))?$/i);
  if (orch) {
    const tail = (orch[1] || orch[2] || '')
      .replace(/\([^)]*\)/g, '')
      .replace(/\s+(low|medium|high|xhigh|extra\s+high|max|minimal|thinking)$/i, '')
      .trim()
      .toLowerCase();
    if (/claude/i.test(tail)) {
      const norm = tail.replace(/\s+/g, '-').replace(/(claude-(?:opus|sonnet|haiku)-\d+)\.(\d+)/, '$1-$2');
      return { id: `orchestrator-${norm}`, effort: depth };
    }
    const g4 = tail.match(/(?:gemini[\s-]*4[\s-]*)?(neon|carbon|argon|hydrogen|helium)$/);
    const variant = g4 ? g4[1] : tail.replace(/\s+/g, '-');
    const id = !variant || variant === 'carbon' ? 'gemini-pro-orchestrator' : `gemini-pro-orchestrator-${variant}`;
    return { id, effort: depth };
  }
  let id = raw
    .toLowerCase()
    .replace(/\([^)]*\)/g, '')
    .trim()
    .replace(/\s+/g, '-')
    .replace(/-(low|medium|high|xhigh|extra-high|max|minimal)$/, '');
  id = id.replace(/(claude-(?:opus|sonnet|haiku)-\d+)\.(\d+)/, '$1-$2');
  id = id.replace(/^gemini-4-(?=[a-z])/, 'gemini-');
  return { id, effort: depth };
}

export function shortModelName(label = '') {
  const raw = String(label || '').trim();
  if (!raw) return '';
  return raw
    .replace(/\s*\((?:low|medium|high|xhigh|extra\s+high|max|minimal|thinking)\)\s*/gi, '')
    .trim();
}

export function resolveRate(rate, { pricingMode = 'standard', date } = {}) {
  if (!rate) return null;
  const day = date || new Date().toISOString().slice(0, 10);
  const hasScheduled = Boolean(rate.until && rate.next);
  const standard = hasScheduled ? rate.next : rate;
  const promoActive = Boolean(hasScheduled && day < rate.until);
  const active = pricingMode === 'standard'
    ? standard
    : (hasScheduled && day >= rate.until ? rate.next : rate);
  return {
    active,
    standard,
    promo: hasScheduled ? rate : null,
    hasScheduled,
    promoActive,
    until: rate.until || null
  };
}

function findRateByKey(key, rates) {
  let rate = rates.find(candidate => key === candidate.model);
  if (!rate) {
    for (const candidate of rates) {
      if (key.startsWith(`${candidate.model}-`) && (!rate || candidate.model.length > rate.model.length)) {
        rate = candidate;
      }
    }
  }
  return rate || null;
}

export function resolveActiveRate(request, rates = BASELINE_RATES, options = {}) {
  if (!request || !Array.isArray(rates) || !rates.length) return null;
  const key = pricingKey(request);
  let rate = findRateByKey(key, rates);
  if (!rate) {
    if (/^gemini-4-[a-z]/.test(key)) {
      rate = findRateByKey(`gemini-${key.slice('gemini-4-'.length)}`, rates);
    } else if (/^gemini-(?!\d)[a-z]/.test(key)) {
      rate = findRateByKey(`gemini-4-${key.slice('gemini-'.length)}`, rates);
    }
  }
  if (!rate) return null;
  const date = request.timestampMs
    ? new Date(request.timestampMs).toISOString().slice(0, 10)
    : options?.date;
  const pricingMode = options?.pricingMode === 'promo' ? 'promo' : 'standard';
  return resolveRate(rate, { pricingMode, date })?.active || null;
}

export function estimateCost(request, rates = BASELINE_RATES, options = {}) {
  const active = resolveActiveRate(request, rates, options);
  if (!active) return null;
  const finite = val => (Number.isFinite(val) && val > 0 ? val : 0);
  const cost = (
    finite(request.inputTokens) * active.input +
    finite(request.cacheReadTokens) * active.cache +
    finite(request.outputTokens) * active.output
  ) / 1e6;
  return Number.isFinite(cost) ? cost : null;
}

export function estimateRequestsCost(requests = [], rates = BASELINE_RATES, options = {}) {
  let total = 0;
  let anyPriced = false;
  for (const req of Array.isArray(requests) ? requests : []) {
    const c = estimateCost(req, rates, options);
    if (c !== null) {
      total += c;
      anyPriced = true;
    }
  }
  return anyPriced ? total : 0;
}

export function estimateSingleCacheSavingsUsd(request, rates = BASELINE_RATES, options = {}) {
  const cacheRead = Number(request?.cacheReadTokens);
  if (!(Number.isFinite(cacheRead) && cacheRead > 0)) return 0;
  const active = resolveActiveRate(request, rates, options);
  if (!active || !Number.isFinite(active.input) || !Number.isFinite(active.cache)) return 0;
  const delta = Math.max(0, active.input - active.cache);
  return delta > 0 ? (cacheRead * delta) / 1e6 : 0;
}

export function estimateCacheSavingsUsd(requests = [], rates = BASELINE_RATES, options = {}) {
  let savings = 0;
  for (const req of Array.isArray(requests) ? requests : []) {
    savings += estimateSingleCacheSavingsUsd(req, rates, options);
  }
  return Number.isFinite(savings) && savings > 0 ? savings : 0;
}

export const CURRENCY_META = Object.freeze({
  USD: Object.freeze({ code: 'USD', symbol: '$', decimals: 2, fallback: 1, min: 1, max: 1, label: 'USD ($)' }),
  CNY: Object.freeze({ code: 'CNY', symbol: '¥', decimals: 2, fallback: 6.7, min: 3, max: 15, label: 'CNY (¥)' }),
  HKD: Object.freeze({ code: 'HKD', symbol: 'HK$', decimals: 2, fallback: 7.8, min: 4, max: 16, label: 'HKD (HK$)' }),
  TWD: Object.freeze({ code: 'TWD', symbol: 'NT$', decimals: 2, fallback: 32.5, min: 15, max: 65, label: 'TWD (NT$)' }),
  EUR: Object.freeze({ code: 'EUR', symbol: '€', decimals: 2, fallback: 0.92, min: 0.4, max: 2.5, label: 'EUR (€)' }),
  GBP: Object.freeze({ code: 'GBP', symbol: '£', decimals: 2, fallback: 0.79, min: 0.35, max: 2.0, label: 'GBP (£)' }),
  JPY: Object.freeze({ code: 'JPY', symbol: '¥', decimals: 0, fallback: 150, min: 50, max: 400, label: 'JPY (¥)' }),
  KRW: Object.freeze({ code: 'KRW', symbol: '₩', decimals: 0, fallback: 1380, min: 600, max: 3500, label: 'KRW (₩)' }),
  THB: Object.freeze({ code: 'THB', symbol: '฿', decimals: 2, fallback: 34.5, min: 15, max: 70, label: 'THB (฿)' }),
  SGD: Object.freeze({ code: 'SGD', symbol: 'S$', decimals: 2, fallback: 1.34, min: 0.6, max: 3.0, label: 'SGD (S$)' }),
  CAD: Object.freeze({ code: 'CAD', symbol: 'C$', decimals: 2, fallback: 1.38, min: 0.6, max: 3.0, label: 'CAD (C$)' }),
  AUD: Object.freeze({ code: 'AUD', symbol: 'A$', decimals: 2, fallback: 1.54, min: 0.7, max: 3.5, label: 'AUD (A$)' }),
  BRL: Object.freeze({ code: 'BRL', symbol: 'R$', decimals: 2, fallback: 5.8, min: 2, max: 15, label: 'BRL (R$)' }),
  TRY: Object.freeze({ code: 'TRY', symbol: '₺', decimals: 2, fallback: 34.5, min: 5, max: 200, label: 'TRY (₺)' }),
  VND: Object.freeze({ code: 'VND', symbol: '₫', decimals: 0, fallback: 25400, min: 10000, max: 60000, label: 'VND (₫)' }),
  RUB: Object.freeze({ code: 'RUB', symbol: '₽', decimals: 2, fallback: 96, min: 20, max: 400, label: 'RUB (₽)' })
});

export const DEFAULT_FX_RATES = Object.freeze(
  Object.fromEntries(
    Object.entries(CURRENCY_META)
      .filter(([code]) => code !== 'USD')
      .map(([code, meta]) => [code, meta.fallback])
  )
);

export function isValidFxRate(val, currency = 'CNY') {
  const meta = Object.hasOwn(CURRENCY_META, currency) ? CURRENCY_META[currency] : null;
  if (!meta) return false;
  return typeof val === 'number' && Number.isFinite(val) && val > 0 && val >= meta.min && val <= meta.max;
}

const stripTrailingZero = s => s.replace(/\.0+$|(\.\d*[1-9])0+$/, '$1');

export function formatCurrency(usdValue, currency = 'USD', fxRates = null) {
  if (usdValue == null || !Number.isFinite(Number(usdValue))) return '-';
  const code = Object.hasOwn(CURRENCY_META, currency) ? currency : 'USD';
  const meta = CURRENCY_META[code];
  let rate = 1;
  if (code !== 'USD') {
    const candidate = typeof fxRates === 'number'
      ? (code === 'CNY' ? fxRates : null)
      : fxRates?.[code];
    rate = isValidFxRate(candidate, code) ? candidate : meta.fallback;
  }
  const amt = Number(usdValue) * rate;
  const abs = Math.abs(amt);
  const sign = amt < 0 ? '-' : '';
  const sym = meta.symbol;
  if (meta.decimals === 0) {
    if (abs === 0) return `${sym}0`;
    if (abs >= 1) return `${sign}${sym}${Math.round(abs).toLocaleString('en-US')}`;
    if (abs >= 0.01) return `${sign}${sym}${stripTrailingZero(abs.toFixed(2))}`;
    return `${sign}< ${sym}0.01`;
  }
  return `${sign}${sym}${abs.toFixed(abs !== 0 && abs < 0.01 ? 4 : 2)}`;
}

export function formatUsd(usdValue) {
  return formatCurrency(usdValue, 'USD');
}

export function quotaPoolIdentity(groupName = '', bucketId = '') {
  const combined = `${groupName} ${bucketId}`;
  if (/argon/i.test(combined)) return { key: 'argon', label: 'Argon' };
  if (/claude|gpt|\b3p\b/i.test(combined)) return { key: 'claude', label: 'Claude / GPT' };
  if (/gemini/i.test(combined)) return { key: 'gemini', label: 'Gemini' };
  const clean = String(groupName || bucketId || 'quota').trim();
  const slug = clean.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'quota';
  return { key: slug, label: clean };
}

export function quotaPoolForModel(modelLabel = '', hasArgonPool = true) {
  const raw = String(modelLabel || '');
  if (/claude|gpt/i.test(raw)) return 'claude';
  if (hasArgonPool && /argon/i.test(raw)) return 'argon';
  if (/gemini|orchestrator/i.test(raw)) return 'gemini';
  return 'other';
}

export function resolveWeeklyQuotaWindow(options = {}) {
  const now = Number.isFinite(options?.now) ? options.now : Date.now();
  const rollingStart = now - WEEKLY_QUOTA_DURATION_MS;
  const samples = Array.isArray(options?.quotaSamples) ? options.quotaSamples : [];
  const filterEmail = typeof options?.email === 'string' && options.email.trim()
    ? options.email.trim().toLowerCase()
    : '';

  const pools = [];
  const poolMap = new Map();

  for (const s of samples) {
    if (!s || typeof s !== 'object') continue;
    const bucketId = String(s.bucketId || s.bucket_id || s.id || '');
    const email = String(s.accountEmail || s.account_email || '').trim().toLowerCase();
    if (filterEmail && email !== filterEmail) continue;
    const win = s.windowType || s.window_type || s.window || (/weekly/i.test(bucketId) ? 'weekly' : '5h');
    if (win !== 'weekly') continue;
    const resetTimeMs = Number(s.resetTimeMs ?? s.reset_time_ms);
    const remainingFraction = typeof (s.remainingFraction ?? s.remaining_fraction) === 'number'
      ? Math.max(0, Math.min(1, s.remainingFraction ?? s.remaining_fraction))
      : null;

    const { key, label } = quotaPoolIdentity('', bucketId);
    let state = 'unknown';
    let startMs = rollingStart;
    if (Number.isFinite(resetTimeMs) && resetTimeMs > 0) {
      if (resetTimeMs > now) {
        state = 'active';
        startMs = resetTimeMs - WEEKLY_QUOTA_DURATION_MS;
      } else {
        state = 'expired';
        startMs = Math.max(resetTimeMs, rollingStart);
      }
    } else if (remainingFraction !== null && remainingFraction >= 1) {
      state = 'unstarted';
      startMs = now;
    }

    const pool = { key, label, bucketId, remainingFraction, resetTimeMs: Number.isFinite(resetTimeMs) ? resetTimeMs : null, startMs, state };
    const existing = poolMap.get(key);
    if (!existing || (state === 'active' && existing.state !== 'active') || ((pool.resetTimeMs || 0) > (existing.resetTimeMs || 0))) {
      poolMap.set(key, pool);
    }
  }

  for (const pool of poolMap.values()) pools.push(pool);
  const activePools = pools.filter(p => p.state === 'active');
  const expiredPools = pools.filter(p => p.state === 'expired');

  let status = 'fallback';
  let start = rollingStart;
  let resetTimeMs = null;

  if (activePools.length > 0) {
    status = 'active';
    start = Math.min(...activePools.concat(expiredPools).map(p => p.startMs));
    resetTimeMs = Math.min(...activePools.map(p => p.resetTimeMs));
  } else if (expiredPools.some(p => p.resetTimeMs > rollingStart)) {
    status = 'expired';
    start = Math.min(...expiredPools.map(p => p.startMs));
  }

  const hasArgonPool = poolMap.has('argon');
  const poolStarts = Object.fromEntries([...poolMap.entries()].map(([k, p]) => [k, p.startMs]));

  return {
    start,
    end: now,
    resetTimeMs,
    status,
    hasArgonPool,
    pools,
    activePools,
    poolStarts
  };
}

export function dateRange(preset = 'weeklyQuota', now = Date.now(), custom = {}) {
  if (preset === 'weeklyQuota') return resolveWeeklyQuotaWindow({ ...custom, now });
  const startDate = new Date(now);
  startDate.setHours(0, 0, 0, 0);
  if (preset === 'today') return { start: +startDate, end: now, status: 'range', pools: [], poolStarts: {} };
  if (preset === '24h') return { start: now - DAY_DURATION_MS, end: now, status: 'range', pools: [], poolStarts: {} };
  if (preset === 'yesterday') {
    const until = +startDate;
    startDate.setDate(startDate.getDate() - 1);
    return { start: +startDate, end: until, status: 'range', pools: [], poolStarts: {} };
  }
  if (preset === 'week') {
    startDate.setDate(startDate.getDate() - ((startDate.getDay() + 6) % 7));
    return { start: +startDate, end: now, status: 'range', pools: [], poolStarts: {} };
  }
  if (preset === '7d') {
    startDate.setDate(startDate.getDate() - 6);
    return { start: +startDate, end: now, status: 'range', pools: [], poolStarts: {} };
  }
  if (preset === 'month') {
    startDate.setDate(1);
    return { start: +startDate, end: now, status: 'range', pools: [], poolStarts: {} };
  }
  if (preset === '30d') {
    startDate.setDate(startDate.getDate() - 29);
    return { start: +startDate, end: now, status: 'range', pools: [], poolStarts: {} };
  }
  if (preset === 'all') {
    return { start: 0, end: now, status: 'range', pools: [], poolStarts: {} };
  }
  return { start: now - WEEKLY_QUOTA_DURATION_MS, end: now, status: 'range', pools: [], poolStarts: {} };
}
