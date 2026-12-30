// agy-hyper Right Overview Cards & Smart Keep-Open (Stage 2A: #8, #22, #23)
// - #8 progress: single Shadow DOM <agy-hyper-progress> displaying JSONL steps/focus/tools + task.md checklist +
//      stale indicator + live TTFT/TPS sparkline + stream-stall warning (supports both 'in_progress' & 'running' task status)
// - #22 keepOverviewOpen: respects settingsReady gate, handles route change & panel remount, honors user manual close in session
// - #23 overviewQuota: single Shadow DOM <agy-hyper-quota> sharing QuotaStore with <agy-hyper-hud>
// - Self-mutation filter + data-signature diffing: ZERO idle 140ms re-render loop!

import { isHyperSelfMutation } from './bootstrap.js';
import { getSharedQuotaStore } from './composer-hud.js';

const STREAM_STALL_RE = /stream\s+idle\s+timeout|stream\s+reading\s+error\b.*(?:unexpected\s+eof|context\s+deadline\s+exceeded|idle\s+timeout)/i;

const CARD_SHADOW_CSS = `
:host{display:block;width:100%;box-sizing:border-box;margin-bottom:8px;font:12px/1.45 var(--font-sans,system-ui,sans-serif);color:var(--foreground,#f8fafc)}
.card{border:1px solid var(--border,rgba(148,163,184,.22));background:color-mix(in srgb,var(--card,#18181b) 72%,transparent);border-radius:10px;padding:10px 11px;display:flex;flex-direction:column;gap:8px}
.head{display:flex;align-items:center;justify-content:space-between;gap:8px;font-weight:600;font-size:12px}
.badge{display:inline-flex;align-items:center;padding:1px 6px;border-radius:999px;font-size:10.5px;font-weight:500;background:color-mix(in srgb,var(--primary,#3b82f6) 15%,transparent);color:var(--primary,#3b82f6)}
.badge[data-tone="stale"],.badge[data-tone="warning"]{background:color-mix(in srgb,var(--warning,#f59e0b) 16%,transparent);color:var(--warning,#f59e0b)}
.badge[data-tone="error"]{background:color-mix(in srgb,var(--destructive,#ef4444) 16%,transparent);color:var(--destructive,#ef4444)}
.focus{font-size:11.5px;color:var(--secondary-foreground,#cbd5e1);word-break:break-word}
.bar{height:4px;border-radius:999px;background:var(--secondary,#334155);overflow:hidden}
.bar-fill{height:100%;border-radius:999px;background:var(--primary,#3b82f6);transition:width 200ms ease}
.list{display:flex;flex-direction:column;gap:4px;max-height:170px;overflow-y:auto}
.task{display:flex;align-items:flex-start;gap:6px;font-size:11.5px;color:var(--muted-foreground,#94a3b8)}
.task[data-status="complete"]{opacity:.68;text-decoration:line-through}
.task[data-status="in_progress"],.task[data-status="running"]{color:var(--foreground,#f8fafc);font-weight:500}
.tools{display:flex;flex-wrap:wrap;gap:4px}
.tool{font-size:10.5px;padding:1px 5px;border-radius:4px;background:var(--secondary,#1e293b);color:var(--muted-foreground,#94a3b8);font-family:var(--font-mono,monospace)}
.pool{display:flex;flex-direction:column;gap:4px}
.pool-row{display:flex;justify-content:space-between;font-size:11.5px;font-variant-numeric:tabular-nums}
.muted{color:var(--muted-foreground,#94a3b8);font-size:11px}
button.act{border:1px solid var(--border,#334155);background:transparent;color:var(--muted-foreground,#94a3b8);border-radius:5px;padding:2px 7px;font:11px var(--font-sans,sans-serif);cursor:pointer}
button.act:hover{color:var(--foreground,#f8fafc);background:var(--secondary,#1e293b)}
`.trim();

function syncOverviewShadowStyle(el) {
  const sr = el?.shadowRoot;
  if (!sr) return;
  let st = sr.querySelector('style');
  if (!st) {
    st = el.ownerDocument.createElement('style');
    sr.insertBefore(st, sr.firstChild || null);
  }
  if (st.textContent !== CARD_SHADOW_CSS) st.textContent = CARD_SHADOW_CSS;
}

function formatCompactResetOverview(resetMs, lang = 'zh-CN') {
  if (!Number.isFinite(resetMs) || resetMs <= 0) return '';
  const diff = resetMs - Date.now();
  if (diff <= 0) return '';
  const totalMin = Math.max(1, Math.ceil(diff / 60000));
  const days = Math.floor(totalMin / 1440);
  const hours = Math.floor((totalMin % 1440) / 60);
  const mins = totalMin % 60;
  if (String(lang || '').startsWith('zh')) {
    if (days > 0) return hours > 0 ? `${days}天${hours}时` : `${days}天`;
    if (hours > 0) return mins > 0 ? `${hours}时${mins}分` : `${hours}时`;
    return `${mins}分`;
  }
  if (days > 0) return hours > 0 ? `${days}d ${hours}h` : `${days}d`;
  if (hours > 0) return mins > 0 ? `${hours}h ${mins}m` : `${hours}h`;
  return `${mins}m`;
}

function defineOverviewCustomElements(win) {
  const ce = win?.customElements;
  const Base = win?.HTMLElement;
  if (!ce || !Base) return false;
  for (const tag of ['agy-hyper-progress', 'agy-hyper-quota']) {
    if (!ce.get(tag)) {
      ce.define(tag, class extends Base {
        constructor() {
          super();
          const root = this.attachShadow({ mode: 'open' });
          const style = this.ownerDocument.createElement('style');
          style.textContent = CARD_SHADOW_CSS;
          const wrap = this.ownerDocument.createElement('div');
          root.appendChild(style);
          root.appendChild(wrap);
          this._wrap = wrap;
        }
      });
    }
  }
  return true;
}

export function resolveOverviewScrollHost(panel, win) {
  if (!panel) return null;
  const trigger = panel.querySelector?.('[data-testid="overview-panel-customize-trigger"]');
  const rows = [...(panel.querySelectorAll?.('[data-testid^="overview-panel-row-"], [data-testid="subagent-group-collapsible"]') || [])];
  const isScrollable = node => {
    if (!node || (trigger && node.contains?.(trigger))) return false;
    const ovY = win?.getComputedStyle?.(node)?.overflowY || '';
    const cls = String(node.className || '');
    return /^(auto|scroll|overlay)$/.test(ovY) || /\boverflow(?:-y)?-(?:auto|scroll)\b/.test(cls);
  };
  if (rows.length) {
    for (let cur = rows[0].parentElement; cur && cur !== panel; cur = cur.parentElement) {
      if (rows.every(r => cur.contains?.(r)) && isScrollable(cur)) return cur;
    }
  }
  for (const child of panel.children || []) {
    if (isScrollable(child)) return child;
  }
  return panel;
}

function buildSparklineSvg(doc, values) {
  const pts = values.filter(v => Number.isFinite(v) && v > 0).slice(-12);
  if (pts.length < 2) return null;
  const w = 120, h = 22;
  const min = Math.min(...pts) * 0.8;
  const max = Math.max(...pts, min + 1);
  const coords = pts.map((v, idx) => {
    const x = 2 + (idx / (pts.length - 1)) * (w - 4);
    const y = h - 2 - ((v - min) / (max - min)) * (h - 4);
    return `${x.toFixed(1)},${y.toFixed(1)}`;
  });
  const ns = 'http://www.w3.org/2000/svg';
  const svg = doc.createElementNS ? doc.createElementNS(ns, 'svg') : doc.createElement('svg');
  svg.setAttribute('width', String(w));
  svg.setAttribute('height', String(h));
  svg.setAttribute('viewBox', `0 0 ${w} ${h}`);
  const poly = doc.createElementNS ? doc.createElementNS(ns, 'polyline') : doc.createElement('polyline');
  poly.setAttribute('fill', 'none');
  poly.setAttribute('stroke', 'var(--primary,#3b82f6)');
  poly.setAttribute('stroke-width', '1.6');
  poly.setAttribute('stroke-linecap', 'round');
  poly.setAttribute('stroke-linejoin', 'round');
  poly.setAttribute('points', coords.join(' '));
  svg.appendChild(poly);
  return svg;
}

export function normalizeTaskStatus(rawStatus) {
  if (rawStatus === 'complete' || rawStatus === 'done') return 'complete';
  if (rawStatus === 'in_progress' || rawStatus === 'running') return 'in_progress';
  return 'pending';
}

export function createOverviewCards(kernel, {
  doc = globalThis.document,
  win = globalThis.window || globalThis
} = {}) {
  let disposed = false;
  const hasCustomEls = defineOverviewCustomElements(win);
  const quotaStore = getSharedQuotaStore(kernel);

  let progressEl = null;
  let quotaEl = null;
  const progressDataByConv = new Map();
  const metricsDataByConv = new Map();

  let desiredOpenInSession = null;
  const manualCloseConversations = new Set();
  let remountObserver = null;
  let routerUnsub = null;
  let pollTimer = null;

  const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
  const sigOpt = ctrl ? { capture: true, signal: ctrl.signal } : true;

  function recordManualToggleIntent() {
    const ov = kernel.host?.getOverview?.();
    const cid = ov?.cascadeId || kernel.host?.currentConversationId?.() || '';
    if (!ov) return;
    if (ov.isPanelVisible || ov.isOpen !== false) {
      desiredOpenInSession = false;
      if (cid) manualCloseConversations.add(cid);
    } else {
      desiredOpenInSession = true;
      manualCloseConversations.clear();
    }
  }

  function onCaptureClick(e) {
    if (disposed || kernel.settings.enabled === false) return;
    if (e.target?.closest?.('[data-testid="toggle-overview-panel"]')) {
      recordManualToggleIntent();
      return;
    }
    const navLink = e.target?.closest?.('a[href^="/c/"]');
    if (navLink && kernel.settingsReady !== false && kernel.settings.keepOverviewOpen) {
      const ov = kernel.host?.getOverview?.();
      if (ov && desiredOpenInSession !== false && (ov.isPanelVisible || ov.isOpen)) {
        desiredOpenInSession = true;
      }
    }
  }

  function onCaptureKeyDown(e) {
    if (disposed || kernel.settings.enabled === false || e.defaultPrevented || e.repeat) return;
    if (!e.altKey || e.shiftKey) return;
    const hasMod = Boolean(e.ctrlKey) !== Boolean(e.metaKey);
    if (hasMod && (e.code === 'KeyO' || String(e.key || '').toLowerCase() === 'o')) {
      recordManualToggleIntent();
    }
  }

  doc?.addEventListener?.('click', onCaptureClick, sigOpt);
  doc?.addEventListener?.('keydown', onCaptureKeyDown, sigOpt);

  function enforceOverviewKeepOpen(s = kernel.settings) {
    if (disposed || kernel.settingsReady === false || s.enabled === false || (!s.keepOverviewOpen && !s.pinOverview)) return;
    const ov = kernel.host?.getOverview?.();
    const cid = kernel.host?.currentConversationId?.();
    if (!ov || !cid || ov.cascadeId !== cid) return;
    if (desiredOpenInSession === false || manualCloseConversations.has(cid)) return;

    if (ov.isPanelVisible) {
      if (desiredOpenInSession === null) desiredOpenInSession = true;
      return;
    }
    if (s.pinOverview && ov.breakpoint === 'small' && typeof ov.setBreakpoint === 'function') {
      try { ov.setBreakpoint('medium', cid); } catch {}
    }
    if (desiredOpenInSession === true && ov.presentation !== 'dropdown') {
      try { ov.togglePanel?.(); } catch {}
    }
  }

  async function fetchProgressForActive({ force = false } = {}) {
    const cid = kernel.host?.currentConversationId?.();
    if (!cid || disposed) return;
    try {
      const [prog, met] = await Promise.all([
        kernel.fetchConversationProgress(cid, { force }),
        kernel.fetchConversationMetrics(cid, { force })
      ]);
      if (prog) progressDataByConv.set(cid, prog);
      if (met) metricsDataByConv.set(cid, met);
      renderCards();
    } catch {}
  }

  function countStreamStalls(metrics) {
    const events = Array.isArray(metrics?.usageEvents) ? metrics.usageEvents : [];
    let stalls = 0;
    for (const ev of events) {
      if (STREAM_STALL_RE.test(String(ev?.error || ''))) stalls++;
      for (const re of Array.isArray(ev?.retryErrors) ? ev.retryErrors : []) {
        if (STREAM_STALL_RE.test(String(re || ''))) stalls++;
      }
    }
    return stalls;
  }

  function renderProgressCard(el, cid) {
    const prog = progressDataByConv.get(cid);
    const met = metricsDataByConv.get(cid);
    const uiText = kernel.uiText;
    const lang = kernel.settings.language || 'zh-CN';

    const tasks = Array.isArray(prog?.tasks) ? prog.tasks : [];
    const focus = String(prog?.focus || met?.focus || '').trim();
    const tools = Array.isArray(prog?.recentTools) ? prog.recentTools : [];
    const stalls = countStreamStalls(met);
    const tpsSeries = (Array.isArray(met?.usageEvents) ? met.usageEvents : [])
      .filter(e => e.kind === 'generation' && Number(e.tps) > 0)
      .map(e => Number(e.tps));

    // Signature diffing: ZERO DOM mutations when data has not changed!
    const sig = JSON.stringify({
      cid,
      lang,
      focus,
      stale: Boolean(prog?.stale),
      completed: prog?.completedTasks || 0,
      total: prog?.totalTasks || tasks.length,
      tasks: tasks.slice(0, 12).map(t => [normalizeTaskStatus(t.status), t.title || t.text || '']),
      tools: tools.map(t => t.toolName || ''),
      stalls,
      tps: prog?.tps ?? met?.telemetry?.avgTps ?? null,
      series: tpsSeries.slice(-12)
    });
    if (el._lastSig === sig) return;
    el._lastSig = sig;

    const wrap = el._wrap || el;
    while (wrap.firstChild) wrap.removeChild(wrap.firstChild);

    if (!tasks.length && !focus && !tools.length && !tpsSeries.length && !stalls) return;

    const card = doc.createElement('section');
    card.className = 'card';
    card.setAttribute('data-testid', 'ah-overview-progress-card');

    const head = doc.createElement('div');
    head.className = 'head';
    const title = doc.createElement('span');
    title.textContent = uiText('任务进度', 'Task Progress');
    head.appendChild(title);

    const rightBadges = doc.createElement('div');
    rightBadges.style.cssText = 'display:inline-flex;align-items:center;gap:4px';
    if (stalls > 0) {
      const sb = doc.createElement('span');
      sb.className = 'badge';
      sb.setAttribute('data-tone', 'error');
      sb.setAttribute('data-testid', 'ah-stream-stall-warning');
      sb.textContent = uiText(`断流重试 ${stalls}`, `Stall ×${stalls}`);
      rightBadges.appendChild(sb);
    }
    if (prog?.stale) {
      const st = doc.createElement('span');
      st.className = 'badge';
      st.setAttribute('data-tone', 'stale');
      st.textContent = uiText('陈旧', 'Stale');
      rightBadges.appendChild(st);
    } else if (tasks.length > 0) {
      const cnt = doc.createElement('span');
      cnt.className = 'badge';
      cnt.textContent = `${prog.completedTasks || 0}/${prog.totalTasks || tasks.length}`;
      rightBadges.appendChild(cnt);
    }
    head.appendChild(rightBadges);
    card.appendChild(head);

    if (focus) {
      const fEl = doc.createElement('div');
      fEl.className = 'focus';
      fEl.textContent = focus;
      card.appendChild(fEl);
    }

    if (tasks.length > 0) {
      const bar = doc.createElement('div');
      bar.className = 'bar';
      const fill = doc.createElement('div');
      fill.className = 'bar-fill';
      const pct = Math.round(((prog.completedTasks || 0) / Math.max(1, tasks.length)) * 100);
      fill.style.width = `${pct}%`;
      bar.appendChild(fill);
      card.appendChild(bar);

      const list = doc.createElement('div');
      list.className = 'list';
      for (const t of tasks.slice(0, 12)) {
        const normStatus = normalizeTaskStatus(t.status);
        const row = doc.createElement('div');
        row.className = 'task';
        row.setAttribute('data-status', normStatus);
        const mark = normStatus === 'complete' ? '✓' : normStatus === 'in_progress' ? '▸' : '○';
        row.textContent = `${mark} ${String(t.title || t.text || '')}`;
        list.appendChild(row);
      }
      card.appendChild(list);
    }

    const lastTps = prog?.tps ?? tpsSeries.at(-1) ?? met?.telemetry?.avgTps ?? null;
    if (tpsSeries.length >= 2 || lastTps) {
      const spRow = doc.createElement('div');
      spRow.style.cssText = 'display:flex;align-items:center;justify-content:space-between;gap:8px';
      const lbl = doc.createElement('span');
      lbl.className = 'muted';
      lbl.textContent = lastTps ? `${Number(lastTps).toFixed(1)} tok/s` : '';
      spRow.appendChild(lbl);
      const spark = buildSparklineSvg(doc, tpsSeries);
      if (spark) spRow.appendChild(spark);
      card.appendChild(spRow);
    }

    if (tools.length > 0) {
      const tw = doc.createElement('div');
      tw.className = 'tools';
      for (const tool of tools) {
        const chip = doc.createElement('span');
        chip.className = 'tool';
        chip.textContent = String(tool.toolName || 'tool');
        tw.appendChild(chip);
      }
      card.appendChild(tw);
    }

    wrap.appendChild(card);
  }

  function renderQuotaCard(el) {
    syncOverviewShadowStyle(el);
    const s = kernel.settings;
    const uiText = kernel.uiText;
    const lang = s.language || 'zh-CN';
    const pools = quotaStore.getVisiblePools(s);
    const sig = JSON.stringify({
      lang,
      hideClaude: Boolean(s.hideClaudeQuota),
      pools: pools.map(p => [
        p.key,
        p.displayName,
        p.fiveH ? Math.round(p.fiveH.fraction * 100) : null,
        p.fiveH ? formatCompactResetOverview(p.fiveH.resetTimeMs, lang) : '',
        p.weekly ? Math.round(p.weekly.fraction * 100) : null,
        p.weekly ? formatCompactResetOverview(p.weekly.resetTimeMs, lang) : ''
      ])
    });
    if (el._lastSig === sig) return;
    el._lastSig = sig;

    const wrap = el._wrap || el;
    while (wrap.firstChild) wrap.removeChild(wrap.firstChild);

    const card = doc.createElement('section');
    card.className = 'card';
    card.setAttribute('data-testid', 'ah-overview-quota-card');

    const head = doc.createElement('div');
    head.className = 'head';
    const title = doc.createElement('span');
    title.textContent = uiText('模型额度池', 'Quota Pools');
    const btn = doc.createElement('button');
    btn.type = 'button';
    btn.className = 'act';
    btn.textContent = uiText('刷新', 'Refresh');
    btn.addEventListener('click', () => { void quotaStore.refresh({ forceRefresh: true }); });
    head.appendChild(title);
    head.appendChild(btn);
    card.appendChild(head);

    if (!pools.length) {
      const m = doc.createElement('div');
      m.className = 'muted';
      m.textContent = uiText('额度暂不可用（切号或离线保护中）', 'Quota unavailable');
      card.appendChild(m);
    } else {
      for (const pool of pools) {
        const pBox = doc.createElement('div');
        pBox.className = 'pool';
        for (const b of [pool.fiveH, pool.weekly].filter(Boolean)) {
          const pct = Math.round(b.fraction * 100);
          const toneColor = pct < 20
            ? 'var(--error,var(--destructive,#ef4444))'
            : pct < 50
              ? 'var(--warning,#f59e0b)'
              : 'var(--success,#22c55e)';
          const rst = formatCompactResetOverview(b.resetTimeMs, lang);
          const row = doc.createElement('div');
          row.className = 'pool-row';
          const l = doc.createElement('span');
          l.textContent = `${pool.displayName} (${b.window === 'weekly' ? uiText('周', 'W') : '5h'})`;
          const rWrap = doc.createElement('span');
          rWrap.style.cssText = 'display:inline-flex;align-items:center;gap:6px';
          if (rst) {
            const rstEl = doc.createElement('span');
            rstEl.className = 'muted';
            rstEl.textContent = rst;
            rWrap.appendChild(rstEl);
          }
          const r = doc.createElement('span');
          r.style.cssText = `font-weight:600;color:${toneColor}`;
          r.textContent = `${pct}%`;
          rWrap.appendChild(r);
          row.appendChild(l);
          row.appendChild(rWrap);
          pBox.appendChild(row);

          const bar = doc.createElement('div');
          bar.className = 'bar';
          const fill = doc.createElement('div');
          fill.className = 'bar-fill';
          fill.style.width = `${pct}%`;
          fill.style.background = toneColor;
          bar.appendChild(fill);
          pBox.appendChild(bar);
        }
        card.appendChild(pBox);
      }
    }

    wrap.appendChild(card);
  }

  function renderCards() {
    if (disposed || !doc?.querySelector) return;
    const s = kernel.settings;
    const panel = doc.querySelector('[data-testid="overview-panel"]');
    const host = panel && s.enabled !== false ? resolveOverviewScrollHost(panel, win) : null;

    if (!host) {
      progressEl?.remove?.(); progressEl = null;
      quotaEl?.remove?.(); quotaEl = null;
      return;
    }

    const cid = kernel.host?.currentConversationId?.() || '';

    if (s.overviewQuota) {
      if (!quotaEl || !quotaEl.isConnected || quotaEl.parentElement !== host) {
        quotaEl?.remove?.();
        quotaEl = doc.createElement(hasCustomEls ? 'agy-hyper-quota' : 'div');
        quotaEl.setAttribute('data-agy-hyper-root', 'overview-quota');
        host.insertBefore(quotaEl, host.firstChild || null);
      }
      renderQuotaCard(quotaEl);
    } else if (quotaEl) {
      quotaEl.remove?.(); quotaEl = null;
    }

    if (s.progress && cid) {
      if (!progressEl || !progressEl.isConnected || progressEl.parentElement !== host) {
        progressEl?.remove?.();
        progressEl = doc.createElement(hasCustomEls ? 'agy-hyper-progress' : 'div');
        progressEl.setAttribute('data-agy-hyper-root', 'overview-progress');
        host.insertBefore(progressEl, quotaEl || host.firstChild || null);
      }
      renderProgressCard(progressEl, cid);
    } else if (progressEl) {
      progressEl.remove?.(); progressEl = null;
    }
  }

  const unsubQuota = quotaStore.subscribe(() => renderCards());
  const unsubInvalid = kernel.bus.on('conversation:invalidated', data => {
    if (data?.conversationId && data.conversationId === kernel.host?.currentConversationId?.()) {
      void fetchProgressForActive({ force: true });
    }
  });

  function sync(s = kernel.settings) {
    if (disposed) return;
    enforceOverviewKeepOpen(s);
    renderCards();

    if (!routerUnsub) {
      const r = kernel.host?.getRouter?.();
      if (typeof r?.subscribe === 'function') {
        const subBefore = r.subscribe('onBeforeNavigate', () => {
          const ov = kernel.host?.getOverview?.();
          if (ov && desiredOpenInSession !== false && ov.isPanelVisible) {
            desiredOpenInSession = true;
          }
        });
        const subResolved = r.subscribe('onResolved', () => {
          enforceOverviewKeepOpen();
          void fetchProgressForActive();
        });
        routerUnsub = () => {
          try { subBefore?.(); } catch {}
          try { subResolved?.(); } catch {}
        };
      }
    }

    if (!remountObserver && doc?.body && typeof MutationObserver === 'function') {
      let timer = null;
      remountObserver = new MutationObserver(records => {
        // Ignore all mutations originating from Hyper's own elements!
        if (disposed || timer || isHyperSelfMutation(records)) return;
        timer = setTimeout(() => {
          timer = null;
          if (disposed) return;
          enforceOverviewKeepOpen();
          renderCards();
        }, 140);
      });
      remountObserver.observe(doc.body, { childList: true, subtree: true });
    }

    void fetchProgressForActive();
    if (!pollTimer) {
      pollTimer = setInterval(() => {
        if (!disposed && !doc?.hidden && kernel.settings.enabled !== false && kernel.settings.progress) {
          void fetchProgressForActive();
        }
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
    routerUnsub?.();
    routerUnsub = null;
    remountObserver?.disconnect?.();
    remountObserver = null;
    unsubQuota();
    unsubInvalid();
    progressEl?.remove?.(); progressEl = null;
    quotaEl?.remove?.(); quotaEl = null;
  }

  return {
    enforceOverviewKeepOpen,
    renderCards,
    sync,
    dispose
  };
}
