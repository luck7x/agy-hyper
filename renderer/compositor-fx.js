// agy-hyper GPU Compositor & Theme Effects (Stage 2A: #1, #2, #6, #7)
// - #1 customFont: <style id="ah-theme"> keeping strict icon & .xterm exclusions + lazy queryLocalFonts() + Chinese alias map
// - #2 userBubbleTint: color-mix() + YIQ contrast auto-flip + [data-lexical-decorator] exclusion
// - #6 composerWorkingBeam: mounted INSIDE .surface-composer-card (inset:-1.5px; padding:1.5px), static xor mask + 140% 1:1 conic-gradient,
//      6 palettes, 4 semantic states (thinking/running/approval/complete fade), triple-paused on !hasFocus || hidden || offscreen
// - #7 sidebarRunningBeam: ZERO filter/mask/hue effects; pre-baked 9-stop Gaussian gradient + pure translate3d/opacity supporting
//      sweep, pulse-inner, pulse-outside, amber approval pulse & dual-track subagent pulse

export const CHINESE_FONT_ALIASES = Object.freeze({
  '微软雅黑': 'Microsoft YaHei',
  '微软雅黑 ui': 'Microsoft YaHei UI',
  '等线': 'DengXian',
  '黑体': 'SimHei',
  '宋体': 'SimSun',
  '新宋体': 'NSimSun',
  '仿宋': 'FangSong',
  '楷体': 'KaiTi',
  '苹方': 'PingFang SC',
  '苹方-简': 'PingFang SC',
  '苹方-繁': 'PingFang TC',
  '冬青黑体': 'Hiragino Sans GB',
  '华文黑体': 'STHeiti',
  '华文楷体': 'STKaiti',
  '思源黑体': 'Source Han Sans SC',
  '思源宋体': 'Source Han Serif SC',
  '霞鹜文楷': 'LXGW WenKai',
  '霞鹜文楷等宽': 'LXGW WenKai Mono',
  '更纱黑体': 'Sarasa Gothic SC',
  '等距更纱黑体': 'Sarasa Mono SC',
  '鸿蒙黑体': 'HarmonyOS Sans SC',
  '阿里巴巴普惠体': 'Alibaba PuHuiTi'
});

export const BUBBLE_PRESET_COLORS = Object.freeze({
  accent: 'var(--primary)',
  slate: '#52647A',
  ocean: '#2F6FB8',
  sage: '#3D7A64',
  sand: '#9A6B3C',
  plum: '#6F5A8E'
});

export const BEAM_PALETTE_STOPS = Object.freeze({
  gemini: ['#4285F4', '#9B72CB', '#EB4335', '#FA8C33', '#FABC05', '#34A853'],
  aurora: ['#29E09E', '#26BDFA', '#7561FA', '#DB70FA', '#26BDFA', '#29E09E'],
  colorful: ['#33D170', '#2E94F2', '#AD57F2', '#FA57A3', '#FA9E38', '#33D170'],
  neon: ['#00D6FA', '#4766FF', '#D133FA', '#FA3394', '#4766FF', '#00D6FA'],
  accent: ['var(--primary,#4285F4)', 'color-mix(in srgb,var(--primary,#4285F4) 72%,white)', 'var(--primary,#4285F4)'],
  quota: ['#0D9488', '#10B981', '#34D399', '#10B981', '#0D9488']
});

const QUOTA_TONE_COLORS = Object.freeze({
  ok: ['#0D9488', '#10B981', '#34D399'],
  warning: ['#D97706', '#F59E0B', '#FBBF24'],
  critical: ['#DC2626', '#EF4444', '#F87171']
});

export function resolveFontFamilyCss(rawFont) {
  const clean = String(rawFont || '').trim();
  if (!clean || clean.length > 160 || /[;{}\\<>\x00-\x1f\x7f]/.test(clean)) return '';
  const lower = clean.toLowerCase();
  const alias = Object.entries(CHINESE_FONT_ALIASES).find(([k]) => k.toLowerCase() === lower)?.[1] || '';
  if (alias && alias.toLowerCase() !== lower) {
    return `${JSON.stringify(clean)}, ${JSON.stringify(alias)}`;
  }
  return JSON.stringify(clean);
}

/**
 * YIQ perceived brightness contrast auto-flip for #2 userBubbleTint.
 * Returns foreground CSS color when tint strength >= 55%, or '' to preserve theme default.
 */
export function computeBubbleContrastFg(tintColor, strength = 20) {
  const pct = Number(strength) || 0;
  if (pct < 55) return '';
  if (tintColor === 'var(--primary)') return 'var(--primary-foreground,#ffffff)';
  const m = /^#([0-9a-fA-F]{2})([0-9a-fA-F]{2})([0-9a-fA-F]{2})$/.exec(String(tintColor || '').trim());
  if (!m) return '';
  const r = Number.parseInt(m[1], 16);
  const g = Number.parseInt(m[2], 16);
  const b = Number.parseInt(m[3], 16);
  const yiq = (r * 299 + g * 587 + b * 114) / 1000;
  return yiq < 150 ? '#ffffff' : '#111827';
}

/**
 * Pre-bakes a 9-stop Gaussian bell gradient (`e^(-x^2 / 2sigma^2)`) using `color-mix()`
 * so #7 sidebarRunningBeam needs ZERO CSS filter/mask/rotation operations on GPU layers.
 */
export function buildPrebakedGaussianGradient(c0, c1, c2) {
  return [
    'linear-gradient(90deg',
    'transparent 0%',
    `color-mix(in srgb,${c0} 8%,transparent) 11%`,
    `color-mix(in srgb,${c0} 26%,transparent) 23%`,
    `color-mix(in srgb,${c1} 62%,transparent) 36%`,
    `${c1} 50%`,
    `color-mix(in srgb,${c2} 62%,transparent) 64%`,
    `color-mix(in srgb,${c2} 26%,transparent) 77%`,
    `color-mix(in srgb,${c2} 8%,transparent) 89%`,
    'transparent 100%)'
  ].join(',');
}

export function buildSidebarBeamCss() {
  const paletteVars = Object.entries(BEAM_PALETTE_STOPS).map(([key, cols]) => {
    const c0 = cols[0];
    const c1 = cols[Math.floor(cols.length / 2)] || cols[0];
    const c2 = cols[cols.length - 1] || cols[0];
    return `html[data-ah-sb-palette="${key}"]{--ah-sb-g:${buildPrebakedGaussianGradient(c0, c1, c2)};--ah-sb-c:${c1}}`;
  }).join('\n');

  const quotaVars = Object.entries(QUOTA_TONE_COLORS).map(([tone, [c0, c1, c2]]) =>
    `html[data-ah-sb-palette="quota"][data-ah-sb-quota="${tone}"]{--ah-sb-g:${buildPrebakedGaussianGradient(c0, c1, c2)};--ah-sb-c:${c1}}`
  ).join('\n');

  const waitingGrad = buildPrebakedGaussianGradient('#D97706', '#F59E0B', '#FCD34D');
  const subTrackGrad = buildPrebakedGaussianGradient('#38BDF8', '#818CF8', '#C084FC');

  return `${paletteVars}\n${quotaVars}
@keyframes ah-sb-sweep{0%{transform:translate3d(-105%,0,0);opacity:.15}15%,85%{opacity:.95}100%{transform:translate3d(185%,0,0);opacity:.15}}
@keyframes ah-sb-sub-sweep{0%{transform:translate3d(185%,0,0);opacity:.12}20%,80%{opacity:.82}100%{transform:translate3d(-105%,0,0);opacity:.12}}
@keyframes ah-sb-pulse{0%,100%{transform:translate3d(0,0,0) scale3d(.96,1,1);opacity:.32}50%{transform:translate3d(0,0,0) scale3d(1,1,1);opacity:.94}}
[data-ah-sb-running="true"]{position:relative;border-radius:8px;overflow:hidden}
html[data-ah-sb-style="pulse-outside"] [data-ah-sb-running="true"]{overflow:visible}
[data-ah-sb-running="true"][data-ah-sb-state="waiting"]{--ah-sb-g:${waitingGrad};--ah-sb-c:#F59E0B}
.ah-sb-layer{position:absolute;inset:0;border-radius:inherit;pointer-events:none;overflow:hidden;contain:layout style paint;z-index:18}
html[data-ah-sb-style="pulse-outside"] .ah-sb-layer{inset:-2px;overflow:visible;contain:layout style}
.ah-sb-track,.ah-sb-subtrack{position:absolute;left:0;bottom:0;width:58%;height:2px;border-radius:999px;background:var(--ah-sb-g);will-change:transform,opacity;animation:ah-sb-sweep calc(2.6s / var(--ah-sb-speed,1)) linear infinite}
.ah-sb-subtrack{display:none;top:0;bottom:auto;height:1.5px;background:${subTrackGrad};animation:ah-sb-sub-sweep calc(3.1s / var(--ah-sb-speed,1)) linear infinite}
[data-ah-sb-running="true"][data-ah-sb-subagents="true"] .ah-sb-subtrack{display:block}
[data-ah-sb-running="true"][data-ah-sb-state="waiting"] .ah-sb-track{width:100%;height:2px;animation:ah-sb-pulse calc(1.6s / var(--ah-sb-speed,1)) ease-in-out infinite}
html[data-ah-sb-style="pulse-inner"] .ah-sb-track{inset:0;width:100%;height:100%;border-radius:inherit;background:linear-gradient(90deg,color-mix(in srgb,var(--ah-sb-c,#4285F4) 16%,transparent),transparent 35%,transparent 65%,color-mix(in srgb,var(--ah-sb-c,#4285F4) 16%,transparent));box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--ah-sb-c,#4285F4) 68%,transparent);animation:ah-sb-pulse calc(2.4s / var(--ah-sb-speed,1)) ease-in-out infinite}
html[data-ah-sb-style="pulse-outside"] .ah-sb-track{inset:0;width:100%;height:100%;border-radius:10px;background:transparent;box-shadow:0 0 0 1.25px color-mix(in srgb,var(--ah-sb-c,#4285F4) 72%,transparent);animation:ah-sb-pulse calc(2.4s / var(--ah-sb-speed,1)) ease-in-out infinite}
html[data-ah-fps-limit="true"] .ah-sb-track,html[data-ah-fps-limit="true"] .ah-sb-subtrack{animation-timing-function:steps(var(--ah-anim-steps,30))!important}
html[data-ah-motion-paused="true"] .ah-sb-track,html[data-ah-motion-paused="true"] .ah-sb-subtrack{animation-play-state:paused!important}
html[data-ah-sb-hide-spinner="true"] [data-ah-sb-running="true"] .animate-spin{display:none!important}`;
}

export function buildThemeCss() {
  const iconExclusions = ':not(.xterm,.xterm *,.google-symbols,.google-symbols *,.codicon,.codicon *,[class*="material-symbols"],[class*="material-symbols"] *)';

  const composerConics = Object.entries(BEAM_PALETTE_STOPS).map(([key, cols]) => {
    const loop = [...cols, cols[0]].join(',');
    return `.ah-composer-beam[data-palette="${key}"] .ah-composer-rotor{background:conic-gradient(from 0deg,transparent 0deg,transparent 210deg,${loop} 360deg)}`;
  }).join('\n');

  const composerQuotaConics = Object.entries(QUOTA_TONE_COLORS).map(([tone, [c0, c1, c2]]) =>
    `.ah-composer-beam[data-palette="quota"][data-quota-tone="${tone}"] .ah-composer-rotor{background:conic-gradient(from 0deg,transparent 0deg,transparent 215deg,${c0},${c1},${c2},${c0} 360deg)}`
  ).join('\n');

  return `html[data-ah-custom-weight]{--ah-fw-light:max(100,calc(var(--ah-custom-weight) - 100));--ah-fw-normal:var(--ah-custom-weight);--ah-fw-medium:min(900,calc(var(--ah-custom-weight) + 100));--ah-fw-semibold:min(900,calc(var(--ah-custom-weight) + 200));--ah-fw-bold:min(900,max(700,calc(var(--ah-custom-weight) + 250)))}
html[data-ah-custom-weight] body{--font-weight-light:var(--ah-fw-light)!important;--font-weight-normal:var(--ah-fw-normal)!important;--font-weight-medium:var(--ah-fw-medium)!important;--font-weight-semibold:var(--ah-fw-semibold)!important;--font-weight-bold:var(--ah-fw-bold)!important;font-weight:var(--ah-fw-normal)}
html[data-ah-custom-font] body{--font-sans:var(--ah-custom-font),system-ui,-apple-system,sans-serif!important;--font-mono:var(--ah-custom-font),ui-monospace,monospace!important;--editor-font-family:var(--font-mono)!important;--vscode-editor-font-family:var(--font-mono)!important;font-family:var(--font-sans)!important;font-variation-settings:normal!important}
html[data-ah-custom-font] :is(.font-sans,button,input,textarea,select,[contenteditable="true"])${iconExclusions}{font-family:var(--font-sans)!important;font-variation-settings:normal!important}
html[data-ah-custom-font] :is(pre,code,kbd,samp,.font-mono,.code-block)${iconExclusions}{font-family:var(--font-mono)!important;font-variation-settings:normal!important}
html[data-ah-compact] [data-testid="agent-response"],html[data-ah-compact] [data-testid="agent-response"] :is([data-markdown-root],p,li,pre,code,.text-base){line-height:1.42}
html[data-ah-user-bubble] [data-testid="user-input-step"] .agy-user-bubble-frame{background:color-mix(in srgb,var(--ah-bubble-tint,var(--primary)) var(--ah-bubble-border,36%),var(--border))!important}
html[data-ah-user-bubble] [data-testid="user-input-step"] [data-testid="user-message-bubble"]{background:color-mix(in srgb,var(--ah-bubble-tint,var(--primary)) var(--ah-bubble-bg,20%),var(--card))!important}
html[data-ah-user-bubble][data-ah-bubble-fg] [data-testid="user-input-step"] [data-testid="user-message-bubble"]{color:var(--ah-bubble-fg)!important}
html[data-ah-user-bubble][data-ah-bubble-fg] [data-testid="user-input-step"] [data-testid="user-message-bubble"] :is(p,div,li,a,span):not([data-lexical-decorator]):not([data-lexical-decorator] *){color:inherit!important}
[data-ah-stage-folded="1"]:not([data-ah-stage-expanded="1"]),[data-ah-translate-hidden="1"]{display:none!important}
[data-markdown-root] del[data-ah-single-tilde="1"]{text-decoration:none!important}
[data-markdown-root] del[data-ah-single-tilde="1"]::before,[data-markdown-root] del[data-ah-single-tilde="1"]::after{content:"~"}
@keyframes ah-composer-spin{from{transform:translate3d(-50%,-50%,0) rotate(0deg)}to{transform:translate3d(-50%,-50%,0) rotate(360deg)}}
@keyframes ah-composer-approval{0%,100%{opacity:.45}50%{opacity:1}}
.surface-composer-card{position:relative}
.ah-composer-beam{position:absolute;inset:-1.5px;padding:var(--ah-beam-pad,1.5px);border-radius:inherit;pointer-events:none;overflow:hidden;z-index:3;opacity:0;transition:opacity 420ms cubic-bezier(.22,1,.36,1);-webkit-mask:linear-gradient(#fff 0 0) content-box,linear-gradient(#fff 0 0);-webkit-mask-composite:xor;mask:linear-gradient(#fff 0 0) content-box,linear-gradient(#fff 0 0);mask-composite:exclude}
.ah-composer-beam[data-state="thinking"],.ah-composer-beam[data-state="running"],.ah-composer-beam[data-state="approval"]{opacity:1}
.ah-composer-beam[data-state="complete"]{opacity:0;transition:opacity 550ms ease-out}
.ah-composer-rotor{position:absolute;left:50%;top:50%;width:140%;aspect-ratio:1/1;transform:translate3d(-50%,-50%,0) rotate(0deg);will-change:transform;animation:ah-composer-spin calc(2.8s / var(--ah-beam-speed,1)) linear infinite}
${composerConics}\n${composerQuotaConics}
.ah-composer-beam[data-state="thinking"] .ah-composer-rotor{animation-duration:calc(3.8s / var(--ah-beam-speed,1))}
.ah-composer-beam[data-state="approval"] .ah-composer-rotor{background:conic-gradient(from 0deg,#D97706,#F59E0B,#FCD34D,#F59E0B,#D97706)!important;animation:ah-composer-spin calc(4.2s / var(--ah-beam-speed,1)) linear infinite,ah-composer-approval 1.5s ease-in-out infinite}
html[data-ah-fps-limit="true"] .ah-composer-beam .ah-composer-rotor{animation-timing-function:steps(var(--ah-anim-steps,30))!important}
.ah-composer-beam[data-paused="true"] .ah-composer-rotor,.ah-composer-beam[data-state="idle"] .ah-composer-rotor,html[data-ah-motion-paused="true"] .ah-composer-beam .ah-composer-rotor{animation-play-state:paused!important}
${buildSidebarBeamCss()}`;
}

function extractRowConversationId(row) {
  if (!row) return '';
  const direct = row.getAttribute?.('data-cascade-id') || row.dataset?.cascadeId;
  if (typeof direct === 'string' && direct.trim()) return direct.trim();
  const link = row.matches?.('a[href^="/c/"]') ? row : row.querySelector?.('a[href^="/c/"]');
  const href = String(link?.getAttribute?.('href') || '');
  const m = href.match(/^\/c\/([^/?#+]+)/);
  if (!m) return '';
  try { return decodeURIComponent(m[1]); } catch { return m[1]; }
}

export function createCompositorFx(kernel, {
  doc = globalThis.document,
  win = globalThis.window || globalThis,
  globalObj = globalThis
} = {}) {
  let disposed = false;
  let styleEl = null;
  let localFontsCache = null;
  let localFontsInflight = null;
  let quotaTone = 'ok';

  // cardEl -> { beamEl, rotorEl, inViewport, state, completeTimer }
  const composerBeams = new Map();
  let beamIo = null;
  let storeUnsub = null;
  let quotaUnsub = null;

  function ensureStyleElement() {
    if (!doc?.head || typeof doc.createElement !== 'function') return null;
    if (styleEl && styleEl.isConnected) return styleEl;
    styleEl = doc.getElementById?.('ah-theme') || doc.createElement('style');
    styleEl.id = 'ah-theme';
    styleEl.setAttribute('data-agy-hyper-root', 'theme');
    styleEl.textContent = buildThemeCss();
    if (!styleEl.isConnected) doc.head.appendChild(styleEl);
    return styleEl;
  }

  // Lazy queryLocalFonts() — never called on startup unless explicitly requested by font picker UI!
  async function listInstalledLocalFonts() {
    if (localFontsCache) return localFontsCache;
    if (localFontsInflight) return localFontsInflight;
    if (typeof globalObj.queryLocalFonts !== 'function') return [];
    localFontsInflight = Promise.resolve()
      .then(() => globalObj.queryLocalFonts())
      .then(faces => {
        const set = new Set();
        for (const f of Array.isArray(faces) ? faces : []) {
          const fam = String(f?.family || '').trim();
          if (fam && fam.length <= 128) set.add(fam);
        }
        localFontsCache = [...set].sort((a, b) => a.localeCompare(b));
        return localFontsCache;
      })
      .catch(() => [])
      .finally(() => { localFontsInflight = null; });
    return localFontsInflight;
  }

  function isMotionGloballyPaused(settings = kernel.settings) {
    if (doc?.hidden) return true;
    if (settings?.keepUnfocusedGlow === true) return false;
    if (typeof doc?.hasFocus === 'function' && !doc.hasFocus()) return true;
    return false;
  }

  function syncMotionPauseFlag(settings = kernel.settings) {
    const html = doc?.documentElement;
    if (!html) return;
    const paused = isMotionGloballyPaused(settings);
    if (paused) html.setAttribute('data-ah-motion-paused', 'true');
    else html.removeAttribute('data-ah-motion-paused');

    for (const [, rec] of composerBeams) {
      const cardPaused = paused || !rec.inViewport || rec.state === 'idle';
      rec.beamEl.setAttribute('data-paused', cardPaused ? 'true' : 'false');
    }
  }

  function ensureBeamIntersectionObserver() {
    if (beamIo || typeof globalObj.IntersectionObserver !== 'function') return beamIo;
    beamIo = new globalObj.IntersectionObserver(entries => {
      if (disposed) return;
      for (const entry of entries || []) {
        const rec = composerBeams.get(entry.target);
        if (!rec) continue;
        rec.inViewport = Boolean(entry.isIntersecting);
        const paused = isMotionGloballyPaused() || !rec.inViewport || rec.state === 'idle';
        rec.beamEl.setAttribute('data-paused', paused ? 'true' : 'false');
      }
    }, { threshold: 0 });
    return beamIo;
  }

  function syncDocumentVars(s) {
    const html = doc?.documentElement;
    if (!html) return;
    const on = s.enabled !== false;

    // #1 Custom font & weight
    const fontCss = on && s.customFont ? resolveFontFamilyCss(s.customFont) : '';
    if (fontCss) {
      html.style?.setProperty?.('--ah-custom-font', fontCss);
      html.setAttribute('data-ah-custom-font', 'true');
    } else {
      html.removeAttribute('data-ah-custom-font');
      html.style?.removeProperty?.('--ah-custom-font');
    }

    const weight = on && Number(s.customFontWeight) >= 100 ? Number(s.customFontWeight) : 0;
    if (weight > 0) {
      html.style?.setProperty?.('--ah-custom-weight', String(weight));
      html.setAttribute('data-ah-custom-weight', 'true');
    } else {
      html.removeAttribute('data-ah-custom-weight');
      html.style?.removeProperty?.('--ah-custom-weight');
    }

    if (on && s.compact) html.setAttribute('data-ah-compact', 'true');
    else html.removeAttribute('data-ah-compact');

    // animationFps cadence control (0 = native refresh rate while focused & paused unfocused; >0 = bounded step cadence)
    const fps = on ? Math.max(0, Math.min(240, Math.round(Number(s.animationFps) || 0))) : 0;
    if (fps > 0 && fps < 120) {
      const steps = Math.max(6, Math.min(180, Math.round(fps * 2.6)));
      html.setAttribute('data-ah-fps-limit', 'true');
      html.setAttribute('data-ah-fps', String(fps));
      html.style?.setProperty?.('--ah-anim-steps', String(steps));
    } else {
      html.removeAttribute('data-ah-fps-limit');
      html.removeAttribute('data-ah-fps');
      html.style?.removeProperty?.('--ah-anim-steps');
    }

    // #2 User bubble tint
    const bubbleOn = Boolean(on && s.userBubbleTint);
    if (bubbleOn) {
      const tint = s.userBubblePreset === 'custom'
        ? (/^#[0-9a-fA-F]{6}$/.test(s.userBubbleColor || '') ? s.userBubbleColor : '#2F75C3')
        : (BUBBLE_PRESET_COLORS[s.userBubblePreset] || 'var(--primary)');
      const strength = Math.max(5, Math.min(100, Number(s.userBubbleStrength) || 20));
      const fg = computeBubbleContrastFg(tint, strength);
      html.setAttribute('data-ah-user-bubble', 'true');
      html.style?.setProperty?.('--ah-bubble-tint', tint);
      html.style?.setProperty?.('--ah-bubble-bg', `${strength}%`);
      html.style?.setProperty?.('--ah-bubble-border', `${Math.min(100, strength + 16)}%`);
      if (fg) {
        html.setAttribute('data-ah-bubble-fg', 'true');
        html.style?.setProperty?.('--ah-bubble-fg', fg);
      } else {
        html.removeAttribute('data-ah-bubble-fg');
        html.style?.removeProperty?.('--ah-bubble-fg');
      }
    } else {
      html.removeAttribute('data-ah-user-bubble');
      html.removeAttribute('data-ah-bubble-fg');
      html.style?.removeProperty?.('--ah-bubble-tint');
      html.style?.removeProperty?.('--ah-bubble-bg');
      html.style?.removeProperty?.('--ah-bubble-border');
      html.style?.removeProperty?.('--ah-bubble-fg');
    }

    // #7 Sidebar beam html attributes
    if (on && s.sidebarRunningBeam) {
      const sbPalette = s.sidebarRunningBeamPalette === 'sync'
        ? (s.composerWorkingBeamPalette || 'gemini')
        : (s.sidebarRunningBeamPalette || 'gemini');
      const sbStyle = ['sweep', 'pulse-inner', 'pulse-outside'].includes(s.sidebarRunningBeamStyle)
        ? s.sidebarRunningBeamStyle
        : 'sweep';
      const sbSpeed = Math.max(0.25, Math.min(3, (Number(s.sidebarRunningBeamSpeed) || 100) / 100));
      html.setAttribute('data-ah-sb-palette', BEAM_PALETTE_STOPS[sbPalette] ? sbPalette : 'gemini');
      html.setAttribute('data-ah-sb-style', sbStyle);
      html.setAttribute('data-ah-sb-quota', quotaTone);
      html.style?.setProperty?.('--ah-sb-speed', String(sbSpeed));
      if (s.sidebarHideNativeSpinner) html.setAttribute('data-ah-sb-hide-spinner', 'true');
      else html.removeAttribute('data-ah-sb-hide-spinner');
    } else {
      html.removeAttribute('data-ah-sb-palette');
      html.removeAttribute('data-ah-sb-style');
      html.removeAttribute('data-ah-sb-quota');
      html.removeAttribute('data-ah-sb-hide-spinner');
      html.style?.removeProperty?.('--ah-sb-speed');
    }
  }

  function syncComposerBeams(s = kernel.settings) {
    if (!doc?.querySelectorAll) return;
    const active = Boolean(s.enabled !== false && s.composerWorkingBeam);
    if (!active) {
      for (const [card, rec] of composerBeams) {
        clearTimeout(rec.completeTimer);
        beamIo?.unobserve?.(card);
        rec.beamEl.remove?.();
      }
      composerBeams.clear();
      return;
    }

    const cards = [...doc.querySelectorAll('.surface-composer-card')];
    const cardSet = new Set(cards);
    for (const [card, rec] of composerBeams) {
      if (!cardSet.has(card) || !card.isConnected) {
        clearTimeout(rec.completeTimer);
        beamIo?.unobserve?.(card);
        rec.beamEl.remove?.();
        composerBeams.delete(card);
      }
    }

    const palette = BEAM_PALETTE_STOPS[s.composerWorkingBeamPalette] ? s.composerWorkingBeamPalette : 'gemini';
    const speed = Math.max(0.25, Math.min(3, (Number(s.composerWorkingBeamSpeed) || 100) / 100));
    const padPx = Math.max(1, Math.min(3.5, 1.5 * ((Number(s.composerWorkingBeamThickness) || 100) / 100)));
    const io = ensureBeamIntersectionObserver();

    for (const card of cards) {
      let rec = composerBeams.get(card);
      if (!rec) {
        const beamEl = doc.createElement('div');
        beamEl.className = 'ah-composer-beam';
        beamEl.setAttribute('data-agy-hyper-root', 'composer-beam');
        beamEl.setAttribute('data-testid', 'ah-composer-working-beam');
        beamEl.setAttribute('aria-hidden', 'true');
        const rotorEl = doc.createElement('div');
        rotorEl.className = 'ah-composer-rotor';
        beamEl.appendChild(rotorEl);
        card.insertBefore(beamEl, card.firstChild || null);
        rec = { beamEl, rotorEl, inViewport: true, state: 'idle', completeTimer: null };
        composerBeams.set(card, rec);
        io?.observe?.(card);
      }

      const cid = kernel.host?.composerCascadeId?.(card) || kernel.host?.currentConversationId?.() || '';
      const exec = cid ? kernel.host?.getExecutionSummary?.(cid) : null;
      let nextState = 'idle';
      if (exec?.waiting) nextState = 'approval';
      else if (exec?.thinking) nextState = 'thinking';
      else if (exec?.running) nextState = 'running';
      else if (rec.state === 'thinking' || rec.state === 'running' || rec.state === 'approval') {
        nextState = 'complete';
        clearTimeout(rec.completeTimer);
        rec.completeTimer = setTimeout(() => {
          if (rec.state === 'complete') {
            rec.state = 'idle';
            rec.beamEl.setAttribute('data-state', 'idle');
            rec.beamEl.setAttribute('data-paused', 'true');
          }
        }, 560);
        rec.completeTimer?.unref?.();
      } else if (rec.state === 'complete') {
        nextState = 'complete';
      }

      if (nextState !== 'complete' && nextState !== 'idle') {
        clearTimeout(rec.completeTimer);
      }
      rec.state = nextState;
      rec.beamEl.setAttribute('data-palette', palette);
      rec.beamEl.setAttribute('data-quota-tone', quotaTone);
      rec.beamEl.setAttribute('data-state', nextState);
      rec.beamEl.style.setProperty('--ah-beam-speed', String(speed));
      rec.beamEl.style.setProperty('--ah-beam-pad', `${padPx.toFixed(2)}px`);
      rec.beamEl.style.inset = `-${padPx.toFixed(2)}px`;
      const paused = isMotionGloballyPaused(s) || !rec.inViewport || nextState === 'idle';
      rec.beamEl.setAttribute('data-paused', paused ? 'true' : 'false');
    }
  }

  function syncSidebarBeams(s = kernel.settings) {
    if (!doc?.querySelectorAll) return;
    const active = Boolean(s.enabled !== false && s.sidebarRunningBeam);
    const rows = [...doc.querySelectorAll('.agy-sidebar-row, [data-testid="conversation-row-sidebar"]')];

    if (!active) {
      for (const row of rows) clearSidebarRowBeam(row);
      return;
    }

    const runningMap = kernel.host?.getRunningSidebarMap?.() || new Map();
    for (const row of rows) {
      const cid = extractRowConversationId(row);
      const info = cid ? runningMap.get(cid) : null;
      if (!info) {
        clearSidebarRowBeam(row);
        continue;
      }
      row.setAttribute('data-ah-sb-running', 'true');
      row.setAttribute('data-ah-sb-state', info.status === 'waiting' ? 'waiting' : 'running');
      if (info.hasSubagents) row.setAttribute('data-ah-sb-subagents', 'true');
      else row.removeAttribute('data-ah-sb-subagents');

      let layer = row.querySelector?.('[data-agy-hyper-root="sidebar-beam"]');
      if (!layer) {
        layer = doc.createElement('span');
        layer.className = 'ah-sb-layer';
        layer.setAttribute('data-agy-hyper-root', 'sidebar-beam');
        layer.setAttribute('aria-hidden', 'true');
        const track = doc.createElement('span');
        track.className = 'ah-sb-track';
        const subTrack = doc.createElement('span');
        subTrack.className = 'ah-sb-subtrack';
        layer.appendChild(track);
        layer.appendChild(subTrack);
        row.appendChild(layer);
      }
    }
  }

  function clearSidebarRowBeam(row) {
    if (!row) return;
    row.removeAttribute?.('data-ah-sb-running');
    row.removeAttribute?.('data-ah-sb-state');
    row.removeAttribute?.('data-ah-sb-subagents');
    row.querySelector?.('[data-agy-hyper-root="sidebar-beam"]')?.remove?.();
  }

  const onFocusOrVis = () => {
    if (disposed) return;
    syncMotionPauseFlag();
  };
  win?.addEventListener?.('focus', onFocusOrVis);
  win?.addEventListener?.('blur', onFocusOrVis);
  doc?.addEventListener?.('visibilitychange', onFocusOrVis);

  quotaUnsub = kernel.bus.on('quota:tone', nextTone => {
    if (nextTone && nextTone !== quotaTone) {
      quotaTone = nextTone;
      sync(kernel.settings);
    }
  });

  function sync(s = kernel.settings) {
    if (disposed) return;
    ensureStyleElement();
    syncDocumentVars(s);
    syncMotionPauseFlag(s);
    syncComposerBeams(s);
    syncSidebarBeams(s);

    if (!storeUnsub && kernel.host?.onStoreUpdate) {
      storeUnsub = kernel.host.onStoreUpdate(() => {
        if (disposed) return;
        syncComposerBeams(kernel.settings);
        syncSidebarBeams(kernel.settings);
      });
    }
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    win?.removeEventListener?.('focus', onFocusOrVis);
    win?.removeEventListener?.('blur', onFocusOrVis);
    doc?.removeEventListener?.('visibilitychange', onFocusOrVis);
    storeUnsub?.();
    storeUnsub = null;
    quotaUnsub?.();
    quotaUnsub = null;
    beamIo?.disconnect?.();
    beamIo = null;
    for (const [, rec] of composerBeams) {
      clearTimeout(rec.completeTimer);
      rec.beamEl.remove?.();
    }
    composerBeams.clear();
    if (doc?.querySelectorAll) {
      for (const row of doc.querySelectorAll('[data-ah-sb-running]')) clearSidebarRowBeam(row);
    }
    styleEl?.remove?.();
    styleEl = null;
    const html = doc?.documentElement;
    if (html) {
      for (const attr of [
        'data-ah-custom-font', 'data-ah-custom-weight', 'data-ah-compact',
        'data-ah-user-bubble', 'data-ah-bubble-fg', 'data-ah-sb-palette',
        'data-ah-sb-style', 'data-ah-sb-quota', 'data-ah-sb-hide-spinner',
        'data-ah-motion-paused', 'data-ah-fps-limit', 'data-ah-fps'
      ]) {
        html.removeAttribute(attr);
      }
      html.style?.removeProperty?.('--ah-anim-steps');
    }
  }

  function onHostDomMutated() {
    if (disposed || kernel.settings.enabled === false) return;
    syncComposerBeams(kernel.settings);
    syncSidebarBeams(kernel.settings);
  }

  return {
    listInstalledLocalFonts,
    onHostDomMutated,
    sync,
    dispose
  };
}
