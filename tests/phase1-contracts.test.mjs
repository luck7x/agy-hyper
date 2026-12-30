import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { MessageChannel } from 'node:worker_threads';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

import {
  HYPER_BINDING_NAME,
  PUSH_EVENT_NAMES,
  RPC_METHODS,
  SIDE_EFFECT_METHODS,
  validateRpcEnvelope
} from '../sidecars/hyper/protocol.mjs';
import {
  DEFAULT_SETTINGS,
  createSettingsStore
} from '../sidecars/hyper/settings-store.mjs';
import {
  KNOWN_MODEL_ENUMS,
  decodeCheckpointTokens,
  decodeGeneration
} from '../sidecars/hyper/protobuf-lite.mjs';
import {
  BASELINE_RATES,
  estimateCacheSavingsUsd,
  estimateCost,
  formatUsd,
  pricingKey
} from '../sidecars/hyper/pricing.mjs';
import {
  computeEventSemanticKey,
  deduplicateUsageEvents,
  discoverConversationDbFiles
} from '../sidecars/hyper/cli-usage.mjs';
import { createHyperDbEngine, parseChecklist } from '../sidecars/hyper/db-worker.mjs';
import {
  createTranslatorService,
  maskTechnicalMarkdown,
  parseWindowsRegProxy,
  shouldBypassProxy,
  unmaskTechnicalMarkdown
} from '../sidecars/hyper/translate-worker.mjs';
import {
  createFileActionsService,
  parseUriLineAnchor
} from '../sidecars/hyper/file-actions.mjs';
import {
  createCdpChannel,
  isMainChatPageTarget
} from '../sidecars/hyper/cdp-channel.mjs';
import {
  makeTranslationCacheKey
} from '../sidecars/hyper/migrate-powertools.mjs';
import {
  startHyperSidecar
} from '../sidecars/hyper/main.mjs';

const execFileAsync = promisify(execFile);
const HERE = dirname(fileURLToPath(import.meta.url));
const HYPER_ROOT = resolve(HERE, '..');
const TEST_SANDBOX = join(tmpdir(), `agy-hyper-p1-test-${process.pid}`);

const METRICS = {
  coldIndexMs: 0,
  hotIndexMs: 0,
  eventLoopP99Ms: 0,
  olap10kMs: 0,
  translateCacheHitMs: 0,
  securityBlockedCount: 0,
  securityTotalVectors: 0
};

// --- Minimal Protobuf Wire Encoder for Realistic Conversation DB Fixtures ---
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

function encodeStepMeta({
  createdMs,
  viewableMs,
  finishedMs,
  completedMs,
  startedMs,
  toolCallId = '',
  checkpointUsage = null
}) {
  const parts = [];
  if (createdMs != null) parts.push(pbBytesField(1, pbTimestamp(createdMs)));
  if (toolCallId) parts.push(pbBytesField(4, pbBytesField(1, toolCallId)));
  if (viewableMs != null) parts.push(pbBytesField(6, pbTimestamp(viewableMs)));
  if (finishedMs != null) parts.push(pbBytesField(7, pbTimestamp(finishedMs)));
  if (completedMs != null) parts.push(pbBytesField(8, pbTimestamp(completedMs)));
  if (startedMs != null) parts.push(pbBytesField(32, pbTimestamp(startedMs)));
  if (checkpointUsage) {
    const u = [];
    if (checkpointUsage.modelEnum) u.push(pbVarintField(1, checkpointUsage.modelEnum));
    if (checkpointUsage.inputTokens) u.push(pbVarintField(2, checkpointUsage.inputTokens));
    if (checkpointUsage.outputTokens) u.push(pbVarintField(3, checkpointUsage.outputTokens));
    if (checkpointUsage.cacheReadTokens) u.push(pbVarintField(5, checkpointUsage.cacheReadTokens));
    if (checkpointUsage.requestId) u.push(pbBytesField(7, checkpointUsage.requestId));
    if (checkpointUsage.thinkingTokens) u.push(pbVarintField(9, checkpointUsage.thinkingTokens));
    parts.push(pbBytesField(9, Buffer.concat(u)));
  }
  return Buffer.concat(parts);
}

function encodeCheckpointPayload(summaryText, artifactCount = 2) {
  const cpParts = [pbBytesField(5, summaryText)];
  for (let i = 0; i < artifactCount; i++) {
    cpParts.push(pbBytesField(14, `artifact-${i}.md`));
  }
  return pbBytesField(30, Buffer.concat(cpParts));
}

function encodeGenerationBlob({
  executionId = 'exec-1',
  stepIndices = [1],
  modelEnum = 1427,
  executionModelEnum = null,
  modelName = '',
  requestId = '',
  inputTokens = 1000,
  cacheReadTokens = 4000,
  outputTokens = 300,
  thinkingTokens = 100,
  ttftMs = 450,
  streamingMs = 2000,
  usedContextTokens = 5000,
  maxContextTokens = 200_000,
  retries = 0,
  error = ''
}) {
  const usage = Buffer.concat([
    pbVarintField(2, inputTokens),
    pbVarintField(3, outputTokens),
    pbVarintField(5, cacheReadTokens),
    pbVarintField(9, thinkingTokens)
  ]);
  const ctxMeta = pbBytesField(
    10,
    Buffer.concat([pbVarintField(1, usedContextTokens), pbVarintField(4, maxContextTokens)])
  );
  const chatParts = [
    pbVarintField(3, modelEnum),
    pbBytesField(4, usage),
    pbBytesField(9, ctxMeta),
    pbBytesField(11, pbTimestamp(ttftMs)),
    pbBytesField(12, pbTimestamp(streamingMs))
  ];
  if (retries > 0) chatParts.push(pbVarintField(14, retries));
  if (requestId) {
    chatParts.push(pbBytesField(20, Buffer.concat([pbBytesField(1, 'request_id'), pbBytesField(2, requestId)])));
  }
  if (modelName) chatParts.push(pbBytesField(21, modelName));

  const genParts = [
    pbBytesField(1, Buffer.concat(chatParts)),
    pbBytesField(2, Buffer.concat(stepIndices.map(i => pbVarint(i)))),
    pbBytesField(4, executionId)
  ];
  if (executionModelEnum) {
    genParts.push(pbBytesField(3, pbBytesField(60, pbVarintField(1, executionModelEnum))));
  }
  if (error) genParts.push(pbBytesField(5, error));
  return Buffer.concat(genParts);
}

function encodeWorkspaceBlob(uriStr) {
  return pbBytesField(1, pbBytesField(1, uriStr));
}

function createConversationSqliteFixture(dbPath) {
  mkdirSync(dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS steps (
      idx INTEGER PRIMARY KEY,
      step_type INTEGER,
      status INTEGER,
      metadata BLOB,
      step_payload BLOB
    );
    CREATE TABLE IF NOT EXISTS gen_metadata (
      idx INTEGER PRIMARY KEY,
      data BLOB
    );
    CREATE TABLE IF NOT EXISTS trajectory_metadata_blob (
      id TEXT PRIMARY KEY,
      data BLOB
    );
  `);
  return db;
}

function collectProjectFiles(dir, acc = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.test-sandbox-')) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) collectProjectFiles(full, acc);
    else if (entry.isFile()) acc.push(full);
  }
  return acc;
}

describe('agy-hyper Phase 1 Contract Gates', () => {
  before(() => {
    for (const entry of readdirSync(HYPER_ROOT, { withFileTypes: true })) {
      if (entry.isDirectory() && entry.name.startsWith('.test-sandbox-')) {
        try { rmSync(join(HYPER_ROOT, entry.name), { recursive: true, force: true }); } catch {}
      }
    }
    rmSync(TEST_SANDBOX, { recursive: true, force: true });
    mkdirSync(TEST_SANDBOX, { recursive: true });
  });

  after(() => {
    try {
      rmSync(TEST_SANDBOX, { recursive: true, force: true, maxRetries: 5, retryDelay: 40 });
    } catch {}
    console.log('\n[Phase 1 Measured Metrics]', JSON.stringify(METRICS, null, 2));
  });

  it('1. Static Gates: 0 forbidden V8 pause APIs, 0 third-party imports, valid manifests & rules', () => {
    const allFiles = collectProjectFiles(HYPER_ROOT);
    const nonTestFiles = allFiles.filter(f => {
      const norm = f.replace(/\\/g, '/');
      return !norm.includes('/tests/') && !norm.endsWith('/renderer/build.mjs');
    });
    assert.ok(nonTestFiles.length >= 15, `Expected >= 15 project files, got ${nonTestFiles.length}`);

    const forbiddenPauseTokens = [
      ['Debugger', 'enable'].join('.'),
      ['Debugger', 'setBreakpoint'].join('.'),
      ['Debugger', 'setVariableValue'].join('.'),
      ['Debugger', 'evaluateOnCallFrame'].join('.'),
      ['ReactDOM', 'createRoot'].join('.')
    ];

    for (const file of nonTestFiles) {
      if (!/\.(?:mjs|js|json|md)$/i.test(file)) continue;
      const content = readFileSync(file, 'utf8');
      for (const token of forbiddenPauseTokens) {
        assert.equal(
          content.includes(token),
          false,
          `Forbidden token "${token}" found in ${file}`
        );
      }
    }

    // Zero third-party imports across all .mjs / .js files (including this test file)
    const codeFiles = allFiles.filter(f => /\.(?:mjs|js)$/i.test(f));
    const importRe = /(?:\bfrom\s+|\bimport\s*\(\s*|\brequire\s*\(\s*)['"]([^'"]+)['"]/g;
    for (const file of codeFiles) {
      const src = readFileSync(file, 'utf8');
      for (const match of src.matchAll(importRe)) {
        const spec = match[1];
        const isAllowed =
          spec.startsWith('node:') ||
          spec.startsWith('./') ||
          spec.startsWith('../') ||
          spec.startsWith('file:');
        assert.equal(isAllowed, true, `Disallowed third-party import "${spec}" in ${file}`);
      }
    }

    // Rules alignment check
    const efficientIo = readFileSync(join(HYPER_ROOT, 'rules', 'efficient-io.md'), 'utf8');
    for (const bannedTool of ['rg', 'fd', 'find', 'sed', 'awk']) {
      const wordRe = new RegExp(`\\b${bannedTool}\\b`, 'i');
      assert.equal(wordRe.test(efficientIo), false, `rules/efficient-io.md must not mention "${bannedTool}"`);
    }

    const stageUpdates = readFileSync(join(HYPER_ROOT, 'rules', 'stage-updates.md'), 'utf8');
    assert.match(stageUpdates, /agy-ember/);
    assert.match(stageUpdates, /next_action:\s*relay/);

    // Manifest schema verification
    const pluginManifest = JSON.parse(readFileSync(join(HYPER_ROOT, 'plugin.json'), 'utf8'));
    assert.equal(pluginManifest.name, 'agy-hyper');
    assert.equal('agents' in pluginManifest, false);
    assert.equal('mcpServers' in pluginManifest, false);

    const sidecarManifest = JSON.parse(readFileSync(join(HYPER_ROOT, 'sidecars', 'hyper', 'sidecar.json'), 'utf8'));
    assert.equal(sidecarManifest.has_web_ui, true);
    assert.equal(sidecarManifest.restart_policy, 'always');
    assert.equal(sidecarManifest.env?.NODE_USE_ENV_PROXY, '0');
    assert.equal(sidecarManifest.ui_config?.views?.[0]?.entrypoint, 'SIDECAR_UI_ENTRYPOINT_AUX_PANE');

    // Protocol contract verification (7 active push events; dead metrics:delta / progress:delta removed)
    assert.equal(HYPER_BINDING_NAME, '__agyHyperBinding');
    assert.equal(RPC_METHODS.length, 16);
    assert.equal(PUSH_EVENT_NAMES.length, 7);
    assert.equal(PUSH_EVENT_NAMES.includes('metrics:delta'), false);
    assert.equal(PUSH_EVENT_NAMES.includes('progress:delta'), false);
    assert.ok(SIDE_EFFECT_METHODS.includes('settings.set'));
  });

  it('2. WAL Consistency Adversarial Suite: append vs tail-delete, same-watermark refill, inner mutation, gen_metadata mutation, JSONL truncation/inode-swap/split-UTF8', async () => {
    const appDir = join(TEST_SANDBOX, 'adv-app');
    const dataDirIncremental = join(TEST_SANDBOX, 'adv-hyper-inc');
    const cid = 'conv-adversarial-01';
    const dbPath = join(appDir, 'conversations', `${cid}.db`);
    const logsDir = join(appDir, 'brain', cid, '.system_generated', 'logs');
    const jsonlPath = join(logsDir, 'transcript.jsonl');
    mkdirSync(logsDir, { recursive: true });

    const srcDb = createConversationSqliteFixture(dbPath);
    const baseTs = 1_798_000_000_000;

    srcDb.prepare('INSERT INTO trajectory_metadata_blob (id, data) VALUES (?, ?)').run(
      'main',
      encodeWorkspaceBlob(pathToFileURL(HYPER_ROOT).href)
    );

    const insertStep = srcDb.prepare(
      'INSERT OR REPLACE INTO steps (idx, step_type, status, metadata, step_payload) VALUES (?, ?, ?, ?, ?)'
    );
    const insertGen = srcDb.prepare('INSERT OR REPLACE INTO gen_metadata (idx, data) VALUES (?, ?)');

    // Turn 1: steps 0..2 + checkpoint step 3 (step_type=23)
    insertStep.run(0, 14, 3, encodeStepMeta({ createdMs: baseTs }), null);
    insertStep.run(1, 15, 3, encodeStepMeta({ createdMs: baseTs + 100, viewableMs: baseTs + 400, finishedMs: baseTs + 1900, completedMs: baseTs + 1900 }), null);
    insertStep.run(2, 16, 3, encodeStepMeta({ createdMs: baseTs + 1950, completedMs: baseTs + 2100 }), null);
    insertStep.run(
      3,
      23,
      3,
      encodeStepMeta({
        createdMs: baseTs + 2200,
        completedMs: baseTs + 3000,
        checkpointUsage: {
          modelEnum: 1427,
          inputTokens: 2000,
          cacheReadTokens: 8000,
          outputTokens: 400,
          thinkingTokens: 50,
          requestId: 'req-cp-1'
        }
      }),
      encodeCheckpointPayload('阶段总结：已完成协议契约与零拷贝解码验证。', 3)
    );

    insertGen.run(
      0,
      encodeGenerationBlob({
        executionId: 'exec-a',
        stepIndices: [1],
        modelEnum: 1427,
        requestId: 'req-gen-0',
        inputTokens: 1200,
        cacheReadTokens: 6000,
        outputTokens: 320,
        thinkingTokens: 80
      })
    );

    const line0 = JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: '<USER_REQUEST>构建一致性引擎</USER_REQUEST>', created_at: new Date(baseTs).toISOString() });
    const line1 = JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', content: '正在初始化 WAL 索引。', input_tokens: 1200, cache_read_tokens: 6000, output_tokens: 320, created_at: new Date(baseTs + 100).toISOString() });
    writeFileSync(jsonlPath, `${line0}\n${line1}\n`, 'utf8');

    const incEngine = createHyperDbEngine({ dataDir: dataDirIncremental, appDataDir: appDir, runMaintenanceOnBoot: false });

    const assertMatchesFreshRebuild = async (label, expectedMode) => {
      const incRes = await incEngine.indexConversation(cid);
      if (expectedMode) {
        assert.equal(incRes.indexMode, expectedMode, `${label}: expected indexMode=${expectedMode}, got ${incRes.indexMode}`);
      }
      const freshDir = join(TEST_SANDBOX, `fresh-rebuild-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`);
      const freshEngine = createHyperDbEngine({ dataDir: freshDir, appDataDir: appDir, runMaintenanceOnBoot: false });
      try {
        const freshRes = await freshEngine.indexConversation(cid);
        assert.deepStrictEqual(incRes.telemetry, freshRes.telemetry, `${label}: telemetry mismatch vs full rebuild`);
        assert.deepStrictEqual(incRes.contextWindow, freshRes.contextWindow, `${label}: contextWindow mismatch vs full rebuild`);
        assert.deepStrictEqual(incRes.turns, freshRes.turns, `${label}: turns mismatch vs full rebuild`);

        const incEvents = incEngine.metricsDb.prepare('SELECT * FROM usage_events WHERE conversation_id = ? ORDER BY event_id').all(cid);
        const freshEvents = freshEngine.metricsDb.prepare('SELECT * FROM usage_events WHERE conversation_id = ? ORDER BY event_id').all(cid);
        assert.deepStrictEqual(incEvents, freshEvents, `${label}: usage_events table mismatch vs full rebuild`);
      } finally {
        freshEngine.close();
        rmSync(freshDir, { recursive: true, force: true });
      }
      return incRes;
    };

    try {
      // 2.0 Initial cold rebuild
      await assertMatchesFreshRebuild('cold-start', 'rebuild');

      // 2.1 Pure append -> must take fast incremental append path & match full rebuild 100%
      insertStep.run(4, 14, 3, encodeStepMeta({ createdMs: baseTs + 5000 }), null);
      insertStep.run(5, 15, 3, encodeStepMeta({ createdMs: baseTs + 5100, viewableMs: baseTs + 5300, finishedMs: baseTs + 6800, completedMs: baseTs + 6800 }), null);
      insertGen.run(
        1,
        encodeGenerationBlob({
          executionId: 'exec-b',
          stepIndices: [5],
          modelEnum: 1532,
          requestId: 'req-gen-1',
          inputTokens: 1500,
          cacheReadTokens: 7200,
          outputTokens: 500,
          thinkingTokens: 120
        })
      );
      const line4 = JSON.stringify({ step_index: 4, type: 'USER_INPUT', content: '继续第二轮', created_at: new Date(baseTs + 5000).toISOString() });
      const line5 = JSON.stringify({ step_index: 5, type: 'PLANNER_RESPONSE', content: '第二轮完成。', input_tokens: 1500, cache_read_tokens: 7200, output_tokens: 500, created_at: new Date(baseTs + 5100).toISOString() });
      writeFileSync(jsonlPath, `${line0}\n${line1}\n${line4}\n${line5}\n`, 'utf8');
      await assertMatchesFreshRebuild('pure-append', 'append');

      // 2.2 Tail delete -> must trigger atomic rebuild
      srcDb.prepare('DELETE FROM steps WHERE idx >= 4').run();
      srcDb.prepare('DELETE FROM gen_metadata WHERE idx >= 1').run();
      writeFileSync(jsonlPath, `${line0}\n${line1}\n`, 'utf8');
      await assertMatchesFreshRebuild('tail-delete', 'rebuild');

      // 2.3 Tail delete + refill to SAME MAX(idx) & COUNT(*) with mutated tokens -> must trigger rebuild
      insertStep.run(
        3,
        23,
        3,
        encodeStepMeta({
          createdMs: baseTs + 2500,
          completedMs: baseTs + 3500,
          checkpointUsage: {
            modelEnum: 1427,
            inputTokens: 9999,
            cacheReadTokens: 1111,
            outputTokens: 777,
            thinkingTokens: 88,
            requestId: 'req-cp-refilled'
          }
        }),
        encodeCheckpointPayload('同水位回退重写后的全新检查点摘要。', 5)
      );
      await assertMatchesFreshRebuild('same-watermark-refill', 'rebuild');

      // 2.4 Inner historical step mutation + extra appended row (newCount > oldCount && newMaxIdx > oldMaxIdx, but prefix mutated!)
      insertStep.run(1, 15, 3, encodeStepMeta({ createdMs: baseTs + 100, completedMs: baseTs + 9999 }), null);
      insertStep.run(4, 14, 3, encodeStepMeta({ createdMs: baseTs + 10_000 }), null);
      await assertMatchesFreshRebuild('mutated-prefix-with-growth', 'rebuild');

      // 2.5 Historical gen_metadata.data mutation without step count change -> must trigger rebuild
      insertGen.run(
        0,
        encodeGenerationBlob({
          executionId: 'exec-a-mutated',
          stepIndices: [1],
          modelEnum: 1532,
          requestId: 'req-gen-0-mutated',
          inputTokens: 4444,
          cacheReadTokens: 2222,
          outputTokens: 888,
          thinkingTokens: 99
        })
      );
      await assertMatchesFreshRebuild('gen-metadata-mutation', 'rebuild');

      // 2.6 JSONL split multibyte UTF-8 trailing bytes + inode swap
      const partialLineObj = JSON.stringify({
        step_index: 4,
        type: 'USER_INPUT',
        content: '测试多字节中文截断：零妥协架构校验通过！',
        created_at: new Date(baseTs + 10_000).toISOString()
      });
      const fullLineBuf = Buffer.from(`${partialLineObj}\n`, 'utf8');
      // Cut right in the middle of a 3-byte Chinese UTF-8 sequence ("架" = E6 9E B6)
      const zhongIdx = fullLineBuf.indexOf(Buffer.from('架构', 'utf8'));
      assert.ok(zhongIdx > 0);
      const splitPoint = zhongIdx + 1; // 1 byte into 3-byte UTF-8 char!
      const baseJsonlBuf = Buffer.from(`${line0}\n${line1}\n`, 'utf8');

      writeFileSync(jsonlPath, Buffer.concat([baseJsonlBuf, fullLineBuf.subarray(0, splitPoint)]));
      const midSplitRes = await incEngine.indexConversation(cid);
      const serializedMid = JSON.stringify(midSplitRes.turns);
      assert.equal(serializedMid.includes('\uFFFD'), false, 'Split multibyte UTF-8 must never produce U+FFFD replacement chars');

      // Flush remaining trailing bytes + newline
      writeFileSync(jsonlPath, Buffer.concat([baseJsonlBuf, fullLineBuf]));
      const completedUtf8Res = await assertMatchesFreshRebuild('split-multibyte-utf8-completed');
      assert.match(completedUtf8Res.turns.at(-1).prompt, /零妥协架构校验通过/);

      // Inode swap via atomic temp file replacement with truncated history
      const swappedPath = `${jsonlPath}.swap`;
      const swappedLine = JSON.stringify({
        step_index: 0,
        type: 'USER_INPUT',
        content: '换 inode 后的全新会话首轮',
        created_at: new Date(baseTs).toISOString()
      });
      writeFileSync(swappedPath, `${swappedLine}\n`, 'utf8');
      rmSync(jsonlPath, { force: true });
      writeFileSync(jsonlPath, readFileSync(swappedPath));
      rmSync(swappedPath, { force: true });
      const inodeSwapRes = await assertMatchesFreshRebuild('jsonl-inode-swap-truncation', 'rebuild');
      assert.equal(inodeSwapRes.turns.length, 1);
      assert.equal(inodeSwapRes.turns[0].prompt, '换 inode 后的全新会话首轮');

      // 2.7 P0-4 Pre-offset 4 KiB window rewrite (head 4 KiB unchanged, tail rewritten at same/larger size!)
      const fillerHead = Array.from({ length: 45 }, (_, idx) =>
        JSON.stringify({
          step_index: idx * 2,
          type: 'USER_INPUT',
          content: `Historical prompt padding block #${idx} — ${'X'.repeat(90)}`,
          created_at: new Date(baseTs + idx * 100).toISOString()
        })
      ).join('\n');
      const tailBefore = JSON.stringify({
        step_index: 200,
        type: 'USER_INPUT',
        content: 'Tail prompt BEFORE in-place rewrite_12345',
        created_at: new Date(baseTs + 20_000).toISOString()
      });
      const tailAfterSameLen = JSON.stringify({
        step_index: 200,
        type: 'USER_INPUT',
        content: 'Tail prompt AFTER! in-place rewrite_99999',
        created_at: new Date(baseTs + 20_000).toISOString()
      });
      assert.equal(Buffer.byteLength(tailBefore), Buffer.byteLength(tailAfterSameLen));
      assert.ok(Buffer.byteLength(fillerHead) > 4096, 'Filler head must exceed 4 KiB so headHash stays identical');

      writeFileSync(jsonlPath, `${fillerHead}\n${tailBefore}\n`, 'utf8');
      const beforeMidRewrite = await incEngine.indexConversation(cid);
      assert.equal(beforeMidRewrite.turns.at(-1).prompt, 'Tail prompt BEFORE in-place rewrite_12345');

      // Bump mtime while keeping exact same byte length and identical first 4 KiB; also test rewrite + growth
      const tailAfterGrown = `${tailAfterSameLen}\n${JSON.stringify({
        step_index: 202,
        type: 'USER_INPUT',
        content: 'Appended turn after tail rewrite',
        created_at: new Date(baseTs + 21_000).toISOString()
      })}`;
      writeFileSync(jsonlPath, `${fillerHead}\n${tailAfterGrown}\n`, 'utf8');
      const afterMidRewrite = await assertMatchesFreshRebuild('jsonl-tail-window-rewrite-beyond-4kb');
      assert.equal(afterMidRewrite.turns.at(-2).prompt, 'Tail prompt AFTER! in-place rewrite_99999');
      assert.equal(afterMidRewrite.turns.at(-1).prompt, 'Appended turn after tail rewrite');

      // 2.8 Canonical unified metrics.conversation DTO, parseChecklist('in_progress'), and concurrent coalescing
      const [c1, c2, c3] = await Promise.all([
        incEngine.getConversationMetrics({ conversationId: cid }),
        incEngine.getConversationMetrics({ conversationId: cid }),
        incEngine.getConversationMetrics({ conversationId: cid })
      ]);
      assert.equal(c1.isUnknown, false);
      assert.equal(typeof c1.telemetry.totalInput, 'number');
      assert.equal(typeof c1.telemetry.totalOutput, 'number');
      assert.equal(typeof c1.telemetry.totalCacheRead, 'number');
      assert.equal(typeof c1.telemetry.totalCostUsd, 'number');
      assert.ok(Array.isArray(c1.usageEvents) && c1.usageEvents.length >= 1);
      assert.equal(typeof c1.usageEvents[0].ts, 'number');
      assert.deepStrictEqual(c1.telemetry, c2.telemetry);
      assert.deepStrictEqual(c2.telemetry, c3.telemetry);

      const unknownMetrics = await incEngine.getConversationMetrics({ conversationId: 'conv-nonexistent-999' });
      assert.equal(unknownMetrics.ok, true);
      assert.equal(unknownMetrics.isUnknown, true);

      const parsedTasks = parseChecklist('- [x] Done item\n- [/] Active item\n- [ ] Pending item');
      assert.deepStrictEqual(parsedTasks.map(t => t.status), ['complete', 'in_progress', 'pending']);

      // 2.9 Hard single-entry JSONL memory cap: oversized JSONL drops raw records in RAM & retains compact progress summary
      const cappedEngine = createHyperDbEngine({
        dataDir: join(TEST_SANDBOX, 'capped-jsonl-hyper'),
        appDataDir: appDir,
        maxJsonlCacheBytes: 4096, // 4 KiB ceiling for fast deterministic oversized single-entry test
        runMaintenanceOnBoot: false
      });
      try {
        const bigJsonlLines = [
          JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: `Oversized session ${'Z'.repeat(5000)}`, created_at: new Date(baseTs).toISOString() }),
          JSON.stringify({
            step_index: 1,
            type: 'PLANNER_RESPONSE',
            content: 'Working on oversized transcript.',
            tool_calls: [{ name: 'default_api:update_focus', args: { focus: 'Compact progress survived hard cap' } }],
            created_at: new Date(baseTs + 200).toISOString()
          })
        ].join('\n');
        writeFileSync(jsonlPath, `${bigJsonlLines}\n`, 'utf8');

        const prog1 = await cappedEngine.getProgress({ conversationId: cid });
        assert.equal(prog1.focus, 'Compact progress survived hard cap');

        const diag = cappedEngine.getCacheDiagnostics();
        assert.ok(
          diag.jsonlCacheTotalBytes <= 4096,
          `Oversized JSONL cache (${diag.jsonlCacheTotalBytes} B) must stay <= hard ceiling (4096 B)`
        );
        assert.equal(diag.entries[0].compactOnly, true, 'Oversized JSONL entry must downgrade to compactOnly');
        assert.equal(diag.entries[0].hasRawRecords, false, 'Oversized JSONL entry must drop raw parsed lines from RAM');

        // Subsequent unchanged getProgress & getConversationMetrics must hit compact summary & SQLite cleanly
        const prog2 = await cappedEngine.getProgress({ conversationId: cid });
        assert.equal(prog2.focus, 'Compact progress survived hard cap');
        const cachedConv = await cappedEngine.getConversationMetrics({ conversationId: cid });
        assert.equal(cachedConv.indexMode, 'cached');
        assert.equal(cachedConv.turns.length, 1);
      } finally {
        cappedEngine.close();
      }
    } finally {
      incEngine.close();
      srcDb.close();
    }
  });

  it('3. Windows Concurrent WAL Fixture: external writer running wal_checkpoint(TRUNCATE) while db-worker reads (0 EBUSY/EPERM crashes)', async () => {
    const appDir = join(TEST_SANDBOX, 'conc-app');
    const dataDir = join(TEST_SANDBOX, 'conc-hyper');
    const cid = 'conv-concurrent-wal';
    const dbPath = join(appDir, 'conversations', `${cid}.db`);

    const seedDb = createConversationSqliteFixture(dbPath);
    seedDb.prepare('INSERT INTO steps (idx, step_type, status, metadata) VALUES (0, 14, 3, ?)').run(
      encodeStepMeta({ createdMs: Date.now() })
    );
    seedDb.close();

    // External writer child process hammering WAL inserts + wal_checkpoint(TRUNCATE)
    const writerScript = `
      import { DatabaseSync } from 'node:sqlite';
      const db = new DatabaseSync(process.argv[1]);
      db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 2000;');
      const insStep = db.prepare('INSERT OR REPLACE INTO steps (idx, step_type, status, metadata) VALUES (?, 15, 3, ?)');
      const meta = Buffer.from([0x0a, 0x04, 0x08, 0x80, 0x80, 0x04]);
      for (let i = 1; i <= 35; i++) {
        insStep.run(i, meta);
        if (i % 5 === 0) {
          try { db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); } catch {}
        }
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 6);
      }
      try { db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); } catch {}
      db.close();
    `;

    const engine = createHyperDbEngine({ dataDir, appDataDir: appDir, runMaintenanceOnBoot: false });
    try {
      const writerPromise = execFileAsync(
        process.execPath,
        ['--no-warnings=ExperimentalWarning', '--input-type=module', '-e', writerScript, dbPath],
        { windowsHide: true, timeout: 15_000 }
      );

      let readIterations = 0;
      let maxObservedSteps = 0;
      for (let r = 0; r < 40; r++) {
        const res = await engine.indexConversation(cid);
        assert.ok(res, 'Concurrent read must never crash or return undefined');
        if (res.ok && !res.stale) {
          assert.ok(
            res.telemetry.stepCount >= maxObservedSteps,
            `Committed non-stale stepCount regressed (${res.telemetry.stepCount} < ${maxObservedSteps})`
          );
          maxObservedSteps = res.telemetry.stepCount;
        }
        readIterations++;
        await new Promise(resolveDelay => setTimeout(resolveDelay, 5));
      }

      await writerPromise;
      assert.equal(readIterations, 40);

      // Final index WITHOUT `force: true` must converge to all 36 steps (0..35) —
      // proving no stale/mixed snapshot was falsely stamped with the final WAL watermark!
      const finalRes = await engine.indexConversation(cid);
      assert.equal(finalRes.ok, true);
      assert.equal(finalRes.telemetry.stepCount, 36);
    } finally {
      engine.close();
    }
  });

  it('4. Real Conversation Snapshot Benchmark: cold/hot latency, event-loop p99, 0 %TEMP% writes, and idle zero-write behavior', async () => {
    const liveAppDir = 'C:\\Users\\lucky\\.gemini\\antigravity';
    const liveConvDir = join(liveAppDir, 'conversations');
    const benchDataDir = join(TEST_SANDBOX, 'bench-hyper');

    let targetCid = '';
    if (existsSync(liveConvDir)) {
      const nowCheck = Date.now();
      const candidates = readdirSync(liveConvDir)
        .filter(f => /^[a-zA-Z0-9][a-zA-Z0-9_~-]{0,127}\.db$/.test(f))
        .map(f => {
          const full = join(liveConvDir, f);
          try {
            const st = statSync(full);
            const walPath = `${full}-wal`;
            const walMtime = existsSync(walPath) ? statSync(walPath).mtimeMs : 0;
            const latestMtime = Math.max(st.mtimeMs, walMtime);
            return { cid: f.slice(0, -3), size: st.size, idleMs: nowCheck - latestMtime };
          } catch {
            return null;
          }
        })
        // Pick a settled conversation (idle > 60s so our own active subagent session isn't mutated mid-benchmark)
        .filter(x => x && x.size > 4096 && x.idleMs > 60_000)
        .sort((a, b) => b.size - a.size);
      const medium = candidates.find(c => c.size <= 4 * 1024 * 1024 && c.size >= 16_384) || candidates[0];
      if (medium) targetCid = medium.cid;
    }

    // Stage an isolated read-only snapshot copy of the real conversation so concurrent live Antigravity
    // activity never mutates the benchmark target mid-measurement (and live files are 100% untouched).
    const benchAppDir = join(TEST_SANDBOX, 'bench-snapshot-app');
    if (targetCid) {
      mkdirSync(join(benchAppDir, 'conversations'), { recursive: true });
      const srcDbFile = join(liveConvDir, `${targetCid}.db`);
      const dstDbFile = join(benchAppDir, 'conversations', `${targetCid}.db`);
      copyFileSync(srcDbFile, dstDbFile);
      if (existsSync(`${srcDbFile}-wal`)) {
        try { copyFileSync(`${srcDbFile}-wal`, `${dstDbFile}-wal`); } catch {}
      }
      // Settle WAL index once on our private copy (never copy memory-mapped `-shm` from another process)
      try {
        const settleDb = new DatabaseSync(dstDbFile);
        settleDb.close();
      } catch {}
      const srcJsonl = join(liveAppDir, 'brain', targetCid, '.system_generated', 'logs', 'transcript.jsonl');
      if (existsSync(srcJsonl)) {
        const dstLogs = join(benchAppDir, 'brain', targetCid, '.system_generated', 'logs');
        mkdirSync(dstLogs, { recursive: true });
        try { copyFileSync(srcJsonl, join(dstLogs, 'transcript.jsonl')); } catch {}
      }
    } else {
      targetCid = 'bench-fallback-conv';
      const fdb = createConversationSqliteFixture(join(benchAppDir, 'conversations', `${targetCid}.db`));
      for (let i = 0; i < 100; i++) {
        fdb.prepare('INSERT INTO steps (idx, step_type, status, metadata) VALUES (?, 15, 3, ?)').run(
          i,
          encodeStepMeta({ createdMs: 1_798_000_000_000 + i * 500 })
        );
      }
      fdb.close();
    }

    const listAgyTempArtifacts = () => {
      try {
        return readdirSync(tmpdir()).filter(
          name => /^agy-(?:ro-db|hyper)/i.test(name) && !/-test-/i.test(name)
        );
      } catch {
        return [];
      }
    };
    const tempBefore = new Set(listAgyTempArtifacts());

    const engine = createHyperDbEngine({
      dataDir: benchDataDir,
      appDataDir: benchAppDir,
      runMaintenanceOnBoot: true
    });

    try {
      const tCold0 = performance.now();
      const coldRes = await engine.indexConversation(targetCid);
      const coldMs = performance.now() - tCold0;
      assert.equal(coldRes?.ok, true);

      // Snapshot metrics.db + WAL timestamps right after cold index
      const metricsWalPath = `${engine.metricsDbPath}-wal`;
      const dbBeforeIdle = statSync(engine.metricsDbPath);
      const walBeforeIdle = existsSync(metricsWalPath) ? statSync(metricsWalPath) : null;

      // Hot index benchmark (10 consecutive polls while source conversation is unchanged)
      const tHot0 = performance.now();
      let hotRes = null;
      for (let i = 0; i < 10; i++) {
        hotRes = await engine.indexConversation(targetCid);
      }
      const hotMs = (performance.now() - tHot0) / 10;

      assert.equal(hotRes?.ok, true);
      assert.equal(hotRes?.indexMode, 'cached');
      assert.deepStrictEqual(hotRes.telemetry, coldRes.telemetry);

      // Measure main-thread event-loop turn lag p99 while db-worker indexes on its Worker thread (production topology)
      const benchPluginDir = join(TEST_SANDBOX, 'bench-worker-plugin');
      mkdirSync(benchPluginDir, { recursive: true });
      writeFileSync(join(benchPluginDir, 'plugin.json'), '{"name":"agy-hyper"}', 'utf8');
      const sidecarBench = await startHyperSidecar({
        port: -1,
        token: 'bench-token',
        dataDir: join(TEST_SANDBOX, 'bench-worker-hyper'),
        appDataDir: benchAppDir,
        pluginDir: benchPluginDir,
        autoMigratePowertools: false,
        enableCdpPolling: false
      });
      const lagSamples = [];
      let sampling = true;
      const sampleLoop = () => {
        if (!sampling) return;
        const tickStart = performance.now();
        setImmediate(() => {
          lagSamples.push(performance.now() - tickStart);
          if (sampling) sampleLoop();
        });
      };
      try {
        sampleLoop();
        await sidecarBench.dispatchRpcMethod('metrics.conversation', { conversationId: targetCid });
        await sidecarBench.dispatchRpcMethod('metrics.conversation', { conversationId: targetCid });
        sampling = false;
      } finally {
        sampling = false;
        await sidecarBench.stop();
      }
      lagSamples.sort((a, b) => a - b);
      const p99Idx = Math.min(lagSamples.length - 1, Math.max(0, Math.floor(lagSamples.length * 0.99)));
      const p99Ms = lagSamples.length ? Number(lagSamples[p99Idx].toFixed(3)) : 0;
      assert.ok(p99Ms < 2.0, `Main-thread event-loop lag p99=${p99Ms}ms exceeded 2.0ms budget`);

      METRICS.coldIndexMs = Number(coldMs.toFixed(3));
      METRICS.hotIndexMs = Number(hotMs.toFixed(4));
      METRICS.eventLoopP99Ms = p99Ms;

      // Assert 0 %TEMP% staging copies created
      const tempAfter = listAgyTempArtifacts().filter(name => !tempBefore.has(name));
      assert.deepStrictEqual(tempAfter, [], 'db-worker must write 0 staging files to %TEMP%');

      // Assert 0 disk writes to metrics.db during idle hot polls
      const dbAfterIdle = statSync(engine.metricsDbPath);
      const walAfterIdle = existsSync(metricsWalPath) ? statSync(metricsWalPath) : null;
      assert.equal(dbAfterIdle.mtimeMs, dbBeforeIdle.mtimeMs, 'metrics.db mtime must not change when idle');
      assert.equal(dbAfterIdle.size, dbBeforeIdle.size, 'metrics.db size must not change when idle');
      if (walBeforeIdle && walAfterIdle) {
        assert.equal(walAfterIdle.mtimeMs, walBeforeIdle.mtimeMs, 'metrics.db-wal mtime must not change when idle');
        assert.equal(walAfterIdle.size, walBeforeIdle.size, 'metrics.db-wal size must not change when idle');
      }
    } finally {
      engine.close();
    }
  });

  it('5. Pricing (step_type=23 & Orchestrator split) + 10,000-row OLAP < 10 ms + CLI dedup + Idempotent Migration + Rule Sync', async () => {
    // 5.1 Orchestrator planner vs execution split pricing
    const orchPlannerReq = {
      model: 'Orchestrator (Neon)',
      role: 'planner',
      inputTokens: 1_000_000,
      cacheReadTokens: 1_000_000,
      outputTokens: 1_000_000
    };
    const orchExecReq = {
      model: 'Orchestrator (Neon)',
      role: 'execution',
      inputTokens: 1_000_000,
      cacheReadTokens: 1_000_000,
      outputTokens: 1_000_000
    };
    assert.equal(pricingKey(orchPlannerReq), 'gemini-neon');
    assert.equal(pricingKey(orchExecReq), 'gemini-hydrogen');

    const plannerCost = estimateCost(orchPlannerReq, BASELINE_RATES, { pricingMode: 'standard' });
    const execCost = estimateCost(orchExecReq, BASELINE_RATES, { pricingMode: 'standard' });
    // Neon: 3 + 0.15 + 15 = $18.15; Hydrogen: 1.5 + 0.075 + 7.5 = $9.075
    assert.ok(Math.abs(plannerCost - 18.15) < 1e-6);
    assert.ok(Math.abs(execCost - 9.075) < 1e-6);
    assert.equal(formatUsd(plannerCost), '$18.15');

    const savings = estimateCacheSavingsUsd([orchPlannerReq], BASELINE_RATES, { pricingMode: 'standard' });
    // Neon cache savings on 1M cacheRead: 3.0 - 0.15 = $2.85
    assert.ok(Math.abs(savings - 2.85) < 1e-6);

    // step_type=23 checkpoint compaction token decoding + generation decoding
    const cpPayload = encodeCheckpointPayload('Compaction summary with CJK 中文摘要 and technical context.', 4);
    const cpTokens = decodeCheckpointTokens(cpPayload);
    assert.ok(cpTokens >= 500, `Expected checkpoint summary tokens >= 500, got ${cpTokens}`);

    const decodedOrchGen = decodeGeneration(
      encodeGenerationBlob({
        modelEnum: 1537, // Orchestrator (Neon)
        executionModelEnum: 1525, // Gemini Hydrogen (High)
        stepIndices: [2, 3]
      })
    );
    assert.equal(decodedOrchGen.modelName, KNOWN_MODEL_ENUMS.get(1537));
    assert.equal(decodedOrchGen.role, 'planner');

    // 5.2 CLI semantic deduplication
    const dupA = {
      conversationId: 'c1',
      stepIndex: 2,
      kind: 'generation',
      role: 'planner',
      modelEnum: 1532,
      timestampMs: 1_798_000_000_000,
      inputTokens: 500,
      cacheReadTokens: 2000,
      outputTokens: 150
    };
    const dupB = { ...dupA, source: 'cli' };
    assert.equal(computeEventSemanticKey(dupA), computeEventSemanticKey(dupB));
    assert.equal(deduplicateUsageEvents([dupA, dupB]).length, 1);

    // Test sibling antigravity-cli discovery
    const fakeGeminiDir = join(TEST_SANDBOX, 'fake-gemini');
    const fakeDesktop = join(fakeGeminiDir, 'antigravity');
    const fakeCli = join(fakeGeminiDir, 'antigravity-cli');
    createConversationSqliteFixture(join(fakeDesktop, 'conversations', 'desk1.db')).close();
    createConversationSqliteFixture(join(fakeCli, 'conversations', 'cli1.db')).close();
    const discoveredWithCli = discoverConversationDbFiles(fakeDesktop, { includeCliUsage: true, env: {} });
    const discoveredNoCli = discoverConversationDbFiles(fakeDesktop, { includeCliUsage: false, env: {} });
    assert.equal(discoveredWithCli.length, 2);
    assert.equal(discoveredNoCli.length, 1);

    // 5.3 10,000-row OLAP benchmark (< 10 ms!)
    const olapDir = join(TEST_SANDBOX, 'olap-hyper');
    const olapEngine = createHyperDbEngine({ dataDir: olapDir, appDataDir: fakeDesktop, runMaintenanceOnBoot: false });
    try {
      const nowMs = 1_798_500_000_000;
      const models = [
        ['Gemini Neon (High)', 'gemini-neon', 'gemini', 0.012],
        ['Gemini Carbon (High)', 'gemini-carbon', 'gemini', 0.018],
        ['Claude Opus 4.6 (Thinking)', 'claude-opus-4-6', 'claude', 0.035],
        ['Gemini Argon (High)', 'gemini-argon', 'argon', 0.015]
      ];
      const ins = olapEngine.metricsDb.prepare(`
        INSERT INTO usage_events (
          event_id, semantic_key, conversation_id, source, step_index, timestamp_ms, day_key,
          project_name, project_path, model, model_id, role, kind, quota_pool,
          input_tokens, cache_read_tokens, output_tokens, thinking_tokens, tps, cost_usd, cache_savings_usd, status
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', 'generation', ?, ?, ?, ?, ?, ?, ?, ?, 'success')
      `);

      olapEngine.metricsDb.exec('BEGIN IMMEDIATE');
      for (let i = 0; i < 10_000; i++) {
        const [mName, mId, pool, cost] = models[i % models.length];
        const ts = nowMs - (i % 6) * 86_400_000 - (i * 100);
        const day = `2026-12-${String(25 + (i % 6)).padStart(2, '0')}`;
        const proj = `proj-${i % 8}`;
        ins.run(
          `evt-${i}`,
          `req:evt-${i}`,
          `conv-${i % 120}`,
          i % 5 === 0 ? 'cli' : 'app',
          i % 40,
          ts,
          day,
          proj,
          `/work/${proj}`,
          mName,
          mId,
          pool,
          1000,
          4000,
          250,
          50,
          68.5,
          cost,
          0.008
        );
      }
      olapEngine.metricsDb.exec('COMMIT');

      // Warm up prepared statement cache once, then measure OLAP query latency
      olapEngine.queryDashboard({ range: 'weeklyQuota', now: nowMs });
      const t0 = performance.now();
      const dash = olapEngine.queryDashboard({ range: 'weeklyQuota', now: nowMs, includeCliUsage: true });
      const olapMs = performance.now() - t0;
      METRICS.olap10kMs = Number(olapMs.toFixed(3));

      assert.equal(dash.ok, true);
      assert.equal(dash.summary.totalRequests, 10_000);
      assert.equal(dash.summary.totalTokens, 10_000 * 5250);
      assert.equal(dash.models.length, 4);
      assert.equal(dash.projects.length, 8);
      assert.ok(olapMs < 10, `10,000-row OLAP took ${olapMs.toFixed(2)}ms (budget < 10ms)`);

      // 5.3b #25 Real Data Regressions:
      // (a) Non-subtractable max_tps recomputation after revert/DELETE
      const spikeTs = nowMs - 120_000;
      ins.run(
        'evt-tps-spike',
        'req:evt-tps-spike',
        'conv-spike',
        'app',
        1,
        spikeTs,
        '2026-12-30',
        'proj-0',
        '/work/proj-0',
        'Gemini Neon (High)',
        'gemini-neon',
        'gemini',
        1000,
        0,
        500,
        0,
        925.4,
        0.01,
        0
      );
      assert.equal(olapEngine.queryDashboard({ range: 'weeklyQuota', now: nowMs }).summary.peakTps, 925.4);
      olapEngine.metricsDb.prepare("DELETE FROM usage_events WHERE event_id = 'evt-tps-spike'").run();
      assert.equal(
        olapEngine.queryDashboard({ range: 'weeklyQuota', now: nowMs }).summary.peakTps,
        68.5,
        'Deleting reverted peak-TPS event must recompute rollup max_tps back to 68.5'
      );

      // (b) Dynamic pricingMode switch (standard <-> promo on 2026-11-15 Carbon/Argon promo window)
      const promoEngine = createHyperDbEngine({
        dataDir: join(TEST_SANDBOX, 'promo-hyper'),
        appDataDir: fakeDesktop,
        pricingMode: 'standard',
        runMaintenanceOnBoot: false
      });
      try {
        const novTs = Date.parse('2026-11-15T12:00:00Z');
        promoEngine.metricsDb.prepare(`
          INSERT INTO usage_events (
            event_id, semantic_key, conversation_id, source, step_index, timestamp_ms, day_key,
            project_name, project_path, model, model_id, role, kind, quota_pool,
            input_tokens, cache_read_tokens, output_tokens, thinking_tokens, tps, cost_usd, cache_savings_usd, status
          ) VALUES ('p1', 'req:p1', 'c-promo', 'app', 1, ?, '2026-11-15', 'p', '/p', 'Gemini Carbon (High)', 'gemini-carbon', '', 'generation', 'gemini', 1000000, 0, 0, 0, 50, 4.0, 0, 'success')
        `).run(novTs);

        // Standard Carbon 1M input = $4.00; Promo Carbon before 2026-12-01 1M input = $2.00
        assert.ok(Math.abs(promoEngine.queryDashboard({ range: 'all', now: novTs + 1000 }).summary.costUsd - 4.0) < 1e-6);
        promoEngine.updateConfig({ pricingMode: 'promo' });
        assert.ok(
          Math.abs(promoEngine.queryDashboard({ range: 'all', now: novTs + 1000 }).summary.costUsd - 2.0) < 1e-6,
          'Switching pricingMode to promo must immediately halve pre-2026-12-01 Carbon cost without re-indexing'
        );

        // (c) Per-pool weeklyQuota poolStarts isolation + missing resetTimeMs honesty + strict email isolation
        const qNow = Date.parse('2026-11-20T12:00:00Z');
        // Insert a Gemini event 3 days ago and a Claude event 3 days ago
        const threeDaysAgo = qNow - 3 * 86_400_000;
        promoEngine.metricsDb.prepare(`
          INSERT INTO usage_events (
            event_id, semantic_key, conversation_id, source, step_index, timestamp_ms, day_key,
            project_name, project_path, model, model_id, role, kind, quota_pool,
            input_tokens, cache_read_tokens, output_tokens, thinking_tokens, tps, cost_usd, cache_savings_usd, status
          ) VALUES
            ('pool-gem-3d', 'req:pool-gem-3d', 'cg', 'app', 1, ?, '2026-11-17', 'p', '/p', 'Gemini Neon (High)', 'gemini-neon', '', 'generation', 'gemini', 10000, 0, 0, 0, 40, 0.03, 0, 'success'),
            ('pool-cla-3d', 'req:pool-cla-3d', 'cc', 'app', 1, ?, '2026-11-17', 'p', '/p', 'Claude Sonnet 4.6', 'claude-sonnet-4-6', '', 'generation', 'claude', 20000, 0, 0, 0, 40, 0.06, 0, 'success')
        `).run(threeDaysAgo, threeDaysAgo);

        // Gemini reset in 6 days (window started 1 day ago -> excludes 3-day-old Gemini event!)
        // Claude reset in 2 days (window started 5 days ago -> includes 3-day-old Claude event!)
        promoEngine.recordQuotaSample({
          accountEmail: 'alice@example.com',
          bucketId: 'gemini-weekly',
          windowType: 'weekly',
          remainingFraction: 0.9,
          resetTimeMs: qNow + 6 * 86_400_000,
          observedAtMs: qNow
        });
        promoEngine.recordQuotaSample({
          accountEmail: 'alice@example.com',
          bucketId: 'claude-weekly',
          windowType: 'weekly',
          remainingFraction: 0.5,
          resetTimeMs: qNow + 2 * 86_400_000,
          observedAtMs: qNow
        });
        // Sample with missing resetTimeMs MUST stay null (never synthesized +7d)
        const noResetRes = promoEngine.recordQuotaSample({
          accountEmail: 'alice@example.com',
          bucketId: 'argon-weekly',
          windowType: 'weekly',
          remainingFraction: 0.8,
          resetTimeMs: null,
          observedAtMs: qNow
        });
        assert.equal(noResetRes.resetTimeMs, null);
        assert.equal(
          promoEngine.getQuota({ email: 'alice@example.com' }).samples.find(s => s.bucketId === 'argon-weekly')?.resetTimeMs,
          null
        );
        assert.equal(promoEngine.getQuota({ email: 'bob@example.com' }).samples.length, 0, 'Strict account isolation on quota.get');

        const perPoolDash = promoEngine.queryDashboard({ range: 'weeklyQuota', now: qNow, email: 'alice@example.com' });
        const gemPool = perPoolDash.quotaPools.find(p => p.quota_pool === 'gemini');
        const claPool = perPoolDash.quotaPools.find(p => p.quota_pool === 'claude');
        assert.equal(gemPool?.tokens || 0, 0, 'Gemini 3d-old event predates Gemini 1d-old weekly reset and must be excluded');
        assert.equal(claPool?.tokens, 20_000, 'Claude 3d-old event falls inside Claude 5d-old weekly window and must be included');

        // (d) CLI vs Desktop same-conversationId isolation & Desktop-priority semantic dedup
        const sharedCid = 'conv-shared-app-cli';
        const deskSharedDb = createConversationSqliteFixture(join(fakeDesktop, 'conversations', `${sharedCid}.db`));
        deskSharedDb.prepare('INSERT INTO steps (idx, step_type, status, metadata) VALUES (0, 15, 3, ?)').run(
          encodeStepMeta({ createdMs: qNow - 5000, completedMs: qNow - 4000 })
        );
        deskSharedDb.prepare('INSERT INTO gen_metadata (idx, data) VALUES (0, ?)').run(
          encodeGenerationBlob({ stepIndices: [0], requestId: 'req-shared-1', inputTokens: 5000, cacheReadTokens: 0, outputTokens: 500 })
        );
        deskSharedDb.close();

        const cliSharedDb = createConversationSqliteFixture(join(fakeCli, 'conversations', `${sharedCid}.db`));
        cliSharedDb.prepare('INSERT INTO steps (idx, step_type, status, metadata) VALUES (0, 15, 3, ?), (1, 15, 3, ?)').run(
          encodeStepMeta({ createdMs: qNow - 5000, completedMs: qNow - 4000 }),
          encodeStepMeta({ createdMs: qNow - 3000, completedMs: qNow - 2000 })
        );
        cliSharedDb.prepare('INSERT INTO gen_metadata (idx, data) VALUES (0, ?), (1, ?)').run(
          encodeGenerationBlob({ stepIndices: [0], requestId: 'req-shared-1', inputTokens: 5000, cacheReadTokens: 0, outputTokens: 500 }),
          encodeGenerationBlob({ stepIndices: [1], requestId: 'req-cli-only-2', inputTokens: 3000, cacheReadTokens: 0, outputTokens: 300 })
        );
        cliSharedDb.close();

        // Index CLI first, then Desktop (and vice versa): Desktop must keep ownership of req-shared-1!
        await promoEngine.indexConversation(sharedCid, { source: 'cli', dataDirOverride: fakeCli });
        await promoEngine.indexConversation(sharedCid, { source: 'app', dataDirOverride: fakeDesktop });
        await promoEngine.indexConversation(sharedCid, { source: 'cli', dataDirOverride: fakeCli, force: true });

        const sharedRows = promoEngine.metricsDb
          .prepare('SELECT event_id, source FROM usage_events WHERE conversation_id = ? ORDER BY event_id')
          .all(sharedCid)
          .map(r => ({ event_id: r.event_id, source: r.source }));
        assert.deepStrictEqual(
          sharedRows,
          [
            { event_id: 'req-cli-only-2', source: 'cli' },
            { event_id: 'req-shared-1', source: 'app' }
          ],
          'Shared semantic event must stay owned by Desktop app even after CLI re-index'
        );
      } finally {
        promoEngine.close();
      }

      // 5.4 Idempotent Powertools migration + rule hot sync
      const ptSrcDir = join(TEST_SANDBOX, 'pt-src');
      mkdirSync(ptSrcDir, { recursive: true });
      const legacySampleText = 'Analyze WAL checkpoint boundaries across worker threads.';
      const legacyKey = makeTranslationCacheKey({
        engine: 'free',
        model: '',
        targetLang: 'zh-CN',
        text: legacySampleText,
        category: 'thinking'
      });

      const ptSettingsFile = join(ptSrcDir, 'settings.json');
      const ptCacheFile = join(ptSrcDir, 'thinking-translate-cache.json');
      const ptQuotaFile = join(ptSrcDir, 'quota-samples.json');

      writeFileSync(ptSettingsFile, JSON.stringify({ ...DEFAULT_SETTINGS, customFont: 'JetBrains Mono', userBubbleStrength: 35 }), 'utf8');
      writeFileSync(
        ptCacheFile,
        JSON.stringify({
          version: 1,
          entries: [
            [legacyKey, { value: '分析跨工作线程的 WAL 检查点边界。', updatedAt: nowMs - 1000 }]
          ]
        }),
        'utf8'
      );
      writeFileSync(
        ptQuotaFile,
        JSON.stringify([
          {
            id: 'tester@example.com::gemini-weekly',
            resetTimeMs: nowMs + 3 * 86_400_000,
            active: true,
            lastAt: nowMs - 500,
            curve: [{ atMs: nowMs - 500, fraction: 0.72 }]
          }
        ]),
        'utf8'
      );

      const srcHashBefore = [ptSettingsFile, ptCacheFile, ptQuotaFile].map(f =>
        createHash('sha256').update(readFileSync(f)).digest('hex')
      );

      const mockPluginDir = join(TEST_SANDBOX, 'mock-plugin-root');
      mkdirSync(join(mockPluginDir, 'rules'), { recursive: true });
      writeFileSync(join(mockPluginDir, 'plugin.json'), JSON.stringify({ name: 'agy-hyper', version: '1.0.0' }), 'utf8');
      writeFileSync(join(mockPluginDir, 'rules', 'stage-updates.md'), '# Custom Stage Rule\n', 'utf8');
      writeFileSync(join(mockPluginDir, 'rules', 'efficient-io.md'), '# Custom IO Rule\n', 'utf8');

      const migSettingsStore = createSettingsStore({
        dataDir: olapDir,
        pluginDir: mockPluginDir,
        syncRules: true
      });

      // Without settingsStore, importPowertools MUST NOT falsely report settingsImported=true
      const workerOnlyEngine = createHyperDbEngine({
        dataDir: join(TEST_SANDBOX, 'worker-only-mig'),
        appDataDir: fakeDesktop,
        runMaintenanceOnBoot: false
      });
      try {
        const honestMig = workerOnlyEngine.importPowertools({ powertoolsDataDir: ptSrcDir, now: () => nowMs });
        assert.equal(honestMig.settingsImported, false, 'Worker-only import without settingsStore must report settingsImported=false');
      } finally {
        workerOnlyEngine.close();
      }

      const firstMig = olapEngine.importPowertools({
        settingsStore: migSettingsStore,
        powertoolsDataDir: ptSrcDir,
        now: () => nowMs
      });
      assert.equal(firstMig.ok, true);
      assert.equal(firstMig.settingsImported, true);
      assert.equal(firstMig.skipped, false);
      assert.equal(firstMig.translationsImported, 1);
      assert.equal(firstMig.quotaSamplesImported, 1);
      assert.equal(migSettingsStore.get().customFont, 'JetBrains Mono');

      // Second run must skip idempotently with 0 duplicate rows
      const secondMig = olapEngine.importPowertools({
        settingsStore: migSettingsStore,
        powertoolsDataDir: ptSrcDir,
        now: () => nowMs
      });
      assert.equal(secondMig.ok, true);
      assert.equal(secondMig.skipped, true);
      assert.equal(
        olapEngine.metricsDb.prepare('SELECT COUNT(*) AS c FROM quota_samples').get().c,
        1
      );

      // Verify source Powertools files were 100% unmutated
      const srcHashAfter = [ptSettingsFile, ptCacheFile, ptQuotaFile].map(f =>
        createHash('sha256').update(readFileSync(f)).digest('hex')
      );
      assert.deepStrictEqual(srcHashAfter, srcHashBefore);

      // Verify hot sync of rules/stage-updates.md & rules/efficient-io.md (remove & clean template restore)
      migSettingsStore.set({ stageUpdates: false, efficientIO: false });
      assert.equal(existsSync(join(mockPluginDir, 'rules', 'stage-updates.md')), false);
      assert.equal(existsSync(join(mockPluginDir, 'rules', 'efficient-io.md')), false);

      migSettingsStore.set({ stageUpdates: true, efficientIO: true });
      assert.equal(readFileSync(join(mockPluginDir, 'rules', 'stage-updates.md'), 'utf8'), '# Custom Stage Rule\n');
      assert.equal(readFileSync(join(mockPluginDir, 'rules', 'efficient-io.md'), 'utf8'), '# Custom IO Rule\n');
    } finally {
      olapEngine.close();
    }
  });

  it('6. file-actions.mjs Security Negative Suite: 100% block rate on traversal, UNC, device paths, escaping reparse points, shell metachars & executables', async () => {
    const wsRoot = join(TEST_SANDBOX, 'sec-workspace');
    const outsideDir = join(TEST_SANDBOX, 'sec-outside');
    const pasteDataDir = join(TEST_SANDBOX, 'sec-hyper-data');
    mkdirSync(wsRoot, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });

    const safeFile = join(wsRoot, 'hello.mjs');
    const runnableBat = join(wsRoot, 'danger.bat');
    const runnableExe = join(wsRoot, 'danger.exe');
    const outsideSecret = join(outsideDir, 'secret.txt');
    writeFileSync(safeFile, 'export const ok = 1;\n', 'utf8');
    writeFileSync(runnableBat, '@echo off\n', 'utf8');
    writeFileSync(runnableExe, 'MZ', 'utf8');
    writeFileSync(outsideSecret, 'TOP_SECRET', 'utf8');

    // Create an escaping directory junction inside workspace pointing outside workspace
    const escapingJunction = join(wsRoot, 'escaped-link');
    let hasJunction = false;
    try {
      symlinkSync(outsideDir, escapingJunction, 'junction');
      hasJunction = true;
    } catch {}

    const launchedCommands = [];
    const fileSvc = createFileActionsService({
      dataDir: pasteDataDir,
      getWorkspaceRoots: () => [wsRoot],
      requireWorkspaceContainment: true,
      execFileFn: async (cmd, args) => {
        launchedCommands.push({ cmd, args });
        return { stdout: '', stderr: '' };
      }
    });

    const negativeVectors = [
      // Path traversal
      { action: 'path', path: join(wsRoot, '..', 'sec-outside', 'secret.txt') },
      { action: 'path', path: `${wsRoot}\\..\\sec-outside\\secret.txt` },
      { action: 'path', uri: `${pathToFileURL(wsRoot).href}/%2e%2e/sec-outside/secret.txt` },
      { action: 'path', path: '..\\secret.txt' },
      // External UNC paths & URIs
      { action: 'path', path: '\\\\evil.example.com\\share\\payload.txt' },
      { action: 'path', path: '//192.168.10.99/share/payload.txt' },
      { action: 'path', uri: 'file://evil.example.com/share/payload.txt' },
      { action: 'path', uri: 'file:////evil.example.com/share/payload.txt' },
      // Windows device & reserved names
      { action: 'path', path: '\\\\.\\PhysicalDrive0' },
      { action: 'path', path: '\\\\?\\C:\\Windows\\win.ini' },
      { action: 'path', path: '//./NUL' },
      { action: 'path', path: join(wsRoot, 'CON') },
      { action: 'path', path: join(wsRoot, 'NUL.txt') },
      { action: 'path', path: join(wsRoot, 'COM1') },
      // Outside workspace direct path
      { action: 'path', path: outsideSecret },
      // Shell metacharacters
      { action: 'path', path: `${safeFile}; calc.exe` },
      { action: 'path', path: `${safeFile} & whoami` },
      { action: 'path', path: `${safeFile} | calc.exe` },
      { action: 'path', path: `${safeFile}\`id\`` },
      { action: 'path', path: `${wsRoot}\\$(whoami).mjs` },
      { action: 'path', path: `${safeFile}\ncalc.exe` },
      { action: 'openWith', path: safeFile, appId: 'vscode;calc.exe' },
      // Direct executable launch via open AND normalized openWith default/empty appId (P0-2)
      { action: 'open', path: runnableBat },
      { action: 'open', path: runnableExe },
      { action: 'openWith', appId: 'default', path: runnableBat },
      { action: 'openWith', appId: '', path: runnableExe },
      // Untrusted workspaceRoots param injection MUST NEVER expand authorized roots (P0-2)
      { action: 'path', path: outsideSecret, workspaceRoots: [outsideDir] },
      { action: 'attach', path: outsideSecret, workspaceRoots: [outsideDir] },
      // Unauthorized action
      { action: 'rm', path: safeFile }
    ];

    if (hasJunction) {
      negativeVectors.push({ action: 'path', path: join(escapingJunction, 'secret.txt') });
    }

    let blocked = 0;
    for (const vec of negativeVectors) {
      await assert.rejects(
        () => fileSvc.executeFileAction(vec),
        err => {
          assert.ok(err instanceof Error && typeof err.code === 'string');
          blocked++;
          return true;
        },
        `Vector MUST be blocked: ${JSON.stringify(vec)}`
      );
    }

    METRICS.securityBlockedCount = blocked;
    METRICS.securityTotalVectors = negativeVectors.length;
    assert.equal(blocked, negativeVectors.length);
    assert.equal(launchedCommands.length, 0, 'Zero OS commands may execute for blocked vectors');

    // Positive check: valid inside-workspace path with :line:col anchor & savePastedText
    const anchor = parseUriLineAnchor(`${pathToFileURL(safeFile).href}#L42C7`);
    assert.equal(anchor.line, 42);
    assert.equal(anchor.column, 7);

    const okPath = await fileSvc.executeFileAction({ action: 'path', uri: `${pathToFileURL(safeFile).href}:19:3` });
    assert.equal(okPath.ok, true);
    assert.equal(okPath.line, 19);
    assert.equal(okPath.column, 3);

    const savedPaste = await fileSvc.executeFileAction({
      action: 'savePastedText',
      base64: Buffer.from('Large pasted snippet content', 'utf8').toString('base64')
    });
    assert.equal(savedPaste.ok, true);
    assert.equal(existsSync(savedPaste.path), true);
  });

  it('7. cdp-channel.mjs Security & Lifecycle: target filter, forged origin/subframe/method blocking, side-effect idempotency, 16ms coalescing, context destroy queue clear, zero-Debugger scope probe', async () => {
    // 7.1 Target discovery filter
    assert.equal(
      isMainChatPageTarget(
        { type: 'page', title: 'Antigravity', url: 'http://127.0.0.1:54321/c/conv-123' },
        { sidecarWebPort: 61111 }
      ),
      true
    );
    assert.equal(
      isMainChatPageTarget(
        { type: 'page', title: 'Hyper', url: 'http://127.0.0.1:61111/' },
        { sidecarWebPort: 61111 }
      ),
      false,
      'Must exclude Sidecar own web port'
    );
    assert.equal(
      isMainChatPageTarget(
        { type: 'page', title: 'DevTools', url: 'http://127.0.0.1:54321/devtools/inspector.html' },
        { sidecarWebPort: 61111 }
      ),
      false,
      'Must exclude /devtools/ targets'
    );

    // 7.2 Mock CDP client harness
    const sentCommands = [];
    const deliveredPackets = [];
    let eventSink = null;

    const mockClient = {
      onEvent(fn) {
        eventSink = fn;
        return () => { eventSink = null; };
      },
      async send(method, params = {}) {
        sentCommands.push({ method, params });
        if (method === 'Page.getFrameTree') {
          return { frameTree: { frame: { id: 'frame-main', url: 'http://127.0.0.1:54321/c/test' } } };
        }
        if (method === 'Runtime.enable') {
          // Synchronously emit 1 trusted context + 3 adversarial contexts
          eventSink?.({
            method: 'Runtime.executionContextCreated',
            params: {
              context: { id: 101, origin: 'http://127.0.0.1:54321', auxData: { isDefault: true, frameId: 'frame-main' } }
            }
          });
          eventSink?.({
            method: 'Runtime.executionContextCreated',
            params: {
              context: { id: 102, origin: 'http://127.0.0.1:54321', auxData: { isDefault: true, frameId: 'frame-sub-iframe' } }
            }
          });
          eventSink?.({
            method: 'Runtime.executionContextCreated',
            params: {
              context: { id: 103, origin: 'http://forged.evil.local', auxData: { isDefault: true, frameId: 'frame-main' } }
            }
          });
          eventSink?.({
            method: 'Runtime.executionContextCreated',
            params: {
              context: { id: 104, origin: 'http://127.0.0.1:54321', auxData: { isDefault: false, frameId: 'frame-main' } }
            }
          });
          return {};
        }
        if (method === 'Runtime.evaluate') {
          const expr = String(params.expression || '');
          if (params.returnByValue === false && expr.includes('__agyHyperDispatch')) {
            return { result: { objectId: 'obj-dispatch-101' } };
          }
          if (expr.includes('createFileRoute')) {
            return { result: { objectId: 'obj-anchor-fn' } };
          }
          return { result: { value: { ok: true, alreadyBooted: false } } };
        }
        if (method === 'Runtime.getProperties') {
          if (params.objectId === 'obj-anchor-fn') {
            return { internalProperties: [{ name: '[[Scopes]]', value: { objectId: 'obj-scopes-list' } }] };
          }
          if (params.objectId === 'obj-scopes-list') {
            return {
              result: [
                { name: '0', value: { type: 'object', subtype: 'internal#scope', description: 'Closure (bundle)', objectId: 'obj-closure-0' } }
              ]
            };
          }
        }
        if (method === 'Runtime.callFunctionOn') {
          if (params.objectId === 'obj-dispatch-101') {
            deliveredPackets.push(params.arguments[0].value);
            return { result: { value: true } };
          }
          if (params.objectId === 'obj-anchor-fn') {
            return { result: { value: 42 } };
          }
        }
        return {};
      },
      close() {}
    };

    let sideEffectExecCount = 0;
    let slowRpcAborted = false;
    let destroyedNotified = false;

    const channel = createCdpChannel({
      sidecarWebPort: 61111,
      coalesceMs: 16,
      requireIdempotencyKey: true,
      connectWebSocket: async () => mockClient,
      onContextDestroyed: () => {
        destroyedNotified = true;
      },
      onRpc: async (method, params, ctx) => {
        if (method === 'settings.set') {
          sideEffectExecCount++;
          return { applied: params.customFont };
        }
        if (method === 'metrics.conversation') {
          await new Promise(resolveWait => {
            ctx.signal.addEventListener('abort', () => {
              slowRpcAborted = true;
              resolveWait();
            }, { once: true });
          });
          return { ok: true };
        }
        return { ok: true };
      }
    });

    try {
      await channel.attachTarget({
        id: 'target-hub-1',
        type: 'page',
        title: 'Antigravity',
        url: 'http://127.0.0.1:54321/c/test',
        webSocketDebuggerUrl: 'ws://127.0.0.1:54321/devtools/page/target-hub-1'
      });

      // Adversarial binding calls from subframe (102), forged origin (103), isolated world (104)
      for (const badCtxId of [102, 103, 104]) {
        eventSink({
          method: 'Runtime.bindingCalled',
          params: {
            name: HYPER_BINDING_NAME,
            executionContextId: badCtxId,
            payload: JSON.stringify({ id: 1, method: 'settings.set', params: { customFont: 'Hacked' }, idempotencyKey: 'k1' })
          }
        });
      }
      // Unknown method + missing idempotencyKey on trusted context 101
      eventSink({
        method: 'Runtime.bindingCalled',
        params: {
          name: HYPER_BINDING_NAME,
          executionContextId: 101,
          payload: JSON.stringify({ id: 'bad-m', method: 'shell.exec', params: {} })
        }
      });
      eventSink({
        method: 'Runtime.bindingCalled',
        params: {
          name: HYPER_BINDING_NAME,
          executionContextId: 101,
          payload: JSON.stringify({ id: 'missing-ik', method: 'settings.set', params: { customFont: 'NoKey' } })
        }
      });

      await new Promise(r => setTimeout(r, 15));
      assert.equal(sideEffectExecCount, 0, 'Zero side effects may execute for untrusted/invalid binding calls');
      assert.equal(channel.getStatus().stats.rejectedBindings, 5);

      // Side-effect idempotency dedup: send twice with same idempotencyKey
      const idemPayload = (id) => JSON.stringify({
        id,
        method: 'settings.set',
        params: { customFont: 'Maple Mono' },
        idempotencyKey: 'idem-font-update-1'
      });
      eventSink({ method: 'Runtime.bindingCalled', params: { name: HYPER_BINDING_NAME, executionContextId: 101, payload: idemPayload('req-a') } });
      eventSink({ method: 'Runtime.bindingCalled', params: { name: HYPER_BINDING_NAME, executionContextId: 101, payload: idemPayload('req-b') } });
      await new Promise(r => setTimeout(r, 20));

      assert.equal(sideEffectExecCount, 1, 'Duplicate idempotencyKey must execute side effect strictly once');
      const dedupReply = deliveredPackets.find(p => p.kind === 'reply' && p.id === 'req-b');
      assert.equal(dedupReply?.deduplicated, true);

      // Zero-Debugger scope.probe fast path
      eventSink({
        method: 'Runtime.bindingCalled',
        params: {
          name: HYPER_BINDING_NAME,
          executionContextId: 101,
          payload: JSON.stringify({ id: 'probe-1', method: 'scope.probe', params: {} })
        }
      });
      await new Promise(r => setTimeout(r, 25));
      const probeReply = deliveredPackets.find(p => p.kind === 'reply' && p.id === 'probe-1');
      assert.equal(probeReply?.ok, true);
      assert.equal(probeReply?.result?.exported, 42);
      assert.equal(probeReply?.result?.mode, 'scopes');
      assert.equal(
        sentCommands.some(c => c.method.startsWith('Debugger.')),
        false,
        'Zero Debugger.* commands may ever be sent'
      );

      // Flush initial settings:updated push emitted on context attach before testing 16 ms batch coalescing
      await channel.flushAllQueues();

      // 16 ms coalesced downstream push
      const packetsBeforePush = deliveredPackets.filter(p => p.kind === 'push').length;
      channel.pushEvent('translate:chunk', { reqId: 't1', delta: '你好', accumulated: '你好' });
      channel.pushEvent('translate:chunk', { reqId: 't1', delta: '，世界', accumulated: '你好，世界' });
      channel.pushEvent('settings:updated', { enabled: false });
      channel.pushEvent('settings:updated', { enabled: true });

      await new Promise(r => setTimeout(r, 35));
      const pushBatches = deliveredPackets.filter(p => p.kind === 'push').slice(packetsBeforePush);
      assert.equal(pushBatches.length, 1, '4 rapid events within 16ms must coalesce into 1 callFunctionOn batch');
      assert.equal(pushBatches[0].events.length, 2);
      assert.equal(pushBatches[0].events[0].data.delta, '你好，世界');
      assert.equal(pushBatches[0].events[1].data.enabled, true);

      // Context destroy: start slow in-flight request + enqueue downstream events, then destroy context 101
      eventSink({
        method: 'Runtime.bindingCalled',
        params: {
          name: HYPER_BINDING_NAME,
          executionContextId: 101,
          payload: JSON.stringify({ id: 'slow-1', method: 'metrics.conversation', params: { conversationId: 'c1' } })
        }
      });
      await new Promise(r => setTimeout(r, 5));
      channel.pushEvent('quota:updated', { sampleId: 'q1', remainingFraction: 0.5 });

      const pushCountAtDestroy = deliveredPackets.filter(p => p.kind === 'push').length;
      eventSink({
        method: 'Runtime.executionContextDestroyed',
        params: { executionContextId: 101 }
      });
      await new Promise(r => setTimeout(r, 35));

      assert.equal(slowRpcAborted, true, 'In-flight RPC AbortSignal must fire on context destroy');
      assert.equal(destroyedNotified, true);
      assert.equal(
        deliveredPackets.filter(p => p.kind === 'push').length,
        pushCountAtDestroy,
        'Destroyed context queue must be cleared without firing callFunctionOn'
      );

      // Bootstrap evaluation failure guard: exceptionDetails MUST increment injectionFailures and NOT mark ready
      let failEventSink = null;
      const failChannel = createCdpChannel({
        connectWebSocket: async () => ({
          onEvent(fn) { failEventSink = fn; return () => {}; },
          async send(method) {
            if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'f-main', url: 'http://127.0.0.1:54321/c/t' } } };
            if (method === 'Runtime.enable') {
              failEventSink?.({
                method: 'Runtime.executionContextCreated',
                params: { context: { id: 201, origin: 'http://127.0.0.1:54321', auxData: { isDefault: true, frameId: 'f-main' } } }
              });
              return {};
            }
            if (method === 'Runtime.evaluate') {
              return { exceptionDetails: { text: 'SyntaxError: Unexpected token' } };
            }
            return {};
          },
          close() {}
        })
      });
      try {
        await failChannel.attachTarget({
          id: 'target-fail-1',
          type: 'page',
          title: 'Antigravity',
          url: 'http://127.0.0.1:54321/c/t',
          webSocketDebuggerUrl: 'ws://127.0.0.1:54321/devtools/page/target-fail-1'
        });
        assert.ok(failChannel.getStatus().stats.injectionFailures >= 1, 'Bootstrap exceptionDetails must record injectionFailure');
      } finally {
        await failChannel.stop();
      }
    } finally {
      await channel.stop();
    }
  });

  it('8. translate-worker.mjs Cache Hit < 1 ms + Technical Masking Round-Trip + Abort/Stale Drop + Sidecar HTTP Auth', async () => {
    // 8.1 Technical Markdown masking round-trip (including fullwidth MT braces)
    const complexMd = [
      'Inspect `D:\\lucky\\Supplies\\agy-hyper\\sidecars\\hyper\\db-worker.mjs:128:4` and run with `--no-warnings=ExperimentalWarning`.',
      'Check https://aistudio.google.com/docs/pricing (official rates) and `$ANTIGRAVITY_APP_DATA_DIR` / `%APPDATA%` plus `@google/genai` with `resolveWeeklyQuotaWindow` and `step_type`.',
      '```js',
      'const db = new DatabaseSync(path, { readOnly: true });',
      '```'
    ].join('\n');

    const { masked, tokens } = maskTechnicalMarkdown(complexMd);
    assert.ok(tokens.length >= 8, `Expected >= 8 masked technical tokens, got ${tokens.length}`);
    assert.equal(masked.includes('DatabaseSync'), false, 'Code block must be masked');
    assert.equal(masked.includes('--no-warnings'), false, 'CLI flag must be masked');

    // Simulate MT turning {{0}} into fullwidth ｛｛ ０ ｝｝
    const simulatedMt = masked.replace('{{0}}', '｛｛ ０ ｝｝');
    const unmasked = unmaskTechnicalMarkdown(simulatedMt, tokens);
    assert.equal(unmasked.ok, true);
    assert.equal(unmasked.text, complexMd);

    // Windows registry proxy parser check
    const regOut = [
      'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings',
      '    ProxyEnable    REG_DWORD    0x1',
      '    ProxyServer    REG_SZ    http=127.0.0.1:7890;https=127.0.0.1:7897;socks=127.0.0.1:7891'
    ].join('\r\n');
    assert.equal(parseWindowsRegProxy(regOut), 'http://127.0.0.1:7897');

    // 8.2 End-to-end MessageChannel persistence -> RO metrics.db cache hit < 1 ms
    const trDataDir = join(TEST_SANDBOX, 'tr-hyper');
    const trAppDir = join(TEST_SANDBOX, 'tr-app');
    const dbEngine = createHyperDbEngine({ dataDir: trDataDir, appDataDir: trAppDir, runMaintenanceOnBoot: false });
    const { port1, port2 } = new MessageChannel();
    dbEngine.attachTranslatePort(port1);

    let networkCalls = 0;
    const sampleEnglish = 'First principles verification confirms that single-writer WAL indexing eliminates contention while preserving strict snapshot consistency across turns.';

    const writerTranslator = createTranslatorService({
      dataDir: trDataDir,
      metricsDbPath: dbEngine.metricsDbPath,
      dbPort: port2,
      settings: { language: 'zh-CN', betaThinkingEngine: 'free' },
      detectProxy: async () => '',
      fetcher: async (_url, opts) => {
        networkCalls++;
        const parsedBody = JSON.parse(opts.body);
        const srcHtml = parsedBody[0][0][0];
        return {
          ok: true,
          status: 200,
          json: async () => [[`【译】${srcHtml}`]]
        };
      }
    });

    try {
      const liveRes = await writerTranslator.translateRequest({
        reqId: 'tr-live-1',
        conversationId: 'conv-tr-1',
        text: sampleEnglish,
        targetLang: 'zh-CN'
      });
      assert.equal(liveRes.ok, true);
      assert.equal(liveRes.cached, false);
      assert.equal(networkCalls, 1);

      writerTranslator.flushCacheBatchNow();
      await new Promise(r => setTimeout(r, 40));

      // Fresh translator service instance with cold RAM cache -> hits RO metrics.db directly!
      const readerTranslator = createTranslatorService({
        dataDir: trDataDir,
        metricsDbPath: dbEngine.metricsDbPath,
        settings: { language: 'zh-CN', betaThinkingEngine: 'free' },
        detectProxy: async () => '',
        fetcher: async () => {
          networkCalls++;
          throw new Error('Should not hit network on RO SQLite cache hit');
        }
      });

      try {
        const tHit0 = performance.now();
        const hitRes = await readerTranslator.translateRequest({
          reqId: 'tr-hit-1',
          conversationId: 'conv-tr-1',
          text: sampleEnglish,
          targetLang: 'zh-CN'
        });
        const hitMs = performance.now() - tHit0;
        METRICS.translateCacheHitMs = Number(hitMs.toFixed(4));

        assert.equal(hitRes.ok, true);
        assert.equal(hitRes.cached, true);
        assert.equal(hitRes.text, liveRes.text);
        assert.equal(networkCalls, 1);
        assert.ok(hitMs < 1.0, `RO SQLite cache hit took ${hitMs.toFixed(3)}ms (budget < 1ms)`);
      } finally {
        readerTranslator.close();
      }

      // 8.3 AbortController cancel + same-window A->B->A navigation + explicit proxy non-bypass
      let onSlowFetchEntered = null;
      const waitNextSlowFetch = () => new Promise(r => { onSlowFetchEntered = r; });
      const slowTranslator = createTranslatorService({
        dataDir: trDataDir,
        metricsDbPath: dbEngine.metricsDbPath,
        settings: { language: 'zh-CN', betaThinkingEngine: 'free' },
        detectProxy: async () => '',
        fetcher: (_url, opts) =>
          new Promise((_res, rej) => {
            const failAbort = () => {
              const e = new Error('aborted');
              e.name = 'AbortError';
              rej(e);
            };
            if (opts.signal?.aborted) {
              onSlowFetchEntered?.();
              failAbort();
              return;
            }
            opts.signal.addEventListener('abort', failAbort, { once: true });
            onSlowFetchEntered?.();
          })
      });

      try {
        // Cancel with unknown/finished reqId or empty `{}` MUST be a safe no-op (never cancel-all!)
        let resolveKeepAlive = null;
        let markKeepAliveEntered = null;
        const keepAliveEntered = new Promise(r => { markKeepAliveEntered = r; });
        const keepAliveTranslator = createTranslatorService({
          dataDir: trDataDir,
          metricsDbPath: dbEngine.metricsDbPath,
          settings: { language: 'zh-CN', betaThinkingEngine: 'free' },
          detectProxy: async () => '',
          fetcher: () => {
            markKeepAliveEntered?.();
            return new Promise(res => { resolveKeepAlive = res; });
          }
        });
        try {
          const keepAliveReq = keepAliveTranslator.translateRequest({
            reqId: 'tr-keep-alive',
            conversationId: 'conv-live-1',
            text: 'Active thinking block must survive unrelated or stale cancel calls.',
            targetLang: 'zh-CN'
          });
          await keepAliveEntered;
          assert.equal(keepAliveTranslator.cancel({ reqId: 'tr-already-finished-id' }).cancelledCount, 0);
          assert.equal(keepAliveTranslator.cancel({}).cancelledCount, 0);
          resolveKeepAlive({ ok: true, status: 200, json: async () => [['【存活译文】']] });
          const survived = await keepAliveReq;
          assert.equal(survived.ok, true);
          assert.equal(survived.text, '【存活译文】');

          // Uncached AI engine request must return AI_ENGINE_UNAVAILABLE instead of poisoning cache via free MT
          const aiMiss = await keepAliveTranslator.translateRequest({
            reqId: 'tr-ai-miss',
            conversationId: 'conv-live-1',
            engine: 'ai',
            model: 'gemini-3.5-flash',
            text: 'Uncached AI engine request must fail honestly without calling free Google MT.',
            targetLang: 'zh-CN'
          });
          assert.equal(aiMiss.ok, false);
          assert.equal(aiMiss.code, 'AI_ENGINE_UNAVAILABLE');
        } finally {
          keepAliveTranslator.close();
        }

        // Same-window A -> B -> A navigation on the SAME CDP contextKey must ALL succeed without stale rejection!
        const navTranslator = createTranslatorService({
          dataDir: trDataDir,
          metricsDbPath: dbEngine.metricsDbPath,
          settings: { language: 'zh-CN', betaThinkingEngine: 'free' },
          detectProxy: async () => '',
          fetcher: async (_url, opts) => {
            const parsedBody = JSON.parse(opts.body);
            const srcHtml = parsedBody[0][0][0];
            return { ok: true, status: 200, json: async () => [[`【译】${srcHtml}`]] };
          }
        });
        try {
          const sameCtx = 'target-hub-1:101';
          const navA1 = await navTranslator.translateRequest({
            reqId: 'nav-a1',
            contextKey: sameCtx,
            conversationId: 'conv-A',
            text: 'First turn thinking in conversation alpha.',
            targetLang: 'zh-CN'
          });
          const navB1 = await navTranslator.translateRequest({
            reqId: 'nav-b1',
            contextKey: sameCtx,
            conversationId: 'conv-B',
            text: 'Switched to conversation beta in the exact same browser window.',
            targetLang: 'zh-CN'
          });
          const navA2 = await navTranslator.translateRequest({
            reqId: 'nav-a2',
            contextKey: sameCtx,
            conversationId: 'conv-A',
            text: 'Returned back to conversation alpha for follow-up reasoning.',
            targetLang: 'zh-CN'
          });
          assert.equal(navA1.ok, true);
          assert.equal(navB1.ok, true, 'Switching A -> B in same window must never fail with STALE_CONVERSATION');
          assert.equal(navA2.ok, true, 'Returning B -> A in same window must succeed cleanly');
        } finally {
          navTranslator.close();
        }

        // NO_PROXY / proxyBypass matcher verification (explicit proxy ignores bare `*` wildcard)
        assert.equal(shouldBypassProxy('https://localhost:8443/v1', 'localhost,127.0.0.1,::1', { explicitProxy: true }), true);
        assert.equal(shouldBypassProxy('https://api.internal.corp/mt', '.internal.corp', { explicitProxy: true }), true);
        assert.equal(shouldBypassProxy('https://evilgoogleapis.com/v1', 'googleapis.com', { explicitProxy: true }), false);
        assert.equal(shouldBypassProxy('https://translate.googleapis.com/translate_a/single', '*', { explicitProxy: true }), false);

        const entered1 = waitNextSlowFetch();
        const pendingReq = slowTranslator.translateRequest({
          reqId: 'tr-cancel-me',
          contextKey: 'target-hub-1:101',
          conversationId: 'conv-A',
          text: 'This long reasoning trace will be aborted immediately when the user switches sessions.',
          targetLang: 'zh-CN'
        });
        await entered1;
        const cancelRes = slowTranslator.cancel({ reqId: 'tr-cancel-me', contextKey: 'target-hub-1:101' });
        assert.equal(cancelRes.cancelledCount, 1);
        const cancelledOutcome = await pendingReq;
        assert.equal(cancelledOutcome.ok, false);
        assert.equal(cancelledOutcome.cancelled, true);

        // Explicit conversationId cancel aborts only that conversation's inflight request
        const entered2 = waitNextSlowFetch();
        const pendingConvA = slowTranslator.translateRequest({
          reqId: 'tr-conv-a-inflight',
          contextKey: 'target-hub-1:101',
          conversationId: 'conv-A',
          text: 'Inflight request on conv-A aborted on explicit route leave cancel.',
          targetLang: 'zh-CN'
        });
        await entered2;
        const convCancelRes = slowTranslator.cancel({ conversationId: 'conv-A', contextKey: 'target-hub-1:101' });
        assert.equal(convCancelRes.cancelledCount, 1);
        const convCancelledOutcome = await pendingConvA;
        assert.equal(convCancelledOutcome.ok, false);
        assert.equal(convCancelledOutcome.cancelled, true);

        // Proxy pool reset + explicit invalid proxy non-bypass
        await slowTranslator.resolveAgent();
        const upd = slowTranslator.updateSettings({ proxyEnabled: true, proxyUrl: 'socks5://127.0.0.1:1080' });
        assert.equal(upd.proxyPoolReset, true);
        await assert.rejects(
          () => slowTranslator.resolveAgent(),
          err => err.code === 'ERR_EXPLICIT_PROXY_UNSUPPORTED'
        );
      } finally {
        slowTranslator.close();
      }
    } finally {
      writerTranslator.close();
      port1.close();
      port2.close();
      dbEngine.close();
    }

    // 8.4 Full Sidecar entrypoint HTTP Token Auth & Worker orchestration smoke test
    const smokeWsDir = join(TEST_SANDBOX, 'main-sidecar-ws');
    const smokeOutsideDir = join(TEST_SANDBOX, 'main-sidecar-outside');
    mkdirSync(smokeWsDir, { recursive: true });
    mkdirSync(smokeOutsideDir, { recursive: true });
    const insideFile = join(smokeWsDir, 'allowed.txt');
    const outsideFile = join(smokeOutsideDir, 'forbidden.txt');
    writeFileSync(insideFile, 'ok', 'utf8');
    writeFileSync(outsideFile, 'nope', 'utf8');

    const smokePluginDir = join(TEST_SANDBOX, 'main-sidecar-plugin');
    mkdirSync(smokePluginDir, { recursive: true });
    writeFileSync(join(smokePluginDir, 'plugin.json'), '{"name":"agy-hyper"}', 'utf8');
    const sidecar = await startHyperSidecar({
      port: 0,
      token: 'hyper-secret-test-token-2026',
      dataDir: join(TEST_SANDBOX, 'main-sidecar-data'),
      appDataDir: join(TEST_SANDBOX, 'main-sidecar-app'),
      pluginDir: smokePluginDir,
      workspaceRoots: [smokeWsDir],
      autoMigratePowertools: false,
      enableCdpPolling: false,
      cdpOptions: { bindEphemeralHttp: true }
    });

    try {
      assert.ok(sidecar.webPort > 0);
      const preloadRes = await fetch(`${sidecar.webOrigin}/preload.js`);
      assert.equal(preloadRes.status, 200);

      const unauthRes = await fetch(`${sidecar.webOrigin}/api/status`);
      assert.equal(unauthRes.status, 401);

      const wrongTokenRes = await fetch(`${sidecar.webOrigin}/api/status`, {
        headers: { 'X-Sidecar-Token': 'wrong-token' }
      });
      assert.equal(wrongTokenRes.status, 401);

      const okStatusRes = await fetch(`${sidecar.webOrigin}/api/status`, {
        headers: { 'X-Sidecar-Token': 'hyper-secret-test-token-2026' }
      });
      assert.equal(okStatusRes.status, 200);
      const statusJson = await okStatusRes.json();
      assert.equal(statusJson.ok, true);
      assert.equal(statusJson.settings.customFont, 'Maple Mono Normal NF CN');

      // Production containment check: inside workspace succeeds; outside workspace rejected even with forged workspaceRoots!
      const okFileRes = await sidecar.dispatchRpcMethod('file.action', { action: 'path', path: insideFile });
      assert.equal(okFileRes.ok, true);
      await assert.rejects(
        () => sidecar.dispatchRpcMethod('file.action', {
          action: 'attach',
          path: outsideFile,
          workspaceRoots: [smokeOutsideDir]
        }),
        err => err.code === 'ERR_OUTSIDE_WORKSPACE'
      );
    } finally {
      await sidecar.stop();
    }
  });
});
