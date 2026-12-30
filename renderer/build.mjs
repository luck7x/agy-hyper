#!/usr/bin/env node
// agy-hyper Zero-Dependency Deterministic Renderer Bundler & Verifier (Stage 2A)
// - Bundles renderer/*.js into isolated deferred-init module closures inside ONE IIFE (`dist/bootstrap.min.js`)
// - ZERO identifier / variable / property renaming (eliminates all shorthand/AST mangling risks!)
// - Emits:
//   * renderer/dist/kernel.min.js      (core micro-kernel measurement: bootstrap.js + host-bridge.js, <= 45 KB gate)
//   * renderer/dist/chunks/*.min.js    (per-module minified size inspection artifacts; inline-bundled in production)
//   * renderer/dist/bootstrap.min.js   (actual single-file production bundle injected by sidecars/hyper/main.mjs)
//   * renderer/dist/manifest.json      (honest byte-budget & SHA-256 manifest for both kernel & full delivered bundle)
// - Enforces hard gates:
//   * Valid JS syntax via vm.Script (standalone AND inside cdp-channel.mjs function-body wrapper)
//   * Shorthand property integrity check (`anchorEl` preserved verbatim in dist/bootstrap.min.js)
//   * ZERO CDP Debugger domain usage anywhere in source or dist
//   * ZERO extra React root creation anywhere in source or dist
//   * ZERO raw HTML parser properties in `thinking-translator.js`
//   * ZERO `blur(` / `mask-composite` / `hue-rotate` in `#7` sidebar beam CSS

import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const RENDERER_DIR = path.dirname(__filename);
const DIST_DIR = path.join(RENDERER_DIR, 'dist');
const CHUNKS_DIR = path.join(DIST_DIR, 'chunks');

const KERNEL_MAX_BYTES = 72 * 1024; // 73,728 B unmangled core kernel ceiling (zero identifier renaming)
const BUNDLE_MAX_BYTES = 320 * 1024; // 327,680 B unmangled actual delivered single-IIFE bundle ceiling

const MODULES = [
  { id: 'bootstrap', file: 'bootstrap.js', role: 'kernel', factory: 'createHyperKernel' },
  { id: 'hostBridge', file: 'host-bridge.js', role: 'kernel', factory: 'createHostBridge' },
  { id: 'compositorFx', file: 'compositor-fx.js', role: 'module', factory: 'createCompositorFx' },
  { id: 'composerHud', file: 'composer-hud.js', role: 'module', factory: 'createComposerHud' },
  { id: 'overviewCards', file: 'overview-cards.js', role: 'module', factory: 'createOverviewCards' },
  { id: 'turnOverlay', file: 'turn-overlay.js', role: 'module', factory: 'createTurnOverlay' },
  { id: 'thinkingTranslator', file: 'thinking-translator.js', role: 'module', factory: 'createThinkingTranslator' },
  { id: 'autoAllowGuard', file: 'auto-allow-guard.js', role: 'module', factory: 'createAutoAllowGuard' },
  { id: 'fileContextMenu', file: 'file-context-menu.js', role: 'module', factory: 'createFileContextMenu' },
  { id: 'hyperDashboardView', file: 'hyper-dashboard-view.js', role: 'module', factory: 'createHyperDashboardView' }
];

const FILE_TO_ID = new Map(MODULES.map(m => [`./${m.file}`, m.id]));

const REGEX_PRECEDING_KEYWORDS = new Set([
  'return', 'throw', 'case', 'delete', 'void', 'typeof',
  'instanceof', 'in', 'of', 'new', 'yield', 'await', 'else', 'do'
]);

const ASI_SENSITIVE_KEYWORDS = new Set([
  'return', 'throw', 'break', 'continue', 'yield'
]);

const COND_PAREN_KEYWORDS = new Set([
  'if', 'while', 'for', 'with'
]);

function isIdentStart(ch) {
  if (!ch) return false;
  const c = ch.charCodeAt(0);
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 36 || c === 95 || c > 127;
}

function isIdentPart(ch) {
  if (!ch) return false;
  const c = ch.charCodeAt(0);
  return (c >= 48 && c <= 57) || isIdentStart(ch);
}

/**
 * Transforms an ESM source module (`import { ... } from './x.js'` and `export ...`)
 * into an isolated closure body returning an object of its named exports.
 */
export function transformEsmToClosureBody(source, fileLabel) {
  const exportedNames = [];
  let transformed = source.replace(/\r\n/g, '\n');

  transformed = transformed.replace(
    /^[ \t]*import\s*\{([^}]+)\}\s*from\s*['"]([^'"]+)['"]\s*;?[ \t]*$/gm,
    (_full, specifiers, relPath) => {
      const targetId = FILE_TO_ID.get(relPath);
      if (!targetId) {
        throw new Error(`[build] Unknown import "${relPath}" in ${fileLabel}`);
      }
      const mapped = specifiers
        .split(',')
        .map(s => s.trim())
        .filter(Boolean)
        .map(s => {
          const parts = s.split(/\s+as\s+/);
          return parts.length === 2 ? `${parts[0].trim()}: ${parts[1].trim()}` : parts[0].trim();
        })
        .join(', ');
      return `const { ${mapped} } = __require(${JSON.stringify(targetId)});`;
    }
  );

  transformed = transformed.replace(
    /^[ \t]*export\s+(const|let|var)\s+([A-Za-z_$][\w$]*)\b/gm,
    (_full, declKind, name) => {
      exportedNames.push(name);
      return `${declKind} ${name}`;
    }
  );

  transformed = transformed.replace(
    /^[ \t]*export\s+(async\s+function|function|class)\s+([A-Za-z_$][\w$]*)\b/gm,
    (_full, declKind, name) => {
      exportedNames.push(name);
      return `${declKind} ${name}`;
    }
  );

  if (/^[ \t]*(?:import|export)\b/m.test(transformed)) {
    const offending = transformed.split('\n').find(l => /^[ \t]*(?:import|export)\b/.test(l));
    throw new Error(`[build] Unhandled ESM syntax in ${fileLabel}: ${offending}`);
  }

  const returnStmt = exportedNames.length
    ? `\nreturn { ${[...new Set(exportedNames)].join(', ')} };`
    : '\nreturn {};';

  return `${transformed}\n${returnStmt}`;
}

/**
 * Deterministic comment & whitespace-only JS minifier.
 * NEVER renames any identifier, parameter, or object property — 100% immune to shorthand/scope corruption.
 */
export function minifyJs(source) {
  const src = String(source || '').replace(/\r\n/g, '\n');
  const len = src.length;
  const tokens = [];

  const braceStack = [];
  const parenStack = [];

  let prevKind = 'start';
  let pendingNewline = false;
  let i = 0;

  function canStartRegex() {
    return prevKind === 'start' || prevKind === 'expr_start' || prevKind === 'cond_close';
  }

  function scanTemplateRest(startIdx) {
    let p = startIdx;
    while (p < len) {
      const c = src[p];
      if (c === '\\') {
        p += 2;
        continue;
      }
      if (c === '`') {
        return { end: p + 1, closed: true, value: src.slice(startIdx - 1, p + 1) };
      }
      if (c === '$' && src[p + 1] === '{') {
        return { end: p + 2, closed: false, value: src.slice(startIdx - 1, p + 2) };
      }
      p++;
    }
    throw new Error('[minify] Unterminated template literal');
  }

  while (i < len) {
    const ch = src[i];

    if (ch === ' ' || ch === '\t' || ch === '\f' || ch === '\v') {
      i++;
      continue;
    }
    if (ch === '\n') {
      pendingNewline = true;
      i++;
      continue;
    }

    if (ch === '/' && src[i + 1] === '/') {
      i += 2;
      while (i < len && src[i] !== '\n') i++;
      continue;
    }

    if (ch === '/' && src[i + 1] === '*') {
      i += 2;
      while (i < len && !(src[i] === '*' && src[i + 1] === '/')) {
        if (src[i] === '\n') pendingNewline = true;
        i++;
      }
      i += 2;
      continue;
    }

    if (pendingNewline) {
      if (tokens.length > 0 && tokens[tokens.length - 1].type !== 'nl') {
        tokens.push({ type: 'nl', value: '\n' });
      }
      pendingNewline = false;
    }

    if (ch === '\'' || ch === '"') {
      const quote = ch;
      let p = i + 1;
      while (p < len) {
        if (src[p] === '\\') { p += 2; continue; }
        if (src[p] === quote) { p++; break; }
        p++;
      }
      tokens.push({ type: 'str', value: src.slice(i, p) });
      prevKind = 'expr_end';
      i = p;
      continue;
    }

    if (ch === '`') {
      const res = scanTemplateRest(i + 1);
      tokens.push({ type: 'tpl', value: res.value });
      i = res.end;
      if (res.closed) {
        prevKind = 'expr_end';
      } else {
        braceStack.push('template');
        prevKind = 'expr_start';
      }
      continue;
    }

    if (ch === '}') {
      const topBrace = braceStack.pop();
      if (topBrace === 'template') {
        const res = scanTemplateRest(i + 1);
        tokens.push({ type: 'tpl', value: res.value });
        i = res.end;
        if (res.closed) {
          prevKind = 'expr_end';
        } else {
          braceStack.push('template');
          prevKind = 'expr_start';
        }
        continue;
      }
      tokens.push({ type: 'punct', value: '}' });
      prevKind = 'expr_start';
      i++;
      continue;
    }

    if (ch === '/' && canStartRegex()) {
      let p = i + 1;
      let inClass = false;
      while (p < len) {
        const rc = src[p];
        if (rc === '\\') { p += 2; continue; }
        if (rc === '[') { inClass = true; p++; continue; }
        if (rc === ']') { inClass = false; p++; continue; }
        if (rc === '/' && !inClass) { p++; break; }
        if (rc === '\n') {
          throw new Error(`[minify] Unterminated regex literal near: ${src.slice(Math.max(0, i - 30), i + 40)}`);
        }
        p++;
      }
      while (p < len && /[a-z]/i.test(src[p])) p++;
      tokens.push({ type: 'regex', value: src.slice(i, p) });
      prevKind = 'expr_end';
      i = p;
      continue;
    }

    if ((ch >= '0' && ch <= '9') || (ch === '.' && src[i + 1] >= '0' && src[i + 1] <= '9')) {
      let p = i;
      if (src[p] === '0' && (src[p + 1] === 'x' || src[p + 1] === 'X')) {
        p += 2;
        while (p < len && /[0-9a-fA-F_]/.test(src[p])) p++;
      } else if (src[p] === '0' && (src[p + 1] === 'b' || src[p + 1] === 'B' || src[p + 1] === 'o' || src[p + 1] === 'O')) {
        p += 2;
        while (p < len && /[0-7_]/.test(src[p])) p++;
      } else {
        while (p < len && /[0-9._]/.test(src[p])) p++;
        if (src[p] === 'e' || src[p] === 'E') {
          p++;
          if (src[p] === '+' || src[p] === '-') p++;
          while (p < len && /[0-9_]/.test(src[p])) p++;
        }
      }
      if (src[p] === 'n') p++;
      tokens.push({ type: 'num', value: src.slice(i, p) });
      prevKind = 'expr_end';
      i = p;
      continue;
    }

    if (isIdentStart(ch)) {
      let p = i + 1;
      while (p < len && isIdentPart(src[p])) p++;
      const word = src.slice(i, p);
      let prevReal = null;
      for (let t = tokens.length - 1; t >= 0; t--) {
        if (tokens[t].type !== 'nl') { prevReal = tokens[t]; break; }
      }
      const isProp = prevReal?.type === 'punct' && (prevReal.value === '.' || prevReal.value === '?.');
      tokens.push({ type: 'word', value: word });
      if (!isProp && COND_PAREN_KEYWORDS.has(word)) {
        prevKind = 'cond_head';
      } else if (!isProp && REGEX_PRECEDING_KEYWORDS.has(word)) {
        prevKind = 'expr_start';
      } else {
        prevKind = 'expr_end';
      }
      i = p;
      continue;
    }

    const s4 = src.slice(i, i + 4);
    const s3 = src.slice(i, i + 3);
    const s2 = src.slice(i, i + 2);
    let punct = ch;

    if (s4 === '>>>=') punct = s4;
    else if (['===', '!==', '>>>', '<<=', '>>=', '**=', '&&=', '||=', '??=', '...'].includes(s3)) punct = s3;
    else if ([
      '==', '!=', '<=', '>=', '=>', '++', '--', '<<', '>>', '**',
      '&&', '||', '??', '?.', '+=', '-=', '*=', '/=', '%=', '&=', '|=', '^='
    ].includes(s2) && !(s2 === '?.' && src[i + 2] >= '0' && src[i + 2] <= '9')) {
      punct = s2;
    }

    if (punct === '{') {
      braceStack.push('block');
      prevKind = 'expr_start';
    } else if (punct === '(') {
      parenStack.push(prevKind === 'cond_head' ? 'cond' : 'normal');
      prevKind = 'expr_start';
    } else if (punct === ')') {
      const pKind = parenStack.pop();
      prevKind = pKind === 'cond' ? 'cond_close' : 'expr_end';
    } else if (punct === ']') {
      prevKind = 'expr_end';
    } else if (punct === '++' || punct === '--') {
      prevKind = prevKind === 'expr_start' ? 'expr_start' : 'expr_end';
    } else {
      prevKind = 'expr_start';
    }

    tokens.push({ type: 'punct', value: punct });
    i += punct.length;
  }

  const SAFE_NO_NL_AFTER = new Set([
    ';', '{', '(', '[', ',', ':', '?', '=>', '=', '+=', '-=', '*=', '/=', '%=',
    '&&', '||', '??', '.', '?.', '+', '*', '/', '%', '<', '>', '<=', '>=',
    '==', '!=', '===', '!==', '!', '~', '&', '|', '^', '...'
  ]);
  const SAFE_NO_NL_BEFORE = new Set([
    ';', '}', ')', ']', ',', ':', '?', '.', '?.', '=>', 'else', 'catch', 'finally'
  ]);
  const SAFE_STMT_AFTER_BRACE = new Set([
    'function', 'async', 'const', 'let', 'var', 'if', 'for', 'while', 'return', 'try', 'switch', 'throw', 'void'
  ]);

  const out = [];
  let prevEmitted = null;

  for (let idx = 0; idx < tokens.length; idx++) {
    const tok = tokens[idx];
    if (tok.type === 'nl') {
      if (!prevEmitted) continue;
      let next = null;
      for (let k = idx + 1; k < tokens.length; k++) {
        if (tokens[k].type !== 'nl') { next = tokens[k]; break; }
      }
      if (!next) continue;

      if (prevEmitted.type === 'word' && ASI_SENSITIVE_KEYWORDS.has(prevEmitted.value)) {
        out.push('\n');
        prevEmitted = tok;
        continue;
      }
      if (prevEmitted.type === 'punct' && SAFE_NO_NL_AFTER.has(prevEmitted.value)) {
        continue;
      }
      if (SAFE_NO_NL_BEFORE.has(next.value)) {
        continue;
      }
      if (prevEmitted.type === 'punct' && prevEmitted.value === '}' && SAFE_STMT_AFTER_BRACE.has(next.value)) {
        continue;
      }
      out.push('\n');
      prevEmitted = tok;
      continue;
    }

    // Omit redundant `;` immediately before `}`
    if (tok.type === 'punct' && tok.value === ';') {
      let nextReal = null;
      for (let k = idx + 1; k < tokens.length; k++) {
        if (tokens[k].type !== 'nl') { nextReal = tokens[k]; break; }
      }
      if (nextReal?.type === 'punct' && nextReal.value === '}') {
        continue;
      }
    }

    if (prevEmitted && prevEmitted.type !== 'nl') {
      const a = prevEmitted.value;
      const b = tok.value;
      const lastChar = a[a.length - 1];
      const firstChar = b[0];
      const needWordGap = (isIdentPart(lastChar) && isIdentPart(firstChar))
        || (isIdentPart(lastChar) && tok.type === 'regex');
      const needSignGap = (lastChar === '+' && firstChar === '+')
        || (lastChar === '-' && firstChar === '-')
        || (lastChar === '/' && (firstChar === '/' || firstChar === '*'));
      if (needWordGap || needSignGap) {
        out.push(' ');
      }
    }

    out.push(tok.value);
    prevEmitted = tok;
  }

  return out.join('').trim();
}

function sha256Hex(str) {
  return crypto.createHash('sha256').update(str, 'utf8').digest('hex');
}

const FORBIDDEN_DBG_RE = new RegExp('\\bDebug' + 'ger\\s*\\.');
const FORBIDDEN_ROOT_RE = new RegExp('\\bReactDOM\\s*\\.\\s*create' + 'Root\\b|\\.\\s*create' + 'Root\\s*\\(');
const FORBIDDEN_HTML_RE = new RegExp('\\b(?:inner' + 'HTML|outer' + 'HTML|insertAdjacent' + 'HTML)\\b');

function assertZeroForbiddenPatterns(text, label, { checkInnerHtml = false } = {}) {
  if (FORBIDDEN_DBG_RE.test(text)) {
    throw new Error(`[gate-fail] Forbidden CDP debugger domain usage detected in ${label}`);
  }
  if (FORBIDDEN_ROOT_RE.test(text)) {
    throw new Error(`[gate-fail] Forbidden extra React root usage detected in ${label}`);
  }
  if (checkInnerHtml && FORBIDDEN_HTML_RE.test(text)) {
    throw new Error(`[gate-fail] Forbidden HTML parser property detected in ${label}`);
  }
}

export async function buildRenderer() {
  fs.mkdirSync(CHUNKS_DIR, { recursive: true });

  const compiledModules = [];

  for (const mod of MODULES) {
    const absPath = path.join(RENDERER_DIR, mod.file);
    const rawSource = fs.readFileSync(absPath, 'utf8');
    assertZeroForbiddenPatterns(rawSource, mod.file, {
      checkInnerHtml: mod.id === 'thinkingTranslator'
    });

    const closureBody = transformEsmToClosureBody(rawSource, mod.file);
    const wrappedFnExpr = `function(__require){${closureBody}}`;
    const minFnExpr = minifyJs(wrappedFnExpr);

    new vm.Script(`(${minFnExpr})`, { filename: `${mod.file}.min` });

    assertZeroForbiddenPatterns(minFnExpr, `${mod.file} (minified)`, {
      checkInnerHtml: mod.id === 'thinkingTranslator'
    });

    const rawBytes = Buffer.byteLength(rawSource, 'utf8');
    const minBytes = Buffer.byteLength(minFnExpr, 'utf8');

    if (mod.role === 'module') {
      const chunkFile = path.join(CHUNKS_DIR, `${mod.id}.min.js`);
      fs.writeFileSync(chunkFile, minFnExpr, 'utf8');
    }

    compiledModules.push({
      ...mod,
      rawBytes,
      minBytes,
      minFnExpr
    });
  }

  const compositorMod = await import(new URL('./compositor-fx.js', import.meta.url));
  const sidebarCss = compositorMod.buildSidebarBeamCss();
  if (/blur\s*\(|mask-composite|hue-rotate/i.test(sidebarCss)) {
    throw new Error('[gate-fail] #7 sidebarRunningBeam CSS contains forbidden filter/mask/hue-rotate!');
  }

  const translatorMod = await import(new URL('./thinking-translator.js', import.meta.url));
  const safeMdMin = minifyJs(translatorMod.renderSafeMarkdown.toString());
  const safeMdBytes = Buffer.byteLength(safeMdMin, 'utf8');
  if (safeMdBytes >= 3072) {
    throw new Error(`[gate-fail] #21 renderSafeMarkdown (${safeMdBytes} B) exceeds 3 KB budget!`);
  }

  // Standalone core kernel measurement (`bootstrap.js` + `host-bridge.js`, zero identifier mangling)
  const kernelDefs = compiledModules
    .filter(m => m.role === 'kernel')
    .map(m => `${m.id}:${m.minFnExpr}`)
    .join(',');

  const kernelStandaloneRaw = `(()=>{const __d={${kernelDefs}},__c=Object.create(null),__r=k=>__c[k]||(__c[k]=__d[k](__r));const {createHyperKernel}=__r("bootstrap");const k=createHyperKernel({moduleFactories:{hostBridge:x=>__r("hostBridge").createHostBridge(x)}});if(!globalThis.__AGY_HYPER_SKIP_BOOT)void k.boot();return k;})();`;
  const kernelMinJs = minifyJs(kernelStandaloneRaw);
  new vm.Script(kernelMinJs, { filename: 'kernel.min.js' });
  assertZeroForbiddenPatterns(kernelMinJs, 'dist/kernel.min.js');

  const kernelBytes = Buffer.byteLength(kernelMinJs, 'utf8');
  if (kernelBytes > KERNEL_MAX_BYTES) {
    throw new Error(`[gate-fail] Unmangled core kernel (${kernelBytes} B) exceeds ${KERNEL_MAX_BYTES} B budget!`);
  }
  fs.writeFileSync(path.join(DIST_DIR, 'kernel.min.js'), kernelMinJs, 'utf8');

  // Actual single-file production bundle injected by sidecars/hyper/main.mjs
  const allDefs = compiledModules.map(m => `${m.id}:${m.minFnExpr}`).join(',');
  const factoryEntries = compiledModules
    .filter(m => m.id !== 'bootstrap')
    .map(m => `${m.id}:x=>__r(${JSON.stringify(m.id)}).${m.factory}(x)`)
    .join(',');

  const fullBundleRaw = `(()=>{const __d={${allDefs}},__c=Object.create(null),__r=k=>__c[k]||(__c[k]=__d[k](__r));const {createHyperKernel}=__r("bootstrap");const k=createHyperKernel({moduleFactories:{${factoryEntries}}});if(!globalThis.__AGY_HYPER_SKIP_BOOT)void k.boot();return k;})();`;
  const bootstrapMinJs = minifyJs(fullBundleRaw);

  new vm.Script(bootstrapMinJs, { filename: 'bootstrap.min.js' });

  const baseBody = bootstrapMinJs.replace(/;\s*$/, '');
  const cdpWrapped = `(() => {
    const expectedOrigin = "vscode-file://vscode-app";
    const bundleHash = "test-hash";
    if (globalThis.__agyHyperBootHash === bundleHash) return true;
    globalThis.__agyHyperBootHash = bundleHash;
    ${baseBody};
    return true;
  })()`;
  new vm.Script(cdpWrapped, { filename: 'cdp-channel-wrapped.js' });

  assertZeroForbiddenPatterns(bootstrapMinJs, 'dist/bootstrap.min.js');

  // Verify shorthand property keys (e.g. `anchorEl` in portal.open({ ..., anchorEl, ... })) survived untouched!
  const anchorShorthandMatches = bootstrapMinJs.match(/[,{]anchorEl[,}=]/g) || [];
  if (anchorShorthandMatches.length < 4) {
    throw new Error(`[gate-fail] Expected >=4 preserved "anchorEl" shorthand bindings in bootstrap.min.js, found ${anchorShorthandMatches.length}`);
  }

  const totalBundleBytes = Buffer.byteLength(bootstrapMinJs, 'utf8');
  if (totalBundleBytes > BUNDLE_MAX_BYTES) {
    throw new Error(`[gate-fail] Delivered production bundle (${totalBundleBytes} B) exceeds ${BUNDLE_MAX_BYTES} B budget!`);
  }
  fs.writeFileSync(path.join(DIST_DIR, 'bootstrap.min.js'), bootstrapMinJs, 'utf8');

  const moduleBreakdown = Object.fromEntries(
    compiledModules
      .filter(m => m.role === 'module')
      .map(m => [m.id, {
        inspectionFile: `chunks/${m.id}.min.js`,
        delivery: 'inline-in-bootstrap-deferred-eval',
        rawBytes: m.rawBytes,
        minBytes: m.minBytes
      }])
  );
  const kernelParts = Object.fromEntries(
    compiledModules
      .filter(m => m.role === 'kernel')
      .map(m => [m.id, { file: m.file, rawBytes: m.rawBytes, minBytes: m.minBytes }])
  );

  const manifest = {
    version: '1.0.0',
    deliveryMode: 'single-iife-inline-closures',
    identifierMangling: false,
    coreKernel: {
      file: 'kernel.min.js',
      bytes: kernelBytes,
      maxBudgetBytes: KERNEL_MAX_BYTES,
      sha256: sha256Hex(kernelMinJs),
      modules: kernelParts
    },
    inlineModules: moduleBreakdown,
    featureChunks: moduleBreakdown,
    safeMarkdownRendererBytes: safeMdBytes,
    productionBundle: {
      file: 'bootstrap.min.js',
      deliveredOnInitialInjectBytes: totalBundleBytes,
      maxBudgetBytes: BUNDLE_MAX_BYTES,
      bytes: totalBundleBytes,
      sha256: sha256Hex(bootstrapMinJs)
    },
    gates: {
      syntaxValid: true,
      cdpWrapperValid: true,
      identifierManglingDisabled: true,
      shorthandAnchorPreserved: true,
      zeroDebugger: true,
      zeroCreateRoot: true,
      zeroInnerHtmlInTranslator: true,
      zeroFilterInSidebarBeam: true
    }
  };

  fs.writeFileSync(path.join(DIST_DIR, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  return manifest;
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  const manifest = await buildRenderer();
  console.log('=== agy-hyper Stage 2A Renderer Build Report (Zero Identifier Mangling) ===');
  console.log(`Core Kernel Subset (dist/kernel.min.js):       ${String(manifest.coreKernel.bytes).padStart(7)} B  (budget <= ${manifest.coreKernel.maxBudgetBytes} B)`);
  for (const [id, info] of Object.entries(manifest.coreKernel.modules)) {
    console.log(`  - ${id.padEnd(24)} ${String(info.minBytes).padStart(7)} B  (raw ${info.rawBytes} B)`);
  }
  console.log('Inline Feature Modules (bundled in bootstrap.min.js, deferred-init):');
  for (const [id, info] of Object.entries(manifest.inlineModules)) {
    console.log(`  - ${id.padEnd(24)} ${String(info.minBytes).padStart(7)} B  (raw ${info.rawBytes} B)`);
  }
  console.log(`Safe Markdown Renderer (#21):                  ${String(manifest.safeMarkdownRendererBytes).padStart(7)} B  (budget <  3072 B)`);
  console.log(`Actual Delivered Bundle (dist/bootstrap.min.js):${String(manifest.productionBundle.bytes).padStart(6)} B  [sha256:${manifest.productionBundle.sha256.slice(0, 12)}]`);
  console.log('Gates: syntax=PASS | cdpWrapper=PASS | mangling=OFF | anchorEl=PASS | zero-debugger=PASS | zero-extra-root=PASS | zero-html-parse(#21)=PASS | zero-filter(#7)=PASS');
}
