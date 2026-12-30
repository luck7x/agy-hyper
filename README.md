# Agy Hyper

零第三方依赖、零主线程断点、面向 Antigravity 2.43+ 的高性能增强插件（25 项完整能力 + 一致性优先 SQLite WAL OLAP 引擎 + 点击式双层热更新）。

> Zero-dependency, zero-pause native telemetry, SQLite WAL OLAP dashboard, streaming thinking translation, and 25-feature UI enhancement suite for Antigravity 2.43+.

## 核心特性

- **极致性能底座**：单通道 CDP 桥 + 16ms 合批推送 + 零 `Debugger.*` 断点 + 零 `blur()`/`backdrop-filter` + 零额外 React 根 + SQLite WAL 后台 Worker 隔离。
- **完整 25 项能力**：
  - 外观与动效：自定义全局字体（#1）、YIQ 自适应气泡着色（#2）、阶段汇报折叠（#3）、并行检索规则同步（#4）、单波浪删除线修复（#5）、失焦挂起流光边框（#6）、零滤镜侧栏运行态光效（#7）。
  - 实时遥测与安全护栏：任务进度卡（#8）、上下文容量圆环（#9）、实时 TTFT/TPS 速度仪表盘（#10）、三池语义双同心配额圆环（#11）、超长粘贴折叠（#12）、SSH 粘贴净化（#13）、会话+步骤去重安全自动审批（#14）。
  - 轮次与交互：精确轮次耗时（#15）、工具明细弹窗（#16）、单轮模型/缓存/费用脚标（#17）、任意轮次原生分支与导出（#18）、非侵入消息编辑重发（#19）、子代理遥测徽章（#20）、技术词掩码+亚毫秒 SQLite 缓存思考流式翻译（#21）。
  - 概览与看板：概览防抢关（#22）、概览三池额度卡（#23）、增强文件右键菜单与真 `@file` Mention（#24）、`/hyper` 全宽 OLAP 看板 & 25 项配置中心 & Powertools 历史缓存一键无损迁移（#25）。
- **点击式双层热更新（零软件重启）**：
  - 默认每 6 小时静默检查 `luck7x/agy-hyper` GitHub Releases（可在设置中关闭），**绝不未经同意静默覆盖文件**。
  - 发现新版本后在左侧 `Hyper` 入口亮起绿点徽章，并在 `/hyper` 页面与右侧 Hyper 面板提示「立即更新」。
  - 点击「立即更新」后：下载 `agy-hyper-v<ver>.tar.gz` + `SHA256SUMS` → 常量时间 SHA-256 强校验 → 路径穿越/符号链接拦截 → 备份当前版本至 `plugin_data/agy-hyper/rollback/` → 目录内原地覆写（100% 保留设置与 `metrics.db`）：
    - **纯前端/WebUI 变更**：立即触发 CDP 4s 热重注，**零 Sidecar 重启、零 Antigravity 重启**。
    - **含 Sidecar 后端变更**：优雅退出后由 Antigravity（`restart_policy: "always"`）自动拉起新版 Sidecar 并热重注前端，**依然无需重启 Antigravity**；若新版连续启动异常，自动回滚至备份版本。

## 快速安装（给他人使用）

环境要求：**Node.js >= 22**（零 `npm install` 依赖）。

### 方式一：克隆后一键安装（推荐）

```bash
git clone https://github.com/luck7x/agy-hyper.git
cd agy-hyper
node scripts/install.mjs
```

### 方式二：手动从 GitHub Releases 检查/拉取更新

```bash
node scripts/install.mjs --check
node scripts/install.mjs --from-github
```

### 启用插件

安装脚本绝不私自修改 `~/.gemini/config/config.json`。安装后打开 **Antigravity → Plugins（插件） → 启用 Agy Hyper** 即可生效（如原先启用了 `agy-powertools`，建议停用以避免重复注入；可在 `/hyper` 点击「导入 Powertools 历史缓存」无损迁移配置与译文缓存）。

### 卸载

```bash
node scripts/install.mjs --uninstall
# 如需同时清除 settings.json 与 metrics.db：
node scripts/install.mjs --uninstall --purge-data
```

## 维护者发版流程

修改版本（`plugin.json`、`sidecars/hyper/protocol.mjs`、`renderer/bootstrap.js`、`sidecars/hyper/sidecar.json`）后：

```bash
node --no-warnings=ExperimentalWarning renderer/build.mjs
node --no-warnings=ExperimentalWarning --test tests/renderer-unit.test.mjs tests/webui-api.test.mjs tests/perf-gate.test.mjs tests/updater.test.mjs
node --no-warnings=ExperimentalWarning scripts/release.mjs
gh release create v1.0.1 release-dist/agy-hyper-v1.0.1.tar.gz release-dist/SHA256SUMS --title "v1.0.1" --notes "Release notes"
```

用户端将在下次自动检查（或手动点击「检查更新」）后收到新版本提示，点击「立即更新」即可热生效。
