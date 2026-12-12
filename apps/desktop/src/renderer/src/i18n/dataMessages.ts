/**
 * adapter / core 产生的「数据型」用户可见文案的英文映射。
 *
 * 这些字符串的主进程来源是 @sessionport/core 与各 adapter 的 LossCollector /
 * notices；桌面端不能改这些包，所以 renderer 按 code 映射，查不到时回退到
 * 原文（中文）。中文界面直接使用原文，不做二次翻译。
 *
 * 动态参数（模型名、路径、错误文本等）没有随 LossEntry 传过来；英文文案
 * 用概括表述，UI 会在 hover 时展示原文以保留诊断细节。
 */

export const enLossMessages: Record<string, string> = {
  'claude.reasoning-dropped':
    'thinking / reasoning blocks were not exported (Claude requires Anthropic-signed thinking blocks, which cannot be forged across sources)',
  'claude.boundary-dropped':
    'Conversation boundary events (branch/undo/compact/cancel) have no equivalent in Claude',
  'claude.tool-result-synthesized':
    'Tool calls without a matching result were given placeholder tool_result entries so Claude can load the session',
  'claude.orphan-tool-result': 'Orphan tool_result (no matching tool_use in the source session) was downgraded to text',
  'claude.cross-agent-import':
    "The session came from another agent; model/tool semantics are approximated to Claude's structure",
  'claude.model-not-mapped':
    'The source model is not a Claude model name; the target falls back to its default model',
  'claude.subagent-dropped':
    'Subagent sessions were not exported (includeChildren=false; Claude native subagents transcripts were not written)',
  'claude.subagent-events-dropped': 'Subagent session events were not exported',
  'claude.source-undo':
    'Content undone at the source was already removed in the IR; the target sees the post-undo context',
  'claude.subagent-separate-session':
    'Subagent sessions were exported as standalone sessions without native parent/child linking',
  'claude.subagent-agent-call-synthesized':
    'The source subagent had no triggering Agent tool_use in the parent session; a synthetic Agent tool_use/tool_result pair was inserted so Claude attaches the subagents transcript',
  'claude.subagent-empty-skipped':
    'An empty subagent session had no writable events and was skipped (an empty transcript cannot be loaded by Claude)',
  'claude.subagent-native-writeback':
    'Subagent sessions were written as native Claude subagents transcripts (<sessionId>/subagents/agent-<agentId>.jsonl + .meta.json); only one level of subagents is modeled in IR',
  'claude.subagent-usage-estimated':
    'Subagent token counts were estimated from transcript length (source IR does not carry usage); tool use counts and durations are exact',
  'claude.subagent-unlinked':
    'Subagent transcripts were written, but no matching Agent tool_use was found in the parent session, so Claude UI will not display them nested under the parent',
  'claude.image-dropped': 'Image content blocks were not exported (Claude JSONL writer currently exports text content blocks only)',
  'claude.tool-normalized': "Tool calls were rewritten to the target's native tools (disable with --raw-tools)",
  'claude.tool-unmapped': 'Tool calls with no native equivalent on the target kept their source tool names',

  'codex.injected-message-dropped':
    'Target-injected messages (runtime context, skill listings, etc.) were dropped; Codex injects its own',
  'codex.opaque-reasoning-dropped': 'Source reasoning is encrypted (no plaintext available) and was dropped',
  'codex.image-part-dropped': 'Inline images in messages are not supported by the Codex rollout writer and were dropped',
  'codex.tool-result-image-dropped':
    'Images in tool results cannot be written directly into a Codex rollout and were downgraded to text placeholders',
  'codex.tool-error-flag-dropped':
    'Codex function_call_output has no separate isError flag; the error status flag was dropped',
  'codex.orphan-tool-result': 'Orphan tool_result (no matching tool_call) was downgraded to a text message',
  'codex.boundary-dropped': 'Conversation boundary event has no equivalent in the Codex rollout',
  'codex.tool-result-synthesized': 'Tool calls without a matching result were given placeholder output',
  'codex.cross-agent-import':
    "The session came from another agent; message/tool semantics are approximated to Codex's rollout format",
  'codex.subagent-dropped': 'Codex has no standalone subagent transcript; subagent sessions were not exported',
  'codex.subagent-events-dropped': 'Subagent session events were not exported',
  'codex.model-not-mapped': 'The source model was not written to session metadata; Codex uses its configured model',
  'codex.session-index-failed': 'Failed to write session_index.jsonl',
  'codex.threads-row-failed': 'Failed to write the state_5.sqlite threads row (does not affect the rollout)',
  'codex.tool-normalized': "Tool calls were rewritten to the target's native tools (disable with --raw-tools)",
  'codex.tool-unmapped': 'Tool calls with no native equivalent on the target kept their source tool names',

  'command-code.image-dropped': 'An IR image reference could not be resolved and was dropped',
  'command-code.image-local-path-not-inlined':
    'Local file path image references are not read/inlined for security reasons and were downgraded to text references',
  'command-code.invalid-timestamp':
    'An IR event timestamp was not valid ISO 8601; a nearby timestamp was used instead',
  'command-code.empty-message-dropped': 'Empty user messages were dropped',
  'command-code.injected-message-dropped':
    'Target-injected messages (runtime context, skill listings, subagent notices, etc.) were dropped; the target generates its own runtime context',
  'command-code.reasoning-opaque-dropped': 'Opaque reasoning has no native Command Code structure and was dropped',
  'command-code.tool-error-flag-dropped':
    "Command Code's tool_result has no is_error field; the error flag was dropped (error text remains in content)",
  'command-code.boundary-dropped':
    'Conversation boundary events (branch/undo/compact/cancel) have no equivalent in Command Code',
  'command-code.tool-result-synthesized':
    'Tool calls without a matching result were given placeholder tool_result entries so the session can load',
  'command-code.orphan-tool-result': 'Orphan tool_result (no matching tool_use) was downgraded to text',
  'command-code.cross-agent-import':
    "The session came from another agent; message/tool semantics are approximated to Command Code's structure",
  'command-code.model-omitted':
    'The IR provided no model; assistant rows omit the model field and the target falls back to its configured model',
  'command-code.subagent-dropped':
    'Subagent sessions were not exported (use --include-children to export them as standalone sessions)',
  'command-code.subagent-events-dropped': 'Subagent session events were not exported',
  'command-code.source-undo':
    'Content undone at the source was already removed in the IR; the target sees the post-undo context',
  'command-code.sidecars-not-written':
    'UI indexes (checkpoints/prompts/history/thread-index) were not written; resume does not need them, but /rewind and history lose extra metadata',
  'command-code.subagent-separate-session':
    'Subagent sessions were exported as standalone sessions; Command Code has no parent/child structure, so the relationship cannot be expressed',
  'command-code.register-skipped': 'Desktop registration did not complete',
  'command-code.tool-normalized': "Tool calls were rewritten to the target's native tools (disable with --raw-tools)",
  'command-code.tool-unmapped': 'Tool calls with no native equivalent on the target kept their source tool names',

  'cursor.synthetic-user-dropped':
    'Runtime-injected user messages (synthetic) were dropped; Cursor injects its own context',
  'cursor.empty-message-dropped': 'Empty messages (only images/attachments) had no text to write and were dropped',
  'cursor.opaque-reasoning-dropped': 'Source reasoning is encrypted/opaque and was dropped',
  'cursor.tool-result-missing': 'A tool call has no result; a bubble with status=cancelled was written',
  'cursor.tool-result-image-dropped':
    'Images in the tool result have no local binary; only placeholder text was written',
  'cursor.extra-tool-result':
    'A tool call has multiple results; a Cursor bubble can inline only one, so extra results were dropped',
  'cursor.orphan-tool-result': 'A tool result with no matching tool_call was dropped explicitly',
  'cursor.boundary-dropped': 'Conversation boundary events have no equivalent in Cursor',
  'cursor.images-dropped': 'Images (image parts) had no local binary and were dropped',
  'cursor.subagent-dropped': "Cursor's subagent composer structure is complex; subagent sessions were not exported",
  'cursor.subagent-events-dropped': 'Subagent session events were not exported',
  'cursor.cross-agent-import': "The session came from another agent; messages are approximated to Cursor's composer format",
  'cursor.workspace-id-fallback':
    'The target directory does not exist; workspaceId falls back to md5(cwd) (this may differ from Cursor’s derivation)',
  'cursor.edit-diff-unavailable':
    'No structured diff was available for the edit/write tool call, so additionalData.precomputedDiff was omitted',
  'cursor.edit-diff-error-result':
    'The edit tool result was an error, so its diff block was not written to additionalData.precomputedDiff',
  'cursor.edit-diff-multiple':
    'The tool result contained multiple diff blocks, but a Cursor edit bubble displays only one file; only the first diff was mapped',
  'cursor.edit-diff-unusable':
    'The diff block had no parseable unified diff lines, so additionalData.precomputedDiff was not written',
  'cursor.edit-diff-empty':
    'The diff block had no added or removed lines (context only), so additionalData.precomputedDiff was not written',
  'cursor.edit-diff-mapped':
    'Diff text was mapped to Cursor additionalData.precomputedDiff as a fallback diff representation',
  'cursor.write-mapped-to-edit':
    'Write tool call was approximated as Cursor edit_file_v2 with fileWasCreated (content preserved; precomputedDiff added when diff is available)',
  'cursor.tool-call-unsupported':
    'This tool has no confirmed Cursor toolFormerData encoding; the call and its result were explicitly dropped',
  'cursor.tool-input-unusable':
    'Tool arguments lacked required encodable fields (such as command/path/pattern); the call was explicitly dropped',
  'cursor.tool-normalized': "Tool calls were rewritten to the target's native tools (disable with --raw-tools)",
  'cursor.tool-unmapped': 'Tool calls with no native equivalent on the target kept their source tool names',

  'dsh.reasoning-opaque-dropped': 'Opaque/encrypted reasoning cannot become a DSH reasoning block and was dropped',
  'dsh.boundary-dropped':
    'The DSH session format has no generic fork/undo/compact/cancel structure; boundary events were dropped',
  'dsh.image-part-dropped':
    'Message images in a DSH session require the attachment mechanism, which cannot be forged across agents; images were dropped',
  'dsh.tool-result-json-as-text': 'A JSON tool result was serialized as a text block',
  'dsh.tool-result-image-dropped':
    'A tool-result image could not be mapped to a DSH attachment and was downgraded to a text placeholder',
  'dsh.system-prompt-synthesized':
    'An empty system/message was written to occupy surface node 0; DSH injects its own system prompt on the next request',
  'dsh.empty-user-message-dropped': 'A user message had no exportable text part and was skipped',
  'dsh.empty-assistant-step-dropped':
    'A step had no exportable assistant content (empty message); assistant/message was skipped',
  'dsh.tool-result-without-call-id': 'A tool/result had no callId and was skipped',
  'dsh.orphan-tool-result-dropped': 'Orphan tool/result (no matching tool_call) was dropped',
  'dsh.tool-result-synthesized': 'A tool_call had no matching result; a placeholder tool/result was added',
  'dsh.slim-old-tool-events-dropped':
    'Slim import: tool_call/tool_result events from earlier steps were dropped (only recent steps keep tool interactions)',
  'dsh.summary-llm': 'Generated an LLM summary with an external CLI',
  'dsh.summary-llm-failed': 'LLM summary failed; fell back to an extractive summary',
  'dsh.compact-skipped': 'Not enough steps or no contiguous surface range; no compaction was generated',
  'dsh.compacted-checkpoint':
    "Compacted context with DSH's native compaction chain: the full event log is kept; model context = summary + recent steps",
  'dsh.slim-old-steps-omitted':
    'Slim import: kept full tool results for recent steps; earlier results were replaced with placeholders',
  'dsh.slim-reasoning-dropped': 'Slim import: reasoning blocks from earlier steps were dropped (recent steps kept)',
  'dsh.slim-tool-result-truncated': 'Slim import: tool_result text was truncated',
  'dsh.slim-tool-call-arguments-truncated': 'Slim import: tool_call arguments were truncated',
  'dsh.cross-agent-import':
    'The session came from another agent and was approximated to the DSH v4 event stream; source-specific structures are downgraded per the loss list',
  'dsh.model-selection-dropped':
    'The source model was not migrated by design; the target uses its default model (switchable in the session)',
  'dsh.child-session-write-failed': 'Failed to write a subagent session',
  'dsh.subagent-dropped':
    'Subagent sessions were not exported (includeChildren=false); DSH stores subagents as separate session files',
  'dsh.subagent-events-dropped': 'Subagent session events were not exported',
  'dsh.workspace-register-failed': 'Failed to register workspace.json (does not affect session files)',

  'opencode.injected-message-dropped': 'Target-injected messages (runtime context/skill listings, etc.) were dropped',
  'opencode.image-part-flattened': 'Image parts keep only an [image: ref] text reference; no inline image data',
  'opencode.tool-result-image-flattened':
    'Tool-result images keep only an [image: ref] text reference; no inline image data',
  'opencode.model-not-migrated': 'Source model binding was not migrated by design; OpenCode will use its own default model',
  'opencode.opaque-reasoning-dropped': 'Source reasoning is encrypted and was dropped',
  'opencode.orphan-tool-result': 'Orphan tool_result (no matching call) was dropped',
  'opencode.boundary-dropped': 'Conversation boundary events were not mapped into the opencode export format',
  'opencode.tool-without-result': 'Tool calls have no result and were exported without a completed output',
  'opencode.cross-agent-import':
    "The session came from another agent; message/tool semantics are approximated to opencode's export format",
  'opencode.subagent-dropped': 'Subagent sessions were not exported into opencode',
  'opencode.subagent-events-dropped': 'Subagent session events were not exported',
  'opencode.import-failed': 'opencode import failed',
  'opencode.tool-normalized': "Tool calls were rewritten to the target's native tools (disable with --raw-tools)",
  'opencode.tool-unmapped': 'Tool calls with no native equivalent on the target kept their source tool names',

  'qoder.image-part-flattened': 'Image parts keep only an [image: ref] text reference; no inline image data',
  'qoder.synthetic-message-dropped':
    'The target injects its own context; synthetic user messages from the source were dropped',
  'qoder.empty-user-message': 'Empty user messages were dropped',
  'qoder.synthetic-assistant-dropped': 'Runtime status messages (such as "Interrupted by user") were dropped',
  'qoder.empty-assistant-message': 'Empty assistant messages were dropped',
  'qoder.opaque-reasoning-dropped':
    'Source reasoning is encrypted/unreadable; Qoder only accepts plaintext thinking',
  'qoder.boundary-dropped': 'Conversation boundaries have no corresponding Qoder row and were dropped',
  'qoder.cross-agent-import':
    "The session came from another agent; message/tool semantics are approximated to Qoder's transcript format",
  'qoder.model-pinned': 'The source model is unavailable in Qoder and was pinned to a supported model',
  'qoder.subagents-dropped':
    'Qoder subagents are standalone transcripts; includeChildren was not enabled, so subagent sessions were not exported',
  'qoder.subagent-events-dropped': 'Subagent events were not written to Qoder',
  'qoder.subagent-empty-skipped':
    'An empty subagent session had no writable events and was skipped (an empty transcript cannot be loaded by Qoder)',
  'qoder.subagent-native-writeback':
    'Subagent sessions were written as native Qoder subagents transcripts (<sessionId>/subagents/agent-<agentId>.jsonl + .meta.json); only one level of subagents is modeled in IR',
  'qoder.subagent-unlinked':
    'Subagent transcripts were written, but no matching parent Agent tool_use was found to link via meta.toolUseId',
  'qoder.tool-without-result': 'Tool calls have no result and appear as unfinished calls in Qoder',
  'qoder.empty-session': 'No rows were written',
  'qoder.backup': 'Backed up the previous file before overwriting',
  'qoder.desktop-register-skipped': 'Qoder Desktop registration was skipped (does not affect the JSONL transcript file)',
  'qoder.desktop-register-failed': 'Failed to register in Qoder Desktop main.sqlite (does not affect the JSONL transcript file)',
  'qoder.tool-normalized': "Tool calls were rewritten to the target's native tools (disable with --raw-tools)",
  'qoder.tool-unmapped': 'Tool calls with no native equivalent on the target kept their source tool names',

  'antigravity.degraded-context-handoff':
    'Antigravity uses a private binary Protobuf database; migrated via official context handoff instead of native history bubbles and tool cards (full lossless IR archived in .ir.json)',
  'antigravity.triggers-initial-turn':
    'ConversationService/CreateConversation immediately submits the initial handoff prompt and triggers a model turn',
  'antigravity.handoff-file-only':
    'ANTIGRAVITY_LS_ADDRESS / ANTIGRAVITY_CSRF_TOKEN not set (or handoffOnly enabled); wrote local handoff files only',
  'antigravity.handoff-truncated':
    'Handoff exceeded the character budget; earlier events were omitted inline (complete history saved in .ir.json)',
  'antigravity.reasoning-opaque-dropped':
    'Opaque/encrypted reasoning cannot be written into the handoff Markdown and was skipped (full data preserved in .ir.json)',
  'antigravity.subagents-summarized':
    'Subagent / swarm child sessions were summarized in the handoff document instead of creating standalone child threads',
  'antigravity.subagents-dropped':
    'Subagent / swarm child sessions were not included (enable --include-children to summarize them in the handoff)',

  'step-code.image-dropped': 'An IR image reference could not be resolved or is unsupported by Step Code and was dropped',
  'step-code.image-local-path-not-inlined':
    'Local file path image references are not read/inlined for security reasons and were downgraded to text references',
  'step-code.assistant-image-dropped': 'Step Code assistant messages do not support inline image blocks; dropped',
  'step-code.invalid-timestamp': 'An IR event timestamp was not valid ISO 8601; a nearby timestamp was used instead',
  'step-code.injected-message-dropped':
    'Target-injected messages (runtime context, skill listings, etc.) were dropped; Step Code injects its own context',
  'step-code.empty-message-dropped': 'Empty user messages were dropped',
  'step-code.reasoning-opaque-dropped': 'Opaque reasoning has no plaintext representation in Step Code and was dropped',
  'step-code.tool-normalized': 'Tool calls were rewritten to Step Code native tools (disable with --raw-tools)',
  'step-code.tool-unmapped': 'Tool calls with no native equivalent in Step Code kept their source tool names',
  'step-code.boundary-dropped': 'Conversation boundary events have no equivalent in Step Code and were dropped',
  'step-code.orphan-tool-result': 'Orphan toolResult (no matching toolCall) was downgraded to a text message',
  'step-code.tool-result-synthesized':
    'Tool calls without a matching result were given placeholder toolResult entries so the session can load',
  'step-code.cross-agent-import':
    "The session came from another agent and was converted to Step Code's v3 structure and tool format",
  'step-code.model-omitted':
    'The IR provided no model; historical assistant rows are marked historical and resumed turns use the configured Step Code model',
  'step-code.subagent-dropped': 'Subagent sessions were not exported (enable --include-children to export them as child sessions)',
  'step-code.subagent-events-dropped': 'Subagent session events were not exported',
  'step-code.source-undo': 'Content undone at the source was already removed in the IR; the target sees the post-undo context',
  'step-code.workspace-register-failed': 'Failed to update web-workspaces.json (does not affect the session file itself)',

  'kimi.tool-normalized': 'Tool calls were rewritten to native Kimi argument schemas (disable with --raw-tools)',
  'kimi.tool-unmapped': 'Tool calls with no native equivalent on Kimi kept their source tool names',
  'kimi.tool-result-synthesized':
    'Tool calls without a matching result were given placeholder tool.result entries so Kimi can load the session',
  'kimi.orphan-tool-result': 'Orphan tool_result (no matching tool_call) was downgraded to a text message',
  'kimi.image-dropped': 'Image references cannot be written directly as Kimi local binaries and were downgraded to text placeholders',
  'kimi.encrypted-reasoning-dropped': 'Encrypted reasoning signatures cannot be converted to Kimi plaintext think parts; skipped',
  'kimi.boundary-dropped': 'Conversation boundary events were not replayed as Kimi control events',
  'kimi.cross-agent-import': "The session came from another agent and was converted to Kimi Code's wire v2 format",
  'kimi.model-not-mapped': 'Source model was recorded in profile.bind; Kimi CLI may fall back to its configured default model',
  'kimi.subagent-dropped': 'Subagent sessions were not exported (includeChildren=false; no Kimi subagent wire written)',
  'kimi.subagent-events-dropped': 'Subagent session events were not exported',
  'kimi.subagent-empty-skipped': 'Empty subagent session had no writable events and was skipped',
  'kimi.source-undo': 'Content undone at the source was already removed in the IR; the target sees the post-undo context',

  'workbuddy.tool-normalized': 'Tool calls were rewritten to native WorkBuddy tool names (disable with --raw-tools)',
  'workbuddy.tool-unmapped': 'Tool calls with no native equivalent in WorkBuddy kept their source tool names',
  'workbuddy.tool-result-synthesized':
    'Tool calls without a matching result were given placeholder function_call_result entries so pairing stays valid',
  'workbuddy.orphan-tool-result': 'Orphan tool_result (no matching tool_call) was downgraded to a text message',
  'workbuddy.image-dropped': 'Image references cannot be written directly as WorkBuddy inline images and were downgraded to text placeholders',
  'workbuddy.opaque-reasoning-dropped':
    'Encrypted reasoning signatures cannot be converted to WorkBuddy plaintext reasoning blocks; skipped',
  'workbuddy.boundary-dropped': 'Conversation boundary events have no direct equivalent in WorkBuddy and were skipped',
  'workbuddy.cross-agent-import':
    "The session came from another agent and was converted to WorkBuddy's Responses API JSONL format",
  'workbuddy.model-not-mapped':
    'Source model was recorded in providerData; WorkBuddy may fall back to its configured default model',
  'workbuddy.subagent-dropped':
    'Subagent sessions were not exported (includeChildren=false; no WorkBuddy subagents transcript written)',
  'workbuddy.subagent-events-dropped': 'Subagent session events were not exported',
  'workbuddy.subagent-empty-skipped': 'Empty subagent session had no writable events and was skipped',
  'workbuddy.source-undo': 'Content undone at the source was already removed in the IR; the target sees the post-undo context',
  'workbuddy.db-register-failed': 'Failed to update workbuddy.db index (does not affect the JSONL transcript file)',

  'devin.cross-agent-import':
    "The session came from another agent and was converted into Devin's SQLite message forest format",
  'devin.reasoning-dropped':
    'Source reasoning was dropped by default (pass --keep-thinking to keep plaintext reasoning as is_stale)',
  'devin.thinking-marked-stale':
    'Plaintext reasoning was preserved with is_stale:true and an empty signature for history display',
  'devin.tool-normalized': "Tool calls were rewritten to Devin's native tools (disable with --raw-tools)",
  'devin.tool-unmapped': 'Tool calls with no native equivalent in Devin kept their source tool names',
  'devin.tool-result-synthesized':
    'Tool calls without a matching result were given placeholder tool_result nodes so Devin can load cleanly',
  'devin.orphan-tool-result': 'Orphan tool_result without a matching tool_call was downgraded to a user-side text node',
  'devin.synthetic-user-dropped': 'Runtime-injected user messages (synthetic) were dropped to keep Devin context clean',
  'devin.image-dropped': 'Image references cannot be written natively as Devin blobs; converted to text placeholders',
  'devin.boundary-dropped': 'Conversation boundary events (fork/undo/compact/cancel) have no Devin node equivalent and were skipped',
  'devin.subagent-dropped': 'Subagent sessions were not exported (enable --include-children to write subagent_heads chains)',
  'devin.subagent-events-dropped': 'Subagent session events were not exported',
  'devin.bad-node-json': 'Unparseable message_nodes.chat_message rows were skipped',
  'devin.system-skipped': 'Runtime-injected system context rows were skipped',
  'devin.cache-keepalive-skipped': 'Prompt cache keepalive placeholder user rows were skipped',
  'devin.unknown-role-skipped': 'Message nodes with an unrecognized role were skipped',
  'devin.non-text-block-dropped': 'Non-text content blocks in Devin messages could not be imported into IR and were skipped',
  'devin.inactive-branch-dropped': 'Inactive/abandoned edit branches in the Devin message tree were pruned',

  'tool.fields-dropped': 'Source tool arguments unsupported by the target schema were dropped during tool normalization',
};

export const enNoticeMessages: Record<string, string> = {
  'claude.bad-json-lines': 'Unparseable JSONL lines were skipped (possibly a partial write or corrupt file)',
  'claude.compact-boundary': 'compact_boundary was mapped to boundary(compact)',
  'claude.empty-thinking-block': 'Empty thinking blocks were skipped',
  'claude.image-block':
    'Image blocks were kept as data URIs / references; they may be lost when exporting to another agent',
  'claude.orphan-tool-result': 'tool_result without a matching tool_use (kept, but may be downgraded on re-export)',
  'claude.redacted-thinking': 'redacted_thinking was kept as opaque reasoning',
  'claude.sidechain-children': 'Inline sidechain mirror rows were grouped into child sessions',
  'claude.sidechain-skipped':
    'Ungroupable isSidechain rows were skipped (no agentId and no sidechain parentUuid)',
  'claude.subagent-mirror-extra-rows':
    'Mirror rows in the main file beyond the disk transcript were appended to the child session',
  'claude.subagent-transcripts': 'Read subagent transcripts from the subagents directory (disk is authoritative)',
  'claude.synthetic-user-message': 'isMeta / compact summary user messages were marked synthetic',
  'claude.system-lines-skipped': 'system lines (other than compact_boundary) were skipped',
  'claude.tool-without-result': 'Tool calls have no result (in progress or interrupted)',
  'claude.unknown-content-block': 'Unknown content block was skipped',
  'claude.unknown-line-type': 'Unknown line type was skipped',

  'codex.bad-lines': 'The rollout contains unparseable lines',
  'codex.agent-message-skipped': 'Internal Codex inter-agent messages (agent_message) were skipped',
  'codex.ambient-context-skipped':
    'Ambient UI context outputs (additional_context_tool_output) are not conversation tool calls; skipped',
  'codex.developer-messages-skipped':
    'developer/system messages are runtime-injected instructions (skills, environment notes, etc.); the target generates its own, so they were skipped',
  'codex.event-msg-skipped': 'event_msg is a UI mirror duplicating response_item; skipped',
  'codex.image-content-dropped': 'Image content blocks in Codex rollout messages were not imported into IR and were skipped',
  'codex.opaque-reasoning': 'Reasoning only has encrypted content; kept as opaque reasoning',
  'codex.orphan-tool-result': 'Some function_call_output entries had no matching function_call; kept as-is',
  'codex.subagents': 'Spawned Codex subagent threads were read as child sessions',
  'codex.system-lines-skipped':
    'Runtime snapshots such as token_usage_record / world_state are not conversation content; skipped',
  'codex.tool-arguments-not-json': 'Some function_call arguments were not valid JSON; kept as raw strings',
  'codex.tool-without-output':
    'Some function_call entries had no matching function_call_output (e.g. interrupted turn or forked subagent); only the call was kept',
  'codex.unknown-line': 'Unknown rollout structure was skipped',

  'command-code.bad-lines': 'There are unparseable JSON lines (the loader discards them as corrupted)',
  'command-code.effort': 'Source reasoning effort was not exported (the IR has no matching field)',
  'command-code.entry-': 'This entry type has no IR equivalent and was skipped',
  'command-code.forked-session': 'This session was produced by fork/clone; its parent transcript is recorded',
  'command-code.invalid-entries':
    'Some lines did not match the v3 entry shape (missing id/parentId/timestamp or unknown type)',
  'command-code.message-source': 'Non-standard message.meta.source was seen',
  'command-code.print-entrypoint': 'This session was produced in -p/print mode (entrypoint=print)',
  'command-code.subagent-not-exported':
    'Agent tool calls (subagents) have no standalone transcript; kept as normal tool_call entries',
  'command-code.system-reminder': 'The first user message starts with <system-reminder>',
  'command-code.tool-pairing': 'Tool calls/results were not fully paired',
  'command-code.unknown-block': 'Unmapped content block',

  'cursor.attached-context-skipped':
    'Code/file-selection context attached to user bubbles was not exported (re-select in Cursor)',
  'cursor.bad-bubble': "Failed to parse a bubble's JSON; skipped",
  'cursor.child-read-failed': 'Some subagent composers could not be read (missing data); skipped',
  'cursor.child-truncated': 'The number of subagent sessions exceeded the limit; only the first ones were read',
  'cursor.display-only-bubble': 'isDisplayOnly bubbles are UI-only content; skipped',
  'cursor.empty-bubble': 'Empty placeholder bubbles (no text/thinking/tool data) were skipped',
  'cursor.header-missing':
    'The composerHeaders row is missing (it may only exist in an old blob), so the session may be invisible in the list',
  'cursor.header-unparseable':
    'A composerHeaders value is not valid JSON (the session is still read from composerData)',
  'cursor.headers-missing':
    'composerData has no fullConversationHeadersOnly; falling back to bubble createdAt ordering',
  'cursor.image-metadata-only':
    'Images only have metadata (uuid/size); there is no binary in the local DB, so the IR uses a ref placeholder',
  'cursor.interpreter-results': 'interpreterResults (legacy tool results) were mapped to orphan tool_result entries',
  'cursor.missing-bubble':
    'A bubble listed in fullConversationHeadersOnly is missing from the DB (the session may have been partially cleaned)',
  'cursor.synthetic-user-message':
    'Cursor runtime-injected user messages (background task notices, etc.) were marked synthetic',
  'cursor.thinking': 'thinking blocks were mapped to IR reasoning (plain)',
  'cursor.tool-bubbles': 'toolFormerData was mapped to tool_call + tool_result',
  'cursor.tool-result-missing':
    'Tool calls have no recorded result (status not completed or result cleaned); only tool_call was kept',
  'cursor.transcript-fallback':
    'Loaded from Cursor agent-transcripts JSONL (state.vscdb composerData pruned or standalone CLI session; excludes tool outputs)',
  'cursor.transcript-subagents': 'Subagent transcripts were read as child sessions from agent-transcripts/subagents',
  'cursor.unknown-bubble': 'Unknown bubble structure was skipped',

  'dsh.bad-jsonl-lines': 'The session log contains unparseable JSONL lines',
  'dsh.child-parent-link': 'This is a subagent session (parentSession is set); returned as a standalone session',
  'dsh.child-session-unreadable': 'Failed to read a subagent session',
  'dsh.duplicate-tool-result':
    'Multiple tool/result entries share a callId; later ones override in order (the IR keeps all)',
  'dsh.image-block-unread': 'An image block in user/message had no resolvable attachment reference; skipped',
  'dsh.missing-tool-result':
    'A tool_call has no matching tool/result (the session may be interrupted); a placeholder result is added on export',
  'dsh.no-conversation-events': 'This session has no mappable conversation events',
  'dsh.non-conversation-event': 'Non-conversation event was skipped',
  'dsh.orphan-tool-result': 'tool/result has no matching tool_call; the IR keeps it but the target may reject it',
  'dsh.synthetic-user-message': 'Runtime-injected user/message was marked synthetic',
  'dsh.tool-call-echo-dropped': 'tool/call duplicated a tool-call block in assistant content; skipped',
  'dsh.tool-call-recovered':
    'A tool-call block was missing from assistant content; recovered from the tool/call event',
  'dsh.tool-call-without-id': 'tool/call event had no callId; skipped',
  'dsh.torn-tail-recovered':
    'The session tail had an incomplete frame (crash/partial write); complete lines were recovered where possible',
  'dsh.unknown-content-block': 'Unmapped message content block was skipped',
  'dsh.unknown-event': 'Unknown DSH event type was skipped',

  'kimi.bad-wire-lines': 'wire.jsonl contains unparseable lines',
  'kimi.missing-subagent-wire': 'A subagent has no wire.jsonl',
  'kimi.non-text-part-dropped': 'Non-text content parts in Kimi messages could not be represented in IR and were skipped',
  'kimi.unsafe-subagent-id': 'A subagent entry had an unsafe identifier and was skipped for path safety',
  'kimi.prompt-echo-dropped': 'turn.prompt / turn.steer duplicated context.append_message; skipped',
  'kimi.runtime-events-dropped': 'Runtime/config/usage/step events are not conversation content; skipped',
  'kimi.ui-mirror-dropped': 'agent.message.appended is a UI mirror of the context event stream; skipped',
  'kimi.undone-turns-dropped': 'Turns undone at the source were removed from the IR (the undo boundary event is kept)',
  'kimi.unknown-event': 'Unknown wire event type',
  'kimi.version-ambiguous':
    'Version information is ambiguous: bundle manifest, session format, and wire protocol report different versions; the CLI version must be probed separately',

  'opencode.assistant-error-skipped': 'Empty assistant error turns (e.g. upstream quota/rate-limit errors) were skipped',
  'opencode.file-parts-skipped': 'file parts (attachments/snapshots) were not mapped into the IR',
  'opencode.runtime-messages-skipped': 'idle / model-switched / agent-switched are runtime status messages, not conversation content; skipped',
  'opencode.step-parts-skipped': 'step-start/step-finish are streaming placeholders, not conversation content; skipped',
  'opencode.synthetic-message': 'Runtime-injected synthetic/system messages were marked synthetic',
  'opencode.tool-without-output':
    'Tool calls have no completed output (in progress or interrupted); only the call was kept',
  'opencode.unknown-message-role': 'Messages with roles other than user/assistant were skipped',
  'opencode.unknown-part': 'Unknown part type was skipped',

  'qoder.attachments-skipped':
    'Qoder attachment rows (skill_listing/system_reminder, etc.) are not conversation content; skipped',
  'qoder.bad-json-lines': 'Unparseable JSONL lines were skipped (possibly a partial write)',
  'qoder.branch-pruned': 'Walked the active-leaf branch and discarded old branches left by edits/retries',
  'qoder.compact-boundary': 'compact_boundary was mapped to boundary(compact)',
  'qoder.empty-content-block': 'Empty text/thinking blocks were skipped',
  'qoder.file-snapshots-skipped': 'file-history-snapshot is backup metadata, not conversation content',
  'qoder.image-base64-dropped': 'Inline base64 image payloads in Qoder messages were omitted from IR (reference placeholder kept)',
  'qoder.image-part': 'Image blocks kept only references; no inline image data',
  'qoder.orphan-tool-result': 'tool_result without a matching tool_use',
  'qoder.progress-lines-skipped': 'progress lines are streaming progress; skipped',
  'qoder.redacted-thinking': 'redacted_thinking was kept as opaque reasoning',
  'qoder.subagents': 'Qoder subagent transcripts were read as child sessions',
  'qoder.synthetic-user-message': 'Runtime-injected/system-prompt user messages were marked synthetic',
  'qoder.system-lines-skipped': 'system lines (other than compact_boundary) were skipped',
  'qoder.tool-without-result': 'Tool calls have no result (in progress or interrupted)',
  'qoder.unknown-content-block': 'Unknown content block was skipped',
  'qoder.unknown-line': 'Unknown line type was skipped',

  'workbuddy.bad-json-lines': 'Unparseable JSONL lines were skipped (partial writes by the app)',
  'workbuddy.bad-tool-arguments': 'Tool arguments were not valid JSON; kept as { raw }',
  'workbuddy.credit-usage-skipped': 'credit-usage is billing telemetry; skipped',
  'workbuddy.empty-reasoning': 'Empty reasoning lines were skipped',
  'workbuddy.empty-user-message': 'Empty user messages (only attachment refs) were skipped',
  'workbuddy.failed-tool-result': 'Tool results with a non-completed status were marked isError',
  'workbuddy.file-snapshots-skipped': 'file-history-snapshot is backup metadata, not conversation content',
  'workbuddy.injected-user-message':
    'Context user messages injected by WorkBuddy (system-reminder/teammate-message) were marked synthetic',
  'workbuddy.interrupted-assistant':
    'Assistant messages interrupted by the user were marked synthetic (not model output)',
  'workbuddy.non-text-block-dropped': 'Non-text content blocks in WorkBuddy messages were not imported into IR and were skipped',
  'workbuddy.orphan-tool-result': 'Tool results with no matching call (session truncated/forked)',
  'workbuddy.resend-fork': 'resend-fork-notice was mapped to boundary(fork)',
  'workbuddy.subagents': 'Subagent sessions were read as children (triggered by the Agent tool)',
  'workbuddy.tool-without-result': 'Tool calls have no result (in progress or interrupted)',
  'workbuddy.unknown-line': 'Unknown line type was skipped',

  'antigravity.ambiguous-tool-result-pairing':
    'Concurrent tool calls without explicit call IDs were paired with GENERIC results using FIFO order (pairing may be approximate)',
  'antigravity.bad-json-lines': 'Unparseable JSONL lines were skipped (possibly a partial write)',
  'antigravity.bad-tool-arguments': 'Malformed tool call entries were kept as { raw }',
  'antigravity.compact-boundary': 'CHECKPOINT compaction event was mapped to boundary(compact)',
  'antigravity.compact-transcript-truncated':
    'Loaded truncated transcript.jsonl because transcript_full.jsonl was missing; some long tool outputs or thinking blocks may be incomplete',
  'antigravity.empty-reasoning': 'Empty thinking fields were skipped',
  'antigravity.empty-user-message': 'Empty USER_INPUT lines were skipped',
  'antigravity.error-messages-skipped': 'ERROR_MESSAGE stream error notifications were skipped',
  'antigravity.failed-tool-result': 'Tool results with ERROR status were marked isError',
  'antigravity.missing-child-session': 'Referenced subagent / swarm child session files were missing on disk and skipped',
  'antigravity.orphan-tool-result': 'GENERIC tool results without a preceding call (truncated or interrupted session)',
  'antigravity.subagents': 'Subagent / swarm child sessions were read as children',
  'antigravity.synthetic-user-message': 'Context-compaction CONTEXT_SUMMARY user prompts were marked synthetic',
  'antigravity.system-messages-skipped': 'SYSTEM_MESSAGE runtime notifications were skipped',
  'antigravity.tool-without-result': 'Tool calls have no matching GENERIC result (in progress or interrupted)',
  'antigravity.unknown-line': 'Unknown step type was skipped',
  'antigravity.user-metadata-stripped': 'Wrapper metadata outside USER_REQUEST tags was stripped when importing user prompts',

  'step-code.bad-lines': 'Unparseable JSONL lines were skipped',
  'step-code.invalid-entries': 'Lines not matching the Step Code v3 entry shape were skipped',
  'step-code.branch-pruned': 'Walked the active leaf branch and pruned abandoned edit/retry branches',
  'step-code.image-block': 'Image blocks were kept as data URIs; they may be downgraded when exporting elsewhere',
  'step-code.empty-thinking-block': 'Empty thinking blocks were skipped',
  'step-code.deferred-skipped': 'Empty deferred assistant placeholders (stopReason=deferred) were skipped',
  'step-code.synthetic-user-message': 'User messages wrapped in system runtime context were marked synthetic',
  'step-code.compact-boundary': 'compaction boundary was mapped to boundary(compact) with raw entry in _native',
  'step-code.branch-summary': 'branch_summary was mapped to boundary(fork) with raw entry in _native',
  'step-code.custom-message': 'custom_message was mapped to a synthetic user message',
  'step-code.thinking-level': 'Source thinkingLevel was not exported (no matching IR field)',
  'step-code.unknown-block': 'Unmapped content block was skipped',
  'step-code.tool-without-result': 'Tool calls have no matching result (in progress or interrupted)',
  'step-code.orphan-tool-result': 'Orphan toolResult entries without a matching toolCall were kept',
  'step-code.subagents': 'Subagent sessions from the same project directory were attached as children',

  'devin.bad-node-json': 'Unparseable message_nodes.chat_message rows were skipped',
  'devin.system-skipped': 'Runtime-injected system context rows were skipped',
  'devin.cache-keepalive-skipped': 'Prompt cache keepalive placeholder user rows were skipped',
  'devin.unknown-role-skipped': 'Message nodes with an unrecognized role were skipped',
  'devin.non-text-block-dropped': 'Non-text content blocks in Devin messages could not be imported into IR and were skipped',
  'devin.inactive-branch-dropped': 'Inactive/abandoned edit branches in the Devin message tree were pruned',
};
