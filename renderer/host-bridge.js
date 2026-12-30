// agy-hyper Fault-Isolated Host Capability Bridge (Stage 2A)
// - 6 independent fault-isolated probes (store, router, chat, composer, overviewQuota, electronNative)
// - Redux store.subscribe() with 3-pointer reference short-circuit + 80ms/rAF frame coalescing
// - rc~ remote conversation trajectory fallback emitting canonical metrics DTO
// - Disambiguated MUa vs Shd scope probes & real-serializer-verified Mention insertion (zero synthetic item fabrication!)
// - Deep-cloned request parity hook (resolver + sendUserCascadeMessage + segment hook) with static-rule deduplication

const SAFE_CID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_~-]{0,127}$/;
export const REMOTE_CONTROL_ID_RE = /^rc~[a-zA-Z0-9_-]{1,64}~[a-zA-Z0-9_-]{1,120}$/;
export const VALID_CONTEXT_LIMITS = Object.freeze([0, 256000, 400000, 500000, 1000000]);

const STAGE_PROMPT = 'Before the first substantial tool batch, write one concise sentence in the user language stating the immediate action and goal. At meaningful findings or direction shifts, write one or two concise sentences summarizing the result and next step, then continue immediately without narrating every command or exposing private reasoning.';
const IO_PROMPT = 'Minimize round-trips: prefer native read_file (150-200 line windows, <300 lines whole, never re-read unchanged files) and batch independent reads, searches, and edits in parallel. Scope grep -rn to explicit source directories, use git ls-files or ls, run bare read-only commands with relative paths, and join dependent build/test steps with &&.';

const INPUT_SEL = '[aria-label="Message input"],[data-agy-original-aria-label="Message input"],[data-testid="agent-input-box"]';
const PANE_SEL = '[data-testid="conversation-view"],[data-testid="side-question-tab-conversation"],[data-testid="subagent-tab-conversation"]';

const isFn = v => typeof v === 'function';
const isObj = v => Boolean(v && typeof v === 'object');
const isStr = v => typeof v === 'string';
const mkErr = (msg, code) => Object.assign(new Error(msg), { code });

export function isRemoteConversationId(id) {
  return isStr(id) && REMOTE_CONTROL_ID_RE.test(id);
}

export function extractConversationIdFromPath(pathname, { allowComposite = true } = {}) {
  if (!isStr(pathname) || !pathname) return '';
  const m = pathname.match(/^\/c\/([^/?#]+)(?:[/?#]|$)/);
  if (!m) return '';
  const parts = allowComposite ? m[1].split('+') : [m[1]];
  let first = '';
  for (let i = 0; i < parts.length; i++) {
    if (!parts[i]) return '';
    let dec;
    try { dec = decodeURIComponent(parts[i]); } catch { return ''; }
    if (!SAFE_CID_RE.test(dec)) return '';
    if (i === 0) first = dec;
  }
  return first;
}

export function stepIndexOfMeta(meta, syms = null) {
  if (!isObj(meta)) return undefined;
  if (isFn(syms?.HU)) {
    try {
      const idx = syms.HU(meta);
      if (Number.isInteger(idx)) return idx;
    } catch {}
  }
  const d = meta?.sourceTrajectoryStepInfo?.stepIndex ?? meta?.stepIndex;
  return Number.isInteger(d) ? d : undefined;
}

export function isAutoCommitTrajectory(entry) {
  if (!isObj(entry)) return false;
  return entry.trajectoryType === 23 || entry.trajectoryMetadata?.trajectoryType === 23 || entry.metadata?.trajectoryType === 23;
}

function normUri(u) {
  try { return decodeURIComponent(String(u || '').trim()).replace(/\/+$/, '').toLowerCase(); }
  catch { return String(u || '').trim().replace(/\/+$/, '').toLowerCase(); }
}

/**
 * Validates outbound `items` array for real `chunk.case === 'item'` scope items.
 * `expectedSpecs` entries may be a string URI or `{ uri, kind: 'file' | 'directory' }`.
 */
export function validateMentionItems(items, expectedSpecs = []) {
  if (!Array.isArray(items)) return { ok: false, code: 'ERR_ITEMS_NOT_ARRAY', matchedUris: [] };
  const matched = [];
  for (const it of items) {
    if (!isObj(it)) continue;
    const ch = it.chunk;
    if (!isObj(ch)) return { ok: false, code: 'ERR_MISSING_CHUNK', matchedUris: [] };
    if (ch.case === 'item') {
      const sc = ch.value?.scopeItem;
      if (!sc || !isStr(sc.case) || !isObj(sc.value)) {
        return { ok: false, code: 'ERR_INVALID_SCOPE_ITEM', matchedUris: matched.map(x => x.uri) };
      }
      const uri = String(sc.value.absoluteUri || sc.value.uri || '').trim();
      if ((sc.case === 'file' || sc.case === 'directory') && !uri.startsWith('file://')) {
        return { ok: false, code: 'ERR_MISSING_ABSOLUTE_URI', matchedUris: matched.map(x => x.uri) };
      }
      if (uri) matched.push({ kind: sc.case, uri });
    } else if (ch.case !== 'text') {
      return { ok: false, code: 'ERR_UNKNOWN_CHUNK_CASE', matchedUris: matched.map(x => x.uri) };
    }
  }

  for (const spec of expectedSpecs) {
    const expUri = isStr(spec) ? spec.trim() : String(spec?.uri || '').trim();
    const expKind = isObj(spec) && isStr(spec.kind) ? spec.kind : '';
    if (!expUri) continue;
    const target = normUri(expUri);
    const hit = matched.find(m => normUri(m.uri) === target && (!expKind || m.kind === expKind));
    if (!hit) {
      return { ok: false, code: 'ERR_EXPECTED_MENTION_MISSING', missingUri: expUri, matchedUris: matched.map(x => x.uri) };
    }
  }
  return { ok: true, code: 'OK', matchedUris: matched.map(x => x.uri) };
}

/**
 * Serializes a Lexical root JSON tree using ONLY a real host node-to-item serializer (`toItemFn`).
 * NEVER fabricates synthetic `chunk.case = 'item'` objects when `toItemFn` is missing!
 */
function serializeLexicalItemsWithHost(root, toItemFn) {
  if (!root || root.type !== 'root' || !Array.isArray(root.children) || !isFn(toItemFn)) return null;
  const items = [];
  const pushTxt = t => {
    if (!t) return;
    const p = items.at(-1);
    if (p?.chunk?.case === 'text') p.chunk.value += t;
    else items.push({ chunk: { case: 'text', value: t } });
  };
  const walk = n => {
    if (!isObj(n)) return true;
    if (n.type === 'linebreak') { pushTxt('\n'); return true; }
    if (n.type === 'tab') { pushTxt('\t'); return true; }
    if ((n.type === 'text' || n.type === 'dictation-draft-text') && isStr(n.text)) { pushTxt(n.text); return true; }
    if (n.type === 'contextScopeItemMention' || n.type === 'beautifulMention' || n.type === 'mention') {
      if (String(n.data?.resolving) === 'true') return false;
      try {
        const c = toItemFn(n);
        if (c?.chunk?.case === 'item') { items.push(c); return true; }
      } catch {}
      return false;
    }
    return Array.isArray(n.children) ? n.children.every(walk) : true;
  };
  for (let i = 0; i < root.children.length; i++) {
    if (i > 0) pushTxt('\n');
    if (!walk(root.children[i])) return null;
  }
  return items;
}

function scanScopes(g = globalThis) {
  const syms = Object.create(null);
  const seen = new Set();
  const list = [];
  let hostBag = null;
  for (const bag of [g.__agyHyperScopeExports, g.__agyScopeExports]) {
    if (isObj(bag)) {
      hostBag ||= bag;
      for (const name of Object.keys(bag)) {
        if (!seen.has(name)) { seen.add(name); list.push({ name, value: bag[name], bag }); }
      }
    }
  }
  if (!list.length) return syms;
  syms._bag = hostBag;

  const unwrap = v => {
    let c = v;
    for (let i = 0; i < 3 && c && !isFn(c); i++) {
      if (c.$$typeof === Symbol.for('react.forward_ref')) c = c.render;
      else if (c.$$typeof === Symbol.for('react.memo')) c = c.type;
      else return null;
    }
    return isFn(c) ? c : null;
  };

  const fns = list.map(e => {
    const callable = unwrap(e.value);
    let src = '';
    if (callable) { try { src = Function.prototype.toString.call(callable); } catch {} }
    return src ? { ...e, callable, src } : null;
  }).filter(Boolean);

  // Deduplicate by callable identity (matching Powertools native-bindings.js:79)
  const pick = pred => {
    const hits = [...new Map(fns.filter(e => pred(e.src)).map(e => [e.callable, e])).values()];
    return hits.length === 1 ? hits[0] : null;
  };

  const hu = pick(s => s.includes('sourceTrajectoryStepInfo?.stepIndex') && s.length < 180);
  if (hu) syms.HU = hu.value;

  // Disambiguated MUa vs Shd: MUa delegates directly `function X(a,b){Y(a,...` (never `{return ...}`) whereas Shd constructs `{scopeItem:{case:...}}`!
  const mua = pick(s => s.includes('ContextScopeItemSchema') && s.includes('absoluteUri:') && !s.includes('switch(') && s.length < 250 && /^\s*function\s+[\w$]*\s*\(\s*\w+\s*,\s*\w+\s*\)\s*\{\s*(?!return\b)[\w$]+\s*\(\s*\w+\s*,/.test(s));
  if (mua) syms.MUa = mua.value;

  const shd = pick(s => s.includes('ContextScopeItemSchema') && /scopeItem:\{case:[A-Za-z_$]/.test(s) && s.includes('absoluteUri:') && !s.includes('switch(') && s.length < 210);
  if (shd) syms.Shd = shd.value;

  const gy = pick(s => s.includes('.isCollapsed()') && s.includes('.insertNodes(') && s.includes('discrete:!0') && s.length < 320);
  if (gy) syms.Gy = gy.value;

  const c2i = pick(s => s.includes('TextOrScopeItemSchema') && s.includes('ContextScopeItemSchema') && s.includes('contextScopeItemMention') && s.includes('case:"item"'));
  if (c2i) syms.composerNodeToItem = c2i.value;

  const ij = pick(s => s.includes('._dirtyElements') && s.includes('._dirtyLeaves') && s.includes('JSON.parse'));
  if (ij) syms.IJ = ij.value;

  const ln = pick(s => s.includes('JSON.stringify') && s.includes('version:1') && (s.includes('chunk.case') || s.includes('type:"root"')));
  if (ln) syms.LN = ln.value;

  const wb = pick(s => s.includes('.$typeName=') && s.includes('.members') && s.includes('oneof') && s.includes('Object.create'));
  if (wb) syms.Wb = wb.value;

  const seg = pick(s => s.includes('getStepRendererConfig:') && s.includes('hasBeenCollapsed:') && s.includes('leadingSteps:'));
  if (seg) { syms.segment = seg.value; syms.segmentName = seg.name; syms.segmentBag = seg.bag; }

  const rh = pick(s => s.includes('lookupCustomModelInfo') && s.includes('checkpointConfig=void 0') && s.length < 950);
  if (rh) {
    syms.resolve = rh.value; syms.resolveName = rh.name; syms.resolveBag = rh.bag;
    const cm = rh.src.match(/=([\w$]+)\([\w$]+\.CascadeConfigSchema,/);
    const ce = cm && list.find(e => e.name === cm[1]);
    if (isFn(ce?.value)) syms.tc = ce.value;
  }
  for (const e of list) {
    try {
      if (isObj(e.value)) {
        if (!syms.I && Object.getOwnPropertyDescriptor(e.value, 'CascadeConfigSchema')?.value) syms.I = e.value;
        if (!syms.YF && Object.getOwnPropertyDescriptor(e.value, 'ConversationAnnotationsSchema')?.value) syms.YF = e.value;
      }
    } catch {}
  }
  return syms;
}

export function createHostBridge(kernel, {
  doc = globalThis.document,
  win = globalThis.window || globalThis,
  globalObj = globalThis
} = {}) {
  let disposed = false, fKey = '', sFib = null, sRef = null;
  let syms = scanScopes(globalObj);

  const health = {
    store: { ok: false, error: '', checkedAt: 0 },
    router: { ok: false, error: '', checkedAt: 0 },
    chat: { ok: false, error: '', checkedAt: 0 },
    composer: { ok: false, error: '', checkedAt: 0 },
    overviewQuota: { ok: false, error: '', checkedAt: 0 },
    electronNative: { ok: false, error: '', checkedAt: 0 }
  };

  function mark(name, ok, err = '') {
    const r = health[name];
    if (!r) return;
    r.ok = Boolean(ok);
    r.error = ok ? '' : String(err?.message || err || 'unavailable');
    r.checkedAt = Date.now();
  }

  function fiber(el) {
    if (!isObj(el)) return undefined;
    if (fKey && Object.hasOwn(el, fKey)) return el[fKey];
    const k = Object.keys(el).find(x => x.startsWith('__reactFiber$'));
    if (k) fKey = k;
    return k ? el[k] : undefined;
  }

  function providers(el) {
    const out = [];
    for (let n = fiber(el); n; n = n.return) {
      if (n.tag === 10 && n.memoizedProps?.value !== undefined) out.push({ type: n.type, value: n.memoizedProps.value });
    }
    return out;
  }

  function pageSource() {
    if (!doc?.querySelector) return null;
    return doc.querySelector(INPUT_SEL) || doc.querySelector('a[href="/customizations"]') || doc.querySelector('#root')?.firstElementChild || doc.body?.firstElementChild || null;
  }

  const findVal = (el, pred) => providers(el || pageSource()).map(p => p.value).find(v => v && pred(v)) || null;

  function getStore() {
    try {
      const el = pageSource(), f = fiber(el);
      if (f && f === sFib && sRef) { mark('store', true); return sRef; }
      const s = findVal(el, v => isFn(v.store?.getState) && isFn(v.store?.dispatch))?.store || null;
      if (f && s) { sFib = f; sRef = s; }
      mark('store', Boolean(s), s ? '' : 'store_not_mounted');
      return s;
    } catch (e) { mark('store', false, e); return null; }
  }

  function getRouter() {
    try {
      if (isFn(globalObj.__TSR_ROUTER__?.navigate)) { mark('router', true); return globalObj.__TSR_ROUTER__; }
      const r = findVal(null, v => isFn(v.navigate) && (isFn(v.buildRouteTree) || v.routesById));
      mark('router', Boolean(r), r ? '' : 'router_not_mounted');
      return r;
    } catch (e) { mark('router', false, e); return null; }
  }

  function getChatService(el = null) {
    try {
      const svc = findVal(el, v => isFn(v.forkConversation) || isFn(v.sendUserCascadeMessage));
      mark('chat', Boolean(svc), svc ? '' : 'chat_service_not_mounted');
      return svc;
    } catch (e) { mark('chat', false, e); return null; }
  }

  function getStepContext(el = null) {
    try { return findVal(el, v => v.stepHandler && isFn(v.sendMessage)); }
    catch { return null; }
  }

  function findComposer(el = null) {
    try {
      const list = [];
      const d = el?.closest?.(INPUT_SEL);
      if (d) list.push(d);
      if (el && el !== d) list.push(el);
      const si = el?.closest?.(PANE_SEL)?.querySelector?.(INPUT_SEL);
      if (si && !list.includes(si)) list.push(si);
      const mi = doc?.querySelector?.('[data-testid="conversation-view"] [data-testid="agent-input-box"]') || doc?.querySelector?.('[data-testid="agent-input-box"]') || pageSource();
      if (mi && !list.includes(mi)) list.push(mi);

      for (const a of list) {
        const ps = providers(a);
        const ib = ps.find(p => p.value?.inputBoxRef && isFn(p.value?.getLexicalEditor))?.value;
        const ch = ps.find(p => p.value?.inputBoxRef?.current)?.value;
        const box = ib?.inputBoxRef?.current || ch?.inputBoxRef?.current || null;
        const editor = box?.lexicalRef?.current || ib?.getLexicalEditor?.() || null;
        if (box || editor) { mark('composer', true); return { box, editor, anchor: a }; }
      }
      mark('composer', false, 'composer_not_mounted');
      return null;
    } catch (e) { mark('composer', false, e); return null; }
  }

  function getCloudCodeService(el = null) {
    try {
      const v = findVal(el, x => isFn((x.core?.cloudCodeService || x.cloudCodeService)?.retrieveUserQuotaSummary));
      return v?.core?.cloudCodeService || v?.cloudCodeService || null;
    } catch { return null; }
  }

  function getOverview() {
    try {
      const ov = findVal(null, v => v.cascadeId !== undefined && isFn(v.togglePanel));
      mark('overviewQuota', Boolean(ov || getCloudCodeService() || getChatService()?.retrieveUserQuotaSummary));
      return ov;
    } catch (e) { mark('overviewQuota', false, e); return null; }
  }

  async function retrieveQuotaSummary({ forceRefresh = false } = {}) {
    const force = Boolean(forceRefresh);
    const svc = getChatService();
    if (isFn(svc?.retrieveUserQuotaSummary)) { mark('overviewQuota', true); return await svc.retrieveUserQuotaSummary(force ? { forceRefresh: true } : {}); }
    const ccs = getCloudCodeService();
    if (isFn(ccs?.retrieveUserQuotaSummary)) { mark('overviewQuota', true); return await ccs.retrieveUserQuotaSummary(force); }
    const entry = getStore()?.getState?.()?.modelQuotaApi?.queries?.all;
    const data = entry?.data;
    if (entry?.readFailed || data?.readFailed || entry?.status === 'rejected' || entry?.error) throw new Error('Quota cache read failed');
    if (force || !Array.isArray(data?.groups) || !data.groups.length) throw new Error('Live quota service unavailable');
    mark('overviewQuota', true);
    return { response: data, cached: true, fetchedAt: Number.isFinite(entry.fulfilledTimeStamp) ? entry.fulfilledTimeStamp : Date.now() };
  }

  function getElectronNative() {
    try {
      const en = globalObj.electronNative || null;
      mark('electronNative', Boolean(en), en ? '' : 'electron_native_absent');
      return en;
    } catch (e) { mark('electronNative', false, e); return null; }
  }

  const isRemoteSshWindow = () => Boolean(
    globalObj.sshRemote?.kind === 'ssh' || /(?:^|\s)(?:\(SSH:\s*[^)]+\)|\[SSH:\s*[^\]]+\])\s*$/i.test(String(doc?.title || ''))
  );

  const currentConversationId = () => extractConversationIdFromPath(win?.location?.pathname || '');

  function capabilities() {
    const s = getStore()?.getState?.();
    const m = findVal(null, v => v.cascadeContext)?.cascadeContext?.state?.selectedModel;
    return {
      email: String(s?.userStatus?.email || '').trim(),
      name: String(s?.userStatus?.name || '').trim(),
      plan: String(s?.userStatus?.userTier?.name || '').trim(),
      model: String(m?.label || '').trim()
    };
  }

  function composerCascadeId(el, boundary = null) {
    const stop = boundary && fiber(boundary);
    let cand = '';
    for (let n = fiber(el); n; n = n.return) {
      if (boundary && (n === stop || n === stop?.alternate || n.stateNode === boundary)) return cand;
      if (cand) continue;
      const p = n.memoizedProps;
      const id = p?.conversationId || p?.effectiveCascadeId || p?.cascadeId || p?.value?.cascadeId || p?.value?.cascadeContext?.cascadeId || p?.value?.cascadeContext?.state?.conversationId;
      if (isStr(id) && id) {
        if (!boundary) return id;
        cand = id;
      }
    }
    return '';
  }

  function readLiveAgentState(cid) {
    if (!cid || disposed) return null;
    const els = doc?.querySelectorAll ? [...doc.querySelectorAll(INPUT_SEL)] : [];
    for (const el of els) {
      try {
        const st = findVal(el, v => v.cascadeContext)?.cascadeContext?.state?.agentStateProvider?.getState?.();
        if (st?.conversationId === cid) return st;
      } catch {}
    }
    try {
      const st = findVal(null, v => v.cascadeContext)?.cascadeContext?.state?.agentStateProvider?.getState?.();
      return st?.conversationId === cid ? st : null;
    } catch { return null; }
  }

  function countSubs(st, rootId) {
    const sums = st?.trajectorySummaries?.summaries;
    if (!sums || !rootId) return 0;
    let n = 0;
    for (const [id, e] of Object.entries(sums)) {
      if (!e || id === rootId || e.killed || isAutoCommitTrajectory(e)) continue;
      const m = e.trajectoryMetadata || {};
      if ((m.parentConversationId || e.parentConversationId || m.rootConversationId || e.rootConversationId) !== rootId) continue;
      const code = Number(e.status || 0);
      if (code === 2 || code === 4 || (Array.isArray(e.waitingSteps) && e.waitingSteps.length > 0)) n++;
    }
    return n;
  }

  function getExecutionSummary(cid = currentConversationId()) {
    if (!cid) return null;
    const live = readLiveAgentState(cid);
    const st = getStore()?.getState?.();
    const sum = st?.trajectorySummaries?.summaries?.[cid] || null;
    if (isAutoCommitTrajectory(live) || isAutoCommitTrajectory(sum)) return null;

    const slice = live?.trajectorySlice;
    const steps = Array.isArray(slice?.stepsInSlice) ? slice.stepsInSlice : [];
    const base = Number(slice?.stepsSlice?.startIndex || 0);
    const start = live?.turns?.at(-1)?.startStepIndex;
    const tail = Number.isInteger(start) ? steps.filter((_, i) => base + i >= start) : [];
    const waitStep = [...tail].reverse().find(s => s?.status === 9) || live?.waitingSteps?.[0] || sum?.waitingSteps?.[0] || null;
    const last = tail.at(-1) || null;
    const status = Number(live?.status ?? sum?.status ?? 0);
    const hasThink = Boolean(last?.step?.case === 'plannerResponse' && String(last?.step?.value?.thinking || '').trim() && !String(last?.step?.value?.response || '').trim());
    const waiting = Boolean(waitStep);
    const running = status === 2 || status === 4 || tail.some(s => s?.status === 2 || s?.status === 9);

    // P0-1: NEVER synthesize a generic 'waiting' string when concrete step/toolCall/request identity is absent!
    const rawWaitIdx = stepIndexOfMeta(waitStep?.metadata, syms);
    const waitId = waitStep
      ? String(waitStep?.metadata?.toolCall?.id || waitStep?.interactionId || waitStep?.requestId || (Number.isInteger(rawWaitIdx) ? `step-${rawWaitIdx}` : '')).trim()
      : '';

    return {
      conversationId: cid,
      status,
      running,
      waiting,
      thinking: running && !waiting && hasThink,
      turnStartStepIndex: Number.isInteger(start) ? start : null,
      waitingStepIdentity: waitId,
      activeSubagents: countSubs(st, cid)
    };
  }

  function getRunningSidebarMap() {
    const map = new Map();
    const sums = getStore()?.getState?.()?.trajectorySummaries?.summaries;
    if (isObj(sums)) {
      for (const [id, e] of Object.entries(sums)) {
        if (!e || e.killed || isAutoCommitTrajectory(e) || e.annotations?.archived) continue;
        const m = e.trajectoryMetadata || {};
        const rootId = String(m.rootConversationId || e.rootConversationId || m.parentConversationId || e.parentConversationId || '').trim();
        const st = Number(e.status || 0);
        const waiting = Array.isArray(e.waitingSteps) && e.waitingSteps.length > 0;
        const term = e.latestExecutorTerminationReason ?? e.terminationReason;
        if (!(st === 2 || st === 4 || waiting || (st === 1 && ![1, 2, 3, 6, 11].includes(term) && Boolean(e.notFullyIdle)))) continue;
        const tid = rootId || id;
        const prev = map.get(tid) || { status: 'running', hasSubagents: false };
        if (waiting) prev.status = 'waiting';
        if ((rootId && rootId !== id) || e.hasRunningSubagents || e.hasActiveChildren) prev.hasSubagents = true;
        map.set(tid, prev);
      }
    }
    const activeCid = currentConversationId();
    if (activeCid) {
      const ex = getExecutionSummary(activeCid);
      if (ex?.running || ex?.waiting) {
        const prev = map.get(activeCid) || { status: 'running', hasSubagents: false };
        if (ex.waiting) prev.status = 'waiting';
        if (ex.activeSubagents > 0) prev.hasSubagents = true;
        map.set(activeCid, prev);
      }
    }
    return map;
  }

  const subs = new Set();
  let unsubStore = null, p0 = null, p1 = null, p2 = null, pCid = '', pSig = '', cTimer = null, cRaf = 0;

  const liveSig = cid => {
    const st = cid ? readLiveAgentState(cid) : null;
    return st ? `${st.status || 0}|${st.turns?.length || 0}|${st.trajectorySlice?.stepsInSlice?.length || 0}|${st.waitingSteps?.length || 0}` : '';
  };

  function flushNotify() {
    cTimer = null; cRaf = 0;
    if (disposed) return;
    const s = getStore()?.getState?.() || null;
    for (const fn of [...subs]) { try { fn(s); } catch {} }
  }

  function subStore() {
    if (unsubStore || disposed) return;
    const s = getStore();
    if (!isFn(s?.subscribe)) return;
    unsubStore = s.subscribe(() => {
      if (disposed) return;
      const st = s.getState?.();
      const n0 = st?.trajectorySummaries?.summaries || null;
      const n1 = st?.trajectorySummaries?.externalSummaries || null;
      const n2 = st?.userStatus || null;
      const cid = currentConversationId();
      const sig = liveSig(cid);
      if (n0 === p0 && n1 === p1 && n2 === p2 && cid === pCid && sig === pSig) return;
      p0 = n0; p1 = n1; p2 = n2; pCid = cid; pSig = sig;
      if (cTimer || cRaf) return;
      cTimer = setTimeout(() => {
        cTimer = null;
        if (disposed) return;
        if (isFn(win?.requestAnimationFrame) && !doc?.hidden) {
          let ran = false;
          const rid = win.requestAnimationFrame(() => { ran = true; flushNotify(); });
          if (!ran) cRaf = rid;
        } else {
          flushNotify();
        }
      }, 80);
      cTimer?.unref?.();
    });
  }

  function onStoreUpdate(fn) {
    if (!isFn(fn)) return () => {};
    subs.add(fn); subStore();
    return () => { subs.delete(fn); };
  }

  let quietUntil = 0;
  const tops = new WeakMap();
  const onScroll = e => {
    const t = e?.target;
    if (disposed || typeof t?.scrollTop !== 'number' || !t.closest?.('[data-testid="conversation-view"]')) return;
    const prev = tops.get(t);
    tops.set(t, t.scrollTop);
    if (prev !== undefined && t.scrollTop < prev && isRemoteConversationId(currentConversationId())) quietUntil = Date.now() + 15000;
  };
  doc?.addEventListener?.('scroll', onScroll, { capture: true, passive: true });

  async function readRemoteConversationMetrics(cid) {
    if (!isRemoteConversationId(cid)) return null;
    let raw = readLiveAgentState(cid);
    if (!raw?.trajectorySlice && Date.now() >= quietUntil) {
      const svc = getChatService();
      if (isFn(svc?.getCascadeTrajectory)) {
        try {
          const res = await svc.getCascadeTrajectory({ cascadeId: cid, verbosity: 1 });
          if (res?.trajectory) raw = { trajectorySlice: res.trajectory };
        } catch {}
      }
    }
    const sl = raw?.trajectorySlice;
    if (!sl) return null;
    const steps = Array.isArray(sl.stepsInSlice) ? sl.stepsInSlice : (Array.isArray(sl.steps) ? sl.steps : []);
    const gens = Array.isArray(sl.generatorMetadatasInSlice) ? sl.generatorMetadatasInSlice : (Array.isArray(sl.generatorMetadata) ? sl.generatorMetadata : []);
    const base = Number(sl.stepsSlice?.startIndex || 0);
    const turns = [];
    let cur = null, focus = '';
    for (let i = 0; i < steps.length; i++) {
      const s = steps[i], idx = stepIndexOfMeta(s?.metadata, syms) ?? (base + i), c = s?.step?.case, v = s?.step?.value || {};
      if (c === 'userInput') {
        cur = {
          turnNumber: turns.length + 1, stepIndexStart: idx, stepIndexEnd: idx,
          promptTitle: String(v.userResponse || '').slice(0, 120), status: 'complete',
          inputTokens: 0, cacheReadTokens: 0, outputTokens: 0, toolCallCount: 0, toolCalls: [], durationMs: null, modelName: '', shortModel: ''
        };
        turns.push(cur);
      } else if (cur) {
        if (idx > cur.stepIndexEnd) cur.stepIndexEnd = idx;
        if (c === 'plannerResponse' && Array.isArray(v.toolCalls)) {
          cur.toolCallCount += v.toolCalls.length;
          for (const tc of v.toolCalls) {
            if (/(?:^|[:.])update_focus$/.test(String(tc?.name || ''))) {
              try { focus = String(JSON.parse(tc.argumentsJson || '{}')?.focus || focus); } catch {}
            }
            cur.toolCalls.push({ toolName: String(tc?.name || 'tool'), durationMs: null });
          }
        }
      }
    }
    let inT = 0, caT = 0, outT = 0, ctxU = 0, ctxM = 0, modelName = '';
    for (const g of gens) {
      const cm = g?.metadata?.case === 'chatModel' ? g.metadata.value : null;
      const u = cm?.usage;
      if (u) { inT += Number(u.inputTokens || 0); caT += Number(u.cacheReadTokens || 0); outT += Number(u.outputTokens || 0); }
      if (cm?.modelDisplayName) modelName = String(cm.modelDisplayName);
      const cw = cm?.chatStartMetadata?.contextWindowMetadata;
      if (Number(cw?.maxContextTokens) > 0) { ctxM = Number(cw.maxContextTokens); ctxU = Number(cw.estimatedTokensUsed || 0); }
    }
    const used = ctxU > 0 ? ctxU : (inT + caT > 0 ? inT + caT : null);
    const max = ctxM > 0 ? ctxM : null;
    return {
      ok: true, conversationId: cid, source: 'remote-provider', isUnknown: false, modelName, focus,
      contextWindow: {
        usedTokens: used, maxTokens: max, ratio: (used && max) ? used / max : null,
        inputTokens: inT, outputTokens: outT, cacheReadTokens: caT, cacheWriteTokens: 0, categories: [], latestCheckpoint: null
      },
      telemetry: {
        totalInput: inT, totalOutput: outT, totalCacheRead: caT, inputTokens: inT, outputTokens: outT, cacheReadTokens: caT,
        totalTokens: inT + caT + outT, totalCostUsd: null, costUsd: null, cacheSavingsUsd: null,
        avgTps: null, peakTps: null, avgTtftMs: null, requestCount: gens.length, errorCount: 0, turnCount: turns.length, stepCount: steps.length
      },
      turns, usageEvents: []
    };
  }

  function resolveHostItemSerializer(comp) {
    if (isFn(syms.composerNodeToItem)) return syms.composerNodeToItem;
    if (isFn(comp?.box?.composerNodeToItem)) return comp.box.composerNodeToItem;
    if (isFn(comp?.editor?.composerNodeToItem)) return comp.editor.composerNodeToItem;
    return null;
  }

  function canInsertVerifiedMention(sourceElOrComp = null) {
    refreshScopeSymbols();
    const comp = isObj(sourceElOrComp) && ('editor' in sourceElOrComp || 'box' in sourceElOrComp) ? sourceElOrComp : findComposer(sourceElOrComp);
    const editor = comp?.editor;
    if (!editor) return false;
    const toItem = resolveHostItemSerializer(comp);
    if (!isFn(toItem) && !isFn(comp?.box?.serializeItems)) return false;
    return Boolean(isFn(syms.MUa) || (isFn(syms.Gy) && isFn(syms.Shd)) || (isFn(editor.setEditorState) && (isFn(editor.parseEditorState) || isFn(syms.IJ))));
  }

  // Verified Mention Insertion (Requires REAL host outbound item serializer — zero synthetic item fabrication!)
  async function insertVerifiedMention({ uri, isDirectory = false, name = '', sourceEl = null } = {}) {
    const clean = String(uri || '').trim();
    if (!clean.startsWith('file://')) {
      const m = kernel.uiText('无效的文件 URI，已拒绝插入引用', 'Invalid file URI; mention blocked');
      kernel.toast({ title: kernel.uiText('引用失败', 'Mention failed'), message: m, tone: 'error' });
      throw mkErr(m, 'ERR_INVALID_MENTION_URI');
    }
    const comp = findComposer(sourceEl);
    const editor = comp?.editor;
    if (!editor) {
      const m = kernel.uiText('未找到可用输入框，无法插入文件引用', 'Composer unavailable');
      kernel.toast({ title: kernel.uiText('引用失败', 'Mention failed'), message: m, tone: 'error' });
      throw mkErr(m, 'ERR_NO_COMPOSER');
    }
    refreshScopeSymbols();
    if ((!syms.composerNodeToItem || (!syms.MUa && !syms.Shd)) && isFn(kernel?.rpc)) {
      try { if ((await kernel.rpc('scope.probe', {}))?.ok) refreshScopeSymbols(); } catch {}
    }

    const toItem = resolveHostItemSerializer(comp);
    const boxSerialize = isFn(comp?.box?.serializeItems) ? () => comp.box.serializeItems() : null;
    if (!isFn(toItem) && !boxSerialize) {
      const m = kernel.uiText('宿主文件引用序列化器不可用，已阻止伪造纯文本退化。', 'Host Mention serializer unavailable; blocked unverified insertion.');
      kernel.toast({ title: kernel.uiText('无法插入真文件引用', 'Verified Mention Unavailable'), message: m, tone: 'error' });
      throw mkErr(m, 'ERR_HOST_SERIALIZER_UNAVAILABLE');
    }

    const kind = isDirectory ? 'directory' : 'file';
    const before = editor.getEditorState?.();
    let inserted = false;

    try {
      if (kind === 'file' && isFn(syms.MUa)) { syms.MUa(editor, clean); inserted = true; }
      else if (isFn(syms.Gy) && isFn(syms.Shd)) { syms.Gy(editor, syms.Shd(kind, clean)); inserted = true; }
    } catch { inserted = false; }

    if (!inserted && isFn(editor.setEditorState)) {
      const parse = isFn(editor.parseEditorState) ? s => editor.parseEditorState(s) : (isFn(syms.IJ) ? s => syms.IJ(editor, s) : null);
      if (parse) {
        try {
          let base = name;
          if (!base) { try { base = decodeURIComponent(clean.split('#')[0].split('?')[0]).replace(/[\\/]+$/, '').split(/[\\/]/).pop() || kind; } catch { base = kind; } }
          const payload = kind === 'directory' ? { directory: { absoluteUri: clean } } : { file: { absoluteUri: clean } };
          const cur = editor.getEditorState?.()?.toJSON?.() || { root: { type: 'root', format: '', indent: 0, version: 1, direction: null, children: [] } };
          const copy = JSON.parse(JSON.stringify(cur));
          const kids = Array.isArray(copy.root?.children) ? copy.root.children : (copy.root.children = []);
          let p = kids.at(-1);
          if (!p || p.type !== 'paragraph' || !Array.isArray(p.children)) {
            p = { type: 'paragraph', format: '', indent: 0, version: 1, direction: null, children: [] };
            kids.push(p);
          }
          p.children.push(
            { type: 'contextScopeItemMention', version: 1, trigger: '@', value: base, mentionName: base, data: { kind, resolving: 'false', data: JSON.stringify(payload) } },
            { detail: 0, format: 0, mode: 'normal', style: '', text: ' ', type: 'text', version: 1 }
          );
          const next = parse(JSON.stringify(copy));
          if (next) { editor.setEditorState(next); inserted = true; }
        } catch { inserted = false; }
      }
    }

    const outItems = boxSerialize ? boxSerialize() : serializeLexicalItemsWithHost(editor.getEditorState?.()?.toJSON?.()?.root, toItem);
    const ver = outItems ? validateMentionItems(outItems, [{ uri: clean, kind }]) : { ok: false, code: 'ERR_LEXICAL_SERIALIZE_FAILED' };
    if (!inserted || !ver.ok) {
      if (before && isFn(editor.setEditorState)) { try { editor.setEditorState(before); } catch {} }
      const m = kernel.uiText('文件引用出站序列化校验未通过，已阻止退化为纯文本。', 'Verified Mention round-trip failed; blocked plain-text fallback.');
      kernel.toast({ title: kernel.uiText('无法插入真文件引用', 'Verified Mention Unavailable'), message: `${m} (${ver.code})`, tone: 'error' });
      throw mkErr(m, ver.code || 'ERR_MENTION_VERIFY_FAILED');
    }
    try { editor.focus?.(); } catch {}
    return { ok: true, kind, uri: clean, items: outItems };
  }

  // Deep-Cloned Request-Level & Resolver/Segment Parity Hooks (#3, #4, #9)
  let hookedSvc = null, origSend = null;
  let origResolve = null, resolveBag = null, resolveKey = '';
  let origSegment = null, segmentBag = null, segmentKey = '';
  const sessLim = new Map();
  let curCfg = kernel?.settings || {};

  function writeScopeHook(bag, key, fn) {
    if (!isObj(bag) || !key) return false;
    try {
      const desc = Object.getOwnPropertyDescriptor(bag, key);
      if (desc && !desc.writable && !desc.set) return false;
      bag[key] = fn;
      return bag[key] === fn;
    } catch { return false; }
  }

  function configureCascadeConfig(rawCfg, cid = '') {
    if (kernel?.settingsReady === false) return rawCfg;
    const { I, Wb, tc } = syms;
    const sl = cid && curCfg.sessionContextLimit ? (sessLim.get(cid) || 0) : 0;
    const lim = sl > 0 ? sl : (Number(curCfg.contextLimit) || 0);
    const on = curCfg.enabled !== false;
    const wStage = Boolean(on && curCfg.stageUpdates);
    const wIo = Boolean(on && curCfg.efficientIO);
    if (!(lim > 0 || wStage || wIo)) return rawCfg;

    const mk = (sc, init) => (sc && isFn(Wb) ? Wb(sc, init) : { ...init });
    // Deep-clone nested config objects so shared host references are NEVER mutated in-place!
    const base = (I?.CascadeConfigSchema && isFn(tc) && rawCfg)
      ? tc(I.CascadeConfigSchema, rawCfg)
      : {
          ...(rawCfg || {}),
          ...(isObj(rawCfg?.checkpointConfig) ? { checkpointConfig: { ...rawCfg.checkpointConfig } } : {}),
          ...(isObj(rawCfg?.plannerConfig) ? {
            plannerConfig: {
              ...rawCfg.plannerConfig,
              ...(isObj(rawCfg.plannerConfig.promptSectionCustomizationConfig) ? {
                promptSectionCustomizationConfig: {
                  ...rawCfg.plannerConfig.promptSectionCustomizationConfig,
                  ...(Array.isArray(rawCfg.plannerConfig.promptSectionCustomizationConfig.appendPromptSections)
                    ? { appendPromptSections: rawCfg.plannerConfig.promptSectionCustomizationConfig.appendPromptSections.map(s => (isObj(s) ? { ...s } : s)) }
                    : {})
                }
              } : {})
            }
          } : {})
        };

    if (lim > 0) {
      base.checkpointConfig = mk(I?.CheckpointConfigSchema, { ...(base.checkpointConfig || {}), maxTokenLimit: lim, tokenThreshold: lim });
    }
    if (wStage || wIo) {
      base.plannerConfig = base.plannerConfig ? { ...base.plannerConfig } : mk(I?.CascadePlannerConfigSchema, {});
      if (wStage) {
        base.plannerConfig.noToolExplanation = false;
        base.plannerConfig.noToolSummary = false;
      }
      const prevPs = base.plannerConfig.promptSectionCustomizationConfig;
      const ps = prevPs ? { ...prevPs } : mk(I?.PromptSectionCustomizationConfigSchema, {});
      const drop = new Set(['agy_hyper_stage_updates', 'agy_hyper_efficient_io', 'powertools_stage_updates', 'powertools_efficient_io']);
      const kept = Array.isArray(ps.appendPromptSections) ? ps.appendPromptSections.filter(p => !drop.has(p?.title)) : [];

      // Avoid duplicate rule injection if static rules/*.md is already loaded in appendPromptSections
      const hasStaticStage = kept.some(p => /stage[-_\s]*updates|#\s*Stage Progress Updates/i.test(`${p?.title || ''}\n${p?.content || ''}`));
      const hasStaticIo = kept.some(p => /efficient[-_\s]*io|#\s*Efficient I\/O/i.test(`${p?.title || ''}\n${p?.content || ''}`));

      if (wStage && !hasStaticStage) kept.push(mk(I?.PromptSectionSchema, { title: 'agy_hyper_stage_updates', content: STAGE_PROMPT }));
      if (wIo && !hasStaticIo) kept.push(mk(I?.PromptSectionSchema, { title: 'agy_hyper_efficient_io', content: IO_PROMPT }));
      ps.appendPromptSections = kept;
      base.plannerConfig.promptSectionCustomizationConfig = ps;
    }
    return base;
  }

  function hookParity() {
    if (disposed) return;
    const on = curCfg.enabled !== false && kernel?.settingsReady !== false;

    // 1. Native config resolver hook (if exposed via scope.probe)
    if (syms.resolveBag && syms.resolveName && isFn(syms.resolveBag[syms.resolveName])) {
      if (!origResolve) {
        origResolve = syms.resolveBag[syms.resolveName];
        resolveBag = syms.resolveBag; resolveKey = syms.resolveName;
      }
      const wantCfg = on && (curCfg.contextLimit > 0 || sessLim.size > 0 || curCfg.stageUpdates || curCfg.efficientIO);
      writeScopeHook(resolveBag, resolveKey, wantCfg ? function (...args) {
        const cfg = origResolve.apply(this, args);
        if (args.some(isAutoCommitTrajectory)) return cfg;
        const explicitCid = args.map(a => (isObj(a) ? (a.cascadeId || a.conversationId) : '')).find(id => isStr(id) && SAFE_CID_RE.test(id)) || '';
        return configureCascadeConfig(cfg, explicitCid);
      } : origResolve);
    }

    // 2. Native segment renderer hook for #3 stageUpdates (`leadingSteps` folding)
    if (syms.segmentBag && syms.segmentName && isFn(syms.segmentBag[syms.segmentName])) {
      if (!origSegment) {
        origSegment = syms.segmentBag[syms.segmentName];
        segmentBag = syms.segmentBag; segmentKey = syms.segmentName;
      }
      const wantSeg = Boolean(on && curCfg.stageUpdates);
      writeScopeHook(segmentBag, segmentKey, wantSeg ? function (...args) {
        const res = origSegment.apply(this, args);
        const cid = currentConversationId();
        if (isAutoCommitTrajectory(args[0]) || (cid && isAutoCommitTrajectory(getStore()?.getState?.()?.trajectorySummaries?.summaries?.[cid]))) return res;
        if (!wantSeg || res?.body?.type !== 'collapsible') return res;
        const groups = res.body.content?.groups || [];
        const isUpd = g => g?.type === 'step' && g.step?.step?.case === 'plannerResponse' && String(g.step.step.value?.response || '').trim();
        const leading = res.leadingSteps || [], updates = leading.filter(isUpd);
        if (!updates.length && !groups.some(isUpd)) return res;
        const active = res.body.isActive || (args[0]?.isRunning && args[0]?.isLastTurn && args[0]?.segment?.isLatest);
        if (active) return { ...res, body: { type: 'inline', content: res.body.content } };
        return {
          ...res,
          leadingSteps: leading.filter(g => !isUpd(g)),
          body: { ...res.body, defaultExpanded: false, isActive: false, triggerVisible: true, content: { ...res.body.content, groups: [...updates, ...groups] } }
        };
      } : origSegment);
    }

    // 3. sendUserCascadeMessage request wrapper
    const svc = getChatService();
    if (!svc || !isFn(svc.sendUserCascadeMessage)) return;
    if (hookedSvc === svc && svc.sendUserCascadeMessage?._agyHyperWrapped) return;
    if (hookedSvc && origSend) { try { hookedSvc.sendUserCascadeMessage = origSend; } catch {} }
    hookedSvc = svc; origSend = svc.sendUserCascadeMessage;
    const fn = function (payload, ...rest) {
      if (disposed || curCfg.enabled === false || kernel?.settingsReady === false || isAutoCommitTrajectory(payload)) {
        return origSend.call(this, payload, ...rest);
      }
      const next = isObj(payload)
        ? { ...payload, cascadeConfig: configureCascadeConfig(payload.cascadeConfig, String(payload.cascadeId || '').trim()) }
        : payload;
      return origSend.call(this, next, ...rest);
    };
    fn._agyHyperWrapped = true;
    svc.sendUserCascadeMessage = fn;
  }

  function workspaceUris(cid = currentConversationId()) {
    const out = new Set();
    const sum = cid ? getStore()?.getState?.()?.trajectorySummaries?.summaries?.[cid] : null;
    const m = sum?.trajectoryMetadata || sum || {};
    for (const w of Array.isArray(m.workspaces) ? m.workspaces : []) {
      for (const u of [w?.workspaceFolderAbsoluteUri, w?.gitRootAbsoluteUri, w?.absoluteUri]) {
        if (isStr(u) && u.startsWith('file://')) out.add(u.trim());
      }
    }
    for (const u of [m.workspaceFolderAbsoluteUri, m.cwdUri, sum?.workspaceFolderAbsoluteUri]) {
      if (isStr(u) && u.startsWith('file://')) out.add(u.trim());
    }
    return [...out];
  }

  function fileTreeEntry(el) {
    const row = el?.closest?.('[role="treeitem"]');
    if (!row) return null;
    for (let n = fiber(row), d = 0; n && d < 6; n = n.return, d++) {
      const e = n.memoizedProps?.entry;
      if (e && isStr(e.uri) && e.uri.startsWith('file://')) return { uri: e.uri, isDirectory: e.fileType === 2 };
    }
    const ic = row.querySelector?.('[data-testid="file-tree-node-icon"]');
    if (ic) {
      for (let n = fiber(ic)?.child, d = 0; n && d < 6; n = n.child, d++) {
        const p = n.memoizedProps;
        if (p && isStr(p.uri) && p.uri.startsWith('file://')) return { uri: p.uri, isDirectory: Boolean(p.isDirectory) };
      }
    }
    return null;
  }

  function userMessageProps(el) {
    for (let n = fiber(el); n; n = n.return) {
      const p = n.memoizedProps;
      if (p?.step?.items && p.metadata && p.cascadeId) return p;
    }
    return null;
  }

  function refreshScopeSymbols() {
    syms = scanScopes(globalObj);
    return syms;
  }

  function setSessionContextLimit(cid, lim) {
    const c = String(cid || '').trim(), n = Number(lim) || 0;
    if (!c || !VALID_CONTEXT_LIMITS.includes(n)) return 0;
    if (n > 0) sessLim.set(c, n); else sessLim.delete(c);
    return n;
  }

  function sync(next) {
    if (disposed) return;
    curCfg = next || kernel?.settings || {};
    subStore(); hookParity(); getElectronNative();
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    doc?.removeEventListener?.('scroll', onScroll, { capture: true });
    if (cTimer) { clearTimeout(cTimer); cTimer = null; }
    if (cRaf && isFn(win?.cancelAnimationFrame)) { win.cancelAnimationFrame(cRaf); cRaf = 0; }
    if (unsubStore) { try { unsubStore(); } catch {} unsubStore = null; }
    subs.clear();
    if (hookedSvc && origSend) { try { hookedSvc.sendUserCascadeMessage = origSend; } catch {} }
    if (resolveBag && resolveKey && origResolve) writeScopeHook(resolveBag, resolveKey, origResolve);
    if (segmentBag && segmentKey && origSegment) writeScopeHook(segmentBag, segmentKey, origSegment);
    hookedSvc = null; origSend = null; origResolve = null; origSegment = null;
  }

  return {
    fiber, providers, pageSource, getStore, getRouter, getChatService, getStepContext,
    findComposer, getOverview, getCloudCodeService, retrieveQuotaSummary, getElectronNative,
    isRemoteSshWindow, currentConversationId, capabilities, composerCascadeId,
    readLiveAgentState, getExecutionSummary, getRunningSidebarMap, onStoreUpdate,
    readRemoteConversationMetrics, canInsertVerifiedMention, insertVerifiedMention, validateMentionItems,
    collectLexicalMentionItems: r => serializeLexicalItemsWithHost(r, syms.composerNodeToItem),
    hasNativeSegmentHook: () => Boolean(segmentBag && segmentKey && origSegment),
    configureCascadeConfig, workspaceUris, fileTreeEntry, userMessageProps,
    stepIndexOfMeta: m => stepIndexOfMeta(m, syms),
    getScopeSymbols: () => syms,
    refreshScopeSymbols, setSessionContextLimit,
    getSessionContextLimit: cid => sessLim.get(String(cid || '').trim()) || 0,
    getProbeHealth: () => ({ ...health }),
    sync, dispose
  };
}
