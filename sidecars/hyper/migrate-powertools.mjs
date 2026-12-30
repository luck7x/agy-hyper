// Idempotent, lossless migration from plugin_data/agy-powertools/ into agy-hyper.
// Strictly read-only on source files; guarded by kv_meta marker in metrics.db.
// Zero external dependencies.

import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { resolveAppDataDir, resolveTranslateTargetLang, sanitizeSettingsPatch, DEFAULT_SETTINGS } from './settings-store.mjs';

export const MIGRATION_META_KEY = 'migration:powertools:v1';

/**
 * Computes the composite cache key matching agy-powertools v2.20.28 `makeCacheKey`,
 * so migrated `thinking-translate-cache.json` entries hit in < 1 ms without re-translating.
 */
export function makeTranslationCacheKey({
  engine = 'free',
  model = '',
  targetLang = 'zh-CN',
  text = '',
  category = 'thinking',
  customPrompt = ''
} = {}) {
  const cleanCategory = category || 'thinking';
  const parts = cleanCategory === 'thinking'
    ? [engine, model || '', targetLang, text]
    : [engine, model || '', targetLang, cleanCategory, text];
  if (customPrompt) parts.push(customPrompt);
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

export function sha256Hex(input) {
  return createHash('sha256').update(String(input ?? ''), 'utf8').digest('hex');
}

function readJsonReadOnly(filePath) {
  if (!filePath || !existsSync(filePath)) return null;
  try {
    const st = statSync(filePath);
    if (!st.isFile() || st.size <= 0 || st.size > 64 * 1024 * 1024) return null;
    return JSON.parse(readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function extractLastQuotaFraction(record) {
  if (!record || typeof record !== 'object') return null;
  if (typeof record.remainingFraction === 'number' && Number.isFinite(record.remainingFraction)) {
    return Math.max(0, Math.min(1, record.remainingFraction));
  }
  if (Array.isArray(record.curve) && record.curve.length > 0) {
    const frac = record.curve[record.curve.length - 1]?.fraction;
    if (typeof frac === 'number' && Number.isFinite(frac)) return Math.max(0, Math.min(1, frac));
  }
  if (Array.isArray(record.checkpoints) && record.checkpoints.length > 0) {
    const frac = record.checkpoints[record.checkpoints.length - 1]?.fraction;
    if (typeof frac === 'number' && Number.isFinite(frac)) return Math.max(0, Math.min(1, frac));
  }
  return null;
}

function parseQuotaId(rawId) {
  const id = String(rawId || '').trim();
  const sep = id.indexOf('::');
  if (sep > 0) {
    return {
      accountEmail: id.slice(0, sep).trim().toLowerCase(),
      bucketId: id.slice(sep + 2).trim()
    };
  }
  return { accountEmail: '', bucketId: id };
}

/**
 * Reads raw `plugin_data/agy-powertools/settings.json` read-only on the main thread
 * so `settingsStore` can persist settings to disk BEFORE `db-worker` commits the
 * `kv_meta` migration completion marker.
 */
export function readPowertoolsSettingsForMigration({
  powertoolsDataDir,
  appDataDir,
  env = process.env,
  home = homedir()
} = {}) {
  const baseAppDir = appDataDir || resolveAppDataDir({ env, home });
  const srcDir = powertoolsDataDir
    ? resolve(powertoolsDataDir)
    : join(baseAppDir, 'plugin_data', 'agy-powertools');
  if (!existsSync(srcDir)) {
    return { sourceFound: false, srcDir, rawSettings: null };
  }
  const rawSettings = readJsonReadOnly(join(srcDir, 'settings.json'));
  const valid = rawSettings && typeof rawSettings === 'object' && !Array.isArray(rawSettings)
    ? rawSettings
    : null;
  return { sourceFound: true, srcDir, rawSettings: valid };
}

/**
 * Performs idempotent, atomic, read-only import from `plugin_data/agy-powertools/`.
 */
export function importFromPowertools({
  metricsDb,
  settingsStore = null,
  effectiveSettings: callerEffectiveSettings = null,
  settingsPersisted = false,
  powertoolsDataDir,
  appDataDir,
  env = process.env,
  home = homedir(),
  force = false,
  now = Date.now
} = {}) {
  if (!metricsDb) {
    throw new Error('metricsDb handle is required for Powertools migration');
  }

  const existingMarker = metricsDb
    .prepare('SELECT value FROM kv_meta WHERE key = ?')
    .get(MIGRATION_META_KEY);

  if (existingMarker && !force) {
    let parsedMarker = null;
    try { parsedMarker = JSON.parse(existingMarker.value); } catch {}
    return {
      ok: true,
      skipped: true,
      reason: 'already_migrated',
      marker: parsedMarker
    };
  }

  const baseAppDir = appDataDir || resolveAppDataDir({ env, home });
  const srcDir = powertoolsDataDir
    ? resolve(powertoolsDataDir)
    : join(baseAppDir, 'plugin_data', 'agy-powertools');

  const nowMs = Number(now()) || Date.now();

  if (!existsSync(srcDir)) {
    const emptyMarker = { status: 'no_source_dir', migratedAtMs: nowMs, settingsImported: false, translationsImported: 0, quotaSamplesImported: 0 };
    metricsDb
      .prepare('INSERT OR REPLACE INTO kv_meta (key, value, updated_at_ms) VALUES (?, ?, ?)')
      .run(MIGRATION_META_KEY, JSON.stringify(emptyMarker), nowMs);
    return {
      ok: true,
      skipped: false,
      sourceFound: false,
      ...emptyMarker
    };
  }

  // 1. Read settings.json (read-only).
  // Honesty invariant: `settingsImported` is ONLY true when settings were actually persisted
  // to disk (either directly via `settingsStore.set(...)` or pre-persisted by main thread).
  const rawSettings = readJsonReadOnly(join(srcDir, 'settings.json'));
  let effectiveSettings = callerEffectiveSettings && typeof callerEffectiveSettings === 'object'
    ? { ...DEFAULT_SETTINGS, ...callerEffectiveSettings }
    : (settingsStore ? settingsStore.get() : { ...DEFAULT_SETTINGS });
  let settingsImported = Boolean(settingsPersisted);

  if (rawSettings && typeof rawSettings === 'object' && !Array.isArray(rawSettings)) {
    if (settingsStore) {
      effectiveSettings = settingsStore.set(rawSettings, { syncFiles: false });
      settingsImported = true;
    } else if (!callerEffectiveSettings) {
      // Used only for defaultEngine/defaultTargetLang attribution of legacy translation rows;
      // NEVER claim settingsImported=true when no settingsStore persisted settings.json!
      effectiveSettings = sanitizeSettingsPatch(rawSettings, DEFAULT_SETTINGS);
    }
  }

  const defaultEngine = effectiveSettings.betaThinkingEngine === 'ai' ? 'ai' : 'free';
  const defaultModel = defaultEngine === 'ai'
    ? (effectiveSettings.betaAiTranslateModel || effectiveSettings.betaAiModel || '')
    : '';
  const defaultTargetLang = resolveTranslateTargetLang(effectiveSettings);

  // 2. Read thinking-translate-cache.json (read-only)
  const rawTranslateCache = readJsonReadOnly(join(srcDir, 'thinking-translate-cache.json'));
  const translateEntries = Array.isArray(rawTranslateCache?.entries)
    ? rawTranslateCache.entries
    : (Array.isArray(rawTranslateCache) ? rawTranslateCache : []);

  // 3. Read quota-samples.json (read-only)
  const rawQuotaSamples = readJsonReadOnly(join(srcDir, 'quota-samples.json'));
  const quotaEntries = Array.isArray(rawQuotaSamples) ? rawQuotaSamples : [];

  const insertTranslateStmt = metricsDb.prepare(`
    INSERT OR IGNORE INTO translation_cache (
      cache_key, text_hash, engine, model, target_lang, category, translated_text, updated_at_ms, hit_count
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)
  `);

  const insertQuotaStmt = metricsDb.prepare(`
    INSERT OR IGNORE INTO quota_samples (
      sample_id, reset_time_ms, account_email, bucket_id, window_type, remaining_fraction, active, observed_at_ms, payload_json
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const upsertMetaStmt = metricsDb.prepare(`
    INSERT OR REPLACE INTO kv_meta (key, value, updated_at_ms) VALUES (?, ?, ?)
  `);

  let translationsImported = 0;
  let quotaSamplesImported = 0;

  metricsDb.exec('BEGIN IMMEDIATE');
  try {
    for (const item of translateEntries) {
      let legacyKey = '';
      let record = null;
      if (Array.isArray(item) && item.length >= 2) {
        legacyKey = typeof item[0] === 'string' ? item[0].trim() : '';
        record = item[1];
      } else if (item && typeof item === 'object') {
        record = item;
        legacyKey = typeof item.cacheKey === 'string' ? item.cacheKey.trim() : '';
      }
      if (!record || typeof record !== 'object') continue;
      const translatedText = typeof record.translatedText === 'string'
        ? record.translatedText
        : (typeof record.value === 'string' ? record.value : '');
      if (!translatedText || !translatedText.trim()) continue;

      const engine = typeof record.engine === 'string' && record.engine.trim()
        ? record.engine.trim()
        : defaultEngine;
      const model = typeof record.model === 'string'
        ? record.model.trim()
        : defaultModel;
      const targetLang = typeof record.targetLang === 'string' && record.targetLang.trim()
        ? record.targetLang.trim()
        : defaultTargetLang;
      const category = typeof record.category === 'string' && record.category.trim()
        ? record.category.trim()
        : (typeof record.kind === 'string' && record.kind.trim() ? record.kind.trim() : 'thinking');
      const sourceText = typeof record.text === 'string' ? record.text : '';
      const textHash = typeof record.textHash === 'string' && record.textHash.trim()
        ? record.textHash.trim()
        : (sourceText ? sha256Hex(sourceText) : (legacyKey || sha256Hex(translatedText)));
      const cacheKey = legacyKey || (sourceText
        ? makeTranslationCacheKey({ engine, model, targetLang, text: sourceText, category })
        : createHash('sha256').update(JSON.stringify([textHash, engine, model, targetLang, category])).digest('hex'));
      const updatedAtMs = Number.isFinite(record.updatedAt) && record.updatedAt > 0
        ? Math.trunc(record.updatedAt)
        : nowMs;

      const res = insertTranslateStmt.run(
        cacheKey,
        textHash,
        engine,
        model,
        targetLang,
        category,
        translatedText,
        updatedAtMs
      );
      if (res.changes > 0) translationsImported++;
    }

    for (const sample of quotaEntries) {
      if (!sample || typeof sample !== 'object') continue;
      const sampleId = typeof sample.id === 'string' && sample.id.trim() ? sample.id.trim() : '';
      const resetTimeMs = Number.isFinite(sample.resetTimeMs) ? Math.trunc(sample.resetTimeMs) : 0;
      if (!sampleId || resetTimeMs <= 0) continue;

      const { accountEmail: parsedEmail, bucketId: parsedBucket } = parseQuotaId(sampleId);
      const accountEmail = typeof sample.accountEmail === 'string' && sample.accountEmail.trim()
        ? sample.accountEmail.trim().toLowerCase()
        : parsedEmail;
      const bucketId = typeof sample.bucketId === 'string' && sample.bucketId.trim()
        ? sample.bucketId.trim()
        : parsedBucket;
      const windowType = sample.window === '5h' || sample.windowType === '5h'
        ? '5h'
        : (/weekly/i.test(bucketId) || sample.window === 'weekly' ? 'weekly' : '5h');
      const remainingFraction = extractLastQuotaFraction(sample);
      const active = sample.active === false ? 0 : 1;
      const observedAtMs = Number.isFinite(sample.lastAt) && sample.lastAt > 0
        ? Math.trunc(sample.lastAt)
        : nowMs;

      const res = insertQuotaStmt.run(
        sampleId,
        resetTimeMs,
        accountEmail,
        bucketId,
        windowType,
        remainingFraction,
        active,
        observedAtMs,
        JSON.stringify(sample)
      );
      if (res.changes > 0) quotaSamplesImported++;
    }

    const marker = {
      status: 'completed',
      migratedAtMs: nowMs,
      sourceDir: srcDir,
      settingsImported,
      translationsImported,
      quotaSamplesImported
    };
    upsertMetaStmt.run(MIGRATION_META_KEY, JSON.stringify(marker), nowMs);
    metricsDb.exec('COMMIT');

    return {
      ok: true,
      skipped: false,
      sourceFound: true,
      ...marker
    };
  } catch (err) {
    try { metricsDb.exec('ROLLBACK'); } catch {}
    throw err;
  }
}
