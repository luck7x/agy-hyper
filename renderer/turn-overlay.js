// agy-hyper Unified Turn Overlay, Stage Folding, Tilde Fix, Branching & Safe Message Edit
// (Stage 2A: #3, #5, #15, #16, #17, #18, #19, #20)
// - Unified IntersectionObserver (rootMargin: '400px 0px') across all 3 conversation containers + reused-DOM identity re-check
// - #3 stageUpdates: non-invasive data-ah-stage-folded="1" CSS folding (0 DOM reparenting!) + reply-bound Copy filter
// - #5 singleTildeFix: streaming-safe (markdownSourceHash, delNodeCount) lexer preserving ~~strikethrough~~ & code/math
// - #15 timing (reversible Worked for Xs rewrite + compaction turn anchor), #16 toolDetails, #17 turnMeta, #20 subagentTelemetry
// - #18 responseBranch: forkPoint + /invoked subagents/i-only forkViaSideQuestion (trajectoryType: 22) + finally cleanup warning + Markdown export
// - #19 messageEdit: 100% non-invasive inline edit overlay (NEVER moves host React composer!) + non-atomic recovery banner

import { isHyperSelfMutation } from './bootstrap.js';
import { formatCompactTokens } from './composer-hud.js';
import { isAutoCommitTrajectory, validateMentionItems } from './host-bridge.js';

export const CONVERSATION_CONTAINERS_SEL = '[data-testid="conversation-view"], [data-testid="side-question-tab-conversation"], [data-testid="subagent-tab-conversation"]';

const WORKED_FOR_RE = /^(?:Worked for\b|用时(?:\s|$)|用時(?:\s|$)|处理用时(?:\s|$)|已工作(?:\s|$)|Durée\s*:|作業時間|작업 시간|Bearbeitungszeit|Tiempo de trabajo|Время работы)/i;

// Fast deterministic 32-bit FNV-1a hash for streaming Markdown comparison
export function fnv1aHash32(str) {
  let h = 0x811c9dc5;
  const s = String(str ?? '');
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

function normalizeTildeSpanText(raw) {
  return String(raw ?? '').replace(/\s+/g, ' ').trim();
}

/**
 * Lexes raw Markdown source for `~single~`, `~~double~~`, and `<del>html</del>` spans,
 * skipping fenced code blocks, inline backticks, `$...$`/`$$...$$` math, `[label](url)` destinations, and `<autolinks>`.
 */
export function scanMarkdownDelSpans(rawMarkdown) {
  const src = String(rawMarkdown ?? '');
  const n = src.length;
  const spans = [];
  const stack = [];
  const isSpace = ch => !ch || /\s/.test(ch);
  const isPunct = ch => Boolean(ch && /[!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~]/.test(ch));

  let i = 0;
  let lineStart = true;

  while (i < n) {
    const ch = src[i];

    // Fenced code blocks at line start (``` or ~~~)
    if (lineStart) {
      let sp = i;
      while (sp < n && (src[sp] === ' ' || src[sp] === '\t')) sp++;
      const fc = src[sp];
      if (fc === '`' || fc === '~') {
        let fl = sp;
        while (fl < n && src[fl] === fc) fl++;
        const fenceLen = fl - sp;
        if (fenceLen >= 3) {
          let nl = src.indexOf('\n', fl);
          if (nl === -1) break;
          i = nl + 1;
          while (i < n) {
            let csp = i;
            while (csp < n && (src[csp] === ' ' || src[csp] === '\t')) csp++;
            let cfl = csp;
            while (cfl < n && src[cfl] === fc) cfl++;
            const nextNl = src.indexOf('\n', cfl);
            const restOfLine = src.slice(cfl, nextNl === -1 ? n : nextNl).trim();
            if (cfl - csp >= fenceLen && !restOfLine) {
              i = nextNl === -1 ? n : nextNl + 1;
              break;
            }
            if (nextNl === -1) { i = n; break; }
            i = nextNl + 1;
          }
          lineStart = true;
          continue;
        }
      }
      lineStart = false;
    }

    if (ch === '\n') {
      stack.length = 0;
      lineStart = true;
      i++;
      continue;
    }

    if (ch === '\\' && i + 1 < n) {
      i += 2;
      continue;
    }

    // Inline code span
    if (ch === '`') {
      let k = i;
      while (k < n && src[k] === '`') k++;
      const tickLen = k - i;
      const delim = '`'.repeat(tickLen);
      const closeIdx = src.indexOf(delim, k);
      i = closeIdx !== -1 ? closeIdx + tickLen : k;
      continue;
    }

    // Inline/display math $...$ or $$...$$
    if (ch === '$') {
      let k = i;
      while (k < n && src[k] === '$') k++;
      const dLen = k - i;
      if (dLen === 1 || dLen === 2) {
        let p = k;
        let found = -1;
        while (p < n) {
          if (src[p] === '\\' && p + 1 < n) { p += 2; continue; }
          if (dLen === 1 && src[p] === '\n') break;
          if (src[p] === '$') {
            let e = p;
            while (e < n && src[e] === '$') e++;
            if (e - p === dLen) { found = e; break; }
            p = e;
          } else {
            p++;
          }
        }
        i = found !== -1 ? found : k;
        continue;
      }
      i = k;
      continue;
    }

    // Link destination ](url)
    if (ch === ']' && src[i + 1] === '(') {
      let p = i + 2;
      let depth = 1;
      while (p < n && depth > 0) {
        if (src[p] === '\\' && p + 1 < n) { p += 2; continue; }
        if (src[p] === '\n') break;
        if (src[p] === '(') depth++;
        else if (src[p] === ')') depth--;
        p++;
      }
      if (depth === 0) { i = p; continue; }
    }

    // Raw HTML <del>...</del> or <scheme:autolink>
    if (ch === '<') {
      const openDel = /^<del(?:\s[^>]*)?>/i.exec(src.slice(i, i + 64));
      if (openDel) {
        const afterOpen = i + openDel[0].length;
        const closeRel = src.slice(afterOpen).search(/<\/del\s*>/i);
        if (closeRel !== -1) {
          const inner = src.slice(afterOpen, afterOpen + closeRel);
          const closeGt = src.indexOf('>', afterOpen + closeRel);
          spans.push({ kind: 'html', text: normalizeTildeSpanText(inner) });
          i = closeGt !== -1 ? closeGt + 1 : afterOpen + closeRel;
          continue;
        }
      } else {
        const auto = /^<[a-zA-Z][a-zA-Z0-9+.-]{1,31}:[^\s<>]*>/.exec(src.slice(i, i + 512));
        if (auto) { i += auto[0].length; continue; }
      }
    }

    // Tilde runs (~ vs ~~)
    if (ch === '~') {
      let k = i;
      while (k < n && src[k] === '~') k++;
      const runLen = k - i;
      if (runLen === 1 || runLen === 2) {
        const prev = i > 0 ? src[i - 1] : '';
        const next = k < n ? src[k] : '';
        const canOpen = !isSpace(next) && (!isPunct(next) || isSpace(prev) || isPunct(prev) || runLen === 2);
        const canClose = !isSpace(prev) && (!isPunct(prev) || isSpace(next) || isPunct(next) || runLen === 2);
        let matchedIdx = -1;
        if (canClose) {
          for (let s = stack.length - 1; s >= 0; s--) {
            if (stack[s].len === runLen && i > stack[s].bodyStart) { matchedIdx = s; break; }
          }
        }
        if (matchedIdx !== -1) {
          const opener = stack[matchedIdx];
          stack.length = matchedIdx;
          spans.push({
            kind: runLen === 1 ? 'single' : 'double',
            text: normalizeTildeSpanText(src.slice(opener.bodyStart, i))
          });
        } else if (canOpen) {
          stack.push({ len: runLen, bodyStart: k });
        }
      }
      i = k;
      continue;
    }

    i++;
  }

  return spans;
}

export function readMarkdownSourceFromNode(mdRoot, fiberFn = null) {
  if (!mdRoot) return null;
  const attrSrc = mdRoot.getAttribute?.('data-markdown-source');
  if (typeof attrSrc === 'string') return attrSrc;
  try {
    let f = typeof fiberFn === 'function' ? fiberFn(mdRoot) : null;
    if (!f) {
      const key = Object.keys(mdRoot).find(k => k.startsWith('__reactFiber'));
      f = key ? mdRoot[key] : null;
    }
    for (let depth = 0; f && depth < 8; depth++, f = f.return) {
      if (typeof f.memoizedProps?.markdown === 'string') return f.memoizedProps.markdown;
    }
  } catch {}
  return null;
}

/**
 * #5 Streaming-safe single tilde fixer on `[data-markdown-root]`.
 * Re-computes whenever `(markdownSourceHash, delNodeCount, lastDelText)` changes on reused DOM nodes!
 */
export function applySingleTildeFixToRoot(mdRoot, { enabled = true, cache = null, fiberFn = null } = {}) {
  if (!mdRoot || typeof mdRoot.querySelectorAll !== 'function') return { fixed: 0, preserved: 0 };
  const dels = [...mdRoot.querySelectorAll('del')].filter(el => !el.closest?.('code, pre'));

  if (!enabled) {
    for (const d of dels) {
      d.removeAttribute?.('data-ah-single-tilde');
    }
    cache?.delete?.(mdRoot);
    return { fixed: 0, preserved: dels.length };
  }

  if (!dels.length) {
    cache?.delete?.(mdRoot);
    return { fixed: 0, preserved: 0 };
  }

  const markdown = readMarkdownSourceFromNode(mdRoot, fiberFn);
  if (typeof markdown !== 'string') return { fixed: 0, preserved: dels.length };

  const hash = fnv1aHash32(markdown);
  const delCount = dels.length;
  const lastText = normalizeTildeSpanText(dels[delCount - 1]?.textContent);
  const prev = cache?.get?.(mdRoot);

  if (
    prev &&
    prev.hash === hash &&
    prev.delCount === delCount &&
    prev.lastText === lastText &&
    prev.dels.every((el, idx) => el === dels[idx])
  ) {
    return prev.stats;
  }

  const spans = (prev && prev.hash === hash) ? prev.spans : scanMarkdownDelSpans(markdown);
  let cursor = 0;
  let fixed = 0;
  let preserved = 0;
  const exactCount = spans.length === delCount;

  for (let idx = 0; idx < delCount; idx++) {
    const del = dels[idx];
    const domText = normalizeTildeSpanText(del.textContent);
    let matched = null;
    for (let s = cursor; s < spans.length; s++) {
      if (spans[s].text === domText) {
        matched = spans[s];
        cursor = s + 1;
        break;
      }
    }
    if (!matched && exactCount && cursor === idx) {
      matched = spans[idx];
      cursor = idx + 1;
    }
    if (matched?.kind === 'single') {
      del.setAttribute?.('data-ah-single-tilde', '1');
      fixed++;
    } else {
      del.removeAttribute?.('data-ah-single-tilde');
      preserved++;
    }
  }

  const stats = { fixed, preserved };
  cache?.set?.(mdRoot, { hash, delCount, lastText, spans, dels, stats });
  return stats;
}

/**
 * #3 Extracts ONLY the final assistant answer from a turn's steps, filtering out
 * intermediate stage updates that preceded tool invocations.
 */
export function extractFinalResponseFromSteps(steps) {
  if (!Array.isArray(steps) || !steps.length) return { finalText: '', hasIntermediate: false };
  let trailing = [];
  let lastPlannerText = '';
  let hasIntermediate = false;
  let seenAnswerCount = 0;

  for (const item of steps) {
    const c = item?.step?.case;
    const v = item?.step?.value;
    if (!c || c === 'userInput' || c === 'systemMessage' || c === 'checkpoint' || c === 'ephemeralMessage') continue;
    if (c === 'plannerResponse') {
      const text = String(v?.modifiedResponse || v?.response || '').trim();
      const hasTools = Array.isArray(v?.toolCalls) && v.toolCalls.length > 0;
      if (text) {
        lastPlannerText = text;
        seenAnswerCount++;
      }
      if (hasTools) {
        hasIntermediate = true;
        trailing = [];
      } else if (text) {
        if (seenAnswerCount > 1) hasIntermediate = true;
        trailing.push(text);
      }
    } else if (c === 'notifyUser') {
      const text = String(v?.message || '').trim();
      if (text) {
        lastPlannerText = text;
        seenAnswerCount++;
        trailing.push(text);
      }
    } else {
      hasIntermediate = true;
      trailing = [];
    }
  }

  const hasDistinctFinal = trailing.length > 0;
  // When intermediate tool updates occurred but NO trailing final answer exists yet,
  // return finalText: '' so Copy falls through to native Copy rather than copying an early stage update!
  const finalText = (hasDistinctFinal ? trailing.join('\n\n') : (hasIntermediate ? '' : lastPlannerText)).trim();
  return { finalText, hasIntermediate, hasDistinctFinal };
}

/**
 * #3 Segment-aware non-invasive stage updates folder.
 * Defers to native segment `leadingSteps` hook when active; otherwise inspects Fiber segment props
 * or folds leading stage-update blocks preceding tool groups via `data-ah-stage-folded="1"` (0 DOM reparenting!).
 */
export function applyNonInvasiveStageFold(responseEl, {
  enabled = true,
  isRunning = false,
  isAutoSubmitted = false,
  nativeSegmentHookActive = false,
  fiberFn = null,
  doc = globalThis.document,
  uiText = (zh, _en) => zh
} = {}) {
  if (!responseEl || typeof responseEl.querySelectorAll !== 'function') return { foldedCount: 0 };

  const prevFolded = [...(responseEl.querySelectorAll('[data-ah-stage-folded]') || [])];
  const toggleBanner = responseEl.querySelector?.('[data-testid="ah-stage-toggle"]');

  if (!enabled || isAutoSubmitted || isRunning || nativeSegmentHookActive) {
    for (const el of prevFolded) {
      el.removeAttribute('data-ah-stage-folded');
      el.removeAttribute('data-ah-stage-expanded');
    }
    toggleBanner?.remove?.();
    return { foldedCount: 0 };
  }

  const toolGroups = [...(responseEl.querySelectorAll('[data-testid="tool-group-collapsible"], [data-testid="mcp-tool-step"], [data-testid="worked-for-collapsible"]') || [])];
  const textBlocks = [...(responseEl.querySelectorAll('[data-testid="planner-response-text"]') || [])];

  if (!toolGroups.length || textBlocks.length < 2) {
    for (const el of prevFolded) el.removeAttribute('data-ah-stage-folded');
    toggleBanner?.remove?.();
    return { foldedCount: 0 };
  }

  // Prefer Fiber segment/leadingSteps classification on each text block when available
  const intermediateBlocks = [];
  const finalBlock = textBlocks[textBlocks.length - 1];
  const lastToolGroup = toolGroups[toolGroups.length - 1];

  for (let i = 0; i < textBlocks.length - 1; i++) {
    const blk = textBlocks[i];
    if (blk === finalBlock) continue;
    let isLeadingByFiber = null;
    if (typeof fiberFn === 'function') {
      for (let f = fiberFn(blk), d = 0; f && d < 10; f = f.return, d++) {
        const p = f.memoizedProps;
        if (p?.segment && typeof p.segment === 'object') {
          if (typeof p.isLeadingStep === 'boolean') { isLeadingByFiber = p.isLeadingStep; break; }
          if (p.segment.isTail === true || p.segment.isFinalResponse === true) { isLeadingByFiber = false; break; }
        }
      }
    }
    if (isLeadingByFiber === false) continue;
    if (isLeadingByFiber === null && typeof blk.compareDocumentPosition === 'function' && lastToolGroup) {
      const pos = blk.compareDocumentPosition(lastToolGroup);
      if (!(pos & 4 /* DOCUMENT_POSITION_FOLLOWING */)) continue;
    }
    intermediateBlocks.push(blk);
  }

  if (!intermediateBlocks.length) {
    for (const el of prevFolded) el.removeAttribute('data-ah-stage-folded');
    toggleBanner?.remove?.();
    return { foldedCount: 0 };
  }

  const isExpanded = responseEl.getAttribute?.('data-ah-stage-open') === '1';
  for (const blk of intermediateBlocks) {
    blk.setAttribute('data-ah-stage-folded', '1');
    if (isExpanded) blk.setAttribute('data-ah-stage-expanded', '1');
    else blk.removeAttribute('data-ah-stage-expanded');
  }

  if (doc?.createElement) {
    let btn = toggleBanner;
    if (!btn) {
      btn = doc.createElement('button');
      btn.type = 'button';
      btn.setAttribute('data-agy-hyper-root', 'stage-toggle');
      btn.setAttribute('data-testid', 'ah-stage-toggle');
      btn.style.cssText = 'display:inline-flex;align-items:center;gap:5px;margin:2px 0 4px;padding:2px 8px;border-radius:6px;border:1px solid var(--border,rgba(148,163,184,.25));background:transparent;color:var(--muted-foreground,#94a3b8);font:11.5px/1.4 var(--font-sans,sans-serif);cursor:pointer';
      btn.addEventListener('click', e => {
        e.stopPropagation();
        const nextOpen = responseEl.getAttribute('data-ah-stage-open') !== '1';
        if (nextOpen) responseEl.setAttribute('data-ah-stage-open', '1');
        else responseEl.removeAttribute('data-ah-stage-open');
        applyNonInvasiveStageFold(responseEl, { enabled: true, isRunning: false, isAutoSubmitted: false, doc, uiText });
      });
      const anchor = intermediateBlocks[0];
      if (anchor?.parentElement) {
        anchor.parentElement.insertBefore(btn, anchor);
      }
    }
    btn.setAttribute('aria-expanded', isExpanded ? 'true' : 'false');
    btn.textContent = isExpanded
      ? uiText(`收起 ${intermediateBlocks.length} 条阶段汇报`, `Hide ${intermediateBlocks.length} stage updates`)
      : uiText(`展开 ${intermediateBlocks.length} 条阶段汇报`, `Show ${intermediateBlocks.length} stage updates`);
  }

  return { foldedCount: intermediateBlocks.length };
}

/**
 * #18 Computes next non-colliding `(1)`, `(2)` fork title.
 */
export function nextBranchTitle(sourceTitle, existingTitles = [], fallback = '分支会话') {
  const base = String(sourceTitle || '').trim().replace(/\s*\(\d+\)$/, '').trim() || fallback;
  const taken = new Set((existingTitles || []).map(t => String(t || '').trim()).filter(Boolean));
  let idx = 1;
  while (taken.has(`${base} (${idx})`)) idx++;
  return `${base} (${idx})`;
}

export function isInvokedSubagentsForkError(err) {
  return /invoked subagents/i.test(String(err?.message || err || ''));
}

/**
 * #18 Pure/Testable Conversation Branch Executor.
 * - Primary: `service.forkConversation({ sourceCascadeId, forkAtStepIndex, targetForkWorkspace: 1 })`
 * - Fallback `forkViaSideQuestion` (`trajectoryType: 22`, `source: 1`) ONLY when error matches `/invoked subagents/i`!
 * - `finally` deletes temporary `sqId` and reports `cleanupWarning` if delete fails.
 * - Locks against duplicate concurrent clicks on `(conversationId, stepIndex)`.
 */
export async function executeConversationFork({
  conversationId,
  targetStepIndex = -1,
  exact = false,
  service,
  stepIndexOf = m => m?.sourceTrajectoryStepInfo?.stepIndex ?? m?.stepIndex,
  existingTitles = [],
  sourceTitle = '',
  inflightSet = null,
  scopeSymbols = null,
  allowUncleanedSideQuestion = false,
  onCleanupWarning = null
}) {
  const cid = String(conversationId || '').trim();
  if (!cid || !Number.isInteger(targetStepIndex) || targetStepIndex < -1) {
    throw Object.assign(new Error('Invalid fork point'), { code: 'ERR_INVALID_FORK_POINT' });
  }
  if (!service || typeof service.forkConversation !== 'function') {
    throw Object.assign(new Error('Fork service unavailable'), { code: 'ERR_NO_FORK_SERVICE' });
  }

  const lockKey = `${cid}:${targetStepIndex}`;
  if (inflightSet) {
    if (inflightSet.has(lockKey)) {
      return { ok: false, duplicateLocked: true };
    }
    inflightSet.add(lockKey);
  }

  try {
    let forkAtStepIndex = targetStepIndex;
    if (!exact && targetStepIndex >= 0) {
      // Fail closed if getCascadeTrajectory is missing or returns an invalid trajectory — NEVER guess forkAtStepIndex!
      if (typeof service.getCascadeTrajectory !== 'function') {
        throw Object.assign(new Error('Trajectory reader unavailable for branch resolution'), { code: 'ERR_TRAJECTORY_UNAVAILABLE' });
      }
      const trajData = await service.getCascadeTrajectory({ cascadeId: cid });
      const steps = trajData?.trajectory?.steps;
      if (!Array.isArray(steps) || steps.length === 0) {
        throw Object.assign(new Error('Failed to load valid conversation steps for branching'), { code: 'ERR_TRAJECTORY_READ_FAILED' });
      }
      const hasTargetRange = steps.some(st => {
        const idx = stepIndexOf(st?.metadata);
        return Number.isInteger(idx) && idx <= targetStepIndex;
      });
      if (!hasTargetRange) {
        throw Object.assign(new Error('Target turn step not found in live trajectory'), { code: 'ERR_FORK_TARGET_NOT_FOUND' });
      }
      const nextUser = steps.find(st => {
        if (st?.step?.case !== 'userInput') return false;
        const idx = stepIndexOf(st.metadata);
        return Number.isInteger(idx) && idx > targetStepIndex;
      });
      if (nextUser) {
        const nextIdx = stepIndexOf(nextUser.metadata);
        if (!Number.isInteger(nextIdx) || nextIdx < 1) {
          throw Object.assign(new Error('Invalid subsequent user step index'), { code: 'ERR_INVALID_FORK_POINT' });
        }
        forkAtStepIndex = nextIdx - 1;
      } else {
        forkAtStepIndex = -1;
      }
    }

    let response = null;
    let promotedViaSideQuestion = false;
    let cleanupWarning = '';

    try {
      response = await service.forkConversation({
        sourceCascadeId: cid,
        forkAtStepIndex,
        targetForkWorkspace: 1
      });
    } catch (primaryErr) {
      if (!isInvokedSubagentsForkError(primaryErr) || typeof service.startCascade !== 'function') {
        throw primaryErr;
      }
      const canDeleteTemp = typeof service.deleteCascadeTrajectory === 'function';
      if (!canDeleteTemp && !allowUncleanedSideQuestion) {
        throw Object.assign(
          new Error('Temporary side-question cleanup API (deleteCascadeTrajectory) is unavailable'),
          { code: 'ERR_SIDE_QUESTION_CLEANUP_UNAVAILABLE' }
        );
      }
      const sqId = typeof crypto?.randomUUID === 'function'
        ? crypto.randomUUID()
        : `sq-${Date.now().toString(16)}-${Math.random().toString(16).slice(2, 10)}`;
      const { I, Wb } = scopeSymbols || {};
      const baseTrajectoryIdentifier = (I?.BaseTrajectoryIdentifierSchema && typeof Wb === 'function')
        ? Wb(I.BaseTrajectoryIdentifierSchema, { identifier: { case: 'cascadeId', value: cid } })
        : { identifier: { case: 'cascadeId', value: cid } };

      let started = false;
      try {
        await service.startCascade({
          cascadeId: sqId,
          trajectoryType: 22,
          source: 1,
          baseTrajectoryIdentifier
        });
        started = true;
        response = await service.forkConversation({
          sourceCascadeId: sqId,
          forkAtStepIndex,
          targetForkWorkspace: 1
        });
        promotedViaSideQuestion = true;
      } finally {
        if (started) {
          if (canDeleteTemp) {
            try {
              await service.deleteCascadeTrajectory(sqId);
            } catch (delErr) {
              cleanupWarning = `Temporary side-question (${sqId}) cleanup failed: ${delErr?.message || delErr}`;
              try { onCleanupWarning?.(cleanupWarning, sqId); } catch {}
            }
          } else {
            cleanupWarning = `Temporary side-question (${sqId}) could not be auto-deleted (deleteCascadeTrajectory unavailable)`;
            try { onCleanupWarning?.(cleanupWarning, sqId); } catch {}
          }
        }
      }
    }

    if (!response?.newCascadeId) {
      throw Object.assign(new Error('Host returned no forked conversation id'), { code: 'ERR_EMPTY_FORK_REPLY' });
    }

    let assignedTitle = '';
    if (typeof service.updateConversationAnnotations === 'function') {
      assignedTitle = nextBranchTitle(sourceTitle, existingTitles);
      const { YF, Wb } = scopeSymbols || {};
      const patch = (YF?.ConversationAnnotationsSchema && typeof Wb === 'function')
        ? Wb(YF.ConversationAnnotationsSchema, { title: assignedTitle })
        : { title: assignedTitle };
      try {
        await service.updateConversationAnnotations([response.newCascadeId], patch, true);
      } catch {}
    }

    return {
      ok: true,
      conversationId: response.newCascadeId,
      projectId: response.newProjectId || '',
      forkedAtStepIndex: response.forkedAtStepIndex ?? forkAtStepIndex,
      promotedViaSideQuestion,
      title: assignedTitle,
      warnings: response.warnings || [],
      ...(cleanupWarning ? { cleanupWarning } : {})
    };
  } finally {
    inflightSet?.delete?.(lockKey);
  }
}

/**
 * #19 Non-Atomic Message Edit State Machine.
 * - Single-submission lock per conversation
 * - Verifies active conversation, busy state, trajectory step identity, and outbound Mention integrity
 * - Calls `revertToIndex(cid, stepIndex - 1, { conversationOnly: true })` then `sendMessage`
 * - If `revertToIndex` succeeds and `sendMessage` fails: enters `REVERTED_SEND_FAILED`,
 *   stores draft for manual resend with explicit banner `"已回退、发送失败（草稿已保留）"`,
 *   and NEVER auto-retries or calls `revertToIndex` a second time!
 */
export const RECOVERY_BANNER_TEXT_ZH = '已回退、发送失败（草稿已保留）';
export const RECOVERY_BANNER_TEXT_EN = 'Reverted, send failed (draft preserved)';
export const RECOVERY_BANNER_UNPERSISTED_TEXT_ZH = '已回退、发送失败（草稿仅暂存于当前内存，持久化备份失败）';
export const RECOVERY_BANNER_UNPERSISTED_TEXT_EN = 'Reverted, send failed (draft kept in memory only; sessionStorage backup failed)';
const EDIT_RECOVERY_STORAGE_PREFIX = 'agy-hyper:edit-recovery:';

export function computeMessageIdentityKey(props, stepIndex) {
  if (!props || typeof props !== 'object' || !props.cascadeId || !Number.isInteger(stepIndex)) return '';
  const items = Array.isArray(props.step?.items) ? props.step.items : [];
  const sig = items.map(it => {
    const c = it?.chunk?.case;
    if (c === 'text') return `t:${String(it.chunk.value || '')}`;
    if (c === 'item') {
      const sc = it.chunk.value?.scopeItem;
      return `i:${sc?.case || ''}:${sc?.value?.absoluteUri || sc?.value?.uri || ''}`;
    }
    return `?:${c || ''}`;
  }).join('\u001f');
  const stepId = props.metadata?.stepId || props.metadata?.id || '';
  return `${props.cascadeId}::${stepIndex}::${stepId}::${fnv1aHash32(sig)}`;
}

/**
 * Replaces edited text while strictly preserving the original order of `chunk.case === 'item'` Mentions!
 */
export function buildEditedItemsPreservingOrder(originalItems = [], activeMentions = [], editedText = '') {
  const cleanText = String(editedText ?? '');
  const keptSet = new Set(Array.isArray(activeMentions) ? activeMentions : []);
  const src = Array.isArray(originalItems) ? originalItems : [];

  if (!src.length) {
    const out = [];
    for (const m of keptSet) {
      if (m?.chunk?.case === 'item') out.push(m);
    }
    if (cleanText.trim() || out.length === 0) {
      out.push({ chunk: { case: 'text', value: cleanText } });
    }
    return out;
  }

  let textInserted = false;
  const out = [];
  for (const item of src) {
    const c = item?.chunk?.case;
    if (c === 'item') {
      if (keptSet.has(item)) out.push(item);
    } else if (c === 'text') {
      if (!textInserted) {
        textInserted = true;
        if (cleanText.length > 0 || keptSet.size === 0) {
          out.push({ ...item, chunk: { case: 'text', value: cleanText } });
        }
      }
    }
  }

  // Append any newly added mentions not present in originalItems
  for (const m of keptSet) {
    if (m?.chunk?.case === 'item' && !out.includes(m)) out.push(m);
  }

  if (!textInserted && (cleanText.trim() || out.length === 0)) {
    out.unshift({ chunk: { case: 'text', value: cleanText } });
  }
  return out;
}

export async function hydrateHistoricalMedia(media, stepHandler, fetchFn = globalThis.fetch) {
  if (!Array.isArray(media) || media.length === 0) return { ok: true, media: [] };
  const hydrated = [];
  for (const item of media) {
    if (!item || typeof item !== 'object') continue;
    const hasInline = (item.payload?.case === 'inlineData' && item.payload.value?.length > 0)
      || (typeof item.inlineData === 'string' && item.inlineData.length > 0);
    if (item.uri && !hasInline) {
      const resolvedUrl = stepHandler?.resolveArtifactUrl?.(item.uri);
      if (!resolvedUrl || typeof fetchFn !== 'function') {
        return { ok: false, code: 'ERR_MEDIA_HYDRATE_UNAVAILABLE', error: 'Cannot hydrate historical attachment URI before revert' };
      }
      try {
        const res = await fetchFn(resolvedUrl);
        if (!res?.ok) throw new Error(`HTTP ${res?.status || 0}`);
        const bytes = new Uint8Array(await res.arrayBuffer());
        hydrated.push({ ...item, uri: '', payload: { case: 'inlineData', value: bytes } });
      } catch (err) {
        return { ok: false, code: 'ERR_MEDIA_HYDRATE_FAILED', error: `Attachment hydration failed: ${err?.message || err}` };
      }
    } else {
      hydrated.push(item);
    }
  }
  return { ok: true, media: hydrated };
}

function encodeBytesBase64(bytes) {
  if (!(bytes instanceof Uint8Array)) return null;
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  }
  return typeof btoa === 'function' ? btoa(bin) : Buffer.from(bytes).toString('base64');
}

function decodeBytesBase64(b64) {
  if (typeof b64 !== 'string') return new Uint8Array(0);
  if (typeof atob === 'function') {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }
  return new Uint8Array(Buffer.from(b64, 'base64'));
}

function serializeRecoveryDraftForStorage(draft) {
  return JSON.stringify({
    cascadeId: draft.cascadeId,
    stepIndex: draft.stepIndex,
    items: draft.items,
    text: draft.text,
    comments: draft.comments,
    bannerZh: draft.bannerZh,
    bannerEn: draft.bannerEn,
    error: draft.error,
    media: (draft.media || []).map(m => {
      if (m?.payload?.case === 'inlineData' && m.payload.value instanceof Uint8Array) {
        return { ...m, payload: { case: 'inlineData', __b64: encodeBytesBase64(m.payload.value) } };
      }
      return m;
    })
  });
}

function deserializeRecoveryDraftFromStorage(rawJson) {
  const parsed = JSON.parse(rawJson);
  if (!parsed?.cascadeId || !Array.isArray(parsed.items)) return null;
  const media = (parsed.media || []).map(m => {
    if (m?.payload?.case === 'inlineData' && typeof m.payload.__b64 === 'string') {
      return { ...m, payload: { case: 'inlineData', value: decodeBytesBase64(m.payload.__b64) } };
    }
    return m;
  });
  return {
    ...parsed,
    persisted: true,
    persistenceStatus: 'persisted',
    storageError: '',
    mentions: parsed.items.filter(i => i?.chunk?.case === 'item'),
    media,
    sendMessage: null
  };
}

export function createMessageEditStateMachine({ storage = null, fetchFn = globalThis.fetch } = {}) {
  const lockedConversations = new Set();
  const recoveryDrafts = new Map();
  const dismissedBanners = new Set();

  function applyDraftPersistenceStatus(draft, persisted, storageError = '') {
    if (!draft || typeof draft !== 'object') return;
    draft.persisted = Boolean(persisted);
    draft.persistenceStatus = persisted ? 'persisted' : 'memory-only';
    draft.storageError = persisted ? '' : String(storageError || '');
    draft.bannerZh = persisted ? RECOVERY_BANNER_TEXT_ZH : RECOVERY_BANNER_UNPERSISTED_TEXT_ZH;
    draft.bannerEn = persisted ? RECOVERY_BANNER_TEXT_EN : RECOVERY_BANNER_UNPERSISTED_TEXT_EN;
  }

  function persistDraft(cid, draft) {
    if (!storage || typeof storage.setItem !== 'function') {
      const error = 'sessionStorage unavailable';
      applyDraftPersistenceStatus(draft, false, error);
      return { persisted: false, error };
    }
    try {
      const payload = serializeRecoveryDraftForStorage({
        ...draft,
        bannerZh: RECOVERY_BANNER_TEXT_ZH,
        bannerEn: RECOVERY_BANNER_TEXT_EN
      });
      storage.setItem(`${EDIT_RECOVERY_STORAGE_PREFIX}${cid}`, payload);
      applyDraftPersistenceStatus(draft, true, '');
      return { persisted: true, error: '' };
    } catch (err) {
      const error = String(err?.message || err || 'sessionStorage write failed');
      applyDraftPersistenceStatus(draft, false, error);
      return { persisted: false, error };
    }
  }

  function removePersistedDraft(cid) {
    if (!storage || typeof storage.removeItem !== 'function') return;
    try { storage.removeItem(`${EDIT_RECOVERY_STORAGE_PREFIX}${cid}`); } catch {}
  }

  function getRecoveryDraft(cascadeId) {
    const cid = String(cascadeId || '').trim();
    if (!cid) return null;
    if (recoveryDrafts.has(cid)) return recoveryDrafts.get(cid);
    if (storage && typeof storage.getItem === 'function') {
      try {
        const raw = storage.getItem(`${EDIT_RECOVERY_STORAGE_PREFIX}${cid}`);
        if (raw) {
          const restored = deserializeRecoveryDraftFromStorage(raw);
          if (restored) {
            recoveryDrafts.set(cid, restored);
            return restored;
          }
        }
      } catch {}
    }
    return null;
  }

  async function submitEdit({
    cascadeId,
    stepIndex,
    isConnected = true,
    activeConversationId,
    isBusy = false,
    liveStepIndex,
    expectedMessageKey = '',
    liveMessageKey = '',
    expectedTurnCount = null,
    liveTurnCount = null,
    verifyLiveTarget = null,
    originalItems = null,
    text = '',
    mentionItems = [],
    media = [],
    comments = {},
    stepHandler,
    sendMessage
  }) {
    const cid = String(cascadeId || '').trim();
    if (!cid || !Number.isInteger(stepIndex) || stepIndex < 0) {
      return { ok: false, state: 'INVALID_TARGET', error: 'Invalid message target' };
    }
    if (lockedConversations.has(cid)) {
      return { ok: false, state: 'LOCKED', error: 'Submission already in progress' };
    }

    const baselineTurnCount = expectedTurnCount !== null ? expectedTurnCount : liveTurnCount;
    const validateLiveSnapshot = snapshot => {
      if (!snapshot || typeof snapshot !== 'object') {
        return { ok: false, state: 'TARGET_DRIFTED', error: 'Live target verification failed' };
      }
      if (snapshot.isConnected === false) {
        return { ok: false, state: 'TARGET_UNMOUNTED', error: snapshot.error || 'Target message unmounted before revert' };
      }
      // P0-3 HARD GATE: Require explicit live route & live Fiber step identity — NEVER fallback undefined -> original!
      if (!snapshot.activeConversationId || snapshot.activeConversationId !== cid) {
        return { ok: false, state: 'CONVERSATION_CHANGED', error: 'Active conversation missing or changed' };
      }
      if (snapshot.isBusy) {
        return { ok: false, state: 'BUSY', error: 'Conversation is currently running' };
      }
      if (!Number.isInteger(snapshot.liveStepIndex) || snapshot.liveStepIndex !== stepIndex) {
        return { ok: false, state: 'TRAJECTORY_MISMATCH', error: 'Live message step index missing or changed' };
      }
      if (expectedMessageKey && (!snapshot.liveMessageKey || snapshot.liveMessageKey !== expectedMessageKey)) {
        return { ok: false, state: 'MESSAGE_IDENTITY_CHANGED', error: 'Target message identity changed before revert' };
      }
      if (Number.isInteger(expectedTurnCount)) {
        if (!Number.isInteger(snapshot.liveTurnCount) || snapshot.liveTurnCount !== expectedTurnCount) {
          return { ok: false, state: 'TRAJECTORY_MISMATCH', error: 'Trajectory revision changed before revert' };
        }
      } else if (baselineTurnCount !== null && snapshot.liveTurnCount !== undefined && snapshot.liveTurnCount !== baselineTurnCount) {
        return { ok: false, state: 'TRAJECTORY_MISMATCH', error: 'Trajectory revision changed before revert' };
      } else if (baselineTurnCount === null && Number.isInteger(snapshot.liveTurnCount)) {
        return { ok: false, state: 'TRAJECTORY_MISMATCH', error: 'Trajectory revision changed before revert' };
      }
      if (snapshot.ok === false) {
        return { ok: false, state: snapshot.state || 'TARGET_DRIFTED', error: snapshot.error || 'Live target verification failed' };
      }
      return { ok: true };
    };

    const initialTargetCheck = validateLiveSnapshot({
      isConnected,
      activeConversationId,
      isBusy,
      liveStepIndex,
      liveMessageKey,
      liveTurnCount
    });
    if (!initialTargetCheck.ok) {
      return initialTargetCheck;
    }
    if (typeof stepHandler?.revertToIndex !== 'function' || typeof sendMessage !== 'function') {
      return { ok: false, state: 'UNAVAILABLE', error: 'Revert or send handler unavailable' };
    }

    const cleanText = String(text ?? '');
    const activeMentions = (Array.isArray(mentionItems) ? mentionItems : []).filter(m => m?.chunk?.case === 'item');
    const items = Array.isArray(originalItems) && originalItems.length > 0
      ? buildEditedItemsPreservingOrder(originalItems, activeMentions, cleanText)
      : buildEditedItemsPreservingOrder([], activeMentions, cleanText);

    if (!media.length && !items.some(it => it.chunk?.case === 'item' || String(it.chunk?.value || '').trim())) {
      return { ok: false, state: 'EMPTY_DRAFT', error: 'Edited message is empty' };
    }

    const mentionCheck = validateMentionItems(items);
    if (!mentionCheck.ok) {
      return { ok: false, state: 'MENTION_INVALID', code: mentionCheck.code, error: 'Outbound mention validation failed' };
    }

    // Acquire single-submission lock BEFORE the first `await` (`hydrateHistoricalMedia`)
    // so pressing submit twice while attachments are hydrating cannot enter twice!
    lockedConversations.add(cid);
    let reverted = false;
    let liveStepHandler = stepHandler;
    let liveSendMessage = sendMessage;
    let draftRecord = null;

    try {
      // Hydrate historical media BEFORE revertToIndex so attachments survive revert!
      const mediaHydration = await hydrateHistoricalMedia(media, liveStepHandler, fetchFn);
      if (!mediaHydration.ok) {
        return { ok: false, state: 'MEDIA_HYDRATION_FAILED', code: mediaHydration.code, error: mediaHydration.error };
      }
      const hydratedMedia = mediaHydration.media;

      // Re-verify live target immediately AFTER async media hydration and BEFORE revertToIndex!
      if (typeof verifyLiveTarget === 'function') {
        const rawTarget = verifyLiveTarget();
        const freshTarget = (rawTarget && typeof rawTarget.then === 'function') ? await rawTarget : rawTarget;
        const postHydrationCheck = validateLiveSnapshot(freshTarget);
        if (!postHydrationCheck.ok) {
          return postHydrationCheck;
        }
        if ('stepHandler' in freshTarget) {
          if (typeof freshTarget.stepHandler?.revertToIndex !== 'function') {
            return { ok: false, state: 'UNAVAILABLE', error: 'Revert or send handler unavailable' };
          }
          liveStepHandler = freshTarget.stepHandler;
        }
        if ('sendMessage' in freshTarget) {
          if (typeof freshTarget.sendMessage !== 'function') {
            return { ok: false, state: 'UNAVAILABLE', error: 'Revert or send handler unavailable' };
          }
          liveSendMessage = freshTarget.sendMessage;
        }
      }

      const commentOverrides = {
        artifactComments: comments.artifactComments || [],
        fileDiffComments: comments.fileDiffComments || [],
        fileComments: comments.fileComments || []
      };

      draftRecord = {
        cascadeId: cid,
        stepIndex,
        items,
        text: cleanText,
        mentions: items.filter(i => i.chunk?.case === 'item'),
        media: [...hydratedMedia],
        comments: commentOverrides,
        bannerZh: RECOVERY_BANNER_TEXT_ZH,
        bannerEn: RECOVERY_BANNER_TEXT_EN,
        persisted: false,
        persistenceStatus: 'pending',
        storageError: '',
        error: '',
        sendMessage: liveSendMessage
      };

      // Save pre-revert backup in sessionStorage before mutating history (never swallow write failures silently!)
      const prePersist = persistDraft(cid, draftRecord);

      await liveStepHandler.revertToIndex(cid, stepIndex - 1, { conversationOnly: true });
      reverted = true;

      const sendRes = await liveSendMessage({
        type: 1,
        cascadeId: cid,
        items,
        media: [...hydratedMedia],
        resend: 'edit',
        commentOverrides
      });
      if (sendRes === false || sendRes?.ok === false) {
        throw new Error(sendRes?.error || 'sendMessage returned false');
      }

      recoveryDrafts.delete(cid);
      dismissedBanners.delete(cid);
      removePersistedDraft(cid);
      return { ok: true, state: 'SENT', cascadeId: cid, stepIndex, items, backupPersisted: prePersist.persisted };
    } catch (err) {
      const errMsg = String(err?.message || err || 'Unknown error');
      if (!reverted) {
        removePersistedDraft(cid);
        return { ok: false, state: 'REVERT_FAILED', reverted: false, error: errMsg };
      }
      draftRecord.error = errMsg;
      recoveryDrafts.set(cid, draftRecord);
      dismissedBanners.delete(cid);
      const persistRes = persistDraft(cid, draftRecord);
      return {
        ok: false,
        state: 'REVERTED_SEND_FAILED',
        reverted: true,
        persisted: persistRes.persisted,
        storageError: persistRes.error,
        banner: draftRecord.bannerZh,
        draft: draftRecord,
        error: errMsg
      };
    } finally {
      lockedConversations.delete(cid);
    }
  }

  /**
   * Manual resend from the non-atomic recovery banner:
   * - Re-verifies active conversation, busy state, and that trajectory has not advanced past `draft.stepIndex`
   * - Prefers freshly resolved live `overrideSendFn` over stale closure
   * - NEVER calls `revertToIndex` a second time!
   */
  async function manualResendRecovery(cascadeId, overrideSendFn = null, {
    activeConversationId = cascadeId,
    isBusy = false,
    liveMaxStepIndex = null
  } = {}) {
    const cid = String(cascadeId || '').trim();
    const draft = getRecoveryDraft(cid);
    if (!draft) return { ok: false, state: 'NO_RECOVERY_DRAFT' };
    if (lockedConversations.has(cid)) return { ok: false, state: 'LOCKED' };
    if (!activeConversationId || activeConversationId !== cid) {
      return { ok: false, state: 'CONVERSATION_CHANGED', error: 'Active conversation changed before manual resend' };
    }
    if (isBusy) {
      return { ok: false, state: 'BUSY', error: 'Conversation is currently running' };
    }
    if (Number.isInteger(liveMaxStepIndex) && liveMaxStepIndex >= draft.stepIndex) {
      return { ok: false, state: 'TRAJECTORY_ADVANCED', error: 'New steps already exist after reverted target; cannot blind-resend' };
    }

    const sender = typeof overrideSendFn === 'function' ? overrideSendFn : draft.sendMessage;
    if (typeof sender !== 'function') return { ok: false, state: 'UNAVAILABLE', error: 'Live send handler unavailable' };

    lockedConversations.add(cid);
    try {
      const res = await sender({
        type: 1,
        cascadeId: cid,
        items: draft.items,
        media: [...draft.media],
        resend: 'edit',
        commentOverrides: draft.comments
      });
      if (res === false || res?.ok === false) {
        throw new Error(res?.error || 'Manual resend failed');
      }
      recoveryDrafts.delete(cid);
      dismissedBanners.delete(cid);
      removePersistedDraft(cid);
      return { ok: true, state: 'RESENT', cascadeId: cid };
    } catch (err) {
      draft.error = String(err?.message || err || 'Resend failed');
      const persistRes = persistDraft(cid, draft);
      return {
        ok: false,
        state: 'REVERTED_SEND_FAILED',
        persisted: persistRes.persisted,
        storageError: persistRes.error,
        banner: draft.bannerZh || RECOVERY_BANNER_TEXT_ZH,
        draft,
        error: draft.error
      };
    } finally {
      lockedConversations.delete(cid);
    }
  }

  return {
    submitEdit,
    manualResendRecovery,
    persistDraft,
    getRecoveryDraft,
    isBannerDismissed: cid => dismissedBanners.has(String(cid || '').trim()),
    dismissBannerOnly: cid => { dismissedBanners.add(String(cid || '').trim()); },
    clearRecoveryDraft: cid => {
      const c = String(cid || '').trim();
      recoveryDrafts.delete(c);
      dismissedBanners.delete(c);
      removePersistedDraft(c);
    },
    isLocked: cid => lockedConversations.has(String(cid || '').trim())
  };
}

function formatDurationHuman(ms, lang = 'zh-CN') {
  const num = Number(ms);
  if (!Number.isFinite(num) || num < 0) return '';
  const totalSec = Math.max(1, Math.round(num / 1000));
  const m = Math.floor(totalSec / 60);
  const s = totalSec % 60;
  if (String(lang).startsWith('zh')) {
    return m > 0 ? `${m}分${s}秒` : `${s}秒`;
  }
  return m > 0 ? `${m}m ${s}s` : `${s}s`;
}

export function createTurnOverlay(kernel, {
  doc = globalThis.document,
  win = globalThis.window || globalThis,
  fetchFn = win?.fetch || globalThis.fetch
} = {}) {
  let disposed = false;
  const singleTildeCache = new WeakMap();
  const rewrittenWorkedLabels = new Map(); // domNode -> originalText
  const visibleResponses = new Set();
  const inflightForks = new Set();
  const editMachine = createMessageEditStateMachine({ storage: win?.sessionStorage || null, fetchFn });
  const convMetrics = new Map();
  const subagentMetrics = new Map();

  let activeEditOverlay = null; // { overlayEl, userEl, cid, stepIndex }
  let recoveryBannerEl = null;
  let io = null;
  let domObserver = null;

  const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
  const sigOpt = ctrl ? { capture: true, signal: ctrl.signal } : true;

  async function ensureConvMetrics(cid, { force = false } = {}) {
    if (!cid || disposed) return null;
    if (!force && convMetrics.has(cid)) return convMetrics.get(cid);
    const data = await kernel.fetchConversationMetrics(cid, { force });
    if (data) convMetrics.set(cid, data);
    return data;
  }

  function resolveStepsForElement(el) {
    for (let dom = el; dom && dom.nodeType === 1; dom = dom.parentElement) {
      for (let f = kernel.host?.fiber?.(dom); f; f = f.return) {
        const steps = f.memoizedProps?.steps || f.memoizedProps?.container?.steps;
        if (Array.isArray(steps) && steps.length) return steps;
      }
      if (dom.matches?.(CONVERSATION_CONTAINERS_SEL)) break;
    }
    return null;
  }

  function resolveTurnForResponse(responseEl, cid) {
    const data = convMetrics.get(cid);
    const turns = Array.isArray(data?.turns) ? data.turns : [];
    if (!turns.length) return null;

    const steps = resolveStepsForElement(responseEl);
    if (steps) {
      const u = steps.find(s => s?.step?.case === 'userInput');
      if (u) {
        const idx = kernel.host?.stepIndexOfMeta?.(u.metadata);
        const hit = turns.find(t => t.stepIndexStart === idx);
        if (hit) return hit;
      }
      const lastIdx = kernel.host?.stepIndexOfMeta?.(steps.at(-1)?.metadata);
      if (Number.isInteger(lastIdx)) {
        const hit = turns.find(t => t.stepIndexStart <= lastIdx && t.stepIndexEnd >= lastIdx);
        if (hit) return hit;
      }
    }

    const container = responseEl.closest?.(CONVERSATION_CONTAINERS_SEL);
    if (container) {
      const allResp = [...(container.querySelectorAll?.('[data-testid="agent-response"]') || [])];
      const pos = allResp.indexOf(responseEl);
      const regular = turns.filter(t => !t.isCompactionTurn);
      if (pos >= 0 && pos < regular.length) return regular[pos];
    }
    return null;
  }

  // #3 Reply-Bound Copy Filter: intercepts ONLY the reply-level toolbar Copy button!
  function onCaptureCopyClick(event) {
    if (disposed || kernel.settings.enabled === false || !kernel.settings.stageUpdates) return;
    const target = event.target?.nodeType === 3 ? event.target.parentElement : event.target;
    if (!target) return;
    // Never hijack inner code-block, markdown, or plugin UI Copy buttons!
    if (target.closest?.('pre, code, .code-block, [data-markdown-root], [data-agy-hyper-root]')) return;

    const copyBtn = target.closest?.(
      '[data-testid="cascade-system-message-toolbar"] button[aria-label="Copy"], ' +
      '[data-testid="cascade-system-message-toolbar"] button[aria-label="Copy response"], ' +
      '[data-testid="cascade-system-message-toolbar"] button[aria-label="复制"], ' +
      '[data-testid="cascade-system-message-toolbar"] button[aria-label="複製"], ' +
      '[data-testid="cascade-system-message-toolbar"] button[data-agy-original-aria-label="Copy"]'
    ) || (() => {
      const btn = target.closest?.('[data-testid="cascade-system-message-toolbar"] button');
      return btn && String(btn.textContent || '').trim() === 'content_copy' ? btn : null;
    })();
    if (!copyBtn) return;

    const steps = resolveStepsForElement(copyBtn);
    if (!steps) return;
    const { finalText, hasIntermediate, hasDistinctFinal } = extractFinalResponseFromSteps(steps);
    // Fall through to native Copy when there are no intermediate stage updates OR no trailing final answer!
    if (!hasIntermediate || !hasDistinctFinal || !finalText) return;

    // Bound strictly to THIS click & reply — zero global clipboard write race!
    event.preventDefault();
    event.stopImmediatePropagation?.();
    event.stopPropagation();

    const clip = win?.navigator?.clipboard;
    const writePromise = typeof clip?.writeText === 'function'
      ? clip.writeText(finalText)
      : Promise.reject(new Error('no_clipboard'));

    void writePromise.catch(() => {
      const ta = doc.createElement('textarea');
      ta.value = finalText;
      ta.style.cssText = 'position:fixed;opacity:0;pointer-events:none';
      doc.body?.appendChild(ta);
      ta.select?.();
      try { doc.execCommand?.('copy'); } catch {}
      ta.remove?.();
    }).then(() => {
      kernel.toast({
        title: kernel.uiText('已复制最终回答（已过滤阶段汇报）', 'Copied final response (stage updates filtered)'),
        durationMs: 2200
      });
    });
  }

  doc?.addEventListener?.('click', onCaptureCopyClick, sigOpt);

  // #15 Reversible `Worked for Xs` rewrite
  function syncWorkedForLabel(responseEl, turn, s) {
    if (!s.timing || !turn?.durationMs || turn.status === 'running') {
      restoreWorkedForInScope(responseEl);
      return;
    }
    const coll = responseEl.querySelector?.('[data-testid="worked-for-collapsible"]') || responseEl;
    const spans = [...(coll.querySelectorAll?.('span, button') || [])];
    for (const node of spans) {
      if (node.children?.length > 0) continue;
      const curText = rewrittenWorkedLabels.get(node) ?? String(node.textContent || '').trim();
      if (!WORKED_FOR_RE.test(curText)) continue;
      if (!rewrittenWorkedLabels.has(node)) {
        rewrittenWorkedLabels.set(node, String(node.textContent || ''));
      }
      const nextText = `${kernel.uiText('用时', 'Worked for')} ${formatDurationHuman(turn.durationMs, s.language)}`;
      if (node.textContent !== nextText) node.textContent = nextText;
      break;
    }
  }

  function restoreWorkedForInScope(scopeEl = null) {
    for (const [node, orig] of [...rewrittenWorkedLabels.entries()]) {
      if (!node.isConnected || !scopeEl || scopeEl.contains?.(node)) {
        if (node.isConnected) node.textContent = orig;
        rewrittenWorkedLabels.delete(node);
      }
    }
  }

  // #16 Tool Details & #18 Branch/Export Popovers in Global Singleton Portal
  function openTurnDetailsPopover(anchorEl, turn, cid) {
    const uiText = kernel.uiText;
    const s = kernel.settings;
    kernel.portal.open({
      owner: `turn-details:${cid}:${turn.turnNumber}`,
      anchorEl,
      placement: 'top-start',
      width: 340,
      ariaLabel: uiText('轮次指标与工具明细', 'Turn Metrics & Tool Details'),
      render({ doc: d }) {
        const wrap = d.createElement('div');
        wrap.style.cssText = 'display:flex;flex-direction:column;gap:6px;padding:4px';
        const head = d.createElement('div');
        head.style.cssText = 'font-weight:600;display:flex;justify-content:space-between';
        head.textContent = `#${turn.turnNumber} ${turn.modelName || turn.shortModel || ''}`;
        wrap.appendChild(head);

        const metaLine = d.createElement('div');
        metaLine.style.cssText = 'font-size:11.5px;color:var(--muted-foreground,#94a3b8);font-variant-numeric:tabular-nums';
        const parts = [
          `In ${formatCompactTokens((turn.inputTokens || 0) + (turn.cacheReadTokens || 0), s.tokenUnit, s.language)}`,
          `Cache ${formatCompactTokens(turn.cacheReadTokens || 0, s.tokenUnit, s.language)}`,
          `Out ${formatCompactTokens(turn.outputTokens || 0, s.tokenUnit, s.language)}`
        ];
        if (turn.tps) parts.push(`${turn.tps} tok/s`);
        if (typeof turn.costUsd === 'number') parts.push(`$${turn.costUsd.toFixed(3)}`);
        metaLine.textContent = parts.join(' · ');
        wrap.appendChild(metaLine);

        const tools = Array.isArray(turn.toolCalls) ? turn.toolCalls : [];
        if (s.toolDetails && tools.length) {
          const list = d.createElement('div');
          list.style.cssText = 'display:flex;flex-direction:column;gap:4px;max-height:220px;overflow-y:auto;margin-top:4px;padding-top:6px;border-top:1px solid var(--border,rgba(148,163,184,.2))';
          for (const tc of tools) {
            const row = d.createElement('div');
            row.style.cssText = 'display:flex;justify-content:space-between;gap:8px;font-size:11.5px';
            const left = d.createElement('span');
            left.style.cssText = 'overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-family:var(--font-mono,monospace)';
            left.textContent = `${tc.toolName || 'tool'}${tc.detailTitle ? `: ${tc.detailTitle}` : ''}`;
            const right = d.createElement('span');
            right.style.cssText = 'color:var(--muted-foreground,#94a3b8);flex-shrink:0;font-variant-numeric:tabular-nums';
            right.textContent = tc.durationMs != null ? `${Math.round(tc.durationMs)}ms` : '';
            row.appendChild(left);
            row.appendChild(right);
            list.appendChild(row);
          }
          wrap.appendChild(list);
        }
        return wrap;
      }
    });
  }

  function openBranchPopover(anchorEl, turn, cid) {
    const uiText = kernel.uiText;
    kernel.portal.open({
      owner: `turn-branch:${cid}:${turn?.stepIndexEnd ?? -1}`,
      anchorEl,
      placement: 'top-end',
      width: 260,
      ariaLabel: uiText('会话分支与导出', 'Branch & Export'),
      render({ doc: d, close }) {
        const wrap = d.createElement('div');
        wrap.style.cssText = 'display:flex;flex-direction:column;gap:6px;padding:2px';

        const mkActionBtn = (label, testId, onClick) => {
          const b = d.createElement('button');
          b.type = 'button';
          b.setAttribute('data-testid', testId);
          b.textContent = label;
          b.style.cssText = 'width:100%;text-align:left;padding:7px 9px;border-radius:6px;border:0;background:transparent;color:inherit;font:12.5px var(--font-sans,sans-serif);cursor:pointer';
          b.addEventListener('mouseenter', () => { b.style.background = 'var(--secondary,#1e293b)'; });
          b.addEventListener('mouseleave', () => { b.style.background = 'transparent'; });
          b.addEventListener('click', onClick);
          return b;
        };

        wrap.appendChild(mkActionBtn(
          uiText('从此处创建分支会话', 'Fork conversation from this turn'),
          'ah-fork-turn-btn',
          async () => {
            close();
            const svc = kernel.host?.getChatService?.();
            const st = kernel.host?.getStore?.()?.getState?.();
            const summaries = st?.trajectorySummaries?.summaries || {};
            const existingTitles = Object.values(summaries).map(e => e?.annotations?.title || e?.summary || '');
            const sourceTitle = summaries[cid]?.annotations?.title || summaries[cid]?.summary || turn?.promptTitle || '';

            try {
              const res = await executeConversationFork({
                conversationId: cid,
                targetStepIndex: Number.isInteger(turn?.stepIndexEnd) ? turn.stepIndexEnd : -1,
                service: svc,
                stepIndexOf: m => kernel.host?.stepIndexOfMeta?.(m),
                existingTitles,
                sourceTitle,
                inflightSet: inflightForks,
                scopeSymbols: kernel.host?.getScopeSymbols?.(),
                onCleanupWarning: warnMsg => {
                  kernel.toast({ title: uiText('临时旁支清理告警', 'Fork cleanup warning'), message: warnMsg, tone: 'warning' });
                }
              });
              if (res?.conversationId) {
                const r = kernel.host?.getRouter?.();
                if (typeof r?.navigate === 'function') {
                  await r.navigate({ to: `/c/${res.conversationId}` });
                } else {
                  win?.location?.assign?.(`/c/${encodeURIComponent(res.conversationId)}`);
                }
              }
            } catch (err) {
              kernel.toast({
                title: uiText('创建分支失败', 'Failed to fork conversation'),
                message: err?.message || String(err),
                tone: 'error'
              });
            }
          }
        ));

        let incTools = false;
        let incThink = false;
        const optRow = d.createElement('div');
        optRow.style.cssText = 'display:flex;gap:10px;padding:2px 9px;font-size:11.5px;color:var(--muted-foreground,#94a3b8)';
        for (const [lbl, onToggle] of [
          [uiText('含工具', '+Tools'), v => { incTools = v; }],
          [uiText('含思考', '+Thinking'), v => { incThink = v; }]
        ]) {
          const l = d.createElement('label');
          l.style.cssText = 'display:inline-flex;align-items:center;gap:4px;cursor:pointer';
          const cb = d.createElement('input');
          cb.type = 'checkbox';
          cb.addEventListener('change', () => onToggle(cb.checked));
          l.appendChild(cb);
          l.appendChild(d.createTextNode(lbl));
          optRow.appendChild(l);
        }
        wrap.appendChild(optRow);

        wrap.appendChild(mkActionBtn(
          uiText('导出截至本轮 Markdown', 'Export Markdown through this turn'),
          'ah-export-md-btn',
          async () => {
            close();
            try {
              const res = await kernel.rpc('branch.exportMarkdown', {
                conversationId: cid,
                includeTools: incTools,
                includeThinking: incThink,
                turnLimit: turn?.turnNumber || null
              });
              if (res?.markdown) {
                const blob = new Blob([res.markdown], { type: 'text/markdown;charset=utf-8' });
                const url = URL.createObjectURL(blob);
                const a = d.createElement('a');
                a.href = url;
                a.download = res.filename || `${cid}.md`;
                d.body?.appendChild(a);
                a.click();
                a.remove();
                setTimeout(() => URL.revokeObjectURL(url), 1500);
              }
            } catch (err) {
              kernel.toast({ title: uiText('导出失败', 'Export failed'), message: err?.message, tone: 'error' });
            }
          }
        ));

        return wrap;
      }
    });
  }

  function renderTurnFooterBar(targetParent, beforeNode, turn, cid, s, keyAttr) {
    let bar = targetParent.querySelector?.(`[data-ah-turn-bar="${keyAttr}"]`);
    if (!(s.turnMeta || s.toolDetails || s.responseBranch)) {
      bar?.remove?.();
      return;
    }
    if (!bar) {
      bar = doc.createElement('span');
      bar.setAttribute('data-agy-hyper-root', 'turn-meta');
      bar.setAttribute('data-ah-turn-bar', keyAttr);
      bar.style.cssText = 'display:inline-flex;align-items:center;gap:6px;margin-left:6px;font:11.5px/1.3 var(--font-sans,sans-serif);color:var(--muted-foreground,#94a3b8);font-variant-numeric:tabular-nums';
      targetParent.insertBefore(bar, beforeNode || null);
    }
    while (bar.firstChild) bar.removeChild(bar.firstChild);

    if (s.turnMeta || (s.toolDetails && turn.toolCallCount > 0)) {
      const metaBtn = doc.createElement('button');
      metaBtn.type = 'button';
      metaBtn.setAttribute('data-testid', 'ah-turn-meta-chip');
      metaBtn.style.cssText = 'display:inline-flex;align-items:center;gap:5px;padding:2px 7px;border-radius:6px;border:0;background:color-mix(in srgb,var(--secondary,#1e293b) 65%,transparent);color:inherit;font:inherit;cursor:pointer';
      const segs = [];
      if (turn.isCompactionTurn) segs.push(kernel.uiText('上下文压缩', 'Compacted'));
      if (turn.shortModel || turn.modelName) segs.push(turn.shortModel || turn.modelName);
      const totalIn = (turn.inputTokens || 0) + (turn.cacheReadTokens || 0);
      if (totalIn > 0 || turn.outputTokens > 0) {
        segs.push(`${formatCompactTokens(totalIn, s.tokenUnit, s.language)}→${formatCompactTokens(turn.outputTokens || 0, s.tokenUnit, s.language)}`);
      }
      if (s.toolDetails && turn.toolCallCount > 0) {
        segs.push(`${turn.toolCallCount} tools`);
      }
      if (typeof turn.costUsd === 'number' && turn.costUsd > 0) {
        segs.push(`$${turn.costUsd.toFixed(3)}`);
      }
      metaBtn.textContent = segs.join(' · ') || `#${turn.turnNumber}`;
      metaBtn.addEventListener('click', e => {
        e.stopPropagation();
        openTurnDetailsPopover(metaBtn, turn, cid);
      });
      bar.appendChild(metaBtn);
    }

    if (s.responseBranch && !turn.isCompactionTurn) {
      const forkBtn = doc.createElement('button');
      forkBtn.type = 'button';
      forkBtn.setAttribute('data-testid', 'ah-turn-branch-btn');
      forkBtn.title = kernel.uiText('从此处分支 / 导出', 'Fork / Export');
      forkBtn.textContent = '⑂';
      forkBtn.style.cssText = 'padding:2px 6px;border-radius:6px;border:0;background:transparent;color:inherit;font-size:13px;cursor:pointer';
      forkBtn.addEventListener('click', e => {
        e.stopPropagation();
        openBranchPopover(forkBtn, turn, cid);
      });
      bar.appendChild(forkBtn);
    }
  }

  // #19 Non-Invasive Inline Edit Overlay + Durable Recovery Banner (NEVER detaches native React composer!)
  function readLiveMaxStepIndex(cid) {
    const live = kernel.host?.readLiveAgentState?.(cid);
    const slice = live?.trajectorySlice;
    const steps = Array.isArray(slice?.stepsInSlice) ? slice.stepsInSlice : [];
    if (!steps.length) return null;
    const base = Number(slice?.stepsSlice?.startIndex || 0);
    const lastMetaIdx = kernel.host?.stepIndexOfMeta?.(steps.at(-1)?.metadata);
    return Number.isInteger(lastMetaIdx) ? lastMetaIdx : (base + steps.length - 1);
  }

  function syncRecoveryBanner(cid) {
    const draft = cid ? editMachine.getRecoveryDraft(cid) : null;
    if (!draft || editMachine.isBannerDismissed(cid)) {
      recoveryBannerEl?.remove?.();
      recoveryBannerEl = null;
      return;
    }
    const card = doc?.querySelector?.('[data-testid="conversation-view"] .surface-composer-card') || doc?.querySelector?.('.surface-composer-card');
    if (!card?.parentElement) return;

    if (!recoveryBannerEl || !recoveryBannerEl.isConnected) {
      recoveryBannerEl = doc.createElement('div');
      recoveryBannerEl.setAttribute('data-agy-hyper-root', 'edit-recovery-banner');
      recoveryBannerEl.setAttribute('data-testid', 'ah-edit-recovery-banner');
      recoveryBannerEl.setAttribute('role', 'alert');
      recoveryBannerEl.style.cssText = 'display:flex;align-items:center;justify-content:space-between;gap:10px;margin-bottom:8px;padding:8px 12px;border-radius:10px;border:1px solid color-mix(in srgb,var(--warning,#f59e0b) 55%,var(--border,#334155));background:color-mix(in srgb,var(--warning,#f59e0b) 12%,var(--card,#18181b));color:var(--foreground,#f8fafc);font:12.5px/1.4 var(--font-sans,sans-serif)';
      card.parentElement.insertBefore(recoveryBannerEl, card);
    }
    while (recoveryBannerEl.firstChild) recoveryBannerEl.removeChild(recoveryBannerEl.firstChild);

    const isPersisted = draft.persisted !== false;
    recoveryBannerEl.setAttribute('data-persisted', isPersisted ? 'true' : 'false');

    const textWrap = doc.createElement('div');
    textWrap.style.cssText = 'display:flex;flex-direction:column;gap:2px;min-width:0';

    const msg = doc.createElement('span');
    msg.style.fontWeight = '500';
    msg.textContent = kernel.uiText(
      draft.bannerZh || (isPersisted ? RECOVERY_BANNER_TEXT_ZH : RECOVERY_BANNER_UNPERSISTED_TEXT_ZH),
      draft.bannerEn || (isPersisted ? RECOVERY_BANNER_TEXT_EN : RECOVERY_BANNER_UNPERSISTED_TEXT_EN)
    );
    textWrap.appendChild(msg);

    if (!isPersisted) {
      const storageWarn = doc.createElement('span');
      storageWarn.setAttribute('data-testid', 'ah-edit-recovery-storage-status');
      storageWarn.style.cssText = 'font-size:11px;color:var(--warning,#f59e0b)';
      const reasonSuffix = draft.storageError ? ` (${draft.storageError})` : '';
      storageWarn.textContent = kernel.uiText(
        `未写入 sessionStorage，刷新窗口后草稿将丢失${reasonSuffix}`,
        `Not persisted to sessionStorage; draft will be lost on reload${reasonSuffix}`
      );
      textWrap.appendChild(storageWarn);
    }

    recoveryBannerEl.appendChild(textWrap);

    const btnGroup = doc.createElement('div');
    btnGroup.style.cssText = 'display:inline-flex;gap:6px;flex-shrink:0';

    const resendBtn = doc.createElement('button');
    resendBtn.type = 'button';
    resendBtn.setAttribute('data-testid', 'ah-edit-manual-resend');
    resendBtn.textContent = kernel.uiText('手动重发', 'Resend now');
    resendBtn.style.cssText = 'padding:4px 10px;border-radius:6px;border:0;background:var(--primary,#3b82f6);color:#fff;font-size:12px;cursor:pointer';
    resendBtn.addEventListener('click', async () => {
      resendBtn.disabled = true;
      const stepCtx = kernel.host?.getStepContext?.(card);
      const activeCid = kernel.host?.currentConversationId?.() || '';
      const exec = kernel.host?.getExecutionSummary?.(cid);
      const res = await editMachine.manualResendRecovery(cid, stepCtx?.sendMessage || null, {
        activeConversationId: activeCid,
        isBusy: Boolean(exec?.running || exec?.waiting),
        liveMaxStepIndex: readLiveMaxStepIndex(cid)
      });
      resendBtn.disabled = false;
      syncRecoveryBanner(cid);
      if (res.ok) {
        kernel.invalidateConversationCache(cid);
      } else {
        kernel.toast({ title: res.banner || RECOVERY_BANNER_TEXT_ZH, message: res.error || res.state, tone: 'error' });
      }
    });

    // Hiding the banner does NOT destroy the durable recovery draft in sessionStorage!
    const hideBtn = doc.createElement('button');
    hideBtn.type = 'button';
    hideBtn.setAttribute('data-testid', 'ah-edit-hide-banner');
    hideBtn.textContent = kernel.uiText('隐藏', 'Hide');
    hideBtn.style.cssText = 'padding:4px 8px;border-radius:6px;border:1px solid var(--border,#334155);background:transparent;color:inherit;font-size:12px;cursor:pointer';
    hideBtn.addEventListener('click', () => {
      editMachine.dismissBannerOnly(cid);
      syncRecoveryBanner(cid);
    });

    const discardBtn = doc.createElement('button');
    discardBtn.type = 'button';
    discardBtn.setAttribute('data-testid', 'ah-edit-discard-draft');
    discardBtn.textContent = kernel.uiText('放弃草稿', 'Discard');
    discardBtn.style.cssText = 'padding:4px 8px;border-radius:6px;border:1px solid var(--border,#334155);background:transparent;color:var(--muted-foreground,#94a3b8);font-size:12px;cursor:pointer';
    discardBtn.addEventListener('click', () => {
      editMachine.clearRecoveryDraft(cid);
      syncRecoveryBanner(cid);
    });

    btnGroup.appendChild(resendBtn);
    btnGroup.appendChild(hideBtn);
    btnGroup.appendChild(discardBtn);
    recoveryBannerEl.appendChild(btnGroup);
  }

  function openNonInvasiveMessageEdit(userEl) {
    const props = kernel.host?.userMessageProps?.(userEl);
    if (!props) return;
    const cid = props.cascadeId;
    const stepIndex = kernel.host?.stepIndexOfMeta?.(props.metadata);
    if (!cid || !Number.isInteger(stepIndex)) return;

    const exec = kernel.host?.getExecutionSummary?.(cid);
    if (exec?.running || exec?.waiting) {
      kernel.toast({ title: kernel.uiText('请等待当前轮次结束后再编辑消息', 'Wait for current turn to finish'), tone: 'warning' });
      return;
    }

    activeEditOverlay?.overlayEl?.remove?.();
    activeEditOverlay = null;

    const origItems = Array.isArray(props.step?.items) ? props.step.items : [];
    const expectedMessageKey = computeMessageIdentityKey(props, stepIndex);
    const initialLiveTurns = kernel.host?.readLiveAgentState?.(cid)?.turns?.length ?? null;
    const mentionItems = origItems.filter(it => it?.chunk?.case === 'item');
    const initialText = origItems
      .filter(it => it?.chunk?.case === 'text')
      .map(it => String(it.chunk.value || ''))
      .join('');
    const media = Array.isArray(props.step?.media) ? [...props.step.media] : [];
    const comments = {
      artifactComments: props.step?.artifactComments || [],
      fileDiffComments: props.step?.fileDiffComments || [],
      fileComments: props.step?.fileComments || []
    };

    const overlay = doc.createElement('div');
    overlay.setAttribute('data-agy-hyper-root', 'message-edit');
    overlay.setAttribute('data-testid', 'ah-inline-edit-overlay');
    overlay.style.cssText = 'margin:6px 0;padding:10px;border-radius:10px;border:1px solid var(--primary,#3b82f6);background:var(--card,#18181b);display:flex;flex-direction:column;gap:8px;width:100%;box-sizing:border-box';

    if (mentionItems.length > 0) {
      const chipBar = doc.createElement('div');
      chipBar.style.cssText = 'display:flex;flex-wrap:wrap;gap:5px';
      mentionItems.forEach((m, idx) => {
        const uri = m?.chunk?.value?.scopeItem?.value?.absoluteUri || '';
        const chip = doc.createElement('span');
        chip.style.cssText = 'display:inline-flex;align-items:center;gap:4px;padding:2px 7px;border-radius:999px;font-size:11px;background:color-mix(in srgb,var(--primary,#3b82f6) 16%,transparent);color:var(--primary,#3b82f6)';
        const shortName = decodeURIComponent(uri.split('/').pop() || 'context');
        chip.textContent = `@${shortName}`;
        const rm = doc.createElement('button');
        rm.type = 'button';
        rm.textContent = '×';
        rm.style.cssText = 'border:0;background:transparent;color:inherit;cursor:pointer;padding:0 2px';
        rm.addEventListener('click', () => {
          const pos = mentionItems.indexOf(m);
          if (pos >= 0) mentionItems.splice(pos, 1);
          chip.remove();
        });
        chip.appendChild(rm);
        chipBar.appendChild(chip);
      });
      overlay.appendChild(chipBar);
    }

    const ta = doc.createElement('textarea');
    ta.value = initialText;
    ta.rows = Math.min(10, Math.max(3, initialText.split('\n').length + 1));
    ta.setAttribute('data-testid', 'ah-inline-edit-textarea');
    ta.style.cssText = 'width:100%;box-sizing:border-box;resize:vertical;padding:8px;border-radius:7px;border:1px solid var(--border,#334155);background:var(--background,#0f172a);color:var(--foreground,#f8fafc);font:13px/1.45 var(--font-sans,sans-serif);outline:none';

    const statusLine = doc.createElement('div');
    statusLine.setAttribute('role', 'status');
    statusLine.style.cssText = 'font-size:11.5px;color:var(--destructive,#ef4444);display:none';

    const closeOverlay = () => {
      overlay.remove?.();
      if (activeEditOverlay?.overlayEl === overlay) activeEditOverlay = null;
    };

    let inFlight = false;

    const verifyLiveTarget = () => {
      const connected = Boolean(userEl?.isConnected);
      const stepCtx = connected ? kernel.host?.getStepContext?.(userEl) : null;
      const liveProps = connected ? kernel.host?.userMessageProps?.(userEl) : null;
      const liveIdx = liveProps ? kernel.host?.stepIndexOfMeta?.(liveProps.metadata) : undefined;
      const liveKey = liveProps && Number.isInteger(liveIdx) ? computeMessageIdentityKey(liveProps, liveIdx) : '';
      const activeCid = kernel.host?.currentConversationId?.() || '';
      const liveTurns = kernel.host?.readLiveAgentState?.(cid)?.turns?.length ?? null;
      const execNow = kernel.host?.getExecutionSummary?.(cid);
      const busyNow = Boolean(execNow?.running || execNow?.waiting);
      return {
        isConnected: connected,
        activeConversationId: activeCid,
        isBusy: busyNow,
        liveStepIndex: liveIdx,
        liveMessageKey: liveKey,
        liveTurnCount: liveTurns,
        stepHandler: stepCtx?.stepHandler,
        sendMessage: stepCtx?.sendMessage
      };
    };

    const doSubmit = async () => {
      // Acquire single-submission lock BEFORE the first await (before hydrateHistoricalMedia starts)!
      if (inFlight || editMachine.isLocked(cid)) {
        return { ok: false, state: 'LOCKED', error: 'Submission already in progress' };
      }
      // P0-3: Strict live target re-read with ZERO undefined/stale fallbacks!
      const liveTarget = verifyLiveTarget();
      if (!liveTarget.isConnected) {
        statusLine.style.display = 'block';
        statusLine.textContent = kernel.uiText('目标消息节点已卸载，已取消回退。', 'Message unmounted; revert aborted.');
        return { ok: false, state: 'TARGET_UNMOUNTED', error: statusLine.textContent };
      }

      inFlight = true;
      submitBtn.disabled = true;
      let res;
      try {
        res = await editMachine.submitEdit({
          cascadeId: cid,
          stepIndex,
          isConnected: liveTarget.isConnected,
          activeConversationId: liveTarget.activeConversationId,
          isBusy: liveTarget.isBusy,
          liveStepIndex: liveTarget.liveStepIndex,
          expectedMessageKey,
          liveMessageKey: liveTarget.liveMessageKey,
          expectedTurnCount: initialLiveTurns,
          liveTurnCount: liveTarget.liveTurnCount,
          verifyLiveTarget,
          originalItems: origItems,
          text: ta.value,
          mentionItems,
          media,
          comments,
          stepHandler: liveTarget.stepHandler,
          sendMessage: liveTarget.sendMessage
        });
      } finally {
        inFlight = false;
        submitBtn.disabled = false;
      }

      if (res.ok) {
        closeOverlay();
        syncRecoveryBanner(cid);
        kernel.invalidateConversationCache(cid);
      } else if (res.state === 'REVERTED_SEND_FAILED') {
        closeOverlay();
        syncRecoveryBanner(cid);
        kernel.toast({
          title: kernel.uiText(
            res.draft?.bannerZh || RECOVERY_BANNER_TEXT_ZH,
            res.draft?.bannerEn || RECOVERY_BANNER_TEXT_EN
          ),
          message: res.persisted === false && res.storageError
            ? `${res.error} (${res.storageError})`
            : res.error,
          tone: 'error'
        });
      } else if (res.state === 'TARGET_UNMOUNTED') {
        statusLine.style.display = 'block';
        statusLine.textContent = kernel.uiText('目标消息节点已卸载，已取消回退。', 'Message unmounted; revert aborted.');
      } else {
        statusLine.style.display = 'block';
        statusLine.textContent = `${kernel.uiText('未能提交修改：', 'Edit failed: ')}${res.error || res.state}`;
      }
      return res;
    };

    // Preserve IME composition, Mod+Enter submit, and Esc cancel!
    ta.addEventListener('keydown', e => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        closeOverlay();
        return;
      }
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey) {
        e.preventDefault();
        e.stopPropagation();
        void doSubmit();
      }
    });

    const footer = doc.createElement('div');
    footer.style.cssText = 'display:flex;justify-content:space-between;align-items:center;gap:8px';
    const hint = doc.createElement('span');
    hint.style.cssText = 'font-size:11px;color:var(--muted-foreground,#94a3b8)';
    hint.textContent = kernel.uiText('Ctrl/Cmd+Enter 重新发送 · Esc 取消（不移动原生输入框）', 'Ctrl/Cmd+Enter to resend · Esc to cancel');

    const btns = doc.createElement('div');
    btns.style.cssText = 'display:inline-flex;gap:6px';
    const cancelBtn = doc.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.textContent = kernel.uiText('取消', 'Cancel');
    cancelBtn.style.cssText = 'padding:4px 10px;border-radius:6px;border:1px solid var(--border,#334155);background:transparent;color:inherit;font-size:12px;cursor:pointer';
    cancelBtn.addEventListener('click', closeOverlay);

    const submitBtn = doc.createElement('button');
    submitBtn.type = 'button';
    submitBtn.setAttribute('data-testid', 'ah-inline-edit-submit');
    submitBtn.textContent = kernel.uiText('保存并重新生成', 'Save & Regenerate');
    submitBtn.style.cssText = 'padding:4px 11px;border-radius:6px;border:0;background:var(--primary,#3b82f6);color:#fff;font-size:12px;font-weight:500;cursor:pointer';
    submitBtn.addEventListener('click', () => { void doSubmit(); });

    btns.appendChild(cancelBtn);
    btns.appendChild(submitBtn);
    footer.appendChild(hint);
    footer.appendChild(btns);

    overlay.appendChild(ta);
    overlay.appendChild(statusLine);
    overlay.appendChild(footer);

    if (userEl.parentElement) {
      userEl.parentElement.insertBefore(overlay, userEl.nextSibling || null);
      activeEditOverlay = { overlayEl: overlay, userEl, cid, stepIndex };
      ta.focus?.();
    }
  }

  function decorateResponseNode(responseEl) {
    if (disposed || !responseEl?.isConnected) return;
    const s = kernel.settings;
    const sideTab = responseEl.closest?.('[data-testid="side-question-tab-conversation"], [data-testid="subagent-tab-conversation"]');
    const cid = (sideTab && sideTab.getAttribute?.('data-cascade-id'))
      || kernel.host?.composerCascadeId?.(responseEl)
      || kernel.host?.currentConversationId?.()
      || '';

    // #5 Single tilde fix across all markdown roots inside response
    for (const mdRoot of responseEl.querySelectorAll?.('[data-markdown-root]') || []) {
      applySingleTildeFixToRoot(mdRoot, {
        enabled: Boolean(s.enabled !== false && s.singleWavyStrikethrough),
        cache: singleTildeCache,
        fiberFn: kernel.host?.fiber
      });
    }

    if (s.enabled === false) return;
    if (cid && !convMetrics.has(cid)) {
      void ensureConvMetrics(cid).then(() => {
        if (!disposed && responseEl.isConnected) decorateResponseNode(responseEl);
      });
    }

    const turn = cid ? resolveTurnForResponse(responseEl, cid) : null;
    const exec = cid ? kernel.host?.getExecutionSummary?.(cid) : null;
    const isAuto = Boolean(cid && isAutoCommitTrajectory(kernel.host?.getStore?.()?.getState?.()?.trajectorySummaries?.summaries?.[cid]));
    const totalTurns = convMetrics.get(cid)?.telemetry?.turnCount ?? convMetrics.get(cid)?.turns?.length ?? 0;
    const isRunningTurn = Boolean(turn?.status === 'running' || (exec?.running && (!turn || turn.turnNumber === totalTurns)));

    // #3 Non-invasive stage updates fold (defers cleanly if native segment hook is active)
    applyNonInvasiveStageFold(responseEl, {
      enabled: Boolean(s.stageUpdates),
      isRunning: isRunningTurn,
      isAutoSubmitted: isAuto,
      nativeSegmentHookActive: Boolean(kernel.host?.hasNativeSegmentHook?.()),
      fiberFn: kernel.host?.fiber,
      doc,
      uiText: kernel.uiText
    });

    if (!turn) return;

    // Reused-DOM turn identity check: clean up stale bar if virtualized node switched turns
    const identity = `${cid}:${turn.stepIndexStart}:${turn.stepIndexEnd}`;
    const prevIdentity = responseEl.getAttribute?.('data-ah-turn-id');
    if (prevIdentity && prevIdentity !== identity) {
      restoreWorkedForInScope(responseEl);
      responseEl.querySelector?.('[data-agy-hyper-root="turn-meta"]')?.remove?.();
    }
    responseEl.setAttribute?.('data-ah-turn-id', identity);

    // #15 Timing rewrite
    syncWorkedForLabel(responseEl, turn, s);

    // #16, #17, #18 Turn footer metadata & branch trigger
    const toolbar = responseEl.querySelector?.('[data-testid="cascade-system-message-toolbar"]');
    const footerHost = toolbar || responseEl;
    renderTurnFooterBar(footerHost, null, turn, cid, s, identity);
  }

  function syncUserStepsAndCompactionAndSubagents() {
    if (disposed || !doc?.querySelectorAll) return;
    const s = kernel.settings;
    if (s.enabled === false) return;

    const activeCid = kernel.host?.currentConversationId?.() || '';
    syncRecoveryBanner(activeCid);

    const data = activeCid ? convMetrics.get(activeCid) : null;
    const compactByStart = new Map(
      (Array.isArray(data?.turns) ? data.turns : [])
        .filter(t => t.isCompactionTurn)
        .map(t => [t.stepIndexStart, t])
    );

    // #19 Message edit button & #15/#17 compaction turn anchor after user-input-step
    for (const userEl of doc.querySelectorAll('[data-testid="user-input-step"]')) {
      const actions = userEl.querySelector?.('[data-testid="user-message-actions"]');
      if (actions) {
        let editBtn = actions.querySelector?.('[data-testid="ah-edit-message-btn"]');
        if (s.messageEdit) {
          if (!editBtn) {
            editBtn = doc.createElement('button');
            editBtn.type = 'button';
            editBtn.setAttribute('data-agy-hyper-root', 'edit-btn');
            editBtn.setAttribute('data-testid', 'ah-edit-message-btn');
            editBtn.title = kernel.uiText('编辑消息', 'Edit message');
            editBtn.textContent = '✎';
            editBtn.style.cssText = 'display:inline-flex;align-items:center;justify-content:center;width:26px;height:26px;border-radius:6px;border:0;background:transparent;color:var(--muted-foreground,#94a3b8);cursor:pointer;font-size:13px';
            editBtn.addEventListener('click', e => {
              e.stopPropagation();
              openNonInvasiveMessageEdit(userEl);
            });
            actions.appendChild(editBtn);
          }
        } else {
          editBtn?.remove?.();
        }
      }

      // Compaction turn meta anchored right after user-input-step
      if (s.turnMeta && compactByStart.size > 0 && userEl.parentElement) {
        const props = kernel.host?.userMessageProps?.(userEl);
        const idx = kernel.host?.stepIndexOfMeta?.(props?.metadata);
        const cTurn = Number.isInteger(idx) ? compactByStart.get(idx) : null;
        if (cTurn) {
          renderTurnFooterBar(userEl.parentElement, userEl.nextSibling, cTurn, activeCid, s, `compact:${activeCid}:${idx}`);
        }
      }
    }

    // #20 Subagent telemetry badges (reads canonical contextWindow & telemetry via shared kernel cache)
    for (const node of doc.querySelectorAll('[data-testid="subagent-node"][data-cascade-id]')) {
      const subId = String(node.getAttribute('data-cascade-id') || '').trim();
      let badge = node.querySelector?.('[data-testid="ah-subagent-badge"]');
      if (!s.subagentTelemetry || !subId) {
        badge?.remove?.();
        continue;
      }
      if (!subagentMetrics.has(subId)) {
        subagentMetrics.set(subId, null);
        void kernel.fetchConversationMetrics(subId).then(res => {
          if (!disposed && res) {
            subagentMetrics.set(subId, res);
            syncUserStepsAndCompactionAndSubagents();
          }
        }).catch(() => {});
      }
      const subData = subagentMetrics.get(subId);
      if (!subData) continue;
      if (!badge) {
        badge = doc.createElement('button');
        badge.type = 'button';
        badge.setAttribute('data-agy-hyper-root', 'subagent-badge');
        badge.setAttribute('data-testid', 'ah-subagent-badge');
        badge.style.cssText = 'margin-left:auto;padding:1px 6px;border-radius:999px;border:1px solid var(--border,rgba(148,163,184,.25));background:var(--secondary,#1e293b);color:var(--muted-foreground,#94a3b8);font:10.5px/1.3 var(--font-sans,sans-serif);font-variant-numeric:tabular-nums;cursor:pointer;flex-shrink:0';
        badge.addEventListener('click', e => {
          e.stopPropagation();
          const cur = subagentMetrics.get(subId);
          if (!cur) return;
          const tel = cur.telemetry || {};
          kernel.portal.open({
            owner: `subagent:${subId}`,
            anchorEl: badge,
            placement: 'left-start',
            width: 280,
            ariaLabel: subId,
            render({ doc: d }) {
              const box = d.createElement('div');
              box.style.cssText = 'display:flex;flex-direction:column;gap:5px;padding:3px';
              const h = d.createElement('div');
              h.style.fontWeight = '600';
              h.textContent = cur.modelName || 'Subagent';
              const b = d.createElement('div');
              b.style.cssText = 'font-size:11.5px;color:var(--muted-foreground,#94a3b8)';
              b.textContent = `In ${formatCompactTokens((tel.totalInput || 0) + (tel.totalCacheRead || 0), s.tokenUnit, s.language)} · Out ${formatCompactTokens(tel.totalOutput || 0, s.tokenUnit, s.language)} · Turns ${tel.turnCount || 0}`;
              box.appendChild(h);
              box.appendChild(b);
              return box;
            }
          });
        });
        node.appendChild(badge);
      }
      const cw = subData.contextWindow || {};
      const tel = subData.telemetry || {};
      const totalTok = (tel.totalInput || 0) + (tel.totalCacheRead || 0) + (tel.totalOutput || 0);
      const label = (typeof cw.usedTokens === 'number' && cw.maxTokens > 0)
        ? `${Math.round((cw.usedTokens / cw.maxTokens) * 100)}%`
        : (totalTok > 0 ? formatCompactTokens(totalTok, s.tokenUnit, s.language) : '--');
      badge.textContent = label;
    }
  }

  function ensureIntersectionObserver() {
    if (io || typeof win?.IntersectionObserver !== 'function') return io;
    io = new win.IntersectionObserver(entries => {
      if (disposed) return;
      for (const entry of entries || []) {
        if (entry.isIntersecting) {
          visibleResponses.add(entry.target);
          decorateResponseNode(entry.target);
        } else {
          visibleResponses.delete(entry.target);
        }
      }
    }, { rootMargin: '400px 0px' });
    return io;
  }

  function scanContainers() {
    if (disposed || !doc?.querySelectorAll) return;
    const obs = ensureIntersectionObserver();
    for (const resp of doc.querySelectorAll('[data-testid="agent-response"]')) {
      if (obs) {
        obs.observe(resp);
        if (visibleResponses.has(resp)) decorateResponseNode(resp);
      } else {
        decorateResponseNode(resp);
      }
    }
    syncUserStepsAndCompactionAndSubagents();
  }

  const unsubInvalid = kernel.bus.on('conversation:invalidated', data => {
    if (data?.conversationId) {
      convMetrics.delete(data.conversationId);
      subagentMetrics.delete(data.conversationId);
      void ensureConvMetrics(data.conversationId, { force: true }).then(() => scanContainers());
    }
  });

  function sync() {
    if (disposed) return;
    const cid = kernel.host?.currentConversationId?.();
    if (cid) {
      void ensureConvMetrics(cid).then(() => scanContainers());
    }
    scanContainers();

    if (!domObserver && doc?.body && typeof MutationObserver === 'function') {
      let timer = null;
      domObserver = new MutationObserver(records => {
        if (disposed || timer || isHyperSelfMutation(records)) return;
        timer = setTimeout(() => {
          timer = null;
          scanContainers();
        }, 90);
      });
      domObserver.observe(doc.body, { childList: true, subtree: true });
    }
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    ctrl?.abort();
    unsubInvalid();
    io?.disconnect?.();
    io = null;
    domObserver?.disconnect?.();
    domObserver = null;
    visibleResponses.clear();
    restoreWorkedForInScope(null);
    activeEditOverlay?.overlayEl?.remove?.();
    activeEditOverlay = null;
    recoveryBannerEl?.remove?.();
    recoveryBannerEl = null;
    if (doc?.querySelectorAll) {
      for (const el of doc.querySelectorAll('[data-ah-stage-folded]')) {
        el.removeAttribute('data-ah-stage-folded');
        el.removeAttribute('data-ah-stage-expanded');
      }
      for (const d of doc.querySelectorAll('[data-ah-single-tilde]')) {
        d.removeAttribute('data-ah-single-tilde');
      }
      for (const n of doc.querySelectorAll('[data-agy-hyper-root="turn-meta"], [data-agy-hyper-root="stage-toggle"], [data-agy-hyper-root="edit-btn"], [data-agy-hyper-root="subagent-badge"]')) {
        n.remove?.();
      }
    }
  }

  return {
    editMachine,
    scanContainers,
    decorateResponseNode,
    sync,
    dispose
  };
}
