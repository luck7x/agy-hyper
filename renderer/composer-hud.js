// agy-hyper Composer HUD, QuotaStore, Paste Collapse & SSH Command Paste (Stage 2A: #9, #10, #11, #12, #13)
// - Single <agy-hyper-hud> Shadow DOM Web Component combining #9 contextRing, #10 speedStats, #11 composerQuota
// - Shared QuotaStore (3-pool gemini/claude/argon, hideClaudeQuota, +5% refill jump & 10-min settlement lag,
//   missing/account-switch guard never displaying fake 0%, dual retrieveUserQuotaSummary signatures, turn-end refresh)
// - #12 pasteCollapse (threshold 1000) + >20 MB / directory drop: single capture-phase paste/drop listener
// - #13 sshCommandPaste: shares capture-phase paste listener for input[data-testid="ssh-connect-host-input"]

export const OVERSIZED_DROP_THRESHOLD_BYTES = 20 * 1024 * 1024;
const INLINE_PASTE_MAX_BYTES = 1024 * 1024; // 1 MiB inline File, >1 MiB..32 MiB via savePastedText Mention
const PASTE_FILE_CEILING_BYTES = 32 * 1024 * 1024;
const QUOTA_PASSIVE_POLL_MS = 60 * 1000;
const TURN_FINISH_PASSIVE_MIN_GAP_MS = 15 * 1000;
const TURN_SETTLE_FOLLOWUP_MS = 16 * 1000;
const MANUAL_FORCE_COOLDOWN_MS = 30 * 1000;
const QUOTA_FAIL_BACKOFF_MS = 10 * 1000;
const REFILL_JUMP_DELTA = 0.05;

/**
 * #13 SSH Command Destination Parser.
 * Returns `null` for non-SSH normal paste (passthrough), `''` for malformed SSH command,
 * or `[user@]host[:port]` (stripping trailing commands, flags, or passwords).
 */
export function parseSshCommandDestination(rawText) {
  const input = String(rawText ?? '').trimStart();
  if (!/^ssh(?:\.exe)?(?=\s|$)/i.test(input)) return null;
  const line = input.split(/[\r\n]/, 1)[0].trimEnd();
  const match = /^(?:ssh(?:\.exe)?)[ \t]+(?:-p[ \t]*([0-9]{1,5})[ \t]+)?(?:--[ \t]+)?((?:[A-Za-z0-9_][A-Za-z0-9._-]*@)*)([A-Za-z0-9_][A-Za-z0-9._-]*|\[[0-9A-Fa-f:.]+(?:%[A-Za-z0-9._-]+)?\])(?::([0-9]{1,5}))?(?=[ \t]|$)/i.exec(line);
  if (!match) return '';
  const [, optionPort, user, host, destPort] = match;
  const port = Number(optionPort ?? destPort);
  if ((optionPort && destPort) || ((optionPort || destPort) && !(port >= 1 && port <= 65535))) return '';
  return `${user}${host}${port ? `:${port}` : ''}`;
}

export function composerPathToFileUri(rawPath) {
  const input = String(rawPath || '').trim();
  if (!input || /[\x00-\x1f\x7f]/.test(input) || /^(?:\\\\|\/\/)[?.][\\/]/.test(input)) return '';
  if (/^file:\/\//i.test(input)) {
    const clean = input.split('#')[0].split('?')[0];
    try {
      const u = new URL(clean);
      let host = (u.hostname || '').toLowerCase();
      if (host === 'localhost') host = '';
      const decoded = decodeURIComponent(u.pathname || '/').replace(/^\/([A-Za-z]):(?=\/|$)/, (_, d) => `/${d.toLowerCase()}:`);
      const segs = decoded.split('/').filter(Boolean);
      if (!segs.length) return '';
      if (/^[a-z]:$/i.test(segs[0])) {
        const drive = segs[0][0].toLowerCase();
        const rest = segs.slice(1).map(encodeURIComponent);
        return rest.length ? `file:///${drive}%3A/${rest.join('/')}` : '';
      }
      return `file://${host ? encodeURIComponent(host) : ''}/${segs.map(encodeURIComponent).join('/')}`;
    } catch {
      return '';
    }
  }
  const winDrive = /^([A-Za-z]):[\\/](.*)$/.exec(input);
  if (winDrive) {
    const drive = winDrive[1].toLowerCase();
    const segs = String(winDrive[2] || '').replace(/\\/g, '/').split('/').filter(Boolean).map(encodeURIComponent);
    return segs.length ? `file:///${drive}%3A/${segs.join('/')}` : '';
  }
  if (input.startsWith('/') && !input.startsWith('//')) {
    const segs = input.split('/').filter(Boolean).map(encodeURIComponent);
    return segs.length ? `file:///${segs.join('/')}` : '';
  }
  return '';
}

function isMediaFile(file) {
  return /^(?:image|audio|video)\//i.test(file?.type || '')
    || /\.(?:avif|bmp|gif|heic|heif|ico|jpe?g|png|svg|tiff?|webp|aac|flac|m4a|mp3|ogg|opus|wav|avi|m4v|mkv|mov|mp4|webm)$/i.test(file?.name || '');
}

export function partitionComposerTransferFiles(dataTransfer, {
  getPathForFile,
  maxBytes = OVERSIZED_DROP_THRESHOLD_BYTES,
  agentCanReadLocalPaths = false
} = {}) {
  const mentionRefs = [];
  const normalFiles = [];
  const files = Array.from(dataTransfer?.files || []);
  const items = Array.from(dataTransfer?.items || []).filter(i => !i?.kind || i.kind === 'file');
  const count = Math.max(files.length, items.length);
  const seen = new Set();

  for (let i = 0; i < count; i++) {
    const item = items[i] || null;
    let file = files[i] || null;
    if (!file && typeof item?.getAsFile === 'function') {
      try { file = item.getAsFile() || null; } catch {}
    }
    if (!file) continue;

    let entry = null;
    if (typeof item?.webkitGetAsEntry === 'function') {
      try { entry = item.webkitGetAsEntry() || null; } catch {}
    }
    const isDirectory = Boolean(entry?.isDirectory);
    const size = Number(file.size) || 0;
    const isOversized = !isDirectory && size > maxBytes;

    // Directories ALWAYS require verified Mention; >20 MB requires Mention when media or when native doesn't auto-mention
    const wantsMention = isDirectory || (isOversized && (isMediaFile(file) || !agentCanReadLocalPaths));
    if (!wantsMention) {
      normalFiles.push(file);
      continue;
    }

    let rawPath = '';
    if (typeof getPathForFile === 'function') {
      try { rawPath = String(getPathForFile(file) || ''); } catch {}
    }
    if (!rawPath && typeof file.path === 'string') rawPath = file.path;
    const uri = composerPathToFileUri(rawPath);
    if (!uri) {
      normalFiles.push(file);
      continue;
    }
    if (seen.has(uri)) continue;
    seen.add(uri);
    mentionRefs.push({
      uri,
      path: rawPath,
      name: String(file.name || rawPath.split(/[\\/]/).pop() || ''),
      isDirectory,
      size
    });
  }

  return { mentionRefs, normalFiles };
}

export function classifyQuotaPoolKey(group) {
  const name = String(group?.displayName || '').trim();
  const buckets = (Array.isArray(group?.buckets) ? group.buckets : []).map(b => String(b?.bucketId || '')).join(' ');
  const combined = `${name} ${buckets}`;
  if (/argon/i.test(combined)) return 'argon';
  if (/claude|gpt|openai|\b3p\b/i.test(combined)) return 'claude';
  return 'gemini';
}

function parseProtoResetTimeMs(resetTime) {
  if (!resetTime) return null;
  if (typeof resetTime === 'number' && Number.isFinite(resetTime)) return resetTime;
  if (typeof resetTime === 'string') {
    const parsed = Date.parse(resetTime);
    return Number.isFinite(parsed) ? parsed : null;
  }
  const sec = Number(resetTime.seconds);
  if (Number.isFinite(sec) && sec > 0) return Math.round(sec * 1000 + (Number(resetTime.nanos) || 0) / 1e6);
  return null;
}

/**
 * Shared 3-Pool QuotaStore (#11 composerQuota & #23 overviewQuota).
 * Enforces missing/account-switch guard (never displaying fake 0%), +5% refill jump detection,
 * host-internal retrieveUserQuotaSummary with strict Google-safe rate limits
 * (60s visible passive sync, >=15s turn-end gap, 30s manual forceRefresh cooldown, 10s fail backoff).
 */
let sharedQuotaStore = null;

export function getSharedQuotaStore(kernel) {
  if (sharedQuotaStore && sharedQuotaStore._kernel === kernel) return sharedQuotaStore;
  sharedQuotaStore = createQuotaStore(kernel);
  return sharedQuotaStore;
}

export function computeWeeklyPace(bucket, now = Date.now()) {
  if (!bucket || bucket.window !== 'weekly' || !Number.isFinite(now)) return null;
  const frac = Number(bucket.fraction);
  if (!Number.isFinite(frac) || frac < 0 || frac > 1) return null;
  const resetTimeMs = Number.isFinite(bucket.resetTimeMs) && bucket.resetTimeMs > now ? bucket.resetTimeMs : null;
  if (resetTimeMs === null) return null;
  const DAY_MS = 86_400_000;
  const SEVEN_DAYS_MS = 7 * DAY_MS;
  const EARLY_MS = 6 * 3_600_000;
  const EPS = 1e-9;
  const cycleStartMs = resetTimeMs - SEVEN_DAYS_MS;
  const cycleDurationMs = SEVEN_DAYS_MS;
  const elapsedMs = Math.max(0, Math.min(cycleDurationMs, now - cycleStartMs));
  const remainingMs = Math.max(0, resetTimeMs - now);
  const elapsedDays = elapsedMs / DAY_MS;
  const remainingDays = remainingMs / DAY_MS;
  const totalCycleDays = 7;
  const dayIndex = Math.min(totalCycleDays, Math.max(1, Math.floor(elapsedDays) + 1));
  const expectedRemainingFraction = Math.max(0, Math.min(1, remainingMs / cycleDurationMs));
  const usedFraction = Math.max(0, Math.min(1, 1 - frac));
  const deltaFraction = frac - expectedRemainingFraction;
  let status = 'steady';
  if (frac >= 0.999) status = 'untouched';
  else if (elapsedMs < EARLY_MS) status = 'early';
  else if (deltaFraction <= -0.10 + EPS) status = 'fast';
  else if (deltaFraction >= 0.05 - EPS) status = 'surplus';
  const isFinalDay = remainingDays > 0 && remainingDays < 1;
  const dailyBudgetFraction = remainingDays >= 1 ? frac / remainingDays : (remainingDays > 0 ? frac : 0);
  let projectedDaysLeft = null;
  if (elapsedMs >= EARLY_MS && usedFraction >= 0.02 - EPS && elapsedDays > 0) {
    const usedRatePerDay = usedFraction / elapsedDays;
    if (usedRatePerDay > 0) projectedDaysLeft = Math.min(99, frac / usedRatePerDay);
  }
  return {
    dayIndex,
    totalCycleDays,
    expectedRemainingFraction,
    deltaFraction,
    status,
    dailyBudgetFraction,
    isFinalDay,
    projectedDaysLeft,
    willLastUntilReset: projectedDaysLeft !== null && projectedDaysLeft >= remainingDays - EPS
  };
}

export function createQuotaStore(kernel, {
  nowFn = () => Date.now(),
  doc = globalThis.document
} = {}) {
  const listeners = new Set();
  const lastFractionByBucket = new Map();
  let inflight = null;
  let refreshEpoch = 0;
  let lastFetchedAt = 0;
  let lastForceRefreshAt = -Infinity;
  let lastFailedAt = 0;
  let turnEndTimer = null;
  let settleFollowupTimer = null;
  let activeEmail = '';
  let snapshot = null; // { email, fetchedAt, cached, pools: [{ key, displayName, fiveH, weekly }] }

  function poolsFractionSig(snap) {
    if (!snap?.pools?.length) return '';
    return snap.pools
      .map(p => `${p.key}:${p.fiveH ? p.fiveH.fraction.toFixed(4) : ''}/${p.weekly ? p.weekly.fraction.toFixed(4) : ''}`)
      .join('|');
  }

  function emit() {
    for (const fn of [...listeners]) {
      try { fn(snapshot); } catch {}
    }
    const primary = resolveForModel('');
    if (primary && Number.isFinite(primary.fraction)) {
      const pct = primary.fraction * 100;
      const tone = pct < 20 ? 'critical' : pct < 50 ? 'warning' : 'ok';
      kernel.bus.emit('quota:tone', tone);
    }
  }

  function normalizeGroups(rawGroups, email, nowMs) {
    if (!Array.isArray(rawGroups) || rawGroups.length === 0) return null;
    const pools = [];
    for (const g of rawGroups) {
      if (!g || typeof g !== 'object' || g.readFailed === true) continue;
      const key = classifyQuotaPoolKey(g);
      let fiveH = null;
      let weekly = null;

      for (const b of Array.isArray(g.buckets) ? g.buckets : []) {
        if (!b || b.disabled === true) continue;
        const rawFrac = b.remaining?.case === 'remainingFraction' ? b.remaining.value : b.remainingFraction;
        // Guard: missing/null/NaN remainingFraction MUST stay null, NEVER coerced to fake 0%!
        if (typeof rawFrac !== 'number' || !Number.isFinite(rawFrac)) continue;
        const fraction = Math.max(0, Math.min(1, rawFrac));
        const bucketId = String(b.bucketId || `${key}-bucket`);
        const winType = b.window === 'weekly' || /weekly/i.test(bucketId) ? 'weekly' : '5h';
        const rawReset = parseProtoResetTimeMs(b.resetTime) ?? (Number.isFinite(b.resetTimeMs) && b.resetTimeMs > 0 ? b.resetTimeMs : null);
        // P1: Keep missing resetTime (and untouched 100% empty-desc bucket) as null — NEVER synthesize fake future timestamps!
        const untouchedFull = fraction >= 1 && b.description === '';
        const resetTimeMs = (!untouchedFull && Number.isFinite(rawReset) && rawReset > 0) ? rawReset : null;

        const prevKey = `${email}::${bucketId}`;
        const prevFrac = lastFractionByBucket.get(prevKey);
        const refilled = typeof prevFrac === 'number' && (fraction - prevFrac) >= REFILL_JUMP_DELTA;
        lastFractionByBucket.set(prevKey, fraction);

        const entry = { bucketId, window: winType, fraction, resetTimeMs, refilled };
        if (winType === 'weekly') weekly = entry;
        else fiveH = entry;

        // Only persist samples that carry a real resetTimeMs so weekly billing cycle anchors are never polluted!
        if (resetTimeMs !== null) {
          void kernel.rpc('quota.recordSample', {
            accountEmail: email,
            bucketId,
            windowType: winType,
            remainingFraction: fraction,
            resetTimeMs,
            observedAtMs: nowMs
          }).catch(() => {});
        }
      }

      if (fiveH || weekly) {
        pools.push({
          key,
          displayName: String(g.displayName || key.toUpperCase()),
          fiveH,
          weekly
        });
      }
    }
    return pools.length ? pools : null;
  }

  function canPassiveRefresh(minGapMs = QUOTA_PASSIVE_POLL_MS) {
    if (kernel.disposed || inflight) return false;
    const nowMs = nowFn();
    if (lastFailedAt > 0 && (nowMs - lastFailedAt) < QUOTA_FAIL_BACKOFF_MS) return false;
    if (!snapshot) return true;
    return (nowMs - lastFetchedAt) >= minGapMs;
  }

  function getForceCooldownRemainingMs() {
    const rem = MANUAL_FORCE_COOLDOWN_MS - (nowFn() - lastForceRefreshAt);
    return rem > 0 ? Math.ceil(rem) : 0;
  }

  async function refresh({ forceRefresh = false } = {}) {
    if (kernel.disposed) return null;
    const nowStart = nowFn();
    const currentEmail = String(kernel.host?.capabilities?.()?.email || '').trim().toLowerCase();
    // Account-switch guard: bump epoch & invalidate stale account snapshot immediately!
    if (activeEmail && currentEmail && activeEmail !== currentEmail) {
      refreshEpoch++;
      inflight = null;
      snapshot = null;
      lastFetchedAt = 0;
      lastFailedAt = 0;
      emit();
    }
    activeEmail = currentEmail;

    // Hard Google-safe cooldown on manual forceRefresh: downgrade rapid retries inside 30s to passive cache read!
    const onForceCooldown = forceRefresh && (nowStart - lastForceRefreshAt) < MANUAL_FORCE_COOLDOWN_MS;
    const effectiveForce = Boolean(forceRefresh && !onForceCooldown);
    if (inflight && !effectiveForce) return inflight;
    if (effectiveForce) lastForceRefreshAt = nowStart;

    const reqEmail = currentEmail;
    const myEpoch = ++refreshEpoch;
    const isStaleAccount = () => {
      const liveNow = String(kernel.host?.capabilities?.()?.email || '').trim().toLowerCase();
      return myEpoch !== refreshEpoch || Boolean(reqEmail && liveNow && reqEmail !== liveNow) || Boolean(!reqEmail && liveNow);
    };

    const p = (async () => {
      try {
        const res = await kernel.host?.retrieveQuotaSummary?.({ forceRefresh: effectiveForce });
        if (isStaleAccount()) return snapshot;
        if (res?.response?.readFailed) {
          lastFailedAt = nowFn();
          snapshot = null;
          emit();
          return null;
        }
        const liveEmail = String(kernel.host?.capabilities?.()?.email || '').trim().toLowerCase() || reqEmail;
        const nowMs = nowFn();
        const pools = normalizeGroups(res?.response?.groups, liveEmail, nowMs);
        if (!pools) {
          if (!snapshot || snapshot.email !== liveEmail) {
            snapshot = null;
            emit();
          }
          return snapshot;
        }
        const isCached = Boolean(res?.cached);
        if (isCached) {
          lastFailedAt = nowMs;
        } else {
          lastFetchedAt = nowMs;
          lastFailedAt = 0;
        }
        snapshot = {
          email: liveEmail,
          fetchedAt: isCached && Number.isFinite(res?.fetchedAt) ? res.fetchedAt : nowMs,
          cached: isCached,
          pools
        };
        emit();
        return snapshot;
      } catch {
        lastFailedAt = nowFn();
        if (isStaleAccount()) return snapshot;
        try {
          const dbQuota = await kernel.rpc('quota.get', { email: reqEmail });
          // Re-verify active account AFTER await so stale fallback responses are discarded on account switch!
          if (isStaleAccount()) return snapshot;
          const liveEmail = String(kernel.host?.capabilities?.()?.email || '').trim().toLowerCase();
          if (!snapshot && Array.isArray(dbQuota?.samples) && dbQuota.samples.length) {
            const byPool = new Map();
            for (const s of dbQuota.samples) {
              if (typeof s.remainingFraction !== 'number' || !Number.isFinite(s.remainingFraction)) continue;
              const sampleEmail = String(s.accountEmail || '').trim().toLowerCase();
              if (liveEmail && sampleEmail !== liveEmail) continue;
              if (!liveEmail && sampleEmail) continue;
              const pKey = /argon/i.test(s.bucketId) ? 'argon' : (/claude|3p/i.test(s.bucketId) ? 'claude' : 'gemini');
              let rec = byPool.get(pKey);
              if (!rec) {
                rec = { key: pKey, displayName: pKey.toUpperCase(), fiveH: null, weekly: null };
                byPool.set(pKey, rec);
              }
              const w = s.windowType === 'weekly' ? 'weekly' : '5h';
              const rst = Number.isFinite(s.resetTimeMs) && s.resetTimeMs > 0 ? s.resetTimeMs : null;
              if (w === 'weekly' && !rec.weekly) rec.weekly = { bucketId: s.bucketId, window: 'weekly', fraction: s.remainingFraction, resetTimeMs: rst };
              if (w === '5h' && !rec.fiveH) rec.fiveH = { bucketId: s.bucketId, window: '5h', fraction: s.remainingFraction, resetTimeMs: rst };
            }
            const pools = [...byPool.values()].filter(x => x.fiveH || x.weekly);
            if (pools.length) {
              snapshot = { email: liveEmail || reqEmail, fetchedAt: nowFn(), cached: true, pools };
              emit();
            }
          }
        } catch {}
        return snapshot;
      }
    })().finally(() => {
      if (inflight === p) inflight = null;
    });
    inflight = p;
    return p;
  }

  function noteTurnStarted() {
    clearTimeout(settleFollowupTimer);
    settleFollowupTimer = null;
  }

  function noteTurnEnded() {
    clearTimeout(turnEndTimer);
    clearTimeout(settleFollowupTimer);
    settleFollowupTimer = null;
    const beforeSig = poolsFractionSig(snapshot);
    const elapsedSinceFetch = lastFetchedAt > 0 ? (nowFn() - lastFetchedAt) : Infinity;
    const delayMs = elapsedSinceFetch >= TURN_FINISH_PASSIVE_MIN_GAP_MS
      ? 1500
      : Math.max(1500, TURN_FINISH_PASSIVE_MIN_GAP_MS - elapsedSinceFetch);

    turnEndTimer = setTimeout(() => {
      turnEndTimer = null;
      if (kernel.disposed || doc?.hidden) return;
      void refresh({ forceRefresh: false }).then(nextSnap => {
        if (kernel.disposed || doc?.hidden || !nextSnap || nextSnap.cached) return;
        // If Google's backend had not settled the just-finished turn yet, schedule at most ONE passive follow-up 16s later.
        if (beforeSig && poolsFractionSig(nextSnap) === beforeSig) {
          clearTimeout(settleFollowupTimer);
          settleFollowupTimer = setTimeout(() => {
            settleFollowupTimer = null;
            if (kernel.disposed || doc?.hidden) return;
            if (canPassiveRefresh(TURN_FINISH_PASSIVE_MIN_GAP_MS)) {
              void refresh({ forceRefresh: false });
            }
          }, TURN_SETTLE_FOLLOWUP_MS);
          settleFollowupTimer?.unref?.();
        }
      });
    }, delayMs);
    turnEndTimer?.unref?.();
  }

  function getVisiblePools(settings = kernel.settings) {
    const liveEmail = String(kernel.host?.capabilities?.()?.email || '').trim().toLowerCase();
    if (!snapshot || (snapshot.email && liveEmail && snapshot.email !== liveEmail)) return [];
    return snapshot.pools.filter(p => !(settings?.hideClaudeQuota && p.key === 'claude'));
  }

  function resolveForModel(modelLabel = '', settings = kernel.settings) {
    const pools = getVisiblePools(settings);
    if (!pools.length) return null;
    const label = String(modelLabel || kernel.host?.capabilities?.()?.model || '');
    const want = /argon/i.test(label) && pools.some(p => p.key === 'argon')
      ? 'argon'
      : (/claude|gpt/i.test(label) && pools.some(p => p.key === 'claude') ? 'claude' : 'gemini');
    const pool = pools.find(p => p.key === want) || pools[0];
    if (!pool) return null;
    const winPref = settings?.composerQuotaWindow || 'both';
    const items = [];
    if (winPref === 'both') {
      if (pool.fiveH) items.push({ ...pool.fiveH, poolKey: pool.key, displayName: pool.displayName });
      if (pool.weekly) items.push({ ...pool.weekly, poolKey: pool.key, displayName: pool.displayName });
    } else if (winPref === '5h') {
      const pick = pool.fiveH || pool.weekly;
      if (pick) items.push({ ...pick, poolKey: pool.key, displayName: pool.displayName });
    } else if (winPref === 'weekly') {
      const pick = pool.weekly || pool.fiveH;
      if (pick) items.push({ ...pick, poolKey: pool.key, displayName: pool.displayName });
    } else {
      // 'auto': pick whichever window has tighter remaining quota (matches Powertools)
      const pick = (pool.fiveH && pool.weekly)
        ? (pool.weekly.fraction < pool.fiveH.fraction ? pool.weekly : pool.fiveH)
        : (pool.fiveH || pool.weekly);
      if (pick) items.push({ ...pick, poolKey: pool.key, displayName: pool.displayName });
    }
    if (!items.length) return null;
    const minFrac = Math.min(...items.map(i => i.fraction));
    return { fraction: minFrac, items, pool, fetchedAt: snapshot.fetchedAt, cached: Boolean(snapshot.cached) };
  }

  function subscribe(fn) {
    if (typeof fn !== 'function') return () => {};
    listeners.add(fn);
    return () => { listeners.delete(fn); };
  }

  function dispose() {
    clearTimeout(turnEndTimer);
    clearTimeout(settleFollowupTimer);
    turnEndTimer = null;
    settleFollowupTimer = null;
    listeners.clear();
  }

  return {
    _kernel: kernel,
    getSnapshot: () => snapshot,
    getLastFetchedAt: () => lastFetchedAt,
    getForceCooldownRemainingMs,
    canPassiveRefresh,
    getVisiblePools,
    resolveForModel,
    refresh,
    noteTurnStarted,
    noteTurnEnded,
    subscribe,
    dispose
  };
}

export function formatCompactTokens(n, unit = 'compact', lang = 'zh-CN') {
  const num = Number(n);
  if (!Number.isFinite(num) || num < 0) return '--';
  if (unit === 'zh' && String(lang).startsWith('zh')) {
    if (num >= 1e8) return `${(num / 1e8).toFixed(2).replace(/\.00$/, '')}亿`;
    if (num >= 1e4) return `${(num / 1e4).toFixed(1).replace(/\.0$/, '')}万`;
    return String(Math.round(num));
  }
  if (num >= 1e6) return `${(num / 1e6).toFixed(1)}M`;
  if (num >= 1e3) return `${(num / 1e3).toFixed(1)}k`;
  return String(Math.round(num));
}

function formatResetCountdown(resetMs, uiText, lang = 'zh-CN') {
  if (!Number.isFinite(resetMs) || resetMs <= 0) return '';
  const diff = resetMs - Date.now();
  if (diff <= 0) return uiText('即将重置', 'Resetting');
  const totalMin = Math.max(1, Math.ceil(diff / 60000));
  const days = Math.floor(totalMin / 1440);
  const hours = Math.floor((totalMin % 1440) / 60);
  const mins = totalMin % 60;
  if (String(lang || '').startsWith('zh')) {
    if (days > 0) return hours > 0 ? `${days}天${hours}小时后` : `${days}天后`;
    if (hours > 0) return mins > 0 ? `${hours}小时${mins}分后` : `${hours}小时后`;
    return `${mins}分后`;
  }
  if (days > 0) return hours > 0 ? `${days}d ${hours}h` : `${days}d`;
  if (hours > 0) return mins > 0 ? `${hours}h ${mins}m` : `${hours}h`;
  return `${mins}m`;
}

function formatSyncAge(fetchedAt, uiText) {
  if (!Number.isFinite(fetchedAt) || fetchedAt <= 0) return '';
  const sec = Math.max(0, Math.round((Date.now() - fetchedAt) / 1000));
  if (sec < 10) return uiText('刚刚同步', 'Synced just now');
  if (sec < 60) return uiText(`${sec}秒前同步`, `Synced ${sec}s ago`);
  const min = Math.floor(sec / 60);
  return uiText(`${min}分钟前同步`, `Synced ${min}m ago`);
}

function quotaSemanticColor(pct, semantic) {
  if (!semantic) return 'currentColor';
  if (pct < 20) return 'var(--error,var(--destructive,#ef4444))';
  if (pct < 50) return 'var(--warning,#f59e0b)';
  return 'var(--success,#22c55e)';
}

const HUD_SHADOW_CSS = `
:host{display:inline-flex;align-items:center;gap:2px;font:13px/1.25 var(--font-sans,system-ui,sans-serif);color:var(--muted-foreground,#94a3b8);font-variant-numeric:tabular-nums;user-select:none;flex-shrink:0}
.wrap{display:inline-flex;align-items:center;gap:2px}
.pill{display:inline-flex;align-items:center;gap:5px;height:26px;padding:0 7px;border:0;border-radius:6px;background:transparent;color:inherit;font:inherit;cursor:pointer;transition:background-color 120ms ease,color 120ms ease;white-space:nowrap}
.pill:hover,.pill:focus-visible{background:color-mix(in srgb,var(--foreground,#f8fafc) 8%,transparent);outline:none}
.pill[data-tone="normal"]:hover,.pill[data-tone="normal"]:focus-visible{color:var(--foreground,#f8fafc)}
.pill[data-tone="ok"]{color:var(--success,#22c55e)}
.pill[data-tone="warning"]{color:var(--warning,#f59e0b)}
.pill[data-tone="critical"]{color:var(--error,var(--destructive,#ef4444))}
.ring{width:16px;height:16px;transform:rotate(-90deg);flex-shrink:0}
.gauge,.qring{width:16px;height:16px;flex-shrink:0}
.qring-dual{width:17px;height:17px;flex-shrink:0}
.qpair{display:inline-flex;align-items:center;gap:4px;font-variant-numeric:tabular-nums}
.qslash{color:color-mix(in srgb,var(--muted-foreground,#94a3b8) 52%,transparent);font-size:0.86em}
.lbl{font-variant-numeric:tabular-nums;line-height:1.2}
`.trim();

function syncHudShadowStyle(hudEl) {
  const sr = hudEl?.shadowRoot;
  if (!sr) return;
  let st = sr.querySelector('style');
  if (!st) {
    st = hudEl.ownerDocument.createElement('style');
    sr.insertBefore(st, sr.firstChild || null);
  }
  if (st.textContent !== HUD_SHADOW_CSS) st.textContent = HUD_SHADOW_CSS;
}

function defineHudCustomElement(win) {
  const ce = win?.customElements;
  const Base = win?.HTMLElement;
  if (!ce || !Base) return false;
  if (ce.get('agy-hyper-hud')) return true;
  class AgyHyperHudElement extends Base {
    constructor() {
      super();
      const root = this.attachShadow({ mode: 'open' });
      const style = this.ownerDocument.createElement('style');
      style.textContent = HUD_SHADOW_CSS;
      const wrap = this.ownerDocument.createElement('div');
      wrap.className = 'wrap';
      root.appendChild(style);
      root.appendChild(wrap);
      this._wrap = wrap;
    }
  }
  ce.define('agy-hyper-hud', AgyHyperHudElement);
  return true;
}

export function createComposerHud(kernel, {
  doc = globalThis.document,
  win = globalThis.window || globalThis
} = {}) {
  let disposed = false;
  const quotaStore = getSharedQuotaStore(kernel);
  const hasCustomEl = defineHudCustomElement(win);
  const hudByModelEl = new Map();
  const convMetricsCache = new Map();
  let lastRunningByConv = new Map();
  let pollTimer = null;
  let internalDragActive = false;
  let bypassTransfer = false;

  const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
  const sigOpt = ctrl ? { capture: true, signal: ctrl.signal } : true;

  async function refreshConversationMetrics(cid, { force = false } = {}) {
    if (!cid || disposed) return null;
    const res = await kernel.fetchConversationMetrics(cid, { force });
    if (res && typeof res === 'object') {
      convMetricsCache.set(cid, res);
      syncHudInstances();
    }
    return res || convMetricsCache.get(cid) || null;
  }

  function openHudPopover(anchorEl, tab, cid, modelLabel) {
    const metrics = convMetricsCache.get(cid) || {};
    const s = kernel.settings;
    const uiText = kernel.uiText;

    kernel.portal.open({
      owner: `hud:${tab}:${cid}`,
      anchorEl,
      placement: 'top-start',
      width: 320,
      ariaLabel: uiText('会话与配额详情', 'Session & Quota Details'),
      render({ doc: d, close }) {
        const box = d.createElement('div');
        box.style.cssText = 'display:flex;flex-direction:column;gap:8px;padding:4px';

        const addHeader = text => {
          const h = d.createElement('div');
          h.style.cssText = 'font-weight:600;font-size:12.5px;display:flex;justify-content:space-between;align-items:center';
          h.textContent = text;
          box.appendChild(h);
        };
        const addKv = (k, v) => {
          const r = d.createElement('div');
          r.style.cssText = 'display:flex;justify-content:space-between;gap:12px;font-size:12px;font-variant-numeric:tabular-nums';
          const lk = d.createElement('span');
          lk.style.color = 'var(--muted-foreground,#94a3b8)';
          lk.textContent = k;
          const rv = d.createElement('span');
          rv.textContent = v;
          r.appendChild(lk);
          r.appendChild(rv);
          box.appendChild(r);
        };

        if (tab === 'context') {
          addHeader(uiText('上下文窗口 (#9)', 'Context Window (#9)'));
          const cw = metrics.contextWindow || {};
          const tel = metrics.telemetry || {};
          const used = typeof cw.usedTokens === 'number' ? cw.usedTokens : null;
          const sessionLim = s.sessionContextLimit ? (kernel.host?.getSessionContextLimit?.(cid) || 0) : 0;
          const max = sessionLim > 0 ? sessionLim : (Number(s.contextLimit) > 0 ? Number(s.contextLimit) : (Number(cw.maxTokens) || 0));
          const pct = used !== null && max > 0 ? `${Math.min(100, (used / max) * 100).toFixed(1)}%` : '--';
          addKv(uiText('当前占用', 'Used'), used === null ? '--' : (max > 0 ? `${formatCompactTokens(used, s.tokenUnit, s.language)} / ${formatCompactTokens(max, s.tokenUnit, s.language)} (${pct})` : formatCompactTokens(used, s.tokenUnit, s.language)));
          if (cw.latestCheckpoint?.summaryTokens > 0) {
            addKv(uiText('最近检查点摘要', 'Latest Checkpoint'), formatCompactTokens(cw.latestCheckpoint.summaryTokens, s.tokenUnit, s.language));
          }
          addKv(uiText('累计缓存命中', 'Cached Read'), formatCompactTokens(tel.totalCacheRead ?? cw.cacheReadTokens ?? 0, s.tokenUnit, s.language));

          if (Array.isArray(cw.categories) && cw.categories.length) {
            const sep = d.createElement('div');
            sep.style.cssText = 'height:1px;background:var(--border,rgba(148,163,184,.2));margin:2px 0';
            box.appendChild(sep);
            for (const cat of cw.categories.slice(0, 8)) {
              addKv(String(cat.label || cat.key || 'Section'), formatCompactTokens(cat.tokens || 0, s.tokenUnit, s.language));
            }
          }

          if (s.sessionContextLimit) {
            const limitBar = d.createElement('div');
            limitBar.style.cssText = 'display:flex;gap:4px;margin-top:4px';
            for (const [val, label] of [[0, 'Auto'], [256000, '256K'], [400000, '400K'], [500000, '500K'], [1000000, '1M']]) {
              const b = d.createElement('button');
              b.type = 'button';
              b.textContent = label;
              const active = (kernel.host?.getSessionContextLimit?.(cid) || 0) === val;
              b.style.cssText = `flex:1;padding:3px 0;border-radius:5px;border:1px solid var(--border,#334155);font-size:11px;cursor:pointer;background:${active ? 'var(--primary,#3b82f6)' : 'transparent'};color:${active ? '#fff' : 'inherit'}`;
              b.addEventListener('click', () => {
                kernel.host?.setSessionContextLimit?.(cid, val);
                syncHudInstances();
                close();
              });
              limitBar.appendChild(b);
            }
            box.appendChild(limitBar);
          }
        } else if (tab === 'speed') {
          addHeader(uiText('生成速度与延迟 (#10)', 'Speed & Latency (#10)'));
          const tel = metrics.telemetry || {};
          const events = Array.isArray(metrics.usageEvents) ? metrics.usageEvents.filter(e => e.kind === 'generation') : [];
          const lastEv = events.at(-1);
          const tpsVal = lastEv?.tps ?? tel.avgTps ?? null;
          const ttftVal = lastEv?.ttftMs ?? tel.avgTtftMs ?? null;
          addKv('TPS', tpsVal ? `${tpsVal} tok/s` : '--');
          addKv('TTFT', Number.isFinite(ttftVal) ? `${Math.round(ttftVal)} ms` : '--');
          addKv(uiText('总请求 / 错误', 'Requests / Errors'), `${tel.requestCount || 0} / ${tel.errorCount || 0}`);
          if (typeof tel.totalCostUsd === 'number') {
            addKv(uiText('预估费用 / 缓存节省', 'Est. Cost / Saved'), `$${tel.totalCostUsd.toFixed(3)} / $${Number(tel.cacheSavingsUsd || 0).toFixed(3)}`);
          }
        } else {
          const headRow = d.createElement('div');
          headRow.style.cssText = 'display:flex;justify-content:space-between;align-items:center;gap:8px;padding-bottom:2px';
          const hTitle = d.createElement('span');
          hTitle.style.cssText = 'font-weight:600;font-size:12.5px';
          hTitle.textContent = uiText('账号额度', 'Account Quota');
          headRow.appendChild(hTitle);

          const cdMs = quotaStore.getForceCooldownRemainingMs();
          const refreshBtn = d.createElement('button');
          refreshBtn.type = 'button';
          refreshBtn.setAttribute('data-testid', 'ah-quota-popover-refresh');
          refreshBtn.textContent = cdMs > 0
            ? uiText(`刷新 (${Math.ceil(cdMs / 1000)}s)`, `Refresh (${Math.ceil(cdMs / 1000)}s)`)
            : uiText('立即刷新', 'Refresh');
          refreshBtn.title = cdMs > 0
            ? uiText('为避免触发服务端限流，强制刷新冷却 30 秒，点击将读取最新安全缓存', 'Force refresh has a 30s rate-limit guard; clicking reads latest safe cache')
            : uiText('从 Antigravity 宿主服务实时刷新额度', 'Refresh live quota via Antigravity host service');
          refreshBtn.style.cssText = 'padding:2px 8px;border-radius:5px;border:1px solid var(--border,rgba(148,163,184,.25));background:transparent;color:var(--muted-foreground,#94a3b8);font-size:11px;cursor:pointer';
          refreshBtn.addEventListener('click', () => {
            refreshBtn.disabled = true;
            refreshBtn.textContent = uiText('同步中…', 'Syncing…');
            void quotaStore.refresh({ forceRefresh: true }).finally(() => { close(); });
          });
          headRow.appendChild(refreshBtn);
          box.appendChild(headRow);

          const pools = quotaStore.getVisiblePools(s);
          const resolvedCurrent = quotaStore.resolveForModel(modelLabel, s);
          const activeKey = resolvedCurrent?.pool?.key || '';
          const lang = s.language || 'zh-CN';
          const nowMs = Date.now();

          if (!pools.length) {
            const empty = d.createElement('div');
            empty.style.cssText = 'color:var(--muted-foreground,#94a3b8);font-size:12px;padding:6px 0';
            empty.textContent = uiText('暂无可用配额快照（账号切换或服务离线时不显示伪造 0%）', 'Quota unavailable (fake 0% suppressed during switch/offline)');
            box.appendChild(empty);
          } else {
            for (const pool of pools) {
              const isCurrent = Boolean(activeKey && pool.key === activeKey);
              const sec = d.createElement('div');
              sec.style.cssText = 'border-top:1px solid color-mix(in srgb,var(--border,rgba(148,163,184,.22)) 65%,transparent);padding-top:8px;display:flex;flex-direction:column;gap:7px';

              const pHead = d.createElement('div');
              pHead.style.cssText = 'display:flex;align-items:center;gap:6px';
              const dot = d.createElement('span');
              dot.style.cssText = `width:6px;height:6px;border-radius:9999px;flex-shrink:0;background:${isCurrent ? 'var(--primary,#3b82f6)' : 'color-mix(in srgb,var(--muted-foreground,#94a3b8) 45%,transparent)'}`;
              const pName = d.createElement('span');
              pName.style.cssText = `font-size:12.5px;font-weight:600;color:${isCurrent ? 'var(--foreground,#f8fafc)' : 'color-mix(in srgb,var(--foreground,#f8fafc) 82%,transparent)'}`;
              pName.textContent = pool.displayName;
              pHead.appendChild(dot);
              pHead.appendChild(pName);
              sec.appendChild(pHead);

              for (const b of [pool.fiveH, pool.weekly].filter(Boolean)) {
                const pct = Math.round(b.fraction * 100);
                const rst = formatResetCountdown(b.resetTimeMs, uiText, lang);
                const pctColor = pct < 20
                  ? 'var(--error,var(--destructive,#ef4444))'
                  : pct < 50
                    ? 'var(--warning,#f59e0b)'
                    : 'var(--success,#22c55e)';
                const barColor = pct < 20
                  ? 'var(--error,var(--destructive,#ef4444))'
                  : pct < 50
                    ? 'var(--warning,#f59e0b)'
                    : (isCurrent ? 'var(--success,#22c55e)' : 'color-mix(in srgb,var(--primary,#3b82f6) 65%,var(--muted-foreground,#94a3b8))');

                const bWrap = d.createElement('div');
                bWrap.style.cssText = 'display:flex;flex-direction:column;gap:4px;font-variant-numeric:tabular-nums';

                const bRow = d.createElement('div');
                bRow.style.cssText = 'display:flex;align-items:center;justify-content:space-between;gap:8px';
                const wLbl = d.createElement('span');
                wLbl.style.cssText = 'font-size:11.5px;color:var(--muted-foreground,#94a3b8)';
                wLbl.textContent = `${b.window === 'weekly' ? uiText('周配额', 'Weekly') : '5h'}${b.refilled ? ' ↑' : ''}`;
                const rSide = d.createElement('span');
                rSide.style.cssText = 'display:inline-flex;align-items:center;gap:8px';
                if (rst) {
                  const rTxt = d.createElement('span');
                  rTxt.style.cssText = 'font-size:11px;color:color-mix(in srgb,var(--muted-foreground,#94a3b8) 86%,transparent)';
                  rTxt.textContent = rst;
                  rSide.appendChild(rTxt);
                }
                const pTxt = d.createElement('span');
                pTxt.style.cssText = `font-size:12px;font-weight:600;min-width:2.6em;text-align:right;color:${pctColor}`;
                pTxt.textContent = `${pct}%`;
                rSide.appendChild(pTxt);
                bRow.appendChild(wLbl);
                bRow.appendChild(rSide);
                bWrap.appendChild(bRow);

                const pace = b.window === 'weekly' ? computeWeeklyPace(b, nowMs) : null;
                const activePace = pace && pace.status !== 'untouched' ? pace : null;

                const bar = d.createElement('div');
                bar.style.cssText = 'position:relative;width:100%;height:6px;border-radius:9999px;background:color-mix(in srgb,var(--foreground,#f8fafc) 11%,transparent)';
                if (pct > 0) {
                  const fill = d.createElement('div');
                  fill.style.cssText = `width:${pct}%;min-width:4px;height:100%;border-radius:9999px;background:${barColor};transition:width 200ms ease`;
                  bar.appendChild(fill);
                }
                if (activePace) {
                  const expectedPct = Math.min(98, Math.max(2, activePace.expectedRemainingFraction * 100));
                  const tick = d.createElement('span');
                  tick.title = uiText(`7 天匀速参考剩余 ${Math.round(expectedPct)}%`, `7-day linear pace target: ${Math.round(expectedPct)}% left`);
                  tick.style.cssText = `position:absolute;left:${expectedPct.toFixed(1)}%;top:-1.5px;bottom:-1.5px;width:1.5px;border-radius:1px;transform:translateX(-50%);background:color-mix(in srgb,var(--foreground,#f8fafc) 55%,transparent)`;
                  bar.appendChild(tick);
                }
                bWrap.appendChild(bar);

                if (activePace) {
                  const deltaPct = Math.round(Math.abs(activePace.deltaFraction) * 100);
                  const statusTxt = activePace.status === 'early'
                    ? uiText('周期刚开始', 'Cycle started')
                    : activePace.status === 'surplus'
                      ? uiText(`结余 +${deltaPct}%`, `+${deltaPct}% surplus`)
                      : activePace.status === 'fast'
                        ? uiText(`超前 ${deltaPct}%`, `${deltaPct}% over pace`)
                        : uiText('节奏平稳', 'Steady pace');
                  const statusCol = activePace.status === 'surplus'
                    ? 'var(--success,#22c55e)'
                    : activePace.status === 'fast'
                      ? 'var(--warning,#f59e0b)'
                      : 'var(--muted-foreground,#94a3b8)';
                  const p1 = d.createElement('div');
                  p1.style.cssText = 'display:flex;justify-content:space-between;font-size:11px;color:var(--muted-foreground,#94a3b8)';
                  const daySpan = d.createElement('span');
                  daySpan.textContent = uiText(`第 ${activePace.dayIndex} / ${activePace.totalCycleDays} 天`, `Day ${activePace.dayIndex} / ${activePace.totalCycleDays}`);
                  const stSpan = d.createElement('span');
                  stSpan.style.cssText = `font-weight:500;color:${statusCol}`;
                  stSpan.textContent = statusTxt;
                  p1.appendChild(daySpan);
                  p1.appendChild(stSpan);
                  bWrap.appendChild(p1);

                  if (activePace.status !== 'early') {
                    const dailyPct = activePace.dailyBudgetFraction * 100;
                    const dailyLabel = dailyPct > 0 && dailyPct < 1 ? '<1' : String(Math.round(dailyPct));
                    const p2 = d.createElement('div');
                    p2.style.cssText = 'display:flex;justify-content:space-between;font-size:11px;color:color-mix(in srgb,var(--muted-foreground,#94a3b8) 85%,transparent)';
                    const bSpan = d.createElement('span');
                    bSpan.textContent = activePace.isFinalDay
                      ? uiText(`最后一天剩余 ${pct}%`, `Final day: ${pct}% left`)
                      : uiText(`后续日均 ${dailyLabel}%/天`, `Avg ${dailyLabel}%/day left`);
                    p2.appendChild(bSpan);
                    if (activePace.projectedDaysLeft !== null) {
                      const prSpan = d.createElement('span');
                      prSpan.textContent = activePace.willLastUntilReset
                        ? uiText('预计可撑至重置', 'Lasts until reset')
                        : uiText(`预计可撑 ${activePace.projectedDaysLeft.toFixed(1)} 天`, `Est. ${activePace.projectedDaysLeft.toFixed(1)}d left`);
                      p2.appendChild(prSpan);
                    }
                    bWrap.appendChild(p2);
                  }
                }

                sec.appendChild(bWrap);
              }
              box.appendChild(sec);
            }
          }

          const foot = d.createElement('div');
          foot.style.cssText = 'border-top:1px solid color-mix(in srgb,var(--border,rgba(148,163,184,.22)) 65%,transparent);padding-top:7px;display:flex;align-items:center;justify-content:space-between;gap:8px;font-size:11px;color:var(--muted-foreground,#94a3b8)';
          const snap = quotaStore.getSnapshot();
          const ageSpan = d.createElement('span');
          ageSpan.textContent = snap?.fetchedAt
            ? `${formatSyncAge(snap.fetchedAt, uiText)}${snap.cached ? uiText(' (缓存)', ' (cached)') : ''}`
            : uiText('官方宿主通道', 'Host native channel');
          foot.appendChild(ageSpan);

          const openDash = d.createElement('button');
          openDash.type = 'button';
          openDash.textContent = uiText('用量看板 ›', 'Dashboard ›');
          openDash.style.cssText = 'border:0;background:transparent;color:var(--primary,#60a5fa);font-size:11.5px;cursor:pointer;padding:0';
          openDash.addEventListener('click', () => {
            close();
            void kernel.host?.getRouter?.()?.navigate?.({ to: '/hyper' });
          });
          foot.appendChild(openDash);
          box.appendChild(foot);
        }
        return box;
      }
    });
  }

  function mkSvg(tag, attrs = {}) {
    const ns = 'http://www.w3.org/2000/svg';
    const el = doc.createElementNS ? doc.createElementNS(ns, tag) : doc.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (v !== undefined && v !== null) el.setAttribute(k, String(v));
    }
    return el;
  }

  function buildSpeedDialSvg(tps) {
    // Powertools-inspired circular speedometer dial with logarithmic rotating needle (-105deg..+105deg)
    const deg = tps == null
      ? -80
      : Math.round(Math.max(-105, Math.min(105, -105 + (Math.log1p(Math.max(0, Number(tps)) / 15) / Math.log1p(240 / 15)) * 210)));
    const svg = mkSvg('svg', {
      viewBox: '0 0 24 24',
      class: 'gauge',
      fill: 'none',
      stroke: 'currentColor',
      'stroke-linecap': 'round',
      'stroke-linejoin': 'round',
      'data-testid': 'ah-speed-gauge',
      'aria-hidden': 'true'
    });
    svg.appendChild(mkSvg('circle', { cx: '12', cy: '12', r: '9.1', 'stroke-width': '2.1' }));
    svg.appendChild(mkSvg('path', { d: 'M7.7 16.3a6.1 6.1 0 1 1 8.6 0', 'stroke-width': '1.55', 'stroke-opacity': '0.35' }));
    const needle = mkSvg('line', {
      x1: '12', y1: '12.2', x2: '12', y2: '6.4',
      'stroke-width': '2',
      transform: `rotate(${deg} 12 12.2)`
    });
    svg.appendChild(needle);
    svg.appendChild(mkSvg('circle', { cx: '12', cy: '12.2', r: '1.5', fill: 'currentColor', stroke: 'none' }));
    return svg;
  }

  function buildDualQuotaRingSvg(outerPct, innerPct, outerColor, innerColor, muted) {
    const oClamp = Math.min(100, Math.max(0, outerPct));
    const iClamp = Math.min(100, Math.max(0, innerPct));
    const oCirc = 46.5; // 2 * pi * 7.4
    const iCirc = 25.76; // 2 * pi * 4.1
    const svg = mkSvg('svg', {
      viewBox: '0 0 18 18',
      class: 'qring-dual',
      'data-testid': 'ah-dual-quota-ring',
      'aria-hidden': 'true'
    });
    svg.appendChild(mkSvg('circle', { cx: '9', cy: '9', r: '7.4', fill: 'none', stroke: outerColor, 'stroke-opacity': '0.22', 'stroke-width': '2' }));
    if (oClamp > 0) {
      svg.appendChild(mkSvg('circle', {
        cx: '9', cy: '9', r: '7.4', fill: 'none', stroke: outerColor, 'stroke-width': '2',
        'stroke-linecap': 'round',
        'stroke-dasharray': String(oCirc),
        'stroke-dashoffset': (oCirc * (1 - oClamp / 100)).toFixed(2),
        transform: 'rotate(-90 9 9)',
        'data-ring': '5h'
      }));
    }
    svg.appendChild(mkSvg('circle', { cx: '9', cy: '9', r: '4.1', fill: 'none', stroke: innerColor, 'stroke-opacity': muted ? '0.16' : '0.24', 'stroke-width': '2' }));
    if (iClamp > 0) {
      svg.appendChild(mkSvg('circle', {
        cx: '9', cy: '9', r: '4.1', fill: 'none', stroke: innerColor, 'stroke-opacity': muted ? '0.72' : '1', 'stroke-width': '2',
        'stroke-linecap': 'round',
        'stroke-dasharray': String(iCirc),
        'stroke-dashoffset': (iCirc * (1 - iClamp / 100)).toFixed(2),
        transform: 'rotate(-90 9 9)',
        'data-ring': 'weekly'
      }));
    }
    return svg;
  }

  function buildSingleQuotaRingSvg(pct, color) {
    const clamped = Math.min(100, Math.max(0, pct ?? 0));
    const circ = 40.84;
    const svg = mkSvg('svg', {
      viewBox: '0 0 18 18',
      class: 'qring',
      'data-testid': 'ah-single-quota-ring',
      'aria-hidden': 'true'
    });
    svg.appendChild(mkSvg('circle', { cx: '9', cy: '9', r: '6.5', fill: 'none', stroke: color, 'stroke-opacity': '0.22', 'stroke-width': '1.9' }));
    if (clamped > 0) {
      svg.appendChild(mkSvg('circle', {
        cx: '9', cy: '9', r: '6.5', fill: 'none', stroke: color, 'stroke-width': '1.9',
        'stroke-linecap': 'round',
        'stroke-dasharray': String(circ),
        'stroke-dashoffset': (circ * (1 - clamped / 100)).toFixed(2),
        transform: 'rotate(-90 9 9)'
      }));
    }
    svg.appendChild(mkSvg('path', { d: 'M9.6 5.5L7.1 9.4H9.1L8.4 12.5L10.9 8.6H8.9Z', fill: color }));
    return svg;
  }

  function renderHudNode(hudEl, cid, modelLabel) {
    syncHudShadowStyle(hudEl);
    const container = hudEl._wrap || hudEl;
    const s = kernel.settings;
    if (s.enabled === false) {
      while (container.firstChild) container.removeChild(container.firstChild);
      hudEl._lastSig = '';
      return;
    }

    const metrics = convMetricsCache.get(cid) || null;
    const compact = Boolean(s.composerIndicatorCompact);
    const semantic = s.composerIndicatorTone !== 'muted';
    const lang = s.language || 'zh-CN';
    const uiText = kernel.uiText;

    // Precompute render state for signature diffing (0 DOM mutations when unchanged!)
    const cw = metrics?.contextWindow || null;
    const used = typeof cw?.usedTokens === 'number' && Number.isFinite(cw.usedTokens) ? cw.usedTokens : null;
    const sessionLim = s.sessionContextLimit ? (kernel.host?.getSessionContextLimit?.(cid) || 0) : 0;
    const max = sessionLim > 0 ? sessionLim : (Number(s.contextLimit) > 0 ? Number(s.contextLimit) : (Number(cw?.maxTokens) || 0));
    const hasRatio = used !== null && max > 0;
    const ctxPctNum = hasRatio ? Math.min(100, Math.max(0, (used / max) * 100)) : 0;
    const ctxText = used === null
      ? '--'
      : (max > 0 ? `${ctxPctNum.toFixed(1)}%` : formatCompactTokens(used, s.tokenUnit, lang));

    const events = Array.isArray(metrics?.usageEvents) ? metrics.usageEvents : [];
    const lastGen = [...events].reverse().find(e => e.kind === 'generation' && (e.tps > 0 || e.ttftMs > 0));
    const tps = lastGen?.tps ?? metrics?.turns?.at(-1)?.tps ?? metrics?.telemetry?.avgTps ?? null;
    const ttft = lastGen?.ttftMs ?? metrics?.telemetry?.avgTtftMs ?? null;
    const tpsFixed = tps != null && Number.isFinite(Number(tps)) ? Number(tps).toFixed(1) : '';
    const ttftRounded = Number.isFinite(ttft) && ttft > 0 ? Math.round(ttft) : 0;

    const q = s.composerQuota ? quotaStore.resolveForModel(modelLabel, s) : null;
    const qSig = q?.items?.map(i => `${i.window}:${Math.round(i.fraction * 100)}:${i.resetTimeMs || 0}`).join(',') || 'none';

    const sig = JSON.stringify([
      cid, modelLabel, lang, compact, semantic,
      Boolean(s.contextRing), ctxText, Math.round(ctxPctNum * 10),
      Boolean(s.speedStats), tpsFixed, ttftRounded,
      Boolean(s.composerQuota), s.composerQuotaWindow || 'both', Boolean(s.hideClaudeQuota), qSig
    ]);
    if (hudEl._lastSig === sig && container.childNodes.length > 0) return;
    hudEl._lastSig = sig;

    while (container.firstChild) container.removeChild(container.firstChild);

    // #9 Context Ring
    if (s.contextRing) {
      const tone = semantic && hasRatio ? (ctxPctNum >= 95 ? 'critical' : ctxPctNum >= 80 ? 'warning' : 'normal') : 'normal';
      const arcStroke = !semantic
        ? 'currentColor'
        : (tone === 'critical' || tone === 'warning' ? 'currentColor' : 'var(--primary,#60a5fa)');

      const btn = doc.createElement('button');
      btn.type = 'button';
      btn.className = 'pill';
      btn.setAttribute('data-testid', 'ah-hud-context');
      btn.setAttribute('data-tone', tone);
      btn.setAttribute('data-indicator-tone', semantic ? 'semantic' : 'muted');
      btn.title = uiText(`上下文窗口 ${ctxText}`, `Context window ${ctxText}`);

      const circ = 40.84;
      const svg = mkSvg('svg', { viewBox: '0 0 18 18', class: 'ring', 'aria-hidden': 'true' });
      svg.appendChild(mkSvg('circle', { cx: '9', cy: '9', r: '6.5', fill: 'none', stroke: arcStroke, 'stroke-opacity': '0.22', 'stroke-width': '2' }));
      if (ctxPctNum > 0) {
        svg.appendChild(mkSvg('circle', {
          cx: '9', cy: '9', r: '6.5', fill: 'none', stroke: arcStroke, 'stroke-width': '2',
          'stroke-linecap': 'round',
          'stroke-dasharray': String(circ),
          'stroke-dashoffset': (circ * (1 - ctxPctNum / 100)).toFixed(2)
        }));
      }
      btn.appendChild(svg);

      if (!compact) {
        const lbl = doc.createElement('span');
        lbl.className = 'lbl';
        lbl.textContent = ctxText;
        btn.appendChild(lbl);
      }
      btn.addEventListener('click', e => {
        e.stopPropagation();
        openHudPopover(hudEl, 'context', cid, modelLabel);
      });
      container.appendChild(btn);
    }

    // #10 Speed Stats (Powertools-style circular speedometer dial + semantic green/amber TPS)
    if (s.speedStats && (tpsFixed || ttftRounded > 0)) {
      const tpsNum = tpsFixed ? Number(tpsFixed) : null;
      const tone = !semantic || tpsNum === null
        ? 'normal'
        : (tpsNum >= 60 ? 'ok' : tpsNum < 25 ? 'warning' : 'normal');
      const btn = doc.createElement('button');
      btn.type = 'button';
      btn.className = 'pill';
      btn.setAttribute('data-testid', 'ah-hud-speed');
      btn.setAttribute('data-tone', tone);
      btn.setAttribute('data-indicator-tone', semantic ? 'semantic' : 'muted');
      const ttftLabel = ttftRounded > 0 ? (ttftRounded < 1000 ? `${ttftRounded}ms` : `${(ttftRounded / 1000).toFixed(1)}s`) : '';
      btn.title = [tpsFixed ? `${tpsFixed} tok/s` : '', ttftLabel ? `TTFT ${ttftLabel}` : ''].filter(Boolean).join(' · ');

      btn.appendChild(buildSpeedDialSvg(tpsNum));
      if (!compact) {
        const lbl = doc.createElement('span');
        lbl.className = 'lbl';
        lbl.textContent = tpsFixed ? `${tpsFixed} tok/s` : ttftLabel;
        btn.appendChild(lbl);
      }
      btn.addEventListener('click', e => {
        e.stopPropagation();
        openHudPopover(hudEl, 'speed', cid, modelLabel);
      });
      container.appendChild(btn);
    }

    // #11 Composer Quota (Colorful Concentric Dual Ring for 5h+Weekly, Lightning Ring for single window — ZERO misleading `~`!)
    if (s.composerQuota) {
      const btn = doc.createElement('button');
      btn.type = 'button';
      btn.className = 'pill';
      btn.setAttribute('data-testid', 'ah-hud-quota');
      btn.setAttribute('data-indicator-tone', semantic ? 'semantic' : 'muted');

      if (!q || !q.items.length) {
        // Missing / account-switch guard: NEVER show fake 0%!
        btn.setAttribute('data-tone', 'normal');
        btn.appendChild(buildSingleQuotaRingSvg(0, 'currentColor'));
        if (!compact) {
          const lbl = doc.createElement('span');
          lbl.className = 'lbl';
          lbl.textContent = '--';
          btn.appendChild(lbl);
        }
      } else if (q.items.length > 1) {
        const fiveHItem = q.items.find(i => i.window === '5h') || q.items[0];
        const weeklyItem = q.items.find(i => i.window === 'weekly') || q.items[1];
        const fiveHPct = Math.round(fiveHItem.fraction * 100);
        const weeklyPct = Math.round(weeklyItem.fraction * 100);
        const fiveHCol = quotaSemanticColor(fiveHPct, semantic);
        const weeklyCol = quotaSemanticColor(weeklyPct, semantic);
        const minPct = Math.min(fiveHPct, weeklyPct);
        btn.setAttribute('data-window', 'both');
        btn.setAttribute('data-percent-5h', String(fiveHPct));
        btn.setAttribute('data-percent-weekly', String(weeklyPct));
        btn.setAttribute('data-tone', semantic ? (minPct < 20 ? 'critical' : minPct < 50 ? 'warning' : 'ok') : 'normal');

        const r5 = formatResetCountdown(fiveHItem.resetTimeMs, uiText, lang);
        const rw = formatResetCountdown(weeklyItem.resetTimeMs, uiText, lang);
        btn.title = `${uiText('5h 剩余', '5h left')} ${fiveHPct}%${r5 ? ` (${r5})` : ''} · ${uiText('周剩余', 'Weekly left')} ${weeklyPct}%${rw ? ` (${rw})` : ''}`;

        btn.appendChild(buildDualQuotaRingSvg(fiveHPct, weeklyPct, fiveHCol, weeklyCol, !semantic));
        if (!compact) {
          const pair = doc.createElement('span');
          pair.className = 'qpair';
          const s5 = doc.createElement('span');
          s5.setAttribute('data-testid', 'ah-hud-quota-5h');
          if (semantic) s5.style.color = fiveHCol;
          s5.textContent = `${fiveHPct}%`;
          const slash = doc.createElement('span');
          slash.className = 'qslash';
          slash.textContent = '/';
          const sw = doc.createElement('span');
          sw.setAttribute('data-testid', 'ah-hud-quota-weekly');
          if (semantic) sw.style.color = weeklyCol;
          sw.textContent = `${weeklyPct}%`;
          pair.appendChild(s5);
          pair.appendChild(slash);
          pair.appendChild(sw);
          btn.appendChild(pair);
        }
      } else {
        const item = q.items[0];
        const pct = Math.round(item.fraction * 100);
        const col = quotaSemanticColor(pct, semantic);
        btn.setAttribute('data-window', item.window);
        btn.setAttribute('data-percent', String(pct));
        btn.setAttribute('data-tone', semantic ? (pct < 20 ? 'critical' : pct < 50 ? 'warning' : 'ok') : 'normal');
        const rst = formatResetCountdown(item.resetTimeMs, uiText, lang);
        btn.title = `${item.window === 'weekly' ? uiText('周剩余', 'Weekly left') : uiText('5h 剩余', '5h left')} ${pct}%${rst ? ` (${rst})` : ''}`;

        btn.appendChild(buildSingleQuotaRingSvg(pct, col));
        if (!compact) {
          const lbl = doc.createElement('span');
          lbl.className = 'lbl';
          if (semantic) lbl.style.color = col;
          lbl.textContent = `${pct}%`;
          btn.appendChild(lbl);
        }
      }

      btn.addEventListener('click', e => {
        e.stopPropagation();
        openHudPopover(hudEl, 'quota', cid, modelLabel);
      });
      container.appendChild(btn);
    }
  }

  function syncHudInstances() {
    if (disposed || !doc?.querySelectorAll) return;
    const s = kernel.settings;
    const wanted = Boolean(s.enabled !== false && (s.contextRing || s.speedStats || s.composerQuota));
    if (!wanted) {
      for (const [, rec] of hudByModelEl) rec.el.remove?.();
      hudByModelEl.clear();
      return;
    }

    const triggers = [...doc.querySelectorAll('[data-testid="model-selector-trigger"]')];
    const triggerSet = new Set(triggers);
    for (const [trig, rec] of hudByModelEl) {
      if (!triggerSet.has(trig) || !trig.isConnected) {
        rec.el.remove?.();
        hudByModelEl.delete(trig);
      }
    }

    for (const trig of triggers) {
      const card = trig.closest?.('.surface-composer-card');
      if (!card) continue;
      const cid = kernel.host?.composerCascadeId?.(trig, card) || kernel.host?.currentConversationId?.() || '';
      const modelLabel = String(trig.textContent || '').trim();
      let anchor = trig;
      while (anchor.parentElement && anchor.parentElement !== card && win?.getComputedStyle?.(anchor.parentElement)?.display !== 'flex') {
        anchor = anchor.parentElement;
      }
      if (!anchor.parentElement) continue;

      let rec = hudByModelEl.get(trig);
      if (!rec || !rec.el.isConnected) {
        const el = doc.createElement(hasCustomEl ? 'agy-hyper-hud' : 'span');
        el.setAttribute('data-agy-hyper-root', 'hud');
        el.setAttribute('data-testid', 'ah-composer-hud');
        anchor.parentElement.insertBefore(el, anchor.nextSibling || null);
        rec = { el, cid };
        hudByModelEl.set(trig, rec);
      }
      rec.cid = cid;
      if (cid && !convMetricsCache.has(cid)) {
        void refreshConversationMetrics(cid);
      }
      renderHudNode(rec.el, cid, modelLabel);
    }
  }

  // Single Capture-Phase Paste & Drop Listener (#12 pasteCollapse + >20MB/dir drop + #13 sshCommandPaste)
  const PASTE_EXCLUDED_SEL = '.xterm, .monaco-editor, .monaco-diff-editor, [data-testid="comment-box"], [data-agy-hyper-root], [role="tree"], [data-testid="overview-panel-host"]';

  function findComposerEditable(target) {
    const el = target?.nodeType === 3 ? target.parentElement : target;
    if (!el || el.closest?.(`${PASTE_EXCLUDED_SEL}, input, textarea`)) return null;
    const ce = el.closest?.('[contenteditable="true"]');
    return ce?.closest?.('[data-testid="agent-input-box"], .surface-composer-card') ? ce : null;
  }

  function findComposerDropBox(target) {
    const el = target?.nodeType === 3 ? target.parentElement : target;
    if (!el || el.closest?.(`${PASTE_EXCLUDED_SEL}, aside, [role="navigation"]`)) return null;
    return el.closest?.('[data-testid="agent-input-box"], .surface-composer-card, [data-testid="conversation-view"]') || null;
  }

  function allowsPlainTextMime(box) {
    const map = box?.supportedMimeTypes;
    if (!map || typeof map !== 'object') return true;
    if (typeof map.get === 'function') return map.get('text/plain') !== false;
    if (Object.hasOwn(map, 'text/plain')) return map['text/plain'] !== false;
    return true;
  }

  async function handleFileTransfer(event, isPaste) {
    const transfer = isPaste ? event.clipboardData : event.dataTransfer;
    if (!transfer) return false;
    const hasFiles = (transfer.files && transfer.files.length > 0)
      || (transfer.items && Array.from(transfer.items).some(i => i?.kind === 'file'));
    if (!hasFiles) return false;
    if (!isPaste && internalDragActive) return false;

    const targetBoxEl = isPaste ? findComposerEditable(event.target) : findComposerDropBox(event.target);
    if (!targetBoxEl) return false;
    if (kernel.host?.isRemoteSshWindow?.()) return false;

    const comp = kernel.host?.findComposer?.(targetBoxEl);
    const agentReadsLocal = comp?.box?.agentCanReadLocalPaths?.() === true;
    const getPathForFile = f => kernel.host?.getElectronNative?.()?.getPathForFile?.(f) || f?.path || '';

    // Synchronously partition files AND verify required submission capabilities BEFORE calling preventDefault()!
    const { mentionRefs, normalFiles } = partitionComposerTransferFiles(transfer, {
      getPathForFile,
      maxBytes: OVERSIZED_DROP_THRESHOLD_BYTES,
      agentCanReadLocalPaths: agentReadsLocal
    });
    if (!mentionRefs.length) return false;

    // Never intercept if verified Mention serializer is unavailable OR if mixed normalFiles lack attachFiles!
    if (!kernel.host?.canInsertVerifiedMention?.(comp)) return false;
    if (normalFiles.length > 0 && typeof comp?.box?.attachFiles !== 'function') return false;

    event.preventDefault?.();
    if (isPaste) event.stopImmediatePropagation?.();
    else event.stopPropagation?.();

    const startCid = kernel.host?.composerCascadeId?.(targetBoxEl) || kernel.host?.currentConversationId?.();
    const startEditor = comp?.editor;
    const failedItems = [];

    if (normalFiles.length) {
      try {
        await comp.box.attachFiles(normalFiles);
      } catch {
        for (const f of normalFiles) failedItems.push(f?.name || 'file');
      }
    }

    for (const ref of mentionRefs) {
      const curCid = kernel.host?.composerCascadeId?.(targetBoxEl) || kernel.host?.currentConversationId?.();
      if (startCid && curCid && startCid !== curCid) {
        failedItems.push(ref.path || ref.name);
        continue;
      }
      if (startEditor && kernel.host?.findComposer?.(targetBoxEl)?.editor !== startEditor) {
        failedItems.push(ref.path || ref.name);
        continue;
      }
      try {
        await kernel.host.insertVerifiedMention({
          uri: ref.uri,
          isDirectory: ref.isDirectory,
          name: ref.name,
          sourceEl: targetBoxEl
        });
      } catch {
        failedItems.push(ref.path || ref.name);
      }
    }

    if (failedItems.length > 0) {
      kernel.toast({
        title: kernel.uiText('部分拖放文件未能自动附加', 'Some dropped files could not be attached'),
        message: failedItems.slice(0, 4).join('\n'),
        tone: 'warning',
        durationMs: 6500
      });
    }
    return true;
  }

  async function attachLargePastedTextViaMention(editable, text, comp) {
    const startCid = kernel.host?.composerCascadeId?.(editable) || kernel.host?.currentConversationId?.();
    const startEditor = comp?.editor;
    const bytes = new TextEncoder().encode(text);
    let binary = '';
    for (let i = 0; i < bytes.length; i += 0x8000) {
      binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    }
    const base64 = btoa(binary);
    try {
      const saved = await kernel.rpc('file.action', { action: 'savePastedText', base64 });
      const liveCid = kernel.host?.composerCascadeId?.(editable) || kernel.host?.currentConversationId?.();
      if (!saved?.uri || (startCid && liveCid && startCid !== liveCid) || kernel.host?.findComposer?.(editable)?.editor !== startEditor) {
        throw new Error('Composer target changed before large paste completed');
      }
      await kernel.host.insertVerifiedMention({
        uri: saved.uri,
        isDirectory: false,
        name: saved.name || 'pasted.txt',
        sourceEl: editable
      });
    } catch (err) {
      // Recover user input instead of swallowing large paste on failure!
      let recovered = false;
      if (typeof comp?.box?.attachFiles === 'function' && typeof File === 'function' && allowsPlainTextMime(comp.box)) {
        try {
          await comp.box.attachFiles([new File([text], 'pasted-large.txt', { type: 'text/plain' })]);
          recovered = true;
        } catch {}
      }
      if (!recovered) {
        try { recovered = Boolean(doc.execCommand?.('insertText', false, text)); } catch {}
      }
      kernel.toast({
        title: recovered
          ? kernel.uiText('大文本引用失败，已回退为附件/原文保留', 'Large paste mention failed; text preserved')
          : kernel.uiText('大文本粘贴未能插入（剪贴板原文未改动，可直接重试）', 'Large paste failed (clipboard intact)'),
        message: err?.message || '',
        tone: recovered ? 'warning' : 'error',
        durationMs: 5500
      });
    }
  }

  function onCapturePaste(event) {
    if (disposed || bypassTransfer || event.defaultPrevented) return;
    const s = kernel.settings;
    if (s.enabled === false) return;

    // 1. #13 SSH Command Paste targeting input[data-testid="ssh-connect-host-input"]
    const target = event.target;
    if (s.sshCommandPaste && target?.matches?.('input[data-testid="ssh-connect-host-input"]') && !target.readOnly && !target.disabled) {
      const dialog = target.closest?.('[data-testid="ssh-connect-dialog"]');
      if (dialog) {
        const dest = parseSshCommandDestination(event.clipboardData?.getData?.('text/plain') ?? '');
        if (dest !== null) {
          event.preventDefault();
          event.stopPropagation();
          if (dest) {
            const view = doc?.defaultView || win;
            const setter = Object.getOwnPropertyDescriptor(view?.HTMLInputElement?.prototype || HTMLInputElement.prototype, 'value')?.set;
            if (setter) setter.call(target, dest);
            else target.value = dest;
            const Evt = view?.Event || Event;
            target.dispatchEvent(new Evt('input', { bubbles: true }));
          }
          let statusEl = dialog.querySelector?.('[data-ah-ssh-status]');
          if (!statusEl) {
            statusEl = doc.createElement('p');
            statusEl.setAttribute('data-ah-ssh-status', '1');
            statusEl.setAttribute('data-agy-hyper-root', 'ssh-status');
            statusEl.setAttribute('role', 'status');
            statusEl.className = 'text-sm text-muted-foreground';
            dialog.appendChild(statusEl);
          }
          statusEl.textContent = dest
            ? kernel.uiText('已提取并填入 SSH 地址。', 'SSH destination extracted and filled.')
            : kernel.uiText('请粘贴形如 ssh -p 端口 user@host 的命令。', 'Paste ssh -p PORT user@host or a valid SSH host.');
          return;
        }
      }
    }

    // 2. Oversized / Directory File Paste
    if (event.clipboardData?.files?.length > 0) {
      void handleFileTransfer(event, true);
      return;
    }

    // 3. #12 Paste Collapse (default threshold 1000 chars)
    if (!s.pasteCollapse) return;
    const editable = findComposerEditable(target);
    if (!editable) return;
    const pasted = String(event.clipboardData?.getData?.('text/plain') || '');
    const threshold = Math.max(100, Number(s.pasteCollapseThreshold) || 1000);
    if (!pasted || pasted.length < threshold) return;

    const comp = kernel.host?.findComposer?.(editable);
    const box = comp?.box;
    const byteLen = typeof TextEncoder === 'function' ? new TextEncoder().encode(pasted).byteLength : pasted.length;
    if (byteLen > INLINE_PASTE_MAX_BYTES) {
      if (byteLen > PASTE_FILE_CEILING_BYTES) return;
      // Only intercept >1 MiB paste when agent can read local paths AND verified Mention serializer is live!
      const canSaveLocalMention = box?.agentCanReadLocalPaths?.() === true
        && !kernel.host?.isRemoteSshWindow?.()
        && kernel.host?.canInsertVerifiedMention?.(comp) === true;
      if (!canSaveLocalMention) return;
      event.preventDefault();
      event.stopImmediatePropagation?.();
      void attachLargePastedTextViaMention(editable, pasted, comp);
      return;
    }

    if (!box || typeof box.attachFiles !== 'function' || typeof File !== 'function' || !allowsPlainTextMime(box)) return;

    const existing = Array.isArray(box.getMediaAttachments?.()) ? box.getMediaAttachments() : [];
    if (existing.length >= 5) return;
    const taken = new Set(existing.map(m => String(m?.name || m?.fileName || m?.description || '').trim().toLowerCase()));
    let seq = 1;
    while (taken.has(`pasted-${seq}.txt`)) seq++;
    const file = new File([pasted], `pasted-${seq}.txt`, { type: 'text/plain' });

    event.preventDefault();
    event.stopImmediatePropagation?.();
    void Promise.resolve(box.attachFiles([file])).catch(() => {
      try { doc.execCommand?.('insertText', false, pasted); } catch {}
    });
  }

  function onCaptureDrop(event) {
    if (disposed || bypassTransfer || event.defaultPrevented || kernel.settings.enabled === false) return;
    void handleFileTransfer(event, false);
  }

  // Click preview / expand for pasted-N.txt chips reading box.getMediaAttachments()
  function onCaptureClick(event) {
    if (disposed || kernel.settings.enabled === false || !kernel.settings.pasteCollapse) return;
    const el = event.target?.nodeType === 3 ? event.target.parentElement : event.target;
    if (!el) return;
    const card = el.closest?.('.surface-composer-card');
    if (!card || el.closest?.('button[aria-label*="Remove" i], button[aria-label*="移除"], [data-agy-hyper-root]')) return;
    const chip = el.closest?.('[data-testid*="attachment"], [data-testid*="media"], button, span');
    const label = String(chip?.textContent || '').trim();
    if (!/^pasted-\d+\.txt$/i.test(label)) return;

    const comp = kernel.host?.findComposer?.(card);
    const attachments = Array.isArray(comp?.box?.getMediaAttachments?.()) ? comp.box.getMediaAttachments() : [];
    const hit = attachments.find(a => String(a?.name || a?.fileName || a?.description || '').trim().toLowerCase() === label.toLowerCase());
    if (!hit) return;

    let previewText = '';
    if (typeof hit.text === 'string') previewText = hit.text;
    else if (hit.payload?.value instanceof Uint8Array) {
      previewText = new TextDecoder().decode(hit.payload.value);
    } else if (typeof hit.inlineData === 'string') {
      try { previewText = atob(hit.inlineData); } catch {}
    }
    if (!previewText) return;

    event.preventDefault();
    event.stopPropagation();
    kernel.portal.open({
      owner: `pasted-preview:${label}`,
      anchorEl: chip,
      placement: 'top-start',
      width: 380,
      ariaLabel: label,
      render({ doc: d, close }) {
        const wrap = d.createElement('div');
        wrap.style.cssText = 'display:flex;flex-direction:column;gap:8px';
        const head = d.createElement('div');
        head.style.cssText = 'display:flex;justify-content:space-between;align-items:center;font-weight:600';
        head.textContent = `${label} (${previewText.length} chars)`;
        const pre = d.createElement('pre');
        pre.style.cssText = 'margin:0;max-height:220px;overflow:auto;padding:8px;border-radius:6px;background:var(--secondary,#1e293b);font:11.5px/1.4 var(--font-mono,monospace);white-space:pre-wrap;word-break:break-word';
        pre.textContent = previewText.slice(0, 8000);

        const actions = d.createElement('div');
        actions.style.cssText = 'display:flex;justify-content:flex-end;gap:6px';
        const expandBtn = d.createElement('button');
        expandBtn.type = 'button';
        expandBtn.textContent = kernel.uiText('展开到输入框', 'Expand into composer');
        expandBtn.style.cssText = 'padding:4px 10px;border-radius:6px;border:1px solid var(--border,#334155);background:var(--primary,#3b82f6);color:#fff;font-size:11.5px;cursor:pointer';
        expandBtn.addEventListener('click', () => {
          const remaining = attachments.filter(a => a !== hit);
          comp?.box?.setMediaAttachments?.(remaining);
          comp?.editor?.focus?.();
          try { doc.execCommand?.('insertText', false, previewText); } catch {}
          close();
        });
        actions.appendChild(expandBtn);
        wrap.appendChild(head);
        wrap.appendChild(pre);
        wrap.appendChild(actions);
        return wrap;
      }
    });
  }

  const onDragStart = () => { internalDragActive = true; };
  const onDragEnd = () => { internalDragActive = false; };
  const onVisibilityChange = () => {
    if (disposed || doc?.hidden || kernel.settings.enabled === false) return;
    const s = kernel.settings;
    if ((s.composerQuota || s.overviewQuota || s.composerWorkingBeam) && quotaStore.canPassiveRefresh(QUOTA_PASSIVE_POLL_MS)) {
      void quotaStore.refresh({ forceRefresh: false });
    }
  };

  doc?.addEventListener?.('dragstart', onDragStart, sigOpt);
  doc?.addEventListener?.('dragend', onDragEnd, sigOpt);
  doc?.addEventListener?.('paste', onCapturePaste, sigOpt);
  doc?.addEventListener?.('drop', onCaptureDrop, sigOpt);
  doc?.addEventListener?.('click', onCaptureClick, sigOpt);
  doc?.addEventListener?.('visibilitychange', onVisibilityChange, ctrl ? { signal: ctrl.signal } : false);

  const unsubQuota = quotaStore.subscribe(() => syncHudInstances());
  const unsubConvInvalid = kernel.bus.on('conversation:invalidated', data => {
    if (data?.conversationId) void refreshConversationMetrics(data.conversationId, { force: true });
  });

  let unsubStore = null;

  function checkTurnTransitions() {
    const cid = kernel.host?.currentConversationId?.();
    if (!cid) return;
    const exec = kernel.host?.getExecutionSummary?.(cid);
    const runningNow = Boolean(exec?.running || exec?.waiting);
    const wasRunning = Boolean(lastRunningByConv.get(cid));
    lastRunningByConv.set(cid, runningNow);
    if (!wasRunning && runningNow) {
      quotaStore.noteTurnStarted();
    } else if (wasRunning && !runningNow) {
      // Coalesced turn-end passive quota refresh (respecting >=15s min gap) & conversation cache invalidation
      quotaStore.noteTurnEnded();
      kernel.invalidateConversationCache(cid);
    }
    if (runningNow) {
      void refreshConversationMetrics(cid);
    }
  }

  function sync(s = kernel.settings) {
    if (disposed) return;
    if (!unsubStore && kernel.host?.onStoreUpdate) {
      unsubStore = kernel.host.onStoreUpdate(() => {
        checkTurnTransitions();
        syncHudInstances();
      });
    }
    const cid = kernel.host?.currentConversationId?.();
    if (cid && !convMetricsCache.has(cid)) {
      void refreshConversationMetrics(cid);
    }
    if (s.enabled !== false && (s.composerQuota || s.overviewQuota || s.composerWorkingBeam) && !quotaStore.getSnapshot()) {
      void quotaStore.refresh({ forceRefresh: false });
    }
    syncHudInstances();

    if (!pollTimer) {
      pollTimer = setInterval(() => {
        if (disposed || doc?.hidden || kernel.settings.enabled === false) return;
        const activeCid = kernel.host?.currentConversationId?.();
        if (activeCid) void refreshConversationMetrics(activeCid);
        const cur = kernel.settings;
        if ((cur.composerQuota || cur.overviewQuota || cur.composerWorkingBeam) && quotaStore.canPassiveRefresh(QUOTA_PASSIVE_POLL_MS)) {
          void quotaStore.refresh({ forceRefresh: false });
        }
        syncHudInstances();
      }, 6000);
      pollTimer?.unref?.();
    }
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    ctrl?.abort();
    clearInterval(pollTimer);
    pollTimer = null;
    unsubQuota();
    unsubConvInvalid();
    unsubStore?.();
    for (const [, rec] of hudByModelEl) rec.el.remove?.();
    hudByModelEl.clear();
    quotaStore.dispose();
  }

  return {
    quotaStore,
    refreshConversationMetrics,
    sync,
    dispose
  };
}
