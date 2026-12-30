// Zero-copy Protobuf wire reader and verified Antigravity 2.43+ schema decoders.
// Zero external dependencies.

const utf8Decoder = new TextDecoder('utf-8', { fatal: false });

function asUint8View(bytes) {
  if (!bytes) return new Uint8Array(0);
  if (bytes instanceof Uint8Array) return bytes;
  if (ArrayBuffer.isView(bytes)) {
    return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }
  if (bytes instanceof ArrayBuffer) return new Uint8Array(bytes);
  return Uint8Array.from(bytes);
}

// Verified Antigravity model enums, independent of conversation generation history.
export const KNOWN_MODEL_ENUMS = new Map([
  [342, 'GPT-OSS 120B (Medium)'],
  [1016, 'Gemini 3.1 Pro (High)'],
  [1026, 'Claude Opus 4.6 (Thinking)'],
  [1035, 'Claude Sonnet 4.6 (Thinking)'],
  [1071, 'Gemini 3.6 Flash (High)'],
  [1132, 'Gemini 3.5 Flash (High)'],
  [1298, 'Gemini 3.7 Flash'],
  [1318, 'Gemini 3.8 Flash (High)'],
  [1319, 'Gemini 3.8 Flash (Medium)'],
  [1320, 'Gemini 3.8 Flash'],
  [1401, 'Claude Opus 5.5 (Medium)'],
  [1402, 'Claude Opus 5.5 (High)'],
  [1417, 'Gemini Argon (High)'],
  [1418, 'Gemini Argon (Medium)'],
  [1419, 'Gemini Argon (Low)'],
  [1427, 'Gemini Carbon (High)'],
  [1437, 'Gemini Carbon (Medium)'],
  [1525, 'Gemini Hydrogen (High)'],
  [1526, 'Gemini Hydrogen (Medium)'],
  [1527, 'Gemini Hydrogen (Low)'],
  [1528, 'Gemini Hydrogen (XHigh)'],
  [1530, 'Gemini Hydrogen (High)'],
  [1531, 'Gemini Hydrogen (XHigh)'],
  [1532, 'Gemini Neon (High)'],
  [1533, 'Gemini Neon (Medium)'],
  [1535, 'Gemini Neon (XHigh)'],
  [1537, 'Orchestrator (Neon)'],
  [1667, 'Orchestrator (Carbon)'],
  [1668, 'Orchestrator (Argon)'],
  [1669, 'Gemini Hydrogen (Orchestrator)']
]);

export const AMBIGUOUS_DISPLAY_MODEL_ENUMS = new Set([1525, 1528, 1530, 1531]);

export const knownModelName = modelEnum => KNOWN_MODEL_ENUMS.get(modelEnum) || '';

/**
 * Zero-copy protobuf wire decoder returning `Map<fieldNumber, Array<number | Uint8Array>>`.
 * Uses `subarray` slices directly over the input buffer without copying bytes.
 */
export function fields(bytes) {
  const data = asUint8View(bytes);
  const result = new Map();
  let offset = 0;

  const varint = () => {
    let value = 0n;
    for (let shift = 0n; shift < 70n && offset < data.length; shift += 7n) {
      const byte = data[offset++];
      value |= BigInt(byte & 127) << shift;
      if (!(byte & 128)) return value;
    }
    throw new Error('Invalid protobuf varint');
  };

  while (offset < data.length) {
    const key = Number(varint());
    const number = key >>> 3;
    const wire = key & 7;
    if (!number) throw new Error('Invalid protobuf field number 0');

    let value;
    if (wire === 0) {
      value = Number(BigInt.asIntN(64, varint()));
    } else if (wire === 2 || wire === 1 || wire === 5) {
      const length = wire === 2 ? Number(varint()) : (wire === 1 ? 8 : 4);
      if (length < 0 || offset + length > data.length) {
        throw new Error('Truncated protobuf length-delimited field');
      }
      value = data.subarray(offset, offset + length);
      offset += length;
    } else {
      throw new Error(`Unsupported protobuf wire type: ${wire}`);
    }

    let bucket = result.get(number);
    if (!bucket) {
      bucket = [];
      result.set(number, bucket);
    }
    bucket.push(value);
  }
  return result;
}

export const first = (map, number, fallback = null) => map?.get(number)?.[0] ?? fallback;

export const nested = (map, number) => {
  const raw = first(map, number);
  return raw && typeof raw !== 'number' ? fields(raw) : new Map();
};

export function string(map, number) {
  const raw = first(map, number);
  if (!raw || typeof raw === 'number') return '';
  const view = asUint8View(raw);
  return view.byteLength ? utf8Decoder.decode(view) : '';
}

export function decodeBytesUtf8(raw) {
  if (!raw || typeof raw === 'number') return '';
  const view = asUint8View(raw);
  return view.byteLength ? utf8Decoder.decode(view) : '';
}

export function milliseconds(bytes) {
  if (!bytes || typeof bytes === 'number') return null;
  const map = fields(bytes);
  return first(map, 1, 0) * 1000 + first(map, 2, 0) / 1e6;
}

export function unpackVarints(rawList) {
  if (!Array.isArray(rawList) || !rawList.length) return [];
  const out = [];
  for (const value of rawList) {
    if (typeof value === 'number') {
      out.push(value);
      continue;
    }
    const view = asUint8View(value);
    let index = 0;
    let shift = 0;
    for (let i = 0; i < view.length; i++) {
      const byte = view[i];
      index |= (byte & 127) << shift;
      if (byte & 128) {
        shift += 7;
      } else {
        out.push(index);
        index = 0;
        shift = 0;
      }
    }
  }
  return out;
}

export function decodeGeneration(bytes) {
  const generation = fields(bytes);
  const chat = nested(generation, 1); // CortexStepGeneratorMetadata.chat_model
  const plannerConfig = nested(generation, 3); // CascadePlannerConfig
  const planExecute = nested(plannerConfig, 60); // PlanExecuteConfig
  const usage = nested(chat, 4); // ChatModelMetadata.usage
  const start = nested(chat, 9);
  const context = nested(start, 10); // ChatStartMetadata.context_window_metadata
  const breakdown = nested(context, 3);
  const modelEnum = first(chat, 3, 0) || null;
  const executionModelEnum = first(planExecute, 1, 0) || null;

  let requestId = '';
  for (const headerBytes of chat.get(20) || []) {
    if (typeof headerBytes === 'number') continue;
    const entry = fields(headerBytes);
    if (string(entry, 1) === 'request_id') {
      requestId = string(entry, 2);
      break;
    }
  }

  const retryErrors = [];
  for (const errBytes of chat.get(17) || []) {
    if (typeof errBytes === 'number') continue;
    const msg = string(fields(errBytes), 3);
    if (msg) retryErrors.push(msg);
  }

  const maxContextTokens = first(context, 4, 0);
  const contextSnapshot = maxContextTokens > 0
    ? {
        usedTokens: first(context, 1, 0),
        maxTokens: maxContextTokens,
        categories: (breakdown.get(1) || []).map((grpBytes, index) => {
          const group = fields(grpBytes);
          const children = (group.get(5) || []).map(childBytes => {
            const child = fields(childBytes);
            return { label: string(child, 1), tokens: first(child, 3, 0) };
          });
          return {
            key: `group-${index}`,
            label: string(group, 1),
            tokens: first(group, 4, 0),
            children,
            tone: 'active'
          };
        })
      }
    : null;

  return {
    executionId: string(generation, 4),
    error: string(generation, 5),
    stepIndices: unpackVarints(generation.get(2)),
    modelName: string(chat, 21) || string(chat, 19) || KNOWN_MODEL_ENUMS.get(modelEnum) || '',
    responseModel: string(chat, 19),
    responseModelFull: string(chat, 22),
    apiProvider: first(usage, 6, 0) || null,
    serviceTier: string(usage, 13),
    modelEnum,
    executionModelEnum,
    role: executionModelEnum ? (modelEnum === executionModelEnum ? 'execution' : 'planner') : '',
    providerInputTokens: usage.has(2) || usage.has(5) ? first(usage, 2, 0) + first(usage, 5, 0) : null,
    inputTokens: first(usage, 2, 0),
    cacheReadTokens: first(usage, 5, 0),
    outputTokens: first(usage, 3, 0),
    thinkingTokens: first(usage, 9, 0),
    responseTokens: first(usage, 10, 0),
    requestId,
    retries: first(chat, 14, 0),
    retryErrors,
    ttftMs: milliseconds(first(chat, 11)),
    streamingMs: milliseconds(first(chat, 12)),
    context: contextSnapshot
  };
}

export function decodeStepMetadata(bytes) {
  if (!bytes || !bytes.length) {
    return {
      createdMs: null,
      viewableMs: null,
      finishedMs: null,
      completedMs: null,
      startedMs: null,
      toolCallId: '',
      metaFields: null
    };
  }
  const f = fields(bytes);
  const createdMs = milliseconds(first(f, 1));
  const viewableMs = milliseconds(first(f, 6));
  const finishedMs = milliseconds(first(f, 7));
  const completedMs = milliseconds(first(f, 8));
  const startedMs = milliseconds(first(f, 32));
  const toolCallId = f.has(4) ? string(nested(f, 4), 1) : '';
  return {
    createdMs,
    viewableMs,
    finishedMs,
    completedMs,
    startedMs,
    toolCallId,
    metaFields: f
  };
}

export function estimateTextTokens(text = '') {
  if (!text) return 0;
  let cjk = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (
      (code >= 0x4E00 && code <= 0x9FFF) ||
      (code >= 0x3400 && code <= 0x4DBF) ||
      (code >= 0x3000 && code <= 0x303F) ||
      (code >= 0xFF00 && code <= 0xFFEF)
    ) {
      cjk++;
    }
  }
  const other = text.length - cjk;
  return Math.ceil(cjk * 1.15 + other / 3.8);
}

export function decodeCheckpointTokens(stepPayload) {
  if (!stepPayload || !stepPayload.length) return 0;
  try {
    const payload = fields(stepPayload);
    const cp = nested(payload, 30);
    if (!cp || !cp.size) return 0;
    const summary = string(cp, 5);
    let tokens = estimateTextTokens(summary);
    for (const reqBuf of cp.get(30) || []) {
      if (typeof reqBuf === 'number') continue;
      const reqText = string(fields(reqBuf), 1);
      tokens += estimateTextTokens(reqText);
    }
    const artifactCount = (cp.get(14) || []).length;
    tokens += Math.min(artifactCount, 200) * 35;
    return tokens > 0 ? Math.max(500, tokens) : 0;
  } catch {
    return 0;
  }
}

export function classifyCheckpoint(stepPayload, { status = null, hasStatus = false, hasPayload = true } = {}) {
  if (!hasPayload) {
    return { isCompaction: !hasStatus || status === 3 || status === 5, summaryTokens: 0 };
  }
  if (stepPayload && stepPayload.length) {
    try {
      const payload = fields(stepPayload);
      const cp = nested(payload, 30);
      if (cp && cp.size) {
        if (string(cp, 5)) {
          return { isCompaction: true, summaryTokens: decodeCheckpointTokens(stepPayload) };
        }
        return { isCompaction: false, summaryTokens: 0 };
      }
      if (hasStatus && status === 5) {
        return { isCompaction: true, summaryTokens: 0 };
      }
      return { isCompaction: false, summaryTokens: 0 };
    } catch {
      return { isCompaction: false, summaryTokens: 0 };
    }
  }
  if (hasStatus && status === 5) {
    return { isCompaction: true, summaryTokens: 0 };
  }
  return { isCompaction: false, summaryTokens: 0 };
}

/**
 * Extracts hidden CHECKPOINT LLM usage from `step_type === 23` rows (`steps.metadata` field 9 or 28.2)
 * when not already covered by `gen_metadata`.
 */
export function extractCheckpointRequest(row, {
  isCompaction = true,
  coveredSteps = new Set(),
  coveredRequestIds = new Set(),
  resolvePrecedingModel = (_idx, modelEnum) => KNOWN_MODEL_ENUMS.get(modelEnum) || ''
} = {}) {
  const f = row?.metaFields;
  if (!f || coveredSteps.has(row.idx)) return null;

  const usage9 = f.has(9) ? nested(f, 9) : null;
  const hasUsage9 = Boolean(
    usage9 && usage9.size &&
    (first(usage9, 2, 0) > 0 || first(usage9, 3, 0) > 0 || first(usage9, 5, 0) > 0)
  );
  const usage = hasUsage9 ? usage9 : nested(nested(f, 28), 2);
  if (!usage || !usage.size) return null;

  const modelEnum = first(usage, 1, 0) || null;
  const inputTokens = first(usage, 2, 0);
  const outputTokens = first(usage, 3, 0);
  const cacheReadTokens = first(usage, 5, 0);
  const thinkingTokens = first(usage, 9, 0);
  const responseTokens = first(usage, 10, 0);
  const requestId = string(usage, 7) || string(usage, 11) || string(f, 35) || '';

  if (!(inputTokens > 0 || outputTokens > 0 || cacheReadTokens > 0)) return null;
  if (requestId && coveredRequestIds.has(requestId)) return null;

  const endMs = row.completedMs ?? row.finishedMs;
  const startAnchorMs = Number.isFinite(row.createdMs) ? row.createdMs : row.startedMs;
  const durationMs = Number.isFinite(startAnchorMs) && Number.isFinite(endMs) && endMs >= startAnchorMs
    ? endMs - startAnchorMs
    : null;
  const modelName = resolvePrecedingModel(row.idx, modelEnum);

  return {
    stepIndex: row.idx,
    modelEnum,
    modelName,
    requestId,
    timestampMs: Number.isFinite(startAnchorMs) ? startAnchorMs : (Number.isFinite(endMs) ? endMs : null),
    durationMs,
    inputTokens,
    cacheReadTokens,
    outputTokens,
    thinkingTokens,
    responseTokens,
    isCompaction
  };
}

export function decodePlannerToolCallIds(stepPayload) {
  if (!stepPayload || !stepPayload.length) return [];
  try {
    const planner = nested(fields(stepPayload), 20);
    return (planner.get(7) || [])
      .filter(call => typeof call !== 'number')
      .map(call => string(fields(call), 1));
  } catch {
    return [];
  }
}

export function parseWorkspaceUri(uri = '') {
  const raw = String(uri || '').trim();
  if (!raw) return null;
  let path = raw;
  if (/^file:\/\//i.test(path)) {
    path = path.replace(/^file:\/\//i, '');
    if (/^localhost\//i.test(path)) path = path.slice('localhost'.length);
  } else if (/^vscode-remote:\/\//i.test(path)) {
    path = path.replace(/^vscode-remote:\/\/[^/]*/i, '');
  }
  try {
    path = decodeURIComponent(path);
  } catch {}
  path = path.replace(/\\/g, '/');
  if (/^\/[a-zA-Z]:(?:\/|$)/.test(path)) path = path.slice(1);
  if (path.length > 1) path = path.replace(/\/+$/, '');
  if (!path) return null;
  const segments = path.split('/').filter(Boolean);
  const name = segments.at(-1) || path;
  return { name, path };
}

export function decodeWorkspaceDetails(bytes) {
  if (!bytes || !bytes.length) return null;
  try {
    const root = fields(bytes);
    const projectId = string(root, 18);
    const worktreeId = string(root, 19);
    const workspaces = [];
    for (const buf of root.get(1) || []) {
      if (!buf || typeof buf === 'number' || !buf.length) continue;
      try {
        const w = fields(buf);
        const folderParsed = parseWorkspaceUri(string(w, 1) || string(w, 2));
        if (!folderParsed) continue;
        const gitRootParsed = parseWorkspaceUri(string(w, 2));
        const repoMeta = nested(w, 3);
        const repoName = repoMeta.size ? string(repoMeta, 1) : '';
        const recordedBranch = string(w, 4);
        workspaces.push({
          name: folderParsed.name,
          path: folderParsed.path,
          ...(gitRootParsed ? { gitRootPath: gitRootParsed.path } : {}),
          ...(repoName ? { repoName } : {}),
          ...(recordedBranch ? { recordedBranch } : {})
        });
      } catch {}
    }
    if (!workspaces.length) {
      for (const buf of root.get(7) || []) {
        if (!buf || typeof buf === 'number' || !buf.length) continue;
        const raw = decodeBytesUtf8(buf).trim();
        if (!/^(?:file:\/\/|vscode-remote:\/\/|[a-zA-Z]:[\\/]|\/)/i.test(raw)) continue;
        const parsed = parseWorkspaceUri(raw);
        if (parsed) workspaces.push({ name: parsed.name, path: parsed.path });
      }
    }
    if (!workspaces.length) return null;
    return {
      ...workspaces[0],
      ...(projectId ? { projectId } : {}),
      ...(worktreeId ? { worktreeId } : {}),
      workspaces
    };
  } catch {
    return null;
  }
}

export function decodeWorkspaceMetadata(bytes) {
  const details = decodeWorkspaceDetails(bytes);
  return details ? { name: details.name, path: details.path } : null;
}

export function isBufferedTailFlush(outputTokens, streamingMs, durationMs) {
  return Boolean(
    durationMs > 0 &&
    streamingMs != null &&
    streamingMs < 1500 &&
    (streamingMs / durationMs) < 0.06 &&
    outputTokens >= 500
  );
}

export function resolveRequestSpeed({ outputTokens, ttftMs, streamingMs, durationMs } = {}) {
  const outTok = Number.isFinite(outputTokens) ? outputTokens : 0;
  const resolvedDurationMs = durationMs != null
    ? durationMs
    : (ttftMs != null && streamingMs != null ? ttftMs + streamingMs : null);
  const bufferedTail = isBufferedTailFlush(outTok, streamingMs, resolvedDurationMs);
  const isStreamed = Boolean(
    streamingMs != null &&
    streamingMs >= 500 &&
    outTok >= 20 &&
    !bufferedTail
  );
  const tpsDurationMs = isStreamed ? streamingMs : resolvedDurationMs;
  const tps = outTok > 0 && tpsDurationMs != null && tpsDurationMs > 0
    ? Number((outTok * 1000 / tpsDurationMs).toFixed(1))
    : null;
  const wholeTps = outTok > 0 && resolvedDurationMs != null && resolvedDurationMs > 0
    ? Number((outTok * 1000 / resolvedDurationMs).toFixed(1))
    : null;
  const tpsMode = tps == null ? null : (isStreamed ? 'stream' : 'whole');
  return { durationMs: resolvedDurationMs, tpsDurationMs, tps, wholeTps, tpsMode, isStreamed };
}

/**
 * Resolves active linear step sequence from JSONL records, pruning reverted branches
 * whenever a `step_index` is reused (`step_index <= previous step_index`).
 */
export function resolveActiveTranscriptSteps(records) {
  const steps = [];
  let lastIndexed = -1;
  for (const step of records) {
    if (!step || typeof step !== 'object') continue;
    const index = step.step_index;
    if (Number.isInteger(index) && index >= 0) {
      while (lastIndexed >= 0 && steps[lastIndexed].step_index >= index) {
        steps.length = lastIndexed;
        do {
          lastIndexed--;
        } while (lastIndexed >= 0 && !(Number.isInteger(steps[lastIndexed].step_index) && steps[lastIndexed].step_index >= 0));
      }
      lastIndexed = steps.length;
    }
    steps.push(step);
  }
  return steps;
}

export function classifyToolCall(call) {
  const rawName = String(call?.name || 'tool').trim();
  const shortName = rawName.replace(/^[^:]+:/, '');
  const args = call?.args && typeof call.args === 'object' ? call.args : {};
  let detailTitle = '';
  let groupKey = 'other';
  let groupLabel = 'Tools';

  if (shortName === 'read_file') {
    groupKey = 'read';
    groupLabel = 'Read';
    detailTitle = String(args.Path || args.path || '');
  } else if (shortName === 'write_file' || shortName === 'edit_file') {
    groupKey = 'edit';
    groupLabel = 'Edit';
    detailTitle = String(args.Path || args.path || '');
  } else if (shortName === 'run_command') {
    groupKey = 'command';
    groupLabel = 'Command';
    detailTitle = String(args.toolSummary || args.CommandLine || '').slice(0, 180);
  } else if (shortName === 'invoke_subagent' || shortName === 'send_message') {
    groupKey = 'subagent';
    groupLabel = 'Subagent';
    detailTitle = String(args.Role || args.TypeName || args.Recipient || '');
  } else if (shortName === 'search_web') {
    groupKey = 'search';
    groupLabel = 'Search';
    detailTitle = String(args.query || '');
  } else if (shortName === 'update_focus') {
    groupKey = 'meta';
    groupLabel = 'Focus';
    detailTitle = String(args.focus || '');
  } else {
    detailTitle = Object.values(args).find(v => typeof v === 'string' && v.trim()) || '';
  }

  return {
    toolName: shortName,
    rawToolName: rawName,
    groupKey,
    groupLabel,
    itemLabel: shortName,
    detailTitle: String(detailTitle).slice(0, 240)
  };
}
