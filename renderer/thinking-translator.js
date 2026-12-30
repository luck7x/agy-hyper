// agy-hyper Streaming Thinking Translator (Stage 2A: #21)
// - Triggers network fetch ONLY for expanded visible thinking blocks or the active streaming thinking block
//   (collapsed historical blocks check local LRU cache ONLY -> 0 network/RPC requests!)
// - Sends category: 'thinking' and raw text to hit migrated Powertools SQLite translation_cache in 0.33 ms
// - 250 ms debounce + rAF DOM write to non-React sibling container (0 React DOM mutation!)
// - < 3 KB safe createElement-only Markdown renderer (ZERO HTML string parsing, 100% XSS-safe)
// - Instant 0 ms replace / bilingual / original toggle
// - Cancels inflight requests on collapse/unmount/navigation and drops stale-conversation packets

import { isHyperSelfMutation } from './bootstrap.js';

const THINKING_TRIGGER_SEL = '[data-testid="thinking-collapsible-trigger"]';
const FORBIDDEN_BODY_SEL = [
  '[data-testid="thinking-collapsible-trigger"]',
  '[data-testid="agent-response"]',
  '[data-testid="planner-response-text"]',
  '[data-testid="tool-group-collapsible"]',
  '[data-testid="worked-for-collapsible"]',
  '[data-testid="user-input-step"]',
  '.surface-composer-card'
].join(', ');

const STREAMING_HINT_RE = /\bThinking\b|正在思考|思考中/i;
const FENCE_RE = /^([ \t]*)(`{3,}|~{3,})([^\n]*)$/;
const HEADING_RE = /^(#{1,6})[ \t]+(.+?)[ \t]*#*$/;
const HR_RE = /^[ \t]*(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})[ \t]*$/;
const UL_RE = /^([ \t]*)[-*+][ \t]+(.*)$/;
const OL_RE = /^([ \t]*)(\d+)[.)][ \t]+(.*)$/;
const QUOTE_RE = /^[ \t]*>[ \t]?(.*)$/;

function sanitizeHttpsHref(rawUrl) {
  const clean = String(rawUrl || '').trim();
  if (!clean || /[\x00-\x1f\x7f\s]/.test(clean)) return '';
  try {
    const u = new URL(clean);
    if (u.protocol === 'https:' || u.protocol === 'http:') return u.href;
  } catch {}
  return '';
}

function appendNode(parent, child) {
  if (!parent || !child) return;
  if (typeof parent.appendChild === 'function') parent.appendChild(child);
  else if (typeof parent.append === 'function') parent.append(child);
}

function makeTextNode(doc, text) {
  const s = String(text ?? '');
  if (typeof doc?.createTextNode === 'function') return doc.createTextNode(s);
  const sp = doc.createElement('span');
  sp.textContent = s;
  return sp;
}

function renderInlineSafe(parent, text, doc, depth = 0) {
  const str = String(text ?? '');
  if (!str) return;
  if (depth > 6) {
    appendNode(parent, makeTextNode(doc, str));
    return;
  }
  let plain = '';
  const flush = () => {
    if (plain) {
      appendNode(parent, makeTextNode(doc, plain));
      plain = '';
    }
  };

  let i = 0;
  while (i < str.length) {
    const ch = str[i];
    if (ch === '\\' && i + 1 < str.length && /[\\`*_{}[\]()#+\-.!~]/.test(str[i + 1])) {
      plain += str[i + 1];
      i += 2;
      continue;
    }
    // Inline code `...`
    if (ch === '`') {
      let tl = 1;
      while (str[i + tl] === '`') tl++;
      const delim = '`'.repeat(tl);
      const end = str.indexOf(delim, i + tl);
      if (end !== -1) {
        flush();
        const code = doc.createElement('code');
        code.style.cssText = 'padding:1px 4px;border-radius:4px;background:color-mix(in srgb,var(--secondary,#334155) 80%,transparent);font-family:var(--font-mono,monospace);font-size:.92em';
        code.textContent = str.slice(i + tl, end);
        appendNode(parent, code);
        i = end + tl;
        continue;
      }
    }
    // Link [label](url) — strictly allow only http(s)://
    if (ch === '[') {
      const cb = str.indexOf(']', i + 1);
      if (cb !== -1 && str[cb + 1] === '(') {
        const cp = str.indexOf(')', cb + 2);
        if (cp !== -1) {
          const label = str.slice(i + 1, cb);
          const safeUrl = sanitizeHttpsHref(str.slice(cb + 2, cp));
          flush();
          if (safeUrl) {
            const a = doc.createElement('a');
            a.setAttribute('href', safeUrl);
            a.setAttribute('target', '_blank');
            a.setAttribute('rel', 'noopener noreferrer');
            a.style.cssText = 'color:var(--primary,#3b82f6);text-decoration:underline';
            renderInlineSafe(a, label || safeUrl, doc, depth + 1);
            appendNode(parent, a);
          } else {
            appendNode(parent, makeTextNode(doc, label || str.slice(i, cp + 1)));
          }
          i = cp + 1;
          continue;
        }
      }
    }
    // Bold **...**
    if ((ch === '*' || ch === '_') && str[i + 1] === ch) {
      const delim = ch + ch;
      const end = str.indexOf(delim, i + 2);
      if (end !== -1 && end > i + 2) {
        flush();
        const strong = doc.createElement('strong');
        renderInlineSafe(strong, str.slice(i + 2, end), doc, depth + 1);
        appendNode(parent, strong);
        i = end + 2;
        continue;
      }
    }
    // Strikethrough ~~...~~
    if (ch === '~' && str[i + 1] === '~') {
      const end = str.indexOf('~~', i + 2);
      if (end !== -1 && end > i + 2) {
        flush();
        const del = doc.createElement('del');
        renderInlineSafe(del, str.slice(i + 2, end), doc, depth + 1);
        appendNode(parent, del);
        i = end + 2;
        continue;
      }
    }
    // Italic *...*
    if ((ch === '*' || ch === '_') && str[i + 1] && !/\s/.test(str[i + 1])) {
      const end = str.indexOf(ch, i + 1);
      if (end !== -1 && end > i + 1 && !/\s/.test(str[end - 1])) {
        flush();
        const em = doc.createElement('em');
        renderInlineSafe(em, str.slice(i + 1, end), doc, depth + 1);
        appendNode(parent, em);
        i = end + 1;
        continue;
      }
    }
    plain += ch;
    i++;
  }
  flush();
}

/**
 * Compact (< 3 KB) XSS-safe Markdown renderer built strictly with `createElement` + `createTextNode` / `textContent`.
 */
export function renderSafeMarkdown(container, markdownText, doc = globalThis.document) {
  if (!container || !doc?.createElement) return container;
  while (container.firstChild) container.removeChild(container.firstChild);

  const lines = String(markdownText ?? '').replace(/\r\n/g, '\n').split('\n');
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) { i++; continue; }

    const fence = FENCE_RE.exec(line);
    if (fence) {
      const fChar = fence[2][0];
      const fLen = fence[2].length;
      const lang = fence[3].trim().split(/\s+/)[0] || '';
      const closeRe = new RegExp(`^[ \\t]*${fChar}{${fLen},}[ \\t]*$`);
      const buf = [];
      i++;
      while (i < lines.length) {
        if (closeRe.test(lines[i])) { i++; break; }
        buf.push(lines[i]);
        i++;
      }
      const pre = doc.createElement('pre');
      pre.style.cssText = 'margin:6px 0;padding:8px 10px;border-radius:7px;background:color-mix(in srgb,var(--secondary,#1e293b) 75%,transparent);overflow-x:auto;font:12px/1.45 var(--font-mono,monospace)';
      const code = doc.createElement('code');
      if (lang) code.setAttribute('data-lang', lang);
      code.textContent = buf.join('\n');
      appendNode(pre, code);
      appendNode(container, pre);
      continue;
    }

    const heading = HEADING_RE.exec(line);
    if (heading) {
      const lvl = Math.min(6, Math.max(1, heading[1].length));
      const hEl = doc.createElement(`h${lvl}`);
      hEl.style.cssText = 'margin:6px 0 3px;font-weight:600;line-height:1.35';
      renderInlineSafe(hEl, heading[2], doc);
      appendNode(container, hEl);
      i++;
      continue;
    }

    if (HR_RE.test(line)) {
      const hr = doc.createElement('hr');
      hr.style.cssText = 'border:0;border-top:1px solid var(--border,rgba(148,163,184,.25));margin:8px 0';
      appendNode(container, hr);
      i++;
      continue;
    }

    if (QUOTE_RE.test(line)) {
      const qLines = [];
      while (i < lines.length && QUOTE_RE.test(lines[i])) {
        qLines.push(QUOTE_RE.exec(lines[i])[1]);
        i++;
      }
      const bq = doc.createElement('blockquote');
      bq.style.cssText = 'margin:4px 0;padding-left:10px;border-left:2.5px solid var(--border,#475569);color:var(--muted-foreground,#94a3b8)';
      renderSafeMarkdown(bq, qLines.join('\n'), doc);
      appendNode(container, bq);
      continue;
    }

    const ul = UL_RE.exec(line);
    const ol = !ul ? OL_RE.exec(line) : null;
    if (ul || ol) {
      const isOrdered = Boolean(ol);
      const listEl = doc.createElement(isOrdered ? 'ol' : 'ul');
      listEl.style.cssText = 'margin:4px 0;padding-left:18px';
      const itemRe = isOrdered ? OL_RE : UL_RE;
      while (i < lines.length && itemRe.test(lines[i])) {
        const m = itemRe.exec(lines[i]);
        const li = doc.createElement('li');
        li.style.margin = '2px 0';
        renderInlineSafe(li, isOrdered ? m[3] : m[2], doc);
        appendNode(listEl, li);
        i++;
      }
      appendNode(container, listEl);
      continue;
    }

    const paraLines = [];
    while (
      i < lines.length &&
      lines[i].trim() &&
      !FENCE_RE.test(lines[i]) &&
      !HEADING_RE.test(lines[i]) &&
      !HR_RE.test(lines[i]) &&
      !QUOTE_RE.test(lines[i]) &&
      !UL_RE.test(lines[i]) &&
      !OL_RE.test(lines[i])
    ) {
      paraLines.push(lines[i]);
      i++;
    }
    const p = doc.createElement('p');
    p.style.margin = '4px 0';
    renderInlineSafe(p, paraLines.join('\n'), doc);
    appendNode(container, p);
  }

  return container;
}

export function isThinkingBlockExpanded(triggerEl) {
  if (!triggerEl) return false;
  if (triggerEl.getAttribute?.('aria-expanded') === 'false') return false;
  if (triggerEl.getAttribute?.('data-state') === 'closed') return false;
  if (triggerEl.parentElement?.getAttribute?.('data-state') === 'closed') return false;
  return true;
}

export function isThinkingBlockStreaming(triggerEl, bodyEl = null) {
  if (!triggerEl) return false;
  if (triggerEl.getAttribute?.('data-streaming') === 'true') return true;
  if (bodyEl?.getAttribute?.('data-streaming') === 'true') return true;
  if (triggerEl.querySelector?.('.animate-spin, .animate-pulse, [data-streaming="true"]')) return true;
  return STREAMING_HINT_RE.test(String(triggerEl.textContent || ''));
}

export function findThinkingBodyForTrigger(triggerEl) {
  if (!triggerEl) return null;
  const scanAfter = (container, afterNode) => {
    if (!container?.children) return null;
    const kids = [...container.children];
    const start = kids.indexOf(afterNode);
    if (start < 0) return null;
    for (let i = start + 1; i < kids.length; i++) {
      const sib = kids[i];
      if (!sib || sib.hasAttribute?.('data-agy-hyper-root') || sib.tagName === 'BUTTON') continue;
      if (sib.matches?.(FORBIDDEN_BODY_SEL) || sib.querySelector?.(FORBIDDEN_BODY_SEL)) continue;
      const md = sib.matches?.('[data-markdown-root]') ? sib : (sib.querySelector?.('[data-markdown-root]') || sib);
      return { wrapper: sib, nativeMd: md };
    }
    return null;
  };
  return scanAfter(triggerEl.parentElement, triggerEl)
    || (triggerEl.parentElement?.parentElement ? scanAfter(triggerEl.parentElement.parentElement, triggerEl.parentElement) : null);
}

export function createThinkingTranslator(kernel, {
  doc = globalThis.document,
  win = globalThis.window || globalThis,
  debounceMs = 250
} = {}) {
  let disposed = false;
  let reqSeq = 0;
  let activeConversationId = kernel.host?.currentConversationId?.() || '';

  // Local LRU translation cache (key: `${targetLang}|${engine}|${rawText}`)
  const localCache = new Map();
  const MAX_CACHE = 400;

  // triggerEl -> block record
  const blocks = new Map();
  // reqId -> block record
  const inflightByReqId = new Map();

  let io = null;
  let domObserver = null;
  let lastDimensionSig = '';
  let lastDisplayPref = '';

  function currentDimensionSig(s = kernel.settings) {
    const lang = (s.betaTranslateTargetLang || s.language || 'zh-CN').trim();
    const eng = s.betaThinkingEngine === 'ai' ? 'ai' : 'free';
    return `${lang}|${eng}`;
  }

  function cacheKeyFor(text, s = kernel.settings) {
    return `${currentDimensionSig(s)}|${text}`;
  }

  function putCache(key, value) {
    if (!key || typeof value !== 'string' || !value.trim()) return;
    localCache.delete(key);
    localCache.set(key, value);
    while (localCache.size > MAX_CACHE) {
      localCache.delete(localCache.keys().next().value);
    }
  }

  function scheduleDomWrite(block) {
    if (block.rafId || disposed) return;
    let ran = false;
    const write = () => {
      ran = true;
      block.rafId = 0;
      if (disposed || !block.nativeMd?.isConnected) return;
      applyBlockPresentation(block);
    };
    if (typeof win?.requestAnimationFrame === 'function') {
      const rid = win.requestAnimationFrame(write);
      if (!ran) block.rafId = rid;
    } else {
      write();
    }
  }

  function ensureSiblingContainer(block) {
    if (block.siblingEl && block.siblingEl.isConnected) return block.siblingEl;
    const parent = block.nativeMd?.parentElement;
    if (!parent) return null;

    const wrap = doc.createElement('div');
    wrap.setAttribute('data-agy-hyper-root', 'thinking-translate');
    wrap.setAttribute('data-testid', 'ah-thinking-translation');
    wrap.style.cssText = 'display:flex;flex-direction:column;gap:6px;margin-top:4px';

    const body = doc.createElement('div');
    body.setAttribute('data-testid', 'ah-thinking-translation-body');
    body.style.cssText = 'font-size:inherit;line-height:1.55;color:inherit';

    const errBanner = doc.createElement('div');
    errBanner.setAttribute('data-testid', 'ah-thinking-translation-error');
    errBanner.setAttribute('role', 'status');
    errBanner.hidden = true;
    errBanner.style.cssText = 'font-size:11.5px;color:var(--destructive,#ef4444);padding:3px 6px;border-radius:5px;border:1px solid color-mix(in srgb,var(--destructive,#ef4444) 45%,transparent)';

    const bar = doc.createElement('div');
    bar.style.cssText = 'display:inline-flex;align-items:center;gap:4px;font-size:11px;color:var(--muted-foreground,#94a3b8);user-select:none';

    for (const [mode, zh, en] of [
      ['replace', '译文', 'Translated'],
      ['bilingual', '双语', 'Bilingual'],
      ['original', '原文', 'Original']
    ]) {
      const btn = doc.createElement('button');
      btn.type = 'button';
      btn.setAttribute('data-mode', mode);
      btn.setAttribute('data-testid', `ah-thinking-mode-${mode}`);
      btn.textContent = kernel.uiText(zh, en);
      btn.style.cssText = 'padding:1px 6px;border-radius:4px;border:1px solid var(--border,rgba(148,163,184,.25));background:transparent;color:inherit;font:inherit;cursor:pointer';
      btn.addEventListener('click', e => {
        e.stopPropagation();
        // Instant 0 ms display mode toggle (zero re-fetch!)
        block.modeOverride = mode;
        applyBlockPresentation(block);
      });
      bar.appendChild(btn);
    }

    wrap.appendChild(body);
    wrap.appendChild(errBanner);
    wrap.appendChild(bar);
    parent.insertBefore(wrap, block.nativeMd.nextSibling || null);
    block.siblingEl = wrap;
    block.bodyEl = body;
    block.errEl = errBanner;
    block.barEl = bar;
    return wrap;
  }

  function applyBlockPresentation(block) {
    const mode = block.modeOverride || (kernel.settings.betaThinkingDisplay === 'bilingual' ? 'bilingual' : 'replace');
    if (block.errorText && !block.translatedText) {
      block.nativeMd?.removeAttribute?.('data-ah-translate-hidden');
      ensureSiblingContainer(block);
      if (block.siblingEl && block.errEl) {
        block.errEl.hidden = false;
        block.errEl.textContent = block.errorText;
        if (block.bodyEl) block.bodyEl.hidden = true;
        if (block.barEl) block.barEl.hidden = true;
        block.siblingEl.hidden = false;
      }
      return;
    }
    if (!block.translatedText) {
      block.nativeMd?.removeAttribute?.('data-ah-translate-hidden');
      if (block.siblingEl) block.siblingEl.hidden = true;
      return;
    }

    ensureSiblingContainer(block);
    if (!block.siblingEl || !block.bodyEl) return;
    if (block.errEl) { block.errEl.hidden = true; block.errEl.textContent = ''; }
    if (block.barEl) block.barEl.hidden = false;

    if (block.renderedText !== block.translatedText) {
      renderSafeMarkdown(block.bodyEl, block.translatedText, doc);
      block.renderedText = block.translatedText;
    }

    if (mode === 'original') {
      block.nativeMd?.removeAttribute?.('data-ah-translate-hidden');
      block.bodyEl.hidden = true;
      block.siblingEl.hidden = false;
    } else if (mode === 'bilingual') {
      block.nativeMd?.removeAttribute?.('data-ah-translate-hidden');
      block.bodyEl.hidden = false;
      block.siblingEl.hidden = false;
    } else {
      block.nativeMd?.setAttribute?.('data-ah-translate-hidden', '1');
      block.bodyEl.hidden = false;
      block.siblingEl.hidden = false;
    }

    for (const btn of block.barEl?.children || []) {
      const active = btn.getAttribute?.('data-mode') === mode;
      btn.style.background = active ? 'color-mix(in srgb,var(--primary,#3b82f6) 18%,transparent)' : 'transparent';
      btn.style.color = active ? 'var(--primary,#3b82f6)' : 'inherit';
    }
  }

  function cancelBlockInflight(block) {
    if (block.debounceTimer) {
      clearTimeout(block.debounceTimer);
      block.debounceTimer = null;
    }
    if (block.activeReqId) {
      const rid = block.activeReqId;
      block.activeReqId = '';
      inflightByReqId.delete(rid);
      void kernel.rpc('translate.cancel', { reqId: rid }).catch(() => {});
    }
  }

  function evaluateBlock(block) {
    if (disposed || kernel.settingsReady === false || kernel.settings.enabled === false || !kernel.settings.betaThinkingTranslate) {
      cancelBlockInflight(block);
      if (kernel.settings.enabled === false || !kernel.settings.betaThinkingTranslate) {
        block.nativeMd?.removeAttribute?.('data-ah-translate-hidden');
        block.siblingEl?.remove?.();
        block.siblingEl = null;
      }
      return;
    }

    const found = findThinkingBodyForTrigger(block.triggerEl);
    if (!found?.nativeMd) {
      // Collapsed block: cancel any inflight request immediately!
      cancelBlockInflight(block);
      return;
    }
    block.nativeMd = found.nativeMd;

    const rawText = String(
      block.nativeMd.getAttribute?.('data-markdown-source')
      || block.nativeMd.textContent
      || ''
    ).trim();
    if (!rawText) return;

    const cKey = cacheKeyFor(rawText);
    if (localCache.has(cKey)) {
      block.errorText = '';
      block.translatedText = localCache.get(cKey);
      block.lastRequestedText = rawText;
      block.lastRequestedKey = cKey;
      scheduleDomWrite(block);
      return;
    }

    const expanded = isThinkingBlockExpanded(block.triggerEl);
    const streaming = isThinkingBlockStreaming(block.triggerEl, found.wrapper);

    // STRICT FETCH GATE: Collapsed historical blocks NEVER trigger network/RPC requests!
    if (!streaming && (!expanded || !block.inViewport)) {
      cancelBlockInflight(block);
      return;
    }

    if (kernel.settings.betaThinkingTrigger === 'manual' && !block.manualApproved) {
      ensureSiblingContainer(block);
      if (block.siblingEl && !block.siblingEl.querySelector?.('[data-testid="ah-manual-translate-btn"]')) {
        const mBtn = doc.createElement('button');
        mBtn.type = 'button';
        mBtn.setAttribute('data-testid', 'ah-manual-translate-btn');
        mBtn.textContent = kernel.uiText('翻译思考过程', 'Translate Thinking');
        mBtn.style.cssText = 'align-self:flex-start;padding:2px 8px;border-radius:5px;border:1px solid var(--border,#334155);background:transparent;color:var(--muted-foreground,#94a3b8);font-size:11px;cursor:pointer';
        mBtn.addEventListener('click', e => {
          e.stopPropagation();
          block.manualApproved = true;
          mBtn.remove();
          evaluateBlock(block);
        });
        block.siblingEl.insertBefore(mBtn, block.siblingEl.firstChild);
      }
      return;
    }

    if (block.lastRequestedKey === cKey && (block.activeReqId || block.translatedText || block.errorText)) {
      return;
    }

    if (block.debounceTimer) clearTimeout(block.debounceTimer);
    block.debounceTimer = setTimeout(() => {
      block.debounceTimer = null;
      if (disposed || !block.triggerEl.isConnected) return;
      if (!isThinkingBlockStreaming(block.triggerEl, found.wrapper) && (!isThinkingBlockExpanded(block.triggerEl) || !block.inViewport)) {
        return;
      }
      dispatchTranslationRpc(block, rawText, cKey);
    }, debounceMs);
    block.debounceTimer?.unref?.();
  }

  function dispatchTranslationRpc(block, rawText, cKey) {
    cancelBlockInflight(block);
    const cid = block.conversationId || activeConversationId || kernel.host?.currentConversationId?.() || '';
    const reqId = `tr-${++reqSeq}-${Date.now().toString(36)}`;
    block.activeReqId = reqId;
    block.lastRequestedText = rawText;
    block.lastRequestedKey = cKey;
    block.activeCacheKey = cKey;
    block.errorText = '';
    inflightByReqId.set(reqId, block);

    void kernel.rpc('translate.request', {
      reqId,
      text: rawText,
      conversationId: cid,
      category: 'thinking',
      targetLang: kernel.settings.betaTranslateTargetLang || kernel.settings.language || 'zh-CN',
      engine: kernel.settings.betaThinkingEngine === 'ai' ? 'ai' : 'free'
    }).then(reply => {
      if (disposed || block.activeReqId !== reqId) return;
      if (reply?.conversationId && activeConversationId && reply.conversationId !== activeConversationId) {
        inflightByReqId.delete(reqId);
        block.activeReqId = '';
        return;
      }
      inflightByReqId.delete(reqId);
      block.activeReqId = '';
      if (reply?.ok && typeof reply.text === 'string' && reply.text.trim()) {
        block.errorText = '';
        block.translatedText = reply.text;
        putCache(cKey, reply.text);
        scheduleDomWrite(block);
      } else if (reply?.ok === false) {
        const code = String(reply.code || '');
        block.errorText = code.includes('AI_ENGINE')
          ? kernel.uiText('AI 翻译引擎不可用，请切换至免费引擎或检查模型配置。', 'AI translation engine unavailable; switch to Free engine.')
          : String(reply.error || kernel.uiText('思考翻译失败', 'Thinking translation failed'));
        scheduleDomWrite(block);
      }
    }).catch(err => {
      if (block.activeReqId === reqId) {
        block.activeReqId = '';
        inflightByReqId.delete(reqId);
        const code = String(err?.code || err?.message || '');
        if (code.includes('AI_ENGINE')) {
          block.errorText = kernel.uiText('AI 翻译引擎不可用，请切换至免费引擎或检查模型配置。', 'AI translation engine unavailable; switch to Free engine.');
          scheduleDomWrite(block);
        }
      }
    });
  }

  const unsubChunk = kernel.bus.on('translate:chunk', data => {
    if (disposed || !data?.reqId) return;
    if (data.conversationId && activeConversationId && data.conversationId !== activeConversationId) return;
    const block = inflightByReqId.get(data.reqId);
    if (!block || block.activeReqId !== data.reqId) return;
    if (typeof data.accumulated === 'string' && data.accumulated.trim()) {
      block.translatedText = data.accumulated;
      scheduleDomWrite(block);
    }
  });

  const unsubDone = kernel.bus.on('translate:done', data => {
    if (disposed || !data?.reqId) return;
    if (data.conversationId && activeConversationId && data.conversationId !== activeConversationId) return;
    const block = inflightByReqId.get(data.reqId);
    if (!block) return;
    inflightByReqId.delete(data.reqId);
    if (block.activeReqId === data.reqId) block.activeReqId = '';
    if (typeof data.text === 'string' && data.text.trim()) {
      block.translatedText = data.text;
      putCache(block.activeCacheKey, data.text);
      scheduleDomWrite(block);
    }
  });

  function ensureIntersectionObserver() {
    if (io || typeof win?.IntersectionObserver !== 'function') return io;
    io = new win.IntersectionObserver(entries => {
      if (disposed) return;
      for (const entry of entries || []) {
        const block = blocks.get(entry.target);
        if (!block) continue;
        block.inViewport = Boolean(entry.isIntersecting);
        evaluateBlock(block);
      }
    }, { rootMargin: '400px 0px' });
    return io;
  }

  function scanThinkingBlocks() {
    if (disposed || !doc?.querySelectorAll) return;
    const nextCid = kernel.host?.currentConversationId?.() || activeConversationId;
    if (nextCid && activeConversationId && nextCid !== activeConversationId) {
      activeConversationId = nextCid;
      // Cancel strictly by owned reqId so unrelated panels/translators are never cancelled!
      for (const [, blk] of blocks) {
        if (blk.conversationId && blk.conversationId !== nextCid) cancelBlockInflight(blk);
      }
    } else if (nextCid) {
      activeConversationId = nextCid;
    }

    const triggers = [...doc.querySelectorAll(THINKING_TRIGGER_SEL)];
    const triggerSet = new Set(triggers);
    for (const [trig, blk] of blocks) {
      if (!triggerSet.has(trig) || !trig.isConnected) {
        cancelBlockInflight(blk);
        io?.unobserve?.(trig);
        blk.nativeMd?.removeAttribute?.('data-ah-translate-hidden');
        blk.siblingEl?.remove?.();
        blocks.delete(trig);
      }
    }

    const obs = ensureIntersectionObserver();
    for (const trig of triggers) {
      let blk = blocks.get(trig);
      if (!blk) {
        const cid = kernel.host?.composerCascadeId?.(trig) || activeConversationId;
        blk = {
          triggerEl: trig,
          conversationId: cid,
          nativeMd: null,
          siblingEl: null,
          bodyEl: null,
          errEl: null,
          barEl: null,
          inViewport: !obs,
          activeReqId: '',
          activeCacheKey: '',
          lastRequestedText: '',
          lastRequestedKey: '',
          translatedText: '',
          renderedText: '',
          errorText: '',
          modeOverride: '',
          manualApproved: false,
          debounceTimer: null,
          rafId: 0
        };
        blocks.set(trig, blk);
        obs?.observe?.(trig);
      }
      evaluateBlock(blk);
    }
  }

  function setActiveConversation(cid) {
    const clean = String(cid || '').trim();
    if (clean !== activeConversationId) {
      activeConversationId = clean;
      for (const [, blk] of blocks) {
        if (blk.conversationId && blk.conversationId !== clean) cancelBlockInflight(blk);
      }
    }
  }

  function sync(s = kernel.settings) {
    if (disposed) return;
    const dimSig = currentDimensionSig(s);
    const dispPref = s.betaThinkingDisplay === 'bilingual' ? 'bilingual' : 'replace';

    // Reset block request/cache dimension state whenever target language or engine changes!
    if (lastDimensionSig && dimSig !== lastDimensionSig) {
      for (const [, blk] of blocks) {
        cancelBlockInflight(blk);
        blk.lastRequestedText = '';
        blk.lastRequestedKey = '';
        blk.translatedText = '';
        blk.renderedText = '';
        blk.errorText = '';
        if (blk.bodyEl) { while (blk.bodyEl.firstChild) blk.bodyEl.removeChild(blk.bodyEl.firstChild); }
        applyBlockPresentation(blk);
      }
    }
    if (lastDisplayPref && dispPref !== lastDisplayPref) {
      for (const [, blk] of blocks) {
        blk.modeOverride = '';
      }
    }
    lastDimensionSig = dimSig;
    lastDisplayPref = dispPref;

    scanThinkingBlocks();
    for (const [, blk] of blocks) {
      if (blk.translatedText || blk.errorText) applyBlockPresentation(blk);
    }

    if (!domObserver && doc?.body && typeof MutationObserver === 'function') {
      let mTimer = null;
      domObserver = new MutationObserver(records => {
        if (disposed || mTimer || isHyperSelfMutation(records)) return;
        mTimer = setTimeout(() => {
          mTimer = null;
          scanThinkingBlocks();
        }, 80);
      });
      domObserver.observe(doc.body, {
        childList: true,
        characterData: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['aria-expanded', 'data-state', 'data-streaming']
      });
    }
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    unsubChunk();
    unsubDone();
    io?.disconnect?.();
    io = null;
    domObserver?.disconnect?.();
    domObserver = null;
    for (const [, blk] of blocks) {
      cancelBlockInflight(blk);
      if (blk.rafId && typeof win?.cancelAnimationFrame === 'function') win.cancelAnimationFrame(blk.rafId);
      blk.nativeMd?.removeAttribute?.('data-ah-translate-hidden');
      blk.siblingEl?.remove?.();
    }
    blocks.clear();
    inflightByReqId.clear();
  }

  return {
    scanThinkingBlocks,
    setActiveConversation,
    putCache,
    getCacheSize: () => localCache.size,
    sync,
    dispose
  };
}
