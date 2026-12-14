# 安全策略

**中文** | [English](SECURITY.md)

Sessionport 处理的是**包含 prompt、源代码、工具输出，有时还有密钥**的文件。
它是**本地优先且零遥测**的：适配器不会静默联网，也不会发送任何遥测或统计数据。

## 网络交互（仅显式触发 / opt-in）

Sessionport **仅在**用户显式触发或主动开启时才发起网络请求：

- **桌面端更新检查与下载**（`apps/desktop`）：当你检查或安装更新时，主进程查询官方 GitHub Releases API
  （`https://api.github.com/repos/LyaQanYi/Sessionport/releases/...`），并仅从该响应返回的官方 Release
  资产链接下载安装包/压缩包；全平台安装前强制校验同一 Release 响应中的 `SHA256SUMS.txt`。
- **Antigravity 本地 API**（`antigravity` 适配器）：严格 opt-in（默认仅生成 handoff 文档，不自动调用 API）。
  仅在显式开启时向严格校验过的本机回环地址（`localhost` / `127.0.0.1` / `::1`）上的 Antigravity Language
  Server 发起 `CreateConversation` 请求。
- **DSH 压缩摘要**：
  - CLI 的 `--summary-llm claude|codex` 或 `--summary-cmd <cmd>`（显式 opt-in）会调用本地已登录 CLI，
    由该 CLI 访问对应模型服务商。
  - 桌面端（`apps/desktop`）仅暴露白名单预设（`summaryEngine: 'claude' | 'codex'`），由主进程以
    `shell: false` 方式调用（绝不接受任意 shell 命令字符串）。
- **目标代理 CLI**：续聊迁移后的会话（或显式运行 `verify --resume`）时会启动目标代理 CLI，由其自行连接后端。

## 报告漏洞

安全问题请不要开公开 issue。使用 GitHub 仓库的私密漏洞报告（Security → Report a vulnerability），
或直接联系维护者。请附上最小复现和受影响的适配器/版本。

## 范围

在范围内：由会话内容驱动的路径穿越或任意文件写入、会话/归档文件的不安全反序列化与解压/清单放大 DoS、
Electron IPC 或自动更新器安全边界绕过、可能破坏用户目标端对话的数据丢失 bug、报告或日志中的凭据意外泄露。

不在范围内：agent CLI 自身的安全状况；以及导入会话本来就包含源会话的全部内容这一事实。

## 安全架构与会话数据的处理方式

- **默认只读**：发现与查看会话时以只读方式打开存储；只有你执行 `push`、`sync`、`merge-back` 或桌面端迁移/导入时才会写入。
- **写前备份**：桌面端数据库/索引注册备份（如 Command Code、Cursor）以及撤销快照均统一保存在
  `sessionportHome()/backups`（默认 `~/.sessionport/backups`，可通过 `SESSIONPORT_HOME` 覆写），
  不再写入当前工作目录（`cwd/.tmp/`）。
- **同步注册表**：`sessionportHome()/registry.json`（默认 `~/.sessionport/registry.json`）只存源标识、
  目标路径与事件锚点——不存消息正文。写入采用跨进程状态锁 + 原子重命名；若文件损坏会保留备份
  `registry.json.corrupt.<timestamp>` 并显式报错，绝不静默清空。
- **加固的 Electron 桌面端（`apps/desktop`）**：
  - 渲染进程不直接触碰文件系统，所有适配器操作都在主进程中通过最小化的类型化 Zod 白名单 IPC 完成。
  - IPC 拒绝任意 shell 命令（`summaryEngine` 仅限 `'claude' | 'codex'`）、拒绝渲染进程传入 `outPath` /
    `stateHome`、对 Antigravity `lsAddress` 强制回环校验，并要求所有文件/归档读取路径先经主进程系统对话框授权。
  - 正式打包版本启用严格 CSP、阻止外部页面跳转（`will-navigate` / `will-redirect` / 禁止弹窗），并禁用
    `ELECTRON_RENDERER_URL` 与 `SESSIONPORT_SMOKE*` 钩子。
  - 自动更新器在主进程内存缓存经官方 GitHub Releases API 校验的发布元数据，渲染进程无法注入任意下载或校验 URL，
    并在所有平台强制校验 `SHA256SUMS.txt`。
  - 会话阅读器使用纯 React 组件渲染 Markdown（零 `dangerouslySetInnerHTML`），配合安全 URL 校验与线性时间解析，
    防范 XSS 与 ReDoS。
- **适配器与归档边界**：
  - 会话 ID 与子代理 ID 在拼接路径前统一经过安全路径段校验。
  - 图片引用（`image.ref`）不会读取任意本地磁盘文件；仅保留校验通过的内联图片 data URL，其余通过
    `LossCollector` 显式记录。
  - `.zip` 归档解析强制限制条目数、重复路径与累计解码字节数，防范 Zip Bomb 与清单引用放大 DoS。
- **测试夹具**：提交进仓库的基准 fixtures 必须脱敏；见 [CONTRIBUTING.zh-CN.md](./CONTRIBUTING.zh-CN.md)。
  包含真实隐私会话的私有测试样本仅允许放在已 gitignore 的 `fixtures/private/` 中。

## 加固建议

- 把导出的 `.ir.json` 与 `.zip` 归档当作敏感数据：它们包含完整对话（以及源会话中可能出现过的密钥），分享前请先审查。
- 提交任何来自会话存储的文件之前，先跑 `git diff`。
- 对生产环境的 home 目录使用 Sessionport 时，优先先跑 `--dry-run`（或桌面端 dry-run 预览）。
