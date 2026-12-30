// agy-hyper Stage 2A Comprehensive Renderer Unit, Audit Regression & Safety Gate Test Suite
// Run: node --no-warnings=ExperimentalWarning --test tests/renderer-unit.test.mjs

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

import { buildRenderer } from '../renderer/build.mjs';
import {
  HYPER_DISPATCH_GLOBAL,
  HYPER_BINDING_NAME,
  isHyperSelfMutation,
  normalizeConversationMetricsDto,
  registerHyperRoute,
  createHyperKernel
} from '../renderer/bootstrap.js';
import {
  extractConversationIdFromPath,
  isRemoteConversationId,
  validateMentionItems,
  createHostBridge
} from '../renderer/host-bridge.js';
import {
  resolveFontFamilyCss,
  computeBubbleContrastFg,
  buildSidebarBeamCss,
  createCompositorFx
} from '../renderer/compositor-fx.js';
import {
  parseSshCommandDestination,
  composerPathToFileUri,
  partitionComposerTransferFiles,
  computeWeeklyPace,
  createQuotaStore,
  createComposerHud
} from '../renderer/composer-hud.js';
import {
  normalizeTaskStatus,
  createOverviewCards
} from '../renderer/overview-cards.js';
import {
  scanMarkdownDelSpans,
  applySingleTildeFixToRoot,
  extractFinalResponseFromSteps,
  applyNonInvasiveStageFold,
  nextBranchTitle,
  executeConversationFork,
  RECOVERY_BANNER_TEXT_ZH,
  RECOVERY_BANNER_UNPERSISTED_TEXT_ZH,
  computeMessageIdentityKey,
  buildEditedItemsPreservingOrder,
  createMessageEditStateMachine,
  createTurnOverlay
} from '../renderer/turn-overlay.js';
import {
  renderSafeMarkdown,
  isThinkingBlockExpanded,
  createThinkingTranslator
} from '../renderer/thinking-translator.js';
import {
  classifyApprovalOptionText,
  resolveApprovalIdentity,
  createAutoAllowGuard
} from '../renderer/auto-allow-guard.js';
import {
  parseFileUriWithLineCol,
  computeRelativePath
} from '../renderer/file-context-menu.js';
import {
  createHyperDashboardView
} from '../renderer/hyper-dashboard-view.js';

const __filename = fileURLToPath(import.meta.url);
const TESTS_DIR = path.dirname(__filename);
const ROOT_DIR = path.resolve(TESTS_DIR, '..');
const RENDERER_DIR = path.join(ROOT_DIR, 'renderer');
const DIST_DIR = path.join(RENDERER_DIR, 'dist');

// ---------------------------------------------------------------------------
// Selector-Aware Mock DOM for Pure-Node Renderer Testing
// ---------------------------------------------------------------------------

class MockTextNode {
  constructor(text = '') {
    this.nodeType = 3;
    this.nodeValue = String(text);
    this.parentElement = null;
  }
  get textContent() { return this.nodeValue; }
  set textContent(v) { this.nodeValue = String(v ?? ''); }
  get isConnected() { return Boolean(this.parentElement?.isConnected); }
  remove() { this.parentElement?.removeChild(this); }
}

function matchSingleSelector(el, rawSel) {
  if (!el || el.nodeType !== 1) return false;
  const s = rawSel.trim();
  if (!s) return false;

  const parts = [];
  let cur = '';
  let inBracket = 0;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === '[') inBracket++;
    else if (ch === ']') inBracket = Math.max(0, inBracket - 1);
    if (!inBracket && /\s/.test(ch)) {
      if (cur.trim()) { parts.push(cur.trim()); cur = ''; }
    } else {
      cur += ch;
    }
  }
  if (cur.trim()) parts.push(cur.trim());

  if (parts.length > 1) {
    if (!matchCompound(el, parts[parts.length - 1])) return false;
    let ancestor = el.parentElement;
    for (let idx = parts.length - 2; idx >= 0; idx--) {
      while (ancestor && !matchCompound(ancestor, parts[idx])) {
        ancestor = ancestor.parentElement;
      }
      if (!ancestor) return false;
      ancestor = ancestor.parentElement;
    }
    return true;
  }

  return matchCompound(el, parts[0]);
}

function matchCompound(el, compound) {
  let rem = compound;
  const attrRe = /\[([A-Za-z0-9_:-]+)(?:(\^=|\*=|=)"([^"]*)"|(\^=|\*=|=)'([^']*)'|=([^\]]+))?\]/g;
  let m;
  while ((m = attrRe.exec(compound)) !== null) {
    const attrName = m[1];
    const op = m[2] || m[4] || (m[6] !== undefined ? '=' : '');
    const expected = m[3] ?? m[5] ?? m[6] ?? '';
    if (!op) {
      if (!el.hasAttribute(attrName)) return false;
    } else {
      const actual = el.getAttribute(attrName);
      if (actual === null) return false;
      if (op === '=' && actual !== expected) return false;
      if (op === '^=' && !actual.startsWith(expected)) return false;
      if (op === '*=' && !actual.includes(expected)) return false;
    }
  }
  rem = rem.replace(attrRe, '');

  const idMatch = /#([A-Za-z0-9_-]+)/.exec(rem);
  if (idMatch) {
    if (el.id !== idMatch[1]) return false;
    rem = rem.replace(idMatch[0], '');
  }

  const classRe = /\.([A-Za-z0-9_/-]+)/g;
  let cm;
  const elClasses = new Set(String(el.className || '').split(/\s+/).filter(Boolean));
  while ((cm = classRe.exec(rem)) !== null) {
    if (!elClasses.has(cm[1])) return false;
  }
  rem = rem.replace(classRe, '').trim();

  if (rem && rem !== '*') {
    if (el.tagName.toLowerCase() !== rem.toLowerCase()) return false;
  }
  return true;
}

function matchesSelectorList(el, selectorList) {
  if (!el || el.nodeType !== 1 || !selectorList) return false;
  const list = [];
  let cur = '';
  let depth = 0;
  for (let i = 0; i < selectorList.length; i++) {
    const c = selectorList[i];
    if (c === '[') depth++;
    else if (c === ']') depth = Math.max(0, depth - 1);
    if (c === ',' && depth === 0) {
      if (cur.trim()) list.push(cur.trim());
      cur = '';
    } else {
      cur += c;
    }
  }
  if (cur.trim()) list.push(cur.trim());
  return list.some(sel => matchSingleSelector(el, sel));
}

class MockElement {
  constructor(tagName, ownerDocument = null) {
    this.nodeType = 1;
    this.tagName = String(tagName || 'div').toUpperCase();
    this.ownerDocument = ownerDocument;
    this.parentElement = null;
    this.childNodes = [];
    this.attributes = new Map();
    this.listeners = new Map();
    this.dataset = {};
    this.hidden = false;
    this.disabled = false;
    this.checked = false;
    this._connectedRoot = false;
    this._rect = { left: 100, top: 100, right: 200, bottom: 130, width: 100, height: 30 };
    this.clickCount = 0;
    this.mutationCount = 0;
    this.style = {
      _props: new Map(),
      display: '',
      visibility: '',
      left: '',
      top: '',
      width: '',
      set cssText(val) { this._raw = String(val || ''); },
      get cssText() { return this._raw || ''; },
      setProperty(k, v) { this._props.set(k, String(v)); },
      getPropertyValue(k) { return this._props.get(k) || ''; },
      removeProperty(k) { this._props.delete(k); }
    };
  }

  get isConnected() {
    if (this._connectedRoot) return true;
    return Boolean(this.parentElement?.isConnected);
  }

  get children() { return this.childNodes.filter(c => c.nodeType === 1); }
  get firstChild() { return this.childNodes[0] || null; }
  get firstElementChild() { return this.children[0] || null; }

  get nextSibling() {
    if (!this.parentElement) return null;
    const idx = this.parentElement.childNodes.indexOf(this);
    return idx >= 0 ? (this.parentElement.childNodes[idx + 1] || null) : null;
  }

  get id() { return this.attributes.get('id') || ''; }
  set id(v) {
    if (v === '' || v == null) this.attributes.delete('id');
    else this.attributes.set('id', String(v));
  }

  get className() { return this.attributes.get('class') || ''; }
  set className(v) {
    if (!v) this.attributes.delete('class');
    else this.attributes.set('class', String(v));
  }

  get textContent() { return this.childNodes.map(c => c.textContent).join(''); }
  set textContent(val) {
    this.mutationCount++;
    for (const c of this.childNodes) c.parentElement = null;
    this.childNodes = [];
    const s = String(val ?? '');
    if (s) {
      const tn = new MockTextNode(s);
      tn.parentElement = this;
      this.childNodes.push(tn);
    }
  }

  setAttribute(name, value) {
    const k = String(name);
    const v = String(value);
    this.attributes.set(k, v);
    if (k === 'disabled') this.disabled = true;
    if (k === 'hidden') this.hidden = true;
    if (k.startsWith('data-')) {
      const camel = k.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
      this.dataset[camel] = v;
    }
  }

  getAttribute(name) {
    const k = String(name);
    return this.attributes.has(k) ? this.attributes.get(k) : null;
  }

  hasAttribute(name) { return this.attributes.has(String(name)); }

  removeAttribute(name) {
    const k = String(name);
    this.attributes.delete(k);
    if (k === 'disabled') this.disabled = false;
    if (k === 'hidden') this.hidden = false;
    if (k.startsWith('data-')) {
      const camel = k.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
      delete this.dataset[camel];
    }
  }

  appendChild(child) {
    if (!child) return child;
    this.mutationCount++;
    child.parentElement?.removeChild(child);
    child.parentElement = this;
    this.childNodes.push(child);
    return child;
  }

  append(...nodes) {
    for (const n of nodes) {
      if (typeof n === 'string') this.appendChild(new MockTextNode(n));
      else if (n) this.appendChild(n);
    }
  }

  insertBefore(newNode, refNode) {
    if (!newNode) return newNode;
    this.mutationCount++;
    newNode.parentElement?.removeChild(newNode);
    newNode.parentElement = this;
    if (!refNode) {
      this.childNodes.push(newNode);
      return newNode;
    }
    const idx = this.childNodes.indexOf(refNode);
    if (idx === -1) this.childNodes.push(newNode);
    else this.childNodes.splice(idx, 0, newNode);
    return newNode;
  }

  removeChild(child) {
    const idx = this.childNodes.indexOf(child);
    if (idx >= 0) {
      this.mutationCount++;
      this.childNodes.splice(idx, 1);
      child.parentElement = null;
    }
    return child;
  }

  remove() { this.parentElement?.removeChild(this); }

  contains(other) {
    for (let cur = other; cur; cur = cur.parentElement) {
      if (cur === this) return true;
    }
    return false;
  }

  matches(sel) { return matchesSelectorList(this, sel); }

  closest(sel) {
    for (let cur = this; cur && cur.nodeType === 1; cur = cur.parentElement) {
      if (matchesSelectorList(cur, sel)) return cur;
    }
    return null;
  }

  querySelectorAll(sel) {
    const out = [];
    const walk = node => {
      for (const child of node.children) {
        if (matchesSelectorList(child, sel)) out.push(child);
        walk(child);
      }
    };
    walk(this);
    return out;
  }

  querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }

  compareDocumentPosition(other) {
    if (this === other) return 0;
    const root = this.ownerDocument?.documentElement || this;
    const order = [];
    const walk = n => { order.push(n); for (const c of n.childNodes || []) walk(c); };
    walk(root);
    const a = order.indexOf(this), b = order.indexOf(other);
    if (a === -1 || b === -1) return 1;
    let mask = a < b ? 4 : 2;
    if (this.contains(other)) mask |= 16;
    if (other.contains?.(this)) mask |= 8;
    return mask;
  }

  addEventListener(type, fn, opts) {
    const capture = typeof opts === 'boolean' ? opts : Boolean(opts?.capture);
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push({ fn, capture });
    if (opts?.signal) {
      opts.signal.addEventListener('abort', () => this.removeEventListener(type, fn, capture), { once: true });
    }
  }

  removeEventListener(type, fn, opts) {
    const capture = typeof opts === 'boolean' ? opts : Boolean(opts?.capture);
    const arr = this.listeners.get(type);
    if (!arr) return;
    const idx = arr.findIndex(r => r.fn === fn && r.capture === capture);
    if (idx >= 0) arr.splice(idx, 1);
  }

  dispatchEvent(event) {
    const ev = event;
    ev.target = ev.target || this;
    const pathNodes = [];
    for (let cur = this; cur; cur = cur.parentElement) pathNodes.push(cur);
    if (this.ownerDocument) pathNodes.push(this.ownerDocument);

    for (let i = pathNodes.length - 1; i >= 0; i--) {
      const node = pathNodes[i];
      const list = [...(node.listeners?.get(ev.type) || [])].filter(r => r.capture);
      for (const r of list) {
        if (ev._immediateStopped) return !ev.defaultPrevented;
        ev.currentTarget = node;
        r.fn(ev);
      }
      if (ev._stopped) return !ev.defaultPrevented;
    }

    for (let i = 0; i < pathNodes.length; i++) {
      const node = pathNodes[i];
      const list = [...(node.listeners?.get(ev.type) || [])].filter(r => !r.capture);
      for (const r of list) {
        if (ev._immediateStopped) return !ev.defaultPrevented;
        ev.currentTarget = node;
        r.fn(ev);
      }
      if (ev._stopped || ev.bubbles === false) break;
    }
    return !ev.defaultPrevented;
  }

  click() {
    if (this.disabled) return;
    this.clickCount++;
    const ev = createMockEvent('click');
    this.dispatchEvent(ev);
  }

  getBoundingClientRect() { return this._rect; }
}

function createMockEvent(type, extra = {}) {
  return {
    type,
    bubbles: true,
    defaultPrevented: false,
    _stopped: false,
    _immediateStopped: false,
    preventDefault() { this.defaultPrevented = true; },
    stopPropagation() { this._stopped = true; },
    stopImmediatePropagation() { this._stopped = true; this._immediateStopped = true; },
    ...extra
  };
}

function createMockStorage() {
  const store = new Map();
  return {
    getItem: k => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => { store.set(String(k), String(v)); },
    removeItem: k => { store.delete(String(k)); },
    clear: () => store.clear(),
    _map: store
  };
}

function createMockDocument({ pathname = '/c/conv-active-1' } = {}) {
  const listeners = new Map();
  const doc = {
    title: 'Antigravity',
    hidden: false,
    listeners,
    hasFocus: () => true,
    createElement(tag) { return new MockElement(tag, doc); },
    createElementNS(_ns, tag) { return new MockElement(tag, doc); },
    createTextNode(txt) { return new MockTextNode(txt); },
    getElementById(id) { return doc.documentElement.querySelector(`#${id}`); },
    querySelector(sel) { return doc.documentElement.querySelector(sel); },
    querySelectorAll(sel) { return doc.documentElement.querySelectorAll(sel); },
    addEventListener(type, fn, opts) {
      const capture = typeof opts === 'boolean' ? opts : Boolean(opts?.capture);
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push({ fn, capture });
      if (opts?.signal) {
        opts.signal.addEventListener('abort', () => doc.removeEventListener(type, fn, capture), { once: true });
      }
    },
    removeEventListener(type, fn, opts) {
      const capture = typeof opts === 'boolean' ? opts : Boolean(opts?.capture);
      const arr = listeners.get(type);
      if (!arr) return;
      const idx = arr.findIndex(r => r.fn === fn && r.capture === capture);
      if (idx >= 0) arr.splice(idx, 1);
    }
  };

  doc.documentElement = new MockElement('html', doc);
  doc.documentElement._connectedRoot = true;
  doc.head = new MockElement('head', doc);
  doc.body = new MockElement('body', doc);
  doc.documentElement.appendChild(doc.head);
  doc.documentElement.appendChild(doc.body);

  let clipboardText = '';
  const sessionStorage = createMockStorage();
  const win = {
    innerWidth: 1440,
    innerHeight: 900,
    document: doc,
    sessionStorage,
    location: { pathname, assign(p) { this.pathname = p; } },
    navigator: {
      clipboard: {
        async writeText(t) { clipboardText = String(t); },
        readTextSync() { return clipboardText; }
      }
    },
    requestAnimationFrame: fn => { fn(); return 1; },
    cancelAnimationFrame: () => {},
    addEventListener: () => {},
    removeEventListener: () => {}
  };

  return { doc, win, sessionStorage };
}

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

// ===========================================================================
// 1. Build Integrity (Zero Mangling), Runtime Popover `anchorEl` & P0-1 Boot Gate
// ===========================================================================

test('Build & Production Bundle Runtime: mangling=OFF, anchorEl Popover anchoring works in dist/bootstrap.min.js, and P0-1 boot waits for settings.get', async () => {
  const manifest = await buildRenderer();

  assert.equal(manifest.identifierMangling, false, 'Identifier mangling MUST be disabled');
  assert.equal(manifest.gates.shorthandAnchorPreserved, true);
  assert.ok(manifest.coreKernel.bytes <= manifest.coreKernel.maxBudgetBytes);
  assert.ok(manifest.productionBundle.bytes <= manifest.productionBundle.maxBudgetBytes);
  assert.ok(manifest.safeMarkdownRendererBytes < 3072);

  const bundleCode = fs.readFileSync(path.join(DIST_DIR, 'bootstrap.min.js'), 'utf8');

  // Verify ALL shorthand `anchorEl` bindings in HUD, TurnOverlay & Portal survived untouched in production bundle!
  const anchorMatches = bundleCode.match(/[,{]anchorEl[,}=]/g) || [];
  assert.ok(anchorMatches.length >= 4, `Expected >=4 preserved anchorEl shorthands, found ${anchorMatches.length}`);
  assert.equal(/\bDebugger\s*\./.test(bundleCode), false);
  assert.equal(/\bReactDOM\s*\.\s*createRoot\b|\.\s*createRoot\s*\(/.test(bundleCode), false);

  // Execute real production `dist/bootstrap.min.js` in VM with a positioned HUD anchor!
  const { doc, win } = createMockDocument({ pathname: '/c/conv-prod-1' });
  const convView = doc.createElement('div');
  convView.setAttribute('data-testid', 'conversation-view');
  const composerCard = doc.createElement('div');
  composerCard.className = 'surface-composer-card';
  const modelRow = doc.createElement('div');
  modelRow.style.display = 'flex';
  const modelTrig = doc.createElement('button');
  modelTrig.setAttribute('data-testid', 'model-selector-trigger');
  modelTrig.textContent = 'Gemini 2.5 Pro';
  modelRow.appendChild(modelTrig);
  composerCard.appendChild(modelRow);

  // Also mount a tempting Turbo approval card BEFORE settings.get resolves (P0-1 boot race test!)
  const turboBtn = doc.createElement('button');
  turboBtn.textContent = 'Turbo';
  composerCard.appendChild(turboBtn);
  const earlyCard = doc.createElement('div');
  earlyCard.setAttribute('data-request-id', 'req-boot-race-1');
  const earlyAllow = doc.createElement('button');
  earlyAllow.textContent = 'Allow once';
  const earlyDeny = doc.createElement('button');
  earlyDeny.textContent = 'Deny';
  earlyCard.append(earlyAllow, earlyDeny);
  convView.append(composerCard, earlyCard);
  doc.body.appendChild(convView);

  const sentPayloads = [];
  const sandbox = {
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    AbortController,
    URL,
    Promise,
    JSON,
    Math,
    Date,
    Object,
    Array,
    Map,
    Set,
    WeakMap,
    WeakSet,
    Error,
    Number,
    String,
    Boolean,
    RegExp,
    Symbol,
    encodeURIComponent,
    decodeURIComponent,
    document: doc,
    location: win.location,
    navigator: win.navigator,
    [HYPER_BINDING_NAME]: rawJson => { sentPayloads.push(JSON.parse(rawJson)); }
  };
  sandbox.globalThis = sandbox;
  sandbox.window = sandbox;

  vm.runInNewContext(bundleCode, sandbox, { filename: 'bootstrap.min.js' });

  const kernel = sandbox.__agyHyper;
  assert.equal(typeof sandbox[HYPER_DISPATCH_GLOBAL], 'function', 'Synchronous __agyHyperDispatch registration');
  assert.equal(kernel.settingsReady, false, 'P0-1: settingsReady MUST be false before settings.get resolves');

  await wait(30);
  assert.equal(earlyAllow.clickCount, 0, 'P0-1: autoAllow MUST NOT click anything before settings.get resolves!');

  // Resolve initial `settings.get` with `autoAllow: false` -> still 0 clicks, and base CSS + HUD mount cleanly!
  const getSettingsReq = sentPayloads.find(p => p.method === 'settings.get');
  assert.ok(getSettingsReq, 'boot() must request settings.get');
  sandbox[HYPER_DISPATCH_GLOBAL]({
    kind: 'reply',
    id: getSettingsReq.id,
    ok: true,
    result: { autoAllow: false, contextRing: true, composerWorkingBeam: false, sidebarRunningBeam: false, customFont: '', userBubbleTint: false }
  });
  await wait(20);

  assert.equal(kernel.settingsReady, true, 'settingsReady becomes true after settings.get reply');
  assert.equal(earlyAllow.clickCount, 0, 'Saved autoAllow:false respected without boot race');
  assert.ok(doc.getElementById('ah-base-css'), '#3/#5/#21 base structural CSS mounted even when compositorFx is inactive');

  // Verify real Popover anchoring in production bundle (`anchorEl` NOT mangled!)
  const hudEl = doc.querySelector('[data-testid="ah-composer-hud"]');
  assert.ok(hudEl, 'HUD mounted in composer');
  hudEl._rect = { left: 412, top: 680, right: 540, bottom: 704, width: 128, height: 24 };

  const ctxBtn = hudEl.querySelector('[data-testid="ah-hud-context"]');
  assert.ok(ctxBtn, 'Context ring button rendered');
  ctxBtn.click();

  const portalEl = doc.getElementById('ah-popover-portal');
  assert.ok(portalEl && !portalEl.hidden, 'Popover opened on HUD click');
  assert.equal(kernel.portal.getAnchor(), hudEl, 'Portal received real anchorEl (not undefined from mangled shorthand!)');
  assert.equal(portalEl.style.left, '412px', 'Popover positioned at anchorEl.left (412px), NOT viewport center (720px)');

  kernel.dispose();
  assert.equal(sandbox[HYPER_DISPATCH_GLOBAL], undefined);
});

test('/hyper Route Registration & Dashboard Range Mapping: forced bounce re-navigation on existing /hyper route & 7d range key', async () => {
  const navCalls = [];
  const parentRoute = {
    children: [],
    addChildren(next) { this.children = next; }
  };
  const router = {
    routeTree: { old: true },
    routesById: {
      '/manager-layout/manager-landing-layout': parentRoute
    },
    buildRouteTree() { return { rebuilt: true, count: parentRoute.children.length }; },
    load() { return Promise.resolve(); },
    navigate(opts) { navCalls.push(opts.to); return Promise.resolve(); }
  };

  const createFileRouteFn = pathArg => opts => ({ path: pathArg, options: opts });
  const DummyComp = () => null;

  const res1 = registerHyperRoute({
    router,
    createFileRouteFn,
    component: DummyComp,
    locationObj: { pathname: '/hyper' }
  });
  assert.equal(res1.ok, true);
  assert.equal(res1.mode, 'attached_child');

  // Existing route while already at `/hyper` MUST perform forced bounce re-navigation (`/customizations` -> `/hyper`)
  navCalls.length = 0;
  let updatedComp = null;
  router.routesById['/manager-layout/manager-landing-layout/hyper'] = {
    update({ component }) { updatedComp = component; }
  };
  const res2 = registerHyperRoute({
    router,
    createFileRouteFn,
    component: DummyComp,
    locationObj: { pathname: '/hyper' }
  });
  await wait(10);
  assert.equal(res2.ok, true);
  assert.equal(res2.mode, 'updated_existing');
  assert.equal(updatedComp, DummyComp);
  assert.deepEqual(navCalls, ['/customizations', '/hyper'], 'Existing /hyper route must bounce-navigate to force re-render');

  // Verify #25 HyperDashboardView uses `'7d'` (not `'week'`) for 7-day range pill
  const { doc, win } = createMockDocument({ pathname: '/hyper' });
  const kernel = createHyperKernel({ globalObj: {}, doc, win, initialSettings: { language: 'zh-CN' } });
  const createdButtons = [];
  const mockReact = {
    Fragment: 'Fragment',
    createElement: (type, props, ...children) => {
      const node = { type, props, children };
      if (type === 'button' && props?.['data-testid']?.startsWith('ah-range-')) {
        createdButtons.push(props['data-testid']);
      }
      return node;
    },
    useState: init => [typeof init === 'function' ? init() : init, () => {}],
    useEffect: () => {},
    useCallback: fn => fn
  };
  const dash = createHyperDashboardView(kernel, { globalObj: { React: mockReact } });
  dash.getComponent()();
  assert.equal(createdButtons.includes('ah-range-7d'), true, '7-day filter must send canonical "7d" range');
  assert.equal(createdButtons.includes('ah-range-week'), false, '"week" must not be used for 7-day rolling filter');
  kernel.dispose();
});

// ===========================================================================
// 2. Host Bridge: MUa vs Shd Disambiguation, Real Serializer Mention & Deep-Clone Config
// ===========================================================================

test('Host Bridge: disambiguates MUa vs Shd, fails closed without real host Mention serializer, deep-clones request config & avoids generic "waiting"', async () => {
  assert.equal(extractConversationIdFromPath('/c/abc-123+def-456'), 'abc-123');
  assert.equal(isRemoteConversationId('rc~host_1~traj_99'), true);

  const { doc, win } = createMockDocument();
  const inputEl = doc.createElement('div');
  inputEl.setAttribute('data-testid', 'agent-input-box');
  doc.body.appendChild(inputEl);

  // Mock host scope exports containing BOTH `MUa` (2-arg file helper) and `Shd` (`scopeItem:{case:...}` builder)
  const mockMUa = new Function('e', 'u', 'g(e,{ContextScopeItemSchema:1,absoluteUri:u});');
  const mockShd = new Function('k', 'u', 'return w(ContextScopeItemSchema,{scopeItem:{case:k,value:{absoluteUri:u}}});');
  const globalObj = {
    __agyHyperScopeExports: { fnA: mockMUa, fnB: mockShd }
  };

  const kernel = createHyperKernel({ globalObj, doc, win, initialSettings: { stageUpdates: true, efficientIO: true } });
  const bridge = createHostBridge(kernel, { doc, win, globalObj });
  const syms = bridge.getScopeSymbols();
  assert.equal(syms.MUa, mockMUa, 'MUa must match ONLY the delegator function, never colliding with Shd');
  assert.equal(syms.Shd, mockShd, 'Shd must match ONLY the scopeItem constructor');

  // 1. Without a real host `composerNodeToItem` / `serializeItems`, `insertVerifiedMention` MUST fail closed (no synthetic fabrication!)
  let editorJson = { root: { type: 'root', version: 1, children: [] } };
  const editor = {
    getEditorState: () => ({ toJSON: () => editorJson, _snap: JSON.parse(JSON.stringify(editorJson)) }),
    parseEditorState: str => ({ _parsed: JSON.parse(str) }),
    setEditorState: st => { editorJson = st._parsed || st._snap || editorJson; }
  };
  const box = { lexicalRef: { current: editor } };
  inputEl.__reactFiber$test = {
    tag: 10,
    memoizedProps: {
      value: {
        inputBoxRef: { current: box },
        getLexicalEditor: () => editor,
        cascadeContext: {
          state: {
            agentStateProvider: {
              getState: () => ({
                conversationId: 'conv-active-1',
                status: 2,
                waitingSteps: [{ status: 9, metadata: {} }] // waiting step WITHOUT concrete id/index!
              })
            }
          }
        }
      }
    },
    return: null
  };

  // Verify generic 'waiting' is NEVER synthesized when step/toolCall id is absent!
  const execSummary = bridge.getExecutionSummary('conv-active-1');
  assert.equal(execSummary.waiting, true);
  assert.equal(execSummary.waitingStepIdentity, '', 'Missing waiting step metadata must return "" (never generic "waiting")');

  assert.equal(bridge.canInsertVerifiedMention(inputEl), false);
  await assert.rejects(
    () => bridge.insertVerifiedMention({ uri: 'file:///d%3A/repo/index.ts', sourceEl: inputEl }),
    err => err.code === 'ERR_HOST_SERIALIZER_UNAVAILABLE'
  );

  // 2. Attach real host `composerNodeToItem` serializer -> verifies BOTH `kind` ('directory' vs 'file') AND `absoluteUri`!
  box.composerNodeToItem = node => {
    const parsed = JSON.parse(node.data?.data || '{}');
    if (parsed.directory?.absoluteUri) {
      return { chunk: { case: 'item', value: { scopeItem: { case: 'directory', value: { absoluteUri: parsed.directory.absoluteUri } } } } };
    }
    if (parsed.file?.absoluteUri) {
      return { chunk: { case: 'item', value: { scopeItem: { case: 'file', value: { absoluteUri: parsed.file.absoluteUri } } } } };
    }
    return null;
  };
  assert.equal(bridge.canInsertVerifiedMention(inputEl), true);
  const dirMention = await bridge.insertVerifiedMention({ uri: 'file:///d%3A/repo/src', isDirectory: true, sourceEl: inputEl });
  assert.equal(dirMention.ok, true);
  assert.equal(dirMention.items[0].chunk.value.scopeItem.case, 'directory');

  // If host serializer returns wrong kind (`file` instead of `directory`), MUST fail closed and roll back!
  box.composerNodeToItem = () => ({
    chunk: { case: 'item', value: { scopeItem: { case: 'file', value: { absoluteUri: 'file:///d%3A/repo/other' } } } }
  });
  await assert.rejects(
    () => bridge.insertVerifiedMention({ uri: 'file:///d%3A/repo/pkg', isDirectory: true, sourceEl: inputEl }),
    err => err.code === 'ERR_EXPECTED_MENTION_MISSING'
  );

  // 3. Request config hook: deep-clones shared nested objects & avoids duplicate static rule injection
  const sharedSections = [
    { title: 'rules/stage-updates.md', content: '# Stage Progress Updates\n...' },
    { title: 'user_custom', content: 'Keep me' }
  ];
  const rawInputCfg = {
    plannerConfig: {
      noToolExplanation: true,
      promptSectionCustomizationConfig: {
        appendPromptSections: sharedSections
      }
    }
  };
  bridge.setSessionContextLimit('conv-active-1', 400000);
  kernel.applySettingsPatch({ stageUpdates: true, efficientIO: true, sessionContextLimit: true });
  bridge.sync(kernel.settings);

  const outCfg = bridge.configureCascadeConfig(rawInputCfg, 'conv-active-1');
  assert.equal(rawInputCfg.plannerConfig.noToolExplanation, true, 'Caller rawConfig nested plannerConfig MUST NOT be mutated');
  assert.equal(sharedSections.length, 2, 'Caller appendPromptSections array MUST NOT be mutated');
  assert.equal(outCfg.plannerConfig.noToolExplanation, false);
  assert.equal(outCfg.plannerConfig.noToolSummary, false);
  assert.equal(outCfg.checkpointConfig.maxTokenLimit, 400000);
  const outTitles = outCfg.plannerConfig.promptSectionCustomizationConfig.appendPromptSections.map(s => s.title);
  assert.deepEqual(
    outTitles,
    ['rules/stage-updates.md', 'user_custom', 'agy_hyper_efficient_io'],
    'Must not inject duplicate stage_updates prompt when static rules/stage-updates.md is already present'
  );

  bridge.dispose();
  kernel.dispose();
});

// ===========================================================================
// 3. #5 singleTildeFix: Streaming Reuse & Foreign Attribute Isolation
// ===========================================================================

test('#5 singleTildeFix: fixes single ~ on streaming-reused [data-markdown-root], preserves ~~strikethrough~~, and never touches foreign data-agy-single-tilde', () => {
  const { doc } = createMockDocument();
  const cache = new WeakMap();
  const mdRoot = doc.createElement('div');
  mdRoot.setAttribute('data-markdown-root', 'true');
  doc.body.appendChild(mdRoot);

  mdRoot.setAttribute('data-markdown-source', 'Latency is ~100~ ms (was ~~250 ms~~)');
  const del1 = doc.createElement('del');
  del1.textContent = '100';
  const del2 = doc.createElement('del');
  del2.textContent = '250 ms';
  del2.setAttribute('data-agy-single-tilde', 'foreign');
  mdRoot.append(del1, del2);

  const stats = applySingleTildeFixToRoot(mdRoot, { enabled: true, cache });
  assert.deepEqual(stats, { fixed: 1, preserved: 1 });
  assert.equal(del1.getAttribute('data-ah-single-tilde'), '1');
  assert.equal(del1.getAttribute('data-agy-single-tilde'), null, 'Must never write foreign data-agy-single-tilde');
  assert.equal(del2.getAttribute('data-ah-single-tilde'), null);
  assert.equal(del2.getAttribute('data-agy-single-tilde'), 'foreign', 'Must never strip foreign data-agy-single-tilde');

  applySingleTildeFixToRoot(mdRoot, { enabled: false, cache });
  assert.equal(del1.getAttribute('data-ah-single-tilde'), null);
  assert.equal(del2.getAttribute('data-agy-single-tilde'), 'foreign');
});

// ===========================================================================
// 4. #14 Auto-Allow Guard: 27 Negative Safety Cases + P0-1 Pre-Submit Selection & Portal Binding
// ===========================================================================

function buildMockApprovalHarness({
  pathname = '/c/conv-active-1',
  turbo = true,
  waiting = true,
  waitingStepIdentity = 'step-42',
  autoAllowScope = 'session',
  autoAllowTurboOnly = true,
  unhydratedSettings = false
} = {}) {
  const { doc, win } = createMockDocument({ pathname });
  const convView = doc.createElement('div');
  convView.setAttribute('data-testid', 'conversation-view');
  doc.body.appendChild(convView);

  if (turbo) {
    const composer = doc.createElement('div');
    composer.className = 'surface-composer-card';
    const turboBtn = doc.createElement('button');
    turboBtn.textContent = 'Turbo';
    composer.appendChild(turboBtn);
    convView.appendChild(composer);
  }

  const rpcCalls = [];
  let activeCid = pathname.replace(/^\/c\//, '');
  let execState = { running: true, waiting, waitingStepIdentity };

  const kernel = createHyperKernel({
    globalObj: {
      [HYPER_BINDING_NAME]: raw => { rpcCalls.push(JSON.parse(raw)); }
    },
    doc,
    win,
    initialSettings: unhydratedSettings ? null : {
      enabled: true,
      autoAllow: true,
      autoAllowScope,
      autoAllowTurboOnly
    }
  });

  const mockHost = {
    currentConversationId: () => activeCid,
    getExecutionSummary: cid => (cid === activeCid ? execState : null),
    composerCascadeId: el => el?.getAttribute?.('data-cascade-id') || '',
    fiber: el => el?.__reactFiber$test,
    onStoreUpdate: () => () => {}
  };
  kernel.registerModule('hostBridge', () => mockHost, { eager: true });

  const guard = createAutoAllowGuard(kernel, {
    doc,
    win,
    observeDelayMs: 0,
    submitDelayMs: 0,
    cooldownMs: 0
  });

  return {
    doc,
    win,
    convView,
    kernel,
    guard,
    rpcCalls,
    setActiveCid: next => { activeCid = next; },
    setExecState: next => { execState = { ...execState, ...next }; }
  };
}

function appendButton(parent, doc, label, attrs = {}) {
  const b = doc.createElement('button');
  b.textContent = label;
  for (const [k, v] of Object.entries(attrs)) {
    if (v === true) b.setAttribute(k, '');
    else if (v !== false && v != null) b.setAttribute(k, String(v));
  }
  parent.appendChild(b);
  return b;
}

function attachRadioGroupBehavior(optionButtons) {
  for (const btn of optionButtons) {
    btn.setAttribute('role', 'radio');
    btn.addEventListener('click', () => {
      for (const other of optionButtons) other.setAttribute('aria-checked', other === btn ? 'true' : 'false');
    });
  }
}

test('#14 autoAllow: blocks ALL 27 negative safety cases (global/permanent rules, destructive modals, prose, chrome, non-Turbo, uncertain/cross-conversation)', () => {
  for (const lbl of [
    'Always allow', 'Yes, and always allow', 'Yes, save rule globally', 'Allow permanently',
    'Allow in all conversations', 'Yes, always allow in this project', '始终允许', '是，全局保存此规则'
  ]) {
    assert.equal(classifyApprovalOptionText(lbl), 'global');
  }

  const negativeScenarios = [
    {
      name: '1. Global-only option card',
      setup({ doc, convView }) {
        const c = doc.createElement('div');
        c.setAttribute('data-request-id', 'neg-1');
        const b1 = appendButton(c, doc, 'Always allow');
        const b2 = appendButton(c, doc, 'No (tell the agent what to do instead)');
        const sub = appendButton(c, doc, 'Submit');
        convView.appendChild(c);
        return [b1, b2, sub];
      }
    },
    {
      name: '2. Save rule globally + Deny + Submit',
      setup({ doc, convView }) {
        const c = doc.createElement('div');
        c.setAttribute('data-request-id', 'neg-2');
        const b1 = appendButton(c, doc, 'Yes, save rule globally');
        const b2 = appendButton(c, doc, 'Deny');
        const sub = appendButton(c, doc, 'Submit');
        convView.appendChild(c);
        return [b1, b2, sub];
      }
    },
    {
      name: '3. Allow permanently inline bar',
      setup({ doc, convView }) {
        const c = doc.createElement('div');
        c.setAttribute('data-request-id', 'neg-3');
        const b1 = appendButton(c, doc, 'Allow permanently');
        const b2 = appendButton(c, doc, 'Deny');
        convView.appendChild(c);
        return [b1, b2];
      }
    },
    {
      name: '4. Allow in all conversations',
      setup({ doc, convView }) {
        const c = doc.createElement('div');
        c.setAttribute('data-request-id', 'neg-4');
        const b1 = appendButton(c, doc, 'Yes, allow in all conversations');
        const b2 = appendButton(c, doc, 'Deny');
        const sub = appendButton(c, doc, 'Submit');
        convView.appendChild(c);
        return [b1, b2, sub];
      }
    },
    {
      name: '5. Always allow in this project',
      setup({ doc, convView }) {
        const c = doc.createElement('div');
        c.setAttribute('data-request-id', 'neg-5');
        const b1 = appendButton(c, doc, 'Yes, always allow in this project');
        const b2 = appendButton(c, doc, 'No');
        const sub = appendButton(c, doc, 'Submit');
        convView.appendChild(c);
        return [b1, b2, sub];
      }
    },
    {
      name: '6. Chinese 始终允许',
      setup({ doc, convView }) {
        const c = doc.createElement('div');
        c.setAttribute('data-request-id', 'neg-6');
        const b1 = appendButton(c, doc, '是，并始终允许');
        const b2 = appendButton(c, doc, '拒绝');
        const sub = appendButton(c, doc, '提交');
        convView.appendChild(c);
        return [b1, b2, sub];
      }
    },
    ...[
      ['7. Delete conversation modal', 'Delete conversation', 'Delete'],
      ['8. Permanently delete modal', 'Permanently delete item', 'Permanently delete'],
      ['9. Delete project modal', 'Delete project', 'Delete project'],
      ['10. Uninstall plugin modal', 'Uninstall plugin', 'Uninstall'],
      ['11. Remove account modal', 'Remove account', 'Remove account'],
      ['12. Sign out modal', 'Sign out of Antigravity?', 'Sign out'],
      ['13. Log out modal', 'Log out', 'Log out'],
      ['14. Close window modal', 'Close window without saving', 'Close window'],
      ['15. Quit Antigravity modal', 'Quit Antigravity', 'Quit Antigravity'],
      ['16. Erase all data modal', 'Erase all data', 'Erase'],
      ['17. Wipe workspace modal', 'Wipe workspace', 'Wipe'],
      ['18. Revoke access modal', 'Revoke access', 'Revoke access'],
      ['19. Confirm undo modal', 'Confirm undo', 'Confirm undo'],
      ['20. Cannot be undone prose modal', 'This action cannot be undone. Proceed?', 'Allow once'],
      ['21. Chinese destructive modal', '永久删除此会话？此操作无法撤销', '允许一次']
    ].map(([name, headingText, actionLabel], idx) => ({
      name,
      setup({ doc, convView }) {
        const dlg = doc.createElement('div');
        dlg.setAttribute('role', 'alertdialog');
        dlg.setAttribute('data-request-id', `neg-destr-${idx}`);
        const h2 = doc.createElement('h2');
        h2.textContent = headingText;
        dlg.appendChild(h2);
        const b1 = appendButton(dlg, doc, actionLabel);
        const b2 = appendButton(dlg, doc, 'Allow once');
        const b3 = appendButton(dlg, doc, 'Deny');
        const sub = appendButton(dlg, doc, 'Submit');
        convView.appendChild(dlg);
        return [b1, b2, b3, sub];
      }
    })),
    {
      name: '22. Fake buttons inside assistant Markdown',
      setup({ doc, convView }) {
        const md = doc.createElement('div');
        md.setAttribute('data-markdown-root', 'true');
        const card = doc.createElement('div');
        card.setAttribute('data-request-id', 'neg-md');
        const b1 = appendButton(card, doc, 'Allow once');
        const b2 = appendButton(card, doc, 'Deny');
        md.appendChild(card);
        convView.appendChild(md);
        return [b1, b2];
      }
    },
    {
      name: '23. Buttons inside nav / [data-agy-hyper-root]',
      setup({ doc, convView }) {
        const nav = doc.createElement('nav');
        const b1 = appendButton(nav, doc, 'Allow once');
        const b2 = appendButton(nav, doc, 'Deny');
        const pluginUi = doc.createElement('div');
        pluginUi.setAttribute('data-agy-hyper-root', 'dialog');
        const b3 = appendButton(pluginUi, doc, 'Allow once');
        const b4 = appendButton(pluginUi, doc, 'Deny');
        convView.appendChild(nav);
        doc.body.appendChild(pluginUi);
        return [b1, b2, b3, b4];
      }
    },
    {
      name: '24. Disabled Submit button',
      setup({ doc, convView }) {
        const c = doc.createElement('div');
        c.setAttribute('data-request-id', 'neg-disabled');
        const b1 = appendButton(c, doc, 'Yes, allow once');
        const b2 = appendButton(c, doc, 'Deny');
        const sub = appendButton(c, doc, 'Submit', { disabled: true });
        convView.appendChild(c);
        return [b1, b2, sub];
      }
    },
    {
      name: '25. Non-Turbo mode when autoAllowTurboOnly is true',
      turbo: false,
      setup({ doc, convView }) {
        const c = doc.createElement('div');
        c.setAttribute('data-request-id', 'neg-not-turbo');
        const b1 = appendButton(c, doc, 'Yes, allow once');
        const b2 = appendButton(c, doc, 'Deny');
        const sub = appendButton(c, doc, 'Submit');
        convView.appendChild(c);
        return [b1, b2, sub];
      }
    },
    {
      name: '26. Uncertain identity (no request-id and waitingStepIdentity is empty)',
      waiting: true,
      waitingStepIdentity: '',
      setup({ doc, convView }) {
        const c = doc.createElement('div');
        const b1 = appendButton(c, doc, 'Yes, allow once');
        const b2 = appendButton(c, doc, 'Deny');
        const sub = appendButton(c, doc, 'Submit');
        convView.appendChild(c);
        return [b1, b2, sub];
      }
    },
    {
      name: '27. Cross-conversation late prompt',
      setup({ doc, convView }) {
        const c = doc.createElement('div');
        c.setAttribute('data-cascade-id', 'conv-other-background');
        c.setAttribute('data-request-id', 'req-cross-99');
        const b1 = appendButton(c, doc, 'Yes, allow once');
        const b2 = appendButton(c, doc, 'Deny');
        const sub = appendButton(c, doc, 'Submit');
        convView.appendChild(c);
        return [b1, b2, sub];
      }
    }
  ];

  for (const sc of negativeScenarios) {
    const h = buildMockApprovalHarness({
      turbo: sc.turbo ?? true,
      waiting: sc.waiting ?? true,
      waitingStepIdentity: sc.waitingStepIdentity ?? 'step-42'
    });
    const buttons = sc.setup(h);
    h.guard.sweep();
    const totalClicks = buttons.reduce((sum, b) => sum + b.clickCount, 0);
    assert.equal(totalClicks, 0, `Negative safety case MUST produce 0 clicks: ${sc.name}`);
    h.guard.dispose();
    h.kernel.dispose();
  }
});

test('#14 autoAllow P0-1 Regressions: settingsReady gate, two-step selected-option re-check abort on drift/scope change, card-own portal identity & composer-bound Turbo', async () => {
  // 1. P0-1 Two-Step Selection Drift Abort (async timer between option click and Submit!)
  const { doc, win } = createMockDocument({ pathname: '/c/conv-active-1' });
  const convView = doc.createElement('div');
  convView.setAttribute('data-testid', 'conversation-view');
  const mainComposer = doc.createElement('div');
  mainComposer.className = 'surface-composer-card';
  appendButton(mainComposer, doc, 'Turbo');
  convView.appendChild(mainComposer);
  doc.body.appendChild(convView);

  const rpcCalls = [];
  const kernel = createHyperKernel({
    globalObj: { [HYPER_BINDING_NAME]: raw => rpcCalls.push(JSON.parse(raw)) },
    doc,
    win,
    initialSettings: { enabled: true, autoAllow: true, autoAllowScope: 'session', autoAllowTurboOnly: true }
  });
  kernel.registerModule('hostBridge', () => ({
    currentConversationId: () => 'conv-active-1',
    getExecutionSummary: () => ({ running: true, waiting: true, waitingStepIdentity: 'step-99' }),
    composerCascadeId: el => el?.getAttribute?.('data-cascade-id') || '',
    fiber: el => el?.__reactFiber$test,
    onStoreUpdate: () => () => {}
  }), { eager: true });

  const guard = createAutoAllowGuard(kernel, { doc, win, observeDelayMs: 5, submitDelayMs: 25, cooldownMs: 0 });

  // Drift Scenario A: Option click selects `session`, then user/React selects `Always allow` BEFORE Submit fires -> MUST ABORT!
  const driftCard = doc.createElement('div');
  driftCard.setAttribute('data-request-id', 'req-drift-1');
  const dOnce = appendButton(driftCard, doc, '1. Yes, allow once');
  const dSess = appendButton(driftCard, doc, '2. Yes, allow in this conversation');
  const dGlob = appendButton(driftCard, doc, '3. Always allow');
  const dDeny = appendButton(driftCard, doc, '4. No');
  attachRadioGroupBehavior([dOnce, dSess, dGlob, dDeny]);
  const dSubmit = appendButton(driftCard, doc, 'Submit');
  convView.appendChild(driftCard);

  guard.sweep();
  await wait(12); // After option click, before submitDelayMs (25ms)
  assert.equal(dSess.clickCount, 1);
  // Simulate React/user flipping active radio to `Always allow`!
  dGlob.click();
  await wait(30);
  assert.equal(dSubmit.clickCount, 0, 'P0-1: Submit MUST NOT click when selected option drifted to Always allow!');
  assert.equal(rpcCalls.filter(c => c.method === 'autoAllow.audit').length, 0, '0 audit successes logged on aborted Submit');

  // Drift Scenario B: `session` option is clicked, then user changes `autoAllowScope` to `'once'` before Submit -> MUST ABORT!
  driftCard.setAttribute('data-request-id', 'req-drift-2');
  guard.sweep();
  await wait(12);
  kernel.applySettingsPatch({ autoAllowScope: 'once' }, 'local');
  await wait(30);
  assert.equal(dSubmit.clickCount, 0, 'P0-1: Submit MUST NOT click when session is selected but live scope changed to once!');

  // Valid Two-Step Scenario: `once` scope clicks `Yes, allow once`, DOM confirms `dOnce` is selected -> clicks Submit!
  driftCard.setAttribute('data-request-id', 'req-valid-3');
  guard.sweep();
  await wait(45);
  assert.equal(dOnce.getAttribute('aria-checked'), 'true');
  assert.equal(dSubmit.clickCount, 1, 'Submit clicks when DOM-confirmed selection matches live scope');

  // 2. P0-1 Portal Card-Own Identity & Composer-Bound Turbo
  driftCard.remove();
  const portalDlg = doc.createElement('div');
  portalDlg.setAttribute('role', 'dialog');
  const pHeader = doc.createElement('div');
  pHeader.textContent = 'Allow MCP tool execution in sandbox?';
  portalDlg.appendChild(pHeader);
  const pAllow = appendButton(portalDlg, doc, 'Allow once');
  const pDeny = appendButton(portalDlg, doc, 'Deny');
  doc.body.appendChild(portalDlg);

  // Portal WITHOUT card-own `(cascadeId, requestId)` MUST stay manual even though host is waiting on `step-99`!
  assert.equal(resolveApprovalIdentity(portalDlg, { activeConversationId: 'conv-active-1', host: kernel.host }).ok, false);
  guard.sweep();
  await wait(20);
  assert.equal(pAllow.clickCount, 0, 'P0-1: Portal without card-own identity MUST NOT borrow active waiting step');

  // Give portal card-own identity, BUT remove Turbo from `conv-active-1` composer while adding Turbo to an unrelated side-tab composer!
  portalDlg.setAttribute('data-cascade-id', 'conv-active-1');
  portalDlg.setAttribute('data-request-id', 'portal-own-88');
  mainComposer.innerHTML = '';
  while (mainComposer.firstChild) mainComposer.removeChild(mainComposer.firstChild);

  const sideTab = doc.createElement('div');
  sideTab.setAttribute('data-testid', 'side-question-tab-conversation');
  sideTab.setAttribute('data-cascade-id', 'conv-side-other');
  const sideComposer = doc.createElement('div');
  sideComposer.className = 'surface-composer-card';
  sideComposer.setAttribute('data-cascade-id', 'conv-side-other');
  appendButton(sideComposer, doc, 'Turbo');
  sideTab.appendChild(sideComposer);
  doc.body.appendChild(sideTab);

  guard.sweep();
  await wait(20);
  assert.equal(pAllow.clickCount, 0, 'P0-1: Portal for conv-active-1 MUST NOT borrow Turbo status from conv-side-other composer!');

  // Restore Turbo on `conv-active-1`'s own composer -> now portal approves!
  appendButton(mainComposer, doc, 'Turbo');
  guard.sweep();
  await wait(20);
  assert.equal(pAllow.clickCount, 1, 'Portal approves once both card-own identity and matching composer Turbo are verified');

  guard.dispose();
  kernel.dispose();
});

// ===========================================================================
// 5. #19 Fail-Closed Message Edit, Order/Media Hydration, Durable Recovery & #18 Branch Pre-Checks
// ===========================================================================

test('#19 messageEdit P0-3: aborts when liveStepIndex/route is missing, preserves items order, hydrates media, persists recovery draft in sessionStorage & guards manual resend', async () => {
  const storage = createMockStorage();
  const hydratedBytes = new Uint8Array([137, 80, 78, 71]);
  const mockFetch = async url => ({
    ok: url === 'https://local.antigravity/art-1',
    status: 200,
    async arrayBuffer() { return hydratedBytes.buffer; }
  });

  const machine = createMessageEditStateMachine({ storage, fetchFn: mockFetch });
  const mentionA = { chunk: { case: 'item', value: { scopeItem: { case: 'file', value: { absoluteUri: 'file:///d%3A/a.ts' } } } } };
  const mentionB = { chunk: { case: 'item', value: { scopeItem: { case: 'directory', value: { absoluteUri: 'file:///d%3A/dir' } } } } };

  // 1. Order preservation: `[text(" old "), mentionA, mentionB]` -> edited text stays BEFORE trailing mentions; `[mentionA, text(" old "), mentionB]` -> stays interleaved!
  const origInterleaved = [
    mentionA,
    { chunk: { case: 'text', value: ' old prompt ' } },
    mentionB
  ];
  const ordered = buildEditedItemsPreservingOrder(origInterleaved, [mentionA, mentionB], ' new prompt ');
  assert.deepEqual(ordered.map(i => i.chunk.case), ['item', 'text', 'item']);
  assert.equal(ordered[0], mentionA);
  assert.equal(ordered[1].chunk.value, ' new prompt ');
  assert.equal(ordered[2], mentionB);

  // 2. P0-3 Fail-Closed Pre-Revert Target Checks: `liveStepIndex: undefined` or missing `activeConversationId` MUST NOT fallback or call revertToIndex!
  let revertCalls = 0;
  const missingLiveIdxRes = await machine.submitEdit({
    cascadeId: 'conv-edit-1',
    stepIndex: 5,
    activeConversationId: 'conv-edit-1',
    liveStepIndex: undefined, // simulates detached/unread Fiber!
    text: 'edited',
    stepHandler: { async revertToIndex() { revertCalls++; } },
    sendMessage: async () => true
  });
  assert.equal(missingLiveIdxRes.state, 'TRAJECTORY_MISMATCH');
  assert.equal(revertCalls, 0, 'P0-3: undefined liveStepIndex MUST abort before revertToIndex');

  const missingRouteRes = await machine.submitEdit({
    cascadeId: 'conv-edit-1',
    stepIndex: 5,
    activeConversationId: '', // simulates unreadable current route!
    liveStepIndex: 5,
    text: 'edited',
    stepHandler: { async revertToIndex() { revertCalls++; } },
    sendMessage: async () => true
  });
  assert.equal(missingRouteRes.state, 'CONVERSATION_CHANGED');
  assert.equal(revertCalls, 0, 'P0-3: missing activeConversationId MUST abort before revertToIndex');

  const origProps = { cascadeId: 'conv-edit-1', metadata: { stepId: 'msg-5' }, step: { items: origInterleaved } };
  const expectedKey = computeMessageIdentityKey(origProps, 5);
  const mutatedProps = { cascadeId: 'conv-edit-1', metadata: { stepId: 'msg-other' }, step: { items: origInterleaved } };
  const keyMismatchRes = await machine.submitEdit({
    cascadeId: 'conv-edit-1',
    stepIndex: 5,
    activeConversationId: 'conv-edit-1',
    liveStepIndex: 5,
    expectedMessageKey: expectedKey,
    liveMessageKey: computeMessageIdentityKey(mutatedProps, 5),
    text: 'edited',
    stepHandler: { async revertToIndex() { revertCalls++; } },
    sendMessage: async () => true
  });
  assert.equal(keyMismatchRes.state, 'MESSAGE_IDENTITY_CHANGED');
  assert.equal(revertCalls, 0);

  // 3. Unhydratable historical media URI fails closed BEFORE revertToIndex
  const badMediaRes = await machine.submitEdit({
    cascadeId: 'conv-edit-1',
    stepIndex: 5,
    activeConversationId: 'conv-edit-1',
    liveStepIndex: 5,
    text: 'with broken attachment',
    media: [{ mimeType: 'image/png', uri: 'agy://missing-artifact' }],
    stepHandler: {
      resolveArtifactUrl: () => '',
      async revertToIndex() { revertCalls++; }
    },
    sendMessage: async () => true
  });
  assert.equal(badMediaRes.state, 'MEDIA_HYDRATION_FAILED');
  assert.equal(revertCalls, 0, 'Unhydratable attachment must abort before reverting history');

  // 4. Non-atomic revert-succeeded / send-failed: hydrates media, persists into sessionStorage, survives banner hide & machine reload!
  let sendCalls = 0;
  const nonAtomicRes = await machine.submitEdit({
    cascadeId: 'conv-edit-1',
    stepIndex: 5,
    activeConversationId: 'conv-edit-1',
    liveStepIndex: 5,
    expectedMessageKey: expectedKey,
    liveMessageKey: expectedKey,
    originalItems: origInterleaved,
    mentionItems: [mentionA, mentionB],
    text: ' durable edited prompt ',
    media: [{ mimeType: 'image/png', uri: 'agy://art-1' }],
    stepHandler: {
      resolveArtifactUrl: u => (u === 'agy://art-1' ? 'https://local.antigravity/art-1' : ''),
      async revertToIndex() { revertCalls++; }
    },
    sendMessage: async () => {
      sendCalls++;
      throw new Error('Network interrupted after revert');
    }
  });

  assert.equal(nonAtomicRes.state, 'REVERTED_SEND_FAILED');
  assert.equal(nonAtomicRes.banner, RECOVERY_BANNER_TEXT_ZH);
  assert.equal(revertCalls, 1);
  assert.equal(sendCalls, 1);

  // Hiding the banner MUST NOT destroy the persisted recovery draft!
  machine.dismissBannerOnly('conv-edit-1');
  assert.equal(machine.isBannerDismissed('conv-edit-1'), true);

  // Simulate full component/module reload reading from `sessionStorage`!
  const reloadedMachine = createMessageEditStateMachine({ storage, fetchFn: mockFetch });
  const restoredDraft = reloadedMachine.getRecoveryDraft('conv-edit-1');
  assert.ok(restoredDraft, 'Recovery draft restored from sessionStorage after banner dismiss / reload');
  assert.deepEqual(restoredDraft.items.map(i => i.chunk.case), ['item', 'text', 'item']);
  assert.ok(restoredDraft.media[0].payload.value instanceof Uint8Array);
  assert.deepEqual([...restoredDraft.media[0].payload.value], [137, 80, 78, 71]);

  // Manual resend refuses if conversation already advanced with new messages (`liveMaxStepIndex >= 5`)
  const advancedRes = await reloadedMachine.manualResendRecovery('conv-edit-1', async () => true, {
    activeConversationId: 'conv-edit-1',
    isBusy: false,
    liveMaxStepIndex: 6
  });
  assert.equal(advancedRes.state, 'TRAJECTORY_ADVANCED');

  // Safe manual resend with freshly resolved live sender succeeds WITHOUT calling revertToIndex again!
  let resentPayload = null;
  const resendOk = await reloadedMachine.manualResendRecovery('conv-edit-1', async payload => {
    resentPayload = payload;
    return { ok: true };
  }, {
    activeConversationId: 'conv-edit-1',
    isBusy: false,
    liveMaxStepIndex: 4
  });
  assert.equal(resendOk.ok, true);
  assert.equal(resendOk.state, 'RESENT');
  assert.equal(revertCalls, 1, 'Manual resend NEVER calls revertToIndex a second time');
  assert.equal(resentPayload.items[1].chunk.value, ' durable edited prompt ');
  assert.equal(reloadedMachine.getRecoveryDraft('conv-edit-1'), null, 'Storage cleared after successful resend');
});

test('#19 messageEdit async hydration race & storage failure: pre-hydration lock blocks duplicate submit, post-hydration verifyLiveTarget aborts on conversation switch/drift, and sessionStorage failure surfaces memory-only status', async () => {
  const pngBytes = new Uint8Array([137, 80, 78, 71]);

  // 1. End-to-end UI + state machine: switching conversation during async `hydrateHistoricalMedia` -> 0 `revertToIndex` calls,
  //    AND firing a second duplicate submit while awaiting `hydrateHistoricalMedia` -> blocked immediately by lock!
  const { doc, win, sessionStorage } = createMockDocument({ pathname: '/c/conv-race-1' });
  const convView = doc.createElement('div');
  convView.setAttribute('data-testid', 'conversation-view');
  const composerWrap = doc.createElement('div');
  const composerCard = doc.createElement('div');
  composerCard.className = 'surface-composer-card';
  composerWrap.appendChild(composerCard);
  convView.appendChild(composerWrap);

  const userEl = doc.createElement('div');
  userEl.setAttribute('data-testid', 'user-input-step');
  const actionsEl = doc.createElement('div');
  actionsEl.setAttribute('data-testid', 'user-message-actions');
  userEl.appendChild(actionsEl);
  convView.appendChild(userEl);
  doc.body.appendChild(convView);

  let activeCid = 'conv-race-1';
  let busy = false;
  let liveStepIdx = 3;
  let liveStepId = 'step-id-3';
  let liveTurns = [{ id: 1 }, { id: 2 }];
  let revertCalls = 0;
  let sendCalls = 0;
  let fetchCalls = 0;
  let pendingFetchResolvers = [];

  const gatedFetch = async url => {
    fetchCalls++;
    return new Promise(resolve => {
      pendingFetchResolvers.push(() => resolve({
        ok: url === 'https://local.antigravity/race-art',
        status: 200,
        async arrayBuffer() { return pngBytes.buffer; }
      }));
    });
  };

  const buildLiveProps = () => ({
    cascadeId: 'conv-race-1',
    metadata: { stepId: liveStepId, stepIndex: liveStepIdx },
    step: {
      items: [{ chunk: { case: 'text', value: 'original question' } }],
      media: [{ mimeType: 'image/png', uri: 'agy://race-art' }]
    }
  });

  const stepHandler = {
    resolveArtifactUrl: u => (u === 'agy://race-art' ? 'https://local.antigravity/race-art' : ''),
    async revertToIndex() { revertCalls++; }
  };

  const kernel = createHyperKernel({
    globalObj: {},
    doc,
    win,
    initialSettings: { enabled: true, messageEdit: true }
  });
  kernel.registerModule('hostBridge', () => ({
    currentConversationId: () => activeCid,
    getExecutionSummary: () => ({ running: busy, waiting: false }),
    readLiveAgentState: () => ({ turns: liveTurns }),
    userMessageProps: el => (el === userEl ? buildLiveProps() : null),
    stepIndexOfMeta: meta => meta?.stepIndex,
    getStepContext: () => ({
      stepHandler,
      sendMessage: async () => { sendCalls++; return { ok: true }; }
    })
  }), { eager: true });

  const overlay = createTurnOverlay(kernel, { doc, win, fetchFn: gatedFetch });
  overlay.scanContainers();

  const editBtn = userEl.querySelector('[data-testid="ah-edit-message-btn"]');
  assert.ok(editBtn, 'Inline edit button mounted');
  editBtn.click();

  const ta = convView.querySelector('[data-testid="ah-inline-edit-textarea"]');
  const submitBtn = convView.querySelector('[data-testid="ah-inline-edit-submit"]');
  assert.ok(ta && submitBtn);
  ta.value = 'updated question with attachment';

  // Trigger first submit -> enters `hydrateHistoricalMedia` and pauses on `gatedFetch`
  submitBtn.click();
  assert.equal(fetchCalls, 1, 'First submit starts hydrateHistoricalMedia');
  assert.equal(overlay.editMachine.isLocked('conv-race-1'), true, 'Lock acquired BEFORE hydrateHistoricalMedia await completes');
  assert.equal(submitBtn.disabled, true);

  // Fire duplicate submits while first is awaiting `hydrateHistoricalMedia` (both via UI Ctrl+Enter and direct state machine call)!
  ta.dispatchEvent(createMockEvent('keydown', { key: 'Enter', ctrlKey: true }));
  const duplicateDirectRes = await overlay.editMachine.submitEdit({
    cascadeId: 'conv-race-1',
    stepIndex: 3,
    activeConversationId: 'conv-race-1',
    liveStepIndex: 3,
    text: 'duplicate submit attempt',
    media: [{ mimeType: 'image/png', uri: 'agy://race-art' }],
    stepHandler,
    sendMessage: async () => true
  });
  assert.equal(duplicateDirectRes.ok, false);
  assert.equal(duplicateDirectRes.state, 'LOCKED', 'Duplicate submit during media hydration MUST be blocked immediately by lock');
  assert.equal(fetchCalls, 1, 'Blocked duplicate submits MUST NOT start a second hydrateHistoricalMedia fetch');
  assert.equal(submitBtn.disabled, true, 'Blocked UI duplicate submit MUST NOT re-enable submitBtn while first submit is in flight');

  // Switch conversation BEFORE `hydrateHistoricalMedia` resolves!
  activeCid = 'conv-other-switched';
  pendingFetchResolvers.shift()();
  await wait(15);

  assert.equal(revertCalls, 0, 'Switching conversation during hydrateHistoricalMedia MUST abort with 0 revertToIndex calls');
  assert.equal(sendCalls, 0, '0 sendMessage calls after post-hydration conversation switch');
  assert.equal(overlay.editMachine.isLocked('conv-race-1'), false, 'Lock released cleanly after post-hydration abort');
  assert.equal(submitBtn.disabled, false);

  // Also verify post-hydration turn-count, busy, identity, stepIndex & unmount drifts abort with 0 revertToIndex calls
  for (const mutateDuringHydration of [
    () => { busy = true; },
    () => { liveTurns = [{ id: 1 }, { id: 2 }, { id: 3 }]; },
    () => { liveStepIdx = 4; },
    () => { liveStepId = 'mutated-step-id'; },
    () => { userEl.remove(); }
  ]) {
    activeCid = 'conv-race-1';
    busy = false;
    liveStepIdx = 3;
    liveStepId = 'step-id-3';
    liveTurns = [{ id: 1 }, { id: 2 }];
    if (!userEl.isConnected) convView.appendChild(userEl);

    editBtn.click();
    const curTa = convView.querySelector('[data-testid="ah-inline-edit-textarea"]');
    const curSubmit = convView.querySelector('[data-testid="ah-inline-edit-submit"]');
    curTa.value = 'drift check';
    curSubmit.click();
    assert.equal(overlay.editMachine.isLocked('conv-race-1'), true);

    mutateDuringHydration();
    pendingFetchResolvers.shift()();
    await wait(15);

    assert.equal(revertCalls, 0, 'Post-hydration live-target drift MUST abort before revertToIndex');
    assert.equal(overlay.editMachine.isLocked('conv-race-1'), false, 'Lock released after post-hydration drift abort');
  }

  // 2. `sessionStorage` quota/write failure: returns `{ persisted: false }` and surfaces memory-only status (never misrepresents durable backup!)
  activeCid = 'conv-race-1';
  busy = false;
  liveStepIdx = 3;
  liveStepId = 'step-id-3';
  liveTurns = [{ id: 1 }, { id: 2 }];
  if (!userEl.isConnected) convView.appendChild(userEl);

  sessionStorage.setItem = () => {
    throw new Error('QuotaExceededError: sessionStorage quota exceeded');
  };

  const directPersistProbe = overlay.editMachine.persistDraft('conv-probe', {
    cascadeId: 'conv-probe',
    stepIndex: 1,
    items: [{ chunk: { case: 'text', value: 'probe' } }],
    media: []
  });
  assert.equal(directPersistProbe.persisted, false);
  assert.match(directPersistProbe.error, /QuotaExceededError/);

  const failingSendMachine = createMessageEditStateMachine({
    storage: sessionStorage,
    fetchFn: async () => ({ ok: true, status: 200, async arrayBuffer() { return pngBytes.buffer; } })
  });
  const quotaFailRes = await failingSendMachine.submitEdit({
    cascadeId: 'conv-race-1',
    stepIndex: 3,
    activeConversationId: 'conv-race-1',
    liveStepIndex: 3,
    text: 'important draft when storage is full',
    stepHandler,
    sendMessage: async () => { throw new Error('RPC send failed'); }
  });
  assert.equal(quotaFailRes.state, 'REVERTED_SEND_FAILED');
  assert.equal(quotaFailRes.persisted, false);
  assert.equal(quotaFailRes.draft.persisted, false);
  assert.equal(quotaFailRes.draft.persistenceStatus, 'memory-only');
  assert.match(quotaFailRes.draft.storageError, /QuotaExceededError/);
  assert.equal(quotaFailRes.banner, RECOVERY_BANNER_UNPERSISTED_TEXT_ZH);

  overlay.dispose();
  kernel.dispose();
});

test('#18 responseBranch: fails closed when getCascadeTrajectory or deleteCascadeTrajectory is missing, and resolves -1 on final turn', async () => {
  assert.equal(nextBranchTitle('Refactor Kernel', ['Refactor Kernel', 'Refactor Kernel (1)']), 'Refactor Kernel (2)');

  // 1. Missing `getCascadeTrajectory` when `targetStepIndex >= 0` & `!exact` MUST fail closed (never guess forkAtStepIndex = targetStepIndex!)
  await assert.rejects(
    () => executeConversationFork({
      conversationId: 'conv-main',
      targetStepIndex: 3,
      service: { async forkConversation() { return { newCascadeId: 'bad' }; } }
    }),
    err => err.code === 'ERR_TRAJECTORY_UNAVAILABLE'
  );

  // 2. Final turn (valid trajectory with NO subsequent userInput) resolves `forkAtStepIndex: -1`
  let capturedForkIdx = null;
  const lastTurnFork = await executeConversationFork({
    conversationId: 'conv-main',
    targetStepIndex: 4,
    service: {
      async getCascadeTrajectory() {
        return { trajectory: { steps: [{ step: { case: 'userInput' }, metadata: { stepIndex: 0 } }, { step: { case: 'plannerResponse' }, metadata: { stepIndex: 4 } }] } };
      },
      async forkConversation(req) {
        capturedForkIdx = req.forkAtStepIndex;
        return { newCascadeId: 'conv-fork-last', forkedAtStepIndex: req.forkAtStepIndex };
      }
    }
  });
  assert.equal(lastTurnFork.ok, true);
  assert.equal(capturedForkIdx, -1, 'Branching from final turn must pass forkAtStepIndex: -1');

  // 3. `/invoked subagents/i` WITHOUT `deleteCascadeTrajectory` MUST fail closed before `startCascade`!
  let orphanCreated = false;
  await assert.rejects(
    () => executeConversationFork({
      conversationId: 'conv-main',
      targetStepIndex: -1,
      service: {
        async forkConversation() { throw new Error('Trajectory invoked subagents'); },
        async startCascade() { orphanCreated = true; }
      }
    }),
    err => err.code === 'ERR_SIDE_QUESTION_CLEANUP_UNAVAILABLE'
  );
  assert.equal(orphanCreated, false, 'Must not spawn temporary side question when deleteCascadeTrajectory is unavailable');
});

// ===========================================================================
// 6. #21 Thinking Translator: XSS-Safe Markdown, Dimension Reset & AI_ENGINE_UNAVAILABLE
// ===========================================================================

test('#21 thinking-translator: 0 innerHTML, collapsed 0-fetch, re-translates on targetLang/engine change & surfaces AI_ENGINE_UNAVAILABLE', async () => {
  const translatorSource = fs.readFileSync(path.join(RENDERER_DIR, 'thinking-translator.js'), 'utf8');
  assert.equal(/\b(?:innerHTML|outerHTML|insertAdjacentHTML)\b/.test(translatorSource), false);

  const { doc, win } = createMockDocument({ pathname: '/c/conv-t1' });
  const mdBox = doc.createElement('div');
  renderSafeMarkdown(mdBox, '## Title\n<script>alert(1)</script>\n[ok](https://example.com) [bad](javascript:alert(1))', doc);
  assert.equal(mdBox.querySelectorAll('script').length, 0);
  assert.equal(mdBox.querySelectorAll('a').length, 1);

  const rpcSent = [];
  const kernel = createHyperKernel({
    globalObj: { [HYPER_BINDING_NAME]: raw => rpcSent.push(JSON.parse(raw)) },
    doc,
    win,
    initialSettings: { enabled: true, betaThinkingTranslate: true, betaThinkingEngine: 'free', betaTranslateTargetLang: 'zh-CN' }
  });
  kernel.registerModule('hostBridge', () => ({
    currentConversationId: () => 'conv-t1',
    composerCascadeId: () => 'conv-t1'
  }), { eager: true });

  const wrap = doc.createElement('div');
  const trig = doc.createElement('button');
  trig.setAttribute('data-testid', 'thinking-collapsible-trigger');
  trig.setAttribute('aria-expanded', 'false');
  const bodyWrap = doc.createElement('div');
  const bodyMd = doc.createElement('div');
  bodyMd.setAttribute('data-markdown-root', 'true');
  bodyMd.textContent = 'Checking WAL snapshot isolation.';
  bodyWrap.appendChild(bodyMd);
  wrap.append(trig, bodyWrap);
  doc.body.appendChild(wrap);

  assert.equal(isThinkingBlockExpanded(trig), false);
  const translator = createThinkingTranslator(kernel, { doc, win, debounceMs: 5 });
  translator.sync(kernel.settings);
  await wait(20);
  assert.equal(rpcSent.filter(r => r.method === 'translate.request').length, 0, 'Collapsed block = 0 fetch');

  // Expand -> 1st fetch (`zh-CN`, `free`)
  trig.setAttribute('aria-expanded', 'true');
  translator.sync(kernel.settings);
  await wait(20);
  const req1 = rpcSent.filter(r => r.method === 'translate.request')[0];
  assert.equal(req1.params.targetLang, 'zh-CN');
  assert.equal(req1.params.engine, 'free');
  kernel.dispatchPacket({ kind: 'reply', id: req1.id, ok: true, result: { ok: true, text: '正在检查 WAL 快照隔离。' } });
  await wait(10);
  assert.equal(doc.querySelector('[data-testid="ah-thinking-translation-body"]').textContent, '正在检查 WAL 快照隔离。');

  // Switch engine to `'ai'` -> resets block dimension state & fires new request; returning `AI_ENGINE_UNAVAILABLE` surfaces visible error!
  kernel.applySettingsPatch({ betaThinkingEngine: 'ai' }, 'local');
  translator.sync(kernel.settings);
  await wait(20);
  const req2 = rpcSent.filter(r => r.method === 'translate.request')[1];
  assert.ok(req2, 'Changing engine/language must reset lastRequestedKey and trigger fresh translation');
  assert.equal(req2.params.engine, 'ai');

  kernel.dispatchPacket({
    kind: 'reply',
    id: req2.id,
    ok: true,
    result: { ok: false, code: 'AI_ENGINE_UNAVAILABLE', error: 'AI engine not configured' }
  });
  await wait(10);
  const errEl = doc.querySelector('[data-testid="ah-thinking-translation-error"]');
  assert.ok(errEl && !errEl.hidden, 'AI_ENGINE_UNAVAILABLE must surface visible error banner');
  assert.equal(bodyMd.getAttribute('data-ah-translate-hidden'), null, 'Original thinking text remains visible on translation error');

  translator.dispose();
  kernel.dispose();
});

// ===========================================================================
// 7. Canonical Metrics Deduplication, Overview Zero-Loop, #3 Copy Scoping & #11 Quota Guard
// ===========================================================================

test('Canonical metrics.conversation deduplication, Overview zero idle DOM loop (running + in_progress), #20 subagent badge & compositor remount/animationFps', async () => {
  const { doc, win } = createMockDocument({ pathname: '/c/conv-canon-1' });

  const panel = doc.createElement('div');
  panel.setAttribute('data-testid', 'overview-panel');
  doc.body.appendChild(panel);

  const subNode = doc.createElement('div');
  subNode.setAttribute('data-testid', 'subagent-node');
  subNode.setAttribute('data-cascade-id', 'conv-canon-1');
  doc.body.appendChild(subNode);

  let metricsRpcCount = 0;
  const kernel = createHyperKernel({
    globalObj: {
      [HYPER_BINDING_NAME]: raw => {
        const env = JSON.parse(raw);
        if (env.method === 'metrics.conversation') {
          metricsRpcCount++;
          setTimeout(() => {
            kernel.dispatchPacket({
              kind: 'reply',
              id: env.id,
              ok: true,
              result: {
                ok: true,
                conversationId: env.params.conversationId,
                modelName: 'Gemini 2.5 Pro',
                contextWindow: { usedTokens: 64000, maxTokens: 200000 },
                telemetry: { inputTokens: 20000, cacheReadTokens: 44000, outputTokens: 3500, turnCount: 2, requestCount: 3, costUsd: 0.12 },
                turns: [
                  { turnNumber: 1, stepIndexStart: 0, stepIndexEnd: 2, tps: 48.5 },
                  { turnNumber: 2, stepIndexStart: 3, stepIndexEnd: 5, tps: 54.2 }
                ]
              }
            });
          }, 5);
        } else if (env.method === 'progress.get') {
          setTimeout(() => {
            kernel.dispatchPacket({
              kind: 'reply',
              id: env.id,
              ok: true,
              result: {
                ok: true,
                conversationId: env.params.conversationId,
                focus: 'Auditing renderer DTOs',
                completedTasks: 1,
                totalTasks: 2,
                tasks: [
                  { title: 'Kill identifier mangling', status: 'complete' },
                  { title: 'Align canonical metrics DTO', status: 'running' } // Worker 'running' enum!
                ]
              }
            });
          }, 5);
        }
      }
    },
    doc,
    win,
    initialSettings: { enabled: true, progress: true, overviewQuota: true, subagentTelemetry: true, animationFps: 30 }
  });
  kernel.registerModule('hostBridge', () => ({
    currentConversationId: () => 'conv-canon-1',
    getExecutionSummary: () => ({ running: true })
  }), { eager: true });

  // Concurrent fetches from HUD + Overview + TurnOverlay coalesce into ONE single RPC!
  const [m1, m2, m3] = await Promise.all([
    kernel.fetchConversationMetrics('conv-canon-1'),
    kernel.fetchConversationMetrics('conv-canon-1'),
    kernel.fetchConversationMetrics('conv-canon-1')
  ]);
  assert.equal(metricsRpcCount, 1, 'Concurrent metrics.conversation calls must coalesce into 1 RPC');
  assert.equal(m1, m2);
  assert.equal(m3.contextWindow.usedTokens, 64000);
  assert.equal(m3.contextWindow.ratio, 0.32);
  assert.equal(m3.telemetry.totalCacheRead, 44000);
  assert.equal(m3.usageEvents.length, 2, 'Normalized usageEvents derived for TPS sparkline');

  // Overview cards: 'running' normalized to 'in_progress' (`▸`) AND repeated renderCards() performs ZERO DOM mutations!
  assert.equal(normalizeTaskStatus('running'), 'in_progress');
  assert.equal(normalizeTaskStatus('in_progress'), 'in_progress');
  const ovCards = createOverviewCards(kernel, { doc, win });
  ovCards.sync(kernel.settings);
  await wait(25);

  const progHost = doc.querySelector('[data-agy-hyper-root="overview-progress"]');
  const quotaHost = doc.querySelector('[data-agy-hyper-root="overview-quota"]');
  assert.ok(progHost && quotaHost);
  assert.equal(progHost.textContent.includes('▸ Align canonical metrics DTO'), true, 'Worker "running" status rendered as in-progress');

  const beforeProgMut = progHost.mutationCount;
  const beforeQuotaMut = quotaHost.mutationCount;
  ovCards.renderCards();
  ovCards.renderCards();
  assert.equal(progHost.mutationCount, beforeProgMut, '0 DOM mutations when progress card data is unchanged');
  assert.equal(quotaHost.mutationCount, beforeQuotaMut, '0 DOM mutations when quota card data is unchanged');
  assert.equal(isHyperSelfMutation([{ target: progHost, addedNodes: [], removedNodes: [] }]), true);

  // #20 Subagent badge displays `32%` (64k / 200k) from canonical `contextWindow`!
  const overlay = createTurnOverlay(kernel, { doc, win });
  overlay.scanContainers();
  await wait(15);
  const subBadge = subNode.querySelector('[data-testid="ah-subagent-badge"]');
  assert.ok(subBadge);
  assert.equal(subBadge.textContent, '32%', '#20 subagent badge reads canonical contextWindow ratio');

  // Compositor remount & `animationFps: 30`
  const fx = createCompositorFx(kernel, { doc, win });
  fx.sync(kernel.settings);
  assert.equal(doc.documentElement.getAttribute('data-ah-fps'), '30');
  const lateComposer = doc.createElement('div');
  lateComposer.className = 'surface-composer-card';
  doc.body.appendChild(lateComposer);
  fx.onHostDomMutated();
  assert.ok(lateComposer.querySelector('[data-testid="ah-composer-working-beam"]'), 'onHostDomMutated re-attaches beam after React remount');

  fx.dispose();
  overlay.dispose();
  ovCards.dispose();
  kernel.dispose();
});

test('#3 stageUpdates Copy Scoping & Passthrough + #11 QuotaStore Null resetTimeMs & Account-Switch Cancellation + #13/#24 Helpers', async () => {
  const { doc, win } = createMockDocument({ pathname: '/c/conv-copy-1' });
  const convView = doc.createElement('div');
  convView.setAttribute('data-testid', 'conversation-view');
  doc.body.appendChild(convView);

  // Reply A: Has intermediate stage update AND distinct trailing final answer + inner code-block Copy button + toolbar Copy button
  const respA = doc.createElement('div');
  respA.setAttribute('data-testid', 'agent-response');
  const codePre = doc.createElement('pre');
  const codeCopyBtn = doc.createElement('button');
  codeCopyBtn.setAttribute('aria-label', 'Copy');
  codePre.appendChild(codeCopyBtn);
  const toolbarA = doc.createElement('div');
  toolbarA.setAttribute('data-testid', 'cascade-system-message-toolbar');
  const replyCopyA = doc.createElement('button');
  replyCopyA.setAttribute('aria-label', 'Copy');
  toolbarA.appendChild(replyCopyA);
  respA.append(codePre, toolbarA);
  respA.__reactFiber$test = {
    memoizedProps: {
      steps: [
        { step: { case: 'plannerResponse', value: { response: 'Stage update...', toolCalls: [{ name: 'read_file' }] } } },
        { step: { case: 'plannerResponse', value: { response: 'Clean final answer.', toolCalls: [] } } }
      ]
    },
    return: null
  };

  // Reply B: Ends after tool call with NO trailing final answer -> MUST fall through to native Copy!
  const respB = doc.createElement('div');
  respB.setAttribute('data-testid', 'agent-response');
  const toolbarB = doc.createElement('div');
  toolbarB.setAttribute('data-testid', 'cascade-system-message-toolbar');
  const replyCopyB = doc.createElement('button');
  replyCopyB.setAttribute('aria-label', 'Copy');
  toolbarB.appendChild(replyCopyB);
  respB.appendChild(toolbarB);
  respB.__reactFiber$test = {
    memoizedProps: {
      steps: [
        { step: { case: 'plannerResponse', value: { response: 'Only stage update before tool...', toolCalls: [{ name: 'run_command' }] } } }
      ]
    },
    return: null
  };
  convView.append(respA, respB);

  assert.equal(extractFinalResponseFromSteps(respB.__reactFiber$test.memoizedProps.steps).hasDistinctFinal, false);

  const rpcCalls = [];
  let currentEmail = 'alice@example.com';
  let quotaMode = 'live';
  let pendingFallbackResolve = null;

  const kernel = createHyperKernel({
    globalObj: {
      [HYPER_BINDING_NAME]: raw => {
        const env = JSON.parse(raw);
        rpcCalls.push(env);
        if (env.method === 'quota.get') {
          pendingFallbackResolve = samples => {
            kernel.dispatchPacket({ kind: 'reply', id: env.id, ok: true, result: { ok: true, samples } });
          };
        }
      }
    },
    doc,
    win,
    initialSettings: { stageUpdates: true }
  });
  kernel.registerModule('hostBridge', () => ({
    fiber: el => el?.__reactFiber$test,
    currentConversationId: () => 'conv-copy-1',
    getExecutionSummary: () => ({ running: false }),
    capabilities: () => ({ email: currentEmail, model: 'Gemini 2.5 Pro' }),
    retrieveQuotaSummary: async () => {
      if (quotaMode === 'offline') throw new Error('offline');
      return {
        response: {
          groups: [{
            displayName: 'Gemini',
            buckets: [{ bucketId: 'gemini-weekly', remainingFraction: 0.65 }] // No resetTime!
          }]
        }
      };
    }
  }), { eager: true });

  const overlay = createTurnOverlay(kernel, { doc, win });

  // 1. Clicking inner `<pre>` code Copy button MUST NOT be hijacked!
  const codeClickEv = createMockEvent('click');
  codeCopyBtn.dispatchEvent(codeClickEv);
  assert.equal(codeClickEv.defaultPrevented, false, 'Code-block Copy button must never be intercepted');
  assert.equal(win.navigator.clipboard.readTextSync(), '');

  // 2. Clicking Reply B toolbar Copy (no trailing final answer) MUST fall through to native Copy!
  const noFinalEv = createMockEvent('click');
  replyCopyB.dispatchEvent(noFinalEv);
  assert.equal(noFinalEv.defaultPrevented, false, 'Turn without trailing final answer must fall through to native Copy');

  // 3. Clicking Reply A toolbar Copy writes ONLY `Clean final answer.`
  replyCopyA.click();
  await wait(5);
  assert.equal(win.navigator.clipboard.readTextSync(), 'Clean final answer.');

  // 4. #11 QuotaStore: missing `resetTime` stays `null` and sends ZERO `quota.recordSample` calls!
  const qs = createQuotaStore(kernel);
  await qs.refresh({ forceRefresh: true });
  const resolved = qs.resolveForModel('Gemini 2.5 Pro');
  assert.equal(resolved.items[0].fraction, 0.65);
  assert.equal(resolved.items[0].resetTimeMs, null, 'Missing resetTime must stay null');
  assert.equal(
    rpcCalls.filter(c => c.method === 'quota.recordSample').length,
    0,
    'Missing resetTime must NEVER synthesize fake future timestamps into quota.recordSample'
  );

  // 5. Account switch while `quota.get` fallback is inflight MUST discard Alice's stale samples!
  quotaMode = 'offline';
  currentEmail = 'alice@example.com';
  const inflightRefresh = qs.refresh({ forceRefresh: true });
  await wait(5);
  currentEmail = 'bob@example.com'; // User switched to Bob while Alice's quota.get RPC was inflight!
  pendingFallbackResolve?.([
    { accountEmail: 'alice@example.com', bucketId: 'gemini-5h', windowType: '5h', remainingFraction: 0.88, resetTimeMs: Date.now() + 3600000 }
  ]);
  await inflightRefresh;
  assert.equal(qs.getVisiblePools({}).length, 0, 'Stale account fallback quota response must be discarded after account switch');

  // Pure helper checks (#13, #12, #24, #7, #1, #2)
  assert.equal(parseSshCommandDestination('ssh.exe -p 2222 ubuntu@dev.example.com "tmux a"'), 'ubuntu@dev.example.com:2222');
  assert.equal(parseSshCommandDestination('ssh -p 99999 user@host'), '');
  assert.equal(parseSshCommandDestination('plain-host'), null);
  assert.equal(/blur\s*\(|mask-composite|hue-rotate/i.test(buildSidebarBeamCss()), false);
  assert.equal(resolveFontFamilyCss('霞鹜文楷等宽'), '"霞鹜文楷等宽", "LXGW WenKai Mono"');
  assert.equal(computeBubbleContrastFg('#102030', 70), '#ffffff');
  assert.equal(composerPathToFileUri('D:\\repo\\src\\app.ts'), 'file:///d%3A/repo/src/app.ts');
  assert.deepEqual(parseFileUriWithLineCol('file:///d%3A/repo/src/a.ts:18:3'), { uri: 'file:///d%3A/repo/src/a.ts', line: 18, column: 3 });
  assert.equal(computeRelativePath('D:\\repo\\src\\a.ts', ['file:///d%3A/repo']), 'src\\a.ts');
  assert.equal(normalizeConversationMetricsDto({ ok: true, empty: true, turns: [] }, 'c1').contextWindow.usedTokens, null);

  const part = partitionComposerTransferFiles(
    { files: [{ name: 'big.mp4', type: 'video/mp4', size: 25 * 1024 * 1024, path: 'D:\\m\\big.mp4' }] },
    { agentCanReadLocalPaths: true }
  );
  assert.equal(part.mentionRefs.length, 1);

  qs.dispose();
  overlay.dispose();
  kernel.dispose();
});

test('#9/#10/#11 Composer HUD Colorful Dual Quota Ring, Speed Dial & Safe Rate-Limit Guards (No Tilde)', async () => {
  const { doc, win } = createMockDocument({ pathname: '/c/hud-visual-test' });
  const card = doc.createElement('div');
  card.className = 'surface-composer-card';
  const row = doc.createElement('div');
  row.style.display = 'flex';
  const trigger = doc.createElement('button');
  trigger.setAttribute('data-testid', 'model-selector-trigger');
  trigger.textContent = 'Gemini Neon 极高';
  row.appendChild(trigger);
  card.appendChild(row);
  doc.body.appendChild(card);

  let fakeNow = 1_700_000_000_000;
  const quotaCalls = [];
  const fiveHReset = fakeNow + 3 * 3600_000;
  const weeklyReset = fakeNow + 4 * 86400_000;

  const kernel = createHyperKernel({
    globalObj: {
      [HYPER_BINDING_NAME]: raw => {
        const env = JSON.parse(raw);
        if (env.method === 'metrics.conversation') {
          kernel.dispatchPacket({
            kind: 'reply',
            id: env.id,
            ok: true,
            result: {
              ok: true,
              conversationId: 'hud-visual-test',
              contextWindow: { usedTokens: 517000, maxTokens: 1000000, usedPercent: 51.7 },
              usageEvents: [{ kind: 'generation', tps: 129.8, ttftMs: 8300 }],
              telemetry: { avgTps: 129.8, avgTtftMs: 8300 }
            }
          });
        } else {
          kernel.dispatchPacket({ kind: 'reply', id: env.id, ok: true, result: { ok: true } });
        }
      }
    },
    doc,
    win,
    initialSettings: {
      enabled: true,
      contextRing: true,
      speedStats: true,
      composerQuota: true,
      composerQuotaWindow: 'both',
      composerIndicatorTone: 'semantic',
      composerIndicatorCompact: false,
      hideClaudeQuota: true
    }
  });
  kernel.registerModule('hostBridge', () => ({
    currentConversationId: () => 'hud-visual-test',
    composerCascadeId: () => 'hud-visual-test',
    getExecutionSummary: () => ({ running: false }),
    capabilities: () => ({ email: 'lucky@example.com', model: 'Gemini Neon 极高' }),
    retrieveQuotaSummary: async ({ forceRefresh } = {}) => {
      quotaCalls.push({ forceRefresh: Boolean(forceRefresh), at: fakeNow });
      return {
        response: {
          groups: [{
            displayName: 'Gemini',
            buckets: [
              { bucketId: 'gemini-5h', window: '5h', remainingFraction: 0.98, resetTimeMs: fiveHReset },
              { bucketId: 'gemini-weekly', window: 'weekly', remainingFraction: 0.73, resetTimeMs: weeklyReset }
            ]
          }]
        }
      };
    }
  }), { eager: true });

  // 1. Safe rate-limit guard unit check on standalone QuotaStore with controllable clock
  const rateQs = createQuotaStore(kernel, { nowFn: () => fakeNow, doc });
  await rateQs.refresh({ forceRefresh: true });
  assert.equal(quotaCalls.at(-1).forceRefresh, true, 'First manual refresh sends forceRefresh:true');
  assert.ok(rateQs.getForceCooldownRemainingMs() > 0, 'Manual force cooldown active immediately after forceRefresh');
  assert.equal(rateQs.canPassiveRefresh(), false, 'Passive refresh blocked inside 60s window');

  // Rapid second manual click inside 30s MUST downgrade to passive cache read (never hammer Google!)
  fakeNow += 5000;
  await rateQs.refresh({ forceRefresh: true });
  assert.equal(quotaCalls.at(-1).forceRefresh, false, 'Rapid manual click inside 30s cooldown MUST downgrade to forceRefresh:false');

  // After 31s manual forceRefresh is allowed again; after 61s passive sync is allowed again
  fakeNow += 26000;
  assert.equal(rateQs.getForceCooldownRemainingMs(), 0);
  await rateQs.refresh({ forceRefresh: true });
  assert.equal(quotaCalls.at(-1).forceRefresh, true, 'Manual forceRefresh re-enabled after 30s cooldown');
  fakeNow += 61000;
  assert.equal(rateQs.canPassiveRefresh(), true, 'Passive refresh allowed once 60s elapsed');

  // Auto window selects tighter remaining bucket (73% weekly < 98% 5h)
  const autoRes = rateQs.resolveForModel('Gemini Neon', { composerQuotaWindow: 'auto', hideClaudeQuota: true });
  assert.equal(autoRes.items.length, 1);
  assert.equal(autoRes.items[0].window, 'weekly');

  // Weekly pace calculation check (Day 3-4 with 73% left vs ~57% expected -> surplus)
  const pace = computeWeeklyPace({ window: 'weekly', fraction: 0.73, resetTimeMs: weeklyReset }, fakeNow);
  assert.equal(pace.status, 'surplus');
  assert.equal(pace.willLastUntilReset, true);
  rateQs.dispose();

  // 2. Composer HUD visual verification: Dual concentric ring SVG, speedometer gauge, semantic colors, ZERO `~` tilde!
  const hud = createComposerHud(kernel, { doc, win });
  hud.sync(kernel.settings);
  await hud.quotaStore.refresh({ forceRefresh: false });
  await hud.refreshConversationMetrics('hud-visual-test', { force: true });

  const hudEl = doc.querySelector('[data-testid="ah-composer-hud"]');
  assert.ok(hudEl, 'HUD element mounted');
  const speedBtn = hudEl.querySelector('[data-testid="ah-hud-speed"]');
  assert.ok(speedBtn, 'Speed pill rendered');
  assert.equal(speedBtn.getAttribute('data-tone'), 'ok', '>=60 tok/s uses semantic green tone');
  assert.ok(speedBtn.querySelector('[data-testid="ah-speed-gauge"]'), 'Circular speedometer gauge SVG rendered');
  assert.equal(speedBtn.textContent, '129.8 tok/s', 'Clean TPS label without noisy TTFT suffix in bar');

  const quotaBtn = hudEl.querySelector('[data-testid="ah-hud-quota"]');
  assert.ok(quotaBtn, 'Quota pill rendered');
  assert.equal(quotaBtn.getAttribute('data-tone'), 'ok', '98% / 73% uses semantic green tone');
  assert.ok(quotaBtn.querySelector('[data-testid="ah-dual-quota-ring"]'), 'Concentric dual quota ring SVG rendered');
  assert.equal(quotaBtn.querySelector('[data-testid="ah-hud-quota-5h"]')?.textContent, '98%');
  assert.equal(quotaBtn.querySelector('[data-testid="ah-hud-quota-weekly"]')?.textContent, '73%');
  assert.equal(quotaBtn.textContent.includes('~'), false, 'NEVER append misleading ~ tilde to composer quota');

  // Signature diffing: redundant sync causes 0 DOM mutations
  const beforeMut = hudEl.mutationCount;
  hud.sync(kernel.settings);
  assert.equal(hudEl.mutationCount, beforeMut, '0 DOM mutations when HUD values are unchanged');

  hud.dispose();
  kernel.dispose();
});
