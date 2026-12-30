import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/;

export const SUPPORTED_LANGUAGES = Object.freeze([
  'zh-CN', 'zh-TW', 'en', 'fr', 'ja', 'ko', 'de', 'es', 'ru', 'vi', 'pt-BR', 'tr', 'th'
]);
export const OVERVIEW_RANGE_OPTIONS = Object.freeze([
  'weeklyQuota', 'today', '24h', 'yesterday', 'week', '7d', 'month', '30d', 'all'
]);
export const PRICING_MODES = Object.freeze(['standard', 'promo']);
export const TOKEN_UNITS = Object.freeze(['compact', 'zh']);
export const USER_BUBBLE_PRESETS = Object.freeze(['accent', 'slate', 'ocean', 'sage', 'sand', 'plum', 'custom']);
export const WORKING_BEAM_PALETTES = Object.freeze(['gemini', 'aurora', 'colorful', 'neon', 'accent', 'quota']);
export const SIDEBAR_BEAM_PALETTES = Object.freeze(['sync', 'gemini', 'aurora', 'colorful', 'neon', 'accent']);
export const SIDEBAR_BEAM_STYLES = Object.freeze(['sweep', 'pulse-inner', 'pulse-outside']);
export const COMPOSER_INDICATOR_TONES = Object.freeze(['semantic', 'muted']);
export const THINKING_TRANSLATE_ENGINES = Object.freeze(['free', 'ai']);
export const THINKING_DISPLAY_MODES = Object.freeze(['replace', 'bilingual']);
export const THINKING_TRIGGER_MODES = Object.freeze(['auto', 'manual']);
export const AUTO_ALLOW_SCOPES = Object.freeze(['once', 'session']);
export const CURRENCIES = Object.freeze([
  'USD', 'CNY', 'HKD', 'TWD', 'EUR', 'GBP', 'JPY', 'KRW', 'THB', 'SGD', 'CAD', 'AUD', 'BRL', 'TRY', 'VND', 'RUB'
]);

// Exact active defaults matching user's 25 enabled features in agy-powertools settings.json
export const DEFAULT_SETTINGS = Object.freeze({
  enabled: true,

  // #1 Custom font
  customFont: 'Maple Mono Normal NF CN',
  customFontWeight: 0,
  compact: false,

  // #2 User bubble tint
  userBubbleTint: true,
  userBubblePreset: 'accent',
  userBubbleColor: '#2F75C3',
  userBubbleStrength: 20,

  // #3 Stage updates & #4 Efficient IO
  stageUpdates: true,
  efficientIO: true,

  // #5 Single wavy strikethrough
  singleWavyStrikethrough: true,

  // #6 Composer working beam & #7 Sidebar running beam
  animationFps: 0,
  composerWorkingBeam: true,
  composerWorkingBeamPalette: 'gemini',
  composerWorkingBeamSpeed: 100,
  composerWorkingBeamThickness: 100,
  sidebarRunningBeam: true,
  sidebarRunningBeamPalette: 'sync',
  sidebarRunningBeamStyle: 'sweep',
  sidebarRunningBeamSpeed: 100,
  sidebarHideNativeSpinner: false,

  // #8 Task progress card
  progress: true,
  progressOrb: false,

  // #9 Context ring, #10 Speed stats, #11 Composer quota
  contextRing: true,
  contextLimit: 0,
  sessionContextLimit: false,
  speedStats: true,
  composerIndicatorTone: 'semantic',
  composerIndicatorCompact: false,
  composerQuota: true,
  composerQuotaWindow: 'both',
  hideClaudeQuota: true,

  // #12 Paste collapse & #13 SSH command paste
  pasteCollapse: true,
  pasteCollapseThreshold: 1000,
  sshCommandPaste: true,

  // #14 Auto-allow guard
  autoAllow: true,
  autoAllowScope: 'session',
  autoAllowTurboOnly: true,

  // #15 Timing, #16 Tool details, #17 Turn meta, #18 Branching, #19 Message edit, #20 Subagent telemetry
  timing: true,
  toolDetails: true,
  turnMeta: true,
  responseBranch: true,
  messageEdit: true,
  subagentTelemetry: true,

  // #21 Thinking translator
  betaThinkingTranslate: true,
  betaActivityTranslate: false,
  betaSidebarTitleTranslate: false,
  betaThinkingEngine: 'free',
  betaTranslateTargetLang: '',
  betaThinkingDisplay: 'replace',
  betaThinkingTrigger: 'auto',
  betaAiModel: '',
  betaAiTranslateModel: '',
  betaAiTranslateEffort: '',

  // #22 Smart overview keep-open & #23 Overview quota card
  keepOverviewOpen: true,
  pinOverview: false,
  overviewQuota: true,
  overviewCodexQuota: false,

  // #24 File context menu
  fileContextMenu: true,

  // #25 Dashboard, CLI usage, pricing, localization & proxy
  includeCliUsage: true,
  language: 'zh-CN',
  localizeHostUi: false,
  overviewRange: 'weeklyQuota',
  pricingMode: 'standard',
  tokenUnit: 'compact',
  currency: 'USD',
  proxyEnabled: false,
  proxyUrl: '',
  proxyBypass: 'localhost,127.0.0.1,::1',
  proxyForceHttp1: false,
  autoCheckUpdates: true
});

export const DEFAULT_STAGE_UPDATES_RULE = `# Stage Progress Updates

When executing multi-step tasks involving tool calls:

1. **Before the first substantial tool batch**: Output one concise sentence in the user's language stating the immediate action and its goal.
2. **At meaningful milestones or direction shifts**: Output one or two concise sentences summarizing the verified finding and the exact next step, then continue execution immediately without waiting.
3. **Zero noise**: Never narrate every single command or file read, never expose internal chain-of-thought reasoning, and keep simple 1–2 lookup answers direct without filler preambles.
4. **\`agy-ember\` Mode B Relay Compatibility**:
   - When an active long task receives \`[EMBER REAL-TIME CONTEXT AWARENESS]\` and sets \`next_action: relay\` in \`scratch/anchor.md\`, emit one brief progress handoff note and naturally end the turn (call no more tools) so \`agy-ember\` can compact and auto-resume cleanly.
   - On \`[ANCHOR SILENT FLUSH]\`, update the anchor silently and continue normal execution without stopping early or prompting the user to run manual \`/compact\`.
`;

export const DEFAULT_EFFICIENT_IO_RULE = `# Efficient I/O & Parallel Batching

Minimize round-trips and cloud review overhead on every turn:

1. **Native Read & Parallel Batching**:
   - Prefer the native \`read_file\` tool (zero cloud command review). Read 150–200 lines per window, merge targets within 200 lines into a single read, read files under 300 lines whole, and never re-read unchanged files.
   - Issue all independent file reads, searches, and non-overlapping file edits in parallel within the same turn.
2. **Targeted Code Discovery**:
   - Locate symbols with \`grep -rn 'Pattern' <SourceDir>\` scoped to explicit source directories (never scan \`.\` or build artifacts), then batch \`read_file\` calls in the next turn.
   - List tracked or directory files with \`git ls-files\` or \`ls\`.
3. **Clean Command Discipline**:
   - Run read-only whitelisted inspection commands (\`ls\`, \`cat\`, \`head\`, \`tail\`, \`wc\`, \`grep\`, \`diff\`, \`stat\`, \`du\`, \`jq\`, \`which\`, \`pwd\`, \`echo\`, \`basename\`, \`dirname\`, \`realpath\`, and read-only \`git status\`/\`diff\`/\`log\`/\`show\`/\`ls-files\`/\`rev-parse\` with long flags like \`--stat\` and \`--max-count=5\`) as single bare invocations without chaining, pipes, redirection, subshells, \`cd\`, or inline environment prefixes.
   - Always use relative paths (without \`..\`) inside the active workspace; quote globs, regexes, and any external paths.
   - Combine dependent build/test steps that require command review into a single invocation with \`&&\` (or \`;\` when later checks must still run) and keep output concise.
4. **Focused Edits**:
   - Use \`edit_file\` directly when a \`grep\` line match uniquely identifies the target, and combine multiple edits to the same file into one \`Edits\` call.
`;

export const DEFAULT_BRANCH_SKILL = `---
name: branch-session
description: Create a new conversation from the complete local transcript through a selected turn.
---

# Session Branching

When the user invokes \`/branch-session\` or asks to branch the current conversation from a specific turn:

1. Use Antigravity's native **Fork conversation** action (localized to the user's UI language) in the conversation menu or turn toolbar (\`agy-hyper\` \`#18 responseBranch\`). This invokes native \`ForkConversation\` (or \`trajectoryType: 22\` side-question fallback only when the conversation has invoked subagents) with the active workspace.
2. The native fork inherits stored conversation steps and generation metadata up to the selected turn without sending a new model prompt or mutating workspace files.
3. Never substitute a summary, replayed prompt, or \`startConversation\` for a true conversation fork unless the user explicitly asks to export a Markdown transcript.
`;

const RULE_SYNC_ITEMS = Object.freeze([
  Object.freeze({
    settingKey: 'stageUpdates',
    relPath: join('rules', 'stage-updates.md'),
    templateKey: 'stage-updates.md',
    fallbackContent: DEFAULT_STAGE_UPDATES_RULE
  }),
  Object.freeze({
    settingKey: 'efficientIO',
    relPath: join('rules', 'efficient-io.md'),
    templateKey: 'efficient-io.md',
    fallbackContent: DEFAULT_EFFICIENT_IO_RULE
  }),
  Object.freeze({
    settingKey: 'responseBranch',
    relPath: join('skills', 'branch-session', 'SKILL.md'),
    templateKey: 'branch-session-SKILL.md',
    fallbackContent: DEFAULT_BRANCH_SKILL
  })
]);

export function resolveAppDataDir({ env = process.env, home = homedir() } = {}) {
  if (typeof env?.ANTIGRAVITY_APP_DATA_DIR === 'string' && env.ANTIGRAVITY_APP_DATA_DIR.trim()) {
    return resolve(env.ANTIGRAVITY_APP_DATA_DIR.trim());
  }
  return join(resolve(home), '.gemini', 'antigravity');
}

export function resolveHyperDataDir({ dataDir, env = process.env, home = homedir() } = {}) {
  if (typeof dataDir === 'string' && dataDir.trim()) return resolve(dataDir.trim());
  if (typeof env?.AGY_HYPER_DATA_DIR === 'string' && env.AGY_HYPER_DATA_DIR.trim()) {
    return resolve(env.AGY_HYPER_DATA_DIR.trim());
  }
  return join(resolveAppDataDir({ env, home }), 'plugin_data', 'agy-hyper');
}

export function atomicWriteText(targetPath, content, { mode = 0o600 } = {}) {
  const dir = dirname(targetPath);
  mkdirSync(dir, { recursive: true });
  const tmpPath = `${targetPath}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(tmpPath, content, { encoding: 'utf8', mode });
  try {
    renameSync(tmpPath, targetPath);
  } catch (err) {
    if (err && ['EPERM', 'EACCES', 'EBUSY', 'EEXIST'].includes(err.code)) {
      try {
        writeFileSync(targetPath, content, { encoding: 'utf8', mode });
        rmSync(tmpPath, { force: true });
        return;
      } catch (innerErr) {
        try { rmSync(tmpPath, { force: true }); } catch {}
        throw innerErr;
      }
    }
    try { rmSync(tmpPath, { force: true }); } catch {}
    throw err;
  }
}

export function atomicWriteJson(targetPath, value, options = {}) {
  atomicWriteText(targetPath, `${JSON.stringify(value, null, 2)}\n`, options);
}

function clampInt(val, min, max, fallback) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

export function sanitizeSettingsPatch(patch, base = DEFAULT_SETTINGS) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return { ...base };
  const next = { ...base };

  const boolKeys = [
    'enabled', 'compact', 'userBubbleTint', 'stageUpdates', 'efficientIO',
    'singleWavyStrikethrough', 'composerWorkingBeam', 'sidebarRunningBeam',
    'sidebarHideNativeSpinner', 'progress', 'progressOrb', 'contextRing',
    'sessionContextLimit', 'speedStats', 'composerIndicatorCompact',
    'composerQuota', 'hideClaudeQuota', 'pasteCollapse', 'sshCommandPaste',
    'autoAllow', 'autoAllowTurboOnly', 'timing', 'toolDetails', 'turnMeta',
    'responseBranch', 'messageEdit', 'subagentTelemetry', 'betaThinkingTranslate',
    'betaActivityTranslate', 'betaSidebarTitleTranslate', 'keepOverviewOpen',
    'pinOverview', 'overviewQuota', 'overviewCodexQuota', 'fileContextMenu',
    'includeCliUsage', 'localizeHostUi', 'proxyEnabled', 'proxyForceHttp1', 'autoCheckUpdates'
  ];

  for (const key of boolKeys) {
    if (typeof patch[key] === 'boolean') next[key] = patch[key];
  }

  if (typeof patch.customFont === 'string' && patch.customFont.length <= 160 && !CONTROL_CHARS_RE.test(patch.customFont)) {
    next.customFont = patch.customFont.trim();
  }
  if (patch.customFontWeight !== undefined) {
    next.customFontWeight = clampInt(patch.customFontWeight, 0, 900, next.customFontWeight);
  }
  if (USER_BUBBLE_PRESETS.includes(patch.userBubblePreset)) next.userBubblePreset = patch.userBubblePreset;
  if (typeof patch.userBubbleColor === 'string' && HEX_COLOR_RE.test(patch.userBubbleColor.trim())) {
    next.userBubbleColor = patch.userBubbleColor.trim().toUpperCase();
  }
  if (patch.userBubbleStrength !== undefined) {
    next.userBubbleStrength = clampInt(patch.userBubbleStrength, 0, 100, next.userBubbleStrength);
  }
  if (patch.animationFps !== undefined) {
    next.animationFps = clampInt(patch.animationFps, 0, 240, next.animationFps);
  }
  if (WORKING_BEAM_PALETTES.includes(patch.composerWorkingBeamPalette)) {
    next.composerWorkingBeamPalette = patch.composerWorkingBeamPalette;
  }
  if (patch.composerWorkingBeamSpeed !== undefined) {
    next.composerWorkingBeamSpeed = clampInt(patch.composerWorkingBeamSpeed, 25, 300, next.composerWorkingBeamSpeed);
  }
  if (patch.composerWorkingBeamThickness !== undefined) {
    next.composerWorkingBeamThickness = clampInt(patch.composerWorkingBeamThickness, 50, 250, next.composerWorkingBeamThickness);
  }
  if (SIDEBAR_BEAM_PALETTES.includes(patch.sidebarRunningBeamPalette)) {
    next.sidebarRunningBeamPalette = patch.sidebarRunningBeamPalette;
  }
  if (SIDEBAR_BEAM_STYLES.includes(patch.sidebarRunningBeamStyle)) {
    next.sidebarRunningBeamStyle = patch.sidebarRunningBeamStyle;
  }
  if (patch.sidebarRunningBeamSpeed !== undefined) {
    next.sidebarRunningBeamSpeed = clampInt(patch.sidebarRunningBeamSpeed, 25, 300, next.sidebarRunningBeamSpeed);
  }
  if (patch.contextLimit !== undefined) {
    next.contextLimit = clampInt(patch.contextLimit, 0, 10_000_000, next.contextLimit);
  }
  if (COMPOSER_INDICATOR_TONES.includes(patch.composerIndicatorTone)) {
    next.composerIndicatorTone = patch.composerIndicatorTone;
  }
  if (['5h', 'weekly', 'both', 'auto'].includes(patch.composerQuotaWindow)) {
    next.composerQuotaWindow = patch.composerQuotaWindow;
  }
  if (patch.pasteCollapseThreshold !== undefined) {
    next.pasteCollapseThreshold = clampInt(patch.pasteCollapseThreshold, 100, 1_000_000, next.pasteCollapseThreshold);
  }
  if (AUTO_ALLOW_SCOPES.includes(patch.autoAllowScope)) {
    next.autoAllowScope = patch.autoAllowScope;
  }
  if (THINKING_TRANSLATE_ENGINES.includes(patch.betaThinkingEngine)) {
    next.betaThinkingEngine = patch.betaThinkingEngine;
  }
  if (typeof patch.betaTranslateTargetLang === 'string') {
    const cleanLang = patch.betaTranslateTargetLang.trim();
    if (cleanLang === '' || SUPPORTED_LANGUAGES.includes(cleanLang)) {
      next.betaTranslateTargetLang = cleanLang;
    }
  }
  if (THINKING_DISPLAY_MODES.includes(patch.betaThinkingDisplay)) {
    next.betaThinkingDisplay = patch.betaThinkingDisplay;
  }
  if (THINKING_TRIGGER_MODES.includes(patch.betaThinkingTrigger)) {
    next.betaThinkingTrigger = patch.betaThinkingTrigger;
  }
  for (const strKey of ['betaAiModel', 'betaAiTranslateModel', 'betaAiTranslateEffort']) {
    if (typeof patch[strKey] === 'string' && patch[strKey].length <= 240 && !CONTROL_CHARS_RE.test(patch[strKey])) {
      next[strKey] = patch[strKey].trim();
    }
  }
  if (SUPPORTED_LANGUAGES.includes(patch.language)) next.language = patch.language;
  if (OVERVIEW_RANGE_OPTIONS.includes(patch.overviewRange)) next.overviewRange = patch.overviewRange;
  if (PRICING_MODES.includes(patch.pricingMode)) next.pricingMode = patch.pricingMode;
  if (TOKEN_UNITS.includes(patch.tokenUnit)) next.tokenUnit = patch.tokenUnit;
  if (CURRENCIES.includes(patch.currency)) next.currency = patch.currency;

  if (typeof patch.proxyUrl === 'string' && patch.proxyUrl.length <= 512 && !CONTROL_CHARS_RE.test(patch.proxyUrl)) {
    next.proxyUrl = patch.proxyUrl.trim();
  }
  if (typeof patch.proxyBypass === 'string' && patch.proxyBypass.length <= 1024 && !CONTROL_CHARS_RE.test(patch.proxyBypass)) {
    next.proxyBypass = patch.proxyBypass.trim();
  }

  return next;
}

export function resolveTranslateTargetLang(settings = DEFAULT_SETTINGS) {
  if (settings?.betaTranslateTargetLang && SUPPORTED_LANGUAGES.includes(settings.betaTranslateTargetLang)) {
    return settings.betaTranslateTargetLang;
  }
  if (settings?.language && SUPPORTED_LANGUAGES.includes(settings.language)) {
    return settings.language;
  }
  return 'zh-CN';
}

const DEFAULT_PLUGIN_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

function isHyperPluginRoot(dir) {
  if (!dir) return false;
  try {
    const manifestPath = join(dir, 'plugin.json');
    if (!existsSync(manifestPath)) return false;
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    return manifest?.name === 'agy-hyper';
  } catch {
    return false;
  }
}

export function syncOptionalPluginFiles(settings, { dataDir, pluginDir = DEFAULT_PLUGIN_DIR } = {}) {
  if (!pluginDir || !isHyperPluginRoot(pluginDir)) return { synced: false, changes: [] };
  const templateDir = join(dataDir, 'rule-templates');
  mkdirSync(templateDir, { recursive: true });
  const masterEnabled = settings?.enabled !== false;
  const changes = [];

  for (const item of RULE_SYNC_ITEMS) {
    const targetPath = join(pluginDir, item.relPath);
    const savedTemplatePath = join(templateDir, item.templateKey);
    const shouldExist = masterEnabled && settings?.[item.settingKey] !== false;

    if (existsSync(targetPath)) {
      try {
        const currentContent = readFileSync(targetPath, 'utf8');
        if (currentContent.trim()) {
          atomicWriteText(savedTemplatePath, currentContent);
        }
      } catch { /* Best-effort template backup. */ }
    }

    if (shouldExist) {
      if (!existsSync(targetPath)) {
        let restoreContent = item.fallbackContent;
        if (existsSync(savedTemplatePath)) {
          try {
            const cached = readFileSync(savedTemplatePath, 'utf8');
            if (cached.trim()) restoreContent = cached;
          } catch {}
        }
        atomicWriteText(targetPath, restoreContent, { mode: 0o644 });
        changes.push({ key: item.settingKey, action: 'restored', path: targetPath });
      }
    } else if (existsSync(targetPath)) {
      try {
        unlinkSync(targetPath);
        changes.push({ key: item.settingKey, action: 'removed', path: targetPath });
      } catch { /* Ignore transient lock. */ }
    }
  }

  return { synced: true, changes };
}

export function createSettingsStore({
  dataDir,
  pluginDir = DEFAULT_PLUGIN_DIR,
  syncRules = true,
  env = process.env,
  home = homedir()
} = {}) {
  const resolvedDataDir = resolveHyperDataDir({ dataDir, env, home });
  const settingsPath = join(resolvedDataDir, 'settings.json');
  const listeners = new Set();
  let cached = null;

  function load() {
    if (!existsSync(settingsPath)) {
      cached = { ...DEFAULT_SETTINGS };
      return cached;
    }
    try {
      const raw = JSON.parse(readFileSync(settingsPath, 'utf8'));
      cached = sanitizeSettingsPatch(raw, DEFAULT_SETTINGS);
    } catch {
      cached = { ...DEFAULT_SETTINGS };
    }
    return cached;
  }

  function get() {
    if (!cached) load();
    return { ...cached };
  }

  function set(patch, { syncFiles = syncRules } = {}) {
    const prev = get();
    const next = sanitizeSettingsPatch(patch, prev);
    atomicWriteJson(settingsPath, next);
    cached = next;

    const ruleKeysChanged =
      prev.enabled !== next.enabled
      || prev.stageUpdates !== next.stageUpdates
      || prev.efficientIO !== next.efficientIO
      || prev.responseBranch !== next.responseBranch;

    if (syncFiles && ruleKeysChanged) {
      syncOptionalPluginFiles(next, { dataDir: resolvedDataDir, pluginDir });
    }

    for (const listener of listeners) {
      try { listener({ ...next }, { ...prev }); } catch {}
    }
    return { ...next };
  }

  function reset({ syncFiles = syncRules } = {}) {
    return set({ ...DEFAULT_SETTINGS }, { syncFiles });
  }

  function subscribe(fn) {
    if (typeof fn !== 'function') return () => {};
    listeners.add(fn);
    return () => { listeners.delete(fn); };
  }

  return {
    dataDir: resolvedDataDir,
    settingsPath,
    get,
    set,
    reset,
    reload: () => { cached = null; return get(); },
    subscribe,
    syncRulesNow: () => syncOptionalPluginFiles(get(), { dataDir: resolvedDataDir, pluginDir })
  };
}
