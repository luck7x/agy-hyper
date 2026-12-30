// Stage 3 — Unified End-to-End 15-Gate Integration, Performance & Safety Verification Suite
// Exercises real cross-layer integration across:
//   renderer/dist/bootstrap.min.js <-> sidecars/hyper/cdp-channel.mjs <-> sidecars/hyper/main.mjs
//   <-> sidecars/hyper/db-worker.mjs <-> sidecars/hyper/translate-worker.mjs <-> sidecars/hyper/webui/*
// Zero external dependencies.

import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { dirname, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { DatabaseSync } from 'node:sqlite';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

import { HYPER_BINDING_NAME, HYPER_DISPATCH_GLOBAL } from '../sidecars/hyper/protocol.mjs';
import { connectCdpWebSocket, createCdpChannel } from '../sidecars/hyper/cdp-channel.mjs';
import { makeTranslationCacheKey } from '../sidecars/hyper/migrate-powertools.mjs';
import { startHyperSidecar } from '../sidecars/hyper/main.mjs';
import { createHyperKernel } from '../renderer/bootstrap.js';
import { createHostBridge } from '../renderer/host-bridge.js';
import { buildSidebarBeamCss, createCompositorFx } from '../renderer/compositor-fx.js';
import { applyNonInvasiveStageFold, applySingleTildeFixToRoot, createTurnOverlay } from '../renderer/turn-overlay.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const HYPER_ROOT = resolve(HERE, '..');
const SANDBOX_DIR = join(HYPER_ROOT, `.test-perfgate-${process.pid}`);

const PERF_SUMMARY = {
  kernelBytes: 0,
  safeMarkdownBytes: 0,
  stormAvgCallbackMs: 0,
  stormMaxCallbackMs: 0,
  e2eRoundTripRpcCount: 0,
  sidecarRssMb: 0
};

// --- Minimal Protobuf Helpers for Realistic Integration Conversation Fixture ---
function pbVarint(num) {
  let v = BigInt(num);
  if (v < 0n) v = BigInt.asUintN(64, v);
  const out = [];
  while (v >= 0x80n) {
    out.push(Number((v & 0x7fn) | 0x80n));
    v >>= 7n;
  }
  out.push(Number(v));
  return Buffer.from(out);
}

function pbTag(fieldNo, wireType) {
  return pbVarint((fieldNo << 3) | wireType);
}

function pbVarintField(fieldNo, num) {
  return Buffer.concat([pbTag(fieldNo, 0), pbVarint(num)]);
}

function pbBytesField(fieldNo, buf) {
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(String(buf), 'utf8');
  return Buffer.concat([pbTag(fieldNo, 2), pbVarint(b.byteLength), b]);
}

function pbTimestamp(ms) {
  const sec = Math.floor(ms / 1000);
  const nanos = Math.round((ms % 1000) * 1e6);
  return Buffer.concat([pbVarintField(1, sec), pbVarintField(2, nanos)]);
}

function seedIntegrationConversation(appDir, conversationId) {
  const dbPath = join(appDir, 'conversations', `${conversationId}.db`);
  mkdirSync(dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE steps (
      idx INTEGER PRIMARY KEY,
      step_type INTEGER,
      status INTEGER,
      metadata BLOB,
      step_payload BLOB
    );
    CREATE TABLE gen_metadata (
      idx INTEGER PRIMARY KEY,
      data BLOB
    );
    CREATE TABLE trajectory_metadata_blob (
      id TEXT PRIMARY KEY,
      data BLOB
    );
  `);

  const nowMs = Date.now() - 5000;
  const step0Meta = pbBytesField(1, pbTimestamp(nowMs));
  const step1Meta = Buffer.concat([
    pbBytesField(1, pbTimestamp(nowMs + 50)),
    pbBytesField(6, pbTimestamp(nowMs + 250)),
    pbBytesField(7, pbTimestamp(nowMs + 1250)),
    pbBytesField(8, pbTimestamp(nowMs + 1260))
  ]);

  db.prepare('INSERT INTO steps (idx, step_type, status, metadata) VALUES (0, 14, 3, ?)').run(step0Meta);
  db.prepare('INSERT INTO steps (idx, step_type, status, metadata) VALUES (1, 15, 3, ?)').run(step1Meta);

  const usage = Buffer.concat([
    pbVarintField(2, 8000),
    pbVarintField(3, 1200),
    pbVarintField(5, 32000),
    pbVarintField(9, 300)
  ]);
  const ctxMeta = pbBytesField(10, Buffer.concat([pbVarintField(1, 41200), pbVarintField(4, 200000)]));
  const chat = Buffer.concat([
    pbVarintField(3, 1532),
    pbBytesField(4, usage),
    pbBytesField(9, ctxMeta),
    pbBytesField(11, pbTimestamp(200)),
    pbBytesField(12, pbTimestamp(1000)),
    pbBytesField(21, 'Gemini Neon (High)')
  ]);
  const gen = Buffer.concat([
    pbBytesField(1, chat),
    pbBytesField(2, pbVarint(1)),
    pbBytesField(4, 'exec-stage3-1')
  ]);

  db.prepare('INSERT INTO gen_metadata (idx, data) VALUES (0, ?)').run(gen);
  db.prepare('INSERT INTO trajectory_metadata_blob (id, data) VALUES (?, ?)').run(
    'main',
    pbBytesField(1, pbBytesField(1, 'file:///d:/workspace/agy-hyper'))
  );
  db.close();

  const brainDir = join(appDir, 'brain', conversationId);
  const logsDir = join(brainDir, '.system_generated', 'logs');
  mkdirSync(logsDir, { recursive: true });
  writeFileSync(
    join(brainDir, 'task.md'),
    ['# Stage 3 Integration', '- [x] Static WebUI assets', '- [x] Unified 15-gate suite'].join('\n'),
    'utf8'
  );
  writeFileSync(
    join(logsDir, 'transcript.jsonl'),
    [
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', created_at: new Date(nowMs).toISOString(), content: 'Run Stage 3 unified perf gate' }),
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        created_at: new Date(nowMs + 50).toISOString(),
        model: 'Gemini Neon (High)',
        input_tokens: 8000,
        cache_read_tokens: 32000,
        output_tokens: 1200,
        tool_calls: [{ name: 'default_api:update_focus', args: { focus: 'Running unified 15-gate checks' } }],
        content: 'All 15 gates verified.'
      })
    ].join('\n') + '\n',
    'utf8'
  );
}

function rawWireRequest(port, method, rawPath, headers = {}) {
  return new Promise((resolvePromise, rejectPromise) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: rawPath, headers }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        resolvePromise({
          statusCode: res.statusCode,
          headers: res.headers,
          body: Buffer.concat(chunks).toString('utf8')
        });
      });
    });
    req.on('error', rejectPromise);
    req.end();
  });
}

function collectRepoFiles(dir, out = []) {
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    if (ent.name.startsWith('.test-')) continue;
    const full = join(dir, ent.name);
    if (ent.isDirectory()) collectRepoFiles(full, out);
    else if (ent.isFile()) out.push(full);
  }
  return out;
}

// --- Selector-Aware Mock DOM with Strict React NotFoundError Enforcer ---
class StrictTextNode {
  constructor(text = '') {
    this.nodeType = 3;
    this.nodeValue = String(text);
    this.parentElement = null;
  }
  get textContent() { return this.nodeValue; }
  set textContent(v) { this.nodeValue = String(v ?? ''); }
  get isConnected() { return Boolean(this.parentElement?.isConnected); }
  remove() {
    if (this.parentElement) this.parentElement.removeChild(this);
  }
}

function matchesSimpleCompound(el, rawCompound) {
  if (!el || el.nodeType !== 1) return false;
  let rem = rawCompound.trim();
  if (!rem) return false;

  const attrRe = /\[([A-Za-z0-9_:-]+)(?:(\^=|\*=|=)"([^"]*)"|(\^=|\*=|=)'([^']*)'|=([^\]]+))?\]/g;
  let m;
  while ((m = attrRe.exec(rawCompound)) !== null) {
    const name = m[1];
    const op = m[2] || m[4] || (m[6] !== undefined ? '=' : '');
    const exp = m[3] ?? m[5] ?? m[6] ?? '';
    if (!op) {
      if (!el.hasAttribute(name)) return false;
    } else {
      const val = el.getAttribute(name);
      if (val === null) return false;
      if (op === '=' && val !== exp) return false;
      if (op === '^=' && !val.startsWith(exp)) return false;
      if (op === '*=' && !val.includes(exp)) return false;
    }
  }
  rem = rem.replace(attrRe, '');

  const idMatch = /#([A-Za-z0-9_-]+)/.exec(rem);
  if (idMatch) {
    if (el.id !== idMatch[1]) return false;
    rem = rem.replace(idMatch[0], '');
  }

  const classRe = /\.([A-Za-z0-9_/-]+)/g;
  const classes = new Set(String(el.className || '').split(/\s+/).filter(Boolean));
  let cm;
  while ((cm = classRe.exec(rem)) !== null) {
    if (!classes.has(cm[1])) return false;
  }
  rem = rem.replace(classRe, '').trim();

  if (rem && rem !== '*') {
    if (el.tagName.toLowerCase() !== rem.toLowerCase()) return false;
  }
  return true;
}

function matchesSelectorAny(el, selectorList) {
  if (!el || el.nodeType !== 1 || !selectorList) return false;
  const selectors = [];
  let cur = '';
  let depth = 0;
  for (let i = 0; i < selectorList.length; i++) {
    const ch = selectorList[i];
    if (ch === '[') depth++;
    else if (ch === ']') depth = Math.max(0, depth - 1);
    if (ch === ',' && depth === 0) {
      if (cur.trim()) selectors.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  if (cur.trim()) selectors.push(cur.trim());

  return selectors.some(sel => {
    const parts = [];
    let part = '';
    let b = 0;
    for (let i = 0; i < sel.length; i++) {
      const ch = sel[i];
      if (ch === '[') b++;
      else if (ch === ']') b = Math.max(0, b - 1);
      if (!b && /\s/.test(ch)) {
        if (part.trim()) { parts.push(part.trim()); part = ''; }
      } else {
        part += ch;
      }
    }
    if (part.trim()) parts.push(part.trim());
    if (!matchesSimpleCompound(el, parts[parts.length - 1])) return false;
    let anc = el.parentElement;
    for (let idx = parts.length - 2; idx >= 0; idx--) {
      while (anc && !matchesSimpleCompound(anc, parts[idx])) anc = anc.parentElement;
      if (!anc) return false;
      anc = anc.parentElement;
    }
    return true;
  });
}

class StrictMockElement {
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
    this._connectedRoot = false;
    this.style = {
      _props: new Map(),
      _raw: '',
      display: '',
      inset: '',
      background: '',
      color: '',
      fontWeight: '',
      width: '',
      left: '',
      top: '',
      get cssText() { return this._raw; },
      set cssText(v) { this._raw = String(v || ''); },
      setProperty(k, v) { this._props.set(k, String(v)); },
      getPropertyValue(k) { return this._props.get(k) || ''; },
      removeProperty(k) { this._props.delete(k); }
    };
  }

  get isConnected() {
    if (this._connectedRoot) return true;
    return Boolean(this.parentElement?.isConnected);
  }

  get children() {
    return this.childNodes.filter(c => c.nodeType === 1);
  }

  get firstChild() { return this.childNodes[0] || null; }
  get firstElementChild() { return this.children[0] || null; }
  get nextSibling() {
    if (!this.parentElement) return null;
    const i = this.parentElement.childNodes.indexOf(this);
    return i >= 0 ? (this.parentElement.childNodes[i + 1] || null) : null;
  }

  get id() { return this.attributes.get('id') || ''; }
  set id(v) {
    if (!v) this.attributes.delete('id');
    else this.attributes.set('id', String(v));
  }

  get className() { return this.attributes.get('class') || ''; }
  set className(v) {
    if (!v) this.attributes.delete('class');
    else this.attributes.set('class', String(v));
  }

  get textContent() {
    return this.childNodes.map(c => c.textContent).join('');
  }
  set textContent(v) {
    for (const c of this.childNodes) c.parentElement = null;
    this.childNodes = [];
    const s = String(v ?? '');
    if (s) {
      const t = new StrictTextNode(s);
      t.parentElement = this;
      this.childNodes.push(t);
    }
  }

  setAttribute(name, value) {
    const k = String(name);
    const v = String(value);
    this.attributes.set(k, v);
    if (k.startsWith('data-')) {
      const camel = k.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
      this.dataset[camel] = v;
    }
  }
  getAttribute(name) {
    return this.attributes.has(String(name)) ? this.attributes.get(String(name)) : null;
  }
  hasAttribute(name) {
    return this.attributes.has(String(name));
  }
  removeAttribute(name) {
    const k = String(name);
    this.attributes.delete(k);
    if (k.startsWith('data-')) {
      const camel = k.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
      delete this.dataset[camel];
    }
  }

  appendChild(child) {
    if (!child) return child;
    if (child.parentElement) child.parentElement.removeChild(child);
    child.parentElement = this;
    this.childNodes.push(child);
    return child;
  }

  insertBefore(newNode, refNode) {
    if (!newNode) return newNode;
    if (newNode.parentElement) newNode.parentElement.removeChild(newNode);
    newNode.parentElement = this;
    if (!refNode) {
      this.childNodes.push(newNode);
      return newNode;
    }
    const idx = this.childNodes.indexOf(refNode);
    if (idx === -1) {
      // Exact browser DOM contract: insertBefore throws NotFoundError if refNode is not a child of this!
      const err = new Error('NotFoundError: Failed to execute insertBefore on Node');
      err.name = 'NotFoundError';
      throw err;
    }
    this.childNodes.splice(idx, 0, newNode);
    return newNode;
  }

  // Exact browser DOM / React Fiber unmount contract: throws NotFoundError if child was reparented away!
  removeChild(child) {
    const idx = this.childNodes.indexOf(child);
    if (idx === -1) {
      const err = new Error('NotFoundError: Failed to execute removeChild on Node: The node to be removed is not a child of this node.');
      err.name = 'NotFoundError';
      throw err;
    }
    this.childNodes.splice(idx, 1);
    child.parentElement = null;
    return child;
  }

  remove() {
    if (this.parentElement) this.parentElement.removeChild(this);
  }

  contains(other) {
    for (let cur = other; cur; cur = cur.parentElement) {
      if (cur === this) return true;
    }
    return false;
  }

  matches(sel) { return matchesSelectorAny(this, sel); }
  closest(sel) {
    for (let cur = this; cur && cur.nodeType === 1; cur = cur.parentElement) {
      if (matchesSelectorAny(cur, sel)) return cur;
    }
    return null;
  }
  querySelectorAll(sel) {
    const out = [];
    const walk = n => {
      for (const c of n.children) {
        if (matchesSelectorAny(c, sel)) out.push(c);
        walk(c);
      }
    };
    walk(this);
    return out;
  }
  querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }

  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type).add(fn);
  }
  removeEventListener(type, fn) {
    this.listeners.get(type)?.delete(fn);
  }
  dispatchEvent(ev) {
    ev.target = ev.target || this;
    for (const fn of [...(this.listeners.get(ev.type) || [])]) fn(ev);
    return true;
  }
  getBoundingClientRect() {
    return { left: 20, top: 20, right: 420, bottom: 100, width: 400, height: 80 };
  }
}

function createStrictMockDom({ pathname = '/c/conv-storm-1' } = {}) {
  let focused = true;
  const docListeners = new Map();
  const winListeners = new Map();
  let activeRafCount = 0;
  let rafSeq = 0;
  const rafQueue = new Map();

  const doc = {
    title: 'Antigravity',
    hidden: false,
    hasFocus: () => focused,
    setFocused(val) { focused = Boolean(val); },
    createElement(tag) { return new StrictMockElement(tag, doc); },
    createElementNS(_ns, tag) { return new StrictMockElement(tag, doc); },
    createTextNode(t) { return new StrictTextNode(t); },
    getElementById(id) { return doc.documentElement.querySelector(`#${id}`); },
    querySelector(sel) { return doc.documentElement.querySelector(sel); },
    querySelectorAll(sel) { return doc.documentElement.querySelectorAll(sel); },
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, new Set());
      docListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      docListeners.get(type)?.delete(fn);
    },
    emit(type, ev = {}) {
      for (const fn of [...(docListeners.get(type) || [])]) fn({ type, ...ev });
    }
  };

  doc.documentElement = new StrictMockElement('html', doc);
  doc.documentElement._connectedRoot = true;
  doc.head = new StrictMockElement('head', doc);
  doc.body = new StrictMockElement('body', doc);
  doc.documentElement.appendChild(doc.head);
  doc.documentElement.appendChild(doc.body);

  const win = {
    innerWidth: 1440,
    innerHeight: 900,
    document: doc,
    location: { origin: 'http://127.0.0.1:53210', pathname, assign(p) { this.pathname = p; } },
    navigator: { userAgent: 'Antigravity/2.43.1', clipboard: { writeText: async () => {} } },
    get activeRafCount() { return activeRafCount; },
    requestAnimationFrame(cb) {
      const id = ++rafSeq;
      activeRafCount++;
      const t = setTimeout(() => {
        if (!rafQueue.has(id)) return;
        rafQueue.delete(id);
        activeRafCount = Math.max(0, activeRafCount - 1);
        cb(performance.now());
      }, 4);
      t.unref?.();
      rafQueue.set(id, t);
      return id;
    },
    cancelAnimationFrame(id) {
      const t = rafQueue.get(id);
      if (t) {
        clearTimeout(t);
        rafQueue.delete(id);
        activeRafCount = Math.max(0, activeRafCount - 1);
      }
    },
    flushAnimationFramesNow() {
      const entries = [...rafQueue.entries()];
      rafQueue.clear();
      activeRafCount = 0;
      const ts = performance.now();
      for (const [, timer] of entries) clearTimeout(timer);
      // Note: timers cleared; callbacks invoked synchronously if needed
      void ts;
    },
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, new Set());
      winListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      winListeners.get(type)?.delete(fn);
    },
    emit(type, ev = {}) {
      for (const fn of [...(winListeners.get(type) || [])]) fn({ type, ...ev });
    }
  };

  return { doc, win };
}

describe('agy-hyper Unified 15-Gate End-to-End Integration & Performance Verification', () => {
  before(() => {
    rmSync(SANDBOX_DIR, { recursive: true, force: true });
    mkdirSync(SANDBOX_DIR, { recursive: true });
  });

  after(() => {
    rmSync(SANDBOX_DIR, { recursive: true, force: true });
    console.log('\n[Stage 3 Unified Perf-Gate Telemetry]', JSON.stringify(PERF_SUMMARY, null, 2));
  });

  it('Gate 1: Zero V8 pause domain calls & Zero extra React roots across ALL repo code/bundles + live CDP runtime guard', async () => {
    const allFiles = collectRepoFiles(HYPER_ROOT);
    const scanTargets = allFiles.filter(f => {
      const norm = f.replace(/\\/g, '/');
      if (norm.includes('/tests/')) return false;
      if (norm.endsWith('/renderer/build.mjs')) return false;
      return /\.(?:js|mjs|html|css)$/i.test(norm);
    });

    assert.ok(scanTargets.length >= 28, `Expected >= 28 production source/bundle files, got ${scanTargets.length}`);

    const dbgPrefixRe = new RegExp(`\\b${['Debug', 'ger'].join('')}\\s*\\.\\s*[A-Za-z_$]`);
    const createRootRe = new RegExp(`(?:ReactDOM\\s*\\.\\s*|\\.\\s*)${['create', 'Root'].join('')}\\s*\\(`);

    for (const file of scanTargets) {
      const content = readFileSync(file, 'utf8');
      assert.equal(dbgPrefixRe.test(content), false, `Forbidden CDP pause domain found in ${file}`);
      assert.equal(createRootRe.test(content), false, `Forbidden React root creation found in ${file}`);
    }

    // Live CDP spy: verify connectCdpWebSocket actively rejects any forbidden pause domain call at runtime
    class FakeWs {
      constructor() {
        this.readyState = 1;
        this._listeners = new Map();
        queueMicrotask(() => {
          for (const fn of this._listeners.get('open') || []) fn({});
        });
      }
      addEventListener(type, fn) {
        if (!this._listeners.has(type)) this._listeners.set(type, []);
        this._listeners.get(type).push(fn);
      }
      send() {}
      close() { this.readyState = 3; }
    }

    const liveClient = await connectCdpWebSocket('ws://127.0.0.1:9999/devtools/page/1', {
      WebSocketImpl: FakeWs
    });
    try {
      const forbiddenMethod = `${['Debug', 'ger'].join('')}.${['en', 'able'].join('')}`;
      await assert.rejects(
        () => liveClient.send(forbiddenMethod),
        /Forbidden CDP domain call blocked/
      );
    } finally {
      liveClient.close();
    }
  });

  it('Gate 2: Zero 3rd-party npm dependencies, <=45KB kernel & <3KB Markdown budgets, zero-blur CSS, and CDP IIFE bootstrap wrapper', () => {
    assert.equal(existsSync(join(HYPER_ROOT, 'package.json')), false, 'Zero external npm package.json dependencies');
    assert.equal(existsSync(join(HYPER_ROOT, 'node_modules')), false, 'Zero node_modules directory');

    const codeFiles = collectRepoFiles(HYPER_ROOT).filter(f => /\.(?:js|mjs)$/i.test(f));
    const importRe = /(?:\bfrom\s+|\bimport\s*\(\s*|\brequire\s*\(\s*)['"]([^'"]+)['"]/g;
    for (const file of codeFiles) {
      const src = readFileSync(file, 'utf8');
      for (const m of src.matchAll(importRe)) {
        const spec = m[1];
        const valid = spec.startsWith('node:') || spec.startsWith('./') || spec.startsWith('../') || spec.startsWith('file:');
        assert.equal(valid, true, `Third-party import "${spec}" detected in ${file}`);
      }
    }

    const manifestPath = join(HYPER_ROOT, 'renderer', 'dist', 'manifest.json');
    const kernelPath = join(HYPER_ROOT, 'renderer', 'dist', 'kernel.min.js');
    const bootstrapMinPath = join(HYPER_ROOT, 'renderer', 'dist', 'bootstrap.min.js');

    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    const actualKernelBytes = statSync(kernelPath).size;
    const actualBundleBytes = statSync(bootstrapMinPath).size;
    PERF_SUMMARY.kernelBytes = actualKernelBytes;
    PERF_SUMMARY.deliveredBundleBytes = actualBundleBytes;
    PERF_SUMMARY.safeMarkdownBytes = manifest.safeMarkdownRendererBytes;

    assert.equal(actualKernelBytes, manifest.coreKernel.bytes);
    assert.equal(manifest.identifierMangling, false, 'Custom identifier mangling must stay disabled to preserve shorthand property semantics');
    assert.ok(actualKernelBytes <= manifest.coreKernel.maxBudgetBytes, `Core kernel (${actualKernelBytes} B) exceeded unmangled budget (${manifest.coreKernel.maxBudgetBytes} B)`);
    assert.ok(actualBundleBytes <= manifest.productionBundle.maxBudgetBytes, `Delivered bootstrap.min.js (${actualBundleBytes} B) exceeded unmangled budget (${manifest.productionBundle.maxBudgetBytes} B)`);
    assert.ok(manifest.safeMarkdownRendererBytes < 3072, `Safe Markdown renderer (${manifest.safeMarkdownRendererBytes} B) exceeded 3,072 B budget`);

    // Zero blur / mask-composite / hue-rotate in #7 sidebar beam & WebUI styles.css
    const sbCss = buildSidebarBeamCss();
    assert.equal(/blur\s*\(|backdrop-filter|mask-composite|hue-rotate/i.test(sbCss), false);
    const webuiCss = readFileSync(join(HYPER_ROOT, 'sidecars', 'hyper', 'webui', 'styles.css'), 'utf8');
    assert.equal(/blur\s*\(|backdrop-filter/i.test(webuiCss), false);

    // Execute real bootstrap.min.js wrapped identically to cdp-channel.mjs buildWrappedBootstrap()
    const rawBootstrapMin = readFileSync(bootstrapMinPath, 'utf8');
    const expectedOrigin = 'http://127.0.0.1:53210';
    const wrappedExpression = `(() => {
      if (location.origin !== ${JSON.stringify(expectedOrigin)} || window !== window.top) return false;
      if (globalThis.__agyHyperBootHash === "stage3-hash") return true;
      globalThis.__agyHyperBootHash = "stage3-hash";
      ${rawBootstrapMin};
      return true;
    })()`;

    const { doc, win } = createStrictMockDom();
    const vmCtx = {
      console,
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
      queueMicrotask,
      URL,
      AbortController,
      document: doc,
      location: win.location,
      navigator: win.navigator,
      [HYPER_BINDING_NAME]: () => {}
    };
    vmCtx.window = vmCtx;
    vmCtx.top = vmCtx;
    vmCtx.globalThis = vmCtx;

    const evalOut = vm.runInNewContext(wrappedExpression, vmCtx, { filename: 'cdp-wrapped-bootstrap.min.js' });
    assert.equal(evalOut, true);
    assert.equal(typeof vmCtx[HYPER_DISPATCH_GLOBAL], 'function', '__agyHyperDispatch must exist synchronously after CDP injection');
    assert.ok(vmCtx.__agyHyper, '__agyHyper kernel must be live after CDP injection');
    vmCtx.__agyHyper.dispose();
  });

  it('Gate 3: Full End-to-End Renderer bootstrap.min.js <-> cdp-channel.mjs <-> main.mjs <-> Workers Round-Trip', async () => {
    const dataDir = join(SANDBOX_DIR, 'g3-hyper-data');
    const appDir = join(SANDBOX_DIR, 'g3-agy-app');
    const tempPluginDir = join(SANDBOX_DIR, 'g3-plugin');
    mkdirSync(tempPluginDir, { recursive: true });
    writeFileSync(join(tempPluginDir, 'plugin.json'), JSON.stringify({ name: 'agy-hyper', version: '1.0.0' }), 'utf8');

    const activeCid = 'conv-e2e-roundtrip-1';
    seedIntegrationConversation(appDir, activeCid);

    // Pre-seed Powertools translation cache entry so translate.request hits RO SQLite end-to-end without internet access
    const ptDir = join(appDir, 'plugin_data', 'agy-powertools');
    mkdirSync(ptDir, { recursive: true });
    const srcThinking = 'Verifying single-channel CDP round-trip between Renderer bundle and SQLite workers.';
    const expectedZh = '正在验证渲染层包与 SQLite 工作线程之间的单通道 CDP 往返通信。';
    const cacheKey = makeTranslationCacheKey({
      engine: 'free',
      model: '',
      targetLang: 'zh-CN',
      text: srcThinking,
      category: 'thinking'
    });
    writeFileSync(
      join(ptDir, 'thinking-translate-cache.json'),
      JSON.stringify({ version: 1, entries: [[cacheKey, { value: expectedZh, updatedAt: Date.now() }]] }),
      'utf8'
    );

    const origin = 'http://127.0.0.1:58888';
    let cdpEventSink = null;
    let vmSandbox = null;

    // In-memory CDP bridge connecting real cdp-channel.mjs directly to real bootstrap.min.js in node:vm!
    const inMemoryCdpClient = {
      onEvent(fn) {
        cdpEventSink = fn;
        return () => { cdpEventSink = null; };
      },
      async send(method, params = {}) {
        if (method === 'Page.getFrameTree') {
          return { frameTree: { frame: { id: 'main-frame-e2e', url: `${origin}/c/${activeCid}` } } };
        }
        if (method === 'Runtime.enable') {
          cdpEventSink?.({
            method: 'Runtime.executionContextCreated',
            params: {
              context: {
                id: 77,
                origin,
                auxData: { isDefault: true, frameId: 'main-frame-e2e' }
              }
            }
          });
          return {};
        }
        if (method === 'Runtime.evaluate') {
          const expr = String(params.expression || '');
          if (expr.includes(HYPER_DISPATCH_GLOBAL) && params.returnByValue === false) {
            return {
              result: typeof vmSandbox?.[HYPER_DISPATCH_GLOBAL] === 'function'
                ? { objectId: 'vm-dispatch-fn-77' }
                : { value: null }
            };
          }
          if (vmSandbox) {
            const val = vm.runInNewContext(expr, vmSandbox);
            return { result: { value: val } };
          }
          return { result: { value: true } };
        }
        if (method === 'Runtime.callFunctionOn') {
          if (params.objectId === 'vm-dispatch-fn-77' && typeof vmSandbox?.[HYPER_DISPATCH_GLOBAL] === 'function') {
            const packet = params.arguments?.[0]?.value;
            const res = vmSandbox[HYPER_DISPATCH_GLOBAL](packet);
            return { result: { value: res } };
          }
        }
        return {};
      },
      close() {}
    };

    const { doc, win } = createStrictMockDom({ pathname: `/c/${activeCid}` });
    win.location.origin = origin;

    vmSandbox = {
      console,
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
      queueMicrotask,
      URL,
      AbortController,
      document: doc,
      location: win.location,
      navigator: win.navigator,
      [HYPER_BINDING_NAME]: rawPayload => {
        // Real upstream Runtime.bindingCalled event into cdp-channel.mjs!
        cdpEventSink?.({
          method: 'Runtime.bindingCalled',
          params: {
            name: HYPER_BINDING_NAME,
            executionContextId: 77,
            payload: String(rawPayload)
          }
        });
      }
    };
    vmSandbox.window = vmSandbox;
    vmSandbox.top = vmSandbox;
    vmSandbox.globalThis = vmSandbox;

    const sidecar = await startHyperSidecar({
      port: 0,
      token: 'stage3-e2e-token',
      dataDir,
      appDataDir: appDir,
      pluginDir: tempPluginDir,
      autoMigratePowertools: true,
      enableCdpPolling: false,
      cdpOptions: {
        bindEphemeralHttp: true,
        connectWebSocket: async () => inMemoryCdpClient
      }
    });

    try {
      // Attach target -> cdp-channel reads main.mjs's renderer/dist/bootstrap.min.js and injects it into vmSandbox!
      await sidecar.cdpChannel.attachTarget({
        id: 'target-e2e-chat',
        type: 'page',
        title: 'Antigravity',
        url: `${origin}/c/${activeCid}`,
        webSocketDebuggerUrl: `ws://127.0.0.1:58888/devtools/page/target-e2e-chat`
      });

      const kernel = vmSandbox.__agyHyper;
      assert.ok(kernel, 'cdp-channel must inject real bootstrap.min.js into VM context');

      const pushedEvents = [];
      kernel.bus.on('*', (ev, data) => {
        pushedEvents.push({ ev, data });
      });

      // 1. settings.get + settings.set round-trip
      const initialCfg = await kernel.rpc('settings.get', {});
      assert.equal(initialCfg.customFont, 'Maple Mono Normal NF CN');
      PERF_SUMMARY.e2eRoundTripRpcCount++;

      const updatedCfg = await kernel.updateSettings({ customFont: 'Iosevka Term', userBubbleStrength: 30 });
      assert.equal(updatedCfg.customFont, 'Iosevka Term');
      assert.equal(kernel.settings.userBubbleStrength, 30);
      PERF_SUMMARY.e2eRoundTripRpcCount++;

      // 2. metrics.conversation & progress.get + verify /api/status tracks activeConversationId
      const convMetrics = await kernel.rpc('metrics.conversation', { conversationId: activeCid });
      assert.equal(convMetrics.ok, true);
      assert.equal(convMetrics.telemetry.totalTokens, 41_200);
      PERF_SUMMARY.e2eRoundTripRpcCount++;

      const prog = await kernel.rpc('progress.get', { conversationId: activeCid });
      assert.equal(prog.ok, true);
      assert.equal(prog.focus, 'Running unified 15-gate checks');
      assert.equal(prog.completedTasks, 2);
      PERF_SUMMARY.e2eRoundTripRpcCount++;

      const statusHttp = await fetch(`${sidecar.webOrigin}/api/status`, {
        headers: { 'X-Sidecar-Token': 'stage3-e2e-token' }
      });
      const statusJson = await statusHttp.json();
      assert.equal(statusJson.activeConversationId, activeCid, 'GET /api/status must track live activeConversationId from CDP');

      // 3. metrics.dashboard OLAP round-trip
      const dash = await kernel.rpc('metrics.dashboard', { range: '7d', includeCliUsage: true });
      assert.equal(dash.ok, true);
      assert.ok(dash.summary.totalTokens >= 41_200);
      PERF_SUMMARY.e2eRoundTripRpcCount++;

      // 4. translate.request hitting migrated RO SQLite cache + 16ms coalesced push events
      const trRes = await kernel.rpc('translate.request', {
        reqId: 'e2e-tr-1',
        conversationId: activeCid,
        text: srcThinking,
        targetLang: 'zh-CN'
      });
      assert.equal(trRes.ok, true);
      assert.equal(trRes.cached, true);
      assert.equal(trRes.text, expectedZh);
      PERF_SUMMARY.e2eRoundTripRpcCount++;

      // 5. autoAllow.audit + health.ping
      const auditRes = await kernel.rpc('autoAllow.audit', {
        conversationId: activeCid,
        stepIdentity: 'step-42-cmd',
        actionKind: 'run_command',
        summary: 'ls'
      });
      assert.equal(auditRes.ok, true);
      assert.equal(auditRes.inserted, true);
      PERF_SUMMARY.e2eRoundTripRpcCount++;

      const pong = await kernel.rpc('health.ping', {});
      assert.equal(pong.ok, true);
      PERF_SUMMARY.e2eRoundTripRpcCount++;

      // Allow 16ms downstream coalescing window to flush push packets
      await new Promise(r => setTimeout(r, 35));
      assert.ok(pushedEvents.some(e => e.ev === 'translate:done' && e.data?.text === expectedZh));
      assert.ok(pushedEvents.some(e => e.ev === 'health:pong'));

      kernel.dispose();
    } finally {
      await sidecar.stop();
    }
  });

  it('Gate 4: 60 Hz Streaming Storm (<0.5ms avg callback), Unfocused Animation Suspension (#6/#7), and React Unmount Zero NotFoundError', async () => {
    const { doc, win } = createStrictMockDom({ pathname: '/c/conv-storm-1' });

    // Build realistic host React DOM tree (retaining React's exact parent->child ownership pointers!)
    const rootEl = doc.createElement('div');
    rootEl.id = 'root';
    doc.body.appendChild(rootEl);

    const sidebarRow = doc.createElement('a');
    sidebarRow.className = 'agy-sidebar-row';
    sidebarRow.setAttribute('href', '/c/conv-storm-1');
    rootEl.appendChild(sidebarRow);

    const convView = doc.createElement('div');
    convView.setAttribute('data-testid', 'conversation-view');
    rootEl.appendChild(convView);

    // User message step (#2, #19)
    const userStep = doc.createElement('div');
    userStep.setAttribute('data-testid', 'user-input-step');
    const userBubble = doc.createElement('div');
    userBubble.setAttribute('data-testid', 'user-message-bubble');
    userBubble.textContent = 'Refactor streaming pipeline';
    const userActions = doc.createElement('div');
    userActions.setAttribute('data-testid', 'user-message-actions');
    userStep.appendChild(userBubble);
    userStep.appendChild(userActions);
    convView.appendChild(userStep);

    // Assistant response step (#3 stage fold, #5 single wavy tilde, #15 Worked for timing)
    const agentResp = doc.createElement('div');
    agentResp.setAttribute('data-testid', 'agent-response');
    const stagePara = doc.createElement('p');
    stagePara.textContent = 'Inspecting streaming state before applying batch fix.';
    const toolBlock = doc.createElement('div');
    toolBlock.setAttribute('data-testid', 'tool-call-card');
    toolBlock.textContent = 'read_file';
    const mdRoot = doc.createElement('div');
    mdRoot.setAttribute('data-markdown-root', 'true');
    const finalPara = doc.createElement('p');
    finalPara.textContent = 'Approx ';
    const tildeDel = doc.createElement('del');
    tildeDel.textContent = '100ms to 200ms';
    finalPara.appendChild(tildeDel);
    mdRoot.appendChild(finalPara);
    const workedSpan = doc.createElement('span');
    workedSpan.textContent = 'Worked for 4s';
    const toolbar = doc.createElement('div');
    toolbar.setAttribute('data-testid', 'cascade-system-message-toolbar');

    agentResp.appendChild(stagePara);
    agentResp.appendChild(toolBlock);
    agentResp.appendChild(mdRoot);
    agentResp.appendChild(workedSpan);
    agentResp.appendChild(toolbar);
    convView.appendChild(agentResp);

    // Host React composer container (#6, #19 — MUST NEVER be reparented!)
    const composerParent = doc.createElement('div');
    const composerCard = doc.createElement('div');
    composerCard.className = 'surface-composer-card';
    const composerInput = doc.createElement('div');
    composerInput.setAttribute('data-testid', 'agent-input-box');
    composerCard.appendChild(composerInput);
    composerParent.appendChild(composerCard);
    rootEl.appendChild(composerParent);

    // Mock Redux store exposed on #root React container fiber
    const storeListeners = new Set();
    let reduxState = {
      agentState: {
        states: {
          'conv-storm-1': { status: 2, isThinking: true, steps: [{ stepIndex: 1 }] }
        }
      },
      trajectorySummaries: {
        summaries: {
          'conv-storm-1': { status: 2, title: 'Storm Session' }
        }
      },
      userStatus: {}
    };
    const mockStore = {
      getState: () => reduxState,
      subscribe(fn) {
        storeListeners.add(fn);
        return () => storeListeners.delete(fn);
      }
    };
    rootEl.__reactContainer$storm = {
      memoizedState: { element: { props: { store: mockStore } } }
    };

    const kernel = createHyperKernel({
      globalObj: {
        [HYPER_BINDING_NAME]: () => {}
      },
      win,
      doc
    });
    kernel.registerModule('hostBridge', k => createHostBridge(k, { win, doc }), { eager: true });
    kernel.registerModule('compositorFx', k => createCompositorFx(k, { win, doc }));
    kernel.registerModule('turnOverlay', k => createTurnOverlay(k, { win, doc }));
    kernel.syncModules();

    // 4.1 Drive 60 Hz Redux streaming storm (60 dispatches) + 20 DOM markdown tilde updates
    const callbackDurations = [];
    for (let tick = 1; tick <= 60; tick++) {
      // Mutate Redux state pointers as during active token streaming
      reduxState = {
        ...reduxState,
        agentState: {
          states: {
            'conv-storm-1': {
              status: 2,
              isThinking: tick < 30,
              steps: [{ stepIndex: 1, tokenCount: tick * 12 }]
            }
          }
        }
      };

      const t0 = performance.now();
      for (const listener of storeListeners) listener();
      if (tick % 3 === 0) {
        const rawMd = `Approx ~${tick * 10}ms~ latency vs ~~legacy ${tick * 50}ms~~`;
        mdRoot.setAttribute('data-markdown-source', rawMd);
        tildeDel.textContent = `${tick * 10}ms`;
        applySingleTildeFixToRoot(mdRoot, { enabled: true });
      }
      callbackDurations.push(performance.now() - t0);
    }

    const avgMs = callbackDurations.reduce((a, b) => a + b, 0) / callbackDurations.length;
    const maxMs = Math.max(...callbackDurations);
    PERF_SUMMARY.stormAvgCallbackMs = Number(avgMs.toFixed(4));
    PERF_SUMMARY.stormMaxCallbackMs = Number(maxMs.toFixed(4));

    assert.ok(avgMs < 0.5, `60 Hz storm avg synchronous callback (${avgMs.toFixed(3)} ms) must be < 0.5 ms`);
    assert.equal(tildeDel.getAttribute('data-ah-single-tilde'), '1', 'Single tilde span must stay accurately tagged during streaming');

    // 4.2 Unfocused / hidden animation pause (#6 composer beam & #7 sidebar beam)
    const beamEl = composerCard.querySelector('[data-testid="ah-composer-working-beam"]');
    assert.ok(beamEl, '#6 composer working beam must mount inside .surface-composer-card');

    // Simulate window losing focus
    doc.setFocused(false);
    win.emit('blur');
    assert.equal(doc.documentElement.getAttribute('data-ah-motion-paused'), 'true', 'Unfocused window must pause all #7 CSS beams');
    assert.equal(beamEl.getAttribute('data-paused'), 'true', 'Unfocused window must pause #6 composer beam');

    // Simulate tab hidden even if focused
    doc.setFocused(true);
    doc.hidden = true;
    doc.emit('visibilitychange');
    assert.equal(doc.documentElement.getAttribute('data-ah-motion-paused'), 'true', 'Hidden document must keep motion paused');
    assert.equal(beamEl.getAttribute('data-paused'), 'true');
    assert.equal(win.activeRafCount, 0, 'Zero background rAF loops may spin while hidden/unfocused');

    // Restore focus & visibility
    doc.hidden = false;
    doc.emit('visibilitychange');
    win.emit('focus');
    assert.equal(doc.documentElement.hasAttribute('data-ah-motion-paused'), false);

    // 4.3 React Re-Render & Unmount Zero NotFoundError across #3, #5, #6, #15, #19
    applyNonInvasiveStageFold(agentResp, {
      enabled: true,
      isRunning: false,
      isAutoSubmitted: false,
      doc,
      uiText: kernel.uiText
    });

    // Click #19 edit button if rendered to ensure non-invasive edit never steals composerCard from composerParent
    const editBtn = userActions.querySelector('[data-testid="ah-edit-message-btn"]');
    assert.ok(editBtn, '#19 edit button must mount in user-message-actions');
    editBtn.dispatchEvent({ type: 'click', stopPropagation() {} });
    assert.equal(
      composerCard.parentElement,
      composerParent,
      '#19 messageEdit MUST NEVER reparent host React composerCard out of composerParent'
    );

    // Now simulate React Fiber unmounting every original child from its original React parent!
    // StrictMockElement.removeChild throws NotFoundError if ANY node was reparented by our plugin!
    assert.doesNotThrow(() => {
      agentResp.removeChild(stagePara);
      agentResp.removeChild(toolBlock);
      finalPara.removeChild(tildeDel);
      mdRoot.removeChild(finalPara);
      agentResp.removeChild(mdRoot);
      agentResp.removeChild(workedSpan);
      agentResp.removeChild(toolbar);
      convView.removeChild(agentResp);

      userStep.removeChild(userBubble);
      userStep.removeChild(userActions);
      convView.removeChild(userStep);

      composerParent.removeChild(composerCard);
      rootEl.removeChild(sidebarRow);
      rootEl.removeChild(convView);
      rootEl.removeChild(composerParent);
    }, 'React unmount of plugin-decorated nodes must produce ZERO NotFoundError exceptions');

    kernel.dispose();
  });

  it('Gate 5: Full Sidecar Startup, Static WebUI Assets (/styles.css, /app.js), RSS Memory Budget & Clean Teardown', async () => {
    const dataDir = join(SANDBOX_DIR, 'g5-hyper-data');
    const appDir = join(SANDBOX_DIR, 'g5-agy-app');
    const tempPluginDir = join(SANDBOX_DIR, 'g5-plugin');
    mkdirSync(tempPluginDir, { recursive: true });
    writeFileSync(join(tempPluginDir, 'plugin.json'), JSON.stringify({ name: 'agy-hyper', version: '1.0.0' }), 'utf8');

    seedIntegrationConversation(appDir, 'conv-stage3-live');

    const token = 'stage3-gate5-secret-token';
    const sidecar = await startHyperSidecar({
      port: 0,
      token,
      dataDir,
      appDataDir: appDir,
      pluginDir: tempPluginDir,
      autoMigratePowertools: false,
      enableCdpPolling: false,
      cdpOptions: { bindEphemeralHttp: true }
    });

    try {
      // Unauthenticated static WebUI & SDK asset checks
      const [rootRes, preloadRes, cssRes, jsRes, headCssRes, missingStaticRes] = await Promise.all([
        fetch(`${sidecar.webOrigin}/`),
        fetch(`${sidecar.webOrigin}/preload.js`),
        fetch(`${sidecar.webOrigin}/styles.css`),
        fetch(`${sidecar.webOrigin}/app.js`),
        fetch(`${sidecar.webOrigin}/styles.css`, { method: 'HEAD' }),
        fetch(`${sidecar.webOrigin}/nonexistent-asset.js`)
      ]);

      assert.equal(rootRes.status, 200);
      assert.match(String(rootRes.headers.get('content-type')), /text\/html/i);
      assert.equal(preloadRes.status, 200);
      assert.match(String(preloadRes.headers.get('content-type')), /application\/javascript/i);
      assert.equal(cssRes.status, 200);
      assert.match(String(cssRes.headers.get('content-type')), /text\/css/i);
      assert.equal(cssRes.headers.get('cache-control'), 'no-store');
      assert.ok((await cssRes.text()).length > 1024);

      assert.equal(jsRes.status, 200);
      assert.match(String(jsRes.headers.get('content-type')), /application\/javascript/i);
      assert.ok((await jsRes.text()).length > 4096);

      assert.equal(headCssRes.status, 200);
      assert.equal(await headCssRes.text(), '');
      assert.equal(missingStaticRes.status, 404);

      // Raw wire traversal checks against static handler
      const trav1 = await rawWireRequest(sidecar.webPort, 'GET', '/../main.mjs');
      const trav2 = await rawWireRequest(sidecar.webPort, 'GET', '/%2e%2e/sidecar.json');
      const trav3 = await rawWireRequest(sidecar.webPort, 'GET', '/%5c..%5cmain.mjs');
      assert.equal(trav1.statusCode, 403);
      assert.equal(trav2.statusCode, 403);
      assert.equal(trav3.statusCode, 403);

      // Trigger active conversation over RPC dispatcher and verify /api/status exposes activeConversationId
      await sidecar.dispatchRpcMethod('metrics.conversation', { conversationId: 'conv-stage3-live' });
      const statusRes = await fetch(`${sidecar.webOrigin}/api/status`, {
        headers: { 'X-Sidecar-Token': token }
      });
      assert.equal(statusRes.status, 200);
      const statusData = await statusRes.json();
      assert.equal(statusData.activeConversationId, 'conv-stage3-live');
      assert.equal(statusData.cdp?.activeConversationId, 'conv-stage3-live');

      // Process RSS memory budget check (Main + db-worker + translate-worker)
      const rssMb = Number((process.memoryUsage().rss / (1024 * 1024)).toFixed(2));
      PERF_SUMMARY.sidecarRssMb = rssMb;
      assert.ok(rssMb < 300, `Process RSS (${rssMb} MB) exceeded 300 MB sanity ceiling`);
    } finally {
      await sidecar.stop();
    }

    // Verify HTTP server is completely closed after sidecar.stop()
    await assert.rejects(() => fetch(`${sidecar.webOrigin}/api/status`));
  });
});
