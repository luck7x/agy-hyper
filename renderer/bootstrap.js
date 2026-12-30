// agy-hyper Renderer Micro-Kernel (Stage 2A)
// - Idempotent lifecycle on globalThis.__agyHyper with clean teardown on re-inject/unload
// - Synchronous globalThis.__agyHyperDispatch receiver matching cdp-channel.mjs & protocol.mjs
// - Settings-ready gate: NEVER activates side-effect guards (#14 autoAllow, #22 auto-open, #21 auto-fetch) before settings load
// - Shared deduplicated canonical conversation metrics & progress cache store
// - Independent base CSS (#3 stage fold, #5 single tilde, #21 replace hide) decoupled from compositorFx
// - Global Singleton Popover Portal & Toast Host + /hyper route registration with forced re-navigation

export const HYPER_VERSION = '1.0.0';
export const HYPER_BINDING_NAME = '__agyHyperBinding';
export const HYPER_DISPATCH_GLOBAL = '__agyHyperDispatch';

export const SIDE_EFFECT_METHODS = new Set([
  'settings.set',
  'translate.request',
  'quota.recordSample',
  'file.action',
  'autoAllow.audit',
  'migrate.importPowertools',
  'update.apply'
]);

const TIMEOUTS = Object.freeze({
  'settings.get': 6000,
  'settings.set': 10000,
  'metrics.conversation': 15000,
  'metrics.dashboard': 20000,
  'progress.get': 10000,
  'translate.request': 35000,
  'translate.cancel': 5000,
  'quota.get': 8000,
  'quota.recordSample': 8000,
  'file.action': 30000,
  'file.openWithList': 8000,
  'branch.exportMarkdown': 25000,
  'autoAllow.audit': 8000,
  'migrate.importPowertools': 20000,
  'update.status': 6000,
  'update.check': 20000,
  'update.apply': 60000,
  'scope.probe': 8000,
  'health.ping': 5000
});

export const DEFAULT_RENDERER_SETTINGS = Object.freeze({
  enabled: true,
  customFont: 'Maple Mono Normal NF CN',
  customFontWeight: 0,
  compact: false,
  userBubbleTint: true,
  userBubblePreset: 'accent',
  userBubbleColor: '#2F75C3',
  userBubbleStrength: 20,
  stageUpdates: true,
  efficientIO: true,
  singleWavyStrikethrough: true,
  animationFps: 0,
  keepUnfocusedGlow: false,
  composerWorkingBeam: true,
  composerWorkingBeamPalette: 'gemini',
  composerWorkingBeamSpeed: 100,
  composerWorkingBeamThickness: 100,
  sidebarRunningBeam: true,
  sidebarRunningBeamPalette: 'sync',
  sidebarRunningBeamStyle: 'sweep',
  sidebarRunningBeamSpeed: 100,
  sidebarHideNativeSpinner: false,
  progress: true,
  progressOrb: false,
  contextRing: true,
  contextLimit: 0,
  sessionContextLimit: false,
  speedStats: true,
  composerIndicatorTone: 'semantic',
  composerIndicatorCompact: false,
  composerQuota: true,
  composerQuotaWindow: 'both',
  hideClaudeQuota: true,
  pasteCollapse: true,
  pasteCollapseThreshold: 1000,
  sshCommandPaste: true,
  autoAllow: true,
  autoAllowScope: 'session',
  autoAllowTurboOnly: true,
  timing: true,
  toolDetails: true,
  turnMeta: true,
  responseBranch: true,
  messageEdit: true,
  subagentTelemetry: true,
  betaThinkingTranslate: true,
  betaActivityTranslate: false,
  betaSidebarTitleTranslate: false,
  betaThinkingEngine: 'free',
  betaTranslateTargetLang: '',
  betaThinkingDisplay: 'replace',
  betaThinkingTrigger: 'auto',
  betaAiModel: '',
  betaAiTranslateModel: '',
  betaAiTranslateEffort: '',
  keepOverviewOpen: true,
  pinOverview: false,
  overviewQuota: true,
  overviewCodexQuota: false,
  fileContextMenu: true,
  includeCliUsage: true,
  language: 'zh-CN',
  localizeHostUi: false,
  overviewRange: 'weeklyQuota',
  pricingMode: 'standard',
  tokenUnit: 'compact',
  currency: 'USD',
  proxyEnabled: false,
  proxyUrl: '',
  proxyBypass: 'localhost,127.0.0.1,::1',
  proxyForceHttp1: false,
  autoCheckUpdates: true
});

const BASE_STRUCTURAL_CSS = '[data-ah-stage-folded="1"]:not([data-ah-stage-expanded="1"]),[data-ah-translate-hidden="1"]{display:none!important}[data-markdown-root] del[data-ah-single-tilde="1"]{text-decoration:none!important}[data-markdown-root] del[data-ah-single-tilde="1"]::before,[data-markdown-root] del[data-ah-single-tilde="1"]::after{content:"~"}';

const isFn = v => typeof v === 'function';
const isObj = v => Boolean(v && typeof v === 'object');
const isFin = v => typeof v === 'number' && Number.isFinite(v);

export function isHyperSelfMutation(records) {
  if (!Array.isArray(records) || !records.length) return true;
  const isSelfNode = n => Boolean(n && n.nodeType === 1 && (n.hasAttribute?.('data-agy-hyper-root') || n.closest?.('[data-agy-hyper-root]')));
  return records.every(r => {
    const t = r?.target?.nodeType === 3 ? r.target.parentElement : r?.target;
    if (isSelfNode(t)) return true;
    const touched = [...(r?.addedNodes || []), ...(r?.removedNodes || [])];
    return touched.length > 0 && touched.every(isSelfNode);
  });
}

export function normalizeConversationMetricsDto(raw, fallbackCid = '') {
  if (!isObj(raw)) return null;
  const turns = Array.isArray(raw.turns) ? raw.turns : [];
  const cw = isObj(raw.contextWindow) ? raw.contextWindow : {};
  const tel = isObj(raw.telemetry) ? raw.telemetry : {};
  const unknown = Boolean(raw.isUnknown || raw.empty);

  const used = isFin(cw.usedTokens) ? cw.usedTokens : (isFin(raw.contextUsedTokens) ? raw.contextUsedTokens : null);
  const max = isFin(cw.maxTokens) ? cw.maxTokens : (isFin(raw.contextMaxTokens) ? raw.contextMaxTokens : null);
  const ratio = isFin(cw.ratio) ? cw.ratio : (used !== null && isFin(max) && max > 0 ? used / max : null);

  const inTok = isFin(tel.totalInput) ? tel.totalInput : (isFin(tel.inputTokens) ? tel.inputTokens : (isFin(raw.inputTokens) ? raw.inputTokens : 0));
  const outTok = isFin(tel.totalOutput) ? tel.totalOutput : (isFin(tel.outputTokens) ? tel.outputTokens : (isFin(raw.outputTokens) ? raw.outputTokens : 0));
  const cacheTok = isFin(tel.totalCacheRead) ? tel.totalCacheRead : (isFin(tel.cacheReadTokens) ? tel.cacheReadTokens : (isFin(raw.cacheReadTokens) ? raw.cacheReadTokens : 0));
  const costUsd = isFin(tel.totalCostUsd) ? tel.totalCostUsd : (isFin(tel.costUsd) ? tel.costUsd : (isFin(raw.costUsd) ? raw.costUsd : null));
  const cacheSaved = isFin(tel.cacheSavingsUsd) ? tel.cacheSavingsUsd : (isFin(raw.cacheSavingsUsd) ? raw.cacheSavingsUsd : null);

  let events = Array.isArray(raw.usageEvents) ? raw.usageEvents.slice(-60) : null;
  if (!events) {
    events = [];
    for (const t of turns.slice(-60)) {
      if (isFin(t?.tps) || isFin(t?.ttftMs) || t?.error || Array.isArray(t?.retryErrors)) {
        events.push({
          kind: 'generation',
          turnNumber: t.turnNumber,
          tps: isFin(t.tps) ? t.tps : null,
          ttftMs: isFin(t.ttftMs) ? t.ttftMs : null,
          error: t.error || '',
          retryErrors: Array.isArray(t.retryErrors) ? t.retryErrors : []
        });
      }
    }
  }

  const tpsList = events.map(e => e?.tps).filter(v => isFin(v) && v > 0);
  const ttftList = events.map(e => e?.ttftMs).filter(v => isFin(v) && v > 0);
  const avgTps = isFin(tel.avgTps) ? tel.avgTps : (tpsList.length ? Number((tpsList.reduce((a, b) => a + b, 0) / tpsList.length).toFixed(1)) : null);
  const peakTps = isFin(tel.peakTps) ? tel.peakTps : (tpsList.length ? Math.max(...tpsList) : null);
  const avgTtftMs = isFin(tel.avgTtftMs) ? tel.avgTtftMs : (ttftList.length ? Math.round(ttftList.reduce((a, b) => a + b, 0) / ttftList.length) : null);

  return {
    ok: raw.ok !== false,
    conversationId: String(raw.conversationId || fallbackCid || ''),
    source: raw.source || 'app',
    isUnknown: unknown,
    stale: Boolean(raw.stale),
    modelName: String(raw.modelName || ''),
    projectName: String(raw.projectName || ''),
    projectPath: String(raw.projectPath || ''),
    focus: String(raw.focus || ''),
    contextWindow: {
      usedTokens: unknown && used === 0 && !max ? null : used,
      maxTokens: max && max > 0 ? max : null,
      ratio,
      inputTokens: isFin(cw.inputTokens) ? cw.inputTokens : inTok,
      outputTokens: isFin(cw.outputTokens) ? cw.outputTokens : outTok,
      cacheReadTokens: isFin(cw.cacheReadTokens) ? cw.cacheReadTokens : cacheTok,
      cacheWriteTokens: isFin(cw.cacheWriteTokens) ? cw.cacheWriteTokens : 0,
      categories: Array.isArray(cw.categories) ? cw.categories : [],
      latestCheckpoint: cw.latestCheckpoint || null
    },
    telemetry: {
      totalInput: inTok,
      totalOutput: outTok,
      totalCacheRead: cacheTok,
      inputTokens: inTok,
      outputTokens: outTok,
      cacheReadTokens: cacheTok,
      thinkingTokens: isFin(tel.thinkingTokens) ? tel.thinkingTokens : 0,
      totalTokens: isFin(tel.totalTokens) ? tel.totalTokens : (inTok + cacheTok + outTok),
      totalCostUsd: costUsd,
      costUsd,
      cacheSavingsUsd: cacheSaved,
      cacheHitPercent: isFin(tel.cacheHitPercent) ? tel.cacheHitPercent : ((inTok + cacheTok) > 0 ? Number(((cacheTok / (inTok + cacheTok)) * 100).toFixed(1)) : null),
      avgTps,
      peakTps,
      avgTtftMs,
      requestCount: isFin(tel.requestCount) ? tel.requestCount : turns.length,
      errorCount: isFin(tel.errorCount) ? tel.errorCount : 0,
      turnCount: isFin(tel.turnCount) ? tel.turnCount : turns.length,
      stepCount: isFin(tel.stepCount) ? tel.stepCount : 0
    },
    turns,
    usageEvents: events
  };
}

function createBus() {
  const map = new Map();
  return {
    on(ev, fn) {
      if (!ev || !isFn(fn)) return () => {};
      let set = map.get(ev);
      if (!set) map.set(ev, (set = new Set()));
      set.add(fn);
      return () => { set.delete(fn); if (!set.size) map.delete(ev); };
    },
    emit(ev, data, meta) {
      const a = map.get(ev);
      if (a) for (const fn of [...a]) { try { fn(data, meta); } catch {} }
      const w = map.get('*');
      if (w) for (const fn of [...w]) { try { fn(ev, data, meta); } catch {} }
    },
    clear() { map.clear(); }
  };
}

export function createSingletonPortal(doc, win) {
  let el = null, toastHost = null, onCloseCb = null, ownerId = '', unlisten = null;

  function ensureEl() {
    if (!doc?.body || !isFn(doc.createElement)) return null;
    if (el?.isConnected) return el;
    el = doc.getElementById?.('ah-popover-portal') || doc.createElement('div');
    el.id = 'ah-popover-portal';
    el.setAttribute('data-agy-hyper-root', 'popover');
    el.setAttribute('data-testid', 'ah-popover-portal');
    el.hidden = true;
    el.style.cssText = 'position:fixed;z-index:99950;top:0;left:0;max-width:min(420px,calc(100vw - 16px));max-height:min(540px,calc(100vh - 16px));overflow:auto;border-radius:10px;border:1px solid var(--border,rgba(148,163,184,.24));background:var(--popover,var(--card,#18181b));color:var(--popover-foreground,var(--foreground,#f8fafc));box-shadow:0 12px 32px rgba(0,0,0,.32),0 2px 8px rgba(0,0,0,.16);font:12.5px/1.45 var(--font-sans,system-ui,sans-serif);box-sizing:border-box;padding:8px';
    doc.body.appendChild(el);
    return el;
  }

  function place(node, { anchorEl, x, y, placement = 'bottom-start', width } = {}) {
    if (!node) return;
    node.style.width = width ? (typeof width === 'number' ? `${width}px` : String(width)) : '';
    const vw = Number(win?.innerWidth) || 1280, vh = Number(win?.innerHeight) || 800, pad = 8;
    const cx = isFin(x) ? x : vw / 2, cy = isFin(y) ? y : vh / 2;
    const r = anchorEl?.getBoundingClientRect?.() || { left: cx, right: cx, top: cy, bottom: cy };
    const pr = node.getBoundingClientRect?.() || { width: 280, height: 200 };
    const pw = Math.max(140, pr.width || 260), ph = Math.max(40, pr.height || 180);
    let left = placement.endsWith('end') ? r.right - pw : r.left;
    let top = placement.startsWith('top') ? r.top - ph - 6 : r.bottom + 6;
    if (placement.startsWith('top') && top < pad && r.bottom + ph + 6 <= vh - pad) top = r.bottom + 6;
    else if (!placement.startsWith('top') && top + ph > vh - pad && r.top - ph - 6 >= pad) top = r.top - ph - 6;
    node.style.left = `${Math.round(Math.max(pad, Math.min(vw - pw - pad, left)))}px`;
    node.style.top = `${Math.round(Math.max(pad, Math.min(vh - ph - pad, top)))}px`;
  }

  function close(reason = 'dismiss') {
    if (unlisten) { try { unlisten(); } catch {} unlisten = null; }
    const cb = onCloseCb;
    onCloseCb = null; ownerId = '';
    if (el) { el.hidden = true; while (el.firstChild) el.removeChild(el.firstChild); }
    if (isFn(cb)) { try { cb(reason); } catch {} }
  }

  function open({ owner = 'default', anchorEl = null, x = null, y = null, placement = 'bottom-start', width = null, role = 'dialog', ariaLabel = '', render, onClose = null } = {}) {
    if (ownerId && ownerId === owner && el && !el.hidden && anchorEl && el._anchor === anchorEl) { close('toggle'); return null; }
    close('replace');
    const node = ensureEl();
    if (!node) return null;
    node._anchor = anchorEl || null;
    node.setAttribute('role', role);
    if (ariaLabel) node.setAttribute('aria-label', ariaLabel); else node.removeAttribute('aria-label');
    ownerId = owner; onCloseCb = onClose;
    if (isFn(render)) {
      const out = render({ container: node, close: () => close('action'), doc });
      if (out && out !== node && out.nodeType) node.appendChild(out);
    }
    node.hidden = false;
    place(node, { anchorEl, x, y, placement, width });

    const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
    const opt = ctrl ? { capture: true, signal: ctrl.signal } : true;
    const onDown = e => {
      const t = e?.target;
      if (!t || node.contains?.(t) || anchorEl?.contains?.(t)) return;
      const path = e.composedPath?.();
      if (path && (path.includes(node) || (anchorEl && path.includes(anchorEl)))) return;
      close('outside');
    };
    const onKey = e => { if (e?.key === 'Escape') { e.preventDefault?.(); e.stopPropagation?.(); close('escape'); } };
    const onResize = () => { if (!node.hidden) place(node, { anchorEl, x, y, placement, width }); };
    doc.addEventListener?.('pointerdown', onDown, opt);
    doc.addEventListener?.('keydown', onKey, opt);
    win?.addEventListener?.('resize', onResize, ctrl ? { signal: ctrl.signal } : false);
    unlisten = () => {
      if (ctrl) ctrl.abort();
      else {
        doc.removeEventListener?.('pointerdown', onDown, true);
        doc.removeEventListener?.('keydown', onKey, true);
        win?.removeEventListener?.('resize', onResize, false);
      }
    };
    return { element: node, close: () => close('manual'), reposition: onResize };
  }

  function toast({ title = '', message = '', tone = 'info', durationMs = 4200 } = {}) {
    if (!doc?.body || !isFn(doc.createElement)) return null;
    if (!toastHost?.isConnected) {
      toastHost = doc.getElementById?.('ah-toast-host') || doc.createElement('div');
      toastHost.id = 'ah-toast-host';
      toastHost.setAttribute('data-agy-hyper-root', 'toast');
      toastHost.style.cssText = 'position:fixed;right:16px;bottom:16px;z-index:99970;display:flex;flex-direction:column;gap:8px;pointer-events:none;max-width:min(360px,calc(100vw - 32px))';
      doc.body.appendChild(toastHost);
    }
    const card = doc.createElement('div');
    card.setAttribute('role', tone === 'error' ? 'alert' : 'status');
    card.setAttribute('data-testid', 'ah-toast-item');
    card.setAttribute('data-tone', tone);
    const bc = tone === 'error' ? 'color-mix(in srgb,var(--destructive,#ef4444) 55%,var(--border,#334155))' : tone === 'warning' ? 'color-mix(in srgb,var(--warning,#f59e0b) 55%,var(--border,#334155))' : 'var(--border,rgba(148,163,184,.28))';
    card.style.cssText = `pointer-events:auto;padding:10px 12px;border-radius:10px;border:1px solid ${bc};background:var(--card,#18181b);color:var(--foreground,#f8fafc);box-shadow:0 10px 26px rgba(0,0,0,.28);font:12.5px/1.4 var(--font-sans,system-ui,sans-serif);display:flex;flex-direction:column;gap:3px`;
    if (title) { const t = doc.createElement('div'); t.style.fontWeight = '600'; t.textContent = String(title); card.appendChild(t); }
    if (message) { const m = doc.createElement('div'); m.style.cssText = 'color:var(--muted-foreground,#94a3b8);word-break:break-word;white-space:pre-line'; m.textContent = String(message); card.appendChild(m); }
    toastHost.appendChild(card);
    if (durationMs > 0) setTimeout(() => card.remove?.(), durationMs)?.unref?.();
    return card;
  }

  return {
    open, close, toast,
    isOpen: owner => Boolean(el && !el.hidden && (!owner || ownerId === owner)),
    getAnchor: () => el?._anchor || null,
    dispose() { close('dispose'); el?.remove?.(); el = null; toastHost?.remove?.(); toastHost = null; }
  };
}

function isRowFlex(el, win) {
  const cs = win?.getComputedStyle?.(el);
  if (cs) return /^(inline-)?flex$/.test(cs.display) && /^row(-reverse)?$/.test(cs.flexDirection);
  const cls = typeof el?.className === 'string' ? el.className : '';
  return cls.includes('group/plugin-row') || (/\b(?:inline-)?flex\b/.test(cls) && !/\bflex-col\b/.test(cls));
}

export function resolveSidebarNavAnchor(doc, win) {
  if (!doc?.querySelector) return null;
  const sel = '[data-testid="sidebar-navigation-items"]';
  const cust = doc.querySelector('a[href="/customizations"]')
    || doc.querySelector('a[href="/plugins"]')
    || doc.querySelector('a[href="/automations"]');
  const nav = cust?.closest?.(sel) || doc.querySelector(sel);
  for (let cur = cust; cur?.parentElement && nav; cur = cur.parentElement) {
    if (cur.parentElement === nav) return { parent: nav, before: cur.nextSibling || null, referenceLink: cust };
  }
  if (cust?.parentElement) {
    let a = cust, r = a.parentElement;
    while (r?.parentElement && r.parentElement !== doc.body && r.parentElement !== doc.documentElement && isRowFlex(r, win)) { a = r; r = a.parentElement; }
    return { parent: a.parentElement, before: a.nextSibling || null, referenceLink: cust };
  }
  return nav ? { parent: nav, before: null, referenceLink: null } : null;
}

export function registerHyperRoute({ router: r, createFileRouteFn, component, locationObj }) {
  const factory = isFn(createFileRouteFn) ? createFileRouteFn : globalThis.createFileRoute;
  if (!r || !isFn(factory) || !isFn(component)) return { ok: false, reason: 'router_or_factory_missing' };

  const routeId = '/manager-layout/manager-landing-layout/hyper';
  const parentId = '/manager-layout/manager-landing-layout';
  const pathname = String(locationObj?.pathname || globalThis.location?.pathname || '');

  const existing = r.routesById?.[routeId];
  if (existing && isFn(existing.update)) {
    existing.update({ component });
    // Match Powertools existing-route forced bounce re-navigation when already on /hyper!
    if (pathname === '/hyper') {
      if (isFn(r.navigate)) {
        void Promise.resolve(r.navigate({ to: '/customizations', replace: true }))
          .then(() => r.navigate({ to: '/hyper', replace: true }))
          .catch(() => { if (isFn(r.load)) void Promise.resolve(r.load()).catch(() => {}); });
      } else if (isFn(r.load)) {
        void Promise.resolve(r.load()).catch(() => {});
      }
    }
    return { ok: true, mode: 'updated_existing' };
  }

  const parent = r.routesById?.[parentId];
  if (!parent) return { ok: false, reason: 'parent_route_missing' };

  const kids = Array.isArray(parent.children) ? parent.children : [];
  const pending = kids.find(c => c?.options?.path === '/hyper' || c?.path === '/hyper');
  if (pending && isFn(pending.update)) {
    pending.update({ component });
  } else {
    const created = factory('/hyper')({ getParentRoute: () => parent, path: '/hyper', component });
    if (isFn(parent.addChildren)) parent.addChildren([...kids, created]);
    else if (Array.isArray(parent.children)) parent.children.push(created);
    else return { ok: false, reason: 'parent_children_immutable' };
  }

  r.routeTree = null;
  if (isFn(r.update) && r.options?.routeTree) r.update({ routeTree: r.options.routeTree });
  else if (isFn(r.buildRouteTree)) { try { r.routeTree = r.buildRouteTree(); } catch {} }

  const attached = Boolean(
    r.routesById?.[routeId]
    || (Array.isArray(parent.children) && parent.children.some(c => c?.options?.path === '/hyper' || c?.path === '/hyper'))
  );
  if (!attached) return { ok: false, reason: 'route_attach_unverified' };

  if (pathname === '/hyper') {
    if (isFn(r.load)) void Promise.resolve(r.load()).catch(() => {});
    if (isFn(r.navigate)) void Promise.resolve(r.navigate({ to: '/hyper', replace: true })).catch(() => {});
  }
  return { ok: true, mode: 'attached_child' };
}

export function createHyperKernel({
  globalObj = globalThis,
  doc = globalThis.document,
  win = globalThis.window || globalThis,
  initialSettings = null,
  moduleFactories = {}
} = {}) {
  if (isFn(globalObj.__agyHyper?.dispose)) {
    try { globalObj.__agyHyper.dispose('reinject'); } catch {}
  }

  const bus = createBus();
  const pending = new Map();
  const cfgSubs = new Set();
  const mods = new Map();
  const factories = new Map(Object.entries(moduleFactories || {}));

  // Shared short-TTL deduplicated conversation metrics & progress store
  const metricsCache = new Map(); // cid -> { ts, data }
  const metricsInflight = new Map(); // cid -> Promise
  const progressCache = new Map(); // cid -> { ts, data }
  const progressInflight = new Map(); // cid -> Promise

  const hasExplicitInit = Boolean(isObj(initialSettings) && Object.keys(initialSettings).length > 0);
  let settingsHydrated = hasExplicitInit;
  let disposed = false, seq = 0, routeReady = false, scopeProbeInflight = false;
  let settings = { ...DEFAULT_RENDERER_SETTINGS, ...(isObj(initialSettings) ? initialSettings : {}) };
  let navEl = null, navDot = null, navObs = null, baseStyleEl = null, hostBridge = null;
  let updateInfo = null, notifiedUpdVer = '';
  const extraStyles = new Map();
  const bootTimers = new Set();
  const lifecycleCleanups = [];

  const portal = doc ? createSingletonPortal(doc, win) : {
    open: () => null, close: () => {}, toast: () => null, isOpen: () => false, getAnchor: () => null, dispose: () => {}
  };

  function ensureStyle(id, cssText) {
    if (disposed || !id || !doc?.head || !isFn(doc.createElement)) return null;
    let el = extraStyles.get(id);
    if (!el?.isConnected) {
      el = doc.getElementById?.(id) || doc.createElement('style');
      el.id = id;
      el.setAttribute('data-agy-hyper-root', 'style');
      extraStyles.set(id, el);
      if (!el.isConnected) doc.head.appendChild(el);
    }
    const nextCss = String(cssText || '');
    if (el.textContent !== nextCss) el.textContent = nextCss;
    return el;
  }

  function syncBaseCss() {
    if (!doc?.head || !isFn(doc.createElement)) return;
    if (settings.enabled === false) { baseStyleEl?.remove?.(); baseStyleEl = null; return; }
    if (!baseStyleEl?.isConnected) {
      baseStyleEl = doc.getElementById?.('ah-base-css') || doc.createElement('style');
      baseStyleEl.id = 'ah-base-css';
      baseStyleEl.setAttribute('data-agy-hyper-root', 'base-css');
      baseStyleEl.textContent = BASE_STRUCTURAL_CSS;
      if (!baseStyleEl.isConnected) doc.head.appendChild(baseStyleEl);
    }
  }

  function applySettingsPatch(patch, source = 'push') {
    if (!isObj(patch)) return settings;
    const prev = settings;
    settings = { ...settings, ...patch };
    settingsHydrated = true;
    for (const fn of [...cfgSubs]) { try { fn(settings, prev, source); } catch {} }
    syncModules();
    syncSidebarNav();
    return settings;
  }

  function applyUpdateInfo(info, fromPush = false) {
    if (!isObj(info)) return;
    updateInfo = info;
    if (navDot) navDot.style.display = info.updateAvailable ? 'inline-block' : 'none';
    if (info.updateAvailable && info.latestVersion && notifiedUpdVer !== info.latestVersion && settings.enabled !== false) {
      notifiedUpdVer = info.latestVersion;
      if (fromPush || settingsHydrated) {
        portal.toast({
          title: uiText(`Agy Hyper 新版本 v${info.latestVersion}`, `Agy Hyper v${info.latestVersion} available`),
          message: uiText('点击左侧 Hyper 前往「立即更新」', 'Open Hyper to click Update Now'),
          durationMs: 6500
        });
      }
    }
  }

  function dispatchPacket(pkt) {
    if (disposed || !isObj(pkt)) return false;
    if (pkt.kind === 'reply') {
      const rec = pending.get(pkt.id);
      if (!rec) return false;
      pending.delete(pkt.id);
      clearTimeout(rec.timer);
      if (pkt.ok === false) {
        const err = new Error(pkt.error || 'RPC error');
        err.code = pkt.code || 'ERR_RPC';
        rec.reject(err);
      } else {
        rec.resolve(pkt.result);
      }
      return true;
    }
    if (pkt.kind === 'push' && Array.isArray(pkt.events)) {
      for (const item of pkt.events) {
        if (!item || typeof item.event !== 'string') continue;
        if (item.event === 'settings:updated' && isObj(item.data)) applySettingsPatch(item.data, 'push');
        if (item.event === 'update:status' && isObj(item.data)) applyUpdateInfo(item.data, true);
        bus.emit(item.event, item.data, { ts: item.ts || Date.now() });
      }
      return true;
    }
    return false;
  }

  globalObj[HYPER_DISPATCH_GLOBAL] = dispatchPacket;

  function rpc(method, params = {}, opts = {}) {
    if (disposed) return Promise.reject(Object.assign(new Error('Kernel disposed'), { code: 'ERR_DISPOSED' }));
    const bind = globalObj[HYPER_BINDING_NAME];
    if (!isFn(bind)) return Promise.reject(Object.assign(new Error('CDP binding unavailable'), { code: 'ERR_NO_BINDING' }));
    const id = opts.id !== undefined ? opts.id : `ah-${++seq}-${Date.now().toString(36)}`;
    const idempotencyKey = opts.idempotencyKey
      || (SIDE_EFFECT_METHODS.has(method) ? `${method}:${id}:${Math.random().toString(36).slice(2, 9)}` : undefined);
    const ms = isFin(opts.timeoutMs) && opts.timeoutMs > 0 ? opts.timeoutMs : (TIMEOUTS[method] || 12000);
    const env = { id, method, params: isObj(params) && !Array.isArray(params) ? params : {}, ...(idempotencyKey ? { idempotencyKey } : {}) };
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(Object.assign(new Error(`RPC ${method} timed out after ${ms}ms`), { code: 'ERR_RPC_TIMEOUT' }));
      }, ms);
      timer?.unref?.();
      pending.set(id, { resolve, reject, timer });
      try { bind(JSON.stringify(env)); }
      catch (err) { clearTimeout(timer); pending.delete(id); reject(err); }
    });
  }

  function invalidateConversationCache(cid = '') {
    if (!cid) { metricsCache.clear(); progressCache.clear(); return; }
    metricsCache.delete(cid);
    progressCache.delete(cid);
    bus.emit('conversation:invalidated', { conversationId: cid });
  }

  async function fetchConversationMetrics(cid, { force = false, maxAgeMs = 2000 } = {}) {
    const clean = String(cid || '').trim();
    if (!clean || disposed) return null;
    const nowMs = Date.now();
    const hit = !force ? metricsCache.get(clean) : null;
    if (hit && (nowMs - hit.ts) <= maxAgeMs) return hit.data;
    if (!force && metricsInflight.has(clean)) return metricsInflight.get(clean);

    const p = (async () => {
      try {
        let raw = null;
        if (hostBridge?.isRemoteConversationId?.(clean)) raw = await hostBridge.readRemoteConversationMetrics(clean);
        if (!raw) raw = await rpc('metrics.conversation', { conversationId: clean, ...(force ? { force: true } : {}) });
        const dto = normalizeConversationMetricsDto(raw, clean);
        if (dto) metricsCache.set(clean, { ts: Date.now(), data: dto });
        return dto;
      } catch {
        return metricsCache.get(clean)?.data || null;
      }
    })().finally(() => { if (metricsInflight.get(clean) === p) metricsInflight.delete(clean); });
    metricsInflight.set(clean, p);
    return p;
  }

  async function fetchConversationProgress(cid, { force = false, maxAgeMs = 2000 } = {}) {
    const clean = String(cid || '').trim();
    if (!clean || disposed) return null;
    const nowMs = Date.now();
    const hit = !force ? progressCache.get(clean) : null;
    if (hit && (nowMs - hit.ts) <= maxAgeMs) return hit.data;
    if (!force && progressInflight.has(clean)) return progressInflight.get(clean);

    const p = rpc('progress.get', { conversationId: clean })
      .then(res => { if (isObj(res)) progressCache.set(clean, { ts: Date.now(), data: res }); return isObj(res) ? res : null; })
      .catch(() => progressCache.get(clean)?.data || null)
      .finally(() => { if (progressInflight.get(clean) === p) progressInflight.delete(clean); });
    progressInflight.set(clean, p);
    return p;
  }

  const uiText = (zh, en) => (String(settings.language || 'zh-CN').startsWith('zh') ? zh : en);

  function ensureModule(name) {
    if (disposed) return null;
    if (mods.has(name)) return mods.get(name);
    const fn = factories.get(name);
    if (!isFn(fn)) return null;
    try {
      const inst = fn(kernel);
      if (inst) mods.set(name, inst);
      return inst || null;
    } catch (err) {
      try { console.error(`[agy-hyper] ${name} init failed:`, err); } catch {}
      return null;
    }
  }

  function registerModule(name, factory, { eager = false } = {}) {
    if (!name || !isFn(factory)) return;
    factories.set(name, factory);
    if (eager && !disposed) {
      const inst = ensureModule(name);
      if (name === 'hostBridge') hostBridge = inst;
    }
  }

  function syncSidebarNav() {
    if (disposed || !doc?.createElement) return;
    if (settings.enabled === false) { navEl?.remove?.(); navEl = null; return; }
    const target = resolveSidebarNavAnchor(doc, win);
    if (!target?.parent) return;

    if (!navEl?.isConnected) {
      const a = doc.createElement('a');
      a.href = '/hyper';
      a.setAttribute('data-agy-hyper-root', 'nav');
      a.setAttribute('data-testid', 'ah-sidebar-nav');
      const rc = typeof target.referenceLink?.className === 'string' && target.referenceLink.className
        ? target.referenceLink.className
        : 'flex items-center gap-2 px-2.5 py-1.5 rounded-lg text-sm text-secondary-foreground hover:bg-secondary transition-colors';
      a.className = rc.replace(/\bbg-[^\s]+/g, '').trim();
      a.style.cssText = 'display:flex;align-items:center;gap:8px;text-decoration:none;cursor:pointer;user-select:none';

      const ns = 'http://www.w3.org/2000/svg';
      const mkSvg = t => (doc.createElementNS ? doc.createElementNS(ns, t) : doc.createElement(t));
      const icon = doc.createElement('span');
      icon.setAttribute('aria-hidden', 'true');
      icon.style.cssText = 'display:inline-flex;align-items:center;justify-content:center;width:16px;height:16px;flex-shrink:0;color:var(--primary,#3b82f6)';
      const svg = mkSvg('svg');
      svg.setAttribute('viewBox', '0 0 16 16'); svg.setAttribute('width', '15'); svg.setAttribute('height', '15'); svg.setAttribute('fill', 'none');
      const p = mkSvg('path');
      p.setAttribute('d', 'M9.2 1.5L3.5 9h4.1l-.8 5.5L12.5 7H8.4l.8-5.5z');
      p.setAttribute('stroke', 'currentColor'); p.setAttribute('stroke-width', '1.4'); p.setAttribute('stroke-linejoin', 'round');
      svg.appendChild(p); icon.appendChild(svg);

      const lbl = doc.createElement('span');
      lbl.className = 'truncate'; lbl.textContent = 'Hyper';
      navDot = doc.createElement('span');
      navDot.setAttribute('data-testid', 'ah-update-dot');
      navDot.style.cssText = `display:${updateInfo?.updateAvailable ? 'inline-block' : 'none'};width:7px;height:7px;border-radius:50%;background:#10b981;margin-left:auto;flex-shrink:0`;
      a.appendChild(icon); a.appendChild(lbl); a.appendChild(navDot);
      a.addEventListener('click', e => {
        if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
        ensureRouteMounted();
        const r = hostBridge?.getRouter?.();
        if (isFn(r?.navigate)) {
          e.preventDefault();
          void Promise.resolve(r.navigate({ to: '/hyper' })).catch(() => { try { win.location.assign('/hyper'); } catch {} });
        }
      });
      navEl = a;
    }

    if (navEl.parentElement !== target.parent) target.parent.insertBefore(navEl, target.before || null);
    if (String(win?.location?.pathname || '') === '/hyper') {
      navEl.setAttribute('aria-current', 'page');
      navEl.style.background = 'color-mix(in srgb,var(--secondary,#334155) 85%,transparent)';
      navEl.style.color = 'var(--foreground,#f8fafc)';
      navEl.style.fontWeight = '500';
    } else {
      navEl.removeAttribute('aria-current');
      navEl.style.background = ''; navEl.style.color = ''; navEl.style.fontWeight = '';
    }
  }

  function ensureRouteMounted() {
    if (disposed) return false;
    const r = hostBridge?.getRouter?.();
    if (!r) return false;
    if (routeReady && r.routesById?.['/manager-layout/manager-landing-layout/hyper']) return true;
    const component = ensureModule('hyperDashboardView')?.getComponent?.();
    if (!isFn(component)) return false;
    routeReady = Boolean(registerHyperRoute({
      router: r,
      createFileRouteFn: globalObj.createFileRoute,
      component,
      locationObj: win?.location
    }).ok);
    return routeReady;
  }

  function wantMod(name, s) {
    if (s.enabled === false) return false;
    switch (name) {
      case 'hostBridge': return true;
      case 'compositorFx': return Boolean(s.customFont || s.compact || s.userBubbleTint || s.composerWorkingBeam || s.sidebarRunningBeam || s.animationFps > 0);
      case 'composerHud': return Boolean(s.contextRing || s.speedStats || s.composerQuota || s.pasteCollapse || s.sshCommandPaste);
      case 'overviewCards': return Boolean(s.progress || (settingsHydrated && (s.keepOverviewOpen || s.pinOverview)) || s.overviewQuota);
      case 'turnOverlay': return Boolean(s.stageUpdates || s.singleWavyStrikethrough || s.timing || s.toolDetails || s.turnMeta || s.responseBranch || s.messageEdit || s.subagentTelemetry);
      case 'thinkingTranslator': return Boolean(settingsHydrated && s.betaThinkingTranslate);
      // P0-1 HARD GATE: NEVER enable autoAllowGuard before real settings load from Sidecar!
      case 'autoAllowGuard': return Boolean(settingsHydrated && s.autoAllow);
      case 'fileContextMenu': return Boolean(s.fileContextMenu);
      case 'hyperDashboardView': return String(win?.location?.pathname || '') === '/hyper';
      default: return true;
    }
  }

  function ensureNavObserver() {
    const MO = win?.MutationObserver || globalObj?.MutationObserver;
    if (disposed || !doc?.body || !isFn(MO) || navObs) return;
    let t = null;
    navObs = new MO(records => {
      if (disposed || t || isHyperSelfMutation(records)) return;
      t = setTimeout(() => {
        t = null;
        if (disposed) return;
        if (!routeReady) ensureRouteMounted();
        if (!navEl?.isConnected) syncSidebarNav();
        if (!globalObj.__agyHyperScopeExports) ensureScopeProbed();
        mods.get('compositorFx')?.onHostDomMutated?.();
      }, 160);
    });
    navObs.observe(doc.body, { childList: true, subtree: true });
  }

  function ensureScopeProbed() {
    if (disposed || scopeProbeInflight || globalObj.__agyHyperScopeExports) return;
    if (!isFn(globalObj[HYPER_BINDING_NAME])) return;
    const hasAnchor = isFn(globalObj.createFileRoute)
      || isFn(globalObj.createLazyFileRoute)
      || Boolean(globalObj.__TSR_ROUTER__)
      || Boolean(doc?.getElementById?.('root')?.firstChild);
    if (!hasAnchor) return;
    scopeProbeInflight = true;
    void rpc('scope.probe', {}).then(res => {
      if (!disposed && res?.ok) {
        hostBridge?.refreshScopeSymbols?.();
        hostBridge?.sync?.(settings);
      }
    }).catch(() => {}).finally(() => {
      scopeProbeInflight = false;
    });
  }

  function syncModules() {
    if (disposed) return;
    syncBaseCss();
    ensureNavObserver();
    if (factories.has('hostBridge')) {
      hostBridge = ensureModule('hostBridge');
      hostBridge?.sync?.(settings);
    }
    ensureRouteMounted();
    syncSidebarNav();
    ensureScopeProbed();
    for (const name of factories.keys()) {
      if (name === 'hostBridge') continue;
      if (wantMod(name, settings)) {
        try { ensureModule(name)?.sync?.(settings); } catch {}
      } else if (mods.has(name) && name !== 'hyperDashboardView') {
        try { mods.get(name)?.sync?.(settings); } catch {}
      }
    }
  }

  async function boot() {
    if (disposed) return;
    syncModules();
    if (isFn(globalObj[HYPER_BINDING_NAME])) {
      void rpc('settings.get', {}).then(s => {
        if (!disposed && isObj(s)) applySettingsPatch(s, 'init');
      }).catch(() => {});
      void rpc('update.status', {}).then(u => {
        if (!disposed && isObj(u)) applyUpdateInfo(u, false);
      }).catch(() => {});
      ensureScopeProbed();
    }

    const onDomReady = () => {
      if (disposed) return;
      syncModules();
      ensureNavObserver();
      ensureScopeProbed();
    };
    if (doc?.readyState === 'loading' || !doc?.body) {
      if (isFn(doc?.addEventListener)) {
        doc.addEventListener('DOMContentLoaded', onDomReady, { once: true });
        lifecycleCleanups.push(() => { try { doc.removeEventListener('DOMContentLoaded', onDomReady); } catch {} });
      }
    }
    if (doc?.readyState !== 'complete' && isFn(win?.addEventListener)) {
      win.addEventListener('load', onDomReady, { once: true });
      lifecycleCleanups.push(() => { try { win.removeEventListener('load', onDomReady); } catch {} });
    }

    for (const delay of [250, 900, 2200]) {
      const tid = setTimeout(() => {
        bootTimers.delete(tid);
        if (disposed) return;
        const needNav = settings.enabled !== false && !navEl?.isConnected;
        const needObs = Boolean(doc?.body && !navObs);
        const needRoute = !routeReady;
        const needScope = !globalObj.__agyHyperScopeExports;
        if (needNav || needObs || needRoute || needScope) {
          syncModules();
        }
      }, delay);
      tid?.unref?.();
      bootTimers.add(tid);
    }
  }

  const onUnload = () => dispose('unload');
  win?.addEventListener?.('pagehide', onUnload, { once: true });

  function dispose(reason = 'manual') {
    if (disposed) return;
    disposed = true;
    win?.removeEventListener?.('pagehide', onUnload);
    for (const fn of lifecycleCleanups.splice(0)) { try { fn(); } catch {} }
    for (const tid of bootTimers) clearTimeout(tid);
    bootTimers.clear();
    navObs?.disconnect?.(); navObs = null;
    navEl?.remove?.(); navEl = null; navDot = null;
    baseStyleEl?.remove?.(); baseStyleEl = null;
    for (const el of extraStyles.values()) { try { el?.remove?.(); } catch {} }
    extraStyles.clear();
    for (const [id, rec] of pending.entries()) {
      clearTimeout(rec.timer);
      rec.reject(Object.assign(new Error(`RPC aborted (${reason})`), { code: 'ERR_DISPOSED' }));
      pending.delete(id);
    }
    for (const [name, inst] of [...mods.entries()].reverse()) {
      try { inst?.dispose?.(reason); } catch {}
      mods.delete(name);
    }
    metricsCache.clear(); metricsInflight.clear();
    progressCache.clear(); progressInflight.clear();
    portal.dispose(); bus.clear(); cfgSubs.clear();
    if (globalObj[HYPER_DISPATCH_GLOBAL] === dispatchPacket) delete globalObj[HYPER_DISPATCH_GLOBAL];
    if (globalObj.__agyHyper === kernel) delete globalObj.__agyHyper;
  }

  const kernel = {
    version: HYPER_VERSION,
    get disposed() { return disposed; },
    get settings() { return settings; },
    get settingsReady() { return settingsHydrated; },
    get host() { return hostBridge; },
    portal,
    toast: opts => portal.toast(opts),
    uiText,
    bus,
    rpc,
    dispatchPacket,
    fetchConversationMetrics,
    fetchConversationProgress,
    invalidateConversationCache,
    registerModule,
    ensureModule,
    ensureStyle,
    ensureRouteMounted,
    syncModules,
    syncSidebarNav,
    updateSettings: patch => rpc('settings.set', { settings: patch }).then(u => {
      if (isObj(u)) applySettingsPatch(u, 'local');
      return u;
    }),
    getUpdateInfo: () => updateInfo,
    setUpdateInfo: info => { applyUpdateInfo(info, false); bus.emit('update:status', info, { ts: Date.now() }); },
    applySettingsPatch,
    onSettingsChange(fn) {
      if (!isFn(fn)) return () => {};
      cfgSubs.add(fn);
      return () => { cfgSubs.delete(fn); };
    },
    boot,
    dispose
  };

  globalObj.__agyHyper = kernel;
  return kernel;
}
