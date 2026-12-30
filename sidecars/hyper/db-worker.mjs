// Sole writer to plugin_data/agy-hyper/metrics.db (WAL mode).
// Implements consistency-first append-vs-rebuild indexing of host conversation .db + transcript.jsonl,
// task.md progress tracking, <10ms SQLite OLAP dashboard aggregation, and async streaming Markdown export.
// Zero external dependencies; zero %TEMP% copies; zero immutable=1 on active WAL; zero writes when idle.

import { DatabaseSync } from 'node:sqlite';
import { isMainThread, parentPort, workerData } from 'node:worker_threads';
import { createHash } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, openSync, readSync, statSync } from 'node:fs';
import * as fsp from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import {
  AMBIGUOUS_DISPLAY_MODEL_ENUMS,
  KNOWN_MODEL_ENUMS,
  classifyCheckpoint,
  classifyToolCall,
  decodeGeneration,
  decodePlannerToolCallIds,
  decodeStepMetadata,
  decodeWorkspaceDetails,
  decodeWorkspaceMetadata,
  extractCheckpointRequest,
  resolveActiveTranscriptSteps,
  resolveRequestSpeed
} from './protobuf-lite.mjs';
import {
  BASELINE_RATES,
  dateRange,
  estimateCacheSavingsUsd,
  estimateCost,
  estimateRequestsCost,
  estimateSingleCacheSavingsUsd,
  modelIdentity,
  quotaPoolForModel,
  shortModelName
} from './pricing.mjs';
import {
  computeEventSemanticKey,
  discoverConversationDbFiles,
  getFileIdentity
} from './cli-usage.mjs';
import { resolveAppDataDir, resolveHyperDataDir } from './settings-store.mjs';
import { MIGRATION_META_KEY, importFromPowertools } from './migrate-powertools.mjs';

const VALID_CONV_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_~-]{0,127}$/;
const INTERRUPTED_STREAM_RE = /^Error: The stream was interrupted/i;
const RETENTION_DAYS_MS = 90 * 86_400_000;
const LRU_MAX_AUX_ROWS = 5000;
const LRU_MAX_USAGE_ROWS = 50_000;
const JSONL_PREFIX_HASH_MAX_BYTES = 4096;
const MAX_HOT_JSONL_SESSIONS = 16;
const MAX_JSONL_CACHE_BYTES = 16 * 1024 * 1024;
const MAX_HOT_CONVERSATIONS = 16;
const MAX_RECENT_USAGE_EVENTS = 60;
const MAX_SNAPSHOT_DRIFT_RETRIES = 2;
const MAX_EXPORT_TRANSCRIPT_BYTES = 32 * 1024 * 1024;
const STREAM_EXPORT_CHUNK_BYTES = 256 * 1024;
const METRICS_SCHEMA_VERSION = 2;
const fatalUtf8Decoder = new TextDecoder('utf-8', { fatal: true });

export function isValidConversationId(id) {
  return typeof id === 'string' && VALID_CONV_ID_RE.test(id);
}

function isTransientFsOrSqliteError(err) {
  const msg = String(err?.message || '');
  const code = String(err?.code || '');
  return (
    code === 'EBUSY' ||
    code === 'EPERM' ||
    code === 'EACCES' ||
    code === 'EAGAIN' ||
    code === 'SQLITE_BUSY' ||
    code === 'SQLITE_SNAPSHOT_DRIFT' ||
    (code === 'ERR_SQLITE_ERROR' && /database is locked|busy/i.test(msg)) ||
    /SQLITE_BUSY|database is locked|EBUSY|EPERM|EACCES/i.test(msg)
  );
}

function fileSizeMtime(filePath) {
  try {
    const st = statSync(filePath, { bigint: true });
    if (!st.isFile()) {
      return { exists: false, transientError: null, size: 0, mtimeMs: 0, mtimeNs: 0n, devIno: '' };
    }
    return {
      exists: true,
      transientError: null,
      size: Number(st.size),
      mtimeMs: Math.trunc(Number(st.mtimeNs) / 1e6),
      mtimeNs: st.mtimeNs,
      devIno: st.ino !== 0n ? `${st.dev}:${st.ino}` : ''
    };
  } catch (err) {
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
      return { exists: false, transientError: null, size: 0, mtimeMs: 0, mtimeNs: 0n, devIno: '' };
    }
    return { exists: false, transientError: err, size: 0, mtimeMs: 0, mtimeNs: 0n, devIno: '' };
  }
}

/**
 * Reads the 32-byte SQLite WAL header (magic, pageSize, checkpointSeq, salt1, salt2)
 * so checkpoint restarts or writer commits during a read transaction are detected
 * even if OS mtime granularity coalesces or RO close touches mtime.
 */
function readWalHeaderSig(walPath) {
  let fd = -1;
  try {
    fd = openSync(walPath, 'r');
    const buf = Buffer.allocUnsafe(32);
    const bytesRead = readSync(fd, buf, 0, 32, 0);
    if (bytesRead <= 0) return 'empty';
    return buf.subarray(0, bytesRead).toString('hex');
  } catch (err) {
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') return '';
    return null;
  } finally {
    if (fd >= 0) {
      try { closeSync(fd); } catch {}
    }
  }
}

function formatDayKey(tsMs) {
  if (!Number.isFinite(tsMs) || tsMs <= 0) return '';
  const d = new Date(tsMs);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function cleanUserPrompt(rawContent = '') {
  const text = String(rawContent || '').trim();
  const match = text.match(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/);
  return (match ? match[1] : text).trim();
}

function feedStepRowHash(hasher, row) {
  const metaLen = row.metadata ? row.metadata.byteLength : -1;
  const payloadLen = row.step_payload ? row.step_payload.byteLength : -1;
  hasher.update(`${row.idx}:${row.step_type ?? -1}:${row.status ?? -1}:${metaLen}:${payloadLen}|`);
  if (row.metadata && row.metadata.byteLength) hasher.update(row.metadata);
  hasher.update('|');
  if (row.step_payload && row.step_payload.byteLength) hasher.update(row.step_payload);
  hasher.update('\n');
}

function feedGenMetaRowHash(hasher, row) {
  const len = row.data ? row.data.byteLength : -1;
  hasher.update(`${row.idx}:${len}|`);
  if (row.data && row.data.byteLength) hasher.update(row.data);
  hasher.update('\n');
}

function parseGenMetaSig(sig = '') {
  const parts = String(sig || '').split(':');
  if (parts.length !== 3) return null;
  const count = Number(parts[0]);
  const maxIdx = Number(parts[1]);
  const hash = parts[2];
  if (!Number.isInteger(count) || !Number.isInteger(maxIdx) || !hash) return null;
  return { count, maxIdx, hash };
}

function formatGenMetaSig(count, maxIdx, hash) {
  return `${count}:${maxIdx}:${hash}`;
}

export function parseChecklist(markdown = '') {
  const lines = String(markdown || '').split('\n');
  const matches = [];
  for (let index = 0; index < lines.length; index++) {
    const m = lines[index].match(/^(\s*)[-*+]\s+\[([ xX/\-])\]\s+(.+)/);
    if (!m) continue;
    matches.push({
      index,
      depth: m[1].length,
      status: /x/i.test(m[2]) ? 'complete' : (/[/\-]/.test(m[2]) ? 'in_progress' : 'pending'),
      title: m[3].replace(/\*\*|`/g, '').trim()
    });
  }
  return matches
    .filter((task, i) => !matches[i + 1] || matches[i + 1].depth <= task.depth)
    .map(({ title, status }) => ({ title, status }));
}

function sleepSyncMs(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    // Fallback if Atomics.wait is disallowed on a host thread
  }
}

function isTransientBusyError(err) {
  const code = Number(err?.errcode);
  return code === 5 || code === 6 || code === 261 || /database is locked|SQLITE_BUSY/i.test(String(err?.message || ''));
}

function initMetricsSchema(db) {
  db.exec('PRAGMA busy_timeout = 8000;');
  const currentMode = String(db.prepare('PRAGMA journal_mode').get()?.journal_mode || '').toLowerCase();
  if (currentMode !== 'wal') {
    db.exec('PRAGMA journal_mode = WAL;');
  }
  db.exec(`
    PRAGMA synchronous = NORMAL;
    PRAGMA foreign_keys = ON;
    PRAGMA temp_store = MEMORY;
  `);

  const uvRow = db.prepare('PRAGMA user_version').get();
  const currentVersion = Number(uvRow?.user_version) || 0;
  if (currentVersion > 0 && currentVersion < METRICS_SCHEMA_VERSION) {
    // Drop only derived index tables on schema upgrade; preserve translation_cache, quota_samples, auto_allow_audit, kv_meta.
    db.exec(`
      DROP TRIGGER IF EXISTS tr_usage_rollup_ins;
      DROP TRIGGER IF EXISTS tr_usage_rollup_del;
      DROP TRIGGER IF EXISTS tr_usage_rollup_upd;
      DROP TABLE IF EXISTS usage_hourly_rollup;
      DROP TABLE IF EXISTS usage_events;
      DROP TABLE IF EXISTS conversation_turns;
      DROP TABLE IF EXISTS conversations;
    `);
  } else if (currentVersion === 0) {
    const convCols = db.prepare('PRAGMA table_info(conversations)').all();
    const pkCols = convCols.filter(c => c.pk > 0).map(c => c.name);
    if (convCols.length > 0 && !pkCols.includes('source')) {
      db.exec(`
        DROP TRIGGER IF EXISTS tr_usage_rollup_ins;
        DROP TRIGGER IF EXISTS tr_usage_rollup_del;
        DROP TRIGGER IF EXISTS tr_usage_rollup_upd;
        DROP TABLE IF EXISTS usage_hourly_rollup;
        DROP TABLE IF EXISTS usage_events;
        DROP TABLE IF EXISTS conversation_turns;
        DROP TABLE IF EXISTS conversations;
      `);
    }
  }

  db.exec(`
    CREATE TABLE IF NOT EXISTS conversations (
      source TEXT NOT NULL DEFAULT 'app',
      conversation_id TEXT NOT NULL,
      db_path TEXT NOT NULL DEFAULT '',
      dev_ino TEXT NOT NULL DEFAULT '',
      db_size INTEGER NOT NULL DEFAULT 0,
      db_mtime_ms REAL NOT NULL DEFAULT 0,
      wal_size INTEGER NOT NULL DEFAULT 0,
      wal_mtime_ms REAL NOT NULL DEFAULT 0,
      step_count INTEGER NOT NULL DEFAULT 0,
      max_step_idx INTEGER NOT NULL DEFAULT -1,
      prefix_anchor_hash TEXT NOT NULL DEFAULT '',
      gen_meta_sig TEXT NOT NULL DEFAULT '',
      jsonl_dev_ino TEXT NOT NULL DEFAULT '',
      jsonl_size INTEGER NOT NULL DEFAULT 0,
      jsonl_offset INTEGER NOT NULL DEFAULT 0,
      jsonl_prefix_hash TEXT NOT NULL DEFAULT '',
      project_name TEXT NOT NULL DEFAULT '',
      project_path TEXT NOT NULL DEFAULT '',
      model_name TEXT NOT NULL DEFAULT '',
      context_used_tokens INTEGER NOT NULL DEFAULT 0,
      context_max_tokens INTEGER NOT NULL DEFAULT 0,
      latest_checkpoint_idx INTEGER,
      latest_checkpoint_tokens INTEGER NOT NULL DEFAULT 0,
      input_tokens INTEGER NOT NULL DEFAULT 0,
      cache_read_tokens INTEGER NOT NULL DEFAULT 0,
      output_tokens INTEGER NOT NULL DEFAULT 0,
      thinking_tokens INTEGER NOT NULL DEFAULT 0,
      cost_usd REAL NOT NULL DEFAULT 0,
      cache_savings_usd REAL NOT NULL DEFAULT 0,
      turn_count INTEGER NOT NULL DEFAULT 0,
      request_count INTEGER NOT NULL DEFAULT 0,
      error_count INTEGER NOT NULL DEFAULT 0,
      updated_at_ms INTEGER NOT NULL DEFAULT 0,
      summary_json TEXT NOT NULL DEFAULT '{}',
      PRIMARY KEY (source, conversation_id)
    );

    CREATE INDEX IF NOT EXISTS idx_conv_lookup ON conversations(conversation_id, source);

    CREATE TABLE IF NOT EXISTS conversation_turns (
      source TEXT NOT NULL DEFAULT 'app',
      conversation_id TEXT NOT NULL,
      turn_number INTEGER NOT NULL,
      step_index_start INTEGER NOT NULL,
      step_index_end INTEGER NOT NULL,
      prompt_title TEXT NOT NULL DEFAULT '',
      model_name TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'complete',
      is_compaction INTEGER NOT NULL DEFAULT 0,
      started_at_ms INTEGER,
      completed_at_ms INTEGER,
      duration_ms INTEGER,
      input_tokens INTEGER NOT NULL DEFAULT 0,
      cache_read_tokens INTEGER NOT NULL DEFAULT 0,
      output_tokens INTEGER NOT NULL DEFAULT 0,
      thinking_tokens INTEGER NOT NULL DEFAULT 0,
      tps REAL,
      tool_call_count INTEGER NOT NULL DEFAULT 0,
      cost_usd REAL,
      turn_json TEXT NOT NULL DEFAULT '{}',
      PRIMARY KEY (source, conversation_id, turn_number)
    );

    CREATE TABLE IF NOT EXISTS usage_events (
      event_id TEXT PRIMARY KEY,
      semantic_key TEXT NOT NULL,
      conversation_id TEXT NOT NULL,
      source TEXT NOT NULL DEFAULT 'app',
      step_index INTEGER,
      turn_step_start INTEGER,
      timestamp_ms INTEGER,
      day_key TEXT NOT NULL DEFAULT '',
      project_name TEXT NOT NULL DEFAULT '',
      project_path TEXT NOT NULL DEFAULT '',
      model TEXT NOT NULL DEFAULT '',
      model_id TEXT NOT NULL DEFAULT '',
      response_model TEXT NOT NULL DEFAULT '',
      model_enum INTEGER,
      role TEXT NOT NULL DEFAULT '',
      kind TEXT NOT NULL DEFAULT 'generation',
      quota_pool TEXT NOT NULL DEFAULT '',
      account_email TEXT NOT NULL DEFAULT '',
      input_tokens INTEGER NOT NULL DEFAULT 0,
      cache_read_tokens INTEGER NOT NULL DEFAULT 0,
      output_tokens INTEGER NOT NULL DEFAULT 0,
      thinking_tokens INTEGER NOT NULL DEFAULT 0,
      response_tokens INTEGER NOT NULL DEFAULT 0,
      ttft_ms REAL,
      streaming_ms REAL,
      duration_ms REAL,
      tps REAL,
      tps_mode TEXT,
      cost_usd REAL NOT NULL DEFAULT 0,
      cache_savings_usd REAL NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'success',
      error TEXT NOT NULL DEFAULT '',
      retries INTEGER NOT NULL DEFAULT 0,
      retry_errors_json TEXT NOT NULL DEFAULT '[]'
    );

    CREATE INDEX IF NOT EXISTS idx_usage_ts ON usage_events(
      timestamp_ms, source, day_key, model_id, model, role, quota_pool, project_path, project_name,
      input_tokens, cache_read_tokens, output_tokens, thinking_tokens, tps, cost_usd, cache_savings_usd, status, retries
    );
    CREATE INDEX IF NOT EXISTS idx_usage_conv ON usage_events(conversation_id, source, step_index);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_usage_sem ON usage_events(semantic_key);
    CREATE INDEX IF NOT EXISTS idx_usage_pool_ts ON usage_events(quota_pool, timestamp_ms);

    CREATE TABLE IF NOT EXISTS usage_hourly_rollup (
      hour_ms INTEGER NOT NULL,
      day_key TEXT NOT NULL DEFAULT '',
      source TEXT NOT NULL DEFAULT 'app',
      model_id TEXT NOT NULL DEFAULT '',
      model TEXT NOT NULL DEFAULT '',
      role TEXT NOT NULL DEFAULT '',
      quota_pool TEXT NOT NULL DEFAULT '',
      project_path TEXT NOT NULL DEFAULT '',
      project_name TEXT NOT NULL DEFAULT '',
      requests INTEGER NOT NULL DEFAULT 0,
      input_tokens INTEGER NOT NULL DEFAULT 0,
      cache_read_tokens INTEGER NOT NULL DEFAULT 0,
      output_tokens INTEGER NOT NULL DEFAULT 0,
      thinking_tokens INTEGER NOT NULL DEFAULT 0,
      tps_sum REAL NOT NULL DEFAULT 0,
      tps_count INTEGER NOT NULL DEFAULT 0,
      max_tps REAL,
      cost_usd REAL NOT NULL DEFAULT 0,
      cache_savings_usd REAL NOT NULL DEFAULT 0,
      error_count INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (hour_ms, source, model_id, role, quota_pool, project_path)
    ) WITHOUT ROWID;

    CREATE TRIGGER IF NOT EXISTS tr_usage_rollup_ins
    AFTER INSERT ON usage_events
    WHEN NEW.timestamp_ms IS NOT NULL
    BEGIN
      INSERT INTO usage_hourly_rollup (
        hour_ms, day_key, source, model_id, model, role, quota_pool, project_path, project_name,
        requests, input_tokens, cache_read_tokens, output_tokens, thinking_tokens,
        tps_sum, tps_count, max_tps, cost_usd, cache_savings_usd, error_count
      ) VALUES (
        (NEW.timestamp_ms / 60000) * 60000,
        NEW.day_key, NEW.source, NEW.model_id, NEW.model, NEW.role, NEW.quota_pool, NEW.project_path, NEW.project_name,
        1, NEW.input_tokens, NEW.cache_read_tokens, NEW.output_tokens, NEW.thinking_tokens,
        CASE WHEN NEW.tps > 0 THEN NEW.tps ELSE 0 END,
        CASE WHEN NEW.tps > 0 THEN 1 ELSE 0 END,
        CASE WHEN NEW.tps > 0 THEN NEW.tps ELSE NULL END,
        NEW.cost_usd, NEW.cache_savings_usd,
        CASE WHEN NEW.status = 'error' OR NEW.retries > 0 THEN 1 ELSE 0 END
      )
      ON CONFLICT(hour_ms, source, model_id, role, quota_pool, project_path) DO UPDATE SET
        model = CASE WHEN excluded.model != '' THEN excluded.model ELSE usage_hourly_rollup.model END,
        project_name = CASE WHEN excluded.project_name != '' THEN excluded.project_name ELSE usage_hourly_rollup.project_name END,
        requests = usage_hourly_rollup.requests + 1,
        input_tokens = usage_hourly_rollup.input_tokens + excluded.input_tokens,
        cache_read_tokens = usage_hourly_rollup.cache_read_tokens + excluded.cache_read_tokens,
        output_tokens = usage_hourly_rollup.output_tokens + excluded.output_tokens,
        thinking_tokens = usage_hourly_rollup.thinking_tokens + excluded.thinking_tokens,
        tps_sum = usage_hourly_rollup.tps_sum + excluded.tps_sum,
        tps_count = usage_hourly_rollup.tps_count + excluded.tps_count,
        max_tps = CASE
          WHEN excluded.max_tps IS NULL THEN usage_hourly_rollup.max_tps
          WHEN usage_hourly_rollup.max_tps IS NULL OR excluded.max_tps > usage_hourly_rollup.max_tps THEN excluded.max_tps
          ELSE usage_hourly_rollup.max_tps
        END,
        cost_usd = usage_hourly_rollup.cost_usd + excluded.cost_usd,
        cache_savings_usd = usage_hourly_rollup.cache_savings_usd + excluded.cache_savings_usd,
        error_count = usage_hourly_rollup.error_count + excluded.error_count;
    END;

    CREATE TRIGGER IF NOT EXISTS tr_usage_rollup_del
    AFTER DELETE ON usage_events
    WHEN OLD.timestamp_ms IS NOT NULL
    BEGIN
      UPDATE usage_hourly_rollup SET
        requests = requests - 1,
        input_tokens = input_tokens - OLD.input_tokens,
        cache_read_tokens = cache_read_tokens - OLD.cache_read_tokens,
        output_tokens = output_tokens - OLD.output_tokens,
        thinking_tokens = thinking_tokens - OLD.thinking_tokens,
        tps_sum = tps_sum - (CASE WHEN OLD.tps > 0 THEN OLD.tps ELSE 0 END),
        tps_count = tps_count - (CASE WHEN OLD.tps > 0 THEN 1 ELSE 0 END),
        max_tps = (
          SELECT MAX(CASE WHEN u.tps > 0 THEN u.tps ELSE NULL END)
          FROM usage_events u
          WHERE u.timestamp_ms >= ((OLD.timestamp_ms / 60000) * 60000)
            AND u.timestamp_ms < (((OLD.timestamp_ms / 60000) * 60000) + 60000)
            AND u.source = OLD.source
            AND u.model_id = OLD.model_id
            AND u.role = OLD.role
            AND u.quota_pool = OLD.quota_pool
            AND u.project_path = OLD.project_path
        ),
        cost_usd = cost_usd - OLD.cost_usd,
        cache_savings_usd = cache_savings_usd - OLD.cache_savings_usd,
        error_count = error_count - (CASE WHEN OLD.status = 'error' OR OLD.retries > 0 THEN 1 ELSE 0 END)
      WHERE hour_ms = (OLD.timestamp_ms / 60000) * 60000
        AND source = OLD.source
        AND model_id = OLD.model_id
        AND role = OLD.role
        AND quota_pool = OLD.quota_pool
        AND project_path = OLD.project_path;
      DELETE FROM usage_hourly_rollup
      WHERE hour_ms = (OLD.timestamp_ms / 60000) * 60000
        AND source = OLD.source
        AND model_id = OLD.model_id
        AND role = OLD.role
        AND quota_pool = OLD.quota_pool
        AND project_path = OLD.project_path
        AND requests <= 0;
    END;

    CREATE TRIGGER IF NOT EXISTS tr_usage_rollup_upd
    AFTER UPDATE ON usage_events
    BEGIN
      UPDATE usage_hourly_rollup SET
        requests = requests - 1,
        input_tokens = input_tokens - OLD.input_tokens,
        cache_read_tokens = cache_read_tokens - OLD.cache_read_tokens,
        output_tokens = output_tokens - OLD.output_tokens,
        thinking_tokens = thinking_tokens - OLD.thinking_tokens,
        tps_sum = tps_sum - (CASE WHEN OLD.tps > 0 THEN OLD.tps ELSE 0 END),
        tps_count = tps_count - (CASE WHEN OLD.tps > 0 THEN 1 ELSE 0 END),
        max_tps = (
          SELECT MAX(CASE WHEN u.tps > 0 THEN u.tps ELSE NULL END)
          FROM usage_events u
          WHERE u.timestamp_ms >= ((OLD.timestamp_ms / 60000) * 60000)
            AND u.timestamp_ms < (((OLD.timestamp_ms / 60000) * 60000) + 60000)
            AND u.source = OLD.source
            AND u.model_id = OLD.model_id
            AND u.role = OLD.role
            AND u.quota_pool = OLD.quota_pool
            AND u.project_path = OLD.project_path
        ),
        cost_usd = cost_usd - OLD.cost_usd,
        cache_savings_usd = cache_savings_usd - OLD.cache_savings_usd,
        error_count = error_count - (CASE WHEN OLD.status = 'error' OR OLD.retries > 0 THEN 1 ELSE 0 END)
      WHERE OLD.timestamp_ms IS NOT NULL
        AND hour_ms = (OLD.timestamp_ms / 60000) * 60000
        AND source = OLD.source
        AND model_id = OLD.model_id
        AND role = OLD.role
        AND quota_pool = OLD.quota_pool
        AND project_path = OLD.project_path;
      DELETE FROM usage_hourly_rollup
      WHERE OLD.timestamp_ms IS NOT NULL
        AND hour_ms = (OLD.timestamp_ms / 60000) * 60000
        AND source = OLD.source
        AND model_id = OLD.model_id
        AND role = OLD.role
        AND quota_pool = OLD.quota_pool
        AND project_path = OLD.project_path
        AND requests <= 0;
      INSERT INTO usage_hourly_rollup (
        hour_ms, day_key, source, model_id, model, role, quota_pool, project_path, project_name,
        requests, input_tokens, cache_read_tokens, output_tokens, thinking_tokens,
        tps_sum, tps_count, max_tps, cost_usd, cache_savings_usd, error_count
      )
      SELECT
        (NEW.timestamp_ms / 60000) * 60000,
        NEW.day_key, NEW.source, NEW.model_id, NEW.model, NEW.role, NEW.quota_pool, NEW.project_path, NEW.project_name,
        1, NEW.input_tokens, NEW.cache_read_tokens, NEW.output_tokens, NEW.thinking_tokens,
        CASE WHEN NEW.tps > 0 THEN NEW.tps ELSE 0 END,
        CASE WHEN NEW.tps > 0 THEN 1 ELSE 0 END,
        CASE WHEN NEW.tps > 0 THEN NEW.tps ELSE NULL END,
        NEW.cost_usd, NEW.cache_savings_usd,
        CASE WHEN NEW.status = 'error' OR NEW.retries > 0 THEN 1 ELSE 0 END
      WHERE NEW.timestamp_ms IS NOT NULL
      ON CONFLICT(hour_ms, source, model_id, role, quota_pool, project_path) DO UPDATE SET
        requests = usage_hourly_rollup.requests + 1,
        input_tokens = usage_hourly_rollup.input_tokens + excluded.input_tokens,
        cache_read_tokens = usage_hourly_rollup.cache_read_tokens + excluded.cache_read_tokens,
        output_tokens = usage_hourly_rollup.output_tokens + excluded.output_tokens,
        thinking_tokens = usage_hourly_rollup.thinking_tokens + excluded.thinking_tokens,
        tps_sum = usage_hourly_rollup.tps_sum + excluded.tps_sum,
        tps_count = usage_hourly_rollup.tps_count + excluded.tps_count,
        max_tps = CASE
          WHEN excluded.max_tps IS NULL THEN usage_hourly_rollup.max_tps
          WHEN usage_hourly_rollup.max_tps IS NULL OR excluded.max_tps > usage_hourly_rollup.max_tps THEN excluded.max_tps
          ELSE usage_hourly_rollup.max_tps
        END,
        cost_usd = usage_hourly_rollup.cost_usd + excluded.cost_usd,
        cache_savings_usd = usage_hourly_rollup.cache_savings_usd + excluded.cache_savings_usd,
        error_count = usage_hourly_rollup.error_count + excluded.error_count;
    END;

    CREATE TABLE IF NOT EXISTS translation_cache (
      cache_key TEXT PRIMARY KEY,
      text_hash TEXT NOT NULL,
      engine TEXT NOT NULL,
      model TEXT NOT NULL DEFAULT '',
      target_lang TEXT NOT NULL,
      category TEXT NOT NULL DEFAULT 'thinking',
      translated_text TEXT NOT NULL,
      updated_at_ms INTEGER NOT NULL,
      hit_count INTEGER NOT NULL DEFAULT 0
    );

    CREATE INDEX IF NOT EXISTS idx_trans_lookup
      ON translation_cache(text_hash, engine, model, target_lang, category);
    CREATE INDEX IF NOT EXISTS idx_trans_updated
      ON translation_cache(updated_at_ms);

    CREATE TABLE IF NOT EXISTS quota_samples (
      sample_id TEXT NOT NULL,
      reset_time_ms INTEGER NOT NULL,
      account_email TEXT NOT NULL DEFAULT '',
      bucket_id TEXT NOT NULL DEFAULT '',
      window_type TEXT NOT NULL DEFAULT 'weekly',
      remaining_fraction REAL,
      active INTEGER NOT NULL DEFAULT 1,
      observed_at_ms INTEGER NOT NULL,
      payload_json TEXT NOT NULL DEFAULT '{}',
      PRIMARY KEY (sample_id, reset_time_ms)
    );

    CREATE INDEX IF NOT EXISTS idx_quota_observed ON quota_samples(observed_at_ms);

    CREATE TABLE IF NOT EXISTS auto_allow_audit (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      dedup_key TEXT NOT NULL UNIQUE,
      conversation_id TEXT NOT NULL,
      step_identity TEXT NOT NULL,
      action_kind TEXT NOT NULL,
      summary TEXT NOT NULL DEFAULT '',
      scope TEXT NOT NULL DEFAULT 'session',
      turbo_only INTEGER NOT NULL DEFAULT 1,
      created_at_ms INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_audit_created ON auto_allow_audit(created_at_ms);

    CREATE TABLE IF NOT EXISTS kv_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at_ms INTEGER NOT NULL
    );

    PRAGMA user_version = ${METRICS_SCHEMA_VERSION};
  `);
}

function decodeStepRowForState(row, hasStepType, hasStatus, hasPayload) {
  let decodedMeta;
  try {
    decodedMeta = decodeStepMetadata(row.metadata);
  } catch {
    decodedMeta = {
      createdMs: null,
      viewableMs: null,
      finishedMs: null,
      completedMs: null,
      startedMs: null,
      toolCallId: '',
      metaFields: null
    };
  }
  const stepType = hasStepType ? row.step_type : null;
  const status = hasStatus ? row.status : null;
  const payload = hasPayload ? row.step_payload : null;

  let checkpointInfo = null;
  if (stepType === 23) {
    const cls = classifyCheckpoint(payload, { status, hasStatus, hasPayload });
    checkpointInfo = {
      idx: row.idx,
      status,
      isCompaction: cls.isCompaction,
      summaryTokens: cls.summaryTokens,
      metaFields: decodedMeta.metaFields,
      createdMs: decodedMeta.createdMs,
      finishedMs: decodedMeta.finishedMs,
      completedMs: decodedMeta.completedMs,
      startedMs: decodedMeta.startedMs
    };
  }

  let plannerToolCallIds = null;
  if (stepType === 15 && payload && payload.byteLength > 0) {
    plannerToolCallIds = decodePlannerToolCallIds(payload);
  }

  return {
    idx: row.idx,
    stepType,
    status,
    timing: {
      createdMs: decodedMeta.createdMs,
      viewableMs: decodedMeta.viewableMs,
      finishedMs: decodedMeta.finishedMs,
      completedMs: decodedMeta.completedMs,
      startedMs: decodedMeta.startedMs,
      toolCallId: decodedMeta.toolCallId
    },
    checkpointInfo,
    plannerToolCallIds
  };
}

function materializeConversationFromDecoded({
  conversationId,
  source,
  decodedSteps,
  generations,
  workspace,
  workspaceDetails,
  jsonlSteps,
  rates = BASELINE_RATES,
  pricingMode = 'standard'
}) {
  const times = new Map();
  const plannerToolCallIds = new Map();
  const coveredSteps = new Set();
  const coveredRequestIds = new Set();

  for (const g of generations) {
    for (const si of g.stepIndices || []) coveredSteps.add(si);
    if (g.requestId) coveredRequestIds.add(g.requestId);
  }

  const genModelsByStep = [];
  for (const g of generations) {
    const resolved = g.modelName || KNOWN_MODEL_ENUMS.get(g.modelEnum) || '';
    if (!resolved) continue;
    const maxStep = Array.isArray(g.stepIndices) && g.stepIndices.length ? Math.max(...g.stepIndices) : -1;
    genModelsByStep.push({ step: maxStep, genIndex: g.index, modelEnum: g.modelEnum || null, modelName: resolved });
  }

  const resolvePrecedingModel = (stepIdx, modelEnum) => {
    let best = null;
    let matchingEnum = null;
    const later = (a, b) => !b || a.step > b.step || (a.step === b.step && a.genIndex > b.genIndex);
    for (const item of genModelsByStep) {
      if (item.step < 0 || item.step >= stepIdx) continue;
      if (later(item, best)) best = item;
      if (modelEnum && item.modelEnum === modelEnum && later(item, matchingEnum)) matchingEnum = item;
    }
    return matchingEnum?.modelName || KNOWN_MODEL_ENUMS.get(modelEnum) || best?.modelName || '';
  };

  const checkpointSteps = [];
  const checkpointRequests = [];
  let latestCheckpoint = null;

  for (const s of decodedSteps) {
    times.set(s.idx, s.timing);
    if (s.plannerToolCallIds) plannerToolCallIds.set(s.idx, s.plannerToolCallIds);
    if (s.checkpointInfo) {
      const cp = s.checkpointInfo;
      if (cp.isCompaction) {
        checkpointSteps.push(cp.idx);
        if (cp.status == null || cp.status === 3) {
          latestCheckpoint = { stepIndex: cp.idx, summaryTokens: cp.summaryTokens };
        }
      }
      const cpReq = extractCheckpointRequest(cp, {
        isCompaction: cp.isCompaction,
        coveredSteps,
        coveredRequestIds,
        resolvePrecedingModel
      });
      if (cpReq) {
        if (cpReq.requestId) coveredRequestIds.add(cpReq.requestId);
        checkpointRequests.push(cpReq);
      }
    }
  }

  const activeJsonlSteps = resolveActiveTranscriptSteps(jsonlSteps || []);
  const turns = [];

  if (activeJsonlSteps.length > 0) {
    let turn = null;
    let selectedModel = '';
    for (let i = 0; i < activeJsonlSteps.length; i++) {
      const step = activeJsonlSteps[i];
      const timing = times.get(step.step_index);
      const createdMs = timing?.createdMs ?? (step.created_at ? Date.parse(step.created_at) : null);
      const completedMs = timing?.completedMs ?? timing?.finishedMs ?? null;

      if (step.type === 'USER_INPUT') {
        if (INTERRUPTED_STREAM_RE.test(step.content || '')) continue;
        const selected = (step.content || '').match(/changed setting `Model Selection` from .*? to ([^\r\n<>]+?)\.(?=\s|<|$)/);
        if (selected) selectedModel = selected[1].trim();
        const prompt = cleanUserPrompt(step.content);
        turn = {
          turnNumber: turns.length + 1,
          stepIndexStart: step.step_index,
          stepIndexEnd: step.step_index,
          prompt,
          promptTitle: (prompt.split('\n')[0] || '').slice(0, 90),
          startedAtMs: Number.isFinite(createdMs) ? createdMs : null,
          completedAtMs: null,
          durationMs: null,
          inputTokens: 0,
          cacheReadTokens: 0,
          outputTokens: 0,
          thinkingTokens: 0,
          stepCount: 1,
          toolCallCount: 0,
          toolCalls: [],
          assistantPreview: '',
          status: 'running',
          isCompactionTurn: false,
          modelName: selectedModel,
          tps: null,
          costUsd: null
        };
        turns.push(turn);
        continue;
      }

      if (!turn) continue;
      turn.stepCount++;
      if (Number.isInteger(step.step_index) && step.step_index > turn.stepIndexEnd) {
        turn.stepIndexEnd = step.step_index;
      }
      if (Number.isFinite(completedMs) && completedMs > (turn.completedAtMs || 0)) {
        turn.completedAtMs = completedMs;
      }

      if (step.type === 'PLANNER_RESPONSE') {
        turn.status = 'running';
        if (step.model) turn.modelName = step.model;
        turn.inputTokens += Number(step.input_tokens) || 0;
        turn.cacheReadTokens += Number(step.cache_read_tokens) || 0;
        turn.outputTokens += Number(step.output_tokens) || 0;
        if (step.content) turn.assistantPreview = String(step.content).slice(0, 240);
        const calls = Array.isArray(step.tool_calls) ? step.tool_calls : [];
        for (let c = 0; c < calls.length; c++) {
          turn.toolCallCount++;
          const resStep = activeJsonlSteps[i + 1 + c];
          const resIdx = resStep?.step_index ?? (step.step_index + 1 + c);
          const resTiming = times.get(resIdx);
          const start = resTiming?.startedMs ?? resTiming?.createdMs ?? null;
          const end = resTiming?.completedMs ?? resTiming?.finishedMs ?? null;
          if (Number.isFinite(end) && end > (turn.completedAtMs || 0)) {
            turn.completedAtMs = end;
          }
          turn.toolCalls.push({
            id: `step-${step.step_index}-tool-${c}`,
            stepIndex: step.step_index,
            callId: calls[c]?.id || plannerToolCallIds.get(step.step_index)?.[c] || '',
            ...classifyToolCall(calls[c]),
            startedAtMs: Number.isFinite(start) ? start : null,
            completedAtMs: Number.isFinite(end) ? end : null,
            durationMs: Number.isFinite(start) && Number.isFinite(end) && end >= start ? end - start : null
          });
        }
        if (!calls.length && step.content) {
          turn.status = 'complete';
        }
      } else if (step.type === 'ERROR_MESSAGE') {
        turn.status = 'error';
      }
    }
  } else if (decodedSteps.length > 0) {
    // Fallback turn grouping directly from DB steps when transcript.jsonl is absent (e.g. CLI or DB-only session)
    let turn = null;
    for (const s of decodedSteps) {
      const createdMs = s.timing.createdMs ?? s.timing.startedMs ?? null;
      const completedMs = s.timing.completedMs ?? s.timing.finishedMs ?? null;
      if (s.stepType === 14 || !turn) {
        turn = {
          turnNumber: turns.length + 1,
          stepIndexStart: s.idx,
          stepIndexEnd: s.idx,
          prompt: '',
          promptTitle: `Turn ${turns.length + 1}`,
          startedAtMs: Number.isFinite(createdMs) ? createdMs : null,
          completedAtMs: Number.isFinite(completedMs) ? completedMs : null,
          durationMs: null,
          inputTokens: 0,
          cacheReadTokens: 0,
          outputTokens: 0,
          thinkingTokens: 0,
          stepCount: 1,
          toolCallCount: 0,
          toolCalls: [],
          assistantPreview: '',
          status: 'complete',
          isCompactionTurn: false,
          modelName: '',
          tps: null,
          costUsd: null
        };
        turns.push(turn);
      } else {
        turn.stepCount++;
        if (s.idx > turn.stepIndexEnd) turn.stepIndexEnd = s.idx;
        if (Number.isFinite(completedMs) && completedMs > (turn.completedAtMs || 0)) {
          turn.completedAtMs = completedMs;
        }
        if (s.plannerToolCallIds?.length) {
          turn.toolCallCount += s.plannerToolCallIds.length;
        }
      }
    }
  }

  function findOwnerTurnIdx(stepIdx) {
    if (!Number.isInteger(stepIdx) || !turns.length) return -1;
    let lo = 0;
    let hi = turns.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (turns[mid].stepIndexEnd < stepIdx) lo = mid + 1;
      else hi = mid;
    }
    return turns[lo] && turns[lo].stepIndexStart <= stepIdx ? lo : -1;
  }

  const generationsByTurn = new Map();
  const generationOwnerStart = new Map();
  for (const g of generations) {
    let owner = -1;
    for (const idx of g.stepIndices || []) {
      const cand = findOwnerTurnIdx(idx);
      if (cand >= 0 && (owner < 0 || cand < owner)) owner = cand;
    }
    if (owner >= 0) {
      const t = turns[owner];
      generationOwnerStart.set(g, t.stepIndexStart);
      let list = generationsByTurn.get(t);
      if (!list) {
        list = [];
        generationsByTurn.set(t, list);
      }
      list.push(g);
    }
  }

  const checkpointsByTurn = new Map();
  for (const cp of checkpointRequests) {
    const owner = findOwnerTurnIdx(cp.stepIndex);
    if (owner >= 0) {
      const t = turns[owner];
      if (!generationsByTurn.has(t)) {
        let list = checkpointsByTurn.get(t);
        if (!list) {
          list = [];
          checkpointsByTurn.set(t, list);
        }
        list.push(cp);
      }
    }
  }

  const validGenerations = generations.filter(
    g => g.modelName || g.error || g.outputTokens > 0 || g.inputTokens > 0 || g.cacheReadTokens > 0
  );
  const knownExecutionEnum = validGenerations.find(g => g.executionModelEnum)?.executionModelEnum || null;
  const projectName = workspace?.name || '';
  const projectPath = workspace?.path || '';
  const pricingOpts = { pricingMode };

  const generationSpeeds = new Map();
  const usageEvents = [];

  for (const g of validGenerations) {
    const stepTimings = (g.stepIndices || []).map(idx => times.get(idx)).filter(Boolean);
    const createdList = stepTimings.map(t => t.createdMs).filter(Number.isFinite);
    const timestampMs = createdList.length ? Math.min(...createdList) : null;
    const role = g.role || (knownExecutionEnum && g.modelEnum ? (g.modelEnum === knownExecutionEnum ? 'execution' : 'planner') : '');
    const singleTiming = g.stepIndices.length === 1 && (g.ttftMs == null || g.streamingMs == null) ? stepTimings[0] : null;
    const elapsedPos = (a, b) => (Number.isFinite(a) && Number.isFinite(b) && b > a ? b - a : null);
    const start = singleTiming?.createdMs ?? singleTiming?.startedMs;
    const end = singleTiming?.finishedMs ?? singleTiming?.completedMs;
    const ttftMs = g.ttftMs ?? elapsedPos(start, singleTiming?.viewableMs);
    const streamingMs = g.streamingMs ?? elapsedPos(singleTiming?.viewableMs, end);
    const stepDurationMs = elapsedPos(start, end);
    const speed = resolveRequestSpeed({
      outputTokens: g.outputTokens,
      ttftMs,
      streamingMs,
      durationMs: stepDurationMs
    });
    generationSpeeds.set(g, { ...speed, ttftMs, streamingMs });

    const stepIndex = (g.stepIndices || []).reduce(
      (min, idx) => (Number.isInteger(idx) && (min === null || idx < min) ? idx : min),
      null
    );
    const eventId = g.requestId || `${conversationId}:${g.executionId || 'exec'}:${g.index}:${timestampMs || 0}:${g.modelName}`;
    const reqObj = {
      eventId,
      requestId: g.requestId || '',
      conversationId,
      source,
      stepIndex,
      turnStepIndexStart: generationOwnerStart.get(g) ?? null,
      timestampMs,
      dayKey: formatDayKey(timestampMs),
      projectName,
      projectPath,
      model: g.modelName,
      modelId: modelIdentity(g.modelName).id || g.modelName,
      responseModel: g.responseModel || '',
      modelEnum: g.modelEnum && AMBIGUOUS_DISPLAY_MODEL_ENUMS.has(g.modelEnum) ? g.modelEnum : g.modelEnum,
      role,
      kind: 'generation',
      quotaPool: quotaPoolForModel(g.modelName, true),
      inputTokens: g.inputTokens || 0,
      cacheReadTokens: g.cacheReadTokens || 0,
      outputTokens: g.outputTokens || 0,
      thinkingTokens: g.thinkingTokens || 0,
      responseTokens: g.responseTokens || 0,
      ttftMs,
      streamingMs,
      durationMs: speed.durationMs,
      tps: speed.tps,
      tpsMode: speed.tpsMode,
      status: g.error ? 'error' : (g.outputTokens > 0 ? 'success' : 'recorded'),
      error: g.error || '',
      retries: g.retries || 0,
      retryErrors: g.retryErrors || []
    };
    reqObj.costUsd = estimateCost(reqObj, rates, pricingOpts) ?? 0;
    reqObj.cacheSavingsUsd = estimateSingleCacheSavingsUsd(reqObj, rates, pricingOpts);
    reqObj.semanticKey = computeEventSemanticKey(reqObj);
    usageEvents.push(reqObj);
  }

  for (const cp of checkpointRequests) {
    const isCompaction = cp.isCompaction !== false;
    const speed = resolveRequestSpeed({
      outputTokens: cp.outputTokens,
      ttftMs: null,
      streamingMs: null,
      durationMs: cp.durationMs
    });
    const eventId = cp.requestId || `checkpoint:${conversationId}:${cp.stepIndex}:${cp.timestampMs || 0}`;
    const reqObj = {
      eventId,
      requestId: cp.requestId || '',
      conversationId,
      source,
      stepIndex: cp.stepIndex,
      turnStepIndexStart: null,
      timestampMs: cp.timestampMs ?? null,
      dayKey: formatDayKey(cp.timestampMs),
      projectName,
      projectPath,
      model: cp.modelName || '',
      modelId: modelIdentity(cp.modelName || '').id || cp.modelName || 'checkpoint',
      responseModel: '',
      modelEnum: cp.modelEnum || null,
      role: isCompaction ? 'compaction' : 'checkpoint',
      kind: isCompaction ? 'compaction' : 'checkpoint',
      quotaPool: quotaPoolForModel(cp.modelName || '', true),
      inputTokens: cp.inputTokens || 0,
      cacheReadTokens: cp.cacheReadTokens || 0,
      outputTokens: cp.outputTokens || 0,
      thinkingTokens: cp.thinkingTokens || 0,
      responseTokens: cp.responseTokens || 0,
      ttftMs: null,
      streamingMs: null,
      durationMs: speed.durationMs,
      tps: speed.tps,
      tpsMode: speed.tpsMode,
      status: cp.outputTokens > 0 ? 'success' : 'recorded',
      error: '',
      retries: 0,
      retryErrors: []
    };
    reqObj.costUsd = estimateCost(reqObj, rates, pricingOpts) ?? 0;
    reqObj.cacheSavingsUsd = estimateSingleCacheSavingsUsd(reqObj, rates, pricingOpts);
    reqObj.semanticKey = computeEventSemanticKey(reqObj);
    usageEvents.push(reqObj);
  }

  usageEvents.sort((a, b) => (a.timestampMs || 0) - (b.timestampMs || 0) || (a.stepIndex ?? 0) - (b.stepIndex ?? 0));

  for (let i = 0; i < turns.length; i++) {
    const t = turns[i];
    const turnGens = generationsByTurn.get(t) || [];
    const turnCps = checkpointsByTurn.get(t) || [];
    const isCompact = turnCps.length > 0 && turnGens.length === 0;
    const usageList = isCompact ? turnCps : turnGens;

    if (usageList.length > 0) {
      let inTok = 0;
      let cacheTok = 0;
      let outTok = 0;
      let thinkTok = 0;
      for (const u of usageList) {
        inTok += Number(u.inputTokens) || 0;
        cacheTok += Number(u.cacheReadTokens) || 0;
        outTok += Number(u.outputTokens) || 0;
        thinkTok += Number(u.thinkingTokens) || 0;
      }
      if (inTok + cacheTok + outTok > 0 || !isCompact) {
        t.inputTokens = inTok;
        t.cacheReadTokens = cacheTok;
        t.outputTokens = outTok;
        t.thinkingTokens = thinkTok;
      }
      const lastModel = usageList.map(u => u.modelName).filter(Boolean).at(-1);
      if (lastModel) t.modelName = lastModel;
    }

    let sumOut = 0;
    let sumDur = 0;
    for (const g of turnGens) {
      const dur = generationSpeeds.get(g)?.tpsDurationMs;
      if (g.outputTokens > 0 && dur > 0) {
        sumOut += g.outputTokens;
        sumDur += dur;
      }
    }
    t.tps = sumDur > 0 ? Number((sumOut * 1000 / sumDur).toFixed(1)) : null;

    if (isCompact) {
      t.isCompactionTurn = true;
      for (const cp of turnCps) {
        const end = times.get(cp.stepIndex)?.completedMs ?? times.get(cp.stepIndex)?.finishedMs;
        if (Number.isFinite(end) && end > (t.completedAtMs || 0)) t.completedAtMs = end;
      }
      if (t.status === 'running' && t.completedAtMs != null) t.status = 'complete';
    }

    if (i < turns.length - 1 && t.status === 'running') t.status = 'stopped';
    if (Number.isFinite(t.startedAtMs) && Number.isFinite(t.completedAtMs) && t.completedAtMs >= t.startedAtMs) {
      t.durationMs = Math.round(t.completedAtMs - t.startedAtMs);
    }

    const turnEvents = usageEvents.filter(e =>
      isCompact
        ? (e.kind !== 'generation' && e.stepIndex >= t.stepIndexStart && e.stepIndex <= t.stepIndexEnd)
        : (e.kind === 'generation' && e.turnStepIndexStart === t.stepIndexStart)
    );
    t.costUsd = turnEvents.length ? estimateRequestsCost(turnEvents, rates, pricingOpts) : null;
    t.shortModel = t.modelName ? shortModelName(t.modelName) : '';
  }

  let totalInput = 0;
  let totalCache = 0;
  let totalOutput = 0;
  let totalThinking = 0;
  let errorCount = 0;
  for (const e of usageEvents) {
    totalInput += e.inputTokens;
    totalCache += e.cacheReadTokens;
    totalOutput += e.outputTokens;
    totalThinking += e.thinkingTokens;
    if (e.status === 'error' || e.retries > 0) errorCount++;
  }

  const latestContextGen = [...validGenerations].reverse().find(g => g.context?.maxTokens > 0) || validGenerations.at(-1) || null;
  const contextUsedTokens = latestContextGen?.context?.usedTokens
    ?? ((latestContextGen?.inputTokens || 0) + (latestContextGen?.cacheReadTokens || 0))
    ?? 0;
  const contextMaxTokens = latestContextGen?.context?.maxTokens ?? 0;
  const modelName = latestContextGen?.modelName || turns.at(-1)?.modelName || '';
  const totalCostUsd = estimateRequestsCost(usageEvents, rates, pricingOpts);
  const totalCacheSavingsUsd = estimateCacheSavingsUsd(usageEvents, rates, pricingOpts);

  return {
    projectName,
    projectPath,
    workspace,
    workspaceDetails,
    modelName,
    contextUsedTokens,
    contextMaxTokens,
    contextCategories: latestContextGen?.context?.categories || [],
    latestCheckpoint,
    checkpointSteps,
    inputTokens: totalInput,
    cacheReadTokens: totalCache,
    outputTokens: totalOutput,
    thinkingTokens: totalThinking,
    costUsd: totalCostUsd,
    cacheSavingsUsd: totalCacheSavingsUsd,
    turnCount: turns.length,
    requestCount: usageEvents.length,
    errorCount,
    turns,
    usageEvents,
    activeJsonlSteps
  };
}

export function createHyperDbEngine({
  dataDir,
  appDataDir,
  cliDataDir,
  env = process.env,
  home = homedir(),
  pricingMode = 'standard',
  includeCliUsage = true,
  maxJsonlCacheBytes = MAX_JSONL_CACHE_BYTES,
  runMaintenanceOnBoot = true,
  now = Date.now
} = {}) {
  const effectiveMaxJsonlCacheBytes = Number.isFinite(maxJsonlCacheBytes) && maxJsonlCacheBytes >= 4096
    ? Math.trunc(maxJsonlCacheBytes)
    : MAX_JSONL_CACHE_BYTES;
  const resolvedAppDir = appDataDir ? resolve(appDataDir) : resolveAppDataDir({ env, home });
  const resolvedDataDir = resolveHyperDataDir({ dataDir, env, home });
  mkdirSync(resolvedDataDir, { recursive: true });
  const metricsDbPath = join(resolvedDataDir, 'metrics.db');

  const metricsDb = new DatabaseSync(metricsDbPath);
  for (let attempt = 0; ; attempt += 1) {
    try {
      initMetricsSchema(metricsDb);
      break;
    } catch (err) {
      if (attempt >= 8 || !isTransientBusyError(err)) {
        try { metricsDb.close(); } catch {}
        throw err;
      }
      sleepSyncMs(120 * (attempt + 1));
    }
  }

  let currentPricingMode = pricingMode === 'promo' ? 'promo' : 'standard';
  let currentIncludeCli = includeCliUsage !== false;
  let closed = false;

  // Hot in-memory state per (source, conversation) bounded to MAX_HOT_CONVERSATIONS
  const convMemState = new Map();
  // Async JSONL tail reader state per file path bounded to MAX_HOT_JSONL_SESSIONS & MAX_JSONL_CACHE_BYTES
  const jsonlReaderState = new Map();
  let jsonlCacheTotalBytes = 0;
  // Coalesced in-flight indexing & JSONL tail-read promises
  const inflightIndexOps = new Map();
  const inflightJsonlReads = new Map();
  // Retry timers for transient SQLITE_BUSY / drift on active host WALs
  const pendingRetries = new Map();

  function extractCompactProgressSummary(rawRecords) {
    const activeSteps = resolveActiveTranscriptSteps(Array.isArray(rawRecords) ? rawRecords : []);
    const focusEntries = [];
    let nativeStepTasks = [];
    let nativeStepTs = 0;

    for (const step of activeSteps) {
      if (step?.type !== 'PLANNER_RESPONSE' || !Array.isArray(step.tool_calls)) continue;
      for (const call of step.tool_calls) {
        const name = String(call?.name || '').replace(/^[^:]+:/, '');
        if (name === 'update_focus' && typeof call?.args?.focus === 'string' && call.args.focus.trim()) {
          focusEntries.push({
            stepIndex: Number.isInteger(step.step_index) ? step.step_index : -1,
            focus: call.args.focus.trim()
          });
        } else if (name === 'update_steps') {
          const rawSteps = typeof call?.args?.steps === 'string'
            ? (() => { try { return JSON.parse(call.args.steps); } catch { return null; } })()
            : call?.args?.steps;
          if (Array.isArray(rawSteps) && rawSteps.length > 0) {
            nativeStepTasks = rawSteps
              .filter(it => it && typeof it.title === 'string' && it.title.trim())
              .map(it => ({
                title: it.title.trim(),
                status: it.status === 'done'
                  ? 'complete'
                  : (it.status === 'in_progress' || it.status === 'running' ? 'in_progress' : 'pending')
              }));
            nativeStepTs = step.created_at ? (Date.parse(step.created_at) || 0) : 0;
          }
        }
      }
    }

    return {
      focusEntries: focusEntries.slice(-16),
      nativeStepTasks,
      nativeStepTs
    };
  }

  function setJsonlCacheEntry(filePath, entry) {
    const existing = jsonlReaderState.get(filePath);
    if (existing) {
      jsonlCacheTotalBytes = Math.max(0, jsonlCacheTotalBytes - (existing.approxBytes || 0));
      jsonlReaderState.delete(filePath);
    }

    const rawApproxBytes = Math.max(
      Number(entry.size) || 0,
      (Array.isArray(entry.allVisibleRecords) ? entry.allVisibleRecords.length : 0) * 280
    );

    let record;
    if (rawApproxBytes > effectiveMaxJsonlCacheBytes) {
      // Hard ceiling: a single oversized conversation JSONL (> 16 MiB) MUST NOT retain raw parsed lines in RAM!
      // Retain only its compact progress summary (`focusEntries`, `tasks`, `offset`, `hashes`).
      const compactProgress = extractCompactProgressSummary(entry.allVisibleRecords);
      const compactBytes = Math.min(effectiveMaxJsonlCacheBytes, 2048);
      record = {
        ...entry,
        compactOnly: true,
        compactProgress,
        committedRecords: null,
        allVisibleRecords: null,
        approxBytes: compactBytes
      };
    } else {
      record = {
        ...entry,
        compactOnly: false,
        compactProgress: null,
        approxBytes: rawApproxBytes
      };
    }

    while (
      jsonlReaderState.size >= MAX_HOT_JSONL_SESSIONS ||
      (jsonlReaderState.size > 0 && jsonlCacheTotalBytes + record.approxBytes > effectiveMaxJsonlCacheBytes)
    ) {
      const oldestKey = jsonlReaderState.keys().next().value;
      const oldest = jsonlReaderState.get(oldestKey);
      jsonlCacheTotalBytes = Math.max(0, jsonlCacheTotalBytes - (oldest?.approxBytes || 0));
      jsonlReaderState.delete(oldestKey);
    }

    jsonlReaderState.set(filePath, record);
    jsonlCacheTotalBytes += record.approxBytes;
  }

  function touchJsonlCacheEntry(filePath, existing) {
    jsonlReaderState.delete(filePath);
    jsonlReaderState.set(filePath, existing);
  }

  function dropJsonlCacheEntry(filePath) {
    const existing = jsonlReaderState.get(filePath);
    if (existing) {
      jsonlCacheTotalBytes = Math.max(0, jsonlCacheTotalBytes - (existing.approxBytes || 0));
      jsonlReaderState.delete(filePath);
    }
  }

  const stmts = {
    getConvBySource: metricsDb.prepare('SELECT * FROM conversations WHERE source = ? AND conversation_id = ?'),
    getConvPreferred: metricsDb.prepare(`
      SELECT * FROM conversations
      WHERE conversation_id = ?
      ORDER BY CASE WHEN source = 'app' THEN 0 ELSE 1 END, updated_at_ms DESC
      LIMIT 1
    `),
    getTurns: metricsDb.prepare(`
      SELECT turn_json FROM conversation_turns
      WHERE source = ? AND conversation_id = ?
      ORDER BY turn_number ASC
    `),
    getRecentConvEvents: metricsDb.prepare(`
      SELECT * FROM usage_events
      WHERE conversation_id = ? AND (? = '' OR source = ? OR source = 'app')
      ORDER BY COALESCE(timestamp_ms, 0) DESC, COALESCE(step_index, -1) DESC
      LIMIT ?
    `),
    deleteConvTurns: metricsDb.prepare('DELETE FROM conversation_turns WHERE source = ? AND conversation_id = ?'),
    deleteConvEvents: metricsDb.prepare('DELETE FROM usage_events WHERE conversation_id = ? AND source = ?'),
    upsertConv: metricsDb.prepare(`
      INSERT OR REPLACE INTO conversations (
        source, conversation_id, db_path, dev_ino,
        db_size, db_mtime_ms, wal_size, wal_mtime_ms,
        step_count, max_step_idx, prefix_anchor_hash, gen_meta_sig,
        jsonl_dev_ino, jsonl_size, jsonl_offset, jsonl_prefix_hash,
        project_name, project_path, model_name,
        context_used_tokens, context_max_tokens, latest_checkpoint_idx, latest_checkpoint_tokens,
        input_tokens, cache_read_tokens, output_tokens, thinking_tokens,
        cost_usd, cache_savings_usd, turn_count, request_count, error_count,
        updated_at_ms, summary_json
      ) VALUES (
        ?, ?, ?, ?,
        ?, ?, ?, ?,
        ?, ?, ?, ?,
        ?, ?, ?, ?,
        ?, ?, ?,
        ?, ?, ?, ?,
        ?, ?, ?, ?,
        ?, ?, ?, ?, ?,
        ?, ?
      )
    `),
    insertTurn: metricsDb.prepare(`
      INSERT OR REPLACE INTO conversation_turns (
        source, conversation_id, turn_number, step_index_start, step_index_end,
        prompt_title, model_name, status, is_compaction,
        started_at_ms, completed_at_ms, duration_ms,
        input_tokens, cache_read_tokens, output_tokens, thinking_tokens,
        tps, tool_call_count, cost_usd, turn_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `),
    upsertUsageEvent: metricsDb.prepare(`
      INSERT INTO usage_events (
        event_id, semantic_key, conversation_id, source,
        step_index, turn_step_start, timestamp_ms, day_key,
        project_name, project_path, model, model_id, response_model, model_enum,
        role, kind, quota_pool, account_email,
        input_tokens, cache_read_tokens, output_tokens, thinking_tokens, response_tokens,
        ttft_ms, streaming_ms, duration_ms, tps, tps_mode,
        cost_usd, cache_savings_usd, status, error, retries, retry_errors_json
      ) VALUES (
        ?, ?, ?, ?,
        ?, ?, ?, ?,
        ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?,
        ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?, ?
      )
      ON CONFLICT(semantic_key) DO UPDATE SET
        event_id = excluded.event_id,
        source = CASE WHEN usage_events.source = 'app' OR excluded.source = 'app' THEN 'app' ELSE excluded.source END,
        conversation_id = CASE
          WHEN usage_events.source = 'app' AND excluded.source != 'app' THEN usage_events.conversation_id
          ELSE excluded.conversation_id
        END,
        timestamp_ms = COALESCE(excluded.timestamp_ms, usage_events.timestamp_ms),
        day_key = CASE WHEN excluded.day_key != '' THEN excluded.day_key ELSE usage_events.day_key END,
        model = CASE WHEN excluded.model != '' THEN excluded.model ELSE usage_events.model END,
        model_id = CASE WHEN excluded.model_id != '' THEN excluded.model_id ELSE usage_events.model_id END,
        response_model = CASE WHEN excluded.response_model != '' THEN excluded.response_model ELSE usage_events.response_model END,
        role = CASE WHEN excluded.role != '' THEN excluded.role ELSE usage_events.role END,
        input_tokens = excluded.input_tokens,
        cache_read_tokens = excluded.cache_read_tokens,
        output_tokens = excluded.output_tokens,
        thinking_tokens = excluded.thinking_tokens,
        response_tokens = excluded.response_tokens,
        ttft_ms = excluded.ttft_ms,
        streaming_ms = excluded.streaming_ms,
        duration_ms = excluded.duration_ms,
        tps = excluded.tps,
        tps_mode = excluded.tps_mode,
        cost_usd = excluded.cost_usd,
        cache_savings_usd = excluded.cache_savings_usd,
        status = excluded.status,
        error = excluded.error,
        retries = excluded.retries,
        retry_errors_json = excluded.retry_errors_json
      WHERE usage_events.source != 'app' OR excluded.source = 'app'
    `),
    upsertTranslation: metricsDb.prepare(`
      INSERT INTO translation_cache (
        cache_key, text_hash, engine, model, target_lang, category, translated_text, updated_at_ms, hit_count
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)
      ON CONFLICT(cache_key) DO UPDATE SET
        translated_text = excluded.translated_text,
        updated_at_ms = excluded.updated_at_ms
    `),
    lookupTranslationByTuple: metricsDb.prepare(`
      SELECT cache_key, translated_text, updated_at_ms
      FROM translation_cache
      WHERE text_hash = ? AND engine = ? AND model = ? AND target_lang = ? AND category = ?
      ORDER BY updated_at_ms DESC
      LIMIT 1
    `),
    lookupTranslationByKey: metricsDb.prepare(`
      SELECT cache_key, translated_text, updated_at_ms
      FROM translation_cache
      WHERE cache_key = ?
      LIMIT 1
    `),
    getQuotaSamples: metricsDb.prepare(`
      SELECT sample_id, reset_time_ms, account_email, bucket_id, window_type, remaining_fraction, active, observed_at_ms, payload_json
      FROM quota_samples
      ORDER BY observed_at_ms DESC
      LIMIT 256
    `),
    upsertQuotaSample: metricsDb.prepare(`
      INSERT INTO quota_samples (
        sample_id, reset_time_ms, account_email, bucket_id, window_type, remaining_fraction, active, observed_at_ms, payload_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(sample_id, reset_time_ms) DO UPDATE SET
        remaining_fraction = COALESCE(excluded.remaining_fraction, quota_samples.remaining_fraction),
        active = excluded.active,
        observed_at_ms = excluded.observed_at_ms,
        payload_json = excluded.payload_json
    `),
    insertAudit: metricsDb.prepare(`
      INSERT OR IGNORE INTO auto_allow_audit (
        dedup_key, conversation_id, step_identity, action_kind, summary, scope, turbo_only, created_at_ms
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `),
    listAudits: metricsDb.prepare(`
      SELECT dedup_key, conversation_id, step_identity, action_kind, summary, scope, turbo_only, created_at_ms
      FROM auto_allow_audit
      ORDER BY id DESC
      LIMIT ?
    `),
    getMeta: metricsDb.prepare('SELECT value, updated_at_ms FROM kv_meta WHERE key = ?'),
    setMeta: metricsDb.prepare('INSERT OR REPLACE INTO kv_meta (key, value, updated_at_ms) VALUES (?, ?, ?)')
  };

  function runStartupMaintenance() {
    const nowMs = Number(now()) || Date.now();
    const cutoffMs = nowMs - RETENTION_DAYS_MS;

    let totalChanges = 0;
    metricsDb.exec('BEGIN IMMEDIATE');
    try {
      totalChanges += metricsDb
        .prepare('DELETE FROM usage_events WHERE timestamp_ms IS NOT NULL AND timestamp_ms > 0 AND timestamp_ms < ?')
        .run(cutoffMs).changes;

      const usageCount = metricsDb.prepare('SELECT COUNT(*) AS cnt FROM usage_events').get().cnt;
      if (usageCount > LRU_MAX_USAGE_ROWS) {
        totalChanges += metricsDb.prepare(`
          DELETE FROM usage_events
          WHERE event_id IN (
            SELECT event_id FROM usage_events
            ORDER BY COALESCE(timestamp_ms, 0) ASC
            LIMIT ?
          )
        `).run(usageCount - LRU_MAX_USAGE_ROWS).changes;
      }

      totalChanges += metricsDb
        .prepare('DELETE FROM translation_cache WHERE updated_at_ms < ?')
        .run(cutoffMs).changes;

      const transCount = metricsDb.prepare('SELECT COUNT(*) AS cnt FROM translation_cache').get().cnt;
      if (transCount > LRU_MAX_AUX_ROWS) {
        totalChanges += metricsDb.prepare(`
          DELETE FROM translation_cache
          WHERE cache_key IN (
            SELECT cache_key FROM translation_cache
            ORDER BY updated_at_ms ASC
            LIMIT ?
          )
        `).run(transCount - LRU_MAX_AUX_ROWS).changes;
      }

      totalChanges += metricsDb
        .prepare('DELETE FROM quota_samples WHERE observed_at_ms < ?')
        .run(cutoffMs).changes;

      const quotaCount = metricsDb.prepare('SELECT COUNT(*) AS cnt FROM quota_samples').get().cnt;
      if (quotaCount > LRU_MAX_AUX_ROWS) {
        totalChanges += metricsDb.prepare(`
          DELETE FROM quota_samples
          WHERE rowid IN (
            SELECT rowid FROM quota_samples
            ORDER BY observed_at_ms ASC
            LIMIT ?
          )
        `).run(quotaCount - LRU_MAX_AUX_ROWS).changes;
      }

      totalChanges += metricsDb
        .prepare('DELETE FROM auto_allow_audit WHERE created_at_ms < ?')
        .run(cutoffMs).changes;

      const auditCount = metricsDb.prepare('SELECT COUNT(*) AS cnt FROM auto_allow_audit').get().cnt;
      if (auditCount > LRU_MAX_AUX_ROWS) {
        totalChanges += metricsDb.prepare(`
          DELETE FROM auto_allow_audit
          WHERE id IN (
            SELECT id FROM auto_allow_audit
            ORDER BY created_at_ms ASC
            LIMIT ?
          )
        `).run(auditCount - LRU_MAX_AUX_ROWS).changes;
      }

      metricsDb.exec('COMMIT');
    } catch (err) {
      try { metricsDb.exec('ROLLBACK'); } catch {}
      throw err;
    }

    let checkpointResult = null;
    try {
      checkpointResult = metricsDb.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get();
    } catch {}

    return { ok: true, prunedRows: totalChanges, checkpointResult };
  }

  if (runMaintenanceOnBoot) {
    runStartupMaintenance();
  }

  /**
   * Async byte-offset tail reader for `transcript.jsonl`.
   * Tracks `dev:ino`, `size`, head 4 KiB hash AND pre-offset 4 KiB window hash,
   * handles truncation, inode swap, mid/tail same-size rewrites, transient OS locks,
   * and split multibyte UTF-8 trailing bytes cleanly with a 16-session / 16 MiB LRU cap.
   */
  async function readTranscriptTailAsync(jsonlPath) {
    if (!jsonlPath) {
      return {
        exists: false,
        transientBusy: false,
        rebuilt: false,
        changed: false,
        devIno: '',
        size: 0,
        stableOffset: 0,
        prefixHash: '',
        records: [],
        appendedRecords: []
      };
    }

    if (inflightJsonlReads.has(jsonlPath)) {
      return await inflightJsonlReads.get(jsonlPath);
    }

    const op = (async () => {
      // Fast statSync short-circuit before opening an async file handle when unchanged
      let quickStat = null;
      try {
        quickStat = statSync(jsonlPath, { bigint: true });
      } catch (err) {
        if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
          dropJsonlCacheEntry(jsonlPath);
          return {
            exists: false,
            transientBusy: false,
            rebuilt: false,
            changed: false,
            devIno: '',
            size: 0,
            stableOffset: 0,
            prefixHash: '',
            records: [],
            appendedRecords: []
          };
        }
        // Transient lock (EBUSY/EPERM/EACCES): NEVER delete cached reader state or pretend file disappeared!
        return {
          exists: false,
          transientBusy: true,
          transientError: err,
          rebuilt: false,
          changed: false,
          devIno: '',
          size: 0,
          stableOffset: 0,
          prefixHash: '',
          records: [],
          appendedRecords: []
        };
      }

      if (!quickStat.isFile()) {
        dropJsonlCacheEntry(jsonlPath);
        return {
          exists: false,
          transientBusy: false,
          rebuilt: false,
          changed: false,
          devIno: '',
          size: 0,
          stableOffset: 0,
          prefixHash: '',
          records: [],
          appendedRecords: []
        };
      }

      const quickDevIno = `${quickStat.dev}:${quickStat.ino}`;
      const quickSize = Number(quickStat.size);
      const prevQuick = jsonlReaderState.get(jsonlPath);
      if (
        prevQuick &&
        prevQuick.devIno === quickDevIno &&
        prevQuick.size === quickSize &&
        prevQuick.mtimeNs === quickStat.mtimeNs
      ) {
        touchJsonlCacheEntry(jsonlPath, prevQuick);
        return {
          exists: true,
          transientBusy: false,
          rebuilt: false,
          changed: false,
          devIno: quickDevIno,
          size: quickSize,
          stableOffset: prevQuick.stableOffset,
          prefixHash: prevQuick.prefixHash,
          compactOnly: Boolean(prevQuick.compactOnly),
          compactProgress: prevQuick.compactProgress || null,
          records: prevQuick.allVisibleRecords || [],
          appendedRecords: []
        };
      }

      let fh;
      try {
        fh = await fsp.open(jsonlPath, 'r');
        const st = await fh.stat({ bigint: true });
        if (!st.isFile()) {
          dropJsonlCacheEntry(jsonlPath);
          return {
            exists: false,
            transientBusy: false,
            rebuilt: false,
            changed: false,
            devIno: '',
            size: 0,
            stableOffset: 0,
            prefixHash: '',
            records: [],
            appendedRecords: []
          };
        }

        const devIno = `${st.dev}:${st.ino}`;
        const size = Number(st.size);
        const mtimeNs = st.mtimeNs;
        const prev = jsonlReaderState.get(jsonlPath);

        if (prev && prev.devIno === devIno && prev.size === size && prev.mtimeNs === mtimeNs) {
          touchJsonlCacheEntry(jsonlPath, prev);
          return {
            exists: true,
            transientBusy: false,
            rebuilt: false,
            changed: false,
            devIno,
            size,
            stableOffset: prev.stableOffset,
            prefixHash: prev.prefixHash,
            compactOnly: Boolean(prev.compactOnly),
            compactProgress: prev.compactProgress || null,
            records: prev.allVisibleRecords || [],
            appendedRecords: []
          };
        }

        // Strict append check:
        // 1. If mtimeNs changed while size stayed identical and there were no pending partial bytes (`stableOffset === size`),
        //    the file was rewritten in-place -> MUST rebuild (`canAppend = false`).
        // 2. If `prev.compactOnly` evicted raw `committedRecords` to honor the hard 16 MiB cap, re-stream full file on growth.
        // 3. Verify BOTH head 4 KiB hash `[0 .. headLen)` AND pre-offset 4 KiB window hash `[max(0, stableOffset-4096) .. stableOffset)`.
        let canAppend = false;
        const sameSizeRewrite = Boolean(prev && size === prev.size && prev.stableOffset === prev.size && mtimeNs !== prev.mtimeNs);
        if (
          prev &&
          !prev.compactOnly &&
          Array.isArray(prev.committedRecords) &&
          !sameSizeRewrite &&
          prev.devIno === devIno &&
          size >= prev.stableOffset &&
          prev.stableOffset > 0
        ) {
          let headOk = false;
          if (prev.headLen > 0) {
            const headBuf = Buffer.allocUnsafe(prev.headLen);
            const { bytesRead } = await fh.read(headBuf, 0, prev.headLen, 0);
            const curHeadHash = createHash('sha256').update(headBuf.subarray(0, bytesRead)).digest('hex');
            headOk = bytesRead === prev.headLen && curHeadHash === prev.headHash;
          }
          let preWindowOk = headOk;
          if (headOk && prev.preLen > 0) {
            if (prev.preStart === 0 && prev.preLen === prev.headLen) {
              preWindowOk = true;
            } else {
              const preBuf = Buffer.allocUnsafe(prev.preLen);
              const { bytesRead } = await fh.read(preBuf, 0, prev.preLen, prev.preStart);
              const curPreHash = createHash('sha256').update(preBuf.subarray(0, bytesRead)).digest('hex');
              preWindowOk = bytesRead === prev.preLen && curPreHash === prev.preHash;
            }
          }
          canAppend = headOk && preWindowOk;
        }

        const readStart = canAppend ? prev.stableOffset : 0;
        const deltaBytes = size - readStart;
        const deltaBuf = deltaBytes > 0 ? Buffer.allocUnsafe(deltaBytes) : Buffer.alloc(0);
        let totalRead = 0;
        while (totalRead < deltaBytes) {
          const { bytesRead } = await fh.read(deltaBuf, totalRead, deltaBytes - totalRead, readStart + totalRead);
          if (bytesRead <= 0) break;
          totalRead += bytesRead;
        }
        const validBuf = deltaBuf.subarray(0, totalRead);
        const lastNewline = validBuf.lastIndexOf(0x0a);

        const committedRecords = canAppend ? prev.committedRecords.slice() : [];
        const appendedRecords = [];
        let nextStableOffset = readStart;

        if (lastNewline >= 0) {
          const completeSlice = validBuf.subarray(0, lastNewline + 1);
          const text = completeSlice.toString('utf8');
          for (const rawLine of text.split('\n')) {
            const trimmed = rawLine.trim();
            if (!trimmed) continue;
            try {
              const parsed = JSON.parse(trimmed);
              if (parsed && typeof parsed === 'object') {
                committedRecords.push(parsed);
                appendedRecords.push(parsed);
              }
            } catch {}
          }
          nextStableOffset = readStart + lastNewline + 1;
        }

        const ephemeralTail = [];
        const tailSlice = lastNewline >= 0 ? validBuf.subarray(lastNewline + 1) : validBuf;
        if (tailSlice.byteLength > 0) {
          try {
            const decodedTail = fatalUtf8Decoder.decode(tailSlice).trim();
            if (decodedTail) {
              const parsedTail = JSON.parse(decodedTail);
              if (parsedTail && typeof parsedTail === 'object') {
                ephemeralTail.push(parsedTail);
                appendedRecords.push(parsedTail);
              }
            }
          } catch {
            // Incomplete UTF-8 sequence or partial JSON line — safely deferred until trailing bytes arrive.
          }
        }

        const nextHeadLen = Math.min(nextStableOffset, JSONL_PREFIX_HASH_MAX_BYTES);
        let nextHeadHash = '';
        if (nextHeadLen > 0) {
          if (canAppend && prev.headLen === JSONL_PREFIX_HASH_MAX_BYTES) {
            nextHeadHash = prev.headHash;
          } else {
            const prefBuf = Buffer.allocUnsafe(nextHeadLen);
            const { bytesRead } = await fh.read(prefBuf, 0, nextHeadLen, 0);
            nextHeadHash = createHash('sha256').update(prefBuf.subarray(0, bytesRead)).digest('hex');
          }
        }

        const nextPreStart = Math.max(0, nextStableOffset - JSONL_PREFIX_HASH_MAX_BYTES);
        const nextPreLen = nextStableOffset - nextPreStart;
        let nextPreHash = '';
        if (nextPreLen > 0) {
          if (nextPreStart === 0 && nextPreLen === nextHeadLen) {
            nextPreHash = nextHeadHash;
          } else {
            const preBuf = Buffer.allocUnsafe(nextPreLen);
            const { bytesRead } = await fh.read(preBuf, 0, nextPreLen, nextPreStart);
            nextPreHash = createHash('sha256').update(preBuf.subarray(0, bytesRead)).digest('hex');
          }
        }

        const combinedPrefixSig = nextHeadHash || nextPreHash ? `${nextHeadHash}:${nextPreHash}` : '';
        const allVisibleRecords = ephemeralTail.length
          ? committedRecords.concat(ephemeralTail)
          : committedRecords;

        setJsonlCacheEntry(jsonlPath, {
          devIno,
          size,
          mtimeNs,
          stableOffset: nextStableOffset,
          headLen: nextHeadLen,
          headHash: nextHeadHash,
          preStart: nextPreStart,
          preLen: nextPreLen,
          preHash: nextPreHash,
          prefixHash: combinedPrefixSig,
          committedRecords,
          allVisibleRecords
        });

        return {
          exists: true,
          transientBusy: false,
          rebuilt: !canAppend,
          changed: true,
          devIno,
          size,
          stableOffset: nextStableOffset,
          prefixHash: combinedPrefixSig,
          records: allVisibleRecords,
          appendedRecords
        };
      } catch (err) {
        if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
          dropJsonlCacheEntry(jsonlPath);
          return {
            exists: false,
            transientBusy: false,
            rebuilt: false,
            changed: false,
            devIno: '',
            size: 0,
            stableOffset: 0,
            prefixHash: '',
            records: [],
            appendedRecords: []
          };
        }
        return {
          exists: false,
          transientBusy: true,
          transientError: err,
          rebuilt: false,
          changed: false,
          devIno: '',
          size: 0,
          stableOffset: 0,
          prefixHash: '',
          records: [],
          appendedRecords: []
        };
      } finally {
        if (fh) {
          try { await fh.close(); } catch {}
        }
      }
    })().finally(() => {
      inflightJsonlReads.delete(jsonlPath);
    });

    inflightJsonlReads.set(jsonlPath, op);
    return await op;
  }

  async function readTaskMdAsync(taskMdPath) {
    if (!taskMdPath || !existsSync(taskMdPath)) {
      return { hasTaskMd: false, tasks: [], updatedAtMs: null };
    }
    try {
      const st = await fsp.stat(taskMdPath);
      if (!st.isFile()) return { hasTaskMd: false, tasks: [], updatedAtMs: null };
      const raw = await fsp.readFile(taskMdPath, 'utf8');
      return {
        hasTaskMd: true,
        tasks: parseChecklist(raw),
        updatedAtMs: st.mtimeMs
      };
    } catch {
      return { hasTaskMd: false, tasks: [], updatedAtMs: null };
    }
  }

  function normalizeUsageEventDto(raw) {
    const ts = raw.timestampMs ?? raw.timestamp_ms ?? null;
    const retryErrors = Array.isArray(raw.retryErrors)
      ? raw.retryErrors
      : (() => {
          try {
            const p = JSON.parse(raw.retry_errors_json || '[]');
            return Array.isArray(p) ? p : [];
          } catch {
            return [];
          }
        })();
    return {
      eventId: raw.eventId ?? raw.event_id ?? '',
      ts,
      timestampMs: ts,
      stepIndex: raw.stepIndex ?? raw.step_index ?? null,
      turnStepIndexStart: raw.turnStepIndexStart ?? raw.turn_step_start ?? null,
      kind: raw.kind || 'generation',
      role: raw.role || '',
      model: raw.model || '',
      inputTokens: Number(raw.inputTokens ?? raw.input_tokens) || 0,
      outputTokens: Number(raw.outputTokens ?? raw.output_tokens) || 0,
      cacheReadTokens: Number(raw.cacheReadTokens ?? raw.cache_read_tokens) || 0,
      thinkingTokens: Number(raw.thinkingTokens ?? raw.thinking_tokens) || 0,
      costUsd: Number(raw.costUsd ?? raw.cost_usd) || 0,
      cacheSavingsUsd: Number(raw.cacheSavingsUsd ?? raw.cache_savings_usd) || 0,
      tps: raw.tps ?? null,
      tpsMode: raw.tpsMode ?? raw.tps_mode ?? null,
      ttftMs: raw.ttftMs ?? raw.ttft_ms ?? null,
      streamingMs: raw.streamingMs ?? raw.streaming_ms ?? null,
      durationMs: raw.durationMs ?? raw.duration_ms ?? null,
      status: raw.status || 'success',
      error: raw.error || '',
      retries: Number(raw.retries) || 0,
      retryErrors
    };
  }

  function formatConversationDto({
    conversationId,
    source = 'app',
    isUnknown = false,
    stale = false,
    retryScheduled = false,
    indexMode = 'cached',
    modelName = '',
    projectName = '',
    projectPath = '',
    contextUsedTokens = 0,
    contextMaxTokens = 0,
    contextCategories = [],
    latestCheckpoint = null,
    turnCount = 0,
    stepCount = 0,
    requestCount = 0,
    errorCount = 0,
    inputTokens = 0,
    cacheReadTokens = 0,
    outputTokens = 0,
    thinkingTokens = 0,
    costUsd = 0,
    cacheSavingsUsd = 0,
    turns = [],
    rawEvents = []
  }) {
    const normalizedEvents = rawEvents.slice(-MAX_RECENT_USAGE_EVENTS).map(normalizeUsageEventDto);
    let tpsSum = 0;
    let tpsCnt = 0;
    let peakTps = null;
    let ttftSum = 0;
    let ttftCnt = 0;
    for (const ev of normalizedEvents) {
      if (ev.kind === 'generation') {
        if (typeof ev.tps === 'number' && Number.isFinite(ev.tps) && ev.tps > 0) {
          tpsSum += ev.tps;
          tpsCnt++;
          if (peakTps === null || ev.tps > peakTps) peakTps = ev.tps;
        }
        if (typeof ev.ttftMs === 'number' && Number.isFinite(ev.ttftMs) && ev.ttftMs > 0) {
          ttftSum += ev.ttftMs;
          ttftCnt++;
        }
      }
    }
    const used = Number(contextUsedTokens) || 0;
    const max = Number(contextMaxTokens) || 0;
    const ratio = max > 0 ? Number(Math.min(1, Math.max(0, used / max)).toFixed(4)) : null;
    const cacheHitPercent = (inputTokens + cacheReadTokens) > 0
      ? Number(((cacheReadTokens / (inputTokens + cacheReadTokens)) * 100).toFixed(1))
      : null;

    return {
      ok: true,
      conversationId,
      source,
      isUnknown,
      empty: isUnknown,
      stale,
      retryScheduled,
      indexMode,
      modelName,
      projectName,
      projectPath,
      contextWindow: {
        usedTokens: used,
        maxTokens: max,
        ratio,
        inputTokens,
        outputTokens,
        cacheReadTokens,
        cacheWriteTokens: 0,
        categories: contextCategories,
        latestCheckpoint
      },
      telemetry: {
        turnCount,
        stepCount,
        requestCount,
        errorCount,
        totalInput: inputTokens,
        totalOutput: outputTokens,
        totalCacheRead: cacheReadTokens,
        totalCostUsd: costUsd,
        avgTps: tpsCnt > 0 ? Number((tpsSum / tpsCnt).toFixed(1)) : null,
        peakTps,
        avgTtftMs: ttftCnt > 0 ? Math.round(ttftSum / ttftCnt) : null,
        inputTokens,
        cacheReadTokens,
        outputTokens,
        thinkingTokens,
        totalTokens: inputTokens + cacheReadTokens + outputTokens,
        cacheHitPercent,
        costUsd,
        cacheSavingsUsd
      },
      turns,
      usageEvents: normalizedEvents
    };
  }

  function buildCachedConversationResult(conversationId, { source = '', stale = false, retryScheduled = false } = {}) {
    const row = source
      ? stmts.getConvBySource.get(source, conversationId)
      : stmts.getConvPreferred.get(conversationId);
    if (!row) return null;
    let summary = {};
    try { summary = JSON.parse(row.summary_json || '{}'); } catch {}
    const turns = stmts.getTurns.all(row.source, conversationId).map(r => {
      try { return JSON.parse(r.turn_json); } catch { return null; }
    }).filter(Boolean);
    const recentRowsDesc = stmts.getRecentConvEvents.all(
      conversationId,
      row.source,
      row.source,
      MAX_RECENT_USAGE_EVENTS
    );
    const recentChronological = recentRowsDesc.reverse();

    return formatConversationDto({
      conversationId,
      source: row.source,
      isUnknown: false,
      stale,
      retryScheduled,
      indexMode: 'cached',
      modelName: row.model_name,
      projectName: row.project_name,
      projectPath: row.project_path,
      contextUsedTokens: row.context_used_tokens,
      contextMaxTokens: row.context_max_tokens,
      contextCategories: summary.contextCategories || [],
      latestCheckpoint: row.latest_checkpoint_idx != null
        ? { stepIndex: row.latest_checkpoint_idx, summaryTokens: row.latest_checkpoint_tokens }
        : null,
      turnCount: row.turn_count,
      stepCount: row.step_count,
      requestCount: row.request_count,
      errorCount: row.error_count,
      inputTokens: row.input_tokens,
      cacheReadTokens: row.cache_read_tokens,
      outputTokens: row.output_tokens,
      thinkingTokens: row.thinking_tokens,
      costUsd: row.cost_usd,
      cacheSavingsUsd: row.cache_savings_usd,
      turns,
      rawEvents: recentChronological
    });
  }

  function scheduleBusyRetry(conversationId, opts) {
    const retryKey = `${opts?.source || 'app'}:${conversationId}`;
    if (closed || pendingRetries.has(retryKey)) return;
    const timer = setTimeout(() => {
      pendingRetries.delete(retryKey);
      if (!closed) {
        void indexConversation(conversationId, opts).catch(() => {});
      }
    }, 250);
    timer.unref?.();
    pendingRetries.set(retryKey, timer);
  }

  /**
   * Indexes a single conversation with Consistency-First Append vs Atomic Rebuild,
   * covered by a single `BEGIN DEFERRED ... COMMIT` read snapshot and pre/post stamp drift check.
   */
  async function indexConversation(conversationId, opts = {}) {
    if (!isValidConversationId(conversationId)) {
      throw Object.assign(new Error(`Invalid conversationId: ${conversationId}`), { code: 'INVALID_CONVERSATION_ID' });
    }
    const {
      source = 'app',
      dataDirOverride,
      dbPathOverride,
      jsonlPathOverride,
      force = false
    } = opts;

    const coalesceKey = `${source}:${conversationId}:${dataDirOverride || ''}:${dbPathOverride || ''}:${jsonlPathOverride ?? ''}`;
    if (!force && inflightIndexOps.has(coalesceKey)) {
      return await inflightIndexOps.get(coalesceKey);
    }

    const op = indexConversationImpl(conversationId, {
      source,
      dataDirOverride,
      dbPathOverride,
      jsonlPathOverride,
      force
    }).finally(() => {
      if (inflightIndexOps.get(coalesceKey) === op) {
        inflightIndexOps.delete(coalesceKey);
      }
    });

    if (!force) {
      inflightIndexOps.set(coalesceKey, op);
    }
    return await op;
  }

  async function indexConversationImpl(conversationId, {
    source = 'app',
    dataDirOverride,
    dbPathOverride,
    jsonlPathOverride,
    force = false
  } = {}) {
    const srcRoot = dataDirOverride ? resolve(dataDirOverride) : resolvedAppDir;
    const dbPath = dbPathOverride ? resolve(dbPathOverride) : join(srcRoot, 'conversations', `${conversationId}.db`);
    const walPath = `${dbPath}-wal`;
    const jsonlPath = jsonlPathOverride !== undefined
      ? (jsonlPathOverride ? resolve(jsonlPathOverride) : '')
      : (source === 'cli'
          ? ''
          : join(srcRoot, 'brain', conversationId, '.system_generated', 'logs', 'transcript.jsonl'));

    let dbStat = fileSizeMtime(dbPath);
    let walStat = fileSizeMtime(walPath);

    const handleBusyFallback = () => {
      scheduleBusyRetry(conversationId, { source, dataDirOverride, dbPathOverride, jsonlPathOverride });
      const fallback = buildCachedConversationResult(conversationId, { source, stale: true, retryScheduled: true });
      if (fallback) return fallback;
      return {
        ok: false,
        conversationId,
        source,
        stale: true,
        retryScheduled: true,
        code: 'SQLITE_BUSY',
        error: 'Host conversation database is temporarily busy'
      };
    };

    if (dbStat.transientError || walStat.transientError) {
      return handleBusyFallback();
    }

    const jsonlRes = await readTranscriptTailAsync(jsonlPath);
    if (jsonlRes.transientBusy) {
      return handleBusyFallback();
    }

    if (!dbStat.exists && !jsonlRes.exists) {
      return null;
    }

    const storedRow = stmts.getConvBySource.get(source, conversationId);
    let storedSummary = {};
    if (storedRow?.summary_json) {
      try { storedSummary = JSON.parse(storedRow.summary_json); } catch {}
    }
    const pricingUnchanged = storedSummary.pricingMode === currentPricingMode;

    const dbStampUnchanged = Boolean(
      storedRow &&
      !force &&
      pricingUnchanged &&
      storedRow.db_size === dbStat.size &&
      Math.trunc(storedRow.db_mtime_ms) === dbStat.mtimeMs &&
      storedRow.wal_size === walStat.size &&
      Math.trunc(storedRow.wal_mtime_ms) === walStat.mtimeMs
    );

    const jsonlStampUnchanged = Boolean(
      storedRow &&
      !force &&
      pricingUnchanged &&
      !jsonlRes.changed &&
      storedRow.jsonl_dev_ino === jsonlRes.devIno &&
      storedRow.jsonl_size === jsonlRes.size &&
      storedRow.jsonl_offset === jsonlRes.stableOffset &&
      storedRow.jsonl_prefix_hash === jsonlRes.prefixHash
    );

    // Zero writes & zero SQLite opens when idle/unchanged!
    if (dbStampUnchanged && jsonlStampUnchanged) {
      return buildCachedConversationResult(conversationId, { source });
    }

    const dbIdent = dbStat.exists ? getFileIdentity(dbPath) : null;
    const devIno = dbIdent?.devIno || dbIdent?.canonPath || dbStat.devIno || '';
    const memKey = `${source}:${conversationId}`;

    let decodedSteps = [];
    let generations = [];
    let workspace = null;
    let workspaceDetails = null;
    let newStepCount = 0;
    let newMaxStepIdx = -1;
    let nextPrefixAnchorHash = '';
    let nextGenMetaSig = '';
    let indexMode = 'rebuild';

    if (dbStat.exists) {
      try {
        let snapshotCaptured = false;
        for (let attempt = 0; attempt <= MAX_SNAPSHOT_DRIFT_RETRIES; attempt++) {
          let srcDb = null;
          let inTx = false;
          let preDb = null;
          let preWal = null;
          let preWalHdr = '';
          let postTxDb = null;
          let postTxWal = null;
          let postTxWalHdr = '';

          try {
            // Short-lived read-only connection: NEVER immutable=1 on active WAL, NEVER checkpoint host DB!
            srcDb = new DatabaseSync(dbPath, { readOnly: true });
            srcDb.exec('PRAGMA query_only = ON; PRAGMA busy_timeout = 1000;');

            preDb = fileSizeMtime(dbPath);
            preWal = fileSizeMtime(walPath);
            if (preDb.transientError || preWal.transientError) {
              throw preDb.transientError || preWal.transientError;
            }
            preWalHdr = preWal.exists ? readWalHeaderSig(walPath) : '';
            if (preWalHdr === null) {
              throw Object.assign(new Error('Transient lock reading WAL header'), { code: 'EBUSY' });
            }

            // Wrap ALL source queries inside ONE consistent MVCC read snapshot!
            srcDb.exec('BEGIN DEFERRED');
            inTx = true;

            const tables = new Set(
              srcDb.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map(r => r.name)
            );
            const hasStepsTable = tables.has('steps');
            const hasGenTable = tables.has('gen_metadata');
            const hasTrajTable = tables.has('trajectory_metadata_blob');

            const stepCols = hasStepsTable
              ? srcDb.prepare('PRAGMA table_info(steps)').all().map(c => c.name)
              : [];
            const hasStepType = stepCols.includes('step_type');
            const hasStatus = stepCols.includes('status');
            const hasPayload = stepCols.includes('step_payload');

            const stepSelectCols = [
              'idx',
              hasStepType ? 'step_type' : 'NULL AS step_type',
              hasStatus ? 'status' : 'NULL AS status',
              'metadata',
              hasPayload ? 'step_payload' : 'NULL AS step_payload'
            ].join(', ');

            const stepStats = hasStepsTable
              ? srcDb.prepare('SELECT COUNT(*) AS cnt, COALESCE(MAX(idx), -1) AS max_idx FROM steps').get()
              : { cnt: 0, max_idx: -1 };
            newStepCount = Number(stepStats?.cnt) || 0;
            newMaxStepIdx = Number.isInteger(stepStats?.max_idx) ? stepStats.max_idx : -1;

            const genStats = hasGenTable
              ? srcDb.prepare('SELECT COUNT(*) AS cnt, COALESCE(MAX(idx), -1) AS max_idx FROM gen_metadata').get()
              : { cnt: 0, max_idx: -1 };
            const newGenCount = Number(genStats?.cnt) || 0;
            const newMaxGenIdx = Number.isInteger(genStats?.max_idx) ? genStats.max_idx : -1;

            const mem = !force ? convMemState.get(memKey) : null;
            const oldCount = storedRow?.step_count ?? -1;
            const oldMaxIdx = storedRow?.max_step_idx ?? -1;
            const oldPrefixHash = storedRow?.prefix_anchor_hash ?? '';
            const oldGenSigParsed = parseGenMetaSig(storedRow?.gen_meta_sig);

            let canIncremental = Boolean(
              !force &&
              storedRow &&
              mem &&
              mem.stepCount === oldCount &&
              mem.maxStepIdx === oldMaxIdx &&
              oldCount > 0 &&
              newStepCount > oldCount &&
              newMaxStepIdx > oldMaxIdx &&
              oldGenSigParsed &&
              newGenCount >= oldGenSigParsed.count &&
              newMaxGenIdx >= oldGenSigParsed.maxIdx &&
              !jsonlRes.rebuilt
            );

            let stepsHasher = null;
            let genHasher = null;

            if (canIncremental) {
              stepsHasher = createHash('sha256');
              let prefixCount = 0;
              for (const row of srcDb.prepare(`SELECT ${stepSelectCols} FROM steps WHERE idx <= ? ORDER BY idx`).iterate(oldMaxIdx)) {
                feedStepRowHash(stepsHasher, row);
                prefixCount++;
              }
              const prefixCheckHash = stepsHasher.copy().digest('hex');
              if (prefixCount !== oldCount || prefixCheckHash !== oldPrefixHash) {
                canIncremental = false;
              }
            }

            if (canIncremental) {
              genHasher = createHash('sha256');
              let genPrefixCount = 0;
              if (hasGenTable && oldGenSigParsed.count > 0) {
                for (const row of srcDb.prepare('SELECT idx, data FROM gen_metadata WHERE idx <= ? ORDER BY idx').iterate(oldGenSigParsed.maxIdx)) {
                  feedGenMetaRowHash(genHasher, row);
                  genPrefixCount++;
                }
              }
              const genPrefixCheckHash = genHasher.copy().digest('hex');
              if (genPrefixCount !== oldGenSigParsed.count || genPrefixCheckHash !== oldGenSigParsed.hash) {
                canIncremental = false;
              }
            }

            if (canIncremental && jsonlRes.appendedRecords.length > 0 && Number.isInteger(mem.maxJsonlStepIdx)) {
              for (const rec of jsonlRes.appendedRecords) {
                if (Number.isInteger(rec?.step_index) && rec.step_index <= mem.maxJsonlStepIdx) {
                  canIncremental = false;
                  break;
                }
              }
            }

            if (canIncremental) {
              const deltaSteps = [];
              for (const row of srcDb.prepare(`SELECT ${stepSelectCols} FROM steps WHERE idx > ? ORDER BY idx`).iterate(oldMaxIdx)) {
                feedStepRowHash(stepsHasher, row);
                deltaSteps.push(decodeStepRowForState(row, hasStepType, hasStatus, hasPayload));
              }
              const deltaGens = [];
              if (hasGenTable && newMaxGenIdx > oldGenSigParsed.maxIdx) {
                for (const row of srcDb.prepare('SELECT idx, data FROM gen_metadata WHERE idx > ? ORDER BY idx').iterate(oldGenSigParsed.maxIdx)) {
                  feedGenMetaRowHash(genHasher, row);
                  try {
                    deltaGens.push({ index: row.idx, ...decodeGeneration(row.data) });
                  } catch {}
                }
              }

              nextPrefixAnchorHash = stepsHasher.digest('hex');
              nextGenMetaSig = formatGenMetaSig(newGenCount, newMaxGenIdx, genHasher.digest('hex'));
              decodedSteps = mem.decodedSteps.concat(deltaSteps);
              generations = mem.generations.concat(deltaGens);
              workspace = mem.workspace;
              workspaceDetails = mem.workspaceDetails;
              indexMode = 'append';
            } else {
              const fullStepsHasher = createHash('sha256');
              decodedSteps = [];
              if (hasStepsTable) {
                for (const row of srcDb.prepare(`SELECT ${stepSelectCols} FROM steps ORDER BY idx`).iterate()) {
                  feedStepRowHash(fullStepsHasher, row);
                  decodedSteps.push(decodeStepRowForState(row, hasStepType, hasStatus, hasPayload));
                }
              }
              nextPrefixAnchorHash = fullStepsHasher.digest('hex');

              const fullGenHasher = createHash('sha256');
              generations = [];
              if (hasGenTable) {
                for (const row of srcDb.prepare('SELECT idx, data FROM gen_metadata ORDER BY idx').iterate()) {
                  feedGenMetaRowHash(fullGenHasher, row);
                  try {
                    generations.push({ index: row.idx, ...decodeGeneration(row.data) });
                  } catch {}
                }
              }
              nextGenMetaSig = formatGenMetaSig(newGenCount, newMaxGenIdx, fullGenHasher.digest('hex'));

              workspace = null;
              workspaceDetails = null;
              if (hasTrajTable) {
                try {
                  const metaRow = srcDb
                    .prepare("SELECT data FROM trajectory_metadata_blob ORDER BY CASE WHEN id = 'main' THEN 0 ELSE 1 END LIMIT 1")
                    .get();
                  if (metaRow?.data) {
                    workspace = decodeWorkspaceMetadata(metaRow.data);
                    workspaceDetails = decodeWorkspaceDetails(metaRow.data);
                  }
                } catch {}
              }
              indexMode = 'rebuild';
            }

            srcDb.exec('COMMIT');
            inTx = false;

            // Sample post-transaction stamp BEFORE closing srcDb so RO close touch doesn't mask real writer drift
            postTxDb = fileSizeMtime(dbPath);
            postTxWal = fileSizeMtime(walPath);
            if (postTxDb.transientError || postTxWal.transientError) {
              throw postTxDb.transientError || postTxWal.transientError;
            }
            postTxWalHdr = postTxWal.exists ? readWalHeaderSig(walPath) : '';
            if (postTxWalHdr === null) {
              throw Object.assign(new Error('Transient lock reading post-tx WAL header'), { code: 'EBUSY' });
            }
          } finally {
            if (srcDb) {
              if (inTx) {
                try { srcDb.exec('ROLLBACK'); } catch {}
              }
              try { srcDb.close(); } catch {}
              srcDb = null;
            }
          }

          const postCloseDb = fileSizeMtime(dbPath);
          const postCloseWal = fileSizeMtime(walPath);
          if (postCloseDb.transientError || postCloseWal.transientError) {
            throw postCloseDb.transientError || postCloseWal.transientError;
          }
          const postCloseWalHdr = postCloseWal.exists ? readWalHeaderSig(walPath) : '';
          if (postCloseWalHdr === null) {
            throw Object.assign(new Error('Transient lock reading post-close WAL header'), { code: 'EBUSY' });
          }

          const driftedDuringRead =
            preDb.size !== postTxDb.size ||
            preDb.mtimeNs !== postTxDb.mtimeNs ||
            preWal.size !== postTxWal.size ||
            preWal.mtimeNs !== postTxWal.mtimeNs ||
            preWalHdr !== postTxWalHdr;

          const driftedDuringClose =
            postCloseDb.size !== postTxDb.size ||
            postCloseWal.size !== postTxWal.size ||
            postCloseWalHdr !== postTxWalHdr;

          if (driftedDuringRead || driftedDuringClose) {
            // Host writer committed or checkpointed during read/close: NEVER bind new stamp to older snapshot!
            if (attempt < MAX_SNAPSHOT_DRIFT_RETRIES) {
              continue;
            }
            throw Object.assign(
              new Error('Source WAL drifted under concurrent commits; deferring watermark update'),
              { code: 'SQLITE_SNAPSHOT_DRIFT' }
            );
          }

          // Safe to record postClose stamps (captures benign Windows RO close mtime touch when size & WAL salt are identical)
          dbStat = postCloseDb;
          walStat = postCloseWal;
          snapshotCaptured = true;
          break;
        }

        if (!snapshotCaptured) {
          return handleBusyFallback();
        }
      } catch (err) {
        if (isTransientFsOrSqliteError(err)) {
          return handleBusyFallback();
        }
        throw err;
      }
    }

    const mat = materializeConversationFromDecoded({
      conversationId,
      source,
      decodedSteps,
      generations,
      workspace,
      workspaceDetails,
      jsonlSteps: jsonlRes.records,
      rates: BASELINE_RATES,
      pricingMode: currentPricingMode
    });

    let maxJsonlStepIdx = -1;
    for (const s of mat.activeJsonlSteps) {
      if (Number.isInteger(s?.step_index) && s.step_index > maxJsonlStepIdx) {
        maxJsonlStepIdx = s.step_index;
      }
    }

    convMemState.delete(memKey);
    convMemState.set(memKey, {
      stepCount: newStepCount,
      maxStepIdx: newMaxStepIdx,
      maxJsonlStepIdx,
      decodedSteps,
      generations,
      workspace,
      workspaceDetails
    });
    while (convMemState.size > MAX_HOT_CONVERSATIONS) {
      convMemState.delete(convMemState.keys().next().value);
    }

    const nowMs = Number(now()) || Date.now();
    const summaryPayload = {
      workspace: mat.workspace,
      workspaceDetails: mat.workspaceDetails,
      contextCategories: mat.contextCategories,
      checkpointSteps: mat.checkpointSteps,
      pricingMode: currentPricingMode,
      indexMode
    };

    // Single atomic transaction on metrics.db scoped strictly to (source, conversationId)
    metricsDb.exec('BEGIN IMMEDIATE');
    try {
      stmts.deleteConvEvents.run(conversationId, source);
      stmts.deleteConvTurns.run(source, conversationId);

      for (const evt of mat.usageEvents) {
        stmts.upsertUsageEvent.run(
          evt.eventId,
          evt.semanticKey,
          evt.conversationId,
          evt.source,
          evt.stepIndex,
          evt.turnStepIndexStart,
          evt.timestampMs,
          evt.dayKey,
          evt.projectName,
          evt.projectPath,
          evt.model,
          evt.modelId,
          evt.responseModel,
          evt.modelEnum,
          evt.role,
          evt.kind,
          evt.quotaPool,
          evt.accountEmail || '',
          evt.inputTokens,
          evt.cacheReadTokens,
          evt.outputTokens,
          evt.thinkingTokens,
          evt.responseTokens,
          evt.ttftMs,
          evt.streamingMs,
          evt.durationMs,
          evt.tps,
          evt.tpsMode,
          evt.costUsd,
          evt.cacheSavingsUsd,
          evt.status,
          evt.error,
          evt.retries,
          JSON.stringify(evt.retryErrors || [])
        );
      }

      for (const turn of mat.turns) {
        stmts.insertTurn.run(
          source,
          conversationId,
          turn.turnNumber,
          turn.stepIndexStart,
          turn.stepIndexEnd,
          turn.promptTitle,
          turn.modelName || '',
          turn.status || 'complete',
          turn.isCompactionTurn ? 1 : 0,
          turn.startedAtMs,
          turn.completedAtMs,
          turn.durationMs,
          turn.inputTokens,
          turn.cacheReadTokens,
          turn.outputTokens,
          turn.thinkingTokens,
          turn.tps,
          turn.toolCallCount,
          turn.costUsd,
          JSON.stringify(turn)
        );
      }

      stmts.upsertConv.run(
        source,
        conversationId,
        dbPath,
        devIno,
        dbStat.size,
        dbStat.mtimeMs,
        walStat.size,
        walStat.mtimeMs,
        newStepCount,
        newMaxStepIdx,
        nextPrefixAnchorHash,
        nextGenMetaSig,
        jsonlRes.devIno,
        jsonlRes.size,
        jsonlRes.stableOffset,
        jsonlRes.prefixHash,
        mat.projectName,
        mat.projectPath,
        mat.modelName,
        mat.contextUsedTokens,
        mat.contextMaxTokens,
        mat.latestCheckpoint ? mat.latestCheckpoint.stepIndex : null,
        mat.latestCheckpoint ? mat.latestCheckpoint.summaryTokens : 0,
        mat.inputTokens,
        mat.cacheReadTokens,
        mat.outputTokens,
        mat.thinkingTokens,
        mat.costUsd,
        mat.cacheSavingsUsd,
        mat.turnCount,
        mat.requestCount,
        mat.errorCount,
        nowMs,
        JSON.stringify(summaryPayload)
      );

      metricsDb.exec('COMMIT');
    } catch (err) {
      try { metricsDb.exec('ROLLBACK'); } catch {}
      throw err;
    }

    return formatConversationDto({
      conversationId,
      source,
      isUnknown: false,
      stale: false,
      retryScheduled: false,
      indexMode,
      modelName: mat.modelName,
      projectName: mat.projectName,
      projectPath: mat.projectPath,
      contextUsedTokens: mat.contextUsedTokens,
      contextMaxTokens: mat.contextMaxTokens,
      contextCategories: mat.contextCategories,
      latestCheckpoint: mat.latestCheckpoint,
      turnCount: mat.turnCount,
      stepCount: newStepCount,
      requestCount: mat.requestCount,
      errorCount: mat.errorCount,
      inputTokens: mat.inputTokens,
      cacheReadTokens: mat.cacheReadTokens,
      outputTokens: mat.outputTokens,
      thinkingTokens: mat.thinkingTokens,
      costUsd: mat.costUsd,
      cacheSavingsUsd: mat.cacheSavingsUsd,
      turns: mat.turns,
      rawEvents: mat.usageEvents
    });
  }

  async function scanAllConversations({
    includeCliUsage: includeCli = currentIncludeCli,
    extraDataDirs = [],
    force = false
  } = {}) {
    const discovered = discoverConversationDbFiles(resolvedAppDir, {
      includeCliUsage: includeCli,
      cliDataDir,
      extraDataDirs,
      env
    });
    let indexedCount = 0;
    for (const item of discovered) {
      const res = await indexConversation(item.conversationId, {
        source: item.source,
        dataDirOverride: item.dataDir,
        dbPathOverride: item.dbPath,
        force
      });
      if (res?.ok && res.indexMode !== 'cached') indexedCount++;
    }
    return { ok: true, discoveredCount: discovered.length, indexedCount };
  }

  async function getConversationMetrics({
    conversationId,
    source = 'app',
    force = false,
    dataDirOverride,
    dbPathOverride,
    jsonlPathOverride
  } = {}) {
    if (!isValidConversationId(conversationId)) {
      return { ok: false, code: 'INVALID_CONVERSATION_ID', error: 'Invalid conversationId' };
    }
    const res = await indexConversation(conversationId, {
      source: source || 'app',
      force,
      dataDirOverride,
      dbPathOverride,
      jsonlPathOverride
    });
    if (res) return res;

    // Fallback to CLI source if conversation only exists in sibling antigravity-cli store
    if (!source || source === 'app') {
      const cachedAny = buildCachedConversationResult(conversationId);
      if (cachedAny && (!currentIncludeCli ? cachedAny.source !== 'cli' : true)) {
        return cachedAny;
      }
    }

    return formatConversationDto({
      conversationId,
      source: source || 'app',
      isUnknown: true,
      indexMode: 'empty'
    });
  }

  async function getProgress({ conversationId, dataDirOverride } = {}) {
    if (!isValidConversationId(conversationId)) {
      return { ok: false, code: 'INVALID_CONVERSATION_ID', error: 'Invalid conversationId' };
    }
    const srcRoot = dataDirOverride ? resolve(dataDirOverride) : resolvedAppDir;
    const taskMdPath = join(srcRoot, 'brain', conversationId, 'task.md');
    const jsonlPath = join(srcRoot, 'brain', conversationId, '.system_generated', 'logs', 'transcript.jsonl');

    const [convMetrics, taskSnap] = await Promise.all([
      indexConversation(conversationId, { dataDirOverride }),
      readTaskMdAsync(taskMdPath)
    ]);
    const jsonlSnap = await readTranscriptTailAsync(jsonlPath);

    const lastTurn = convMetrics?.turns?.at(-1) || null;
    const summary = jsonlSnap.compactOnly && jsonlSnap.compactProgress
      ? jsonlSnap.compactProgress
      : extractCompactProgressSummary(jsonlSnap.records);

    let latestFocus = '';
    for (const fe of summary.focusEntries) {
      if (!lastTurn || (fe.stepIndex >= 0 && fe.stepIndex >= lastTurn.stepIndexStart)) {
        latestFocus = fe.focus;
      }
    }
    const nativeStepTasks = summary.nativeStepTasks;
    const nativeStepTs = summary.nativeStepTs;

    const useNative = nativeStepTasks.length > 0 && (!taskSnap.hasTaskMd || nativeStepTs >= (taskSnap.updatedAtMs || 0));
    const tasks = useNative ? nativeStepTasks : taskSnap.tasks;
    const completedCount = tasks.filter(t => t.status === 'complete').length;
    const nowMs = Number(now()) || Date.now();
    const updatedAtMs = useNative ? (nativeStepTs || null) : taskSnap.updatedAtMs;
    const isStale = Boolean(updatedAtMs && (nowMs - updatedAtMs) > 15 * 60_000 && lastTurn?.status !== 'running');

    return {
      ok: true,
      conversationId,
      source: useNative ? 'update_steps' : (taskSnap.hasTaskMd ? 'task.md' : ''),
      focus: latestFocus,
      status: lastTurn?.status || 'idle',
      tps: lastTurn?.tps ?? null,
      tasks,
      totalTasks: tasks.length,
      completedTasks: completedCount,
      updatedAtMs,
      stale: isStale,
      recentTools: (lastTurn?.toolCalls || []).slice(-4)
    };
  }

  // Millisecond-exact Hybrid 1-Minute Rollup OLAP SQL CTE:
  // Executes GROUP BY inside SQLite C++ and returns ONLY the ~15-30 grouped dimension rows across N-API!
  function buildHybridCubeSql(withPoolFilter = false) {
    const poolClause = withPoolFilter ? ' AND quota_pool = ?6' : '';
    return `
      WITH cube AS (
        SELECT
          day_key, model_id, model, role, quota_pool, project_path, project_name,
          requests, input_tokens, cache_read_tokens, output_tokens, thinking_tokens,
          tps_sum, tps_count, max_tps, cost_usd, cache_savings_usd, error_count
        FROM usage_hourly_rollup
        WHERE ?3 < ?4 AND hour_ms >= ?3 AND hour_ms < ?4 AND (?5 = 1 OR source != 'cli')${poolClause}
        UNION ALL
        SELECT
          day_key, model_id, model, role, quota_pool, project_path, project_name,
          1 AS requests, input_tokens, cache_read_tokens, output_tokens, thinking_tokens,
          CASE WHEN tps > 0 THEN tps ELSE 0 END AS tps_sum,
          CASE WHEN tps > 0 THEN 1 ELSE 0 END AS tps_count,
          CASE WHEN tps > 0 THEN tps ELSE NULL END AS max_tps,
          cost_usd, cache_savings_usd,
          CASE WHEN status = 'error' OR retries > 0 THEN 1 ELSE 0 END AS error_count
        FROM usage_events
        WHERE ?3 < ?4 AND ?1 < ?3 AND timestamp_ms >= ?1 AND timestamp_ms < ?3 AND (?5 = 1 OR source != 'cli')${poolClause}
        UNION ALL
        SELECT
          day_key, model_id, model, role, quota_pool, project_path, project_name,
          1 AS requests, input_tokens, cache_read_tokens, output_tokens, thinking_tokens,
          CASE WHEN tps > 0 THEN tps ELSE 0 END AS tps_sum,
          CASE WHEN tps > 0 THEN 1 ELSE 0 END AS tps_count,
          CASE WHEN tps > 0 THEN tps ELSE NULL END AS max_tps,
          cost_usd, cache_savings_usd,
          CASE WHEN status = 'error' OR retries > 0 THEN 1 ELSE 0 END AS error_count
        FROM usage_events
        WHERE ?3 < ?4 AND ?4 <= ?2 AND timestamp_ms >= ?4 AND timestamp_ms <= ?2 AND (?5 = 1 OR source != 'cli')${poolClause}
        UNION ALL
        SELECT
          day_key, model_id, model, role, quota_pool, project_path, project_name,
          1 AS requests, input_tokens, cache_read_tokens, output_tokens, thinking_tokens,
          CASE WHEN tps > 0 THEN tps ELSE 0 END AS tps_sum,
          CASE WHEN tps > 0 THEN 1 ELSE 0 END AS tps_count,
          CASE WHEN tps > 0 THEN tps ELSE NULL END AS max_tps,
          cost_usd, cache_savings_usd,
          CASE WHEN status = 'error' OR retries > 0 THEN 1 ELSE 0 END AS error_count
        FROM usage_events
        WHERE ?3 >= ?4 AND timestamp_ms >= ?1 AND timestamp_ms <= ?2 AND (?5 = 1 OR source != 'cli')${poolClause}
      )
      SELECT
        day_key, model_id, model, role, quota_pool, project_path, MAX(project_name) AS project_name,
        SUM(requests) AS requests,
        SUM(input_tokens) AS input_tokens,
        SUM(cache_read_tokens) AS cache_read_tokens,
        SUM(output_tokens) AS output_tokens,
        SUM(thinking_tokens) AS thinking_tokens,
        SUM(tps_sum) AS tps_sum,
        SUM(tps_count) AS tps_count,
        MAX(max_tps) AS max_tps,
        SUM(cost_usd) AS cost_usd,
        SUM(cache_savings_usd) AS cache_savings_usd,
        SUM(error_count) AS error_count
      FROM cube
      GROUP BY day_key, model_id, model, role, quota_pool, project_path
    `;
  }

  const hybridCubeStmt = metricsDb.prepare(buildHybridCubeSql(false));
  const hybridCubePoolStmt = metricsDb.prepare(buildHybridCubeSql(true));

  function queryDashboard({
    range = 'weeklyQuota',
    now: nowOverride,
    email = '',
    pricingMode: pricingOverride,
    includeCliUsage: includeCli = currentIncludeCli,
    scanBeforeQuery = false
  } = {}) {
    const nowMs = Number.isFinite(nowOverride) ? nowOverride : (Number(now()) || Date.now());
    const activePricingMode = pricingOverride === 'promo' || pricingOverride === 'standard'
      ? pricingOverride
      : currentPricingMode;
    const rawQuotaRows = stmts.getQuotaSamples.all();
    const quotaSamples = rawQuotaRows.map(r => ({
      ...r,
      reset_time_ms: r.reset_time_ms > 0 ? r.reset_time_ms : null
    }));
    const win = dateRange(range, nowMs, { quotaSamples, email });
    const startMs = Number.isFinite(win.start) ? Math.floor(win.start) : 0;
    const endMs = Number.isFinite(win.end) ? Math.ceil(win.end) : nowMs;
    const cliFlag = includeCli !== false ? 1 : 0;

    const BUCKET_MS = 60_000;
    const poolStarts = win.poolStarts && typeof win.poolStarts === 'object' ? win.poolStarts : {};
    const customPoolEntries = range === 'weeklyQuota'
      ? Object.entries(poolStarts).filter(([, pStart]) => Number.isFinite(pStart) && Math.floor(pStart) !== startMs)
      : [];

    let slices = [];
    if (customPoolEntries.length === 0) {
      const firstFullBucket = Math.ceil(startMs / BUCKET_MS) * BUCKET_MS;
      const lastFullBucket = Math.floor((endMs + 1) / BUCKET_MS) * BUCKET_MS;
      slices = hybridCubeStmt.all(startMs, endMs, firstFullBucket, lastFullBucket, cliFlag);
    } else {
      // Per-pool weekly quota windows: each pool with its own reset cycle aggregates strictly from its own poolStarts[pool]!
      const overriddenPools = new Set(customPoolEntries.map(([k]) => k));
      const baseFirstBucket = Math.ceil(startMs / BUCKET_MS) * BUCKET_MS;
      const lastFullBucket = Math.floor((endMs + 1) / BUCKET_MS) * BUCKET_MS;
      const baseSlices = hybridCubeStmt.all(startMs, endMs, baseFirstBucket, lastFullBucket, cliFlag);
      for (const s of baseSlices) {
        if (!overriddenPools.has(s.quota_pool)) slices.push(s);
      }
      for (const [poolKey, rawPoolStart] of customPoolEntries) {
        const pStart = Math.floor(rawPoolStart);
        const pFirstBucket = Math.ceil(pStart / BUCKET_MS) * BUCKET_MS;
        const poolSlices = hybridCubePoolStmt.all(pStart, endMs, pFirstBucket, lastFullBucket, cliFlag, poolKey);
        for (const ps of poolSlices) slices.push(ps);
      }
    }

    let totalRequests = 0;
    let totalIn = 0;
    let totalCache = 0;
    let totalOut = 0;
    let totalThink = 0;
    let totalCost = 0;
    let totalSavings = 0;
    let totalErrors = 0;
    let peakTps = null;

    const modelMap = new Map();
    const dayMap = new Map();
    const projectMap = new Map();
    const poolMap = new Map();

    for (let i = 0; i < slices.length; i++) {
      const s = slices[i];
      const reqs = s.requests || 0;
      const inT = s.input_tokens || 0;
      const caT = s.cache_read_tokens || 0;
      const ouT = s.output_tokens || 0;
      const thT = s.thinking_tokens || 0;
      const tok = inT + caT + ouT;
      const sliceReq = {
        model: s.model || s.model_id,
        role: s.role,
        inputTokens: inT,
        cacheReadTokens: caT,
        outputTokens: ouT
      };
      const priceOpts = { pricingMode: activePricingMode, date: s.day_key || undefined };
      const dynamicCost = estimateCost(sliceReq, BASELINE_RATES, priceOpts);
      const cost = dynamicCost !== null ? dynamicCost : (s.cost_usd || 0);
      const sav = dynamicCost !== null
        ? estimateSingleCacheSavingsUsd(sliceReq, BASELINE_RATES, priceOpts)
        : (s.cache_savings_usd || 0);
      const errs = s.error_count || 0;

      totalRequests += reqs;
      totalIn += inT;
      totalCache += caT;
      totalOut += ouT;
      totalThink += thT;
      totalCost += cost;
      totalSavings += sav;
      totalErrors += errs;
      if (s.max_tps != null && (peakTps === null || s.max_tps > peakTps)) {
        peakTps = s.max_tps;
      }

      const mKey = `${s.model_id}\0${s.role}\0${s.quota_pool}`;
      let mAgg = modelMap.get(mKey);
      if (!mAgg) {
        mAgg = {
          model_id: s.model_id,
          model_name: s.model,
          role: s.role,
          quota_pool: s.quota_pool,
          requests: 0,
          input_tokens: 0,
          cache_read_tokens: 0,
          output_tokens: 0,
          thinking_tokens: 0,
          cost_usd: 0,
          cache_savings_usd: 0,
          _tpsSum: 0,
          _tpsCnt: 0
        };
        modelMap.set(mKey, mAgg);
      }
      if (s.model && (!mAgg.model_name || s.model > mAgg.model_name)) mAgg.model_name = s.model;
      mAgg.requests += reqs;
      mAgg.input_tokens += inT;
      mAgg.cache_read_tokens += caT;
      mAgg.output_tokens += ouT;
      mAgg.thinking_tokens += thT;
      mAgg.cost_usd += cost;
      mAgg.cache_savings_usd += sav;
      mAgg._tpsSum += s.tps_sum || 0;
      mAgg._tpsCnt += s.tps_count || 0;

      if (s.day_key) {
        let dAgg = dayMap.get(s.day_key);
        if (!dAgg) {
          dAgg = { date: s.day_key, requests: 0, tokens: 0, cost_usd: 0 };
          dayMap.set(s.day_key, dAgg);
        }
        dAgg.requests += reqs;
        dAgg.tokens += tok;
        dAgg.cost_usd += cost;
      }

      const pKey = `${s.project_path}\0${s.project_name}`;
      let pAgg = projectMap.get(pKey);
      if (!pAgg) {
        pAgg = { project_name: s.project_name, project_path: s.project_path, requests: 0, tokens: 0, cost_usd: 0 };
        projectMap.set(pKey, pAgg);
      }
      pAgg.requests += reqs;
      pAgg.tokens += tok;
      pAgg.cost_usd += cost;

      let qAgg = poolMap.get(s.quota_pool);
      if (!qAgg) {
        qAgg = { quota_pool: s.quota_pool, requests: 0, tokens: 0, cost_usd: 0 };
        poolMap.set(s.quota_pool, qAgg);
      }
      qAgg.requests += reqs;
      qAgg.tokens += tok;
      qAgg.cost_usd += cost;
    }

    const models = [...modelMap.values()]
      .map(({ _tpsSum, _tpsCnt, ...rest }) => ({
        ...rest,
        avg_tps: _tpsCnt > 0 ? Number((_tpsSum / _tpsCnt).toFixed(1)) : null
      }))
      .sort((a, b) => (b.input_tokens + b.cache_read_tokens + b.output_tokens) - (a.input_tokens + a.cache_read_tokens + a.output_tokens));

    const days = [...dayMap.values()].sort((a, b) => (a.date < b.date ? -1 : (a.date > b.date ? 1 : 0)));
    const projects = [...projectMap.values()].sort((a, b) => b.tokens - a.tokens).slice(0, 50);
    const pools = [...poolMap.values()];

    return {
      ok: true,
      range,
      window: {
        startMs,
        endMs,
        resetTimeMs: win.resetTimeMs || null,
        status: win.status || 'range',
        pools: win.pools || []
      },
      summary: {
        totalRequests,
        inputTokens: totalIn,
        cacheReadTokens: totalCache,
        outputTokens: totalOut,
        thinkingTokens: totalThink,
        totalTokens: totalIn + totalCache + totalOut,
        cacheHitPercent: (totalIn + totalCache) > 0
          ? Number((totalCache / (totalIn + totalCache) * 100).toFixed(1))
          : null,
        costUsd: totalCost,
        cacheSavingsUsd: totalSavings,
        errorCount: totalErrors,
        peakTps
      },
      models,
      days,
      projects,
      quotaPools: pools,
      scanBeforeQuery: Boolean(scanBeforeQuery),
      updatedAtMs: nowMs
    };
  }

  function writeTranslationBatch(items = []) {
    if (!Array.isArray(items) || items.length === 0) return { ok: true, written: 0 };
    const nowMs = Number(now()) || Date.now();
    let written = 0;
    metricsDb.exec('BEGIN IMMEDIATE');
    try {
      for (const item of items) {
        if (!item || typeof item.cacheKey !== 'string' || !item.cacheKey) continue;
        if (typeof item.translatedText !== 'string' || !item.translatedText.trim()) continue;
        stmts.upsertTranslation.run(
          item.cacheKey,
          String(item.textHash || item.cacheKey),
          String(item.engine || 'free'),
          String(item.model || ''),
          String(item.targetLang || 'zh-CN'),
          String(item.category || 'thinking'),
          item.translatedText,
          Number.isFinite(item.updatedAtMs) ? Math.trunc(item.updatedAtMs) : nowMs
        );
        written++;
      }
      metricsDb.exec('COMMIT');
    } catch (err) {
      try { metricsDb.exec('ROLLBACK'); } catch {}
      throw err;
    }
    return { ok: true, written };
  }

  function lookupTranslationCache({ cacheKey = '', textHash = '', engine = 'free', model = '', targetLang = 'zh-CN', category = 'thinking' } = {}) {
    if (textHash) {
      const hit = stmts.lookupTranslationByTuple.get(textHash, engine, model, targetLang, category);
      if (hit) return { ok: true, hit: true, cacheKey: hit.cache_key, translatedText: hit.translated_text, updatedAtMs: hit.updated_at_ms };
    }
    if (cacheKey) {
      const hit = stmts.lookupTranslationByKey.get(cacheKey);
      if (hit) return { ok: true, hit: true, cacheKey: hit.cache_key, translatedText: hit.translated_text, updatedAtMs: hit.updated_at_ms };
    }
    return { ok: true, hit: false, translatedText: null };
  }

  function getQuota({ email = '' } = {}) {
    const cleanEmail = typeof email === 'string' ? email.trim().toLowerCase() : '';
    const rows = stmts.getQuotaSamples.all();
    const samples = [];
    for (const r of rows) {
      if (cleanEmail && r.account_email !== cleanEmail) continue;
      let payload = {};
      try { payload = JSON.parse(r.payload_json || '{}'); } catch {}
      samples.push({
        sampleId: r.sample_id,
        resetTimeMs: r.reset_time_ms > 0 ? r.reset_time_ms : null,
        accountEmail: r.account_email,
        bucketId: r.bucket_id,
        windowType: r.window_type,
        remainingFraction: r.remaining_fraction,
        active: Boolean(r.active),
        observedAtMs: r.observed_at_ms,
        payload
      });
    }
    const windowInfo = dateRange('weeklyQuota', Number(now()) || Date.now(), { quotaSamples: samples, email: cleanEmail });
    return { ok: true, samples, weeklyWindow: windowInfo };
  }

  function recordQuotaSample(sample = {}) {
    const nowMs = Number(now()) || Date.now();
    const accountEmail = typeof sample.accountEmail === 'string' ? sample.accountEmail.trim().toLowerCase() : '';
    const bucketId = typeof sample.bucketId === 'string' && sample.bucketId.trim()
      ? sample.bucketId.trim()
      : 'gemini-weekly';
    const sampleId = typeof sample.sampleId === 'string' && sample.sampleId.trim()
      ? sample.sampleId.trim()
      : (accountEmail ? `${accountEmail}::${bucketId}` : bucketId);
    // Never synthesize a fake future resetTimeMs when resetTimeMs is unknown/missing; store 0 (mapped to null on read).
    const hasValidReset = Number.isFinite(sample.resetTimeMs) && sample.resetTimeMs > 0;
    const storedResetTimeMs = hasValidReset ? Math.trunc(sample.resetTimeMs) : 0;
    const windowType = sample.windowType === '5h' || sample.window === '5h'
      ? '5h'
      : (/weekly/i.test(bucketId) || sample.windowType === 'weekly' ? 'weekly' : '5h');
    const remainingFraction = typeof sample.remainingFraction === 'number' && Number.isFinite(sample.remainingFraction)
      ? Math.max(0, Math.min(1, sample.remainingFraction))
      : null;
    const active = sample.active === false ? 0 : 1;
    const observedAtMs = Number.isFinite(sample.observedAtMs) ? Math.trunc(sample.observedAtMs) : nowMs;

    stmts.upsertQuotaSample.run(
      sampleId,
      storedResetTimeMs,
      accountEmail,
      bucketId,
      windowType,
      remainingFraction,
      active,
      observedAtMs,
      JSON.stringify(sample.payload || sample)
    );
    return {
      ok: true,
      sampleId,
      resetTimeMs: hasValidReset ? storedResetTimeMs : null,
      remainingFraction,
      observedAtMs
    };
  }

  function recordAutoAllowAudit(entry = {}) {
    const conversationId = String(entry.conversationId || '').trim();
    const stepIdentity = String(entry.stepIdentity || entry.requestId || '').trim();
    if (!conversationId || !stepIdentity) {
      throw Object.assign(new Error('autoAllow.audit requires conversationId and stepIdentity'), { code: 'ERR_INVALID_AUDIT' });
    }
    const dedupKey = `${conversationId}::${stepIdentity}`;
    const nowMs = Number(now()) || Date.now();
    const actionKind = String(entry.actionKind || entry.kind || 'allow').slice(0, 64);
    const summary = String(entry.summary || '').slice(0, 500);
    const scope = entry.scope === 'once' ? 'once' : 'session';
    const turboOnly = entry.turboOnly === false ? 0 : 1;

    const res = stmts.insertAudit.run(
      dedupKey,
      conversationId,
      stepIdentity,
      actionKind,
      summary,
      scope,
      turboOnly,
      nowMs
    );
    return { ok: true, inserted: res.changes > 0, dedupKey, createdAtMs: nowMs };
  }

  function listAutoAllowAudits(limit = 50) {
    const safeLimit = Math.max(1, Math.min(500, Number(limit) || 50));
    return stmts.listAudits.all(safeLimit);
  }

  /**
   * Async chunked streaming Markdown exporter for `#18 responseBranch`.
   */
  async function exportConversationMarkdown({
    conversationId,
    includeTools = false,
    includeThinking = false,
    title = '',
    turnLimit = null,
    dataDirOverride
  } = {}) {
    if (!isValidConversationId(conversationId)) {
      throw Object.assign(new Error('Invalid conversationId'), { code: 'INVALID_CONVERSATION_ID' });
    }
    const srcRoot = dataDirOverride ? resolve(dataDirOverride) : resolvedAppDir;
    const logsDir = join(srcRoot, 'brain', conversationId, '.system_generated', 'logs');
    const compactPath = join(logsDir, 'transcript.jsonl');
    const fullPath = join(logsDir, 'transcript_full.jsonl');
    const targetPath = existsSync(fullPath) ? fullPath : compactPath;

    if (!existsSync(targetPath)) {
      throw Object.assign(new Error('Transcript file not found for conversation'), { code: 'EMPTY_CONVERSATION' });
    }

    const rawRecords = [];
    const fh = await fsp.open(targetPath, 'r');
    try {
      const st = await fh.stat();
      if (st.size > MAX_EXPORT_TRANSCRIPT_BYTES) {
        throw Object.assign(new Error('Transcript exceeds 32 MiB export limit'), { code: 'TRANSCRIPT_TOO_LARGE' });
      }
      const chunkBuf = Buffer.allocUnsafe(Math.min(STREAM_EXPORT_CHUNK_BYTES, Math.max(4096, st.size)));
      let carry = Buffer.alloc(0);
      let pos = 0;

      while (pos < st.size) {
        const toRead = Math.min(chunkBuf.length, st.size - pos);
        const { bytesRead } = await fh.read(chunkBuf, 0, toRead, pos);
        if (bytesRead <= 0) break;
        pos += bytesRead;

        const combined = carry.length
          ? Buffer.concat([carry, chunkBuf.subarray(0, bytesRead)])
          : chunkBuf.subarray(0, bytesRead);

        const lastNl = combined.lastIndexOf(0x0a);
        if (lastNl < 0) {
          carry = Buffer.from(combined);
          continue;
        }

        const linesText = combined.subarray(0, lastNl + 1).toString('utf8');
        carry = Buffer.from(combined.subarray(lastNl + 1));
        for (const line of linesText.split('\n')) {
          const trimmed = line.trim();
          if (!trimmed) continue;
          try {
            const obj = JSON.parse(trimmed);
            if (obj && typeof obj === 'object') rawRecords.push(obj);
          } catch {}
        }
        // Yield event loop between 256 KB chunks so worker stays responsive
        await new Promise(r => setImmediate(r));
      }

      if (carry.length > 0) {
        const tailText = carry.toString('utf8').trim();
        if (tailText) {
          try {
            const obj = JSON.parse(tailText);
            if (obj && typeof obj === 'object') rawRecords.push(obj);
          } catch {}
        }
      }
    } finally {
      await fh.close();
    }

    const activeSteps = resolveActiveTranscriptSteps(rawRecords);
    const turns = [];
    let currentTurn = null;

    for (const step of activeSteps) {
      if (step.type === 'USER_INPUT' && !INTERRUPTED_STREAM_RE.test(step.content || '')) {
        currentTurn = {
          user: cleanUserPrompt(step.content),
          thinking: [],
          tools: [],
          assistant: [],
          errors: []
        };
        turns.push(currentTurn);
      } else if (currentTurn && step.type === 'PLANNER_RESPONSE') {
        if (includeThinking) {
          for (const f of [step.thinking, step.thought, step.thoughts]) {
            if (typeof f === 'string' && f.trim()) currentTurn.thinking.push(f.trim());
          }
        }
        if (includeTools && Array.isArray(step.tool_calls)) {
          for (const call of step.tool_calls) {
            const info = classifyToolCall(call);
            currentTurn.tools.push(`- \`${info.toolName}\`${info.detailTitle ? `: \`${info.detailTitle.replace(/`/g, "'")}\`` : ''}`);
          }
        }
        if (typeof step.content === 'string' && step.content.trim()) {
          currentTurn.assistant.push(step.content.trim());
        }
      } else if (currentTurn && step.type === 'ERROR_MESSAGE' && typeof step.content === 'string' && step.content.trim()) {
        currentTurn.errors.push(step.content.trim());
      }
    }

    const selectedTurns = Number.isInteger(turnLimit) && turnLimit > 0 ? turns.slice(0, turnLimit) : turns;
    if (!selectedTurns.length) {
      throw Object.assign(new Error('No exportable turns in conversation'), { code: 'EMPTY_CONVERSATION' });
    }

    const resolvedTitle = (title || selectedTurns[0].user.split('\n')[0] || conversationId)
      .replace(/[\x00-\x1f\x7f]+/g, ' ')
      .trim()
      .slice(0, 120) || 'Conversation';
    const safeStem = resolvedTitle
      .replace(/[<>:"/\\|?*]+/g, ' ')
      .trim()
      .replace(/\s+/g, '-')
      .slice(0, 64) || 'conversation';
    const d = new Date(Number(now()) || Date.now());
    const pad = n => String(n).padStart(2, '0');
    const filename = `${safeStem}-${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}.md`;

    const blocks = [
      `# ${resolvedTitle}`,
      `Conversation: \`${conversationId}\` | Turns: ${selectedTurns.length}`
    ];

    for (const t of selectedTurns) {
      blocks.push('---');
      if (t.user) {
        blocks.push('## User', t.user);
      }
      const assistantBlocks = [];
      if (t.thinking.length) {
        assistantBlocks.push(`<details><summary>Thinking</summary>\n\n${t.thinking.join('\n\n').replace(/<\/details>/gi, '&lt;/details&gt;')}\n\n</details>`);
      }
      if (t.tools.length) {
        assistantBlocks.push(`### Tools\n\n${t.tools.join('\n')}`);
      }
      for (const msg of t.assistant) assistantBlocks.push(msg);
      for (const err of t.errors) assistantBlocks.push(`> Error: ${err}`);
      if (assistantBlocks.length) {
        blocks.push('## Assistant', ...assistantBlocks);
      }
    }

    return {
      ok: true,
      conversationId,
      filename,
      turnCount: selectedTurns.length,
      markdown: `${blocks.join('\n\n')}\n`
    };
  }

  function getMigrationStatus() {
    const row = stmts.getMeta.get(MIGRATION_META_KEY);
    if (!row) return { ok: true, migrated: false, marker: null };
    let marker = null;
    try { marker = JSON.parse(row.value); } catch {}
    return { ok: true, migrated: true, marker };
  }

  function importPowertools(opts = {}) {
    return importFromPowertools({
      metricsDb,
      appDataDir: resolvedAppDir,
      env,
      home,
      now,
      ...opts
    });
  }

  function updateConfig({ pricingMode: nextMode, includeCliUsage: nextCli } = {}) {
    if (nextMode === 'standard' || nextMode === 'promo') currentPricingMode = nextMode;
    if (typeof nextCli === 'boolean') currentIncludeCli = nextCli;
    return { ok: true, pricingMode: currentPricingMode, includeCliUsage: currentIncludeCli };
  }

  const attachedPorts = new Set();

  function attachTranslatePort(port) {
    if (!port || typeof port.on !== 'function') return;
    attachedPorts.add(port);
    port.on('message', msg => {
      if (closed || !msg || typeof msg !== 'object') return;
      if (msg.type === 'translation:batch' && Array.isArray(msg.items)) {
        try {
          const res = writeTranslationBatch(msg.items);
          if (msg.ackId) {
            port.postMessage({ type: 'translation:ack', ackId: msg.ackId, ...res });
          }
        } catch (err) {
          if (msg.ackId) {
            port.postMessage({ type: 'translation:ack', ackId: msg.ackId, ok: false, error: err?.message || 'write failed' });
          }
        }
      }
    });
  }

  function close() {
    if (closed) return;
    closed = true;
    for (const timer of pendingRetries.values()) clearTimeout(timer);
    pendingRetries.clear();
    for (const port of attachedPorts) {
      try { port.close?.(); } catch {}
    }
    attachedPorts.clear();
    convMemState.clear();
    jsonlReaderState.clear();
    jsonlCacheTotalBytes = 0;
    inflightIndexOps.clear();
    inflightJsonlReads.clear();
    try { metricsDb.close(); } catch {}
  }

  function getCacheDiagnostics() {
    return {
      jsonlSessions: jsonlReaderState.size,
      jsonlCacheTotalBytes,
      maxJsonlCacheBytes: effectiveMaxJsonlCacheBytes,
      entries: [...jsonlReaderState.entries()].map(([path, e]) => ({
        path,
        compactOnly: Boolean(e.compactOnly),
        approxBytes: e.approxBytes,
        hasRawRecords: Array.isArray(e.allVisibleRecords)
      }))
    };
  }

  return {
    metricsDb,
    metricsDbPath,
    dataDir: resolvedDataDir,
    appDataDir: resolvedAppDir,
    indexConversation,
    scanAllConversations,
    getConversationMetrics,
    getProgress,
    getCacheDiagnostics,
    queryDashboard,
    writeTranslationBatch,
    lookupTranslationCache,
    getQuota,
    recordQuotaSample,
    recordAutoAllowAudit,
    listAutoAllowAudits,
    exportConversationMarkdown,
    getMigrationStatus,
    importPowertools,
    runStartupMaintenance,
    updateConfig,
    attachTranslatePort,
    getMeta: key => stmts.getMeta.get(key) || null,
    setMeta: (key, value) => stmts.setMeta.run(key, String(value), Number(now()) || Date.now()),
    close
  };
}

// Worker thread runtime entrypoint
if (!isMainThread && parentPort) {
  const engine = createHyperDbEngine(workerData || {});

  parentPort.on('message', async msg => {
    if (!msg || typeof msg !== 'object') return;

    if (msg.type === 'init:translatePort' && msg.port) {
      engine.attachTranslatePort(msg.port);
      if (msg.id !== undefined) {
        parentPort.postMessage({ id: msg.id, ok: true, result: { attached: true } });
      }
      return;
    }

    const { id, action, payload = {} } = msg;
    try {
      let result;
      switch (action) {
        case 'indexConversation':
          result = await engine.indexConversation(payload.conversationId, payload);
          break;
        case 'scanAllConversations':
          result = await engine.scanAllConversations(payload);
          break;
        case 'metrics.conversation':
          result = await engine.getConversationMetrics(payload);
          break;
        case 'metrics.dashboard':
          if (payload.scanBeforeQuery) await engine.scanAllConversations(payload);
          result = engine.queryDashboard(payload);
          break;
        case 'progress.get':
          result = await engine.getProgress(payload);
          break;
        case 'quota.get':
          result = engine.getQuota(payload);
          break;
        case 'quota.recordSample':
          result = engine.recordQuotaSample(payload);
          break;
        case 'autoAllow.audit':
          result = engine.recordAutoAllowAudit(payload);
          break;
        case 'branch.exportMarkdown':
          result = await engine.exportConversationMarkdown(payload);
          break;
        case 'migrate.status':
          result = engine.getMigrationStatus();
          break;
        case 'migrate.importPowertools':
          result = engine.importPowertools(payload);
          break;
        case 'translation.lookup':
          result = engine.lookupTranslationCache(payload);
          break;
        case 'translation.writeBatch':
          result = engine.writeTranslationBatch(payload.items);
          break;
        case 'config.update':
          result = engine.updateConfig(payload);
          break;
        case 'maintenance.run':
          result = engine.runStartupMaintenance();
          break;
        case 'shutdown':
          engine.close();
          result = { ok: true };
          break;
        default:
          throw new Error(`Unknown db-worker action: ${action}`);
      }
      if (id !== undefined) {
        parentPort.postMessage({ id, ok: true, result });
      }
      if (action === 'shutdown') {
        setImmediate(() => {
          try { parentPort.close(); } catch {}
        });
      }
    } catch (err) {
      if (id !== undefined) {
        parentPort.postMessage({
          id,
          ok: false,
          error: err?.message || String(err),
          code: err?.code || 'ERR_DB_WORKER'
        });
      }
    }
  });
}
