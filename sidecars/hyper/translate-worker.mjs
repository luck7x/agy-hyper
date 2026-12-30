// Read-only metrics.db cache lookup + Node 24 built-in https.Agent({ proxyEnv, keepAlive: true })
// + Windows registry proxy detection + technical Markdown masking + multi-provider free MT failover
// + AbortController cancel & stale-conversation drop + batched MessageChannel cache writes to db-worker.
// Zero external dependencies.

import { DatabaseSync } from 'node:sqlite';
import { isMainThread, parentPort, workerData } from 'node:worker_threads';
import { execFile } from 'node:child_process';
import https from 'node:https';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, win32 as win32Path } from 'node:path';
import { promisify } from 'node:util';
import { resolveHyperDataDir, resolveTranslateTargetLang } from './settings-store.mjs';
import { makeTranslationCacheKey, sha256Hex } from './migrate-powertools.mjs';

const execFileAsync = promisify(execFile);

const DEFAULT_BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36';
const GOOGLE_HTML_URL = 'https://translate-pa.googleapis.com/v1/translateHtml';
const GOOGLE_HTML_API_KEY = 'AIzaSyATBXajvzQLTDHEQbcpq0Ihe0vWDHmO520';
const GOOGLE_GTX_BASE_URL = 'https://translate.googleapis.com/translate_a/single';
const EDGE_TRANSLATE_BASE_URL = 'https://edge.microsoft.com/translate/translatetext';
const WIN_INET_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings';

const FREE_TRANSPORTS = Object.freeze(['google-html', 'google-gtx', 'edge']);
const TRANSPORT_STICKY_MS = 10 * 60 * 1000;
const SYSTEM_PROXY_TTL_MS = 30_000;
const DEFAULT_MAX_CHUNK_CHARS = 3500;
const CACHE_BATCH_FLUSH_MS = 40;

export const LANG_MAP = Object.freeze({
  'zh-CN': Object.freeze({ lang: 'zh-CN', google: 'zh-CN', edge: 'zh-Hans', label: 'Simplified Chinese' }),
  'zh-TW': Object.freeze({ lang: 'zh-TW', google: 'zh-TW', edge: 'zh-Hant', label: 'Traditional Chinese' }),
  en: Object.freeze({ lang: 'en', google: 'en', edge: 'en', label: 'English' }),
  fr: Object.freeze({ lang: 'fr', google: 'fr', edge: 'fr', label: 'French' }),
  ja: Object.freeze({ lang: 'ja', google: 'ja', edge: 'ja', label: 'Japanese' }),
  ko: Object.freeze({ lang: 'ko', google: 'ko', edge: 'ko', label: 'Korean' }),
  de: Object.freeze({ lang: 'de', google: 'de', edge: 'de', label: 'German' }),
  es: Object.freeze({ lang: 'es', google: 'es', edge: 'es', label: 'Spanish' }),
  ru: Object.freeze({ lang: 'ru', google: 'ru', edge: 'ru', label: 'Russian' }),
  vi: Object.freeze({ lang: 'vi', google: 'vi', edge: 'vi', label: 'Vietnamese' }),
  'pt-BR': Object.freeze({ lang: 'pt-BR', google: 'pt', edge: 'pt', label: 'Brazilian Portuguese' }),
  tr: Object.freeze({ lang: 'tr', google: 'tr', edge: 'tr', label: 'Turkish' }),
  th: Object.freeze({ lang: 'th', google: 'th', edge: 'th', label: 'Thai' })
});

export function mapTargetLang(lang) {
  const raw = typeof lang === 'string' ? lang.trim() : '';
  if (!raw) return LANG_MAP['zh-CN'];
  if (Object.hasOwn(LANG_MAP, raw)) return LANG_MAP[raw];
  const lower = raw.replaceAll('_', '-').toLowerCase();
  if (lower.startsWith('zh-tw') || lower.startsWith('zh-hk') || lower.startsWith('zh-hant')) return LANG_MAP['zh-TW'];
  if (lower.startsWith('zh')) return LANG_MAP['zh-CN'];
  if (lower.startsWith('pt')) return LANG_MAP['pt-BR'];
  const prefix = lower.split('-')[0];
  if (Object.hasOwn(LANG_MAP, prefix)) return LANG_MAP[prefix];
  return LANG_MAP['zh-CN'];
}

function escapeHtml(text) {
  return String(text || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const NAMED_HTML_ENTITIES = Object.freeze({
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' '
});

function unescapeHtmlOnce(text) {
  return String(text || '').replace(/&(amp|lt|gt|quot|apos|nbsp|#(\d+)|#x([0-9a-fA-F]+));/gi, (full, body, dec, hex) => {
    if (dec !== undefined) {
      const code = Number.parseInt(dec, 10);
      if (Number.isFinite(code) && code >= 0 && code <= 0x10ffff) {
        try { return String.fromCodePoint(code); } catch { return full; }
      }
      return full;
    }
    if (hex !== undefined) {
      const code = Number.parseInt(hex, 16);
      if (Number.isFinite(code) && code >= 0 && code <= 0x10ffff) {
        try { return String.fromCodePoint(code); } catch { return full; }
      }
      return full;
    }
    const lower = String(body || '').toLowerCase();
    return Object.hasOwn(NAMED_HTML_ENTITIES, lower) ? NAMED_HTML_ENTITIES[lower] : full;
  });
}

// Technical Markdown masking regexes (5-pass collision-free {{0}}, {{1}} placeholders)
const HR_LINE_RE = /^[ \t]*(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})[ \t]*\r?$/;
const FENCE_OPEN_RE = /^([ \t]*)(`{3,}|~{3,})([^\n]*)$/;
const INLINE_CODE_RE = /(`+)([^\n]*?)\1/g;
const URL_RE = /https?:\/\/[^\s<>"'`\])]+/g;
const WIN_PATH_RE = /\b[A-Za-z]:\\(?:[^\s"'`<>|*?]+\\)*[^\s"'`<>|*?]+|\b[A-Za-z]:\/(?:[^\s"'`<>|*?]+\/)+[^\s"'`<>|*?]+/g;
const POSIX_OR_REL_PATH_RE = /(?<![A-Za-z0-9_.:])(?:(?:\.\.?|~)\/[^\s"'`<>),;:!?]+|\/(?:Users|home|etc|var|tmp|opt|usr|bin|lib|src|app|mnt|proc|dev|Applications|Library|System|Volumes)(?:\/[^\s"'`<>),;:!?]+)+|(?:[A-Za-z0-9_.-]+\/)+[A-Za-z0-9_.-]+\.[A-Za-z][A-Za-z0-9]{0,7})(?![A-Za-z0-9_/-])/g;
const TECHNICAL_FILE_EXTENSIONS = [
  'js|mjs|cjs|ts|tsx|jsx|json|jsonc|jsonl|md|txt|yml|yaml|toml|ini|env',
  'sh|ps1|cmd|bat|py|rb|go|mod|rs|java|kt|c|cc|cpp|h|hpp|cs|php|sql',
  'css|scss|less|html|htm|xml|svg|vue|svelte|wasm|lock|cfg|conf|log|db|sqlite',
  'csv|proto|gradle|cmake|mk|plist|lnk'
].join('|');
const SCOPED_PACKAGE = String.raw`[a-z0-9][a-z0-9._-]*/[a-z0-9](?:[a-z0-9._-]*[a-z0-9_-])?`;
const SCOPED_PACKAGE_PATH_RE = new RegExp(`^${SCOPED_PACKAGE}$`);
const TECHNICAL_TOKEN_RE = new RegExp([
  String.raw`(?<![\w\p{Script=Latin}\p{M}.$@%/\\-])(?:`,
  String.raw`[A-Za-z_$][\w$]*\.[A-Za-z_$][\w$]*\((?:(?!\{\{\s*\d+\s*\}\})[^()\r\n]){0,40}\)|`,
  String.raw`[\w-]+(?:\.[\w-]+)*\.(?:${TECHNICAL_FILE_EXTENSIONS})(?::\d+(?::\d+)?|#L\d+(?:-L\d+)?)?|`,
  String.raw`--[A-Za-z0-9][\w-]*|\$[A-Z][A-Z0-9_]+|%[A-Z][A-Z0-9_]+%|@${SCOPED_PACKAGE}|`,
  String.raw`[A-Za-z][A-Za-z0-9]*_\w+|[a-z][a-z0-9]*[A-Z][A-Za-z0-9]*`,
  String.raw`)(?![\w\p{Script=Latin}\p{M}$@%/\\-]|\.+\w)`
].join(''), 'gu');

function trimUrlTrailingPunctuation(rawUrl) {
  let url = rawUrl;
  let suffix = '';
  while (url.length > 0) {
    const last = url[url.length - 1];
    if (/[.,;:!?]/.test(last)) {
      suffix = last + suffix;
      url = url.slice(0, -1);
      continue;
    }
    if (last === ')') {
      const opens = (url.match(/\(/g) || []).length;
      const closes = (url.match(/\)/g) || []).length;
      if (closes > opens) {
        suffix = last + suffix;
        url = url.slice(0, -1);
        continue;
      }
    }
    break;
  }
  return { url, suffix };
}

export function maskTechnicalMarkdown(text) {
  const input = String(text ?? '');
  if (!input) return { masked: '', tokens: [] };

  const usedIndices = new Set();
  for (const match of input.matchAll(/\{\{\s*(\d+)\s*\}\}/g)) {
    usedIndices.add(Number(match[1]));
  }

  let nextIdx = 0;
  const tokens = [];
  const register = (value, kind) => {
    while (usedIndices.has(nextIdx)) nextIdx += 1;
    const index = nextIdx;
    usedIndices.add(index);
    nextIdx += 1;
    const placeholder = `{{${index}}}`;
    tokens.push({ index, placeholder, value, kind });
    return placeholder;
  };

  // Pass 1: Fenced code blocks & standalone horizontal rules
  const lines = input.split('\n');
  const outLines = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    const openMatch = FENCE_OPEN_RE.exec(line);
    if (openMatch) {
      const fenceChar = openMatch[2][0];
      const fenceLen = openMatch[2].length;
      const closeRe = new RegExp(`^[ \\t]*${fenceChar}{${fenceLen},}[ \\t]*\\r?$`);
      const blockLines = [line];
      i += 1;
      while (i < lines.length) {
        blockLines.push(lines[i]);
        if (closeRe.test(lines[i])) {
          i += 1;
          break;
        }
        i += 1;
      }
      outLines.push(register(blockLines.join('\n'), 'fenced-code'));
      continue;
    }
    if (HR_LINE_RE.test(line)) {
      outLines.push(register(line, 'hr'));
      i += 1;
      continue;
    }
    outLines.push(line);
    i += 1;
  }

  let masked = outLines.join('\n');

  // Pass 2: Inline code spans
  masked = masked.replace(INLINE_CODE_RE, match => register(match, 'inline-code'));

  // Pass 3: URLs
  masked = masked.replace(URL_RE, match => {
    const { url, suffix } = trimUrlTrailingPunctuation(match);
    return url ? `${register(url, 'url')}${suffix}` : match;
  });

  // Pass 4: Windows & POSIX / relative file paths
  masked = masked.replace(WIN_PATH_RE, match => register(match, 'file-path'));
  masked = masked.replace(POSIX_OR_REL_PATH_RE, (match, offset) => {
    if (masked[offset - 1] === '@' && SCOPED_PACKAGE_PATH_RE.test(match)) return match;
    return register(match, 'file-path');
  });

  // Pass 5: Bare filenames, flags, env vars, scoped packages, snake_case & camelCase identifiers
  masked = masked.replace(TECHNICAL_TOKEN_RE, match => register(match, 'technical'));

  return { masked, tokens };
}

export function unmaskTechnicalMarkdown(text, tokens = []) {
  const input = String(text ?? '');
  const list = Array.isArray(tokens) ? tokens : [];
  if (!list.length) {
    return { text: input, ok: true, intact: true, missing: [], restoredCount: 0, totalCount: 0 };
  }

  const byIndex = new Map();
  for (const item of list) {
    if (item && Number.isInteger(item.index) && typeof item.value === 'string') {
      byIndex.set(item.index, item);
    }
  }

  const found = new Set();
  const restored = input.replace(
    /(?:\{|｛)\s*(?:\{|｛)\s*([0-9\uFF10-\uFF19]+)\s*(?:\}|｝)\s*(?:\}|｝)/g,
    (full, rawIndex) => {
      const normalizedDigits = rawIndex.replace(/[\uFF10-\uFF19]/g, ch =>
        String.fromCharCode(ch.charCodeAt(0) - 0xfee0)
      );
      const idx = Number(normalizedDigits);
      const entry = byIndex.get(idx);
      if (!entry) return full;
      found.add(idx);
      return entry.value;
    }
  );

  const missing = list.filter(item => !found.has(item.index));
  return {
    text: restored,
    ok: missing.length === 0,
    intact: missing.length === 0,
    missing,
    restoredCount: found.size,
    totalCount: list.length
  };
}

export function shouldSkipTranslation(text, targetLang = 'zh-CN') {
  if (typeof text !== 'string') return true;
  const trimmed = text.trim();
  if (!trimmed) return true;
  const { masked } = maskTechnicalMarkdown(trimmed);
  const prose = masked.replace(/\{\{\d+\}\}/g, ' ');
  if (!/\p{L}/u.test(prose)) return true;

  const target = mapTargetLang(targetLang).lang;
  const hanCount = (prose.match(/\p{Script=Han}/gu) || []).length;
  const kanaCount = (prose.match(/[\p{Script=Hiragana}\p{Script=Katakana}]/gu) || []).length;
  const hangulCount = (prose.match(/\p{Script=Hangul}/gu) || []).length;
  const nonAcronymLatin = (prose.replace(/\b[A-Z]{2,6}\b/g, ' ').match(/\p{Script=Latin}/gu) || []).length;
  const total = hanCount + kanaCount + hangulCount + nonAcronymLatin;
  if (total === 0) return true;

  if (target === 'zh-CN' || target === 'zh-TW') {
    if (kanaCount > 0 && kanaCount / (hanCount + kanaCount) >= 0.1) return false;
    return hanCount >= 2 && hanCount / total >= 0.4;
  }
  return false;
}

export function sanitizeHttpProxyUrl(raw, { defaultProtocol = 'http:' } = {}) {
  if (typeof raw !== 'string') return '';
  let val = raw.trim();
  if (!val || val.length > 512 || /[\x00-\x1f\x7f\s]/.test(val)) return '';
  if (!val.includes('://')) val = `${defaultProtocol}//${val}`;
  let parsed;
  try {
    parsed = new URL(val);
  } catch {
    return '';
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return '';
  }
  const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (!host || host === '0.0.0.0' || host === '::') return '';
  const port = parsed.port ? Number(parsed.port) : (parsed.protocol === 'https:' ? 443 : 80);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return '';
  const auth = parsed.username
    ? `${encodeURIComponent(decodeURIComponent(parsed.username))}${parsed.password ? `:${encodeURIComponent(decodeURIComponent(parsed.password))}` : ''}@`
    : '';
  const fmtHost = host.includes(':') ? `[${host}]` : host;
  return `${parsed.protocol}//${auth}${fmtHost}:${port}`;
}

/**
 * Evaluates standard `NO_PROXY` / `proxyBypass` rules against a target URL.
 * When `explicitProxy === true`, bare wildcard `*` is ignored so an explicit user proxy
 * cannot be accidentally bypassed for every translation host.
 */
export function shouldBypassProxy(targetUrl, noProxyRaw = '', { explicitProxy = false } = {}) {
  if (!targetUrl || typeof noProxyRaw !== 'string' || !noProxyRaw.trim()) return false;
  let parsed;
  try {
    parsed = new URL(targetUrl);
  } catch {
    return false;
  }
  const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (!host) return false;
  const port = parsed.port ? Number(parsed.port) : (parsed.protocol === 'https:' ? 443 : 80);

  for (const rawRule of noProxyRaw.split(/[,;\s]+/)) {
    const rule = rawRule.trim().toLowerCase();
    if (!rule) continue;
    if (rule === '*') {
      if (!explicitProxy) return true;
      continue;
    }

    let ruleHost = rule;
    let rulePort = null;
    if (ruleHost.startsWith('[')) {
      const closeIdx = ruleHost.indexOf(']');
      if (closeIdx > 0) {
        const rest = ruleHost.slice(closeIdx + 1);
        ruleHost = ruleHost.slice(1, closeIdx);
        if (rest.startsWith(':') && /^\d+$/.test(rest.slice(1))) {
          rulePort = Number(rest.slice(1));
        }
      }
    } else {
      const lastColon = ruleHost.lastIndexOf(':');
      if (lastColon > 0 && !ruleHost.slice(0, lastColon).includes(':') && /^\d+$/.test(ruleHost.slice(lastColon + 1))) {
        rulePort = Number(ruleHost.slice(lastColon + 1));
        ruleHost = ruleHost.slice(0, lastColon);
      }
    }

    if (rulePort !== null && rulePort !== port) continue;
    if (ruleHost.startsWith('*.')) ruleHost = ruleHost.slice(1);

    if (ruleHost.startsWith('.')) {
      const suffix = ruleHost.slice(1);
      if (suffix && (host === suffix || host.endsWith(`.${suffix}`))) return true;
    } else if (host === ruleHost || host.endsWith(`.${ruleHost}`)) {
      return true;
    }
  }
  return false;
}

function sanitizeExplicitNoProxy(noProxyRaw = '') {
  return String(noProxyRaw || '')
    .split(/[,;\s]+/)
    .map(s => s.trim())
    .filter(s => s && s !== '*')
    .join(',');
}

export function parseWindowsRegProxy(output = '') {
  const text = String(output || '');
  const enableMatch = text.match(/^[ \t]+ProxyEnable[ \t]+REG_\w+[ \t]+([^\r\n]+?)[ \t]*$/im);
  if (!enableMatch) return '';
  const rawEnable = enableMatch[1].trim();
  const enabled = /^0x/i.test(rawEnable) ? Number.parseInt(rawEnable, 16) : Number.parseInt(rawEnable, 10);
  if (enabled !== 1) return '';

  const server = text.match(/^[ \t]+ProxyServer[ \t]+REG_\w+[ \t]+([^\r\n]+?)[ \t]*$/im)?.[1]?.trim() || '';
  if (!server) return '';
  if (!server.includes('=')) {
    return sanitizeHttpProxyUrl(server, { defaultProtocol: 'http:' });
  }

  const buckets = { https: [], http: [] };
  for (const part of server.split(';')) {
    const m = part.trim().match(/^([a-z0-9]+)\s*=\s*(.+)$/i);
    if (!m) continue;
    const scheme = m[1].toLowerCase();
    if (scheme !== 'https' && scheme !== 'http') continue;
    const clean = sanitizeHttpProxyUrl(m[2].trim(), { defaultProtocol: 'http:' });
    if (clean) buckets[scheme].push(clean);
  }
  return buckets.https[0] || buckets.http[0] || '';
}

export async function detectSystemProxyUrl({
  platform = process.platform,
  env = process.env,
  execFileFn = execFileAsync,
  timeoutMs = 1500
} = {}) {
  if (platform !== 'win32') return '';
  const sysRoot = String(env?.SystemRoot || env?.SYSTEMROOT || 'C:\\Windows').trim();
  const regExe = win32Path.join(sysRoot, 'System32', 'reg.exe');
  try {
    const res = await execFileFn(regExe, ['query', WIN_INET_KEY], {
      timeout: timeoutMs,
      windowsHide: true,
      encoding: 'utf8'
    });
    const stdout = typeof res === 'string' ? res : String(res?.stdout || '');
    return parseWindowsRegProxy(stdout);
  } catch {
    return '';
  }
}

function createAbortError(reason = 'Translation aborted') {
  if (reason instanceof Error && reason.name === 'AbortError') return reason;
  const err = new Error(typeof reason === 'string' ? reason : 'Translation aborted');
  err.name = 'AbortError';
  err.code = 'ABORT_ERR';
  return err;
}

function splitIntoChunks(text, maxChars = DEFAULT_MAX_CHUNK_CHARS) {
  const normalized = String(text ?? '').replace(/\r\n/g, '\n');
  if (normalized.length <= maxChars) return [{ text: normalized, sep: '' }];
  const parts = normalized.split(/(\n{2,})/);
  const out = [];
  for (let i = 0; i < parts.length; i += 2) {
    const para = parts[i] || '';
    const sep = parts[i + 1] || '';
    if (para.length <= maxChars) {
      out.push({ text: para, sep });
    } else {
      let pos = 0;
      while (pos < para.length) {
        let end = Math.min(pos + maxChars, para.length);
        if (end < para.length) {
          const openBrace = para.lastIndexOf('{{', end);
          const closeBrace = openBrace !== -1 ? para.indexOf('}}', openBrace) : -1;
          if (openBrace !== -1 && openBrace < end && (closeBrace === -1 || closeBrace + 2 > end)) {
            if (openBrace > pos) end = openBrace;
            else if (closeBrace !== -1) end = closeBrace + 2;
          }
        }
        out.push({ text: para.slice(pos, end), sep: end >= para.length ? sep : '' });
        pos = end;
      }
    }
  }
  return out;
}

/**
 * Node 24 HTTPS JSON/form request helper using built-in `https.Agent({ proxyEnv, keepAlive: true })`
 * with strict TLS SNI and certificate verification (`rejectUnauthorized: true`).
 */
function httpsPost(urlStr, { headers = {}, body = '', agent, signal, timeoutMs = 8000 } = {}) {
  return new Promise((resolvePromise, rejectPromise) => {
    if (signal?.aborted) {
      rejectPromise(createAbortError(signal.reason));
      return;
    }
    const parsed = new URL(urlStr);
    const bodyBuf = Buffer.from(body, 'utf8');
    let settled = false;
    let timer = null;

    const finish = (err, resObj) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
      if (err) rejectPromise(err);
      else resolvePromise(resObj);
    };

    const req = https.request(
      {
        protocol: parsed.protocol,
        hostname: parsed.hostname,
        port: parsed.port || 443,
        path: `${parsed.pathname}${parsed.search}`,
        method: 'POST',
        servername: parsed.hostname,
        rejectUnauthorized: true,
        agent,
        headers: {
          'Content-Length': bodyBuf.byteLength,
          ...headers
        }
      },
      res => {
        const chunks = [];
        let bytes = 0;
        res.on('data', chunk => {
          bytes += chunk.byteLength;
          if (bytes > 8 * 1024 * 1024) {
            req.destroy(new Error('Translation response exceeded 8 MiB'));
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          finish(null, {
            ok: res.statusCode >= 200 && res.statusCode < 300,
            status: res.statusCode || 0,
            text: () => Promise.resolve(text),
            json: () => Promise.resolve(JSON.parse(text))
          });
        });
        res.on('error', err => finish(err));
      }
    );

    function onAbort() {
      req.destroy(createAbortError(signal?.reason));
      finish(createAbortError(signal?.reason));
    }

    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        const err = Object.assign(new Error(`Translation timed out after ${timeoutMs}ms`), { code: 'TIMEOUT' });
        req.destroy(err);
        finish(err);
      }, timeoutMs);
      timer.unref?.();
    }

    req.on('error', err => finish(err));
    req.end(bodyBuf);
  });
}

export function createTranslatorService({
  dataDir,
  metricsDbPath,
  dbPort = null,
  settings = {},
  fetcher = null,
  detectProxy = detectSystemProxyUrl,
  env = process.env,
  home = homedir(),
  now = Date.now
} = {}) {
  const resolvedDataDir = resolveHyperDataDir({ dataDir, env, home });
  const resolvedDbPath = metricsDbPath || join(resolvedDataDir, 'metrics.db');

  let roDb = null;
  let lookupTupleStmt = null;
  let lookupKeyStmt = null;
  let currentSettings = { ...settings };
  const DEFAULT_CONTEXT_KEY = 'default:0';
  let closed = false;

  // Hot worker-local LRU cache in front of RO SQLite (< 0.05 ms hit)
  const memCache = new Map();
  const MEM_CACHE_MAX = 1024;

  // Agent & proxy pool lifecycle
  let currentAgent = null;
  let directBypassAgent = null;
  let currentAgentSignature = null;
  let cachedSysProxy = { url: '', expiresAt: 0 };

  // Inflight requests: `${contextKey}::${reqId}` -> { id, contextKey, targetId, contextId, controller, conversationId }
  const inflight = new Map();

  // Sticky free transport preference
  let preferredTransport = { name: '', expiresAt: 0 };

  // Batched cache writes sent over MessageChannel to db-worker (sole writer)
  let messagePort = dbPort;
  const pendingWrites = [];
  let flushTimer = null;

  function ensureRoDb() {
    if (roDb) return roDb;
    if (!existsSync(resolvedDbPath)) return null;
    try {
      roDb = new DatabaseSync(resolvedDbPath, { readOnly: true });
      roDb.exec('PRAGMA busy_timeout = 3000; PRAGMA query_only = ON;');
      lookupTupleStmt = roDb.prepare(`
        SELECT translated_text
        FROM translation_cache
        WHERE text_hash = ? AND engine = ? AND model = ? AND target_lang = ? AND category = ?
        ORDER BY updated_at_ms DESC
        LIMIT 1
      `);
      lookupKeyStmt = roDb.prepare(`
        SELECT translated_text
        FROM translation_cache
        WHERE cache_key = ?
        LIMIT 1
      `);
      return roDb;
    } catch {
      roDb = null;
      return null;
    }
  }

  // Pre-warm RO SQLite handle (main.mjs spawns translate-worker strictly after db-worker finishes WAL recovery)
  if (!workerData?.deferRoDbOpen) {
    ensureRoDb();
  }

  function lookupCache({ text, textHash, cacheKey, engine, model, targetLang, category }) {
    const memHit = memCache.get(cacheKey);
    if (memHit !== undefined) {
      memCache.delete(cacheKey);
      memCache.set(cacheKey, memHit);
      return memHit;
    }
    const db = ensureRoDb();
    if (!db) return null;
    try {
      const tupleHit = lookupTupleStmt.get(textHash, engine, model, targetLang, category);
      if (tupleHit?.translated_text) {
        rememberMemCache(cacheKey, tupleHit.translated_text);
        return tupleHit.translated_text;
      }
      const keyHit = lookupKeyStmt.get(cacheKey);
      if (keyHit?.translated_text) {
        rememberMemCache(cacheKey, keyHit.translated_text);
        return keyHit.translated_text;
      }
    } catch {
      // Transient schema or busy read falls back to live translation
    }
    return null;
  }

  function rememberMemCache(cacheKey, translatedText) {
    memCache.delete(cacheKey);
    memCache.set(cacheKey, translatedText);
    while (memCache.size > MEM_CACHE_MAX) {
      memCache.delete(memCache.keys().next().value);
    }
  }

  function flushCacheBatchNow() {
    if (flushTimer) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    if (!pendingWrites.length) return;
    const batch = pendingWrites.splice(0, pendingWrites.length);
    if (messagePort && typeof messagePort.postMessage === 'function') {
      messagePort.postMessage({ type: 'translation:batch', items: batch });
    }
  }

  function queueCacheWrite(entry) {
    rememberMemCache(entry.cacheKey, entry.translatedText);
    pendingWrites.push(entry);
    if (pendingWrites.length >= 16) {
      flushCacheBatchNow();
      return;
    }
    if (!flushTimer) {
      flushTimer = setTimeout(flushCacheBatchNow, CACHE_BATCH_FLUSH_MS);
      flushTimer.unref?.();
    }
  }

  function destroyAgentPool() {
    if (currentAgent) {
      try { currentAgent.destroy(); } catch {}
      currentAgent = null;
    }
    if (directBypassAgent) {
      try { directBypassAgent.destroy(); } catch {}
      directBypassAgent = null;
    }
    currentAgentSignature = null;
  }

  async function resolveAgent(targetUrl = '') {
    const nowMs = Number(now()) || Date.now();
    let proxyUrl = '';
    let explicitProxy = false;
    const rawBypass = currentSettings.proxyEnabled === true
      ? String(currentSettings.proxyBypass || 'localhost,127.0.0.1,::1').trim()
      : String(currentSettings.proxyBypass || env?.NO_PROXY || env?.no_proxy || 'localhost,127.0.0.1,::1').trim();
    const effectiveNoProxy = currentSettings.proxyEnabled === true
      ? sanitizeExplicitNoProxy(rawBypass)
      : rawBypass;

    if (currentSettings.proxyEnabled === true) {
      explicitProxy = true;
      const rawUrl = String(currentSettings.proxyUrl || '').trim();
      if (!rawUrl) {
        throw Object.assign(new Error('Explicit proxy is enabled but proxyUrl is empty'), { code: 'ERR_EXPLICIT_PROXY_INVALID' });
      }
      proxyUrl = sanitizeHttpProxyUrl(rawUrl, { defaultProtocol: 'http:' });
      if (!proxyUrl) {
        // Never silently bypass explicit proxy!
        throw Object.assign(
          new Error(`Explicit proxy URL is invalid or uses unsupported scheme (HTTP/HTTPS required): ${rawUrl}`),
          { code: 'ERR_EXPLICIT_PROXY_UNSUPPORTED' }
        );
      }
    } else {
      if (nowMs >= cachedSysProxy.expiresAt) {
        const detected = await detectProxy({ env });
        cachedSysProxy = { url: detected || '', expiresAt: nowMs + SYSTEM_PROXY_TTL_MS };
      }
      proxyUrl = cachedSysProxy.url;
    }

    const sig = `${explicitProxy ? 'explicit' : 'auto'}|${proxyUrl}|${effectiveNoProxy}`;
    if (!currentAgent || currentAgentSignature !== sig) {
      destroyAgentPool();
      currentAgent = proxyUrl
        ? new https.Agent({
            keepAlive: true,
            proxyEnv: {
              HTTPS_PROXY: proxyUrl,
              HTTP_PROXY: proxyUrl,
              NO_PROXY: effectiveNoProxy
            }
          })
        : new https.Agent({ keepAlive: true });
      currentAgentSignature = sig;
    }

    const bypassedProxy = Boolean(
      proxyUrl && targetUrl && shouldBypassProxy(targetUrl, effectiveNoProxy, { explicitProxy })
    );
    if (bypassedProxy) {
      if (!directBypassAgent) directBypassAgent = new https.Agent({ keepAlive: true });
      return { agent: directBypassAgent, explicitProxy, proxyUrl: '', bypassedProxy: true, signature: sig };
    }

    return { agent: currentAgent, explicitProxy, proxyUrl, bypassedProxy: false, signature: sig };
  }

  async function doFetch(urlStr, opts = {}) {
    if (typeof fetcher === 'function') {
      const { explicitProxy, proxyUrl, bypassedProxy } = await resolveAgent(urlStr);
      return await fetcher(urlStr, { ...opts, explicitProxy, proxyUrl, bypassedProxy });
    }
    const { agent } = await resolveAgent(urlStr);
    return await httpsPost(urlStr, { ...opts, agent });
  }

  async function callGoogleHtml(maskedText, targetLang, signal, timeoutMs) {
    const { google } = mapTargetLang(targetLang);
    const escaped = escapeHtml(maskedText.replace(/\r\n/g, '\n')).replace(/\n/g, '<br>');
    const res = await doFetch(GOOGLE_HTML_URL, {
      headers: {
        'Content-Type': 'application/json+protobuf',
        'X-Goog-API-Key': GOOGLE_HTML_API_KEY,
        'User-Agent': DEFAULT_BROWSER_UA
      },
      body: JSON.stringify([[[escaped], 'auto', google], 'wt_lib']),
      signal,
      timeoutMs
    });
    if (!res?.ok) throw new Error(`Google HTML HTTP ${res?.status || 0}`);
    const data = await res.json();
    const raw = Array.isArray(data?.[0]) ? data[0][0] : (typeof data?.[0] === 'string' ? data[0] : null);
    if (typeof raw !== 'string') throw new Error('Unexpected Google HTML payload');
    return unescapeHtmlOnce(raw.replace(/<br\s*\/?>/gi, '\n'));
  }

  async function callGoogleGtx(maskedText, targetLang, signal, timeoutMs) {
    const { google } = mapTargetLang(targetLang);
    const url = `${GOOGLE_GTX_BASE_URL}?client=gtx&sl=auto&tl=${encodeURIComponent(google)}&dt=t`;
    const res = await doFetch(url, {
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8',
        'User-Agent': DEFAULT_BROWSER_UA
      },
      body: `q=${encodeURIComponent(maskedText.replace(/\r\n/g, '\n'))}`,
      signal,
      timeoutMs
    });
    if (!res?.ok) throw new Error(`Google GTX HTTP ${res?.status || 0}`);
    const data = await res.json();
    if (!Array.isArray(data?.[0])) throw new Error('Unexpected Google GTX payload');
    let out = '';
    for (const seg of data[0]) {
      if (Array.isArray(seg) && typeof seg[0] === 'string') out += seg[0];
    }
    return out;
  }

  async function callEdge(maskedText, targetLang, signal, timeoutMs) {
    const { edge } = mapTargetLang(targetLang);
    const url = `${EDGE_TRANSLATE_BASE_URL}?from=&to=${encodeURIComponent(edge)}&isEnterpriseClient=false`;
    const res = await doFetch(url, {
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': DEFAULT_BROWSER_UA
      },
      body: JSON.stringify([escapeHtml(maskedText.replace(/\r\n/g, '\n'))]),
      signal,
      timeoutMs
    });
    if (!res?.ok) throw new Error(`Edge MT HTTP ${res?.status || 0}`);
    const data = await res.json();
    const raw = Array.isArray(data)
      ? (typeof data[0] === 'string' ? data[0] : data[0]?.translations?.[0]?.text)
      : null;
    if (typeof raw !== 'string') throw new Error('Unexpected Edge MT payload');
    return unescapeHtmlOnce(raw);
  }

  async function translateSegmentWithFailover(segmentText, targetLang, signal) {
    if (shouldSkipTranslation(segmentText, targetLang)) {
      return { text: segmentText, transport: 'skipped' };
    }
    const { masked, tokens } = maskTechnicalMarkdown(segmentText);
    const nowMs = Number(now()) || Date.now();
    const candidates = preferredTransport.name && nowMs < preferredTransport.expiresAt
      ? [preferredTransport.name, ...FREE_TRANSPORTS.filter(t => t !== preferredTransport.name)]
      : [...FREE_TRANSPORTS];

    let lastErr = null;
    let fallbackPartial = null;

    for (let idx = 0; idx < candidates.length; idx++) {
      if (signal?.aborted) throw createAbortError(signal.reason);
      const name = candidates[idx];
      const timeoutMs = idx < candidates.length - 1 ? 4500 : 9000;
      try {
        let translatedMasked;
        if (name === 'google-html') translatedMasked = await callGoogleHtml(masked, targetLang, signal, timeoutMs);
        else if (name === 'google-gtx') translatedMasked = await callGoogleGtx(masked, targetLang, signal, timeoutMs);
        else translatedMasked = await callEdge(masked, targetLang, signal, timeoutMs);

        if (!translatedMasked || !translatedMasked.trim()) {
          throw new Error(`${name} returned empty translation`);
        }
        const unmasked = unmaskTechnicalMarkdown(translatedMasked, tokens);
        if (unmasked.ok) {
          preferredTransport = { name, expiresAt: (Number(now()) || Date.now()) + TRANSPORT_STICKY_MS };
          return { text: unmasked.text, transport: name };
        }
        if (!fallbackPartial) fallbackPartial = { text: unmasked.text, transport: name };
      } catch (err) {
        if (err?.name === 'AbortError' || signal?.aborted) {
          throw createAbortError(signal?.reason || err);
        }
        // Explicit proxy configuration errors must surface directly without silent direct fallback
        if (err?.code === 'ERR_EXPLICIT_PROXY_INVALID' || err?.code === 'ERR_EXPLICIT_PROXY_UNSUPPORTED') {
          throw err;
        }
        lastErr = err;
        if (preferredTransport.name === name) {
          preferredTransport = { name: '', expiresAt: 0 };
        }
      }
    }

    if (fallbackPartial) return fallbackPartial;
    throw lastErr || new Error('All free translation providers failed');
  }

  function normalizeContextKey(contextKey = '', targetId = '', contextId = null) {
    const clean = String(contextKey || '').trim();
    if (clean) return clean;
    if (targetId && Number.isInteger(contextId)) return `${targetId}:${contextId}`;
    return DEFAULT_CONTEXT_KEY;
  }

  async function translateRequest({
    reqId,
    text = '',
    conversationId = '',
    contextKey = '',
    targetId = '',
    contextId = null,
    targetLang: requestedLang = '',
    engine: requestedEngine = '',
    model: requestedModel = '',
    category = 'thinking',
    onChunk
  } = {}) {
    const id = String(reqId || `tr-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`);
    const ctxKey = normalizeContextKey(contextKey, targetId, contextId);
    const sourceText = String(text ?? '');
    const targetLang = mapTargetLang(requestedLang || resolveTranslateTargetLang(currentSettings)).lang;
    const engine = requestedEngine || (currentSettings.betaThinkingEngine === 'ai' ? 'ai' : 'free');
    const model = requestedModel || (engine === 'ai' ? (currentSettings.betaAiTranslateModel || currentSettings.betaAiModel || '') : '');
    const cleanCategory = String(category || 'thinking');

    if (shouldSkipTranslation(sourceText, targetLang)) {
      return {
        ok: true,
        reqId: id,
        conversationId,
        text: sourceText,
        targetLang,
        engine,
        cached: false,
        skipped: true
      };
    }

    const textHash = sha256Hex(sourceText);
    const cacheKey = makeTranslationCacheKey({
      engine,
      model,
      targetLang,
      text: sourceText,
      category: cleanCategory
    });

    const cachedText = lookupCache({
      text: sourceText,
      textHash,
      cacheKey,
      engine,
      model,
      targetLang,
      category: cleanCategory
    });

    if (cachedText !== null) {
      if (typeof onChunk === 'function') {
        onChunk({ reqId: id, conversationId, delta: cachedText, accumulated: cachedText, cached: true });
      }
      return {
        ok: true,
        reqId: id,
        conversationId,
        text: cachedText,
        targetLang,
        engine,
        cached: true,
        skipped: false
      };
    }

    // Honesty guard: never call free Google/Edge MT on an `ai` cache miss or poison the `ai` cache key!
    if (engine === 'ai') {
      return {
        ok: false,
        reqId: id,
        conversationId,
        targetLang,
        engine: 'ai',
        code: 'AI_ENGINE_UNAVAILABLE',
        error: 'AI translation engine is unavailable in Sidecar standalone mode; switch betaThinkingEngine to "free".'
      };
    }

    const inflightKey = `${ctxKey}::${id}`;
    // Cancel any existing inflight request with the same (contextKey, reqId)
    if (inflight.has(inflightKey)) {
      try { inflight.get(inflightKey).controller.abort('superseded'); } catch {}
      inflight.delete(inflightKey);
    }

    const controller = new AbortController();
    inflight.set(inflightKey, {
      id,
      contextKey: ctxKey,
      targetId,
      contextId,
      controller,
      conversationId
    });

    try {
      const segments = splitIntoChunks(sourceText, DEFAULT_MAX_CHUNK_CHARS);
      let accumulated = '';
      let transportUsed = '';

      for (const seg of segments) {
        if (controller.signal.aborted) {
          throw createAbortError('Translation cancelled');
        }
        const { text: segOut, transport } = await translateSegmentWithFailover(seg.text, targetLang, controller.signal);
        if (controller.signal.aborted) {
          throw createAbortError('Translation cancelled');
        }
        transportUsed = transport;
        const delta = `${segOut}${seg.sep}`;
        accumulated += delta;
        if (typeof onChunk === 'function') {
          onChunk({ reqId: id, conversationId, delta, accumulated, cached: false });
        }
      }

      if (accumulated.trim() && !controller.signal.aborted) {
        queueCacheWrite({
          cacheKey,
          textHash,
          engine,
          model,
          targetLang,
          category: cleanCategory,
          translatedText: accumulated,
          updatedAtMs: Number(now()) || Date.now()
        });
      }

      return {
        ok: true,
        reqId: id,
        conversationId,
        text: accumulated,
        targetLang,
        engine,
        transport: transportUsed,
        cached: false,
        skipped: false
      };
    } catch (err) {
      if (err?.name === 'AbortError' || controller.signal.aborted) {
        return { ok: false, reqId: id, conversationId, cancelled: true, code: 'ABORT_ERR', error: 'Translation cancelled' };
      }
      throw err;
    } finally {
      if (inflight.get(inflightKey)?.controller === controller) {
        inflight.delete(inflightKey);
      }
    }
  }

  function cancel({
    reqId = '',
    conversationId = '',
    contextKey = '',
    targetId = '',
    contextId = null,
    clearContextState = false,
    cancelAll = false
  } = {}) {
    const cleanReqId = String(reqId || '').trim();
    const cleanCid = String(conversationId || '').trim();
    const explicitCtxKey = (contextKey && String(contextKey).trim())
      || (targetId && Number.isInteger(contextId) ? `${targetId}:${contextId}` : '');
    let cancelledCount = 0;

    // 1. Scoped reqId cancel: missing/already-finished reqId MUST be a safe no-op (NEVER fall through!)
    if (cleanReqId) {
      for (const [key, entry] of inflight.entries()) {
        if (entry.id !== cleanReqId) continue;
        if (explicitCtxKey && entry.contextKey !== explicitCtxKey) continue;
        try { entry.controller.abort('cancelled'); } catch {}
        inflight.delete(key);
        cancelledCount++;
      }
      return { ok: true, cancelledCount };
    }

    // 2. Scoped conversationId cancel
    if (cleanCid) {
      for (const [key, entry] of inflight.entries()) {
        if (entry.conversationId !== cleanCid) continue;
        if (explicitCtxKey && entry.contextKey !== explicitCtxKey) continue;
        try { entry.controller.abort('conversation_cancelled'); } catch {}
        inflight.delete(key);
        cancelledCount++;
      }
      return { ok: true, cancelledCount };
    }

    // 3. Scoped execution-context cancel (e.g. tab reload / context destroy)
    if (explicitCtxKey) {
      for (const [key, entry] of inflight.entries()) {
        if (entry.contextKey !== explicitCtxKey) continue;
        try { entry.controller.abort('context_destroyed'); } catch {}
        inflight.delete(key);
        cancelledCount++;
      }
      return { ok: true, cancelledCount };
    }

    // 4. Global cancel ONLY when explicitly requested by internal lifecycle (`cancelAll === true`)
    if (cancelAll === true) {
      for (const [key, entry] of inflight.entries()) {
        try { entry.controller.abort('cancelled_all'); } catch {}
        inflight.delete(key);
        cancelledCount++;
      }
      return { ok: true, cancelledCount };
    }

    // Empty `{}` cancel request without scope is a safe no-op
    return { ok: true, cancelledCount: 0, noop: true };
  }

  function switchConversation(nextConversationId = '', { prevConversationId = '', contextKey = '', targetId = '', contextId = null } = {}) {
    const ctxKey = normalizeContextKey(contextKey, targetId, contextId);
    const cleanPrev = String(prevConversationId || '').trim();
    if (cleanPrev && cleanPrev !== String(nextConversationId || '').trim()) {
      cancel({ conversationId: cleanPrev, contextKey: ctxKey });
    }
    return { ok: true, activeConversationId: String(nextConversationId || '').trim() };
  }

  function updateSettings(nextSettings = {}) {
    const prevProxyKey = `${currentSettings.proxyEnabled}|${currentSettings.proxyUrl}|${currentSettings.proxyBypass}`;
    currentSettings = { ...currentSettings, ...nextSettings };
    const nextProxyKey = `${currentSettings.proxyEnabled}|${currentSettings.proxyUrl}|${currentSettings.proxyBypass}`;
    if (prevProxyKey !== nextProxyKey) {
      destroyAgentPool();
      cachedSysProxy = { url: '', expiresAt: 0 };
    }
    if (currentSettings.betaThinkingTranslate === false) {
      cancel({ cancelAll: true });
    }
    return { ok: true, proxyPoolReset: prevProxyKey !== nextProxyKey };
  }

  function setDbPort(port) {
    messagePort = port;
    if (pendingWrites.length > 0) flushCacheBatchNow();
  }

  function getAgentState() {
    return {
      hasAgent: Boolean(currentAgent),
      signature: currentAgentSignature,
      inflightCount: inflight.size,
      memCacheSize: memCache.size
    };
  }

  function close() {
    if (closed) return;
    closed = true;
    cancel({ cancelAll: true });
    if (flushTimer) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    flushCacheBatchNow();
    if (messagePort) {
      try { messagePort.close?.(); } catch {}
      messagePort = null;
    }
    destroyAgentPool();
    if (roDb) {
      try { roDb.close(); } catch {}
      roDb = null;
    }
  }

  return {
    translateRequest,
    cancel,
    switchConversation,
    updateSettings,
    setDbPort,
    flushCacheBatchNow,
    resolveAgent,
    getAgentState,
    close
  };
}

// Worker thread runtime entrypoint
if (!isMainThread && parentPort) {
  const service = createTranslatorService(workerData || {});

  parentPort.on('message', async msg => {
    if (!msg || typeof msg !== 'object') return;

    if (msg.type === 'init:dbPort' && msg.port) {
      service.setDbPort(msg.port);
      if (msg.id !== undefined) {
        parentPort.postMessage({ id: msg.id, ok: true, result: { attached: true } });
      }
      return;
    }

    const { id, action, payload = {} } = msg;
    try {
      let result;
      switch (action) {
        case 'translate.request': {
          const pushTarget = {
            ...(payload?.targetId ? { targetId: payload.targetId } : {}),
            ...(Number.isInteger(payload?.contextId) ? { contextId: payload.contextId } : {})
          };
          result = await service.translateRequest({
            ...payload,
            onChunk(chunk) {
              parentPort.postMessage({ type: 'push', event: 'translate:chunk', data: chunk, ...pushTarget });
            }
          });
          if (result.ok) {
            parentPort.postMessage({
              type: 'push',
              event: 'translate:done',
              ...pushTarget,
              data: {
                reqId: result.reqId,
                conversationId: result.conversationId,
                text: result.text,
                cached: result.cached,
                skipped: result.skipped,
                targetLang: result.targetLang,
                engine: result.engine
              }
            });
          } else if (!result.cancelled && !result.dropped) {
            parentPort.postMessage({
              type: 'push',
              event: 'translate:error',
              ...pushTarget,
              data: {
                reqId: result.reqId,
                conversationId: result.conversationId,
                code: result.code || 'ERR_TRANSLATE',
                error: result.error || 'Translation failed'
              }
            });
          }
          break;
        }
        case 'translate.cancel':
          result = service.cancel(payload);
          break;
        case 'conversation.switch':
          result = service.switchConversation(payload.conversationId, payload);
          break;
        case 'settings.update':
          result = service.updateSettings(payload);
          break;
        case 'shutdown':
          service.close();
          result = { ok: true };
          break;
        default:
          throw new Error(`Unknown translate-worker action: ${action}`);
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
      if (action === 'translate.request' && payload?.reqId) {
        parentPort.postMessage({
          type: 'push',
          event: 'translate:error',
          ...(payload?.targetId ? { targetId: payload.targetId } : {}),
          ...(Number.isInteger(payload?.contextId) ? { contextId: payload.contextId } : {}),
          data: {
            reqId: payload.reqId,
            conversationId: payload.conversationId || '',
            code: err?.code || 'ERR_TRANSLATE',
            error: err?.message || String(err)
          }
        });
      }
      if (id !== undefined) {
        parentPort.postMessage({
          id,
          ok: false,
          error: err?.message || String(err),
          code: err?.code || 'ERR_TRANSLATE_WORKER'
        });
      }
    }
  });
}
