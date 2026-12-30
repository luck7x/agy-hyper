// agy-hyper Auto-Allow Permission Guard (Stage 2A: #14 — P0-1 Hardened)
// - NEVER runs until real Sidecar settings have hydrated (`kernel.settingsReady === true`)
// - Targeted MutationObserver across all 3 conversation containers + portal roots covering
//   childList, characterData, and attributes: ['disabled','aria-disabled','hidden','style','class','aria-hidden','role']
// - Strict `conversationId + request/step identity` dedup (never generic 'waiting', never button text alone)
// - Portal dialogs MUST carry card-own `(conversationId, stepIdentity)` — never borrowing active route waiting steps
// - Turbo mode verification binds strictly to the matching conversation's composer (never an unrelated visible composer)
// - Two-step Submit re-reads the actual DOM-selected option right before clicking Submit and aborts on any drift

import { isHyperSelfMutation } from './bootstrap.js';

export const AUTO_ALLOW_OBSERVED_ATTRS = Object.freeze([
  'disabled',
  'aria-disabled',
  'hidden',
  'style',
  'class',
  'aria-hidden',
  'role'
]);

const PLUGIN_UI_EXCLUDED_SEL = [
  '[data-agy-hyper-root]',
  '[data-agy-powertools-root]',
  '[data-agy-management-page]',
  '[data-agy-beta-root]',
  '[data-agy-editor-slot]',
  '[data-testid^="ah-"]',
  '[data-testid^="agy-"]',
  '.pt-page', '.pt-card', '.pt-modal', '.pt-dialog', '.pt-popover'
].join(',');

const CONTENT_EXCLUDED_SEL = [
  PLUGIN_UI_EXCLUDED_SEL,
  '[data-testid="agent-response"] [data-markdown-root]',
  '[data-testid="planner-response-text"]',
  '[data-testid="user-input-step"]',
  '[data-markdown-root]',
  'pre', 'code', 'kbd', 'samp',
  '[contenteditable]',
  '.monaco-editor', '.monaco-diff-editor', '.cm-editor', '.xterm', '.code-block', '.shiki', '.hljs'
].join(',');

const CHROME_EXCLUDED_SEL = [
  'nav', 'aside', 'header',
  '[role="navigation"]', '[role="tablist"]', '[role="menubar"]', '[role="menu"]',
  '.surface-composer-card', '.agy-composer-footer'
].join(',');

const OPTION_SEL = 'button,[role="radio"],[role="option"],[role="menuitemradio"],[role="button"],label,[tabindex="0"]';
const BUTTON_SEL = 'button,[role="button"]';
const HEADING_SEL = 'h1,h2,h3,h4,[role="heading"]';

const SUBMIT_RE = /^(?:submit|提交)(?:\s*[↵↩⏎])?$/i;
const SKIP_RE = /^(?:skip|跳过|跳過)$/i;
const TURBO_RE = /^turbo(?:\b|$)/i;

// Permanent / global rules take strict precedence and are NEVER auto-selected!
const PERMANENT_RE = /(?:\b(?:permanently|globally|forever|all\s+conversations|all\s+projects|all\s+workspaces|global\s+rule|in\s+this\s+project)\b|永久|全局|所有会话|所有會話|全部会话|全部會話|所有项目|在此项目中始终允许)/i;
const SESSION_RE = /^(?:yes,\s*(?:and\s+always\s+)?allow\b.*\b(?:in|for)\s+this\s+(?:conversation|session)\b|yes,\s*save\s+rule\b.*\b(?:in|for)\s+this\s+(?:conversation|session)\b|allow\b.*\b(?:in|for)\s+this\s+(?:conversation|session)\b|是[，,]\s*(?:并在本会话中始终允许|並在本會話中始終允許|在本会话中允许|在本会话中允許|在本会话中(?:为.+)?保存(?:此)?规则|在本會話中(?:為.+)?保存(?:此)?規則).*)$/i;
const GLOBAL_RE = /^(?:(?:yes,\s*(?:and\s+)?)?always\s+allow\b|(?:yes,\s*)?save\s+rule\b|allow\s+(?:always|permanently)\b|是[，,]\s*(?:并始终允许|並始終允許|始终允许|始終允許|总是允许|總是允許|保存(?:此)?规则|保存(?:此)?規則)|始终允许|始終允許|总是允许|總是允許)/i;
const ONCE_RE = /^(?:yes,\s*allow(?:\s+(?:this\s+(?:time|download|once)|once)|\s+downloads?\s+from\s+.+\s+for\s+this\s+run)?|allow\s+(?:once|this\s+time)|是[，,]\s*(?:仅本次允许|僅本次允許|允许此次下载|允許此次下載|本次允许.+|本次允許.+|允许|允許)|允许一次|允許一次|仅本次允许|僅本次允許)$/i;

const DENY_STRONG_RE = /(?:\(tell\s+the\s+agent\s+what\s+to\s+do\s+instead\)|[（(]\s*(?:告诉智能体改用什么方式处理|告訴智能體改用什麼方式處理)\s*[）)])/i;
const DENY_WEAK_RE = /^(?:no(?:\s*\(|$)|deny|reject|decline|don't\s+allow|否(?:\s*[（(]|$)|拒绝|拒絕)$/i;

const INLINE_ALLOW_RE = /^(?:allow|allow\s+(?:once|this\s+time)|yes,\s*allow(?:\s+(?:this\s+time|once))?|允许|允許|允许一次|允許一次|仅本次允许|僅本次允許|是[，,]\s*(?:仅本次允许|僅本次允許|允许|允許))$/i;
const INLINE_ALLOW_EXPLICIT_RE = /^(?:allow\s+(?:once|this\s+time)|yes,\s*allow(?:\s+(?:this\s+time|once))?|允许一次|允許一次|仅本次允许|僅本次允許|是[，,]\s*(?:仅本次允许|僅本次允許))$/i;
const INLINE_DENY_RE = /^(?:deny|reject|decline|don't\s+allow|拒绝|拒絕|否)$/i;

const PERMISSION_CONTEXT_RE = /(?:\b(?:permission|permissions|approve|approval|authorize|authorization|allow\s+(?:agent|subagent|command|tool|run|running|access|download|browser|mcp|read|write|execute|execution)|bypass\s*sandbox|sandbox|command|subagent|tool\s+call|mcp\s+tool)\b|权限|權限|审批|審批|授权|授權|允许.*(?:运行|执行|访问|下载|命令|工具|智能体)|沙盒)/i;

const DESTRUCTIVE_BUTTON_RE = /^(?:delete(?:\s+(?:all(?:\s+data)?|permanently|conversation|project|skill|account|workspace|file|folder|branch|repository))?|uninstall(?:\s+\S+)?|remove(?:\s+(?:all|account|project|workspace|extension|plugin))?|close(?:\s+(?:window|tab|app|without\s+saving))?|sign\s*out|log\s*out|quit(?:\s+antigravity)?|erase(?:\s+\S+)?|wipe(?:\s+\S+)?|destroy|revoke(?:\s+access)?|confirm\s+undo|reset(?:\s+all)?|删除|刪除|永久删除|永久刪除|删除会话|删除项目|删除全部数据|卸载|卸載|移除|移除账号|退出登录|退出登入|注销|註銷|关闭窗口|關閉視窗|退出\s*antigravity|确认撤回)$/i;
const DESTRUCTIVE_HEADING_RE = /^(?:delete|uninstall|remove|sign\s*out|log\s*out|close(?:\s+(?:window|tab|app|editor|conversation|without\s+saving))?|quit|erase|wipe|destroy|revoke|reset|confirm\s+(?:delete|uninstall|remove|sign\s*out|log\s*out|close|undo)|删除|刪除|永久删除|永久刪除|卸载|卸載|退出登录|退出登入|注销|註銷|关闭|關閉|确认撤回|確認撤回)\b/i;
const DESTRUCTIVE_PROSE_RE = /(?:\b(?:delete\s+(?:(?:this|the|your|all(?:\s+remote\s+agents)?)\s+)?(?:conversation|project|skill|account|workspace|data|permanently|branch|repository)|permanently\s+delete|are\s+you\s+sure\s+you\s+want\s+to\s+(?:delete|uninstall|remove|close|sign\s*out|log\s*out|quit|erase|wipe|reset)|this\s+action\s+cannot\s+be\s+undone|cannot\s+be\s+undone|uninstall\s+(?:(?:this|the|your)\s+)?(?:plugin|extension|app|antigravity|package|skill)|sign\s*out(?:\s+of\b|$)|log\s*out(?:\s+of\b|$)|close\s+(?:(?:this|the|your)\s+)?(?:window|tab|app|antigravity|without\s+saving)|quit\s+antigravity|remove\s+(?:this\s+)?account|erase\s+(?:all\s+)?data|revoke\s+access)\b|删除(?:此|当前|该)?(?:会话|项目|技能)|删除全部(?:远程智能体)?数据|永久删除|永久刪除|确定要(?:删除|卸载|移除|关闭|退出)|此操作无法撤销|此操作無法撤銷|卸载(?:此|该)?(?:插件|扩展|应用|技能)|退出登录|退出登入|关闭(?:此|当前)?窗口|退出\s*antigravity)/i;

function normText(raw) {
  return String(raw || '').replace(/\s+/g, ' ').trim();
}

function stripNumberPrefix(text) {
  return normText(text).replace(/^[1-9](?:[\s.)]+|(?=[A-Za-z\u4e00-\u9fff]))/, '').trim();
}

export function isElementDisabled(el) {
  if (!el) return true;
  if (el.disabled === true) return true;
  if (el.getAttribute?.('aria-disabled') === 'true') return true;
  if (el.hasAttribute?.('disabled')) return true;
  return false;
}

export function isElementVisible(el, win = globalThis) {
  if (!el || el.isConnected === false) return false;
  for (let cur = el; cur; cur = cur.parentElement) {
    if (cur.isConnected === false) return false;
    if (cur.hidden === true || cur.hasAttribute?.('hidden')) return false;
    if (cur.getAttribute?.('aria-hidden') === 'true') return false;
    if (cur.style?.display === 'none' || cur.style?.visibility === 'hidden') return false;
    const styleAttr = cur.getAttribute?.('style');
    if (typeof styleAttr === 'string' && /(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*hidden)\b/i.test(styleAttr)) {
      return false;
    }
    if (typeof win?.Element === 'function' && cur instanceof win.Element && typeof win?.getComputedStyle === 'function') {
      try {
        const cs = win.getComputedStyle(cur);
        if (cs && (cs.display === 'none' || cs.visibility === 'hidden')) return false;
      } catch {}
    }
  }
  return true;
}

export function isExcludedTarget(el) {
  if (!el) return true;
  if (el.closest?.(CONTENT_EXCLUDED_SEL)) return true;
  for (let cur = el; cur; cur = cur.parentElement) {
    if (cur.hasAttribute?.('data-agy-hyper-root') || cur.hasAttribute?.('data-agy-powertools-root')) return true;
    const tid = String(cur.getAttribute?.('data-testid') || '');
    if (tid.startsWith('ah-') || tid.startsWith('agy-')) return true;
  }
  return false;
}

export function isDestructiveModal(card, win = globalThis) {
  if (!card) return false;
  const dialog = card.closest?.('[role="dialog"],[role="alertdialog"],[aria-modal="true"]') || null;
  const scopes = dialog && dialog !== card ? [card, dialog] : [card];

  for (const scope of scopes) {
    const aria = normText(scope.getAttribute?.('aria-label') || '');
    if (aria && (DESTRUCTIVE_HEADING_RE.test(aria) || DESTRUCTIVE_PROSE_RE.test(aria))) return true;

    for (const h of scope.querySelectorAll?.(HEADING_SEL) || []) {
      if (!isElementVisible(h, win)) continue;
      const ht = normText(h.textContent);
      if (ht && (DESTRUCTIVE_HEADING_RE.test(ht) || DESTRUCTIVE_PROSE_RE.test(ht))) return true;
    }
    for (const b of scope.querySelectorAll?.(BUTTON_SEL) || []) {
      if (!isElementVisible(b, win)) continue;
      const bt = normText(b.textContent);
      if (bt && DESTRUCTIVE_BUTTON_RE.test(bt)) return true;
    }
    const full = normText(scope.textContent);
    if (full && DESTRUCTIVE_PROSE_RE.test(full)) return true;
  }
  return false;
}

export function classifyApprovalOptionText(rawText) {
  const clean = stripNumberPrefix(rawText);
  if (!clean) return null;
  if (DENY_STRONG_RE.test(clean)) return 'deny-strong';
  if (PERMANENT_RE.test(clean)) return 'global';
  if (SESSION_RE.test(clean)) return 'session';
  if (GLOBAL_RE.test(clean)) return 'global';
  if (ONCE_RE.test(clean)) return 'once';
  if (DENY_WEAK_RE.test(clean)) return 'deny-weak';
  return null;
}

export function isOptionSelected(el) {
  if (!el) return false;
  if (el.checked === true) return true;
  for (const attr of ['aria-selected', 'aria-checked', 'aria-pressed', 'data-selected']) {
    if (el.getAttribute?.(attr) === 'true') return true;
  }
  const st = el.getAttribute?.('data-state');
  if (st === 'checked' || st === 'selected') return true;
  return Boolean(el.querySelector?.('input[type="radio"],input[type="checkbox"]')?.checked);
}

function inlineContainerKind(card) {
  if (!card || card.closest?.(CHROME_EXCLUDED_SEL)) return null;
  for (let cur = card; cur; cur = cur.parentElement) {
    const tag = String(cur.tagName || '').toUpperCase();
    if (tag === 'NAV' || tag === 'ASIDE' || tag === 'HEADER') return null;
    const role = String(cur.getAttribute?.('role') || '').toLowerCase();
    if (['navigation', 'tablist', 'menubar', 'menu'].includes(role)) return null;
    const tid = String(cur.getAttribute?.('data-testid') || '').toLowerCase();
    if (tid.includes('settings')) return null;
    if (tid === 'conversation-view' || tid === 'side-question-tab-conversation' || tid === 'subagent-tab-conversation') {
      return 'conversation';
    }
    if (!tid.startsWith('ah-') && !tid.startsWith('agy-') && /(?:permission|approval|consent)/.test(tid)) return 'testid';
    if (cur.hasAttribute?.('data-permission-prompt') || cur.hasAttribute?.('data-approval-prompt')) return 'attr';
    if (role === 'alertdialog' || role === 'dialog' || cur.getAttribute?.('aria-modal') === 'true') return 'dialog';
  }
  return null;
}

function isValidCardBoundary(node) {
  if (!node || node.nodeType !== 1) return false;
  const tag = String(node.tagName || '').toUpperCase();
  if (['BODY', 'HTML', 'MAIN', 'NAV', 'ASIDE', 'HEADER', 'FOOTER'].includes(tag)) return false;
  const tid = String(node.getAttribute?.('data-testid') || '');
  if (['conversation-view', 'side-question-tab-conversation', 'subagent-tab-conversation'].includes(tid)) return false;
  if (isExcludedTarget(node)) return false;
  if (node.querySelector?.('[data-testid="planner-response-text"],[data-testid="user-input-step"],.surface-composer-card,.agy-composer-footer')) {
    return false;
  }
  return true;
}

export function classifyApprovalCard(card, { submitBtn = null, win = globalThis } = {}) {
  if (!card || !isElementVisible(card, win) || isExcludedTarget(card) || card.closest?.(CHROME_EXCLUDED_SEL)) return null;
  if (isDestructiveModal(card, win)) return null;

  const resolvedSubmit = submitBtn || [...(card.querySelectorAll?.(BUTTON_SEL) || [])].find(btn =>
    isElementVisible(btn, win) && !isExcludedTarget(btn) && SUBMIT_RE.test(normText(btn.textContent))
  ) || null;

  if (resolvedSubmit) {
    if (isElementDisabled(resolvedSubmit) || !isElementVisible(resolvedSubmit, win) || isExcludedTarget(resolvedSubmit)) {
      return null;
    }
    const rawOpts = [...(card.querySelectorAll?.(OPTION_SEL) || [])].filter(el => {
      if (!el || el === resolvedSubmit || resolvedSubmit.contains?.(el) || el.contains?.(resolvedSubmit)) return false;
      if (!isElementVisible(el, win) || isExcludedTarget(el)) return false;
      const t = normText(el.textContent);
      if (!t || SKIP_RE.test(t) || SUBMIT_RE.test(t)) return false;
      return classifyApprovalOptionText(t) !== null;
    });
    const innerOpts = rawOpts.filter(el => !rawOpts.some(other => other !== el && el.contains?.(other)));
    const options = innerOpts.map(el => {
      const text = normText(el.textContent);
      return {
        el,
        text,
        kind: classifyApprovalOptionText(text),
        selected: isOptionSelected(el),
        disabled: isElementDisabled(el)
      };
    });
    const positive = options.filter(o => (o.kind === 'once' || o.kind === 'session') && !o.disabled);
    const hasDeny = options.some(o => o.kind === 'deny-strong' || o.kind === 'deny-weak');
    if (positive.length > 0 && hasDeny) {
      return {
        mode: 'options',
        card,
        submitBtn: resolvedSubmit,
        options,
        fingerprint: options.map(o => `${o.kind}:${o.text}`).join('|')
      };
    }
    return null;
  }

  const containerKind = inlineContainerKind(card);
  if (!containerKind) return null;

  for (let cur = card.parentElement, d = 0; cur && d < 4; cur = cur.parentElement, d++) {
    if (!isValidCardBoundary(cur)) break;
    const outerSubmit = [...(cur.querySelectorAll?.(BUTTON_SEL) || [])].some(b =>
      isElementVisible(b, win) && !isExcludedTarget(b) && SUBMIT_RE.test(normText(b.textContent))
    );
    if (outerSubmit) return null;
  }

  const btns = [...(card.querySelectorAll?.(BUTTON_SEL) || [])].filter(b => {
    if (!isElementVisible(b, win) || isElementDisabled(b) || isExcludedTarget(b)) return false;
    const role = String(b.getAttribute?.('role') || '').toLowerCase();
    if (['tab', 'radio', 'option', 'menuitemradio'].includes(role)) return false;
    return !b.closest?.('[role="tablist"],[role="radiogroup"],[role="listbox"]');
  });
  if (btns.length < 2 || btns.length > 6) return null;

  const allowBtn = btns.find(b => {
    const lbl = normText(b.textContent);
    if (!lbl || PERMANENT_RE.test(lbl) || GLOBAL_RE.test(lbl) || DESTRUCTIVE_BUTTON_RE.test(lbl)) return false;
    return INLINE_ALLOW_RE.test(lbl);
  }) || null;
  const denyBtn = btns.find(b => b !== allowBtn && INLINE_DENY_RE.test(normText(b.textContent))) || null;

  if (!allowBtn || !denyBtn) return null;
  if (containerKind === 'dialog') {
    const allowLbl = normText(allowBtn.textContent);
    const cardTxt = normText(card.textContent);
    if (!INLINE_ALLOW_EXPLICIT_RE.test(allowLbl) && !PERMISSION_CONTEXT_RE.test(cardTxt)) {
      return null;
    }
  }

  return {
    mode: 'inline',
    card,
    allowBtn,
    denyBtn,
    fingerprint: `inline:${normText(card.textContent).slice(0, 160)}`
  };
}

export function selectApprovalOption(match, scope = 'session') {
  if (!match) return null;
  if (match.mode === 'inline') {
    return match.allowBtn ? { kind: 'once', el: match.allowBtn, text: normText(match.allowBtn.textContent), selected: false } : null;
  }
  const eligible = (match.options || []).filter(o => !o.disabled && (o.kind === 'once' || o.kind === 'session'));
  const onceOpt = eligible.find(o => o.kind === 'once') || null;
  const sessOpt = eligible.find(o => o.kind === 'session') || null;
  return scope === 'session' ? (sessOpt || onceOpt) : onceOpt;
}

export function findApprovalCards(doc, { win = globalThis } = {}) {
  if (!doc?.querySelectorAll) return [];
  const found = [];
  const seen = new Set();
  const overlaps = cand => [...seen].some(c => c === cand || c.contains?.(cand) || cand.contains?.(c));
  const buttons = [...doc.querySelectorAll(BUTTON_SEL)];

  for (const btn of buttons) {
    if (!isElementVisible(btn, win) || isElementDisabled(btn) || isExcludedTarget(btn)) continue;
    if (!SUBMIT_RE.test(normText(btn.textContent))) continue;
    for (let cur = btn.parentElement, d = 0; cur && d < 10; cur = cur.parentElement, d++) {
      if (!isValidCardBoundary(cur) || overlaps(cur)) break;
      const m = classifyApprovalCard(cur, { submitBtn: btn, win });
      if (m) {
        seen.add(cur);
        found.push(m);
        break;
      }
    }
  }

  for (const btn of buttons) {
    if (!isElementVisible(btn, win) || isElementDisabled(btn) || isExcludedTarget(btn)) continue;
    if ([...seen].some(c => c.contains?.(btn))) continue;
    const lbl = normText(btn.textContent);
    if (!lbl || PERMANENT_RE.test(lbl) || GLOBAL_RE.test(lbl) || !INLINE_ALLOW_RE.test(lbl)) continue;
    for (let cur = btn.parentElement, d = 0; cur && d < 4; cur = cur.parentElement, d++) {
      if (!isValidCardBoundary(cur) || overlaps(cur)) break;
      const m = classifyApprovalCard(cur, { win });
      if (m?.mode === 'inline') {
        seen.add(cur);
        found.push(m);
        break;
      }
    }
  }

  return found;
}

/**
 * Verifies Turbo mode strictly on the composer belonging to `targetConversationId` / enclosing pane.
 * NEVER accepts Turbo from an unrelated visible side-question or subagent composer!
 */
export function isTurboModeActive(card, doc, {
  win = globalThis,
  targetConversationId = '',
  host = null
} = {}) {
  const hasTurboInRoot = root => {
    if (!root?.querySelectorAll || !isElementVisible(root, win) || isExcludedTarget(root)) return false;
    for (const btn of root.querySelectorAll(BUTTON_SEL)) {
      if (!isElementVisible(btn, win) || isExcludedTarget(btn)) continue;
      if (card && (btn === card || card.contains?.(btn))) continue;
      const txt = normText(btn.textContent);
      const aria = normText(btn.getAttribute?.('aria-label') || '');
      if (TURBO_RE.test(txt) || /\bturbo\b/i.test(aria)) return true;
    }
    return false;
  };

  const pane = card?.closest?.('[data-testid="conversation-view"], [data-testid="side-question-tab-conversation"], [data-testid="subagent-tab-conversation"]');
  if (pane) {
    const footers = [
      ...(pane.querySelectorAll?.('.agy-composer-footer') || []),
      ...(pane.querySelectorAll?.('.surface-composer-card') || [])
    ];
    return (footers.length ? footers : [pane]).some(hasTurboInRoot);
  }

  // Portal card outside conversation panes: ONLY match a composer explicitly bound to `targetConversationId`!
  if (!targetConversationId || !doc?.querySelectorAll) return false;
  const routeCid = host?.currentConversationId?.() || '';
  const allComposers = [...doc.querySelectorAll('.surface-composer-card, .agy-composer-footer')];

  for (const comp of allComposers) {
    if (!isElementVisible(comp, win) || isExcludedTarget(comp)) continue;
    const compPane = comp.closest?.('[data-testid="conversation-view"], [data-testid="side-question-tab-conversation"], [data-testid="subagent-tab-conversation"]');
    const paneAttrCid = String(compPane?.getAttribute?.('data-cascade-id') || '').trim();
    const fiberCid = String(host?.composerCascadeId?.(comp) || '').trim();
    const compCid = fiberCid || paneAttrCid || (compPane?.getAttribute?.('data-testid') === 'conversation-view' ? routeCid : '');
    if (compCid && compCid === targetConversationId && hasTurboInRoot(comp)) {
      return true;
    }
  }
  return false;
}

/**
 * Resolves strict `{ conversationId, stepIdentity }` for an approval card.
 * - Never accepts generic `'waiting'` as `stepIdentity`.
 * - Portal dialogs MUST carry card-own `(conversationId, stepIdentity)` via DOM attributes or React Fiber props!
 */
export function resolveApprovalIdentity(card, {
  activeConversationId = '',
  host = null
} = {}) {
  if (!card) return { ok: false, reason: 'missing-card' };

  const sidePane = card.closest?.('[data-testid="side-question-tab-conversation"], [data-testid="subagent-tab-conversation"]');
  const mainPane = card.closest?.('[data-testid="conversation-view"]');
  const paneCid = String(sidePane?.getAttribute?.('data-cascade-id') || '').trim();

  let explicitCardCid = '';
  let explicitStepId = '';

  for (let cur = card, d = 0; cur && d < 8; cur = cur.parentElement, d++) {
    if (!explicitCardCid) {
      const cAttr = cur.getAttribute?.('data-cascade-id') || cur.getAttribute?.('data-conversation-id');
      if (typeof cAttr === 'string' && cAttr.trim()) explicitCardCid = cAttr.trim();
    }
    if (!explicitStepId) {
      const sAttr = cur.getAttribute?.('data-request-id')
        || cur.getAttribute?.('data-tool-call-id')
        || cur.getAttribute?.('data-interaction-id')
        || cur.getAttribute?.('data-step-index');
      if (typeof sAttr === 'string' && sAttr.trim() && sAttr.trim() !== 'waiting') {
        explicitStepId = sAttr.trim();
      }
    }
    if (cur === sidePane || cur === mainPane) break;
  }

  const fiberFn = host?.fiber;
  if (typeof fiberFn === 'function') {
    for (let f = fiberFn(card), d = 0; f && d < 12; f = f.return, d++) {
      const p = f.memoizedProps;
      if (!p || typeof p !== 'object') continue;
      if (!explicitCardCid) {
        const fc = p.cascadeId || p.conversationId || p.value?.cascadeId;
        if (typeof fc === 'string' && fc.trim()) explicitCardCid = fc.trim();
      }
      if (!explicitStepId) {
        const metaIdx = host?.stepIndexOfMeta?.(p.step?.metadata || p.metadata);
        const sid = p.requestId
          || p.interactionId
          || p.toolCallId
          || p.step?.metadata?.toolCall?.id
          || p.metadata?.toolCall?.id
          || (Number.isInteger(p.stepIndex) ? `step-${p.stepIndex}` : '')
          || (Number.isInteger(metaIdx) ? `step-${metaIdx}` : '');
        if (typeof sid === 'string' && sid.trim() && sid.trim() !== 'waiting') {
          explicitStepId = sid.trim();
        }
      }
    }
  }

  const expectedPaneCid = paneCid || activeConversationId;
  if (explicitCardCid && expectedPaneCid && explicitCardCid !== expectedPaneCid) {
    return { ok: false, reason: 'cross-conversation', cardCid: explicitCardCid, expectedCid: expectedPaneCid };
  }

  // P0-1: Portal dialog outside conversation panes MUST own both its conversationId AND its stepIdentity!
  const isPortal = !mainPane && !sidePane;
  if (isPortal) {
    if (!explicitCardCid || !explicitStepId) {
      return { ok: false, reason: 'uncertain-portal-identity' };
    }
    if (activeConversationId && explicitCardCid !== activeConversationId) {
      return { ok: false, reason: 'cross-conversation', cardCid: explicitCardCid, expectedCid: activeConversationId };
    }
    return {
      ok: true,
      conversationId: explicitCardCid,
      stepIdentity: explicitStepId,
      dedupKey: `${explicitCardCid}::${explicitStepId}`
    };
  }

  const resolvedCid = explicitCardCid || paneCid || (mainPane ? activeConversationId : '');
  if (!resolvedCid) {
    return { ok: false, reason: 'uncertain-conversation' };
  }

  const exec = host?.getExecutionSummary?.(resolvedCid) || null;
  const fallbackWaitId = (exec?.waiting && typeof exec.waitingStepIdentity === 'string' && exec.waitingStepIdentity !== 'waiting')
    ? exec.waitingStepIdentity.trim()
    : '';
  const resolvedStep = explicitStepId || fallbackWaitId;
  if (!resolvedStep) {
    return { ok: false, reason: 'uncertain-step-identity' };
  }

  return {
    ok: true,
    conversationId: resolvedCid,
    stepIdentity: resolvedStep,
    dedupKey: `${resolvedCid}::${resolvedStep}`
  };
}

export function createAutoAllowGuard(kernel, {
  doc = globalThis.document,
  win = globalThis.window || globalThis,
  observeDelayMs = 80,
  submitDelayMs = 40,
  cooldownMs = 700,
  maxAttemptsPerRequest = 2
} = {}) {
  let disposed = false;
  const historyByIdentity = new Map();
  const pendingTimers = new Set();
  const auditLog = [];

  let observer = null;
  let debounceTimer = null;
  let storeUnsub = null;
  let lastSeenConversationId = '';

  function schedule(fn, ms) {
    if (ms <= 0) {
      if (!disposed) fn();
      return null;
    }
    const id = setTimeout(() => {
      pendingTimers.delete(id);
      if (!disposed) fn();
    }, ms);
    id?.unref?.();
    pendingTimers.add(id);
    return id;
  }

  function clearAllTimers() {
    if (debounceTimer) { clearTimeout(debounceTimer); debounceTimer = null; }
    for (const t of pendingTimers) clearTimeout(t);
    pendingTimers.clear();
  }

  function recordAudit(payload) {
    auditLog.push(payload);
    if (auditLog.length > 64) auditLog.shift();
    if (payload.event === 'approved') {
      void kernel.rpc('autoAllow.audit', {
        conversationId: payload.conversationId,
        stepIdentity: payload.stepIdentity,
        actionKind: payload.optionKind || payload.mode,
        summary: payload.summary || '',
        scope: payload.scope,
        turboOnly: payload.turboOnly
      }).catch(() => {});
    }
  }

  function verifyLiveGates(card, expectedCid, s) {
    if (disposed || kernel.settingsReady === false || s.enabled === false || !s.autoAllow) {
      return { ok: false, reason: kernel.settingsReady === false ? 'settings-unhydrated' : 'disabled' };
    }
    if (!isElementVisible(card, win) || isExcludedTarget(card)) return { ok: false, reason: 'hidden-or-excluded' };
    if (isDestructiveModal(card, win)) return { ok: false, reason: 'destructive-blocked' };

    const activeCid = kernel.host?.currentConversationId?.() || '';
    const idRes = resolveApprovalIdentity(card, { activeConversationId: activeCid, host: kernel.host });
    if (!idRes.ok) return idRes;
    if (expectedCid && idRes.conversationId !== expectedCid) {
      return { ok: false, reason: 'cross-conversation' };
    }

    const turboOnly = s.autoAllowTurboOnly !== false;
    if (turboOnly && !isTurboModeActive(card, doc, { win, targetConversationId: idRes.conversationId, host: kernel.host })) {
      return { ok: false, reason: 'not-turbo' };
    }
    return idRes;
  }

  function processMatch(match) {
    const s = kernel.settings;
    if (disposed || kernel.settingsReady === false || s.enabled === false || !s.autoAllow) return false;

    const activeCid = kernel.host?.currentConversationId?.() || '';
    const identity = verifyLiveGates(match.card, '', s);
    if (!identity.ok) {
      recordAudit({ event: 'skipped', reason: identity.reason, activeCid });
      return false;
    }

    const scope = s.autoAllowScope === 'once' ? 'once' : 'session';
    const chosen = selectApprovalOption(match, scope);
    if (!chosen?.el || !isElementVisible(chosen.el, win) || isElementDisabled(chosen.el) || isExcludedTarget(chosen.el)) {
      recordAudit({ event: 'skipped', reason: 'no-safe-option', conversationId: identity.conversationId, stepIdentity: identity.stepIdentity });
      return false;
    }

    const dedupKey = `${identity.conversationId}::${identity.stepIdentity}`;
    const nowMs = Date.now();
    const rec = historyByIdentity.get(dedupKey);
    if (rec) {
      if (rec.completed || rec.attempts >= maxAttemptsPerRequest) return false;
      if (nowMs - rec.lastAt < cooldownMs) return false;
    }

    const nextRec = {
      attempts: (rec?.attempts || 0) + 1,
      lastAt: nowMs,
      completed: false
    };
    historyByIdentity.set(dedupKey, nextRec);
    while (historyByIdentity.size > 256) {
      historyByIdentity.delete(historyByIdentity.keys().next().value);
    }

    const expectedCid = identity.conversationId;
    const expectedStep = identity.stepIdentity;

    schedule(() => {
      const liveSettings = kernel.settings;
      const gate1 = verifyLiveGates(match.card, expectedCid, liveSettings);
      if (!gate1.ok || gate1.stepIdentity !== expectedStep) return;

      const liveMatch = classifyApprovalCard(match.card, { win });
      if (!liveMatch || liveMatch.mode !== match.mode) return;

      const liveScope = liveSettings.autoAllowScope === 'once' ? 'once' : 'session';
      const liveChosen = selectApprovalOption(liveMatch, liveScope);
      if (!liveChosen?.el || !isElementVisible(liveChosen.el, win) || isElementDisabled(liveChosen.el)) return;

      const summary = normText(match.card.textContent).slice(0, 180);

      if (liveMatch.mode === 'inline') {
        nextRec.completed = true;
        liveChosen.el.click();
        recordAudit({
          event: 'approved',
          mode: 'inline',
          optionKind: 'once',
          scope: liveScope,
          turboOnly: liveSettings.autoAllowTurboOnly !== false,
          conversationId: expectedCid,
          stepIdentity: expectedStep,
          summary
        });
        return;
      }

      // Two-step options + Submit flow
      if (!liveChosen.selected) {
        liveChosen.el.click();
      }

      schedule(() => {
        // P0-1 HARD PRE-SUBMIT VERIFICATION:
        // Re-read live settings, card identity, AND the ACTUAL DOM-selected option!
        const s2 = kernel.settings;
        const gate2 = verifyLiveGates(match.card, expectedCid, s2);
        if (!gate2.ok || gate2.stepIdentity !== expectedStep) {
          recordAudit({ event: 'aborted', reason: gate2.reason || 'identity-drift', conversationId: expectedCid, stepIdentity: expectedStep });
          return;
        }
        const m2 = classifyApprovalCard(match.card, { win });
        if (!m2 || m2.mode !== 'options' || !m2.submitBtn) return;
        if (!isElementVisible(m2.submitBtn, win) || isElementDisabled(m2.submitBtn)) return;

        const scope2 = s2.autoAllowScope === 'once' ? 'once' : 'session';
        const expectedChosen2 = selectApprovalOption(m2, scope2);
        const selectedOptions = (m2.options || []).filter(o => o.selected);

        // Require exact single DOM-confirmed selection matching the currently allowed scope!
        if (selectedOptions.length !== 1) {
          recordAudit({
            event: 'aborted',
            reason: selectedOptions.length === 0 ? 'selection-unconfirmed' : 'ambiguous-selection',
            conversationId: expectedCid,
            stepIdentity: expectedStep
          });
          return;
        }
        const actualSelected = selectedOptions[0];
        const kindAllowed = scope2 === 'once'
          ? actualSelected.kind === 'once'
          : (actualSelected.kind === 'once' || actualSelected.kind === 'session');
        if (
          !kindAllowed
          || actualSelected.disabled
          || isExcludedTarget(actualSelected.el)
          || (expectedChosen2 && actualSelected.kind !== expectedChosen2.kind)
        ) {
          recordAudit({
            event: 'aborted',
            reason: 'selected-option-disallowed',
            selectedKind: actualSelected.kind,
            scope: scope2,
            conversationId: expectedCid,
            stepIdentity: expectedStep
          });
          return;
        }

        nextRec.completed = true;
        m2.submitBtn.click();
        recordAudit({
          event: 'approved',
          mode: 'options',
          optionKind: actualSelected.kind,
          scope: scope2,
          turboOnly: s2.autoAllowTurboOnly !== false,
          conversationId: expectedCid,
          stepIdentity: expectedStep,
          summary
        });
      }, submitDelayMs);
    }, observeDelayMs);

    return true;
  }

  function sweep() {
    if (disposed || kernel.settingsReady === false || kernel.settings.enabled === false || !kernel.settings.autoAllow) return 0;
    const cards = findApprovalCards(doc, { win });
    let triggered = 0;
    for (const m of cards) {
      if (processMatch(m)) triggered++;
    }
    return triggered;
  }

  function scheduleSweep() {
    if (disposed || debounceTimer || kernel.settingsReady === false) return;
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      sweep();
    }, 60);
    debounceTimer?.unref?.();
  }

  function ensureObserver() {
    if (observer || !doc?.body || typeof MutationObserver !== 'function') return;
    observer = new MutationObserver(records => {
      if (disposed || kernel.settingsReady === false || kernel.settings.enabled === false || !kernel.settings.autoAllow) return;
      if (!isHyperSelfMutation(records)) scheduleSweep();
    });
    observer.observe(doc.body, {
      childList: true,
      characterData: true,
      subtree: true,
      attributes: true,
      attributeFilter: [...AUTO_ALLOW_OBSERVED_ATTRS]
    });
  }

  function sync(s = kernel.settings) {
    if (disposed) return;
    if (kernel.settingsReady === false || s.enabled === false || !s.autoAllow) {
      observer?.disconnect?.();
      observer = null;
      clearAllTimers();
      return;
    }

    ensureObserver();
    const curCid = kernel.host?.currentConversationId?.() || '';
    if (curCid !== lastSeenConversationId) {
      lastSeenConversationId = curCid;
      clearAllTimers();
    }

    sweep();

    if (!storeUnsub && kernel.host?.onStoreUpdate) {
      storeUnsub = kernel.host.onStoreUpdate(() => {
        if (disposed || kernel.settingsReady === false || !kernel.settings.autoAllow) return;
        const cid = kernel.host?.currentConversationId?.() || '';
        const exec = cid ? kernel.host?.getExecutionSummary?.(cid) : null;
        if (exec?.waiting || cid !== lastSeenConversationId) {
          lastSeenConversationId = cid;
          sweep();
        }
      });
    }
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    observer?.disconnect?.();
    observer = null;
    storeUnsub?.();
    storeUnsub = null;
    clearAllTimers();
  }

  return {
    sweep,
    getAuditLog: () => [...auditLog],
    sync,
    dispose
  };
}
