// File context menu actions (#24) & paste-collapse storage (#12):
// Cached Open With discovery (VS Code, Cursor, Zed, JetBrains, Terminal with :line:col),
// native reveal, CF_HDROP clipboard file-object copy, strict execFile({ shell: false }),
// fs.realpathSync containment, blocking \\.\, \\?\, external UNC \\server\share,
// outside-workspace reparse points, shell metacharacters, and executable launch.
// Zero external dependencies.

import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import * as fsp from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { PASTE_MAX_FILE_BYTES } from './protocol.mjs';

const execFileAsync = promisify(execFile);

const OPEN_WITH_CACHE_TTL_MS = 60_000;
const PASTE_BASE64_MAX_LENGTH = Math.ceil(PASTE_MAX_FILE_BYTES / 3) * 4;
const PASTE_FILE_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;
const PASTE_DIR_MAX_BYTES = 256 * 1024 * 1024;

// Strict security patterns
const SHELL_METACHAR_RE = /[;&|<>`\r\n\0]|\$\(/;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const WIN_DEVICE_PREFIX_RE = /^(?:\\\\[.?]\\|\/\/[.?]\/)/;
const UNC_PREFIX_RE = /^(?:\\\\|\/\/)[^\\/]+/;
const WIN_RESERVED_DEVICE_SEGMENT_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i;
const TRAVERSAL_SEGMENT_RE = /(?:^|[\\/])\.\.(?:[\\/]|$)/;
const BLOCKED_WIN_RUNNABLE_EXT_RE = /\.(?:exe|cmd|bat|com|ps1|vbs|vbe|js|jse|wsf|wsh|hta|scr|msi|msp|lnk|reg|pif|cpl)$/i;
const BLOCKED_SHELL_APP_RE = /(?:^|[\\/])(?:cmd|powershell|pwsh|wscript|cscript|mshta|rundll32|regsvr32)(?:\.exe)?$/i;

export const ALLOWED_FILE_ACTIONS = Object.freeze([
  'open',
  'reveal',
  'copy',
  'openWith',
  'attach',
  'path',
  'savePastedText'
]);
const ALLOWED_ACTION_SET = new Set(ALLOWED_FILE_ACTIONS);

const ATTACH_MEDIA_MIME = new Map([
  ['.png', { mimeType: 'image/png', kind: 'media' }],
  ['.jpg', { mimeType: 'image/jpeg', kind: 'media' }],
  ['.jpeg', { mimeType: 'image/jpeg', kind: 'media' }],
  ['.gif', { mimeType: 'image/gif', kind: 'media' }],
  ['.webp', { mimeType: 'image/webp', kind: 'media' }],
  ['.bmp', { mimeType: 'image/bmp', kind: 'media' }],
  ['.pdf', { mimeType: 'application/pdf', kind: 'doc' }],
  ['.docx', { mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', kind: 'doc' }],
  ['.xlsx', { mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', kind: 'doc' }],
  ['.pptx', { mimeType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation', kind: 'doc' }]
]);

function securityError(code, message) {
  return Object.assign(new Error(message), { code });
}

/**
 * Normalizes file action + appId before security checks so `openWith` default/explorer
 * paths are subject to the exact same executable/script & containment rules as `open`/`reveal`.
 */
export function normalizeFileAction(rawAction = '', rawAppId = '') {
  const action = String(rawAction || '').trim();
  const appId = String(rawAppId || '').trim();
  if (action === 'openWith') {
    if (!appId || appId === 'default') {
      return { action: 'open', appId: '' };
    }
    if (appId === 'explorer') {
      return { action: 'reveal', appId: '' };
    }
  }
  return { action, appId };
}

/**
 * Parses `:line:col` or `#L12C3` / `#L12-L20` anchors from a `file://` URI or local path.
 */
export function parseUriLineAnchor(rawInput = '') {
  if (typeof rawInput !== 'string') {
    throw securityError('ERR_INVALID_PATH', 'Path or URI must be a string');
  }
  if (CONTROL_CHAR_RE.test(rawInput) || SHELL_METACHAR_RE.test(rawInput)) {
    throw securityError('ERR_SHELL_METACHAR', 'Blocked shell metacharacter or control character in file path');
  }

  let input = rawInput.trim();
  if (!input) {
    throw securityError('ERR_INVALID_PATH', 'Empty file path');
  }

  let line = null;
  let column = null;

  const hashIdx = input.indexOf('#');
  if (hashIdx >= 0) {
    const frag = input.slice(hashIdx + 1);
    input = input.slice(0, hashIdx);
    const m = frag.match(/^L?(\d+)(?:C(\d+)|:(\d+))?(?:-L?\d+(?:C\d+|:\d+)?)?$/i);
    if (m) {
      line = Number(m[1]);
      const colRaw = m[2] || m[3];
      column = colRaw ? Number(colRaw) : null;
    }
  }

  // Match trailing :line or :line:col on the filename segment only (preserving drive letters & URI scheme)
  const lastSep = Math.max(input.lastIndexOf('/'), input.lastIndexOf('\\'));
  const prefix = lastSep >= 0 ? input.slice(0, lastSep + 1) : '';
  const tail = lastSep >= 0 ? input.slice(lastSep + 1) : input;
  const colonMatch = tail.match(/^([^:]+):(\d+)(?::(\d+))?$/);
  if (colonMatch && !(prefix === '' && /^[a-zA-Z]$/.test(colonMatch[1]))) {
    input = `${prefix}${colonMatch[1]}`;
    if (line === null) {
      line = Number(colonMatch[2]);
      column = colonMatch[3] ? Number(colonMatch[3]) : null;
    }
  }

  return {
    cleanInput: input,
    line: Number.isInteger(line) && line > 0 ? line : null,
    column: Number.isInteger(column) && column > 0 ? column : null
  };
}

function isStrictContainedInRoot(realRoot, realTarget, platform = process.platform) {
  const normRoot = platform === 'win32' ? realRoot.toLowerCase() : realRoot;
  const normTarget = platform === 'win32' ? realTarget.toLowerCase() : realTarget;
  if (normTarget === normRoot) return true;
  const rel = relative(normRoot, normTarget);
  if (!rel || isAbsolute(rel)) return false;
  if (rel === '..' || rel.startsWith(`..${sep}`) || rel.startsWith('../') || rel.startsWith('..\\')) {
    return false;
  }
  return true;
}

/**
 * Validates, resolves via `realpathSync.native`, and authorizes a local path/URI
 * against device paths, UNC shares, traversal, shell metachars, and workspace roots.
 */
export function authorizeAndResolveFilePath(rawInput, {
  action = 'open',
  appId = '',
  allowedActions = ALLOWED_ACTION_SET,
  workspaceRoots = [],
  requireWorkspaceContainment = true,
  platform = process.platform
} = {}) {
  if (!ALLOWED_ACTION_SET.has(action) || (allowedActions && !allowedActions.has(action))) {
    throw securityError('ERR_ACTION_UNAUTHORIZED', `File action is not authorized: ${action}`);
  }
  const normalized = normalizeFileAction(action, appId);
  if (!ALLOWED_ACTION_SET.has(normalized.action) || (allowedActions && !allowedActions.has(normalized.action))) {
    throw securityError('ERR_ACTION_UNAUTHORIZED', `Normalized file action is not authorized: ${normalized.action}`);
  }

  const { cleanInput, line, column } = parseUriLineAnchor(rawInput);

  // Block device paths \\.\ and \\?\ before any normalization folds them!
  if (WIN_DEVICE_PREFIX_RE.test(cleanInput)) {
    throw securityError('ERR_DEVICE_PATH_BLOCKED', 'Windows device and extended-length prefixes (\\\\.\\, \\\\?\\) are blocked');
  }

  // Block raw traversal segments before URL/path resolution folds `..`
  let decodedProbe = cleanInput;
  try {
    decodedProbe = decodeURIComponent(cleanInput);
  } catch {}
  if (CONTROL_CHAR_RE.test(decodedProbe) || SHELL_METACHAR_RE.test(decodedProbe)) {
    throw securityError('ERR_SHELL_METACHAR', 'Blocked shell metacharacter after percent-decoding');
  }
  if (WIN_DEVICE_PREFIX_RE.test(decodedProbe)) {
    throw securityError('ERR_DEVICE_PATH_BLOCKED', 'Blocked encoded device path');
  }
  if (TRAVERSAL_SEGMENT_RE.test(cleanInput) || TRAVERSAL_SEGMENT_RE.test(decodedProbe)) {
    throw securityError('ERR_PATH_TRAVERSAL', 'Relative path traversal (..) is blocked');
  }

  let candidatePath = '';
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(cleanInput)) {
    let parsed;
    try {
      // Catch 4-slash UNC URI file:////server/share
      if (/^file:\/\/\/\//i.test(cleanInput) || /^file:\/\/\/(?:\\\\|%5c%5c)/i.test(cleanInput)) {
        throw securityError('ERR_UNC_BLOCKED', 'External UNC file URI is blocked');
      }
      parsed = new URL(cleanInput);
    } catch (err) {
      if (err?.code === 'ERR_UNC_BLOCKED') throw err;
      throw securityError('ERR_INVALID_URI', 'Malformed file URI');
    }
    if (parsed.protocol !== 'file:') {
      throw securityError('ERR_UNSUPPORTED_SCHEME', `Only file:// URIs are allowed (got ${parsed.protocol})`);
    }
    const host = (parsed.hostname || '').trim().toLowerCase();
    if (host && host !== 'localhost') {
      throw securityError('ERR_UNC_BLOCKED', `External UNC host is blocked: ${host}`);
    }
    try {
      candidatePath = fileURLToPath(parsed);
    } catch {
      throw securityError('ERR_INVALID_URI', 'Cannot convert file URI to local path');
    }
  } else {
    if (UNC_PREFIX_RE.test(cleanInput) || UNC_PREFIX_RE.test(decodedProbe)) {
      throw securityError('ERR_UNC_BLOCKED', 'External UNC path (\\\\server\\share) is blocked');
    }
    if (!isAbsolute(cleanInput)) {
      throw securityError('ERR_RELATIVE_PATH', 'File path must be absolute');
    }
    candidatePath = cleanInput;
  }

  if (WIN_DEVICE_PREFIX_RE.test(candidatePath) || UNC_PREFIX_RE.test(candidatePath)) {
    throw securityError('ERR_UNC_OR_DEVICE_BLOCKED', 'UNC and device paths are strictly blocked');
  }

  // Block Windows reserved device filenames in any segment (CON, NUL, AUX, PRN, COM1, LPT1...)
  const segments = candidatePath.split(/[\\/]+/).filter(Boolean);
  for (const seg of segments) {
    if (/^[a-zA-Z]:$/.test(seg)) continue;
    if (WIN_RESERVED_DEVICE_SEGMENT_RE.test(seg)) {
      throw securityError('ERR_DEVICE_NAME_BLOCKED', `Reserved Windows device name blocked: ${seg}`);
    }
  }

  if (!existsSync(candidatePath)) {
    throw securityError('ERR_NOT_FOUND', 'Target file or directory does not exist');
  }

  let realTarget;
  try {
    realTarget = realpathSync.native(candidatePath);
  } catch {
    throw securityError('ERR_REALPATH_FAILED', 'Failed to resolve canonical realpath');
  }

  if (WIN_DEVICE_PREFIX_RE.test(realTarget) || UNC_PREFIX_RE.test(realTarget)) {
    throw securityError('ERR_REPARSE_UNC_BLOCKED', 'Reparse point resolved to blocked UNC or device target');
  }

  const roots = Array.isArray(workspaceRoots) ? workspaceRoots.filter(r => typeof r === 'string' && r.trim()) : [];
  if (requireWorkspaceContainment) {
    if (!roots.length) {
      throw securityError('ERR_NO_WORKSPACE_AUTH', 'No authorized workspace root configured for file action');
    }
    const realRoots = [];
    for (const root of roots) {
      try {
        if (existsSync(root)) realRoots.push(realpathSync.native(resolve(root)));
      } catch {}
    }
    const allowed = realRoots.some(r => isStrictContainedInRoot(r, realTarget, platform));
    if (!allowed) {
      throw securityError('ERR_OUTSIDE_WORKSPACE', 'Target resolves outside authorized workspace roots (or via escaping symlink/reparse point)');
    }
  }

  const st = statSync(realTarget);
  const isDirectory = st.isDirectory();

  if (normalized.action === 'open' && platform === 'win32' && !isDirectory && BLOCKED_WIN_RUNNABLE_EXT_RE.test(realTarget)) {
    throw securityError('ERR_EXECUTABLE_BLOCKED', 'Direct execution of Windows runnable/script file types is blocked');
  }

  return {
    filePath: realTarget,
    uri: pathToFileURL(realTarget).href,
    isDirectory,
    size: st.size,
    line,
    column,
    normalizedAction: normalized.action,
    normalizedAppId: normalized.appId
  };
}

function firstExisting(paths, exists = existsSync) {
  for (const p of paths) {
    if (p && exists(p)) return p;
  }
  return '';
}

function findExeInPath(cliNames, { platform = process.platform, env = process.env, exists = existsSync, winExeName = '' } = {}) {
  const pathSep = platform === 'win32' ? ';' : ':';
  const rawPath = String(env?.PATH || env?.Path || '');
  const dirs = rawPath.split(pathSep).map(s => s.trim()).filter(Boolean);

  for (const dir of dirs) {
    for (const cli of cliNames) {
      if (platform === 'win32') {
        const exePath = join(dir, `${cli}.exe`);
        if (exists(exePath)) return exePath;
        // Resolve .cmd shim (e.g. .../Microsoft VS Code/bin/code.cmd -> ../Code.exe) directly to .exe so shell/cmd.exe is NEVER needed!
        if (winExeName && (exists(join(dir, `${cli}.cmd`)) || exists(join(dir, `${cli}.bat`)))) {
          const parentExe = firstExisting([
            join(dir, '..', winExeName),
            join(dir, '..', '..', winExeName),
            join(dir, '..', '..', '..', winExeName)
          ], exists);
          if (parentExe) return resolve(parentExe);
        }
      } else {
        const candidate = join(dir, cli);
        if (exists(candidate)) return candidate;
      }
    }
  }
  return '';
}

function scanWinJetBrains(env, exists = existsSync, readdir = readdirSync) {
  const specs = [
    ['idea', 'IntelliJ IDEA', 'idea64.exe', /intellij\s*idea/i],
    ['pycharm', 'PyCharm', 'pycharm64.exe', /pycharm/i],
    ['webstorm', 'WebStorm', 'webstorm64.exe', /webstorm/i],
    ['goland', 'GoLand', 'goland64.exe', /goland/i],
    ['rider', 'Rider', 'rider64.exe', /rider/i],
    ['clion', 'CLion', 'clion64.exe', /clion/i],
    ['phpstorm', 'PhpStorm', 'phpstorm64.exe', /phpstorm/i],
    ['datagrip', 'DataGrip', 'datagrip64.exe', /datagrip/i]
  ];
  const roots = [
    env?.LOCALAPPDATA && join(env.LOCALAPPDATA, 'Programs'),
    env?.PROGRAMFILES && join(env.PROGRAMFILES, 'JetBrains')
  ].filter(Boolean);
  const found = [];
  const seen = new Set();
  for (const root of roots) {
    if (!exists(root)) continue;
    let entries = [];
    try { entries = readdir(root); } catch { continue; }
    for (const entry of entries) {
      for (const [id, label, exe, re] of specs) {
        if (seen.has(id) || !re.test(entry)) continue;
        const bin = join(root, entry, 'bin', exe);
        if (exists(bin)) {
          seen.add(id);
          found.push({ id, label, kind: 'editor', icon: 'jetbrains', style: 'jetbrains', command: bin });
        }
      }
    }
  }
  return found;
}

export function discoverOpenWithApps({
  platform = process.platform,
  env = process.env,
  home = homedir(),
  exists = existsSync,
  readdir = readdirSync
} = {}) {
  const editors = [];
  const terminals = [];
  const seen = new Set();
  const push = (list, item) => {
    if (!item?.id || seen.has(item.id)) return;
    seen.add(item.id);
    list.push(item);
  };

  if (platform === 'win32') {
    const e = env || {};
    const winSpecs = [
      {
        id: 'vscode', label: 'VS Code', icon: 'vscode', style: 'vscode', winExeName: 'Code.exe', cliNames: ['code'],
        paths: [
          e.LOCALAPPDATA && join(e.LOCALAPPDATA, 'Programs', 'Microsoft VS Code', 'Code.exe'),
          e.PROGRAMFILES && join(e.PROGRAMFILES, 'Microsoft VS Code', 'Code.exe')
        ]
      },
      {
        id: 'vscode-insiders', label: 'VS Code Insiders', icon: 'vscode', style: 'vscode', winExeName: 'Code - Insiders.exe', cliNames: ['code-insiders'],
        paths: [
          e.LOCALAPPDATA && join(e.LOCALAPPDATA, 'Programs', 'Microsoft VS Code Insiders', 'Code - Insiders.exe'),
          e.PROGRAMFILES && join(e.PROGRAMFILES, 'Microsoft VS Code Insiders', 'Code - Insiders.exe')
        ]
      },
      {
        id: 'cursor', label: 'Cursor', icon: 'cursor', style: 'vscode', winExeName: 'Cursor.exe', cliNames: ['cursor'],
        paths: [
          e.LOCALAPPDATA && join(e.LOCALAPPDATA, 'Programs', 'cursor', 'Cursor.exe'),
          e.PROGRAMFILES && join(e.PROGRAMFILES, 'cursor', 'Cursor.exe')
        ]
      },
      {
        id: 'windsurf', label: 'Windsurf', icon: 'windsurf', style: 'vscode', winExeName: 'Windsurf.exe', cliNames: ['windsurf'],
        paths: [
          e.LOCALAPPDATA && join(e.LOCALAPPDATA, 'Programs', 'Windsurf', 'Windsurf.exe'),
          e.PROGRAMFILES && join(e.PROGRAMFILES, 'Windsurf', 'Windsurf.exe')
        ]
      },
      {
        id: 'zed', label: 'Zed', icon: 'zed', style: 'zed', winExeName: 'Zed.exe', cliNames: ['zed'],
        paths: [
          e.LOCALAPPDATA && join(e.LOCALAPPDATA, 'Programs', 'Zed', 'Zed.exe'),
          e.LOCALAPPDATA && join(e.LOCALAPPDATA, 'Programs', 'Zed', 'bin', 'zed.exe')
        ]
      },
      {
        id: 'antigravity', label: 'Antigravity', icon: 'antigravity', style: 'vscode', winExeName: 'Antigravity.exe', cliNames: ['antigravity'],
        paths: [
          e.LOCALAPPDATA && join(e.LOCALAPPDATA, 'Programs', 'Antigravity', 'Antigravity.exe'),
          e.PROGRAMFILES && join(e.PROGRAMFILES, 'Antigravity', 'Antigravity.exe')
        ]
      },
      {
        id: 'sublime', label: 'Sublime Text', icon: 'sublime', style: 'sublime', winExeName: 'sublime_text.exe', cliNames: ['subl'],
        paths: [
          e.PROGRAMFILES && join(e.PROGRAMFILES, 'Sublime Text', 'sublime_text.exe')
        ]
      },
      {
        id: 'notepadpp', label: 'Notepad++', icon: 'editor', style: 'notepadpp', winExeName: 'notepad++.exe', cliNames: ['notepad++'],
        paths: [
          e.PROGRAMFILES && join(e.PROGRAMFILES, 'Notepad++', 'notepad++.exe'),
          e['PROGRAMFILES(X86)'] && join(e['PROGRAMFILES(X86)'], 'Notepad++', 'notepad++.exe')
        ]
      }
    ];

    for (const spec of winSpecs) {
      const cmd = firstExisting(spec.paths, exists)
        || findExeInPath(spec.cliNames, { platform, env: e, exists, winExeName: spec.winExeName });
      if (cmd && !BLOCKED_SHELL_APP_RE.test(cmd)) {
        push(editors, { id: spec.id, label: spec.label, kind: 'editor', icon: spec.icon, style: spec.style, command: cmd });
      }
    }

    for (const jb of scanWinJetBrains(e, exists, readdir)) {
      push(editors, jb);
    }

    const winAppsDir = e.LOCALAPPDATA && join(e.LOCALAPPDATA, 'Microsoft', 'WindowsApps');
    const wtCmd = firstExisting([winAppsDir && join(winAppsDir, 'wt.exe')], exists)
      || findExeInPath(['wt'], { platform, env: e, exists });
    if (wtCmd) {
      push(terminals, { id: 'terminal', label: 'Windows Terminal', kind: 'terminal', icon: 'terminal', style: 'terminal-wt', command: wtCmd });
    }
    const gitBash = firstExisting([
      e.PROGRAMFILES && join(e.PROGRAMFILES, 'Git', 'git-bash.exe'),
      e.LOCALAPPDATA && join(e.LOCALAPPDATA, 'Programs', 'Git', 'git-bash.exe')
    ], exists);
    if (gitBash) {
      push(terminals, { id: 'git-bash', label: 'Git Bash', kind: 'terminal', icon: 'gitbash', style: 'terminal-gitbash', command: gitBash });
    }
  } else {
    const posixSpecs = [
      { id: 'vscode', label: 'VS Code', icon: 'vscode', style: 'vscode', cliNames: ['code'], paths: ['/usr/bin/code', '/usr/local/bin/code', '/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code'] },
      { id: 'cursor', label: 'Cursor', icon: 'cursor', style: 'vscode', cliNames: ['cursor'], paths: ['/usr/local/bin/cursor', '/Applications/Cursor.app/Contents/Resources/app/bin/cursor'] },
      { id: 'zed', label: 'Zed', icon: 'zed', style: 'zed', cliNames: ['zed', 'zeditor'], paths: ['/usr/local/bin/zed', '/usr/bin/zed', '/Applications/Zed.app/Contents/MacOS/cli'] }
    ];
    for (const spec of posixSpecs) {
      const cmd = firstExisting(spec.paths, exists) || findExeInPath(spec.cliNames, { platform, env, exists });
      if (cmd) push(editors, { id: spec.id, label: spec.label, kind: 'editor', icon: spec.icon, style: spec.style, command: cmd });
    }
    if (platform === 'darwin' && exists('/System/Applications/Utilities/Terminal.app')) {
      push(terminals, { id: 'terminal', label: 'Terminal', kind: 'terminal', icon: 'terminal', style: 'terminal-mac', command: '/System/Applications/Utilities/Terminal.app' });
    } else if (home) {
      const term = findExeInPath(['ghostty', 'wezterm', 'kitty', 'alacritty', 'gnome-terminal'], { platform, env, exists });
      if (term) push(terminals, { id: 'terminal', label: 'Terminal', kind: 'terminal', icon: 'terminal', style: 'terminal-linux', command: term });
    }
  }

  const systemItems = [
    { id: 'default', label: 'Default App', kind: 'system', icon: 'default', style: 'default', command: '' },
    { id: 'explorer', label: platform === 'darwin' ? 'Finder' : (platform === 'win32' ? 'File Explorer' : 'File Manager'), kind: 'system', icon: 'explorer', style: 'explorer', command: '' }
  ];

  return [...editors, ...systemItems, ...terminals];
}

function buildEditorLaunchArgs(app, { filePath, isDirectory, line, column }) {
  const targetDir = isDirectory ? filePath : dirname(filePath);
  if (app.style === 'vscode') {
    return {
      command: app.command,
      args: isDirectory ? [filePath] : (line ? ['-g', `${filePath}:${line}:${column || 1}`] : [filePath])
    };
  }
  if (app.style === 'zed' || app.style === 'sublime') {
    return {
      command: app.command,
      args: isDirectory ? [filePath] : [line ? `${filePath}:${line}${column ? `:${column}` : ''}` : filePath]
    };
  }
  if (app.style === 'jetbrains') {
    return {
      command: app.command,
      args: isDirectory
        ? [filePath]
        : [...(line ? ['--line', String(line), ...(column ? ['--column', String(column)] : [])] : []), filePath]
    };
  }
  if (app.style === 'notepadpp') {
    return {
      command: app.command,
      args: isDirectory
        ? [filePath]
        : [...(line ? [`-n${line}`, ...(column ? [`-c${column}`] : [])] : []), filePath]
    };
  }
  if (app.style === 'terminal-wt') {
    return { command: app.command, args: ['-d', targetDir] };
  }
  if (app.style === 'terminal-gitbash') {
    return { command: app.command, args: [`--cd=${targetDir}`] };
  }
  if (app.style === 'terminal-mac') {
    return { command: '/usr/bin/open', args: ['-a', app.command, targetDir] };
  }
  if (app.style === 'terminal-linux') {
    return { command: app.command, args: [], cwd: targetDir };
  }
  return { command: app.command, args: [filePath] };
}

async function prunePastedFiles(dir, keepName, addedBytes) {
  const entries = await fsp.readdir(dir, { withFileTypes: true }).catch(() => []);
  const files = [];
  let totalBytes = addedBytes;
  for (const entry of entries) {
    if (entry.name === keepName || !/^pasted-.*\.txt$/.test(entry.name) || !entry.isFile()) continue;
    const full = join(dir, entry.name);
    const info = await fsp.lstat(full).catch(() => null);
    if (!info?.isFile()) continue;
    files.push({ path: full, size: info.size, mtimeMs: info.mtimeMs });
    totalBytes += info.size;
  }
  const cutoff = Date.now() - PASTE_FILE_MAX_AGE_MS;
  files.sort((a, b) => a.mtimeMs - b.mtimeMs);
  for (const f of files) {
    if (f.mtimeMs >= cutoff && totalBytes <= PASTE_DIR_MAX_BYTES) break;
    try {
      await fsp.unlink(f.path);
      totalBytes -= f.size;
    } catch {}
  }
}

export function createFileActionsService({
  dataDir,
  getWorkspaceRoots = () => [],
  requireWorkspaceContainment = true,
  platform = process.platform,
  env = process.env,
  home = homedir(),
  execFileFn = execFileAsync
} = {}) {
  let cachedApps = null;
  let cachedAppsAt = 0;
  let pasteWriteTail = Promise.resolve();

  function listOpenWithApps({ force = false } = {}) {
    const nowMs = Date.now();
    if (!force && cachedApps && (nowMs - cachedAppsAt) < OPEN_WITH_CACHE_TTL_MS) {
      return cachedApps.map(({ command: _hideCmd, ...pub }) => pub);
    }
    cachedApps = discoverOpenWithApps({ platform, env, home });
    cachedAppsAt = nowMs;
    return cachedApps.map(({ command: _hideCmd, ...pub }) => pub);
  }

  function getInternalApps() {
    const nowMs = Date.now();
    if (!cachedApps || (nowMs - cachedAppsAt) >= OPEN_WITH_CACHE_TTL_MS) {
      cachedApps = discoverOpenWithApps({ platform, env, home });
      cachedAppsAt = nowMs;
    }
    return cachedApps;
  }

  function effectiveRoots() {
    const base = typeof getWorkspaceRoots === 'function' ? (getWorkspaceRoots() || []) : [];
    const pastedDir = dataDir ? [join(resolve(dataDir), 'pasted-text')] : [];
    return [...new Set([...base, ...pastedDir].filter(r => typeof r === 'string' && r.trim()))];
  }

  async function launchDetachedNoShell(command, args = [], { cwd, windowsHide = false } = {}) {
    if (!command || BLOCKED_SHELL_APP_RE.test(command) || /\.(?:cmd|bat)$/i.test(command)) {
      throw securityError('ERR_SHELL_LAUNCH_BLOCKED', `Refusing to execute shell/batch binary: ${command}`);
    }
    // Always shell: false!
    void execFileFn(command, args, {
      shell: false,
      windowsHide,
      ...(cwd ? { cwd } : {}),
      env
    }).catch(() => {});
  }

  async function executeFileAction(params = {}) {
    const rawAction = String(params.action || '').trim();
    if (!ALLOWED_ACTION_SET.has(rawAction)) {
      throw securityError('ERR_ACTION_UNAUTHORIZED', `Unsupported file action: ${rawAction}`);
    }
    const { action, appId } = normalizeFileAction(rawAction, params.appId);

    if (action === 'savePastedText') {
      if (!dataDir) throw securityError('ERR_NO_DATA_DIR', 'dataDir is required for savePastedText');
      const base64 = params.base64;
      if (
        typeof base64 !== 'string' ||
        !base64.length ||
        base64.length > PASTE_BASE64_MAX_LENGTH ||
        base64.length % 4 !== 0 ||
        !/^[A-Za-z0-9+/]+={0,2}$/.test(base64)
      ) {
        throw securityError('ERR_INVALID_PASTE_PAYLOAD', 'Invalid or oversized base64 paste payload');
      }
      const bytes = Buffer.from(base64, 'base64');
      if (!bytes.length || bytes.length > PASTE_MAX_FILE_BYTES) {
        throw securityError('ERR_INVALID_PASTE_PAYLOAD', 'Decoded paste text exceeds 32 MiB limit');
      }
      const dir = join(resolve(dataDir), 'pasted-text');
      const name = `pasted-${randomUUID()}.txt`;
      const targetPath = resolve(dir, name);
      const saveOp = pasteWriteTail.then(async () => {
        await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
        if (!(await fsp.lstat(dir)).isDirectory()) {
          throw securityError('ERR_INVALID_PASTE_DIR', 'Invalid pasted-text directory');
        }
        await fsp.writeFile(targetPath, bytes, { flag: 'wx', mode: 0o600 });
        await prunePastedFiles(dir, name, bytes.length);
      });
      pasteWriteTail = saveOp.catch(() => {});
      await saveOp;
      return {
        ok: true,
        mode: 'mention',
        kind: 'file',
        uri: pathToFileURL(targetPath).href,
        path: targetPath,
        name
      };
    }

    const rawTarget = params.uri ?? params.path ?? '';
    // Security invariant: request params MUST NEVER expand authorized workspace roots.
    const roots = effectiveRoots();
    const resolved = authorizeAndResolveFilePath(rawTarget, {
      action,
      appId,
      workspaceRoots: roots,
      requireWorkspaceContainment,
      platform
    });

    const targetLine = Number.isInteger(params.line) && params.line > 0 ? params.line : resolved.line;
    const targetCol = Number.isInteger(params.column) && params.column > 0 ? params.column : resolved.column;

    if (action === 'path') {
      return { ok: true, path: resolved.filePath, uri: resolved.uri, line: targetLine, column: targetCol };
    }

    if (action === 'attach') {
      const name = basename(resolved.filePath) || resolved.filePath;
      if (resolved.isDirectory) {
        return {
          ok: true,
          mode: 'mention',
          kind: 'directory',
          uri: resolved.uri,
          path: resolved.filePath,
          name,
          isDirectory: true
        };
      }
      const spec = ATTACH_MEDIA_MIME.get(extname(resolved.filePath).toLowerCase());
      if (spec && resolved.size >= 0 && resolved.size <= 10 * 1024 * 1024) {
        const buf = readFileSync(resolved.filePath);
        return {
          ok: true,
          mode: 'media',
          kind: 'file',
          uri: resolved.uri,
          path: resolved.filePath,
          name,
          mimeType: spec.mimeType,
          size: buf.byteLength,
          base64: buf.toString('base64'),
          isDirectory: false
        };
      }
      return {
        ok: true,
        mode: 'mention',
        kind: 'file',
        uri: resolved.uri,
        path: resolved.filePath,
        name,
        size: resolved.size,
        isDirectory: false
      };
    }

    if (action === 'copy') {
      // Safe CF_HDROP file-object clipboard copy: pass path strictly via environment variable to -LiteralPath (shell: false!)
      if (platform === 'win32') {
        const sysRoot = String(env?.SystemRoot || env?.SYSTEMROOT || 'C:\\Windows').trim();
        const psExe = join(sysRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
        await execFileFn(
          existsSync(psExe) ? psExe : 'powershell.exe',
          ['-NoProfile', '-NonInteractive', '-Command', 'Set-Clipboard -LiteralPath $env:AGY_HYPER_CLIP_PATH'],
          {
            shell: false,
            windowsHide: true,
            timeout: 8000,
            env: { ...env, AGY_HYPER_CLIP_PATH: resolved.filePath }
          }
        );
      } else if (platform === 'darwin') {
        const jxa = `function run(argv){ObjC['import']('AppKit');const pb=$.NSPasteboard.generalPasteboard;const u=$.NSURL.fileURLWithPath(argv[0]);pb.clearContents;if(!pb.writeObjects($.NSArray.arrayWithObject(u)))throw new Error('pasteboard failed');}`;
        await execFileFn('/usr/bin/osascript', ['-l', 'JavaScript', '-e', jxa, '--', resolved.filePath], {
          shell: false,
          timeout: 8000,
          env
        });
      } else {
        await execFileFn('wl-copy', ['--type', 'text/uri-list', `${resolved.uri}\n`], {
          shell: false,
          timeout: 5000,
          env
        });
      }
      return { ok: true, action: 'copy', path: resolved.filePath, format: 'CF_HDROP' };
    }

    if (action === 'reveal') {
      if (platform === 'win32') {
        const sysRoot = String(env?.SystemRoot || env?.SYSTEMROOT || 'C:\\Windows').trim();
        const explorerExe = join(sysRoot, 'explorer.exe');
        void execFileFn(
          existsSync(explorerExe) ? explorerExe : 'explorer.exe',
          [`/select,${resolved.filePath}`],
          { shell: false, windowsHide: false, env }
        ).catch(() => {});
      } else if (platform === 'darwin') {
        await launchDetachedNoShell('/usr/bin/open', ['-R', resolved.filePath]);
      } else {
        await launchDetachedNoShell('xdg-open', [resolved.isDirectory ? resolved.filePath : dirname(resolved.filePath)]);
      }
      return { ok: true, action: 'reveal', path: resolved.filePath };
    }

    if (action === 'open') {
      if (platform === 'win32') {
        const sysRoot = String(env?.SystemRoot || env?.SYSTEMROOT || 'C:\\Windows').trim();
        const explorerExe = join(sysRoot, 'explorer.exe');
        void execFileFn(
          existsSync(explorerExe) ? explorerExe : 'explorer.exe',
          [resolved.filePath],
          { shell: false, windowsHide: false, env }
        ).catch(() => {});
      } else if (platform === 'darwin') {
        await launchDetachedNoShell('/usr/bin/open', [resolved.filePath]);
      } else {
        await launchDetachedNoShell('xdg-open', [resolved.filePath]);
      }
      return { ok: true, action: 'open', path: resolved.filePath };
    }

    if (action === 'openWith') {
      if (!appId || SHELL_METACHAR_RE.test(appId) || CONTROL_CHAR_RE.test(appId)) {
        throw securityError('ERR_INVALID_APP_ID', 'Invalid Open With appId');
      }
      const app = getInternalApps().find(a => a.id === appId);
      if (!app || !app.command) {
        throw securityError('ERR_APP_NOT_FOUND', `Requested Open With app is not available: ${appId}`);
      }
      const spec = buildEditorLaunchArgs(app, {
        filePath: resolved.filePath,
        isDirectory: resolved.isDirectory,
        line: targetLine,
        column: targetCol
      });
      await launchDetachedNoShell(spec.command, spec.args, { cwd: spec.cwd });
      return {
        ok: true,
        action: 'openWith',
        appId: app.id,
        label: app.label,
        path: resolved.filePath,
        line: targetLine,
        column: targetCol
      };
    }

    throw securityError('ERR_ACTION_UNAUTHORIZED', `Unhandled file action: ${action}`);
  }

  return {
    listOpenWithApps,
    executeFileAction,
    authorizeAndResolveFilePath: (input, opts = {}) =>
      authorizeAndResolveFilePath(input, {
        workspaceRoots: effectiveRoots(),
        requireWorkspaceContainment,
        platform,
        ...opts
      })
  };
}
