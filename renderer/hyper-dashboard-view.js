// agy-hyper Full-Width `/hyper` Route Pure Display Shell (Stage 2A: #25)
// - Rendered directly inside Antigravity's `/manager-layout/manager-landing-layout/hyper` route
//   via host `React.createElement` (zero extra React roots!)
// - Pulls OLAP aggregates (`metrics.dashboard`), `quota.get`, `settings.get`/`settings.set`,
//   and `migrate.importPowertools` over the single lifecycle-managed CDP Binding bridge
// - Displays KPIs, range pills (weeklyQuota / 7d / 30d / all), CLI usage toggle, 3-pool quota cards,
//   model table with planner/execution/compaction role badges & cache savings, daily trend bars,
//   project breakdown, Powertools migration button, and interactive settings for all 25 features!

import { formatCompactTokens, getSharedQuotaStore } from './composer-hud.js';

const RANGE_ITEMS = [
  ['weeklyQuota', '周配额周期', 'Weekly Quota'],
  ['today', '今日', 'Today'],
  ['7d', '近 7 天', '7 Days'],
  ['30d', '近 30 天', '30 Days'],
  ['all', '全部历史', 'All Time']
];

const CURRENCY_RATES = Object.freeze({
  USD: { sym: '$', rate: 1 },
  CNY: { sym: '¥', rate: 7.15 },
  EUR: { sym: '€', rate: 0.92 },
  GBP: { sym: '£', rate: 0.79 },
  JPY: { sym: '¥', rate: 152 },
  HKD: { sym: 'HK$', rate: 7.8 }
});

function formatMoney(usd, currency = 'USD') {
  const num = Number(usd) || 0;
  const spec = CURRENCY_RATES[currency] || CURRENCY_RATES.USD;
  const converted = num * spec.rate;
  if (currency === 'JPY') return `${spec.sym}${Math.round(converted).toLocaleString('en-US')}`;
  return `${spec.sym}${converted.toFixed(converted > 0 && converted < 0.01 ? 4 : 2)}`;
}

const SETTING_GROUPS = [
  {
    id: 'appearance',
    zh: '外观与 GPU 光效 (#1, #2, #5, #6, #7)',
    en: 'Appearance & GPU FX (#1, #2, #5, #6, #7)',
    items: [
      { key: 'customFont', type: 'font', zh: '#1 自定义全局字体（保留图标与终端排除）', en: '#1 Custom Font Family' },
      { key: 'customFontWeight', type: 'select', options: [[0, 'Default'], [400, '400'], [450, '450'], [500, '500']], zh: '全局字重微调', en: 'Custom Font Weight' },
      { key: 'compact', type: 'bool', zh: '紧凑行高排版', en: 'Compact Typography' },
      { key: 'userBubbleTint', type: 'bool', zh: '#2 用户消息气泡着色（YIQ 自动对比度）', en: '#2 User Bubble Tint' },
      { key: 'userBubblePreset', type: 'select', options: [['accent', 'Accent'], ['ocean', 'Ocean'], ['slate', 'Slate'], ['sage', 'Sage'], ['sand', 'Sand'], ['plum', 'Plum'], ['custom', 'Custom']], zh: '气泡配色预设', en: 'Bubble Preset' },
      { key: 'userBubbleStrength', type: 'number', min: 5, max: 100, step: 5, zh: '气泡着色浓度 (%)', en: 'Bubble Tint Strength (%)' },
      { key: 'singleWavyStrikethrough', type: 'bool', zh: '#5 单波浪线误删线流式修复', en: '#5 Single Tilde Glitch Fix' },
      { key: 'composerWorkingBeam', type: 'bool', zh: '#6 输入框流光边框（三重失焦挂起）', en: '#6 Composer Working Beam' },
      { key: 'composerWorkingBeamPalette', type: 'select', options: [['gemini', 'Gemini'], ['aurora', 'Aurora'], ['colorful', 'Colorful'], ['neon', 'Neon'], ['accent', 'Accent'], ['quota', 'Quota Health']], zh: '输入框流光色板', en: 'Composer Beam Palette' },
      { key: 'sidebarRunningBeam', type: 'bool', zh: '#7 侧栏零滤镜运行光效', en: '#7 Sidebar Running Beam' },
      { key: 'sidebarRunningBeamStyle', type: 'select', options: [['sweep', 'Sweep'], ['pulse-inner', 'Pulse Inner'], ['pulse-outside', 'Pulse Outside']], zh: '侧栏光效样式', en: 'Sidebar Beam Style' }
    ]
  },
  {
    id: 'composer',
    zh: '输入框 HUD、粘贴折叠与自动审批 (#9–#14)',
    en: 'Composer HUD, Paste & Auto-Allow (#9–#14)',
    items: [
      { key: 'contextRing', type: 'bool', zh: '#9 上下文圆环指示器', en: '#9 Context Window Ring' },
      { key: 'contextLimit', type: 'select', options: [[0, 'Model Max'], [256000, '256K'], [400000, '400K'], [500000, '500K'], [1000000, '1M']], zh: '全局自动压缩上限', en: 'Global Context Limit' },
      { key: 'sessionContextLimit', type: 'bool', zh: '允许单会话独立上下文上限', en: 'Per-Session Context Limit' },
      { key: 'speedStats', type: 'bool', zh: '#10 实时 TTFT / TPS 速度指标', en: '#10 Live Speed Stats (TTFT/TPS)' },
      { key: 'composerQuota', type: 'bool', zh: '#11 输入框实时配额圆环', en: '#11 Composer Quota Ring' },
      { key: 'composerQuotaWindow', type: 'select', options: [['both', '5h + Weekly (双环)'], ['auto', 'Auto (最紧窗口)'], ['5h', '5h Only'], ['weekly', 'Weekly Only']], zh: '输入框配额窗口', en: 'Composer Quota Window' },
      { key: 'composerIndicatorTone', type: 'select', options: [['semantic', 'Semantic (语义彩色)'], ['muted', 'Muted (中性灰)']], zh: '输入框指示器色彩风格', en: 'Composer Indicator Tone' },
      { key: 'composerIndicatorCompact', type: 'bool', zh: '输入框指示器紧凑模式（仅圆环图标）', en: 'Compact Composer Indicators (Icons Only)' },
      { key: 'hideClaudeQuota', type: 'bool', zh: '隐藏 Claude / 第三方配额池', en: 'Hide Claude / 3P Quota Pool' },
      { key: 'pasteCollapse', type: 'bool', zh: '#12 长文本粘贴自动折叠附件 & >20MB 引用', en: '#12 Paste Collapse & >20MB Mention' },
      { key: 'pasteCollapseThreshold', type: 'number', min: 200, max: 50000, step: 100, zh: '粘贴折叠字符阈值', en: 'Paste Collapse Char Threshold' },
      { key: 'sshCommandPaste', type: 'bool', zh: '#13 SSH 连接框粘贴自动提取 user@host:port', en: '#13 SSH Command Paste Parser' },
      { key: 'autoAllow', type: 'bool', zh: '#14 安全自动审批（含 20+ 破坏性黑名单拦截）', en: '#14 Auto-Allow Permission Guard' },
      { key: 'autoAllowScope', type: 'select', options: [['session', 'This Conversation'], ['once', 'Allow Once Only']], zh: '自动审批授权粒度', en: 'Auto-Allow Scope' },
      { key: 'autoAllowTurboOnly', type: 'bool', zh: '仅在 Turbo 模式下启用自动审批', en: 'Require Turbo Mode for Auto-Allow' }
    ]
  },
  {
    id: 'conversation',
    zh: '对话轮次、分支、安全编辑与右键菜单 (#3, #4, #15–#20, #24)',
    en: 'Turns, Branching, Safe Edit & Context Menu (#3, #4, #15–#20, #24)',
    items: [
      { key: 'stageUpdates', type: 'bool', zh: '#3 阶段汇报自动属性折叠与纯净复制', en: '#3 Stage Updates Folding & Clean Copy' },
      { key: 'efficientIO', type: 'bool', zh: '#4 高效并行检索规则同步', en: '#4 Efficient Parallel I/O Rule' },
      { key: 'timing', type: 'bool', zh: '#15 精确轮次耗时重写', en: '#15 Turn Duration Timing' },
      { key: 'toolDetails', type: 'bool', zh: '#16 工具调用耗时明细弹窗', en: '#16 Tool Call Breakdown' },
      { key: 'turnMeta', type: 'bool', zh: '#17 轮次模型/缓存/费用脚标', en: '#17 Turn Metadata Footer' },
      { key: 'responseBranch', type: 'bool', zh: '#18 任意轮次原生分支与 Markdown 导出', en: '#18 Conversation Fork & Export' },
      { key: 'messageEdit', type: 'bool', zh: '#19 非侵入内联编辑重发（零宿主节点搬移）', en: '#19 Non-Invasive Message Edit' },
      { key: 'subagentTelemetry', type: 'bool', zh: '#20 子代理上下文与遥测徽章', en: '#20 Subagent Telemetry Badge' },
      { key: 'fileContextMenu', type: 'bool', zh: '#24 聊天链接/图片/文件树增强右键菜单', en: '#24 File & Media Context Menu' }
    ]
  },
  {
    id: 'translate_overview',
    zh: '思考翻译、右侧概览与 OLAP 看板 (#8, #21, #22, #23, #25)',
    en: 'Thinking Translation, Overview & OLAP (#8, #21, #22, #23, #25)',
    items: [
      { key: 'betaThinkingTranslate', type: 'bool', zh: '#21 展开/流式思考实时翻译（折叠零请求）', en: '#21 Streaming Thinking Translation' },
      { key: 'betaThinkingDisplay', type: 'select', options: [['replace', 'Replace'], ['bilingual', 'Bilingual']], zh: '思考译文默认展示模式', en: 'Default Translation Mode' },
      { key: 'betaThinkingTrigger', type: 'select', options: [['auto', 'Auto on Expand'], ['manual', 'Manual Button']], zh: '思考翻译触发方式', en: 'Translation Trigger' },
      { key: 'progress', type: 'bool', zh: '#8 右侧概览任务进度与断流告警卡', en: '#8 Overview Task Progress Card' },
      { key: 'keepOverviewOpen', type: 'bool', zh: '#22 切会话智能保持概览开启（尊重手动关闭）', en: '#22 Smart Keep Overview Open' },
      { key: 'pinOverview', type: 'bool', zh: '窄窗口固定概览侧栏', en: 'Pin Overview in Narrow Window' },
      { key: 'overviewQuota', type: 'bool', zh: '#23 右侧概览三池额度卡', en: '#23 Overview Quota Card' },
      { key: 'includeCliUsage', type: 'bool', zh: '#25 合并 antigravity-cli 命令行用量', en: '#25 Include CLI Usage in OLAP' },
      { key: 'pricingMode', type: 'select', options: [['standard', 'Standard API'], ['promo', 'Promo / Discount']], zh: '费率计价口径', en: 'Pricing Mode' },
      { key: 'currency', type: 'select', options: [['USD', 'USD ($)'], ['CNY', 'CNY (¥)'], ['EUR', 'EUR (€)'], ['GBP', 'GBP (£)'], ['JPY', 'JPY (¥)'], ['HKD', 'HKD (HK$)']], zh: '看板结算币种', en: 'Display Currency' },
      { key: 'language', type: 'select', options: [['zh-CN', '简体中文'], ['en', 'English']], zh: '界面语言', en: 'UI Language' },
      { key: 'proxyEnabled', type: 'bool', zh: '翻译显式 HTTP(S) 代理（关闭则自动读系统代理）', en: 'Explicit Translation Proxy' },
      { key: 'proxyUrl', type: 'text', placeholder: 'http://127.0.0.1:7890', zh: '显式代理地址', en: 'Explicit Proxy URL' },
      { key: 'autoCheckUpdates', type: 'bool', zh: '后台定时检查新版本（仅提示，点击后热更新）', en: 'Auto-check GitHub releases (click to update)' }
    ]
  }
];

function detectHostDarkTheme(doc, win) {
  try {
    const html = doc?.documentElement;
    const body = doc?.body;
    const cls = `${html?.className || ''} ${body?.className || ''}`.toLowerCase();
    const dt = String(html?.getAttribute?.('data-theme') || body?.getAttribute?.('data-theme') || '').toLowerCase();
    if (dt === 'light' || /\blight\b/.test(cls)) {
      if (!/\bdark\b/.test(cls) && dt !== 'dark') return false;
    }
    if (dt === 'dark' || /\bdark\b/.test(cls)) return true;
    const bg = win?.getComputedStyle?.(body || html)?.backgroundColor || '';
    const m = /rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/.exec(bg);
    if (m) {
      const yiq = (Number(m[1]) * 299 + Number(m[2]) * 587 + Number(m[3]) * 114) / 1000;
      return yiq < 140;
    }
  } catch {}
  return true;
}

const DASHBOARD_STYLE_CSS = `[data-testid="ah-hyper-dashboard"]{scrollbar-width:thin;scrollbar-color:rgba(148,163,184,.34) transparent}[data-testid="ah-hyper-dashboard"]::-webkit-scrollbar{width:8px;height:8px}[data-testid="ah-hyper-dashboard"]::-webkit-scrollbar-track{background:transparent}[data-testid="ah-hyper-dashboard"]::-webkit-scrollbar-thumb{background:rgba(148,163,184,.32);border-radius:999px}[data-testid="ah-hyper-dashboard"]::-webkit-scrollbar-thumb:hover{background:rgba(148,163,184,.5)}[data-testid="ah-hyper-dashboard"][data-ah-theme="dark"]{color-scheme:dark}[data-testid="ah-hyper-dashboard"][data-ah-theme="light"]{color-scheme:light}[data-testid="ah-hyper-dashboard"][data-ah-theme="dark"] :is(select,input[type="text"],input[type="number"]){color-scheme:dark;background-color:#16181f;color:#f2f2f5;border-color:rgba(148,163,184,.28)}[data-testid="ah-hyper-dashboard"][data-ah-theme="dark"] select :is(option,optgroup){background-color:#16181f;color:#f2f2f5}[data-testid="ah-hyper-dashboard"][data-ah-theme="dark"] select option:checked{background-color:#2563eb;color:#fff}[data-testid="ah-hyper-dashboard"][data-ah-theme="light"] :is(select,input[type="text"],input[type="number"]){color-scheme:light;background-color:#fff;color:#1c1814;border-color:rgba(28,24,20,.2)}[data-testid="ah-hyper-dashboard"][data-ah-theme="light"] select :is(option,optgroup){background-color:#fff;color:#1c1814}[data-testid="ah-hyper-dashboard"] :is(select,input,button):focus-visible{outline:2px solid var(--primary,#669df6);outline-offset:1px}[data-testid="ah-hyper-dashboard"] input[type="checkbox"]{accent-color:var(--primary,#669df6)}`;

export function createHyperDashboardView(kernel, {
  globalObj = globalThis
} = {}) {
  const quotaStore = getSharedQuotaStore(kernel);

  function getComponent() {
    return function HyperDashboardPage() {
      const R = globalObj.React;
      if (!R || typeof R.createElement !== 'function') return null;
      const h = R.createElement;

      const [settings, setSettings] = R.useState(() => ({ ...kernel.settings }));
      const [activeTab, setActiveTab] = R.useState('analytics');
      const [range, setRange] = R.useState(() => kernel.settings.overviewRange || 'weeklyQuota');
      const [dashboard, setDashboard] = R.useState(null);
      const [loading, setLoading] = R.useState(false);
      const [migrating, setMigrating] = R.useState(false);
      const [localFonts, setLocalFonts] = R.useState([]);
      const [quotaSnap, setQuotaSnap] = R.useState(() => quotaStore.getSnapshot());
      const [upd, setUpd] = R.useState(() => kernel.getUpdateInfo?.() || null);
      const [updBusy, setUpdBusy] = R.useState(false);
      const [isDark, setIsDark] = R.useState(() => detectHostDarkTheme(globalObj.document, globalObj));
      const viewportRef = R.useRef ? R.useRef(null) : { current: null };

      const isZh = String(settings.language || 'zh-CN').startsWith('zh');
      const t = (zh, en) => (isZh ? zh : en);

      const fetchOlap = R.useCallback(async (targetRange, includeCli, scanBeforeQuery = false) => {
        setLoading(true);
        try {
          const email = kernel.host?.capabilities?.()?.email || '';
          const data = await kernel.rpc('metrics.dashboard', {
            range: targetRange,
            email,
            includeCliUsage: includeCli,
            scanBeforeQuery
          });
          if (data?.ok !== false) setDashboard(data);
        } catch (err) {
          kernel.toast({ title: t('拉取看板数据失败', 'Failed to load OLAP metrics'), message: err?.message, tone: 'error' });
        } finally {
          setLoading(false);
        }
      }, [isZh]);

      R.useEffect(() => {
        kernel.ensureStyle?.('ah-hyper-dashboard-css', DASHBOARD_STYLE_CSS);
        const unsubSet = kernel.onSettingsChange(next => setSettings({ ...next }));
        const unsubQ = quotaStore.subscribe(snap => setQuotaSnap(snap ? { ...snap } : null));
        const unsubUpd = kernel.bus.on('update:status', info => { if (info) setUpd({ ...info }); });
        void kernel.rpc('update.status', {}).then(u => { if (u?.ok) { setUpd(u); kernel.setUpdateInfo?.(u); } }).catch(() => {});
        void quotaStore.refresh({ forceRefresh: false });
        void fetchOlap(range, settings.includeCliUsage !== false, false);

        const syncViewportAndTheme = () => {
          setIsDark(detectHostDarkTheme(globalObj.document, globalObj));
          const el = viewportRef.current;
          if (!el || typeof el.getBoundingClientRect !== 'function') return;
          const vh = Number(globalObj.innerHeight) || 0;
          if (vh <= 0) return;
          const top = Math.max(0, Math.round(el.getBoundingClientRect().top));
          const avail = Math.max(240, vh - top);
          el.style.maxHeight = `${avail}px`;
          if (el.clientHeight > avail + 2 || el.clientHeight === 0) {
            el.style.height = `${avail}px`;
          }
        };
        syncViewportAndTheme();
        const rafId = typeof globalObj.requestAnimationFrame === 'function'
          ? globalObj.requestAnimationFrame(syncViewportAndTheme)
          : null;
        globalObj.addEventListener?.('resize', syncViewportAndTheme);

        return () => {
          if (rafId != null && typeof globalObj.cancelAnimationFrame === 'function') {
            globalObj.cancelAnimationFrame(rafId);
          }
          globalObj.removeEventListener?.('resize', syncViewportAndTheme);
          unsubSet();
          unsubQ();
          unsubUpd();
        };
      }, []);

      const checkUpd = async () => {
        if (updBusy) return;
        setUpdBusy(true);
        try {
          const res = await kernel.rpc('update.check', { force: true });
          if (res?.ok) {
            setUpd(res);
            kernel.setUpdateInfo?.(res);
            kernel.toast({
              title: res.updateAvailable ? t(`发现新版本 v${res.latestVersion}`, `Update v${res.latestVersion} available`) : t('已是最新版本', 'Up to date'),
              message: res.lastError || (res.updateAvailable ? t('点击「立即更新」即可热生效', 'Click Update Now to hot-apply') : `v${res.currentVersion || kernel.version}`)
            });
          }
        } catch (err) {
          kernel.toast({ title: t('检查更新失败', 'Update check failed'), message: err?.message, tone: 'error' });
        } finally {
          setUpdBusy(false);
        }
      };

      const applyUpd = async () => {
        if (updBusy) return;
        setUpdBusy(true);
        try {
          const res = await kernel.rpc('update.apply', {});
          if (res?.status) { setUpd(res.status); kernel.setUpdateInfo?.(res.status); }
          if (res?.ok) {
            kernel.toast({
              title: t(`已更新至 v${res.version}`, `Updated to v${res.version}`),
              message: res.restarting ? t('Sidecar 正在无感重启生效，无需重启软件', 'Sidecar restarting cleanly — no app restart needed') : t('前端已自动热重载生效', 'Frontend hot-reloaded live')
            });
          } else {
            kernel.toast({ title: t('更新失败', 'Update failed'), message: res?.error || 'error', tone: 'error' });
          }
        } catch (err) {
          kernel.toast({ title: t('更新失败', 'Update failed'), message: err?.message, tone: 'error' });
        } finally {
          setUpdBusy(false);
        }
      };

      const applyPatch = async patch => {
        const optimistic = { ...settings, ...patch };
        setSettings(optimistic);
        try {
          const saved = await kernel.updateSettings(patch);
          if ('includeCliUsage' in patch || 'pricingMode' in patch) {
            void fetchOlap(range, (saved || optimistic).includeCliUsage !== false, true);
          }
          if ('overviewRange' in patch) {
            setRange(patch.overviewRange);
            void fetchOlap(patch.overviewRange, (saved || optimistic).includeCliUsage !== false, false);
          }
        } catch (err) {
          kernel.toast({ title: t('保存设置失败', 'Failed to save setting'), message: err?.message, tone: 'error' });
        }
      };

      const runMigration = async () => {
        if (migrating) return;
        setMigrating(true);
        try {
          const res = await kernel.rpc('migrate.importPowertools', { force: true });
          const refreshedSettings = await kernel.rpc('settings.get', {});
          if (refreshedSettings) kernel.applySettingsPatch(refreshedSettings, 'migration');
          await fetchOlap(range, (refreshedSettings || settings).includeCliUsage !== false, true);
          kernel.toast({
            title: t('Powertools 数据无损导入完成', 'Powertools migration complete'),
            message: t(
              `译文缓存: ${res?.translationsImported ?? 0} 条 · 配额采样: ${res?.quotaSamplesImported ?? 0} 条`,
              `Translations: ${res?.translationsImported ?? 0} · Quota samples: ${res?.quotaSamplesImported ?? 0}`
            )
          });
        } catch (err) {
          kernel.toast({ title: t('导入失败', 'Migration failed'), message: err?.message, tone: 'error' });
        } finally {
          setMigrating(false);
        }
      };

      const summary = dashboard?.summary || {};
      const models = Array.isArray(dashboard?.models) ? dashboard.models : [];
      const days = Array.isArray(dashboard?.days) ? dashboard.days : [];
      const projects = Array.isArray(dashboard?.projects) ? dashboard.projects : [];
      const pools = quotaStore.getVisiblePools(settings);

      const cardStyle = {
        border: '1px solid var(--border, rgba(148,163,184,0.22))',
        background: 'var(--card, rgba(24,24,27,0.75))',
        borderRadius: 12,
        padding: '14px 16px'
      };

      const roleBadge = role => {
        if (!role) return null;
        const colors = {
          planner: ['#3b82f6', 'Planner'],
          execution: ['#10b981', 'Execution'],
          compaction: ['#f59e0b', 'Compaction'],
          checkpoint: ['#94a3b8', 'Checkpoint']
        };
        const [col, label] = colors[role] || ['#64748b', role];
        return h('span', {
          style: {
            marginLeft: 6,
            padding: '1px 6px',
            borderRadius: 999,
            fontSize: 10.5,
            fontWeight: 600,
            background: `color-mix(in srgb, ${col} 16%, transparent)`,
            color: col
          }
        }, label);
      };

      const ctrlBg = isDark ? '#16181f' : '#ffffff';
      const ctrlFg = isDark ? '#f2f2f5' : '#1c1814';
      const ctrlBorder = isDark ? 'rgba(148,163,184,0.28)' : 'rgba(28,24,20,0.2)';
      const ctrlScheme = isDark ? 'dark' : 'light';
      const optionStyle = { backgroundColor: ctrlBg, color: ctrlFg };
      const fieldStyle = { padding: '5px 8px', borderRadius: 6, border: `1px solid ${ctrlBorder}`, backgroundColor: ctrlBg, color: ctrlFg, colorScheme: ctrlScheme, fontSize: 12 };
      const curVer = upd?.currentVersion || kernel.version || '1.0.0';

      const thR = { padding: '7px 8px', textAlign: 'right' };
      const tdL = { padding: '7px 8px' };

      return h('div', {
        ref: viewportRef,
        'data-testid': 'ah-hyper-dashboard',
        'data-ah-theme': ctrlScheme,
        style: {
          position: 'relative',
          width: '100%',
          height: '100%',
          flex: '1 1 0%',
          minHeight: 0,
          overflowY: 'auto',
          overflowX: 'hidden',
          overscrollBehavior: 'contain',
          colorScheme: ctrlScheme,
          color: 'var(--foreground, #f8fafc)',
          fontFamily: 'var(--font-sans, system-ui, sans-serif)',
          boxSizing: 'border-box'
        }
      },
      h('div', {
        style: {
          width: '100%',
          maxWidth: 1180,
          margin: '0 auto',
          padding: '24px 28px 64px',
          display: 'flex',
          flexDirection: 'column',
          gap: 18,
          boxSizing: 'border-box'
        }
      },
      // Top Header Bar
      h('header', { style: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 12 } },
        h('div', { style: { display: 'flex', alignItems: 'center', gap: 10 } },
          h('h1', { style: { margin: 0, fontSize: 20, fontWeight: 700 } }, 'Agy Hyper'),
          h('span', { style: { fontSize: 11.5, padding: '2px 8px', borderRadius: 999, background: 'color-mix(in srgb,var(--primary,#3b82f6) 16%,transparent)', color: 'var(--primary,#3b82f6)', fontWeight: 600 } }, `v${curVer} · Zero-Pause OLAP`),
          h('div', { style: { display: 'inline-flex', borderRadius: 8, border: '1px solid var(--border,#334155)', overflow: 'hidden', marginLeft: 8 } },
            ...[['analytics', t('用量与配额看板', 'Analytics & Quota')], ['settings', t('25 项全功能配置', 'All 25 Settings')]].map(([tabKey, lbl]) =>
              h('button', {
                key: tabKey,
                type: 'button',
                'data-testid': `ah-tab-${tabKey}`,
                onClick: () => setActiveTab(tabKey),
                style: {
                  padding: '5px 12px',
                  border: 0,
                  fontSize: 12.5,
                  fontWeight: activeTab === tabKey ? 600 : 400,
                  cursor: 'pointer',
                  background: activeTab === tabKey ? 'var(--primary,#3b82f6)' : 'transparent',
                  color: activeTab === tabKey ? '#fff' : 'inherit'
                }
              }, lbl)
            )
          )
        ),
        h('div', { style: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 } },
          h('button', {
            type: 'button',
            'data-testid': 'ah-check-update-btn',
            disabled: updBusy,
            onClick: checkUpd,
            style: { padding: '5px 11px', borderRadius: 8, border: '1px solid var(--border,#334155)', background: 'var(--secondary,#1e293b)', color: 'inherit', fontSize: 12, cursor: 'pointer' }
          }, updBusy ? t('检查中…', 'Checking…') : t('检查更新', 'Check Updates')),
          h('button', {
            type: 'button',
            'data-testid': 'ah-migrate-powertools-btn',
            disabled: migrating,
            onClick: runMigration,
            style: { padding: '5px 11px', borderRadius: 8, border: '1px solid var(--border,#334155)', background: 'var(--secondary,#1e293b)', color: 'inherit', fontSize: 12, cursor: 'pointer' }
          }, migrating ? t('导入中…', 'Importing…') : t('导入 Powertools 历史缓存', 'Import Powertools Data')),
          h('button', {
            type: 'button',
            'data-testid': 'ah-refresh-scan-btn',
            disabled: loading,
            onClick: () => {
              void quotaStore.refresh({ forceRefresh: true });
              void fetchOlap(range, settings.includeCliUsage !== false, true);
            },
            style: { padding: '5px 11px', borderRadius: 8, border: 0, background: 'var(--primary,#3b82f6)', color: '#fff', fontSize: 12, fontWeight: 500, cursor: 'pointer' }
          }, loading ? t('索引扫描中…', 'Scanning…') : t('增量扫描并刷新', 'Scan & Refresh'))
        )
      ),

      upd?.updateAvailable && h('div', {
        'data-testid': 'ah-update-banner',
        style: { ...cardStyle, borderColor: 'color-mix(in srgb,#10b981 50%,var(--border,#334155))', background: 'color-mix(in srgb,#10b981 10%,var(--card,#18181b))', display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 10 }
      },
        h('div', { style: { display: 'flex', flexDirection: 'column', gap: 2 } },
          h('div', { style: { fontWeight: 600, fontSize: 13 } }, t(`发现新版本 v${upd.latestVersion}（当前 v${curVer}）`, `Update v${upd.latestVersion} available (current v${curVer})`)),
          upd.releaseNotes && h('div', { style: { fontSize: 11.5, color: 'var(--muted-foreground,#94a3b8)' } }, upd.releaseNotes)
        ),
        h('button', {
          type: 'button',
          'data-testid': 'ah-apply-update-btn',
          disabled: updBusy,
          onClick: applyUpd,
          style: { padding: '6px 14px', borderRadius: 8, border: 0, background: '#10b981', color: '#fff', fontSize: 12, fontWeight: 600, cursor: 'pointer' }
        }, updBusy ? t('正在更新…', 'Updating…') : t('立即更新', 'Update Now'))
      ),

      activeTab === 'analytics' ? h(R.Fragment, null,
        // Range Filter & CLI Usage Toggle Row
        h('div', { style: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 10 } },
          h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: 6 } },
            ...RANGE_ITEMS.map(([key, zh, en]) =>
              h('button', {
                key,
                type: 'button',
                'data-testid': `ah-range-${key}`,
                onClick: () => { void applyPatch({ overviewRange: key }); },
                style: {
                  padding: '4px 11px',
                  borderRadius: 999,
                  border: '1px solid var(--border,#334155)',
                  fontSize: 12,
                  cursor: 'pointer',
                  background: range === key ? 'color-mix(in srgb,var(--primary,#3b82f6) 20%,transparent)' : 'transparent',
                  color: range === key ? 'var(--primary,#3b82f6)' : 'var(--muted-foreground,#94a3b8)',
                  fontWeight: range === key ? 600 : 400
                }
              }, t(zh, en))
            )
          ),
          h('label', { style: { display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12.5, cursor: 'pointer' } },
            h('input', {
              type: 'checkbox',
              checked: settings.includeCliUsage !== false,
              onChange: e => { void applyPatch({ includeCliUsage: Boolean(e.target.checked) }); }
            }),
            h('span', null, t('包含 CLI 用量', 'Include CLI Usage'))
          )
        ),

        // 4 Summary KPI Cards
        h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(210px, 1fr))', gap: 12 } },
          h('div', { style: cardStyle },
            h('div', { style: { fontSize: 12, color: 'var(--muted-foreground,#94a3b8)' } }, t('总 Token 吞吐', 'Total Tokens')),
            h('div', { style: { fontSize: 22, fontWeight: 700, marginTop: 4, fontVariantNumeric: 'tabular-nums' } }, formatCompactTokens(summary.totalTokens || 0, settings.tokenUnit, settings.language)),
            h('div', { style: { fontSize: 11.5, color: 'var(--muted-foreground,#94a3b8)', marginTop: 4 } },
              `In ${formatCompactTokens(summary.inputTokens || 0, settings.tokenUnit, settings.language)} · Out ${formatCompactTokens(summary.outputTokens || 0, settings.tokenUnit, settings.language)}`)
          ),
          h('div', { style: cardStyle },
            h('div', { style: { fontSize: 12, color: 'var(--muted-foreground,#94a3b8)' } }, t('服务端缓存命中率', 'Prompt Cache Hit')),
            h('div', { style: { fontSize: 22, fontWeight: 700, marginTop: 4, color: '#10b981', fontVariantNumeric: 'tabular-nums' } },
              summary.cacheHitPercent != null ? `${summary.cacheHitPercent}%` : '--'),
            h('div', { style: { fontSize: 11.5, color: 'var(--muted-foreground,#94a3b8)', marginTop: 4 } },
              `${t('缓存节省', 'Cache Saved')}: ${formatMoney(summary.cacheSavingsUsd || 0, settings.currency)}`)
          ),
          h('div', { style: cardStyle },
            h('div', { style: { fontSize: 12, color: 'var(--muted-foreground,#94a3b8)' } }, t('API 等价参考费用', 'Est. API Cost')),
            h('div', { style: { fontSize: 22, fontWeight: 700, marginTop: 4, fontVariantNumeric: 'tabular-nums' } }, formatMoney(summary.costUsd || 0, settings.currency)),
            h('div', { style: { fontSize: 11.5, color: 'var(--muted-foreground,#94a3b8)', marginTop: 4 } },
              `${t('思考 Token', 'Thinking')}: ${formatCompactTokens(summary.thinkingTokens || 0, settings.tokenUnit, settings.language)}`)
          ),
          h('div', { style: cardStyle },
            h('div', { style: { fontSize: 12, color: 'var(--muted-foreground,#94a3b8)' } }, t('请求次数与峰值 TPS', 'Requests & Peak TPS')),
            h('div', { style: { fontSize: 22, fontWeight: 700, marginTop: 4, fontVariantNumeric: 'tabular-nums' } }, String(summary.totalRequests || 0)),
            h('div', { style: { fontSize: 11.5, color: 'var(--muted-foreground,#94a3b8)', marginTop: 4 } },
              `Peak ${summary.peakTps ? `${summary.peakTps} tok/s` : '--'} · Errors ${summary.errorCount || 0}`)
          )
        ),

        // 3-Pool Quota Cards
        pools.length > 0 && h('section', { style: cardStyle },
          h('div', { style: { fontWeight: 600, fontSize: 13.5, marginBottom: 10 } }, t('实时模型配额池 (Gemini / Claude / Argon)', 'Live Quota Pools')),
          h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(240px, 1fr))', gap: 12 } },
            ...pools.map(pool =>
              h('div', { key: pool.key, style: { padding: 10, borderRadius: 8, background: 'color-mix(in srgb,var(--secondary,#1e293b) 55%,transparent)', display: 'flex', flexDirection: 'column', gap: 6 } },
                h('div', { style: { fontWeight: 600, fontSize: 12.5 } }, pool.displayName),
                ...[pool.fiveH, pool.weekly].filter(Boolean).map(b => {
                  const pct = Math.round(b.fraction * 100);
                  return h('div', { key: b.window, style: { display: 'flex', flexDirection: 'column', gap: 3 } },
                    h('div', { style: { display: 'flex', justifyContent: 'space-between', fontSize: 11.5, fontVariantNumeric: 'tabular-nums' } },
                      h('span', { style: { color: 'var(--muted-foreground,#94a3b8)' } }, b.window === 'weekly' ? t('周额度', 'Weekly') : '5h'),
                      h('span', null, `${pct}%`)
                    ),
                    h('div', { style: { height: 5, borderRadius: 999, background: 'var(--secondary,#334155)', overflow: 'hidden' } },
                      h('div', { style: { width: `${pct}%`, height: '100%', background: pct < 20 ? '#ef4444' : pct < 50 ? '#f59e0b' : 'var(--primary,#3b82f6)' } })
                    )
                  );
                })
              )
            )
          )
        ),

        // Model & Role Breakdown Table
        h('section', { style: cardStyle },
          h('div', { style: { fontWeight: 600, fontSize: 13.5, marginBottom: 10 } }, t('模型与角色多维拆解（含 Orchestrator 差价与检查点隐藏 Token）', 'Model & Role Breakdown')),
          models.length === 0
            ? h('div', { style: { fontSize: 12.5, color: 'var(--muted-foreground,#94a3b8)', padding: '12px 0' } }, t('当前周期暂无模型调用记录，可点击右上角「增量扫描并刷新」。', 'No usage events in this window yet. Click "Scan & Refresh" above.'))
            : h('div', { style: { overflowX: 'auto' } },
                h('table', { style: { width: '100%', borderCollapse: 'collapse', fontSize: 12.5, fontVariantNumeric: 'tabular-nums' } },
                  h('thead', null,
                    h('tr', { style: { borderBottom: '1px solid var(--border,#334155)', color: 'var(--muted-foreground,#94a3b8)', textAlign: 'left' } },
                      h('th', { style: tdL }, t('模型 / 角色', 'Model / Role')),
                      h('th', { style: thR }, t('请求', 'Reqs')),
                      h('th', { style: thR }, t('新增输入', 'Input')),
                      h('th', { style: thR }, t('缓存读取', 'Cache Read')),
                      h('th', { style: thR }, t('输出 (含思考)', 'Output')),
                      h('th', { style: thR }, 'TPS'),
                      h('th', { style: thR }, t('费用 / 省钱', 'Cost / Saved'))
                    )
                  ),
                  h('tbody', null,
                    ...models.map((m, idx) =>
                      h('tr', { key: `${m.model_id}-${m.role}-${idx}`, style: { borderBottom: '1px solid color-mix(in srgb,var(--border,#334155) 45%,transparent)' } },
                        h('td', { style: { ...tdL, fontWeight: 500 } }, m.model_name || m.model_id, roleBadge(m.role)),
                        h('td', { style: thR }, String(m.requests || 0)),
                        h('td', { style: thR }, formatCompactTokens(m.input_tokens || 0, settings.tokenUnit, settings.language)),
                        h('td', { style: thR }, formatCompactTokens(m.cache_read_tokens || 0, settings.tokenUnit, settings.language)),
                        h('td', { style: thR }, formatCompactTokens(m.output_tokens || 0, settings.tokenUnit, settings.language)),
                        h('td', { style: thR }, m.avg_tps ? `${m.avg_tps}` : '--'),
                        h('td', { style: thR },
                          `${formatMoney(m.cost_usd || 0, settings.currency)} `,
                          m.cache_savings_usd > 0 && h('span', { style: { color: '#10b981', fontSize: 11 } }, `(-${formatMoney(m.cache_savings_usd, settings.currency)})`)
                        )
                      )
                    )
                  )
                )
              )
        ),

        // Daily Trend Bars & Project Breakdown Grid
        h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(340px, 1fr))', gap: 14 } },
          h('section', { style: cardStyle },
            h('div', { style: { fontWeight: 600, fontSize: 13.5, marginBottom: 10 } }, t('每日用量趋势', 'Daily Token Trend')),
            days.length === 0
              ? h('div', { style: { fontSize: 12, color: 'var(--muted-foreground,#94a3b8)' } }, '--')
              : (() => {
                  const maxTok = Math.max(...days.map(d => d.tokens || 0), 1);
                  return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 6, maxHeight: 240, overflowY: 'auto' } },
                    ...days.slice(-14).map(d =>
                      h('div', { key: d.date, style: { display: 'grid', gridTemplateColumns: '84px 1fr 74px', alignItems: 'center', gap: 8, fontSize: 11.5, fontVariantNumeric: 'tabular-nums' } },
                        h('span', { style: { color: 'var(--muted-foreground,#94a3b8)' } }, d.date),
                        h('div', { style: { height: 7, borderRadius: 999, background: 'var(--secondary,#334155)', overflow: 'hidden' } },
                          h('div', { style: { width: `${Math.max(2, Math.round(((d.tokens || 0) / maxTok) * 100))}%`, height: '100%', background: 'var(--primary,#3b82f6)' } })
                        ),
                        h('span', { style: { textAlign: 'right' } }, formatCompactTokens(d.tokens || 0, settings.tokenUnit, settings.language))
                      )
                    )
                  );
                })()
          ),
          h('section', { style: cardStyle },
            h('div', { style: { fontWeight: 600, fontSize: 13.5, marginBottom: 10 } }, t('项目工作区分布', 'Project Breakdown')),
            projects.length === 0
              ? h('div', { style: { fontSize: 12, color: 'var(--muted-foreground,#94a3b8)' } }, '--')
              : h('div', { style: { display: 'flex', flexDirection: 'column', gap: 6, maxHeight: 240, overflowY: 'auto' } },
                  ...projects.slice(0, 12).map((p, idx) =>
                    h('div', { key: `${p.project_path}-${idx}`, style: { display: 'flex', justifyContent: 'space-between', gap: 10, fontSize: 12, fontVariantNumeric: 'tabular-nums' } },
                      h('span', { style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }, title: p.project_path }, p.project_name || p.project_path || t('未绑定目录', 'Unbound')),
                      h('span', { style: { flexShrink: 0, color: 'var(--muted-foreground,#94a3b8)' } },
                        `${formatCompactTokens(p.tokens || 0, settings.tokenUnit, settings.language)} · ${formatMoney(p.cost_usd || 0, settings.currency)}`)
                    )
                  )
                )
          )
        )
      ) : h('div', { style: { display: 'flex', flexDirection: 'column', gap: 14 }, 'data-testid': 'ah-settings-panel' },
        // Master Switch
        h('div', { style: { ...cardStyle, display: 'flex', justifyContent: 'space-between', alignItems: 'center' } },
          h('div', null,
            h('div', { style: { fontWeight: 600, fontSize: 14 } }, t('启用 Agy Hyper 全套增强', 'Enable Agy Hyper Enhancements')),
            h('div', { style: { fontSize: 12, color: 'var(--muted-foreground,#94a3b8)' } }, t('一键总开关（关闭时即时卸载所有 DOM 装饰与请求钩子）', 'Master runtime toggle with instant clean teardown'))
          ),
          h('input', {
            type: 'checkbox',
            checked: settings.enabled !== false,
            onChange: e => { void applyPatch({ enabled: Boolean(e.target.checked) }); },
            style: { width: 18, height: 18, cursor: 'pointer' }
          })
        ),

        ...SETTING_GROUPS.map(group =>
          h('section', { key: group.id, style: { ...cardStyle, display: 'flex', flexDirection: 'column', gap: 10 } },
            h('div', { style: { fontWeight: 600, fontSize: 13.5, paddingBottom: 6, borderBottom: '1px solid var(--border,rgba(148,163,184,.2))' } }, t(group.zh, group.en)),
            ...group.items.map(item => {
              const val = settings[item.key];
              let control = null;
              if (item.type === 'bool') {
                control = h('input', {
                  type: 'checkbox',
                  'data-testid': `ah-setting-${item.key}`,
                  checked: Boolean(val),
                  onChange: e => { void applyPatch({ [item.key]: Boolean(e.target.checked) }); },
                  style: { width: 16, height: 16, cursor: 'pointer' }
                });
              } else if (item.type === 'select') {
                control = h('select', {
                  'data-testid': `ah-setting-${item.key}`,
                  value: String(val ?? ''),
                  onChange: e => {
                    const raw = e.target.value;
                    const numeric = typeof item.options[0]?.[0] === 'number' ? Number(raw) : raw;
                    void applyPatch({ [item.key]: numeric });
                  },
                  style: { ...fieldStyle, padding: '5px 10px', cursor: 'pointer' }
                }, ...item.options.map(([optVal, optLabel]) =>
                  h('option', { key: String(optVal), value: String(optVal), style: optionStyle }, optLabel)
                ));
              } else if (item.type === 'number') {
                control = h('input', {
                  type: 'number',
                  'data-testid': `ah-setting-${item.key}`,
                  min: item.min,
                  max: item.max,
                  step: item.step || 1,
                  value: Number(val ?? 0),
                  onChange: e => { void applyPatch({ [item.key]: Number(e.target.value) }); },
                  style: { ...fieldStyle, width: 92 }
                });
              } else if (item.type === 'font') {
                control = h('div', { style: { display: 'flex', gap: 6, alignItems: 'center' } },
                  h('input', {
                    type: 'text',
                    list: 'ah-local-fonts-datalist',
                    'data-testid': `ah-setting-${item.key}`,
                    value: String(val || ''),
                    onChange: e => { setSettings({ ...settings, [item.key]: e.target.value }); },
                    onBlur: e => { void applyPatch({ [item.key]: e.target.value.trim() }); },
                    style: { ...fieldStyle, width: 210 }
                  }),
                  h('button', {
                    type: 'button',
                    onClick: async () => {
                      const fx = kernel.ensureModule('compositorFx');
                      const fonts = await fx?.listInstalledLocalFonts?.();
                      if (Array.isArray(fonts)) setLocalFonts(fonts);
                    },
                    style: { padding: '5px 9px', borderRadius: 6, border: `1px solid ${ctrlBorder}`, background: 'transparent', color: 'inherit', fontSize: 11.5, cursor: 'pointer' }
                  }, t('读取本机字体', 'Load Fonts')),
                  localFonts.length > 0 && h('datalist', { id: 'ah-local-fonts-datalist' },
                    ...localFonts.slice(0, 250).map(f => h('option', { key: f, value: f }))
                  )
                );
              } else {
                control = h('input', {
                  type: 'text',
                  'data-testid': `ah-setting-${item.key}`,
                  placeholder: item.placeholder || '',
                  value: String(val || ''),
                  onChange: e => { setSettings({ ...settings, [item.key]: e.target.value }); },
                  onBlur: e => { void applyPatch({ [item.key]: e.target.value.trim() }); },
                  style: { ...fieldStyle, width: 220 }
                });
              }

              return h('div', {
                key: item.key,
                style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12, fontSize: 12.5 }
              },
                h('span', null, t(item.zh, item.en)),
                control
              );
            })
          )
        )
      )));
    };
  }

  return {
    getComponent,
    sync() {},
    dispose() {}
  };
}
