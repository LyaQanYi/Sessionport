# Sessionport AGENTS.md

本文件为 `Sessionport` 仓库的项目级 Agent 协作指南（覆盖根工程 `package.json`、npm CLI 包 `sesport` / `packages/cli`、核心与适配器包 `packages/core` 与 `packages/adapters/*`，以及 Electron 桌面端 `apps/desktop`）。

---

## 核心原则（Ground Rules）

1. **Local-first，零遥测**：适配器不发起静默网络请求（仅在用户显式触发或 opt-in 时执行本地受控交互，例如 Antigravity 的 `CreateConversation` API）；绝不把真实用户会话内容提交进仓库（脱敏或私有测试样例只能放在已 gitignore 的 `fixtures/private/` 中）。
2. **绝不静默丢数据**：所有无法在目标端完整保留的字段、结构或工具语义差异，必须通过 `@sessionport/core` 的 `LossCollector`（`losses`）与 `notices` 显式声明。
3. **最小运行时依赖与跨平台**：运行要求 **Node.js >= 24**（TS 源码通过内置类型擦除直接执行），优先使用 `node:*` 内置模块，引入新第三方依赖需在 PR 或决策文档中说明理由；路径解析、数据目录探测与 CLI 探测必须同时兼容 macOS 与 Windows（复用 `@sessionport/core` 的跨平台路径辅助函数）。
4. **中立 IR 架构**：各适配器只负责 `native <-> IR` 的双向映射，适配器之间保持解耦，不互相直接依赖。

---

## 文档与决策维护约定（`docs/` 与 `research/`）

将 `docs/` 作为项目文档、设计/功能说明、重要决策记录以及桌面端视觉资产的统一沉淀目录：

- **决策记录（按需新建于 `docs/decisions/`）**：每当做出重要架构权衡、IR 或归档格式演进、跨适配器兼容策略、CLI/Desktop 重要交互变更或破坏性改动决策时，在 `docs/decisions/YYYY-MM-DD-<topic>.md` 中补充决策记录（说明**背景、备选方案、最终决定、取舍与影响范围**），避免关键决策只停留在一次性对话中。
- **专题与功能文档（`docs/`）**：新增核心能力、功能说明或架构专题文档时，统一在 `docs/` 下维护；根目录已有的 `DESIGN.md` 与 `HANDOFF.md` 保留原路径作为早期历史档案（避免破坏既有链接），新决策与演进说明优先写入 `docs/`。
- **桌面端截图（`docs/desktop-*.png`）**：维护 6 个主页面（`sessions`、`agents`、`settings`、`reader`、`migrate`、`palette`）深色与浅色两套共 12 张官方截图。
- **Harness 格式研究（`research/`）与版本基线**：新增或调整适配器、或者重新实测上游客户端版本时，同步更新 `research/<agent>-format.md`（以及相应验证矩阵报告），并更新 `packages/core/src/doctor.ts` 中的 `HARNESS_BASELINES`。

**执行要求**：任何较大功能、架构调整、格式改动或跨模块开发收尾前，主动检查是否需要新建或更新 `docs/`（含 `docs/decisions/`）中的文档与决策记录，并在最终汇报中明确列出更新了哪些文档或说明无需更新的原因。

---

## 版本收尾与发布前必查清单（Release Wrap-up Checklist）

每个版本开发收尾或准备发布（commit / tag `vX.Y.Z`）前，逐项核对以下全部事项：

- [ ] **1. 更新双语 README（`README.md` 与 `README.zh-CN.md`）**
  - 检查顶部状态摘要、支持适配器数量与能力矩阵（需与 `packages/core/src/doctor.ts` 中的 `HARNESS_BASELINES` 保持一致）。
  - 检查 `--include-children` 支持列表、工具语义归一目标列表、`merge-back` 原生 `appendDelta` 支持列表、CLI 命令总览（需与 `packages/cli/src/index.ts` 中的 `USAGE` 保持一致）、桌面端特性描述、架构目录树以及开发测试命令。
  - 确保中英文 `README.md` 与 `README.zh-CN.md` 结构、示例和事实完全对齐，并核验文内所有相对 Markdown 链接与图片路径有效。

- [ ] **2. 更新双语 Changelog（`CHANGELOG.md` 与 `CHANGELOG.zh-CN.md`）**
  - 在 `CHANGELOG.md`（英文）与 `CHANGELOG.zh-CN.md`（简体中文）同步新增 `## [X.Y.Z] — YYYY-MM-DD` 章节。`.github/workflows/release.yml` 在推送 `v*` tag 时会自动调用 `scripts/extract-changelog.mjs` 提取双语 GitHub Release 说明。
  - 运行 `node scripts/extract-changelog.mjs v<version>` 验证输出包含 `## 简体中文`、`## English` 与比较链接，且未出现缺失告警。

- [ ] **3. 检查并更新 `docs/` 文档与决策记录**
  - 核对本版本涉及的新功能说明、重要技术/产品决策或格式变化是否已更新至 `docs/`（如 `docs/*.md`、`docs/decisions/`）。
  - 如有新增适配器或格式验证升级，同步检查 `research/` 格式文档与 `packages/core/src/doctor.ts` 的 `HARNESS_BASELINES`。

- [ ] **4. 刷新桌面端截图（`docs/desktop-*.png`，UI 或适配器能力变化时执行）**
  - 先运行 `pnpm build:desktop`，确保 `apps/desktop/out/` 反映当前版本号与最新 UI。
  - 从 `apps/desktop` 目录按顺序**串行**执行截图（切勿并发启动多个 Electron 实例，以免触发 Chromium profile 锁冲突），使用 `SESSIONPORT_SMOKE=1`、`SESSIONPORT_THEME=dark|light`、`SESSIONPORT_SMOKE_SHOT=../../docs/desktop-<view>.png`（配合 `SESSIONPORT_SMOKE_NAV`、`SESSIONPORT_SMOKE_PALETTE`、`SESSIONPORT_SMOKE_PALETTE_QUERY`）依次覆盖全部 12 张截图。
  - `reader` 视图截图务必通过 `SESSIONPORT_SMOKE_SEARCH="对话同步工具开发" SESSIONPORT_SMOKE_OPEN_MATCH="对话同步工具开发"` 打开公开示例会话，避免误截入私人对话内容。
  - 截图完成后逐张目视检查：左下角版本号是否为目标版本、页面是否加载完整、深色/浅色主题是否正确切换。

- [ ] **5. 同步版本号与跑通发布前校验**
  - 对齐 `package.json`、`packages/cli/package.json` 与 `apps/desktop/package.json` 中的 `version`。
  - 依次运行并确认以下检查全部通过：
    ```bash
    pnpm test
    pnpm test:desktop
    pnpm typecheck
    pnpm build:desktop
    pnpm pack:check
    node scripts/extract-changelog.mjs v<version>
    ```

---

## 关键文件速查与提交流程提醒

| 用途 | 关键路径 |
|---|---|
| 双语说明与更新日志 | `README.md`、`README.zh-CN.md`、`CHANGELOG.md`、`CHANGELOG.zh-CN.md` |
| 文档、决策与截图资产 | `docs/`（新决策放 `docs/decisions/`）、`research/`、`DESIGN.md`（早期档案）、`HANDOFF.md`（早期档案） |
| 基线版本与 CLI 用法 | `packages/core/src/doctor.ts`（`HARNESS_BASELINES`）、`packages/cli/src/index.ts`（`USAGE`） |
| 桌面端入口与截图钩子 | `apps/desktop/src/main/index.ts`、`apps/desktop/package.json` |
| 打包与发布流水线 | `package.json`、`packages/cli/package.json`、`scripts/extract-changelog.mjs`、`scripts/prepare-npm.mjs`、`.github/workflows/release.yml` |

- **勿提交生成产物**：`scripts/prepare-npm.mjs` 会在各个发包目录生成临时 `LICENSE` / `NOTICE` / `README.md`（已在 `.gitignore` 中排除），`pnpm pack:check` 产出的 tarball 也保存在 `.tmp/pack/`，不要手动强行跟踪提交。
- **提交与推送边界**：未得到用户明确指令前，不擅自执行 `git commit`、`git push` 或 `git tag`。
