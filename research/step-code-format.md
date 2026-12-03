# Step Code 本机存储格式与适配器说明

实测版本：**Step Code 1.0.0**（macOS `/Applications/StepCode.app`，build `fc82f269`，`@step-harness/web` 内置 `step` CLI，底层基于 Pi Coding Agent Harness v3）。

## 1. 目录结构

- **配置根目录**：`~/.stepcode/`（可通过环境变量 `STEPCODE_CONFIG_DIR` 覆盖）。
- **Agent 数据根目录**（`getAgentDir()`）：`~/.stepcode/agent/`（可通过 `STEP_CODING_AGENT_DIR` 直接覆盖 agent 目录；Sessionport 亦支持 `SESSIONPORT_STEP_CODE_HOME`）。
- **会话根目录**（`getSessionsDir()`）：`<agentDir>/sessions/`
- **按项目分桶**：
  ```text
  <agentDir>/sessions/--<safeCwd>--/<fileTimestamp>_<sessionId>.jsonl
  ```
  其中 `safeCwd` 为源码 `getDefaultSessionDirPath` 的精确变换：
  ```ts
  `--${resolvedCwd.replace(/^[/\\]/, '').replace(/[/\\:]/g, '-')}--`
  ```
  `fileTimestamp` 将 header 的 ISO 8601 时间戳中的 `:` 与 `.` 替换为 `-`（如 `2026-12-01T06-00-00-000Z_<uuid>.jsonl`）。
- **索引与工作区登记**：
  - `<agentDir>/web-workspaces.json`：记录左侧工作区列表（`workspaces`、`removedWorkspaces`、`independentWorkspaces`、`defaultWorkspace`）。
  - `<agentDir>/index/session-search.v1.db`：Desktop 搜索索引库（后台 worker 会自动索引 `sessions/` 下的 JSONL）。

## 2. JSONL v3 Wire Schema

每行一个 JSON 对象；条目通过 8 位随机 hex `id` 与 `parentId` 构成仅追加树（同一文件若编辑重试可能分叉，加载时按 `leafId` 沿 `parentId` 逆序回溯主分支）。

### 首行 Session Header

```json
{
  "type": "session",
  "version": 3,
  "id": "019ad9c0-0000-7000-8000-000000000001",
  "timestamp": "2026-12-01T06:00:00.000Z",
  "cwd": "/path/to/repo"
}
```

子代理会话在 header 上附加 `origin: "subagent"`（或 `id` 以 `subagent-` / `workflow-` 开头），并通过 `parentSessionId`、`parentToolCallId`、`parentSession` 指向父会话。

### 条目类型（Entries）

| Entry `type` | 关键字段 | IR 映射 | 说明 |
|---|---|---|---|
| `message`（`role: "user"`） | `content: string \| Block[]`, `timestamp` | `message(role='user')` | 文本与扁平图片块 `{type:"image", data, mimeType}` |
| `message`（`role: "assistant"`） | `content: Block[]`, `api`, `provider`, `model`, `usage`, `stopReason` | `reasoning(plain)` + `message(role='assistant')` + `tool_call` | 跳过空内容的 `stopReason === "deferred"` |
| `message`（`role: "toolResult"`） | `toolCallId`, `toolName`, `content`, `isError`, `details` | `tool_result` | 与前序 `toolCall` 独立成行；含原生 `isError` |
| `session_info` | `name` | `meta.title` | 取最新一条非空 `name` |
| `model_change` | `provider`, `modelId` | `meta.model` | 更新当前模型元数据 |
| `thinking_level_change` | `thinkingLevel` | info notice | IR 无对应推理档位字段 |
| `compaction` | `summary`, `firstKeptEntryId`, `tokensBefore` | `boundary(compact)` | 原始 entry 保留在 `_native` |
| `branch_summary` | `summary`, `fromId` | `boundary(fork)` | 原始 entry 保留在 `_native` |
| `custom_message` | `customType`, `content`, `display` | `message(role='user', synthetic=true)` | 扩展注入消息 |
| `custom` / `label` | `customType` / `targetId`, `label` | info notice | 元数据/导入来源标记（如 `stepcode.session-import`） |

### Assistant Content Block 差异

- `thinking`：`{ type: "thinking", thinking: string, thinkingSignature?: string }`（注意不是 Claude 的 `signature`）。
- `toolCall`：`{ type: "toolCall", id: string, name: string, arguments: Record<string, unknown> }`（注意是 camelCase `toolCall` + `arguments`，区别于 Claude/Command Code 的 `tool_use` + `input`）。
- `image`：`{ type: "image", data: string, mimeType: string }`（扁平字段，区别于 Anthropic 的 nested `source.data`）。

## 3. 内置工具归一（`packages/core/src/tools.ts`）

| Step Code 工具 | 关键参数 | CanonicalTool |
|---|---|---|
| `bash` | `command`, `timeout`（秒） | `shell` |
| `read` | `path`, `offset`, `limit` | `read` |
| `write` | `path`, `content` | `write` |
| `edit` | `path`, `edits: [{ oldText, newText }]` | `edit` |
| `grep` | `pattern`, `path`, `glob`, `ignoreCase` | `grep` |
| `find` | `pattern`, `path` | `glob` |
| `ls` | `path` | `list` |

## 4. 恢复命令与离线验证

- **交互恢复**：`step --resume <sessionId>` 或 `step --session <file.jsonl>`
- **离线原生加载校验**：使用应用内置 `@step-harness/web/dist/bundle/step.js --export <file.jsonl> <out.html>`，无需 LLM 凭据即可实测 Step Code `SessionManager` 能否完整解析并渲染会话树。
