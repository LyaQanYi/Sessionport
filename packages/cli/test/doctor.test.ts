import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const CLI = join(ROOT, 'packages', 'cli', 'src', 'index.ts');

function runCli(args: string[]): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolvePromise) => {
    const child = spawn(process.execPath, [CLI, ...args], {
      cwd: ROOT,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.on('close', (code) => resolvePromise({ code, stdout, stderr }));
  });
}

test('CLI doctor --json：返回 14 家 harness 的诊断结构', async () => {
  const res = await runCli(['doctor', '--json']);
  assert.equal(res.code, 0, res.stderr);
  const parsed = JSON.parse(res.stdout) as {
    nodeVersion: string;
    platform: string;
    entries: Array<{ agent: string; status: string; verifiedLabel: string; dataDirExists: boolean }>;
    warnings: string[];
  };
  assert.equal(parsed.nodeVersion, process.version);
  assert.equal(parsed.entries.length, 14);
  assert.ok(parsed.entries.some((e) => e.agent === 'qoder'));
  assert.ok(parsed.entries.some((e) => e.agent === 'qoder-cn'));
  assert.ok(parsed.entries.some((e) => e.agent === 'step-code'));
  assert.ok(parsed.entries.some((e) => e.agent === 'devin'));
  assert.ok(parsed.entries.every((e) => typeof e.agent === 'string' && typeof e.status === 'string' && typeof e.dataDirExists === 'boolean'));
  assert.ok(Array.isArray(parsed.warnings));
});

test('CLI doctor --report：输出脱敏 Markdown 且不含本机家目录路径', async () => {
  const res = await runCli(['doctor', '--report']);
  assert.equal(res.code, 0, res.stderr);
  assert.match(res.stdout, /### Environment/);
  assert.match(res.stdout, /### Harnesses/);
  assert.match(res.stdout, /\| claude-code \|/);
  const home = homedir();
  if (home.length > 3) {
    assert.equal(res.stdout.includes(home), false, '--report 不得泄露用户家目录路径');
  }
});
