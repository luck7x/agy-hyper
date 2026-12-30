(() => {
  'use strict';

  const SVG_NS = document.getElementById('svg-seed')?.namespaceURI || '';
  const POLL_INTERVAL_MS = 10_000;

  const SUPPORTED_LANGUAGES = [
    'zh-CN', 'zh-TW', 'en', 'fr', 'ja', 'ko', 'de', 'es', 'ru', 'vi', 'pt-BR', 'tr', 'th'
  ];
  const OVERVIEW_RANGE_OPTIONS = [
    'weeklyQuota', 'today', '24h', 'yesterday', 'week', 'month', '30d', 'all'
  ];
  const CURRENCY_META = {
    USD: { symbol: '$', rate: 1, decimals: 2 },
    CNY: { symbol: '¥', rate: 6.7, decimals: 2 },
    HKD: { symbol: 'HK$', rate: 7.8, decimals: 2 },
    TWD: { symbol: 'NT$', rate: 32.5, decimals: 2 },
    EUR: { symbol: '€', rate: 0.92, decimals: 2 },
    GBP: { symbol: '£', rate: 0.79, decimals: 2 },
    JPY: { symbol: '¥', rate: 150, decimals: 0 },
    KRW: { symbol: '₩', rate: 1380, decimals: 0 },
    THB: { symbol: '฿', rate: 34.5, decimals: 2 },
    SGD: { symbol: 'S$', rate: 1.34, decimals: 2 },
    CAD: { symbol: 'C$', rate: 1.38, decimals: 2 },
    AUD: { symbol: 'A$', rate: 1.54, decimals: 2 },
    BRL: { symbol: 'R$', rate: 5.8, decimals: 2 },
    TRY: { symbol: '₺', rate: 34.5, decimals: 2 },
    VND: { symbol: '₫', rate: 25400, decimals: 0 },
    RUB: { symbol: '₽', rate: 96, decimals: 2 }
  };

  const DEFAULT_SETTINGS = {
    enabled: true,
    customFont: 'Maple Mono Normal NF CN',
    customFontWeight: 0,
    compact: false,
    userBubbleTint: true,
    userBubblePreset: 'accent',
    userBubbleColor: '#2F75C3',
    userBubbleStrength: 20,
    stageUpdates: true,
    efficientIO: true,
    singleWavyStrikethrough: true,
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
    progress: true,
    progressOrb: false,
    contextRing: true,
    contextLimit: 0,
    sessionContextLimit: false,
    speedStats: true,
    composerIndicatorTone: 'semantic',
    composerIndicatorCompact: false,
    composerQuota: true,
    composerQuotaWindow: 'both',
    hideClaudeQuota: true,
    pasteCollapse: true,
    pasteCollapseThreshold: 1000,
    sshCommandPaste: true,
    autoAllow: true,
    autoAllowScope: 'session',
    autoAllowTurboOnly: true,
    timing: true,
    toolDetails: true,
    turnMeta: true,
    responseBranch: true,
    messageEdit: true,
    subagentTelemetry: true,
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
    keepOverviewOpen: true,
    pinOverview: false,
    overviewQuota: true,
    overviewCodexQuota: false,
    fileContextMenu: true,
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
  };

  // Complete 25-feature declarative specification covering all 70 keys in DEFAULT_SETTINGS
  const SETTINGS_GROUPS = [
    {
      id: 'appearance',
      badge: '#1–#5',
      title: { zh: '外观排版与工作流规则', en: 'Appearance & Workflow Rules' },
      features: [
        {
          num: '#1',
          title: { zh: '自定义字体与紧凑密度', en: 'Custom Font & UI Density' },
          desc: { zh: '定制界面与代码字体（保留图标集与终端隔离）。', en: 'Customize chat/code font while preserving icons and terminal.' },
          fields: [
            { key: 'customFont', type: 'text', label: { zh: '字体族名称', en: 'Font Family' }, placeholder: 'Maple Mono Normal NF CN' },
            { key: 'customFontWeight', type: 'number', min: 0, max: 900, step: 100, label: { zh: '字重 (0=默认)', en: 'Font Weight (0=Auto)' } },
            { key: 'compact', type: 'toggle', label: { zh: '紧凑对话间距', en: 'Compact Spacing' } }
          ]
        },
        {
          num: '#2',
          primaryKey: 'userBubbleTint',
          title: { zh: '用户消息气泡着色', en: 'User Bubble Tint' },
          desc: { zh: '带 YIQ 自适应对比度保护的用户气泡主题色。', en: 'Adaptive YIQ contrast-safe tinting on user message bubbles.' },
          fields: [
            { key: 'userBubblePreset', type: 'select', options: ['accent', 'slate', 'ocean', 'sage', 'sand', 'plum', 'custom'], label: { zh: '配色预设', en: 'Color Preset' } },
            { key: 'userBubbleColor', type: 'color', label: { zh: '自定义色值', en: 'Custom Hex Color' } },
            { key: 'userBubbleStrength', type: 'range', min: 0, max: 100, step: 1, unit: '%', label: { zh: '着色浓度', en: 'Tint Strength' } }
          ]
        },
        {
          num: '#3',
          primaryKey: 'stageUpdates',
          title: { zh: '阶段进度汇报与单条复制', en: 'Stage Updates & Segment Collapse' },
          desc: { zh: '热同步 rules/stage-updates.md，折叠前置汇报并兼容 Ember relay。', en: 'Syncs stage-updates rule, collapses interim notes, and binds per-reply Copy.' },
          fields: []
        },
        {
          num: '#4',
          primaryKey: 'efficientIO',
          title: { zh: '并行高效检索规则', en: 'Efficient I/O & Parallel Batching' },
          desc: { zh: '热同步 rules/efficient-io.md，优先原生批量读取以减少云端审查回合。', en: 'Syncs efficient-io rule favoring batched native reads.' },
          fields: []
        },
        {
          num: '#5',
          primaryKey: 'singleWavyStrikethrough',
          title: { zh: '单波浪删除线流式渲染', en: 'Single Wavy Strikethrough' },
          desc: { zh: '基于流式哈希签名将删除线渲染为清晰单波浪线。', en: 'Renders Markdown strikethrough as a clean single wavy line.' },
          fields: []
        }
      ]
    },
    {
      id: 'visual-fx',
      badge: '#6–#8',
      title: { zh: '零模糊动效与任务进度', en: 'Visual FX & Task Progress' },
      features: [
        {
          num: '#6',
          primaryKey: 'composerWorkingBeam',
          title: { zh: '输入框流光灯带', en: 'Composer Working Beam' },
          desc: { zh: '生成期间显示高帧率流光边框，窗口失焦自动挂起零耗电。', en: 'Animated composer border beam that auto-suspends when unfocused.' },
          fields: [
            { key: 'composerWorkingBeamPalette', type: 'select', options: ['gemini', 'aurora', 'colorful', 'neon', 'accent', 'quota'], label: { zh: '流光色盘', en: 'Beam Palette' } },
            { key: 'composerWorkingBeamSpeed', type: 'range', min: 25, max: 300, step: 5, unit: '%', label: { zh: '动画速度', en: 'Beam Speed' } },
            { key: 'composerWorkingBeamThickness', type: 'range', min: 50, max: 250, step: 5, unit: '%', label: { zh: '光带粗细', en: 'Thickness' } },
            { key: 'animationFps', type: 'number', min: 0, max: 240, step: 15, label: { zh: '帧率上限 (0=自适应)', en: 'FPS Cap (0=Adaptive)' } }
          ]
        },
        {
          num: '#7',
          primaryKey: 'sidebarRunningBeam',
          title: { zh: '侧栏运行态零模糊光效', en: 'Sidebar Running Beam' },
          desc: { zh: '标记后台运行中的会话条目，彻底剔除高开销高斯模糊。', en: 'Highlights active sidebar sessions with zero-blur GPU compositing.' },
          fields: [
            { key: 'sidebarRunningBeamPalette', type: 'select', options: ['sync', 'gemini', 'aurora', 'colorful', 'neon', 'accent'], label: { zh: '侧栏色盘', en: 'Palette' } },
            { key: 'sidebarRunningBeamStyle', type: 'select', options: ['sweep', 'pulse-inner', 'pulse-outside'], label: { zh: '光效样式', en: 'Beam Style' } },
            { key: 'sidebarRunningBeamSpeed', type: 'range', min: 25, max: 300, step: 5, unit: '%', label: { zh: '侧栏速度', en: 'Speed' } },
            { key: 'sidebarHideNativeSpinner', type: 'toggle', label: { zh: '隐藏原生旋转图标', en: 'Hide Native Spinner' } }
          ]
        },
        {
          num: '#8',
          primaryKey: 'progress',
          title: { zh: '实时任务进度卡片', en: 'Live Task Progress Card' },
          desc: { zh: '聚合 update_focus、update_steps 与 task.md 展示当前步骤清单。', en: 'Tracks focus, steps, and task.md checklist with stale detection.' },
          fields: [
            { key: 'progressOrb', type: 'toggle', label: { zh: '紧凑悬浮进度球模式', en: 'Compact Progress Orb' } }
          ]
        }
      ]
    },
    {
      id: 'composer-guard',
      badge: '#9–#14',
      title: { zh: '输入框遥测与安全自动审批', en: 'Composer HUD & Auto-Allow Guard' },
      features: [
        {
          num: '#9',
          primaryKey: 'contextRing',
          title: { zh: '上下文容量圆环', en: 'Context Window Ring' },
          desc: { zh: '实时计量会话上下文占用与压缩检查点水位。', en: 'Displays live context window utilization and compaction checkpoints.' },
          fields: [
            { key: 'contextLimit', type: 'number', min: 0, max: 10000000, step: 10000, label: { zh: '自定义上限 (0=自动)', en: 'Custom Limit (0=Auto)' } },
            { key: 'sessionContextLimit', type: 'toggle', label: { zh: '允许单会话独立上限', en: 'Per-Session Override' } }
          ]
        },
        {
          num: '#10',
          primaryKey: 'speedStats',
          title: { zh: '首字延迟与生成速率 (TTFT / TPS)', en: 'Generation Speed Stats' },
          desc: { zh: '在输入框 HUD 展示实时 TTFT 与每秒输出 Token 速率。', en: 'Displays real-time TTFT latency and output tokens/sec in HUD.' },
          fields: [
            { key: 'composerIndicatorTone', type: 'select', options: ['semantic', 'muted'], label: { zh: '指示器色调', en: 'Indicator Tone' } },
            { key: 'composerIndicatorCompact', type: 'toggle', label: { zh: '紧凑 HUD 标签', en: 'Compact HUD Chips' } }
          ]
        },
        {
          num: '#11',
          primaryKey: 'composerQuota',
          title: { zh: '输入框三池配额指示', en: 'Composer Quota HUD' },
          desc: { zh: '展示 Gemini / Argon 剩余额度，支持切号保护与隐藏三方池。', en: 'Shows 5h & weekly quota pools directly inside composer HUD.' },
          fields: [
            { key: 'composerQuotaWindow', type: 'select', options: ['both', 'auto', '5h', 'weekly'], label: { zh: '显示窗口', en: 'Quota Window' } },
            { key: 'hideClaudeQuota', type: 'toggle', label: { zh: '隐藏 Claude / GPT 额度池', en: 'Hide Claude / GPT Pool' } }
          ]
        },
        {
          num: '#12',
          primaryKey: 'pasteCollapse',
          title: { zh: '超长文本粘贴自动折叠', en: 'Large Paste Collapse' },
          desc: { zh: '超过阈值的大段文本自动转存为安全附件芯片，保持输入框清爽。', en: 'Collapses large pasted payloads above character threshold.' },
          fields: [
            { key: 'pasteCollapseThreshold', type: 'number', min: 100, max: 1000000, step: 100, label: { zh: '折叠字符阈值', en: 'Char Threshold' } }
          ]
        },
        {
          num: '#13',
          primaryKey: 'sshCommandPaste',
          title: { zh: 'SSH / 终端多行粘贴净化', en: 'SSH Command Paste Guard' },
          desc: { zh: '远端与终端粘贴时规范化换行与空白转义。', en: 'Normalizes multiline shell commands when pasting into SSH/terminal.' },
          fields: []
        },
        {
          num: '#14',
          primaryKey: 'autoAllow',
          title: { zh: '安全边界自动审批守卫', en: 'Auto-Allow Safety Guard' },
          desc: { zh: '严格绑定会话+步骤身份去重，内置破坏性命令黑名单拦截。', en: 'Session+step deduplicated auto-approval with destructive command blacklist.' },
          fields: [
            { key: 'autoAllowScope', type: 'select', options: ['once', 'session'], label: { zh: '授权粒度', en: 'Approval Scope' } },
            { key: 'autoAllowTurboOnly', type: 'toggle', label: { zh: '仅在 Turbo 模式下生效', en: 'Require Turbo Mode' } }
          ]
        }
      ]
    },
    {
      id: 'turn-translate',
      badge: '#15–#21',
      title: { zh: '轮次透视浮层与思考流式翻译', en: 'Turn Overlay & Thinking Translator' },
      features: [
        {
          num: '#15',
          primaryKey: 'timing',
          title: { zh: '轮次与步骤耗时徽章', en: 'Turn & Step Timing' },
          desc: { zh: '在消息头部与步骤栏标注精确起止耗时。', en: 'Annotates turn headers and steps with execution duration.' },
          fields: []
        },
        {
          num: '#16',
          primaryKey: 'toolDetails',
          title: { zh: '内联工具调用摘要', en: 'Inline Tool Call Details' },
          desc: { zh: '直接展示工具目标文件、行号范围与命令关键参数。', en: 'Surfaces target paths, line ranges, and arguments on tool rows.' },
          fields: []
        },
        {
          num: '#17',
          primaryKey: 'turnMeta',
          title: { zh: '单轮 Token 与费用徽章', en: 'Turn Token & Cost Metadata' },
          desc: { zh: '展示每轮输入、缓存命中、输出 Token 与折算成本。', en: 'Shows per-turn token breakdown, cache hit rate, and estimated cost.' },
          fields: []
        },
        {
          num: '#18',
          primaryKey: 'responseBranch',
          title: { zh: '任意轮次原生会话分支 (Fork)', en: 'Session Branching & Export' },
          desc: { zh: '热同步 branch-session 技能，支持从指定轮次派生新会话或导出 Markdown。', en: 'Enables per-turn native conversation forking and Markdown export.' },
          fields: []
        },
        {
          num: '#19',
          primaryKey: 'messageEdit',
          title: { zh: '非侵入安全消息回退重编', en: 'Safe Inline Message Edit' },
          desc: { zh: '不搬移宿主 React 节点，发送失败自动保留草稿绝不盲目重试。', en: 'Non-invasive inline edit overlay with draft preservation on send error.' },
          fields: []
        },
        {
          num: '#20',
          primaryKey: 'subagentTelemetry',
          title: { zh: '子代理调用遥测徽章', en: 'Subagent Telemetry Badges' },
          desc: { zh: '识别并高亮子代理角色、模型档位与会话跳转。', en: 'Highlights subagent invocations, roles, and model tiers.' },
          fields: []
        },
        {
          num: '#21',
          primaryKey: 'betaThinkingTranslate',
          title: { zh: '思考链秒级缓存与流式翻译', en: 'Thinking Stream Translator' },
          desc: { zh: '技术词精确掩码保护 + SQLite 只读亚毫秒命中 + 切会话自动取消在途请求。', en: 'Technical-token masked translation backed by <1ms RO SQLite cache.' },
          fields: [
            { key: 'betaThinkingEngine', type: 'select', options: ['free', 'ai'], label: { zh: '翻译引擎', en: 'Engine' } },
            { key: 'betaTranslateTargetLang', type: 'select', options: ['', ...SUPPORTED_LANGUAGES], label: { zh: '目标语言 (空=跟随界面)', en: 'Target Lang (Empty=UI)' } },
            { key: 'betaThinkingDisplay', type: 'select', options: ['replace', 'bilingual'], label: { zh: '译文呈现方式', en: 'Display Mode' } },
            { key: 'betaThinkingTrigger', type: 'select', options: ['auto', 'manual'], label: { zh: '触发方式', en: 'Trigger Mode' } },
            { key: 'betaActivityTranslate', type: 'toggle', label: { zh: '同时翻译活动状态摘要', en: 'Translate Activity Feed' } },
            { key: 'betaSidebarTitleTranslate', type: 'toggle', label: { zh: '同时翻译侧栏会话标题', en: 'Translate Sidebar Titles' } },
            { key: 'betaAiModel', type: 'text', label: { zh: 'AI 基础模型标识', en: 'AI Base Model' }, placeholder: 'gemini-3.8-flash' },
            { key: 'betaAiTranslateModel', type: 'text', label: { zh: 'AI 专用翻译模型', en: 'AI Translate Model' }, placeholder: 'optional override' },
            { key: 'betaAiTranslateEffort', type: 'text', label: { zh: 'AI 推理档位', en: 'AI Reasoning Effort' }, placeholder: 'low / minimal' }
          ]
        }
      ]
    },
    {
      id: 'overview-dashboard',
      badge: '#22–#25',
      title: { zh: '概览栏、文件菜单与 OLAP 看板', en: 'Overview, File Menu & OLAP Dashboard' },
      features: [
        {
          num: '#22',
          primaryKey: 'keepOverviewOpen',
          title: { zh: '概览侧栏智能防抢关', en: 'Smart Overview Keep-Open' },
          desc: { zh: '防止宿主路由切换自动收起右侧概览面板。', en: 'Prevents host navigation from collapsing the right overview pane.' },
          fields: [
            { key: 'pinOverview', type: 'toggle', label: { zh: '强制常驻锁定概览栏', en: 'Pin Overview Always' } }
          ]
        },
        {
          num: '#23',
          primaryKey: 'overviewQuota',
          title: { zh: '概览栏实时额度卡片', en: 'Overview Quota Card' },
          desc: { zh: '在概览侧栏展示各配额池剩余比例与重置倒计时。', en: 'Renders quota pools and reset countdowns in the overview sidebar.' },
          fields: [
            { key: 'overviewCodexQuota', type: 'toggle', label: { zh: '附加显示外部 CLI 配额', en: 'Show External Codex Quota' } }
          ]
        },
        {
          num: '#24',
          primaryKey: 'fileContextMenu',
          title: { zh: '文件右键增强菜单与真 Mention', en: 'File Context Menu & True Mention' },
          desc: { zh: '支持外部编辑器 :line:col 直达、CF_HDROP 复制与零断点真 @file 注入。', en: 'Open With :line:col, native clipboard file copy, and zero-pause @file Mention.' },
          fields: []
        },
        {
          num: '#25',
          primaryKey: 'includeCliUsage',
          title: { zh: 'OLAP 统计看板、计费口径与网络代理', en: 'OLAP Dashboard, Pricing & Proxy' },
          desc: { zh: '包含 CLI 用量语义去重、Orchestrator 角色差价、币种换算与内置代理池。', en: 'Includes CLI usage dedup, Orchestrator split pricing, currency, and proxy.' },
          fields: [
            { key: 'language', type: 'select', options: SUPPORTED_LANGUAGES, label: { zh: '界面语言', en: 'UI Language' } },
            { key: 'localizeHostUi', type: 'toggle', label: { zh: '本地化宿主辅助文案', en: 'Localize Host Labels' } },
            { key: 'overviewRange', type: 'select', options: OVERVIEW_RANGE_OPTIONS, label: { zh: '默认统计周期', en: 'Default Range' } },
            { key: 'pricingMode', type: 'select', options: ['standard', 'promo'], label: { zh: '计费费率模式', en: 'Pricing Mode' } },
            { key: 'tokenUnit', type: 'select', options: ['compact', 'zh'], label: { zh: 'Token 数量单位', en: 'Token Unit' } },
            { key: 'currency', type: 'select', options: Object.keys(CURRENCY_META), label: { zh: '结算显示币种', en: 'Display Currency' } },
            { key: 'proxyEnabled', type: 'toggle', label: { zh: '启用翻译网络代理', en: 'Enable Network Proxy' } },
            { key: 'proxyUrl', type: 'text', label: { zh: '代理地址 (host:port)', en: 'Proxy Address' }, placeholder: '127.0.0.1:7890' },
            { key: 'proxyBypass', type: 'text', label: { zh: '直连绕过列表', en: 'Proxy Bypass Hosts' }, placeholder: 'localhost,127.0.0.1,::1' },
            { key: 'proxyForceHttp1', type: 'toggle', label: { zh: '强制 HTTP/1.1 代理握手', en: 'Force HTTP/1.1' } },
            { key: 'autoCheckUpdates', type: 'toggle', label: { zh: '后台定时检查新版本（点击后热更新）', en: 'Auto-check Releases (Click to Apply)' } }
          ]
        }
      ]
    }
  ];

  const I18N = {
    zh: {
      cdpConnected: 'CDP 已连接',
      cdpStandby: 'CDP 待连接',
      sessions: '会话',
      masterEnable: '总开关',
      saving: '保存中…',
      saved: '已保存',
      saveFailed: '保存失败，已回滚配置',
      authError: 'Sidecar 鉴权失败 (HTTP 401)：请检查 X-Sidecar-Token',
      activeSession: '当前会话与进度',
      windowSummary: '活跃统计摘要',
      model: '活跃模型',
      tokens: '总 Token',
      speed: '速率 / 延迟',
      costSaved: '成本 / 省钱',
      noActiveModel: '暂无记录',
      bindCidPlaceholder: '输入会话 ID 查看单会话 TTFT/任务…',
      bindBtn: '绑定',
      clearBtn: '清除',
      quotaPools: '配额池水位',
      noQuotaSamples: '尚无配额采样，打开聊天窗口后自动同步',
      quickToggles: '高频功能快捷开关',
      qtTranslate: '#21 思考流式翻译',
      qtAutoAllow: '#14 安全自动审批',
      qtComposerBeam: '#6 输入框流光灯带',
      qtSidebarBeam: '#7 侧栏运行态光效',
      qtStageUpdates: '#3 阶段汇报折叠',
      importPt: '导入 Powertools 历史数据',
      importingPt: '正在导入…',
      openFullDash: '打开完整 OLAP 看板与设置',
      backCompact: '← 返回紧凑快捷卡',
      compactPreview: '紧凑卡视图',
      tabAll: '全览 (看板 + 设置)',
      tabDash: 'OLAP 数据看板',
      tabSettings: '25 项功能设置',
      scanRefresh: '扫描并刷新',
      scanning: '扫描中…',
      includeCli: '合并 CLI 用量',
      rangeWeeklyQuota: '周配额周期',
      rangeToday: '今日',
      range7d: '近 7 天',
      range30d: '近 30 天',
      rangeAll: '全部历史',
      kpiCost: '估算总成本',
      kpiSavings: '缓存节省金额',
      kpiTokens: '总处理 Token',
      kpiRequests: '请求数与峰值速率',
      cacheHit: '缓存命中率',
      dailyTrend: '每日消耗趋势',
      metricCost: '费用',
      metricTokens: 'Token',
      metricReqs: '请求数',
      hoverHint: '悬停或聚焦柱状条查看单日明细',
      noDailyData: '当前选定时间窗口内暂无用量记录',
      modelBreakdown: '模型与角色拆解 (Orchestrator 差价计费)',
      colModel: '模型',
      colRole: '角色',
      colPool: '配额池',
      colReqs: '请求',
      colInput: '输入',
      colCache: '缓存读',
      colOutput: '输出 (含思考)',
      colTps: '均速 TPS',
      colSaved: '缓存省钱',
      colCost: '估算成本',
      projectsTitle: '工作区 / 项目排行',
      noProjects: '暂无项目归属数据',
      settingsCenter: '25 项全功能配置中心',
      searchPlaceholder: '搜索功能编号 (#1-#25)、名称或键名…',
      allGroups: '全部分组',
      resetDefaults: '恢复默认配置',
      confirmReset: '确认恢复全部默认？',
      cancelReset: '取消',
      resetDone: '已恢复全部 25 项默认配置',
      resetIn: '重置于',
      expired: '已过重置点',
      remaining: '剩余',
      checkUpdates: '检查更新',
      checkingUpdates: '检查更新中…',
      updateNow: '立即更新',
      updatingNow: '正在下载并校验…',
      updateReadyTitle: '发现新版本',
      upToDate: '当前已是最新版本',
      updateAppliedFrontend: '热更新完成：前端已实时生效，无需重启',
      updateAppliedRestart: '更新完成：Sidecar 正在无感重启生效，无需重启 Antigravity…',
      updateReconnected: 'Sidecar 已完成无缝重启并生效'
    },
    en: {
      cdpConnected: 'CDP Connected',
      cdpStandby: 'CDP Standby',
      sessions: 'ctx',
      masterEnable: 'Enabled',
      saving: 'Saving…',
      saved: 'Saved',
      saveFailed: 'Save failed — rolled back changes',
      authError: 'Sidecar unauthorized (HTTP 401): missing or invalid X-Sidecar-Token',
      activeSession: 'Active Session & Tasks',
      windowSummary: 'Active Window Summary',
      model: 'Active Model',
      tokens: 'Total Tokens',
      speed: 'Speed / Latency',
      costSaved: 'Cost / Saved',
      noActiveModel: 'No usage yet',
      bindCidPlaceholder: 'Paste Conversation ID for TTFT & tasks…',
      bindBtn: 'Inspect',
      clearBtn: 'Clear',
      quotaPools: 'Quota Pools',
      noQuotaSamples: 'No quota samples yet — auto-synced when chat opens',
      quickToggles: 'Quick Feature Toggles',
      qtTranslate: '#21 Thinking Translate',
      qtAutoAllow: '#14 Auto-Allow Guard',
      qtComposerBeam: '#6 Composer Beam',
      qtSidebarBeam: '#7 Sidebar Beam',
      qtStageUpdates: '#3 Stage Updates',
      importPt: 'Import Powertools Data',
      importingPt: 'Importing…',
      openFullDash: 'Open Full OLAP Dashboard',
      backCompact: '← Compact Aux Card',
      compactPreview: 'Compact Card',
      tabAll: 'All (OLAP + Settings)',
      tabDash: 'OLAP Dashboard',
      tabSettings: '25-Feature Settings',
      scanRefresh: 'Scan & Refresh',
      scanning: 'Scanning…',
      includeCli: 'Include CLI Usage',
      rangeWeeklyQuota: 'Weekly Quota',
      rangeToday: 'Today',
      range7d: '7d',
      range30d: '30d',
      rangeAll: 'All',
      kpiCost: 'Estimated Cost',
      kpiSavings: 'Cache Savings',
      kpiTokens: 'Total Tokens',
      kpiRequests: 'Requests & Peak TPS',
      cacheHit: 'Cache Hit',
      dailyTrend: 'Daily Usage Trend',
      metricCost: 'Cost',
      metricTokens: 'Tokens',
      metricReqs: 'Requests',
      hoverHint: 'Hover or focus any bar to inspect daily totals',
      noDailyData: 'No usage events recorded in this time window',
      modelBreakdown: 'Model & Role Breakdown',
      colModel: 'Model',
      colRole: 'Role',
      colPool: 'Pool',
      colReqs: 'Reqs',
      colInput: 'Input',
      colCache: 'Cache Read',
      colOutput: 'Output (incl. Think)',
      colTps: 'Avg TPS',
      colSaved: 'Saved',
      colCost: 'Est. Cost',
      projectsTitle: 'Project Breakdown',
      noProjects: 'No project usage in selected window',
      settingsCenter: '25-Feature Settings Center',
      searchPlaceholder: 'Filter by #1-#25, feature title, or key…',
      allGroups: 'All Groups',
      resetDefaults: 'Reset Defaults',
      confirmReset: 'Confirm full reset?',
      cancelReset: 'Cancel',
      resetDone: 'Restored all 25 feature defaults',
      resetIn: 'Resets in',
      expired: 'Reset passed',
      remaining: 'left',
      checkUpdates: 'Check Updates',
      checkingUpdates: 'Checking…',
      updateNow: 'Update Now',
      updatingNow: 'Downloading & Verifying…',
      updateReadyTitle: 'Update Available',
      upToDate: 'Already up to date',
      updateAppliedFrontend: 'Hot-updated live — zero restart needed',
      updateAppliedRestart: 'Updated — Sidecar auto-restarting cleanly (no app restart)…',
      updateReconnected: 'Sidecar reconnected on new version'
    }
  };

  function resolveSidecarToken() {
    const injected =
      typeof window.__ANTIGRAVITY_SIDECAR_CONFIG__ === 'object' &&
      window.__ANTIGRAVITY_SIDECAR_CONFIG__ !== null &&
      typeof window.__ANTIGRAVITY_SIDECAR_CONFIG__.token === 'string'
        ? window.__ANTIGRAVITY_SIDECAR_CONFIG__.token
        : '';
    if (injected) return injected;
    const rawSearch =
      typeof window.__ANTIGRAVITY_SIDECAR_SEARCH__ === 'string' && window.__ANTIGRAVITY_SIDECAR_SEARCH__
        ? window.__ANTIGRAVITY_SIDECAR_SEARCH__
        : window.location.search || '';
    const normSearch = rawSearch && !rawSearch.startsWith('?') ? `?${rawSearch}` : rawSearch;
    const params = new URLSearchParams(normSearch);
    return params.get('token') || window.__ANTIGRAVITY_SIDECAR_TOKEN__ || '';
  }

  function resolveInitialCid() {
    const sdkCid = typeof window.sidecar?.conversationId === 'string'
      ? window.sidecar.conversationId.trim()
      : '';
    if (sdkCid) return sdkCid;
    const injectedCid =
      typeof window.__ANTIGRAVITY_SIDECAR_CONFIG__ === 'object' &&
      window.__ANTIGRAVITY_SIDECAR_CONFIG__ !== null &&
      typeof window.__ANTIGRAVITY_SIDECAR_CONFIG__.conversationId === 'string'
        ? window.__ANTIGRAVITY_SIDECAR_CONFIG__.conversationId.trim()
        : '';
    if (injectedCid) return injectedCid;
    const params = new URLSearchParams(window.location.search);
    return (params.get('conversationId') || params.get('cid') || '').trim();
  }

  // Safe DOM factory helpers: strictly createElement / createElementNS + textContent (zero unsafe HTML sinks)
  function el(tag, attrs = null, ...children) {
    const node = document.createElement(tag);
    if (attrs) {
      for (const [k, v] of Object.entries(attrs)) {
        if (v === undefined || v === null || v === false) continue;
        if (k === 'className') {
          node.className = String(v);
        } else if (k === 'text') {
          node.textContent = String(v);
        } else if (k === 'dataset' && typeof v === 'object') {
          for (const [dk, dv] of Object.entries(v)) {
            if (dv !== undefined && dv !== null) node.dataset[dk] = String(dv);
          }
        } else if (k.startsWith('on') && typeof v === 'function') {
          node.addEventListener(k.slice(2).toLowerCase(), v);
        } else if (v === true) {
          node.setAttribute(k, '');
        } else {
          node.setAttribute(k, String(v));
        }
      }
    }
    appendChildren(node, children);
    return node;
  }

  function svgEl(tag, attrs = null, ...children) {
    const node = SVG_NS
      ? document.createElementNS(SVG_NS, tag)
      : document.createElement(tag);
    if (attrs) {
      for (const [k, v] of Object.entries(attrs)) {
        if (v !== undefined && v !== null && v !== false) {
          node.setAttribute(k, String(v));
        }
      }
    }
    appendChildren(node, children);
    return node;
  }

  function appendChildren(parent, list) {
    for (const item of list) {
      if (item === null || item === undefined || item === false) continue;
      if (Array.isArray(item)) {
        appendChildren(parent, item);
      } else if (item instanceof Node) {
        parent.appendChild(item);
      } else {
        parent.appendChild(document.createTextNode(String(item)));
      }
    }
  }

  const state = {
    version: '1.0.0',
    viewOverride: 'auto', // 'auto' | 'force-aux' | 'force-full'
    fullTab: 'all', // 'all' | 'dashboard' | 'settings'
    confirmedSettings: { ...DEFAULT_SETTINGS },
    draftSettings: { ...DEFAULT_SETTINGS },
    pendingPatch: {},
    saveTimer: null,
    saveStatus: 'idle', // 'idle' | 'saving' | 'saved' | 'error'
    banner: null, // { tone: 'error' | 'success', message: string }
    cdp: { connected: false, sessionCount: 0, targets: [] },
    activeRange: 'weeklyQuota',
    chartMetric: 'cost', // 'cost' | 'tokens' | 'requests'
    hoveredDay: null,
    dashboard: null,
    quota: null,
    manualCid: resolveInitialCid(),
    autoCid: '',
    conversationMetrics: null,
    progressData: null,
    migrating: false,
    scanning: false,
    updateStatus: null,
    checkingUpdate: false,
    applyingUpdate: false,
    settingsSearch: '',
    settingsGroupFilter: 'all',
    confirmingReset: false,
    lastPollAt: 0,
    pollTimer: null,
    pollAbort: null
  };

  function langKey() {
    return String(state.draftSettings.language || 'zh-CN').startsWith('zh') ? 'zh' : 'en';
  }

  function t(key) {
    const dict = I18N[langKey()] || I18N.en;
    return dict[key] || I18N.en[key] || key;
  }

  function pickText(bilingualObj) {
    if (!bilingualObj || typeof bilingualObj !== 'object') return String(bilingualObj || '');
    return langKey() === 'zh' ? (bilingualObj.zh || bilingualObj.en || '') : (bilingualObj.en || bilingualObj.zh || '');
  }

  function formatTokens(n) {
    const val = Number(n);
    if (!Number.isFinite(val) || val <= 0) return '0';
    if (state.draftSettings.tokenUnit === 'zh') {
      if (val >= 1e8) return `${(val / 1e8).toFixed(2)}亿`;
      if (val >= 1e4) return `${(val / 1e4).toFixed(val >= 1e6 ? 1 : 2)}万`;
      return Math.round(val).toLocaleString('en-US');
    }
    if (val >= 1e9) return `${(val / 1e9).toFixed(2)}B`;
    if (val >= 1e6) return `${(val / 1e6).toFixed(2)}M`;
    if (val >= 1e3) return `${(val / 1e3).toFixed(1)}K`;
    return String(Math.round(val));
  }

  function formatMoney(usdVal) {
    const num = Number(usdVal);
    if (!Number.isFinite(num)) return '$0.00';
    const code = CURRENCY_META[state.draftSettings.currency] ? state.draftSettings.currency : 'USD';
    const meta = CURRENCY_META[code];
    const converted = num * meta.rate;
    const abs = Math.abs(converted);
    const sign = converted < 0 ? '-' : '';
    if (meta.decimals === 0) {
      if (abs === 0) return `${meta.symbol}0`;
      if (abs < 1) return `${sign}${meta.symbol}${abs.toFixed(2)}`;
      return `${sign}${meta.symbol}${Math.round(abs).toLocaleString('en-US')}`;
    }
    if (abs > 0 && abs < 0.01) {
      return `${sign}${meta.symbol}${abs.toFixed(4)}`;
    }
    return `${sign}${meta.symbol}${abs.toFixed(2)}`;
  }

  function formatUsdExact(usdVal) {
    const num = Number(usdVal);
    if (!Number.isFinite(num)) return '$0.00';
    if (num > 0 && num < 0.01) return `$${num.toFixed(4)}`;
    return `$${num.toFixed(2)}`;
  }

  function formatRelativeTime(targetMs) {
    const ms = Number(targetMs);
    if (!Number.isFinite(ms) || ms <= 0) return '';
    const diff = ms - Date.now();
    if (diff <= 0) return t('expired');
    const mins = Math.floor(diff / 60_000);
    if (mins < 60) return `${t('resetIn')} ${mins}m`;
    const hours = Math.floor(mins / 60);
    if (hours < 48) return `${t('resetIn')} ${hours}h ${mins % 60}m`;
    const days = Math.floor(hours / 24);
    return `${t('resetIn')} ${days}d ${hours % 24}h`;
  }

  // Authenticated Sidecar SDK API wrapper:
  // Primary path uses official `window.sidecar.fetch` from Antigravity's `/preload.js`
  // (which injects host-provided token inside SafeContentFrame `blob:` views where `location.search` is empty).
  // Falls back to `X-Sidecar-Token` from injected config / `?token=` query when opened standalone.
  async function apiRequest(path, { method = 'GET', body, signal } = {}) {
    if (!path.startsWith('/api/')) {
      throw new Error(`Invalid API path: ${path}`);
    }
    const sdkFetch = typeof window.sidecar?.fetch === 'function' ? window.sidecar.fetch : null;
    const headers = {};
    if (!sdkFetch) {
      headers['X-Sidecar-Token'] = resolveSidecarToken();
    }
    const init = {
      method,
      headers,
      cache: 'no-store',
      signal
    };
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    const res = sdkFetch ? await sdkFetch(path, init) : await fetch(path, init);
    let data = null;
    try {
      data = await res.json();
    } catch {
      data = null;
    }
    if (!res.ok || (data && data.ok === false)) {
      const err = new Error(data?.error || `HTTP ${res.status}`);
      err.status = res.status;
      err.code = data?.code || '';
      throw err;
    }
    return data;
  }

  function showBanner(tone, message, autoClearMs = 4500) {
    state.banner = { tone, message };
    renderBannerSlot();
    if (autoClearMs > 0) {
      const snapshot = state.banner;
      setTimeout(() => {
        if (state.banner === snapshot) {
          state.banner = null;
          renderBannerSlot();
        }
      }, autoClearMs);
    }
  }

  // Debounced optimistic settings update with server sync & automatic rollback on error
  function updateSetting(key, value, { immediate = false } = {}) {
    const prevLang = langKey();
    state.draftSettings[key] = value;
    state.pendingPatch[key] = value;
    state.saveStatus = 'saving';

    document.documentElement.lang = state.draftSettings.language || 'zh-CN';

    if (key === 'overviewRange' && OVERVIEW_RANGE_OPTIONS.includes(value)) {
      state.activeRange = value;
    }

    syncSettingControlsInPlace();
    renderStatusIndicators();
    renderAuxQuotaSlot();
    renderFullDashboardSlot();

    if (langKey() !== prevLang) {
      rebuildEntireShell();
    }

    if (state.saveTimer) {
      clearTimeout(state.saveTimer);
      state.saveTimer = null;
    }

    const delay = immediate ? 30 : (typeof value === 'boolean' ? 160 : 360);
    state.saveTimer = setTimeout(() => {
      state.saveTimer = null;
      void flushSettingsPatch();
    }, delay);
  }

  async function flushSettingsPatch() {
    const keys = Object.keys(state.pendingPatch);
    if (keys.length === 0) return;

    const patchToSend = { ...state.pendingPatch };
    state.pendingPatch = {};
    state.saveStatus = 'saving';
    renderStatusIndicators();

    try {
      const res = await apiRequest('/api/settings', {
        method: 'POST',
        body: patchToSend
      });
      if (res?.settings && typeof res.settings === 'object') {
        state.confirmedSettings = { ...DEFAULT_SETTINGS, ...res.settings };
        state.draftSettings = { ...state.confirmedSettings, ...state.pendingPatch };
      }
      state.saveStatus = 'saved';
      syncSettingControlsInPlace();
      renderStatusIndicators();

      if (
        Object.hasOwn(patchToSend, 'pricingMode') ||
        Object.hasOwn(patchToSend, 'includeCliUsage') ||
        Object.hasOwn(patchToSend, 'overviewRange')
      ) {
        void refreshDashboardOnly({ scan: false });
      }
    } catch (err) {
      // Roll back keys that were not re-edited while the request was in flight
      state.draftSettings = { ...state.confirmedSettings, ...state.pendingPatch };
      state.saveStatus = 'error';
      syncSettingControlsInPlace();
      renderStatusIndicators();
      renderAuxQuotaSlot();
      renderFullDashboardSlot();
      showBanner('error', `${t('saveFailed')} (${err.message || 'error'})`, 6000);
    }
  }

  async function handleCheckUpdate() {
    if (state.checkingUpdate || state.applyingUpdate) return;
    state.checkingUpdate = true;
    renderUpdateSlots();
    renderAuxActionsSlot();
    renderTopbarActions();
    try {
      const res = await apiRequest('/api/update/check', { method: 'POST', body: { force: true } });
      state.updateStatus = res;
      if (res?.updateAvailable) {
        showBanner('success', `${t('updateReadyTitle')} v${res.latestVersion}`, 5000);
      } else if (res?.lastError) {
        showBanner('error', res.lastError, 5500);
      } else {
        showBanner('success', `${t('upToDate')} (v${res?.currentVersion || state.version})`, 3500);
      }
    } catch (err) {
      showBanner('error', err?.message || 'Update check failed', 5500);
    } finally {
      state.checkingUpdate = false;
      renderUpdateSlots();
      renderAuxActionsSlot();
      renderTopbarActions();
    }
  }

  async function waitForSidecarReconnect(expectedVer) {
    for (let i = 0; i < 18; i++) {
      await new Promise(r => setTimeout(r, 700));
      try {
        const st = await apiRequest('/api/status');
        if (st?.ok) {
          state.version = st.version || expectedVer || state.version;
          state.updateStatus = st.update || state.updateStatus;
          showBanner('success', `${t('updateReconnected')} (v${state.version})`, 4500);
          void refreshAllData({ scan: false });
          return;
        }
      } catch {}
    }
  }

  async function handleApplyUpdate() {
    if (state.applyingUpdate) return;
    state.applyingUpdate = true;
    renderUpdateSlots();
    renderAuxActionsSlot();
    renderTopbarActions();
    try {
      const res = await apiRequest('/api/update/apply', { method: 'POST', body: {} });
      if (res?.status) state.updateStatus = res.status;
      if (res?.version) state.version = res.version;
      renderStatusIndicators();
      if (res?.restarting) {
        showBanner('success', `${t('updateAppliedRestart')} (v${res.version})`, 0);
        void waitForSidecarReconnect(res.version);
      } else {
        showBanner('success', `${t('updateAppliedFrontend')} (v${res.version})`, 5000);
        void refreshAllData({ scan: false });
      }
    } catch (err) {
      showBanner('error', err?.message || 'Update failed', 6500);
    } finally {
      state.applyingUpdate = false;
      renderUpdateSlots();
      renderAuxActionsSlot();
      renderTopbarActions();
    }
  }

  async function handleImportPowertools() {
    if (state.migrating) return;
    state.migrating = true;
    renderAuxActionsSlot();
    renderTopbarActions();

    try {
      const res = await apiRequest('/api/migrate/powertools', {
        method: 'POST',
        body: { force: true }
      });
      const trCount = res?.translationsImported ?? 0;
      const qtCount = res?.quotaSamplesImported ?? 0;
      const msg = langKey() === 'zh'
        ? `导入完成：译文缓存 ${trCount} 条，配额采样 ${qtCount} 条`
        : `Imported ${trCount} cached translations and ${qtCount} quota samples`;
      showBanner('success', msg, 5000);
      await refreshAllData({ scan: true });
    } catch (err) {
      showBanner('error', err.message || 'Migration failed', 5500);
    } finally {
      state.migrating = false;
      renderAuxActionsSlot();
      renderTopbarActions();
    }
  }

  async function refreshDashboardOnly({ scan = false, signal } = {}) {
    const includeCliFlag = state.draftSettings.includeCliUsage !== false ? '1' : '0';
    const scanFlag = scan ? '1' : '0';
    const qs = new URLSearchParams({
      range: state.activeRange || 'weeklyQuota',
      includeCli: includeCliFlag,
      scan: scanFlag
    });
    const dash = await apiRequest(`/api/metrics/dashboard?${qs.toString()}`, { signal });
    state.dashboard = dash;
    renderAuxSessionSlot();
    renderAuxQuotaSlot();
    renderFullDashboardSlot();
  }

  async function refreshSessionDetails(cid, signal) {
    if (!cid || !/^[a-zA-Z0-9][a-zA-Z0-9_~-]{0,127}$/.test(cid)) {
      state.conversationMetrics = null;
      state.progressData = null;
      return;
    }
    const qs = new URLSearchParams({ conversationId: cid }).toString();
    const [convRes, progRes] = await Promise.allSettled([
      apiRequest(`/api/metrics/conversation?${qs}`, { signal }),
      apiRequest(`/api/progress?${qs}`, { signal })
    ]);
    state.conversationMetrics = convRes.status === 'fulfilled' && convRes.value?.ok ? convRes.value : null;
    state.progressData = progRes.status === 'fulfilled' && progRes.value?.ok ? progRes.value : null;
  }

  async function refreshAllData({ scan = false } = {}) {
    if (document.hidden) return;
    if (state.pollAbort) {
      state.pollAbort.abort();
    }
    const controller = new AbortController();
    state.pollAbort = controller;
    const { signal } = controller;

    try {
      const prevLang = langKey();
      const [statusRes, quotaRes] = await Promise.all([
        apiRequest('/api/status', { signal }),
        apiRequest('/api/quota', { signal })
      ]);

      state.version = statusRes?.version || state.version;
      state.cdp = statusRes?.cdp || { connected: false, sessionCount: 0, targets: [] };
      if (statusRes?.update) state.updateStatus = statusRes.update;
      state.autoCid = String(statusRes?.activeConversationId || statusRes?.cdp?.activeConversationId || '').trim();
      state.quota = quotaRes;

      if (statusRes?.settings && Object.keys(state.pendingPatch).length === 0 && !state.saveTimer) {
        state.confirmedSettings = { ...DEFAULT_SETTINGS, ...statusRes.settings };
        state.draftSettings = { ...state.confirmedSettings };
        if (!state.dashboard && state.confirmedSettings.overviewRange) {
          state.activeRange = state.confirmedSettings.overviewRange;
        }
      }

      const effectiveCid = state.manualCid || state.autoCid;
      await Promise.all([
        refreshDashboardOnly({ scan, signal }),
        refreshSessionDetails(effectiveCid, signal)
      ]);

      state.lastPollAt = Date.now();
      if (state.banner?.tone === 'error' && state.banner.message === t('authError')) {
        state.banner = null;
      }

      if (langKey() !== prevLang) {
        rebuildEntireShell();
      } else {
        renderBannerSlot();
        renderUpdateSlots();
        renderStatusIndicators();
        renderAuxSessionSlot();
        renderAuxQuotaSlot();
        renderFullDashboardSlot();
        syncSettingControlsInPlace();
      }
    } catch (err) {
      if (err?.name === 'AbortError') return;
      if (err?.status === 401) {
        showBanner('error', t('authError'), 0);
      } else {
        showBanner('error', err?.message || 'Sidecar sync failed', 6000);
      }
    }
  }

  // Smart visibility-aware polling: completely stops timer & IO when document.hidden is true
  function stopPolling() {
    if (state.pollTimer) {
      clearInterval(state.pollTimer);
      state.pollTimer = null;
    }
    if (state.pollAbort) {
      state.pollAbort.abort();
      state.pollAbort = null;
    }
  }

  function startPolling() {
    stopPolling();
    if (document.hidden) return;
    state.pollTimer = setInterval(() => {
      if (document.hidden) {
        stopPolling();
        return;
      }
      void refreshAllData({ scan: false });
    }, POLL_INTERVAL_MS);
  }

  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      stopPolling();
    } else {
      if (Date.now() - state.lastPollAt > 3500) {
        void refreshAllData({ scan: false });
      }
      startPolling();
    }
  });

  // UI Component Builders
  function createToggleButton(settingKey, ariaLabel) {
    const checked = Boolean(state.draftSettings[settingKey]);
    const btn = el(
      'button',
      {
        type: 'button',
        role: 'switch',
        className: 'toggle-switch',
        'aria-checked': String(checked),
        'aria-label': ariaLabel || settingKey,
        dataset: { settingKey, controlKind: 'toggle' },
        onClick: () => {
          updateSetting(settingKey, !state.draftSettings[settingKey]);
        }
      },
      el('span', { className: 'toggle-thumb' })
    );
    return btn;
  }

  function resolveVisibleQuotaPools() {
    const hideClaude = Boolean(state.draftSettings.hideClaudeQuota);
    const weeklyPools = Array.isArray(state.quota?.weeklyWindow?.pools) ? state.quota.weeklyWindow.pools : [];
    const dashPools = Array.isArray(state.dashboard?.quotaPools) ? state.dashboard.quotaPools : [];
    const samples = Array.isArray(state.quota?.samples) ? state.quota.samples : [];

    const merged = new Map();
    const ensurePool = (key, label) => {
      if (!merged.has(key)) {
        merged.set(key, {
          key,
          label,
          remainingFraction: null,
          resetTimeMs: null,
          requests: 0,
          tokens: 0,
          costUsd: 0
        });
      }
      return merged.get(key);
    };

    ensurePool('gemini', 'Gemini');
    ensurePool('argon', 'Argon');
    if (!hideClaude) ensurePool('claude', 'Claude / GPT');

    for (const wp of weeklyPools) {
      if (!wp?.key) continue;
      if (hideClaude && wp.key === 'claude') continue;
      const item = ensurePool(wp.key, wp.label || wp.key);
      if (typeof wp.remainingFraction === 'number') item.remainingFraction = wp.remainingFraction;
      if (wp.resetTimeMs) item.resetTimeMs = wp.resetTimeMs;
    }

    for (const s of samples) {
      const bid = String(s.bucketId || '').toLowerCase();
      const key = bid.includes('argon') ? 'argon' : (bid.includes('claude') || bid.includes('gpt') ? 'claude' : 'gemini');
      if (hideClaude && key === 'claude') continue;
      const item = ensurePool(key, key === 'argon' ? 'Argon' : (key === 'claude' ? 'Claude / GPT' : 'Gemini'));
      if (item.remainingFraction === null && typeof s.remainingFraction === 'number') {
        item.remainingFraction = s.remainingFraction;
      }
      if (!item.resetTimeMs && s.resetTimeMs) {
        item.resetTimeMs = s.resetTimeMs;
      }
    }

    for (const dp of dashPools) {
      const key = dp?.quota_pool || 'other';
      if (hideClaude && key === 'claude') continue;
      if (key === 'other' && (dp.tokens || 0) === 0) continue;
      const label = key === 'gemini' ? 'Gemini' : (key === 'argon' ? 'Argon' : (key === 'claude' ? 'Claude / GPT' : key));
      const item = ensurePool(key, label);
      item.requests += dp.requests || 0;
      item.tokens += dp.tokens || 0;
      item.costUsd += dp.cost_usd || 0;
    }

    return [...merged.values()];
  }

  function createQuotaRingSvg(fraction, poolKey) {
    const r = 13.5;
    const c = 2 * Math.PI * r;
    const pct = typeof fraction === 'number' ? Math.max(0, Math.min(1, fraction)) : null;
    const offset = pct === null ? c * 0.75 : c * (1 - pct);
    let strokeColor = 'var(--accent)';
    if (poolKey === 'argon') strokeColor = 'var(--violet)';
    else if (poolKey === 'claude') strokeColor = 'var(--amber)';
    if (pct !== null && pct < 0.15) strokeColor = 'var(--rose)';

    return svgEl(
      'svg',
      { class: 'quota-ring-svg', viewBox: '0 0 34 34', 'aria-hidden': 'true' },
      svgEl('circle', {
        cx: '17',
        cy: '17',
        r: String(r),
        fill: 'none',
        stroke: 'var(--bg-hover)',
        'stroke-width': '3.4'
      }),
      svgEl('circle', {
        cx: '17',
        cy: '17',
        r: String(r),
        fill: 'none',
        stroke: strokeColor,
        'stroke-width': '3.4',
        'stroke-linecap': 'round',
        'stroke-dasharray': c.toFixed(2),
        'stroke-dashoffset': offset.toFixed(2),
        transform: 'rotate(-90 17 17)'
      })
    );
  }

  function buildQuotaPoolsNodes() {
    const pools = resolveVisibleQuotaPools();
    const hasAnySampleOrUsage = pools.some(p => p.remainingFraction !== null || p.tokens > 0);
    const list = el('div', { className: 'quota-list' });

    for (const p of pools) {
      const pctNum = p.remainingFraction !== null ? Math.round(p.remainingFraction * 100) : null;
      const pctLabel = pctNum !== null ? `${pctNum}% ${t('remaining')}` : (p.tokens > 0 ? `${formatTokens(p.tokens)} tok` : '—');
      const tone = pctNum !== null && pctNum < 15 ? 'danger' : (p.key === 'argon' ? 'violet' : (p.key === 'claude' ? 'warn' : 'ok'));
      const barWidth = pctNum !== null ? `${pctNum}%` : (p.tokens > 0 ? '100%' : '0%');
      const metaParts = [];
      if (p.tokens > 0) metaParts.push(`${formatTokens(p.tokens)} tok · ${formatMoney(p.costUsd)}`);
      if (p.resetTimeMs) metaParts.push(formatRelativeTime(p.resetTimeMs));

      list.appendChild(
        el(
          'div',
          { className: 'quota-row' },
          createQuotaRingSvg(p.remainingFraction, p.key),
          el(
            'div',
            { className: 'quota-info' },
            el(
              'div',
              { className: 'quota-top' },
              el('span', { className: 'quota-name', text: p.label }),
              el('span', { className: 'quota-pct tabular', text: pctLabel })
            ),
            el(
              'div',
              { className: 'meter-track' },
              el('div', { className: 'meter-fill', style: `width:${barWidth}`, dataset: { tone } })
            ),
            metaParts.length > 0
              ? el('div', { className: 'quota-meta tabular', text: metaParts.join(' · ') })
              : null
          )
        )
      );
    }

    if (!hasAnySampleOrUsage) {
      list.appendChild(el('div', { className: 'quota-meta', text: t('noQuotaSamples') }));
    }
    return list;
  }

  // Slot references for zero-flicker updates that preserve input focus
  let slots = {};

  function renderBannerSlot() {
    if (!slots.bannerHost) return;
    if (!state.banner) {
      slots.bannerHost.replaceChildren();
      return;
    }
    const bar = el(
      'div',
      { className: 'banner-bar', dataset: { tone: state.banner.tone }, role: 'status' },
      el('span', { className: 'banner-text', text: state.banner.message }),
      el('button', {
        type: 'button',
        className: 'btn btn-ghost',
        text: '✕',
        'aria-label': 'Dismiss',
        onClick: () => {
          state.banner = null;
          renderBannerSlot();
        }
      })
    );
    slots.bannerHost.replaceChildren(bar);
  }

  function buildSaveBadge() {
    if (state.saveStatus === 'saving') {
      return el('span', { className: 'pill', dataset: { tone: 'accent' }, text: t('saving') });
    }
    if (state.saveStatus === 'saved') {
      return el('span', { className: 'pill', dataset: { tone: 'ok' }, text: t('saved') });
    }
    if (state.saveStatus === 'error') {
      return el('span', { className: 'pill', dataset: { tone: 'error' }, text: '!' });
    }
    return null;
  }

  function buildCdpBadge() {
    const connected = Boolean(state.cdp?.connected);
    const count = Number(state.cdp?.sessionCount || 0);
    const label = connected
      ? `${t('cdpConnected')} (${count} ${t('sessions')})`
      : t('cdpStandby');
    return el(
      'span',
      { className: 'pill', dataset: { tone: connected ? 'ok' : 'warn' } },
      el('span', { className: 'status-dot', dataset: { state: connected ? 'connected' : 'standby' } }),
      el('span', { text: label })
    );
  }

  function renderStatusIndicators() {
    if (slots.auxCdpHost) {
      slots.auxCdpHost.replaceChildren(buildCdpBadge(), buildSaveBadge());
    }
    if (slots.fullCdpHost) {
      slots.fullCdpHost.replaceChildren(buildCdpBadge(), buildSaveBadge());
    }
    if (slots.auxVerEl) slots.auxVerEl.textContent = `v${state.version}`;
    if (slots.fullVerEl) slots.fullVerEl.textContent = `v${state.version}`;
  }

  function renderAuxSessionSlot() {
    if (!slots.auxSessionBody) return;
    const conv = state.conversationMetrics;
    const prog = state.progressData;
    const dash = state.dashboard;

    const lastTurn = Array.isArray(conv?.turns) && conv.turns.length > 0 ? conv.turns[conv.turns.length - 1] : null;
    const topDashModel = Array.isArray(dash?.models) && dash.models.length > 0 ? dash.models[0] : null;

    const modelLabel = conv?.modelName || lastTurn?.modelName || topDashModel?.model_name || t('noActiveModel');
    const tokTotal = conv
      ? (conv.telemetry?.totalTokens || 0)
      : (dash?.summary?.totalTokens || 0);
    const cachePct = conv
      ? conv.telemetry?.cacheHitPercent
      : dash?.summary?.cacheHitPercent;
    const tpsVal = lastTurn?.tps ?? prog?.tps ?? dash?.summary?.peakTps ?? null;
    const costVal = conv ? (conv.telemetry?.costUsd || 0) : (dash?.summary?.costUsd || 0);
    const savedVal = conv ? (conv.telemetry?.cacheSavingsUsd || 0) : (dash?.summary?.cacheSavingsUsd || 0);

    const grid = el(
      'div',
      { className: 'aux-stat-grid' },
      el(
        'div',
        { className: 'mini-metric' },
        el('div', { className: 'mini-metric-label', text: t('model') }),
        el('div', { className: 'mini-metric-val', title: modelLabel, text: modelLabel }),
        conv?.projectName
          ? el('div', { className: 'mini-metric-sub', text: conv.projectName })
          : null
      ),
      el(
        'div',
        { className: 'mini-metric' },
        el('div', { className: 'mini-metric-label', text: t('tokens') }),
        el('div', { className: 'mini-metric-val tabular', text: formatTokens(tokTotal) }),
        cachePct != null
          ? el('div', { className: 'mini-metric-sub tabular', text: `${t('cacheHit')} ${cachePct}%` })
          : null
      ),
      el(
        'div',
        { className: 'mini-metric' },
        el('div', { className: 'mini-metric-label', text: t('speed') }),
        el('div', { className: 'mini-metric-val tabular', text: tpsVal != null ? `${Number(tpsVal).toFixed(1)} tok/s` : '—' }),
        lastTurn?.ttftMs != null
          ? el('div', { className: 'mini-metric-sub tabular', text: `TTFT ${Math.round(lastTurn.ttftMs)} ms` })
          : (lastTurn?.durationMs != null
              ? el('div', { className: 'mini-metric-sub tabular', text: `${(lastTurn.durationMs / 1000).toFixed(1)}s turn` })
              : null)
      ),
      el(
        'div',
        { className: 'mini-metric' },
        el('div', { className: 'mini-metric-label', text: t('costSaved') }),
        el('div', { className: 'mini-metric-val tabular', text: formatMoney(costVal) }),
        el('div', { className: 'mini-metric-sub tabular', text: `-${formatMoney(savedVal)}` })
      )
    );

    const children = [grid];

    if (prog && (prog.focus || prog.totalTasks > 0)) {
      const pct = prog.totalTasks > 0 ? Math.round((prog.completedTasks / prog.totalTasks) * 100) : 0;
      const taskItems = (Array.isArray(prog.tasks) ? prog.tasks.slice(0, 5) : []).map(task => {
        const icon = task.status === 'complete'
          ? '✓'
          : (task.status === 'in_progress' || task.status === 'running' ? '●' : '○');
        return el(
          'li',
          { className: 'task-mini-item', dataset: { status: task.status || 'pending' } },
          el('span', { className: 'mono', text: icon }),
          el('span', { className: 'task-mini-text', text: task.title })
        );
      });

      children.push(
        el(
          'div',
          { className: 'progress-box' },
          el(
            'div',
            { className: 'progress-head' },
            el('span', { className: 'progress-focus', text: prog.focus || prog.status || '' }),
            prog.totalTasks > 0
              ? el('span', { className: 'mono tabular', text: `${prog.completedTasks}/${prog.totalTasks}` })
              : null
          ),
          prog.totalTasks > 0
            ? el('div', { className: 'meter-track' }, el('div', { className: 'meter-fill', style: `width:${pct}%`, dataset: { tone: pct === 100 ? 'ok' : 'accent' } }))
            : null,
          taskItems.length > 0 ? el('ul', { className: 'task-mini-list' }, taskItems) : null
        )
      );
    }

    slots.auxSessionBody.replaceChildren(...children);
    if (slots.auxSessionHeading) {
      slots.auxSessionHeading.textContent = conv ? t('activeSession') : t('windowSummary');
    }
  }

  function renderAuxQuotaSlot() {
    if (!slots.auxQuotaBody) return;
    slots.auxQuotaBody.replaceChildren(buildQuotaPoolsNodes());
  }

  function buildUpdateCardNode() {
    const u = state.updateStatus;
    if (!u || !u.updateAvailable) return null;
    const notes = u.releaseNotes ? el('div', { className: 'update-notes', text: u.releaseNotes }) : null;
    return el(
      'section',
      { className: 'surface-card update-card', role: 'status' },
      el(
        'div',
        { className: 'update-card-row' },
        el(
          'div',
          { className: 'update-card-info' },
          el('div', { className: 'update-card-title', text: `${t('updateReadyTitle')} v${u.latestVersion}` }),
          el('div', { className: 'update-card-sub mono', text: `v${u.currentVersion || state.version} -> v${u.latestVersion}` }),
          notes
        ),
        el('button', {
          type: 'button',
          className: 'btn btn-primary',
          disabled: state.applyingUpdate,
          text: state.applyingUpdate ? t('updatingNow') : t('updateNow'),
          onClick: () => { void handleApplyUpdate(); }
        })
      )
    );
  }

  function renderUpdateSlots() {
    if (slots.auxUpdateHost) {
      const card = buildUpdateCardNode();
      slots.auxUpdateHost.replaceChildren(...(card ? [card] : []));
    }
    if (slots.fullUpdateHost) {
      const card = buildUpdateCardNode();
      slots.fullUpdateHost.replaceChildren(...(card ? [card] : []));
    }
  }

  function renderAuxActionsSlot() {
    if (!slots.auxActionsBody) return;
    const checkUpdBtn = el('button', {
      type: 'button',
      className: 'btn btn-block',
      disabled: state.checkingUpdate || state.applyingUpdate,
      text: state.checkingUpdate ? t('checkingUpdates') : t('checkUpdates'),
      onClick: () => { void handleCheckUpdate(); }
    });
    const scanBtn = el('button', {
      type: 'button',
      className: 'btn btn-block',
      disabled: state.scanning,
      text: state.scanning ? t('scanning') : t('scanRefresh'),
      onClick: async () => {
        if (state.scanning) return;
        state.scanning = true;
        renderAuxActionsSlot();
        renderTopbarActions();
        try {
          await refreshAllData({ scan: true });
        } finally {
          state.scanning = false;
          renderAuxActionsSlot();
          renderTopbarActions();
        }
      }
    });
    const importBtn = el('button', {
      type: 'button',
      className: 'btn btn-block',
      disabled: state.migrating,
      text: state.migrating ? t('importingPt') : t('importPt'),
      onClick: () => { void handleImportPowertools(); }
    });
    const openFullBtn = el('button', {
      type: 'button',
      className: 'btn btn-primary btn-block',
      text: t('openFullDash'),
      onClick: () => {
        state.viewOverride = 'force-full';
        syncViewAttribute();
      }
    });
    slots.auxActionsBody.replaceChildren(checkUpdBtn, scanBtn, importBtn, openFullBtn);
  }

  function renderTopbarActions() {
    if (!slots.topbarActionsHost) return;
    const checkUpdBtn = el('button', {
      type: 'button',
      className: 'btn',
      disabled: state.checkingUpdate || state.applyingUpdate,
      text: state.checkingUpdate ? t('checkingUpdates') : t('checkUpdates'),
      onClick: () => { void handleCheckUpdate(); }
    });
    const scanBtn = el('button', {
      type: 'button',
      className: 'btn',
      disabled: state.scanning,
      text: state.scanning ? t('scanning') : t('scanRefresh'),
      onClick: async () => {
        if (state.scanning) return;
        state.scanning = true;
        renderTopbarActions();
        try {
          await refreshAllData({ scan: true });
        } finally {
          state.scanning = false;
          renderTopbarActions();
        }
      }
    });

    const importBtn = el('button', {
      type: 'button',
      className: 'btn',
      disabled: state.migrating,
      text: state.migrating ? t('importingPt') : t('importPt'),
      onClick: () => { void handleImportPowertools(); }
    });

    const switchCompactBtn = el('button', {
      type: 'button',
      className: 'btn',
      text: state.viewOverride === 'force-full' ? t('backCompact') : t('compactPreview'),
      onClick: () => {
        state.viewOverride = state.viewOverride === 'force-full' ? 'auto' : 'force-aux';
        syncViewAttribute();
      }
    });

    slots.topbarActionsHost.replaceChildren(checkUpdBtn, scanBtn, importBtn, switchCompactBtn);
  }

  // Interactive SVG Daily Bar Chart (100% createElementNS)
  function buildDailyChartSection() {
    const days = Array.isArray(state.dashboard?.days) ? state.dashboard.days : [];
    const readoutEl = el('div', { className: 'chart-readout tabular', text: t('hoverHint') });

    const metricSeg = el(
      'div',
      { className: 'seg-group', role: 'group' },
      ['cost', 'tokens', 'requests'].map(m => {
        const label = m === 'cost' ? t('metricCost') : (m === 'tokens' ? t('metricTokens') : t('metricReqs'));
        return el('button', {
          type: 'button',
          className: 'seg-btn',
          'aria-pressed': String(state.chartMetric === m),
          text: label,
          onClick: () => {
            state.chartMetric = m;
            renderFullDashboardSlot();
          }
        });
      })
    );

    const header = el(
      'div',
      { className: 'chart-header' },
      el('div', null, el('h2', { className: 'section-heading', text: t('dailyTrend') }), readoutEl),
      metricSeg
    );

    const W = 680;
    const H = 196;
    const padL = 56;
    const padR = 14;
    const padT = 14;
    const padB = 28;
    const plotW = W - padL - padR;
    const plotH = H - padT - padB;

    const svg = svgEl('svg', {
      class: 'daily-chart-svg',
      viewBox: `0 0 ${W} ${H}`,
      role: 'img',
      'aria-label': t('dailyTrend')
    });

    if (days.length === 0) {
      svg.appendChild(
        svgEl('rect', {
          x: String(padL),
          y: String(padT),
          width: String(plotW),
          height: String(plotH),
          rx: '8',
          fill: 'var(--bg-subtle)'
        })
      );
      const emptyTxt = svgEl('text', {
        x: String(W / 2),
        y: String(H / 2 + 4),
        'text-anchor': 'middle',
        class: 'chart-empty-text'
      }, t('noDailyData'));
      svg.appendChild(emptyTxt);
      return el('section', { className: 'surface-card' }, header, el('div', { className: 'daily-svg-wrap' }, svg));
    }

    const getVal = d => {
      if (state.chartMetric === 'tokens') return Number(d.tokens) || 0;
      if (state.chartMetric === 'requests') return Number(d.requests) || 0;
      return Number(d.cost_usd) || 0;
    };

    const formatAxisVal = v => {
      if (state.chartMetric === 'tokens') return formatTokens(v);
      if (state.chartMetric === 'requests') return String(Math.round(v));
      return formatMoney(v);
    };

    const maxRaw = Math.max(...days.map(getVal), 0);
    const maxVal = maxRaw > 0 ? maxRaw : 1;

    for (let g = 0; g <= 3; g++) {
      const ratio = g / 3;
      const y = padT + plotH - ratio * plotH;
      svg.appendChild(
        svgEl('line', {
          x1: String(padL),
          y1: y.toFixed(1),
          x2: String(W - padR),
          y2: y.toFixed(1),
          class: 'chart-gridline'
        })
      );
      svg.appendChild(
        svgEl(
          'text',
          {
            x: String(padL - 6),
            y: (y + 3.5).toFixed(1),
            'text-anchor': 'end',
            class: 'chart-axis-text'
          },
          formatAxisVal(maxVal * ratio)
        )
      );
    }

    const slotW = plotW / days.length;
    const barW = Math.max(4, Math.min(34, slotW * 0.68));
    const labelStep = Math.max(1, Math.ceil(days.length / 8));

    const updateReadout = d => {
      readoutEl.textContent = `${d.date} · ${formatMoney(d.cost_usd)} · ${formatTokens(d.tokens)} tok · ${d.requests || 0} reqs`;
    };

    days.forEach((d, idx) => {
      const v = getVal(d);
      const barH = Math.max(v > 0 ? 3 : 1, (v / maxVal) * plotH);
      const x = padL + idx * slotW + (slotW - barW) / 2;
      const y = padT + plotH - barH;

      const rect = svgEl(
        'rect',
        {
          x: x.toFixed(1),
          y: y.toFixed(1),
          width: barW.toFixed(1),
          height: barH.toFixed(1),
          rx: '3',
          tabindex: '0',
          class: 'chart-bar',
          'aria-label': `${d.date}: ${formatMoney(d.cost_usd)}, ${formatTokens(d.tokens)} tokens`
        },
        svgEl('title', null, `${d.date} | ${formatMoney(d.cost_usd)} | ${formatTokens(d.tokens)} tokens | ${d.requests} reqs`)
      );

      rect.addEventListener('mouseenter', () => updateReadout(d));
      rect.addEventListener('focus', () => updateReadout(d));
      svg.appendChild(rect);

      if (idx % labelStep === 0 || idx === days.length - 1) {
        const shortDate = String(d.date || '').slice(5);
        svg.appendChild(
          svgEl(
            'text',
            {
              x: (x + barW / 2).toFixed(1),
              y: String(H - 8),
              'text-anchor': 'middle',
              class: 'chart-axis-text'
            },
            shortDate
          )
        );
      }
    });

    if (days.length > 0) {
      updateReadout(days[days.length - 1]);
    }

    return el('section', { className: 'surface-card' }, header, el('div', { className: 'daily-svg-wrap' }, svg));
  }

  function buildRoleBadge(role) {
    const clean = String(role || '').toLowerCase();
    if (clean === 'planner') {
      return el('span', { className: 'pill', dataset: { tone: 'accent' }, text: 'planner' });
    }
    if (clean === 'execution') {
      return el('span', { className: 'pill', dataset: { tone: 'ok' }, text: 'execution' });
    }
    if (clean === 'compaction') {
      return el('span', { className: 'pill', dataset: { tone: 'warn' }, text: 'compaction' });
    }
    return el('span', { className: 'pill', text: clean || 'standard' });
  }

  function renderFullDashboardSlot() {
    if (!slots.fullDashboardHost) return;
    if (state.fullTab === 'settings') {
      slots.fullDashboardHost.replaceChildren();
      return;
    }

    const summary = state.dashboard?.summary || {
      totalRequests: 0,
      inputTokens: 0,
      cacheReadTokens: 0,
      outputTokens: 0,
      thinkingTokens: 0,
      totalTokens: 0,
      cacheHitPercent: null,
      costUsd: 0,
      cacheSavingsUsd: 0,
      errorCount: 0,
      peakTps: null
    };

    const rangeButtons = [
      { id: 'weeklyQuota', label: t('rangeWeeklyQuota') },
      { id: 'today', label: t('rangeToday') },
      { id: '7d', label: t('range7d') },
      { id: '30d', label: t('range30d') },
      { id: 'all', label: t('rangeAll') }
    ].map(r =>
      el('button', {
        type: 'button',
        className: 'seg-btn',
        'aria-pressed': String(state.activeRange === r.id),
        text: r.label,
        onClick: () => {
          state.activeRange = r.id;
          if (OVERVIEW_RANGE_OPTIONS.includes(r.id)) {
            updateSetting('overviewRange', r.id, { immediate: true });
          } else {
            renderFullDashboardSlot();
            void refreshDashboardOnly({ scan: false });
          }
        }
      })
    );

    const toolbar = el(
      'div',
      { className: 'dash-toolbar' },
      el('div', { className: 'seg-group', role: 'group' }, rangeButtons),
      el(
        'div',
        { className: 'inline-switch-label' },
        el('span', { text: t('includeCli') }),
        createToggleButton('includeCliUsage', t('includeCli'))
      )
    );

    const showUsdSub = state.draftSettings.currency && state.draftSettings.currency !== 'USD';
    const kpiGrid = el(
      'div',
      { className: 'kpi-grid' },
      el(
        'article',
        { className: 'kpi-card' },
        el(
          'div',
          { className: 'kpi-label' },
          el('span', { text: t('kpiCost') }),
          el('span', { className: 'pill', text: state.draftSettings.pricingMode })
        ),
        el('div', { className: 'kpi-value tabular', text: formatMoney(summary.costUsd) }),
        el('div', {
          className: 'kpi-sub tabular',
          text: showUsdSub
            ? `${formatUsdExact(summary.costUsd)} USD`
            : `${summary.totalRequests || 0} requests`
        })
      ),
      el(
        'article',
        { className: 'kpi-card' },
        el(
          'div',
          { className: 'kpi-label' },
          el('span', { text: t('kpiSavings') }),
          summary.cacheHitPercent != null
            ? el('span', { className: 'pill', dataset: { tone: 'ok' }, text: `${summary.cacheHitPercent}%` })
            : null
        ),
        el('div', { className: 'kpi-value tabular', dataset: { tone: 'emerald' }, text: formatMoney(summary.cacheSavingsUsd) }),
        el('div', {
          className: 'kpi-sub tabular',
          text: `${t('colCache')}: ${formatTokens(summary.cacheReadTokens)}`
        })
      ),
      el(
        'article',
        { className: 'kpi-card' },
        el('div', { className: 'kpi-label' }, el('span', { text: t('kpiTokens') })),
        el('div', { className: 'kpi-value tabular', text: formatTokens(summary.totalTokens) }),
        el('div', {
          className: 'kpi-sub tabular',
          text: `In ${formatTokens(summary.inputTokens)} · Out ${formatTokens(summary.outputTokens)} · Think ${formatTokens(summary.thinkingTokens)}`
        })
      ),
      el(
        'article',
        { className: 'kpi-card' },
        el('div', { className: 'kpi-label' }, el('span', { text: t('kpiRequests') })),
        el('div', { className: 'kpi-value tabular', text: String(summary.totalRequests || 0) }),
        el('div', {
          className: 'kpi-sub tabular',
          text: summary.peakTps != null
            ? `Peak ${Number(summary.peakTps).toFixed(1)} tok/s · Errors ${summary.errorCount || 0}`
            : `Errors ${summary.errorCount || 0}`
        })
      )
    );

    const chartSection = buildDailyChartSection();

    // Model Breakdown Table with planner / execution / compaction role badges
    const models = Array.isArray(state.dashboard?.models) ? state.dashboard.models : [];
    const modelRows = models.map(m =>
      el(
        'tr',
        null,
        el('td', { className: 'mono', text: m.model_name || m.model_id || 'unknown' }),
        el('td', null, buildRoleBadge(m.role)),
        el('td', null, el('span', { className: 'pill', text: m.quota_pool || 'other' })),
        el('td', { className: 'num', text: String(m.requests || 0) }),
        el('td', { className: 'num', text: formatTokens(m.input_tokens) }),
        el('td', { className: 'num', text: formatTokens(m.cache_read_tokens) }),
        el('td', { className: 'num', text: formatTokens(m.output_tokens) }),
        el('td', { className: 'num', text: m.avg_tps != null ? `${m.avg_tps}` : '—' }),
        el('td', { className: 'num', text: formatMoney(m.cache_savings_usd) }),
        el('td', { className: 'num', text: formatMoney(m.cost_usd) })
      )
    );

    const modelTableCard = el(
      'section',
      { className: 'surface-card' },
      el('div', { className: 'chart-header' }, el('h2', { className: 'section-heading', text: t('modelBreakdown') })),
      models.length === 0
        ? el('div', { className: 'empty-note', text: t('noDailyData') })
        : el(
            'div',
            { className: 'table-scroll' },
            el(
              'table',
              { className: 'data-table' },
              el(
                'thead',
                null,
                el(
                  'tr',
                  null,
                  el('th', { text: t('colModel') }),
                  el('th', { text: t('colRole') }),
                  el('th', { text: t('colPool') }),
                  el('th', { className: 'num', text: t('colReqs') }),
                  el('th', { className: 'num', text: t('colInput') }),
                  el('th', { className: 'num', text: t('colCache') }),
                  el('th', { className: 'num', text: t('colOutput') }),
                  el('th', { className: 'num', text: t('colTps') }),
                  el('th', { className: 'num', text: t('colSaved') }),
                  el('th', { className: 'num', text: t('colCost') })
                )
              ),
              el('tbody', null, modelRows)
            )
          )
    );

    // Projects & Quota Pools 2-Column Split
    const projects = (Array.isArray(state.dashboard?.projects) ? state.dashboard.projects : [])
      .filter(p => p.project_name || p.project_path || p.tokens > 0)
      .slice(0, 8);
    const maxProjTokens = Math.max(...projects.map(p => p.tokens || 0), 1);

    const projectsCard = el(
      'section',
      { className: 'surface-card' },
      el('div', { className: 'chart-header' }, el('h2', { className: 'section-heading', text: t('projectsTitle') })),
      projects.length === 0
        ? el('div', { className: 'empty-note', text: t('noProjects') })
        : el(
            'div',
            { className: 'project-list' },
            projects.map(p => {
              const title = p.project_name || (p.project_path ? p.project_path.split(/[\\/]/).pop() : '(Workspace)');
              const pct = Math.max(2, Math.round(((p.tokens || 0) / maxProjTokens) * 100));
              return el(
                'div',
                { className: 'project-item' },
                el(
                  'div',
                  { className: 'project-head' },
                  el('span', { className: 'project-name', text: title }),
                  el('span', { className: 'mono tabular', text: `${formatMoney(p.cost_usd)} · ${formatTokens(p.tokens)}` })
                ),
                p.project_path ? el('div', { className: 'project-path mono', title: p.project_path, text: p.project_path }) : null,
                el('div', { className: 'meter-track' }, el('div', { className: 'meter-fill', style: `width:${pct}%` }))
              );
            })
          )
    );

    const quotaCard = el(
      'section',
      { className: 'surface-card' },
      el('div', { className: 'chart-header' }, el('h2', { className: 'section-heading', text: t('quotaPools') })),
      buildQuotaPoolsNodes()
    );

    slots.fullDashboardHost.replaceChildren(
      toolbar,
      kpiGrid,
      chartSection,
      modelTableCard,
      el('div', { className: 'split-panels' }, projectsCard, quotaCard)
    );
  }

  function createFieldControl(field) {
    const key = field.key;
    const val = state.draftSettings[key];

    if (field.type === 'toggle') {
      return createToggleButton(key, pickText(field.label));
    }

    if (field.type === 'select') {
      const sel = el(
        'select',
        {
          className: 'select-ctrl',
          'aria-label': pickText(field.label),
          dataset: { settingKey: key, controlKind: 'select' },
          onChange: e => {
            updateSetting(key, e.target.value, { immediate: true });
          }
        },
        (field.options || []).map(opt =>
          el('option', {
            value: opt,
            selected: String(val) === String(opt),
            text: opt === '' ? '(Auto / UI)' : opt
          })
        )
      );
      sel.value = String(val ?? '');
      return sel;
    }

    if (field.type === 'range') {
      const readout = el('span', {
        className: 'mono tabular',
        dataset: { rangeReadoutFor: key },
        text: `${val}${field.unit || ''}`
      });
      const input = el('input', {
        type: 'range',
        className: 'range-ctrl',
        min: field.min ?? 0,
        max: field.max ?? 100,
        step: field.step ?? 1,
        value: String(val ?? 0),
        'aria-label': pickText(field.label),
        dataset: { settingKey: key, controlKind: 'range', unit: field.unit || '' },
        onInput: e => {
          const num = Number(e.target.value);
          readout.textContent = `${num}${field.unit || ''}`;
          updateSetting(key, num);
        }
      });
      return el('span', { className: 'field-ctrl-wrap' }, input, readout);
    }

    if (field.type === 'color') {
      const hexLabel = el('span', {
        className: 'mono',
        dataset: { colorReadoutFor: key },
        text: String(val || '#2F75C3')
      });
      const input = el('input', {
        type: 'color',
        className: 'color-ctrl',
        value: String(val || '#2F75C3'),
        'aria-label': pickText(field.label),
        dataset: { settingKey: key, controlKind: 'color' },
        onInput: e => {
          const hex = String(e.target.value || '').toUpperCase();
          hexLabel.textContent = hex;
          updateSetting(key, hex);
        }
      });
      return el('span', { className: 'field-ctrl-wrap' }, input, hexLabel);
    }

    if (field.type === 'number') {
      return el('input', {
        type: 'number',
        className: 'input-ctrl tabular',
        min: field.min ?? 0,
        max: field.max ?? 10000000,
        step: field.step ?? 1,
        value: String(val ?? 0),
        'aria-label': pickText(field.label),
        dataset: { settingKey: key, controlKind: 'number' },
        onChange: e => {
          const parsed = Number(e.target.value);
          if (Number.isFinite(parsed)) {
            updateSetting(key, parsed);
          }
        }
      });
    }

    return el('input', {
      type: 'text',
      className: 'input-ctrl',
      value: String(val ?? ''),
      placeholder: field.placeholder || '',
      'aria-label': pickText(field.label),
      dataset: { settingKey: key, controlKind: 'text' },
      onInput: e => {
        updateSetting(key, e.target.value);
      }
    });
  }

  // In-place synchronization of bound controls without losing keyboard focus
  function syncSettingControlsInPlace() {
    const active = document.activeElement;
    const controls = document.querySelectorAll('[data-setting-key]');
    for (const node of controls) {
      const key = node.dataset.settingKey;
      const kind = node.dataset.controlKind;
      const val = state.draftSettings[key];

      if (kind === 'toggle') {
        node.setAttribute('aria-checked', String(Boolean(val)));
      } else if (node !== active) {
        if (kind === 'select' || kind === 'text' || kind === 'number' || kind === 'color' || kind === 'range') {
          node.value = String(val ?? '');
        }
      }

      if (kind === 'range') {
        const readout = document.querySelector(`[data-range-readout-for="${key}"]`);
        if (readout) readout.textContent = `${val}${node.dataset.unit || ''}`;
      } else if (kind === 'color') {
        const readout = document.querySelector(`[data-color-readout-for="${key}"]`);
        if (readout) readout.textContent = String(val || '');
      }
    }

    const dependentContainers = document.querySelectorAll('[data-depends-on]');
    for (const box of dependentContainers) {
      const parentKey = box.dataset.dependsOn;
      box.dataset.disabled = String(!state.draftSettings[parentKey]);
    }
  }

  function renderSettingsGroupsList() {
    if (!slots.settingsGroupsHost) return;
    const query = state.settingsSearch.trim().toLowerCase();
    const groupNodes = [];

    for (const grp of SETTINGS_GROUPS) {
      if (state.settingsGroupFilter !== 'all' && state.settingsGroupFilter !== grp.id) continue;

      const matchingFeatures = grp.features.filter(feat => {
        if (!query) return true;
        const hay = [
          feat.num,
          feat.primaryKey || '',
          pickText(feat.title),
          pickText(feat.desc),
          ...feat.fields.map(f => `${f.key} ${pickText(f.label)}`)
        ].join(' ').toLowerCase();
        return hay.includes(query);
      });

      if (matchingFeatures.length === 0) continue;

      const cards = matchingFeatures.map(feat => {
        const subRows = feat.fields.map(field =>
          el(
            'div',
            { className: 'field-row' },
            el('label', { className: 'field-label', text: pickText(field.label) }),
            createFieldControl(field)
          )
        );

        return el(
          'div',
          { className: 'feature-card' },
          el(
            'div',
            { className: 'feature-top' },
            el(
              'div',
              { className: 'feature-title-wrap' },
              el(
                'div',
                { className: 'feature-title-line' },
                el('span', { className: 'feature-num', text: feat.num }),
                el('span', { className: 'feature-name', text: pickText(feat.title) })
              ),
              el('p', { className: 'feature-desc', text: pickText(feat.desc) })
            ),
            feat.primaryKey ? createToggleButton(feat.primaryKey, pickText(feat.title)) : null
          ),
          subRows.length > 0
            ? el(
                'div',
                {
                  className: 'sub-fields',
                  dataset: feat.primaryKey
                    ? { dependsOn: feat.primaryKey, disabled: String(!state.draftSettings[feat.primaryKey]) }
                    : {}
                },
                subRows
              )
            : null
        );
      });

      groupNodes.push(
        el(
          'section',
          { className: 'settings-group-card' },
          el(
            'div',
            { className: 'settings-group-head' },
            el('h3', { className: 'settings-group-title', text: pickText(grp.title) }),
            el('span', { className: 'pill mono', text: grp.badge })
          ),
          el('div', { className: 'feature-grid' }, cards)
        )
      );
    }

    if (groupNodes.length === 0) {
      slots.settingsGroupsHost.replaceChildren(el('div', { className: 'empty-note', text: 'No matching features' }));
    } else {
      slots.settingsGroupsHost.replaceChildren(...groupNodes);
    }
  }

  function renderFullSettingsSlot() {
    if (!slots.fullSettingsHost) return;
    if (state.fullTab === 'dashboard') {
      slots.fullSettingsHost.replaceChildren();
      return;
    }

    const resetWrap = el('div', { className: 'field-ctrl-wrap' });
    const renderResetButtons = () => {
      if (!state.confirmingReset) {
        resetWrap.replaceChildren(
          el('button', {
            type: 'button',
            className: 'btn',
            text: t('resetDefaults'),
            onClick: () => {
              state.confirmingReset = true;
              renderResetButtons();
            }
          })
        );
      } else {
        resetWrap.replaceChildren(
          el('button', {
            type: 'button',
            className: 'btn btn-primary',
            text: t('confirmReset'),
            onClick: () => {
              state.confirmingReset = false;
              Object.assign(state.draftSettings, DEFAULT_SETTINGS);
              Object.assign(state.pendingPatch, DEFAULT_SETTINGS);
              syncSettingControlsInPlace();
              void flushSettingsPatch();
              showBanner('success', t('resetDone'), 4000);
              renderResetButtons();
            }
          }),
          el('button', {
            type: 'button',
            className: 'btn',
            text: t('cancelReset'),
            onClick: () => {
              state.confirmingReset = false;
              renderResetButtons();
            }
          })
        );
      }
    };
    renderResetButtons();

    const searchInput = el('input', {
      type: 'search',
      className: 'input-ctrl search-input',
      value: state.settingsSearch,
      placeholder: t('searchPlaceholder'),
      'aria-label': t('searchPlaceholder'),
      onInput: e => {
        state.settingsSearch = e.target.value;
        renderSettingsGroupsList();
      }
    });

    const groupFilterSeg = el(
      'div',
      { className: 'seg-group', role: 'group' },
      [
        { id: 'all', label: t('allGroups') },
        ...SETTINGS_GROUPS.map(g => ({ id: g.id, label: g.badge }))
      ].map(item =>
        el('button', {
          type: 'button',
          className: 'seg-btn',
          'aria-pressed': String(state.settingsGroupFilter === item.id),
          text: item.label,
          onClick: () => {
            state.settingsGroupFilter = item.id;
            renderFullSettingsSlot();
          }
        })
      )
    );

    slots.settingsGroupsHost = el('div', { className: 'settings-groups-stack' });
    renderSettingsGroupsList();

    slots.fullSettingsHost.replaceChildren(
      el(
        'section',
        { className: 'surface-card' },
        el(
          'div',
          { className: 'settings-header' },
          el('h2', { className: 'section-heading', text: t('settingsCenter') }),
          resetWrap
        ),
        el('div', { className: 'settings-controls-bar' }, searchInput, groupFilterSeg),
        slots.settingsGroupsHost
      )
    );
  }

  function syncViewAttribute() {
    const root = document.getElementById('hyper-root');
    if (root) {
      root.dataset.view = state.viewOverride;
    }
    renderTopbarActions();
  }

  function rebuildEntireShell() {
    const root = document.getElementById('hyper-root');
    if (!root) return;
    root.dataset.view = state.viewOverride;

    slots = {};
    slots.bannerHost = el('div');
    slots.auxUpdateHost = el('div');
    slots.fullUpdateHost = el('div');

    // 1. Compact Aux Mode Shell (<= 420px default)
    slots.auxVerEl = el('span', { className: 'brand-ver mono', text: `v${state.version}` });
    slots.auxCdpHost = el('div', { className: 'field-ctrl-wrap' });
    slots.auxSessionHeading = el('span', { text: t('windowSummary') });
    slots.auxSessionBody = el('div');
    slots.auxQuotaBody = el('div');
    slots.auxActionsBody = el('div', { className: 'aux-actions' });

    const cidInput = el('input', {
      type: 'text',
      className: 'input-ctrl mono',
      value: state.manualCid,
      placeholder: t('bindCidPlaceholder'),
      'aria-label': 'Conversation ID'
    });
    const applyCid = () => {
      state.manualCid = cidInput.value.trim();
      void refreshAllData({ scan: false });
    };
    cidInput.addEventListener('keydown', e => {
      if (e.key === 'Enter') applyCid();
    });

    const cidRow = el(
      'div',
      { className: 'cid-bind-row' },
      cidInput,
      el('button', { type: 'button', className: 'btn', text: t('bindBtn'), onClick: applyCid }),
      state.manualCid
        ? el('button', {
            type: 'button',
            className: 'btn btn-ghost',
            text: t('clearBtn'),
            onClick: () => {
              cidInput.value = '';
              state.manualCid = '';
              void refreshAllData({ scan: false });
            }
          })
        : null
    );

    const quickToggles = [
      { key: 'betaThinkingTranslate', label: t('qtTranslate') },
      { key: 'autoAllow', label: t('qtAutoAllow') },
      { key: 'composerWorkingBeam', label: t('qtComposerBeam') },
      { key: 'sidebarRunningBeam', label: t('qtSidebarBeam') },
      { key: 'stageUpdates', label: t('qtStageUpdates') }
    ].map(item =>
      el(
        'div',
        { className: 'quick-toggle-row' },
        el('span', { className: 'quick-toggle-label', text: item.label }),
        createToggleButton(item.key, item.label)
      )
    );

    const auxShell = el(
      'aside',
      { className: 'aux-pane-shell', 'aria-label': 'Agy Hyper Quick Status' },
      el(
        'section',
        { className: 'surface-card' },
        el(
          'div',
          { className: 'aux-header' },
          el(
            'div',
            { className: 'aux-brand' },
            el('span', { className: 'brand-mark', text: 'H' }),
            el('span', { className: 'brand-title', text: 'Agy Hyper' }),
            slots.auxVerEl
          ),
          createToggleButton('enabled', t('masterEnable'))
        ),
        el('div', { style: 'margin-top:8px' }, slots.auxCdpHost)
      ),
      slots.auxUpdateHost,
      el(
        'section',
        { className: 'surface-card' },
        el('h2', { className: 'aux-section-title' }, slots.auxSessionHeading),
        slots.auxSessionBody,
        cidRow
      ),
      el(
        'section',
        { className: 'surface-card' },
        el('h2', { className: 'aux-section-title' }, el('span', { text: t('quotaPools') })),
        slots.auxQuotaBody
      ),
      el(
        'section',
        { className: 'surface-card' },
        el('h2', { className: 'aux-section-title' }, el('span', { text: t('quickToggles') })),
        el('div', { className: 'quick-toggle-list' }, quickToggles)
      ),
      el('section', { className: 'surface-card' }, slots.auxActionsBody)
    );

    // 2. Wide / Full Workspace Shell (> 420px default)
    slots.fullVerEl = el('span', { className: 'brand-ver mono', text: `v${state.version}` });
    slots.fullCdpHost = el('div', { className: 'field-ctrl-wrap' });
    slots.topbarActionsHost = el('div', { className: 'field-ctrl-wrap' });
    slots.fullDashboardHost = el('div', { className: 'full-workspace-shell' });
    slots.fullSettingsHost = el('div', { className: 'full-workspace-shell' });

    const navTabs = el(
      'nav',
      { className: 'seg-group', 'aria-label': 'Workspace Views' },
      [
        { id: 'all', label: t('tabAll') },
        { id: 'dashboard', label: t('tabDash') },
        { id: 'settings', label: t('tabSettings') }
      ].map(tab =>
        el('button', {
          type: 'button',
          className: 'seg-btn',
          'aria-pressed': String(state.fullTab === tab.id),
          text: tab.label,
          onClick: () => {
            state.fullTab = tab.id;
            rebuildEntireShell();
          }
        })
      )
    );

    const fullTopbar = el(
      'header',
      { className: 'workspace-topbar' },
      el(
        'div',
        { className: 'topbar-left' },
        el('span', { className: 'brand-mark', text: 'H' }),
        el('strong', { className: 'brand-title', text: 'Agy Hyper' }),
        slots.fullVerEl,
        slots.fullCdpHost,
        navTabs
      ),
      el(
        'div',
        { className: 'topbar-right' },
        slots.topbarActionsHost,
        el(
          'div',
          { className: 'inline-switch-label' },
          el('span', { text: t('masterEnable') }),
          createToggleButton('enabled', t('masterEnable'))
        )
      )
    );

    const fullShell = el(
      'main',
      { className: 'full-workspace-shell' },
      fullTopbar,
      slots.fullUpdateHost,
      slots.fullDashboardHost,
      slots.fullSettingsHost
    );

    root.replaceChildren(slots.bannerHost, auxShell, fullShell);

    renderBannerSlot();
    renderUpdateSlots();
    renderStatusIndicators();
    renderAuxSessionSlot();
    renderAuxQuotaSlot();
    renderAuxActionsSlot();
    renderTopbarActions();
    renderFullDashboardSlot();
    renderFullSettingsSlot();
  }

  // Boot UI immediately with default skeleton, then fetch cached OLAP state (`scan: false`).
  // Full-history disk scan (`scan: true`) runs ONLY when the user explicitly clicks Scan/Refresh or Import.
  rebuildEntireShell();
  void refreshAllData({ scan: false }).finally(() => {
    startPolling();
  });
})();
