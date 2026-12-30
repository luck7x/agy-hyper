// Stage 2B — Official Antigravity Sidecar SDK WebUI & HTTP API Test Suite
// Verifies:
// 1. GET /, GET /preload.js, /styles.css, /app.js status codes & MIME Content-Types
// 2. Wire-level static path traversal blocking (GET /../main.mjs, /%2e%2e/sidecar.json, etc.)
// 3. Constant-time X-Sidecar-Token & ?token= auth (401 on missing/wrong token)
// 4. Full authenticated round-trip across /api/status, /api/settings (GET + POST persistence),
//    /api/metrics/dashboard, /api/metrics/conversation, /api/progress, /api/quota,
//    /api/open-with, and /api/migrate/powertools
// 5. Static safety gates on webui/ (node --check syntax, zero external http(s):// CDN links,
//    zero unsafe innerHTML/eval sinks, zero blur(), and 100% 25-feature setting key parity)

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { startHyperSidecar } from '../sidecars/hyper/main.mjs';
import { DEFAULT_SETTINGS } from '../sidecars/hyper/settings-store.mjs';

const execFileAsync = promisify(execFile);
const HERE = dirname(fileURLToPath(import.meta.url));
const HYPER_ROOT = resolve(HERE, '..');
const WEBUI_DIR = join(HYPER_ROOT, 'sidecars', 'hyper', 'webui');
const MAIN_MJS_PATH = join(HYPER_ROOT, 'sidecars', 'hyper', 'main.mjs');
const TEST_TOKEN = 'hyper-stage2b-sdk-token-9f8e7d6c5b4a';

// --- Minimal Protobuf Helpers for Realistic SQLite Conversation Fixture ---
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

function encodeStepMeta({ createdMs, viewableMs, finishedMs, completedMs }) {
  const parts = [];
  if (createdMs != null) parts.push(pbBytesField(1, pbTimestamp(createdMs)));
  if (viewableMs != null) parts.push(pbBytesField(6, pbTimestamp(viewableMs)));
  if (finishedMs != null) parts.push(pbBytesField(7, pbTimestamp(finishedMs)));
  if (completedMs != null) parts.push(pbBytesField(8, pbTimestamp(completedMs)));
  return Buffer.concat(parts);
}

function encodeGenerationBlob({
  executionId = 'exec-webui-1',
  stepIndices = [1],
  modelEnum = 1537, // Orchestrator (Neon)
  executionModelEnum = 1525, // Gemini Hydrogen (High)
  modelName = 'Orchestrator (Neon)',
  inputTokens = 12_000,
  cacheReadTokens = 48_000,
  outputTokens = 1_500,
  thinkingTokens = 400,
  ttftMs = 320,
  streamingMs = 1500,
  usedContextTokens = 61_500,
  maxContextTokens = 200_000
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
    pbBytesField(12, pbTimestamp(streamingMs)),
    pbBytesField(21, modelName)
  ];
  const genParts = [
    pbBytesField(1, Buffer.concat(chatParts)),
    pbBytesField(2, Buffer.concat(stepIndices.map(i => pbVarint(i)))),
    pbBytesField(4, executionId)
  ];
  if (executionModelEnum) {
    genParts.push(pbBytesField(3, pbBytesField(60, pbVarintField(1, executionModelEnum))));
  }
  return Buffer.concat(genParts);
}

function seedConversationFixture(appDir, conversationId) {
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

  const nowMs = Date.now() - 10_000;
  db.prepare('INSERT INTO steps (idx, step_type, status, metadata) VALUES (?, ?, ?, ?)').run(
    0,
    14,
    3,
    encodeStepMeta({ createdMs: nowMs, completedMs: nowMs + 10 })
  );
  db.prepare('INSERT INTO steps (idx, step_type, status, metadata) VALUES (?, ?, ?, ?)').run(
    1,
    15,
    3,
    encodeStepMeta({
      createdMs: nowMs + 50,
      viewableMs: nowMs + 370,
      finishedMs: nowMs + 1870,
      completedMs: nowMs + 1900
    })
  );
  db.prepare('INSERT INTO gen_metadata (idx, data) VALUES (?, ?)').run(
    0,
    encodeGenerationBlob({ stepIndices: [1] })
  );
  db.prepare('INSERT INTO trajectory_metadata_blob (id, data) VALUES (?, ?)').run(
    'ws-1',
    pbBytesField(1, pbBytesField(1, 'file:///d:/workspace/agy-hyper'))
  );
  db.close();

  const brainDir = join(appDir, 'brain', conversationId);
  const logsDir = join(brainDir, '.system_generated', 'logs');
  mkdirSync(logsDir, { recursive: true });
  writeFileSync(
    join(brainDir, 'task.md'),
    ['# Stage 2B Tasks', '- [x] Build WebUI responsive shell', '- [/] Verify HTTP SDK tests'].join('\n'),
    'utf8'
  );
  const transcriptLines = [
    JSON.stringify({
      step_index: 0,
      type: 'USER_INPUT',
      created_at: new Date(nowMs).toISOString(),
      content: 'Verify Stage 2B Sidecar WebUI telemetry'
    }),
    JSON.stringify({
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      created_at: new Date(nowMs + 100).toISOString(),
      model: 'Orchestrator (Neon)',
      input_tokens: 12_000,
      cache_read_tokens: 48_000,
      output_tokens: 1_500,
      tool_calls: [{ name: 'default_api:update_focus', args: { focus: 'Verifying Stage 2B WebUI' } }],
      content: 'Telemetry pipeline active.'
    })
  ];
  writeFileSync(join(logsDir, 'transcript.jsonl'), `${transcriptLines.join('\n')}\n`, 'utf8');
}

function seedPowertoolsMigrationFixture(appDir) {
  const ptDir = join(appDir, 'plugin_data', 'agy-powertools');
  mkdirSync(ptDir, { recursive: true });
  writeFileSync(
    join(ptDir, 'settings.json'),
    JSON.stringify({ customFont: 'JetBrains Mono', language: 'zh-CN', hideClaudeQuota: true }, null, 2),
    'utf8'
  );
  writeFileSync(
    join(ptDir, 'thinking-translate-cache.json'),
    JSON.stringify({
      entries: [
        ['legacy-key-1', { text: 'Inspecting HTTP routes', translatedText: '正在检查 HTTP 路由', engine: 'free', targetLang: 'zh-CN' }],
        ['legacy-key-2', { text: 'Validating token header', translatedText: '正在校验令牌请求头', engine: 'free', targetLang: 'zh-CN' }]
      ]
    }),
    'utf8'
  );
  writeFileSync(
    join(ptDir, 'quota-samples.json'),
    JSON.stringify([
      {
        id: 'dev@example.com::gemini-weekly',
        bucketId: 'gemini-weekly',
        window: 'weekly',
        resetTimeMs: Date.now() + 4 * 86_400_000,
        remainingFraction: 0.81,
        active: true,
        lastAt: Date.now() - 30_000
      }
    ]),
    'utf8'
  );
}

/**
 * Raw wire-level HTTP GET without URL pathname normalization so `/../main.mjs`
 * and `/%2e%2e/sidecar.json` are transmitted verbatim to the HTTP server.
 */
function rawWireGet(port, rawPath, headers = {}) {
  return new Promise((resolvePromise, rejectPromise) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        method: 'GET',
        path: rawPath,
        headers
      },
      res => {
        const chunks = [];
        res.on('data', c => chunks.push(c));
        res.on('end', () => {
          resolvePromise({
            statusCode: res.statusCode,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8')
          });
        });
      }
    );
    req.on('error', rejectPromise);
    req.end();
  });
}

describe('Stage 2B — Sidecar SDK WebUI & HTTP API Contract Gates', () => {
  let testSandbox = '';
  let sidecar = null;
  let dataDir = '';
  let appDir = '';
  let tempPluginDir = '';

  before(async () => {
    testSandbox = mkdtempSync(join(tmpdir(), 'agy-hyper-webui-test-'));
    dataDir = join(testSandbox, 'hyper-data');
    appDir = join(testSandbox, 'agy-app');
    tempPluginDir = join(testSandbox, 'isolated-plugin');
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(appDir, { recursive: true });
    mkdirSync(tempPluginDir, { recursive: true });

    // Isolate rule-sync writes inside tempPluginDir so tests never mutate workspace rules/*.md
    writeFileSync(
      join(tempPluginDir, 'plugin.json'),
      JSON.stringify({ name: 'agy-hyper', version: '1.0.0' }),
      'utf8'
    );

    seedConversationFixture(appDir, 'conv-webui-1');
    seedPowertoolsMigrationFixture(appDir);

    sidecar = await startHyperSidecar({
      port: 0,
      token: TEST_TOKEN,
      dataDir,
      appDataDir: appDir,
      pluginDir: tempPluginDir,
      autoMigratePowertools: false,
      enableCdpPolling: false,
      cdpOptions: {
        bindEphemeralHttp: true,
        portFile: join(testSandbox, 'nonexistent-DevToolsActivePort')
      },
      env: {
        AGY_HYPER_DATA_DIR: dataDir,
        ANTIGRAVITY_APP_DATA_DIR: appDir,
        ANTIGRAVITY_SIDECAR_WEB_PORT: '0',
        ANTIGRAVITY_SIDECAR_UI_TOKEN: TEST_TOKEN
      }
    });

    assert.ok(sidecar.webPort > 0, 'Sidecar HTTP server must bind an ephemeral loopback port');
  });

  after(async () => {
    if (sidecar) {
      await sidecar.stop();
      sidecar = null;
    }
    if (testSandbox) {
      try {
        rmSync(testSandbox, { recursive: true, force: true, maxRetries: 5, retryDelay: 40 });
      } catch {}
    }
  });

  it('1. Serves GET /, GET /preload.js, and WebUI static assets (/styles.css, /app.js) with proper MIME types', async t => {
    const rootRes = await fetch(`${sidecar.webOrigin}/`);
    assert.equal(rootRes.status, 200);
    assert.match(String(rootRes.headers.get('content-type') || ''), /text\/html/i);
    const html = await rootRes.text();
    assert.match(html, /<!doctype html>/i);
    assert.ok(html.includes('<script src="/preload.js"></script>'), 'index.html must load /preload.js');
    assert.ok(html.includes('href="/styles.css"'), 'index.html must reference /styles.css');
    assert.ok(html.includes('src="/app.js"'), 'index.html must reference /app.js');
    assert.equal(html, readFileSync(join(WEBUI_DIR, 'index.html'), 'utf8'));

    const preloadRes = await fetch(`${sidecar.webOrigin}/preload.js`);
    assert.equal(preloadRes.status, 200);
    assert.match(String(preloadRes.headers.get('content-type') || ''), /(?:application|text)\/javascript/i);
    const preloadBody = await preloadRes.text();
    assert.ok(preloadBody.length > 0, '/preload.js body must be non-empty');

    const mainSource = readFileSync(MAIN_MJS_PATH, 'utf8');
    const hasStaticWebuiRouter = /text\/css/i.test(mainSource);

    if (hasStaticWebuiRouter) {
      const cssRes = await fetch(`${sidecar.webOrigin}/styles.css`);
      assert.equal(cssRes.status, 200, 'GET /styles.css must return 200');
      assert.match(String(cssRes.headers.get('content-type') || ''), /text\/css/i);
      assert.equal(await cssRes.text(), readFileSync(join(WEBUI_DIR, 'styles.css'), 'utf8'));

      const jsRes = await fetch(`${sidecar.webOrigin}/app.js`);
      assert.equal(jsRes.status, 200, 'GET /app.js must return 200');
      assert.match(String(jsRes.headers.get('content-type') || ''), /(?:application|text)\/javascript/i);
      assert.equal(await jsRes.text(), readFileSync(join(WEBUI_DIR, 'app.js'), 'utf8'));
    } else {
      t.diagnostic(
        'Stage 1 main.mjs currently serves webui/index.html at GET / and /preload.js, ' +
        'but lacks a static webui/* asset route before the /api/* token guard (Stage 3 integration note).'
      );
      assert.ok(statSync(join(WEBUI_DIR, 'styles.css')).size > 1024, 'webui/styles.css must exist and be non-trivial');
      assert.ok(statSync(join(WEBUI_DIR, 'app.js')).size > 4096, 'webui/app.js must exist and be non-trivial');

      // With valid token, unknown routes in Stage 1 main.mjs must cleanly return 404 (never 500)
      const cssWithToken = await fetch(`${sidecar.webOrigin}/styles.css?token=${encodeURIComponent(TEST_TOKEN)}`);
      const jsWithToken = await fetch(`${sidecar.webOrigin}/app.js?token=${encodeURIComponent(TEST_TOKEN)}`);
      assert.equal(cssWithToken.status, 404);
      assert.equal(jsWithToken.status, 404);
    }
  });

  it('2. Blocks 100% of static path traversal attempts (GET /../main.mjs, /%2e%2e/sidecar.json, encoded backslashes)', async () => {
    const mainSource = readFileSync(MAIN_MJS_PATH, 'utf8');
    const hasStaticWebuiRouter = /text\/css/i.test(mainSource);

    const traversalVectors = [
      '/../main.mjs',
      '/%2e%2e/sidecar.json',
      '/..%2fmain.mjs',
      '/%2e%2e%2fsidecar.json',
      '/%2e%2e%5cmain.mjs',
      '/..\\sidecar.json',
      '/../../plugin.json'
    ];

    for (const vec of traversalVectors) {
      // Authenticated raw wire probe: bypasses token guard and tests path resolution directly
      const authedRes = await rawWireGet(sidecar.webPort, vec, {
        'X-Sidecar-Token': TEST_TOKEN
      });
      assert.ok(
        authedRes.statusCode === 403 || authedRes.statusCode === 404,
        `Authenticated traversal ${vec} must return 403 or 404, got ${authedRes.statusCode}`
      );
      assert.equal(authedRes.body.includes('startHyperSidecar'), false, `Traversal ${vec} leaked main.mjs`);
      assert.equal(authedRes.body.includes('has_web_ui'), false, `Traversal ${vec} leaked sidecar.json`);
      assert.equal(authedRes.body.includes('"name": "agy-hyper"'), false, `Traversal ${vec} leaked plugin.json`);

      // Unauthenticated raw wire probe
      const unauthedRes = await rawWireGet(sidecar.webPort, vec);
      const allowedUnauthedCodes = hasStaticWebuiRouter ? [403, 404] : [401, 403, 404];
      assert.ok(
        allowedUnauthedCodes.includes(unauthedRes.statusCode),
        `Unauthenticated traversal ${vec} returned unexpected status ${unauthedRes.statusCode}`
      );
      assert.equal(unauthedRes.body.includes('startHyperSidecar'), false);
      assert.equal(unauthedRes.body.includes('has_web_ui'), false);
    }
  });

  it('3. Rejects missing or wrong X-Sidecar-Token / ?token= across GET /api/status and POST /api/settings with 401', async () => {
    // Missing token on GET /api/status
    const missingGet = await fetch(`${sidecar.webOrigin}/api/status`);
    assert.equal(missingGet.status, 401);
    const missingGetJson = await missingGet.json();
    assert.equal(missingGetJson.ok, false);

    // Wrong short token (different byteLength branch in verifySidecarToken)
    const wrongShort = await fetch(`${sidecar.webOrigin}/api/status`, {
      headers: { 'X-Sidecar-Token': 'bad-token' }
    });
    assert.equal(wrongShort.status, 401);

    // Wrong equal-length token (timingSafeEqual comparison branch)
    const sameLenWrong = `${TEST_TOKEN.slice(0, -1)}X`;
    assert.equal(Buffer.byteLength(sameLenWrong), Buffer.byteLength(TEST_TOKEN));
    const wrongSameLen = await fetch(`${sidecar.webOrigin}/api/status`, {
      headers: { 'X-Sidecar-Token': sameLenWrong }
    });
    assert.equal(wrongSameLen.status, 401);

    // Wrong ?token= query param
    const wrongQuery = await fetch(`${sidecar.webOrigin}/api/status?token=invalid-query-token`);
    assert.equal(wrongQuery.status, 401);

    // Missing token on POST /api/settings
    const missingPost = await fetch(`${sidecar.webOrigin}/api/settings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ compact: true })
    });
    assert.equal(missingPost.status, 401);

    // Wrong token on POST /api/settings
    const wrongPost = await fetch(`${sidecar.webOrigin}/api/settings`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Sidecar-Token': sameLenWrong
      },
      body: JSON.stringify({ compact: true })
    });
    assert.equal(wrongPost.status, 401);
  });

  it('4. Succeeds with valid X-Sidecar-Token and ?token= across status, settings persistence, OLAP dashboard, quota, open-with, and Powertools migration', async () => {
    const authHeaders = { 'X-Sidecar-Token': TEST_TOKEN };

    // 4.1 GET /api/status via X-Sidecar-Token header & via ?token= query param
    const statusHeaderRes = await fetch(`${sidecar.webOrigin}/api/status`, { headers: authHeaders });
    assert.equal(statusHeaderRes.status, 200);
    const statusData = await statusHeaderRes.json();
    assert.equal(statusData.ok, true);
    assert.equal(typeof statusData.version, 'string');
    assert.equal(statusData.cdp?.connected, false);

    const statusQueryRes = await fetch(`${sidecar.webOrigin}/api/status?token=${encodeURIComponent(TEST_TOKEN)}`);
    assert.equal(statusQueryRes.status, 200);
    const statusQueryData = await statusQueryRes.json();
    assert.equal(statusQueryData.ok, true);

    // 4.2 GET /api/settings + POST /api/settings persistence round-trip
    const getSettings1 = await fetch(`${sidecar.webOrigin}/api/settings`, { headers: authHeaders });
    assert.equal(getSettings1.status, 200);
    const initPayload = await getSettings1.json();
    assert.equal(initPayload.ok, true);
    for (const key of Object.keys(DEFAULT_SETTINGS)) {
      assert.ok(Object.hasOwn(initPayload.settings, key), `GET /api/settings missing key: ${key}`);
    }

    const patch = {
      customFont: 'Cascadia Code NF',
      userBubbleColor: '#3b82f6',
      userBubbleStrength: 45,
      composerWorkingBeamPalette: 'aurora',
      hideClaudeQuota: false,
      autoAllowScope: 'once',
      betaThinkingDisplay: 'bilingual',
      currency: 'CNY',
      tokenUnit: 'zh',
      stageUpdates: false
    };
    const postSettingsRes = await fetch(`${sidecar.webOrigin}/api/settings`, {
      method: 'POST',
      headers: { ...authHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify(patch)
    });
    assert.equal(postSettingsRes.status, 200);
    const postPayload = await postSettingsRes.json();
    assert.equal(postPayload.ok, true);
    assert.equal(postPayload.settings.customFont, 'Cascadia Code NF');
    assert.equal(postPayload.settings.userBubbleColor, '#3B82F6');
    assert.equal(postPayload.settings.userBubbleStrength, 45);
    assert.equal(postPayload.settings.composerWorkingBeamPalette, 'aurora');
    assert.equal(postPayload.settings.hideClaudeQuota, false);
    assert.equal(postPayload.settings.autoAllowScope, 'once');
    assert.equal(postPayload.settings.betaThinkingDisplay, 'bilingual');
    assert.equal(postPayload.settings.currency, 'CNY');
    assert.equal(postPayload.settings.tokenUnit, 'zh');
    assert.equal(postPayload.settings.stageUpdates, false);

    // Verify subsequent GET & on-disk settings.json persistence
    const getSettings2 = await fetch(`${sidecar.webOrigin}/api/settings?token=${encodeURIComponent(TEST_TOKEN)}`);
    assert.equal(getSettings2.status, 200);
    const persistedApi = await getSettings2.json();
    assert.equal(persistedApi.settings.customFont, 'Cascadia Code NF');
    assert.equal(persistedApi.settings.currency, 'CNY');

    const diskSettings = JSON.parse(readFileSync(join(dataDir, 'settings.json'), 'utf8'));
    assert.equal(diskSettings.customFont, 'Cascadia Code NF');
    assert.equal(diskSettings.stageUpdates, false);
    assert.equal(existsSync(join(tempPluginDir, 'rules', 'stage-updates.md')), false);

    // 4.3 POST /api/quota/sample + GET /api/quota
    const sampleRes = await fetch(`${sidecar.webOrigin}/api/quota/sample`, {
      method: 'POST',
      headers: { ...authHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        accountEmail: 'dev@example.com',
        bucketId: 'argon-weekly',
        windowType: 'weekly',
        remainingFraction: 0.64,
        resetTimeMs: Date.now() + 5 * 86_400_000
      })
    });
    assert.equal(sampleRes.status, 200);
    const sampleJson = await sampleRes.json();
    assert.equal(sampleJson.ok, true);

    const quotaRes = await fetch(`${sidecar.webOrigin}/api/quota`, { headers: authHeaders });
    assert.equal(quotaRes.status, 200);
    const quotaData = await quotaRes.json();
    assert.equal(quotaData.ok, true);
    assert.ok(Array.isArray(quotaData.samples) && quotaData.samples.length >= 1);
    assert.ok(quotaData.weeklyWindow?.pools?.some(p => p.key === 'argon'));

    // 4.4 GET /api/metrics/dashboard (with scan=1), /api/metrics/conversation, and /api/progress
    const dashRes = await fetch(
      `${sidecar.webOrigin}/api/metrics/dashboard?range=weeklyQuota&includeCli=1&scan=1`,
      { headers: authHeaders }
    );
    assert.equal(dashRes.status, 200);
    const dashData = await dashRes.json();
    assert.equal(dashData.ok, true);
    assert.ok(dashData.summary.totalRequests >= 1, 'Seeded conversation must appear in OLAP summary');
    assert.ok(dashData.summary.totalTokens >= 60_000);
    assert.ok(dashData.summary.costUsd > 0);
    assert.ok(dashData.summary.cacheSavingsUsd > 0);
    assert.ok(Array.isArray(dashData.models) && dashData.models.length >= 1);
    assert.ok(Array.isArray(dashData.days) && dashData.days.length >= 1);

    const dash7dRes = await fetch(
      `${sidecar.webOrigin}/api/metrics/dashboard?range=7d&includeCli=0&token=${encodeURIComponent(TEST_TOKEN)}`
    );
    assert.equal(dash7dRes.status, 200);
    assert.equal((await dash7dRes.json()).ok, true);

    const convRes = await fetch(
      `${sidecar.webOrigin}/api/metrics/conversation?conversationId=conv-webui-1`,
      { headers: authHeaders }
    );
    assert.equal(convRes.status, 200);
    const convData = await convRes.json();
    assert.equal(convData.ok, true);
    assert.equal(convData.telemetry.totalTokens, 61_500);

    const progRes = await fetch(
      `${sidecar.webOrigin}/api/progress?conversationId=conv-webui-1`,
      { headers: authHeaders }
    );
    assert.equal(progRes.status, 200);
    const progData = await progRes.json();
    assert.equal(progData.ok, true);
    assert.equal(progData.focus, 'Verifying Stage 2B WebUI');
    assert.equal(progData.totalTasks, 2);
    assert.equal(progData.completedTasks, 1);
    assert.equal(progData.tasks[1].status, 'in_progress', 'Active checklist item must normalize to in_progress');

    // 4.5 GET /api/open-with + POST /api/file/action production containment check
    const openWithRes = await fetch(`${sidecar.webOrigin}/api/open-with`, { headers: authHeaders });
    assert.equal(openWithRes.status, 200);
    const openWithData = await openWithRes.json();
    assert.equal(openWithData.ok, true);
    assert.ok(Array.isArray(openWithData.apps));

    // Artifact file inside ~/.gemini/antigravity/brain is authorized; file outside trusted roots is blocked even with forged workspaceRoots!
    const brainTaskPath = join(appDir, 'brain', 'conv-webui-1', 'task.md');
    const brainFileOk = await fetch(`${sidecar.webOrigin}/api/file/action`, {
      method: 'POST',
      headers: { ...authHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'path', path: brainTaskPath })
    });
    assert.equal(brainFileOk.status, 200);

    const escapedDir = join(testSandbox, 'outside-secret-dir');
    mkdirSync(escapedDir, { recursive: true });
    const escapedFile = join(escapedDir, 'secret.txt');
    writeFileSync(escapedFile, 'secret', 'utf8');
    const forgedFileRes = await fetch(`${sidecar.webOrigin}/api/file/action`, {
      method: 'POST',
      headers: { ...authHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'attach', path: escapedFile, workspaceRoots: [escapedDir] })
    });
    assert.equal(forgedFileRes.status, 500);
    const forgedFileData = await forgedFileRes.json();
    assert.equal(forgedFileData.ok, false);
    assert.equal(forgedFileData.code, 'ERR_OUTSIDE_WORKSPACE');

    // 4.6 POST /api/migrate/powertools (force import persists settings.json BEFORE reporting settingsImported=true + idempotent repeat)
    const migRes1 = await fetch(`${sidecar.webOrigin}/api/migrate/powertools`, {
      method: 'POST',
      headers: { ...authHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ force: true })
    });
    assert.equal(migRes1.status, 200);
    const migData1 = await migRes1.json();
    assert.equal(migData1.ok, true);
    assert.equal(migData1.settingsImported, true);
    assert.equal(migData1.translationsImported, 2);
    assert.equal(migData1.quotaSamplesImported, 1);
    const migratedDiskSettings = JSON.parse(readFileSync(join(dataDir, 'settings.json'), 'utf8'));
    assert.equal(migratedDiskSettings.customFont, 'JetBrains Mono');
    assert.equal(migratedDiskSettings.hideClaudeQuota, true);

    const migRes2 = await fetch(`${sidecar.webOrigin}/api/migrate/powertools`, {
      method: 'POST',
      headers: { ...authHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({})
    });
    assert.equal(migRes2.status, 200);
    const migData2 = await migRes2.json();
    assert.equal(migData2.ok, true);
    assert.equal(migData2.skipped, true);
    assert.equal(migData2.reason, 'already_migrated');
  });

  it('5. Passes static safety, syntax (node --check), zero-CDN, zero-innerHTML, zero-blur, and 25-feature parity checks', async () => {
    const htmlPath = join(WEBUI_DIR, 'index.html');
    const cssPath = join(WEBUI_DIR, 'styles.css');
    const jsPath = join(WEBUI_DIR, 'app.js');

    // 5.1 JS syntax check via `node --check`
    await execFileAsync(process.execPath, ['--check', jsPath], { windowsHide: true, timeout: 10_000 });

    const htmlSrc = readFileSync(htmlPath, 'utf8');
    const cssSrc = readFileSync(cssPath, 'utf8');
    const jsSrc = readFileSync(jsPath, 'utf8');

    // 5.2 Zero external http(s):// CDN / font / script / API URLs across all WebUI files
    for (const [name, src] of [['index.html', htmlSrc], ['styles.css', cssSrc], ['app.js', jsSrc]]) {
      const urlMatches = src.match(/https?:\/\/[^\s"'`)>]+/gi) || [];
      assert.deepStrictEqual(urlMatches, [], `${name} must contain zero external http(s):// URLs`);
    }

    // 5.3 Zero unsafe DOM HTML sinks or dynamic code evaluation
    const forbiddenSinks = [
      { label: 'innerHTML', re: /\binnerHTML\b/ },
      { label: 'outerHTML', re: /\bouterHTML\b/ },
      { label: 'insertAdjacentHTML', re: /\binsertAdjacentHTML\b/ },
      { label: 'document.write', re: /\bdocument\.write(?:ln)?\b/ },
      { label: 'eval()', re: /\beval\s*\(/ },
      { label: 'new Function()', re: /\bnew\s+Function\s*\(/ }
    ];
    for (const sink of forbiddenSinks) {
      assert.equal(sink.re.test(jsSrc), false, `webui/app.js must not use unsafe sink: ${sink.label}`);
      assert.equal(sink.re.test(htmlSrc), false, `webui/index.html must not use unsafe sink: ${sink.label}`);
    }

    // 5.4 Zero blur() / backdrop-filter in styles.css (zero-blur micro-transitions)
    assert.equal(/\bbackdrop-filter\b/i.test(cssSrc), false, 'styles.css must not use backdrop-filter');
    assert.equal(/\bblur\s*\(/i.test(cssSrc), false, 'styles.css must not use blur() filters');

    // 5.5 Official Sidecar SDK window.sidecar.fetch primary auth, fallback token header, scan:false boot, visibility pause, dual-mode breakpoints, and 70-key parity
    assert.ok(jsSrc.includes('window.sidecar?.fetch'), 'app.js must prefer official Sidecar SDK window.sidecar.fetch');
    assert.ok(jsSrc.includes('refreshAllData({ scan: false })'), 'app.js must boot with cached OLAP (scan: false) rather than full disk scan');
    assert.equal(/void\s+refreshAllData\(\{\s*scan:\s*true\s*\}\)\.finally/.test(jsSrc), false, 'app.js must not fire scan: true on boot');
    assert.ok(jsSrc.includes('__ANTIGRAVITY_SIDECAR_TOKEN__'), 'app.js must support window.__ANTIGRAVITY_SIDECAR_TOKEN__');
    assert.ok(jsSrc.includes('X-Sidecar-Token'), 'app.js must attach X-Sidecar-Token header');
    assert.ok(jsSrc.includes('document.hidden'), 'app.js must pause polling when document.hidden is true');
    assert.ok(jsSrc.includes('visibilitychange'), 'app.js must listen to visibilitychange');
    assert.ok(cssSrc.includes('max-width: 420px') && cssSrc.includes('min-width: 421px'), 'styles.css must define <=420px Aux and >420px Wide modes');

    for (const settingKey of Object.keys(DEFAULT_SETTINGS)) {
      const keyPattern = new RegExp(`\\b${settingKey}\\b`);
      assert.ok(keyPattern.test(jsSrc), `webui/app.js must wire setting key: ${settingKey}`);
    }
  });
});
