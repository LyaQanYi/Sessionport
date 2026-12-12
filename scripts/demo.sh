#!/usr/bin/env bash
# 30 秒演示：Kimi Code 会话 -> IR -> Claude Code 会话 -> 结构校验
# 用法:
#   ./scripts/demo.sh                           # 使用自动生成的合成 Kimi 会话夹具（全新克隆开箱即用）
#   ./scripts/demo.sh /path/to/kimi-session     # 使用指定的 Kimi 会话目录
#   SESSIONPORT_DEMO_BUNDLE=/path/to/session ./scripts/demo.sh
set -euo pipefail
cd "$(dirname "$0")/.."

BUNDLE="${1:-${SESSIONPORT_DEMO_BUNDLE:-}}"
CONFIG="${SESSIONPORT_DEMO_HOME:-.tmp/demo-claude-home}"
SID="$(node -e 'console.log(crypto.randomUUID())')"

rm -rf "$CONFIG"
mkdir -p .tmp

if [ -z "$BUNDLE" ]; then
  BUNDLE=".tmp/demo-kimi-session"
  rm -rf "$BUNDLE"
  node --input-type=module -e '
    import { mkdirSync, writeFileSync } from "node:fs";
    import { join, resolve } from "node:path";

    const dir = resolve(process.argv[1]);
    const mainDir = join(dir, "agents", "main");
    mkdirSync(mainDir, { recursive: true });

    const now = Date.now();
    writeFileSync(
      join(dir, "state.json"),
      JSON.stringify(
        {
          id: "session_demo_synthetic",
          version: 2,
          cwd: process.cwd(),
          title: "Sessionport synthetic Kimi demo",
          createdAt: now - 5000,
          updatedAt: now,
          agents: {
            main: { type: "main", homedir: mainDir },
          },
        },
        null,
        2,
      ),
      "utf8",
    );

    const wire = [
      { type: "metadata", protocol_version: "1.5", time: now - 5000 },
      {
        type: "context.append_message",
        message: {
          id: "msg_user_1",
          role: "user",
          content: [{ type: "text", text: "Check the workspace README and summarize what Sessionport does." }],
        },
        time: now - 4000,
      },
      {
        type: "context.append_loop_event",
        event: {
          type: "content.part",
          turnId: 1,
          part: {
            type: "text",
            text: "Sessionport migrates live AI coding-agent sessions between harnesses through a neutral IR with explicit loss accounting.",
          },
        },
        time: now - 2000,
      },
    ];
    writeFileSync(
      join(mainDir, "wire.jsonl"),
      wire.map((row) => JSON.stringify(row)).join("\n") + "\n",
      "utf8",
    );
  ' "$BUNDLE"
  echo "(未指定外部 Kimi 会话，已生成合成演示夹具: $BUNDLE)"
fi

echo "== 1/3 inspect =="
node packages/cli/src/index.ts inspect "kimi:$BUNDLE"

echo
echo "== 2/3 push -> claude-code =="
node packages/cli/src/index.ts push "kimi:$BUNDLE" --to claude-code \
  --config-dir "$CONFIG" --session-id "$SID" --write-ir .tmp/demo.ir.json

CWD="$(node --input-type=module -e 'import { readFileSync } from "node:fs"; const b = JSON.parse(readFileSync("./.tmp/demo.ir.json", "utf8")); console.log(b.root.meta.cwd || process.cwd());')"

echo
echo "== 3/3 verify =="
node packages/cli/src/index.ts verify --agent claude-code --config-dir "$CONFIG" --cwd "$CWD" --session-id "$SID"

echo
echo "生成完毕。手动续聊:"
echo "  CLAUDE_CONFIG_DIR=$CONFIG claude --resume $SID"
echo "  （如需无头冒烟测试，加 --resume: node packages/cli/src/index.ts verify --agent claude-code --config-dir $CONFIG --cwd $CWD --session-id $SID --resume）"
