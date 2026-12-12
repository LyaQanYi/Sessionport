import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  LossCollector,
  classifyTool,
  isNativeToolName,
  normalizeToolCall,
  normalizeToolKey,
  renderTool,
  shellQuote,
} from '../src/index.ts';

test('normalizeToolKey 与 shellQuote', () => {
  assert.equal(normalizeToolKey(' Exec_Command-V2 '), 'execcommandv2');
  assert.equal(shellQuote("it's/a path"), "'it'\\''s/a path'");
});

test('classifyTool：覆盖 9 种 CanonicalTool', () => {
  assert.deepEqual(classifyTool('Bash', { command: 'npm test', description: 'run tests', timeout: 5000 }), {
    kind: 'shell',
    command: 'npm test',
    description: 'run tests',
    timeoutMs: 5000,
  });
  assert.deepEqual(classifyTool('exec_command', { cmd: 'git status', workdir: '/repo' }), {
    kind: 'shell',
    command: 'git status',
    cwd: '/repo',
  });
  assert.deepEqual(classifyTool('shell', { command: ['bash', '-lc', 'ls -la'] }), {
    kind: 'shell',
    command: 'ls -la',
  });
  assert.deepEqual(classifyTool('Read', { file_path: 'src/a.ts', offset: 10, limit: 20 }), {
    kind: 'read',
    path: 'src/a.ts',
    offset: 10,
    limit: 20,
  });
  assert.deepEqual(classifyTool('Write', { file_path: 'new.txt', content: 'hello' }), {
    kind: 'write',
    path: 'new.txt',
    content: 'hello',
  });
  assert.deepEqual(classifyTool('Edit', { file_path: 'a.ts', old_string: 'old', new_string: 'new', replace_all: true }), {
    kind: 'edit',
    path: 'a.ts',
    oldText: 'old',
    newText: 'new',
    replaceAll: true,
  });
  assert.deepEqual(
    classifyTool('edit', { filePath: 'b.ts', oldString: 'x', newString: 'y' }),
    { kind: 'edit', path: 'b.ts', oldText: 'x', newText: 'y' },
  );
  assert.deepEqual(
    classifyTool('edit_file_v2', { relativeWorkspacePath: 'c.ts', contentsAfterEdit: 'full' }),
    { kind: 'write', path: 'c.ts', content: 'full' },
  );
  const patch = '*** Begin Patch\n*** Add File: a.txt\n+hi\n*** End Patch';
  assert.deepEqual(classifyTool('apply_patch', patch), { kind: 'patch', patch });
  assert.deepEqual(classifyTool('Grep', { pattern: 'TODO', path: 'src', glob: '*.ts', '-i': true, output_mode: 'files_with_matches' }), {
    kind: 'grep',
    pattern: 'TODO',
    path: 'src',
    glob: '*.ts',
    caseInsensitive: true,
    outputMode: 'files_with_matches',
  });
  assert.deepEqual(classifyTool('Glob', { pattern: '**/*.ts', path: 'packages' }), {
    kind: 'glob',
    pattern: '**/*.ts',
    path: 'packages',
  });
  assert.deepEqual(classifyTool('ls', {}), { kind: 'list', path: '.' });
  assert.deepEqual(classifyTool('read_directory', { path: 'packages' }), { kind: 'list', path: 'packages' });
  assert.deepEqual(classifyTool('update_plan', { plan: [{ step: 'step 1', status: 'in_progress' }, { step: 'step 2', status: 'done' }] }), {
    kind: 'todo',
    todos: [
      { content: 'step 1', status: 'in_progress' },
      { content: 'step 2', status: 'completed' },
    ],
  });
});

test('classifyTool：歧义名与缺必填字段返回 undefined', () => {
  assert.equal(classifyTool('search', { pattern: 'x' }), undefined);
  assert.equal(classifyTool('MultiEdit', { file_path: 'a.ts', edits: [] }), undefined);
  assert.equal(classifyTool('Bash', {}), undefined);
  assert.equal(classifyTool('Read', { offset: 1 }), undefined);
  assert.equal(classifyTool('Write', { file_path: 'a.ts' }), undefined);
  assert.equal(classifyTool('Edit', { file_path: 'a.ts', old_string: 'x' }), undefined);
  assert.equal(classifyTool('apply_patch', 'not a patch'), undefined);
});

test('renderTool：三个目标端快照与 codex edit apply_patch 精确断言', () => {
  const editTool = classifyTool('Edit', { file_path: 'src/app.ts', old_string: 'const a = 1;\nconst b = 2;', new_string: 'const a = 10;\nconst b = 20;' })!;
  assert.deepEqual(renderTool('claude-code', editTool), {
    name: 'Edit',
    input: { file_path: 'src/app.ts', old_string: 'const a = 1;\nconst b = 2;', new_string: 'const a = 10;\nconst b = 20;' },
  });
  assert.deepEqual(renderTool('opencode', editTool), {
    name: 'edit',
    input: { filePath: 'src/app.ts', oldString: 'const a = 1;\nconst b = 2;', newString: 'const a = 10;\nconst b = 20;' },
  });
  assert.deepEqual(renderTool('codex', editTool), {
    name: 'apply_patch',
    custom: true,
    input: '*** Begin Patch\n*** Update File: src/app.ts\n@@\n-const a = 1;\n-const b = 2;\n+const a = 10;\n+const b = 20;\n*** End Patch',
  });

  const readTool = classifyTool('Read', { file_path: "dir/it's.ts", offset: 10, limit: 5 })!;
  assert.deepEqual(renderTool('codex', readTool), {
    name: 'exec_command',
    input: { cmd: "sed -n '10,14p' 'dir/it'\\''s.ts'" },
  });
  assert.deepEqual(renderTool('opencode', readTool), {
    name: 'read',
    input: { filePath: "dir/it's.ts", offset: 10, limit: 5 },
  });

  const todoTool = classifyTool('update_plan', { plan: [{ step: 'do it', status: 'in_progress' }] })!;
  assert.deepEqual(renderTool('claude-code', todoTool), {
    name: 'TodoWrite',
    input: { todos: [{ content: 'do it', status: 'in_progress', activeForm: 'do it' }] },
  });
  assert.deepEqual(renderTool('opencode', todoTool), {
    name: 'todowrite',
    input: { todos: [{ id: 'todo-1', content: 'do it', status: 'in_progress', priority: 'medium' }] },
  });

  assert.deepEqual(renderTool('command-code', editTool), {
    name: 'edit_file',
    input: { file_path: 'src/app.ts', old_string: 'const a = 1;\nconst b = 2;', new_string: 'const a = 10;\nconst b = 20;' },
  });
  assert.deepEqual(renderTool('command-code', classifyTool('Bash', { command: 'pwd' })!), {
    name: 'shell_command',
    input: { command: 'pwd' },
  });
  assert.deepEqual(renderTool('command-code', classifyTool('ls', { path: 'src' })!), {
    name: 'read_directory',
    input: { path: 'src' },
  });
  assert.equal(renderTool('command-code', classifyTool('Glob', { pattern: '*.ts' })!), undefined);
  assert.deepEqual(renderTool('qoder', classifyTool('exec_command', { cmd: 'pwd' })!), {
    name: 'Bash',
    input: { command: 'pwd' },
  });
  assert.equal(isNativeToolName('qoder', 'Bash'), true);
  assert.deepEqual(renderTool('qoder-cn', classifyTool('exec_command', { cmd: 'pwd' })!), {
    name: 'Bash',
    input: { command: 'pwd' },
  });
  assert.equal(isNativeToolName('qoder-cn', 'Bash'), true);
  assert.equal(isNativeToolName('command-code', 'shell_command'), true);
});

test('normalizeToolCall：skipped / native / normalized / unmapped 四路径', () => {
  assert.deepEqual(
    normalizeToolCall({ target: 'claude-code', sourceAgent: 'codex', name: 'exec_command', input: { cmd: 'ls' }, enabled: false }),
    { name: 'exec_command', input: { cmd: 'ls' }, status: 'skipped' },
  );
  assert.deepEqual(
    normalizeToolCall({ target: 'claude-code', sourceAgent: 'claude-code', name: 'exec_command', input: { cmd: 'ls' } }),
    { name: 'exec_command', input: { cmd: 'ls' }, status: 'skipped' },
  );
  assert.equal(isNativeToolName('claude-code', 'Bash'), true);
  assert.deepEqual(
    normalizeToolCall({ target: 'claude-code', sourceAgent: 'dsh', name: 'Bash', input: { command: 'ls' } }),
    { name: 'Bash', input: { command: 'ls' }, status: 'native' },
  );
  assert.deepEqual(
    normalizeToolCall({ target: 'claude-code', sourceAgent: 'codex', name: 'exec_command', input: { cmd: 'ls' } }),
    { name: 'Bash', input: { command: 'ls' }, status: 'normalized' },
  );
  assert.deepEqual(
    normalizeToolCall({ target: 'claude-code', sourceAgent: 'codex', name: 'exec', input: 'console.log(1)' }),
    { name: 'exec', input: 'console.log(1)', status: 'unmapped' },
  );
});

test('classifyTool 与 renderTool：覆盖 Antigravity 8 种原生工具并归一到 claude-code / codex', () => {
  const sh = classifyTool('run_command', { CommandLine: 'npm test', Cwd: '/repo', WaitMsBeforeAsync: 5000, toolSummary: 'Run tests' })!;
  assert.deepEqual(sh, { kind: 'shell', command: 'npm test', cwd: '/repo', timeoutMs: 5000, description: 'Run tests' });
  assert.deepEqual(renderTool('claude-code', sh), { name: 'Bash', input: { command: 'npm test', timeout: 5000, description: 'Run tests' } });

  const rf = classifyTool('read_file', { Path: '/repo/a.ts', StartLine: 10, EndLine: 14 })!;
  assert.deepEqual(rf, { kind: 'read', path: '/repo/a.ts', offset: 10, limit: 5 });
  assert.deepEqual(renderTool('claude-code', rf), { name: 'Read', input: { file_path: '/repo/a.ts', offset: 10, limit: 5 } });

  const vf = classifyTool('view_file', { AbsolutePath: '/repo/b.ts', StartLine: 1, EndLine: 3 })!;
  assert.deepEqual(vf, { kind: 'read', path: '/repo/b.ts', offset: 1, limit: 3 });

  const wf = classifyTool('write_file', { Path: '/repo/c.ts', Content: 'export const x = 1;\n' })!;
  assert.deepEqual(wf, { kind: 'write', path: '/repo/c.ts', content: 'export const x = 1;\n' });
  assert.deepEqual(renderTool('claude-code', wf), { name: 'Write', input: { file_path: '/repo/c.ts', content: 'export const x = 1;\n' } });

  const wtf = classifyTool('write_to_file', { TargetFile: '/repo/d.ts', CodeContent: 'hi' })!;
  assert.deepEqual(wtf, { kind: 'write', path: '/repo/d.ts', content: 'hi' });

  const ef = classifyTool('edit_file', { Path: '/repo/a.ts', Target: 'old\nline', Replacement: 'new\nline' })!;
  assert.deepEqual(ef, { kind: 'edit', path: '/repo/a.ts', oldText: 'old\nline', newText: 'new\nline' });
  assert.equal(renderTool('codex', ef)?.name, 'apply_patch');

  const rfc = classifyTool('replace_file_content', { TargetFile: '/repo/a.ts', TargetContent: 'a', ReplacementContent: 'b' })!;
  assert.deepEqual(rfc, { kind: 'edit', path: '/repo/a.ts', oldText: 'a', newText: 'b' });

  const gs = classifyTool('grep_search', { Query: 'TODO', SearchPath: 'src', CaseInsensitive: true })!;
  assert.deepEqual(gs, { kind: 'grep', pattern: 'TODO', path: 'src', caseInsensitive: true });
  assert.deepEqual(renderTool('claude-code', gs), { name: 'Grep', input: { pattern: 'TODO', path: 'src', '-i': true } });

  const fb = classifyTool('find_by_name', { Pattern: '*.ts', SearchDirectory: 'packages' })!;
  assert.deepEqual(fb, { kind: 'glob', pattern: '*.ts', path: 'packages' });
  assert.deepEqual(renderTool('claude-code', fb), { name: 'Glob', input: { pattern: '*.ts', path: 'packages' } });

  const ld = classifyTool('list_dir', { DirectoryPath: 'packages/core' })!;
  assert.deepEqual(ld, { kind: 'list', path: 'packages/core' });

  const us = classifyTool('update_steps', { steps: [{ title: 'Step one', status: 'done' }, { title: 'Step two', status: 'in_progress' }] })!;
  assert.deepEqual(us, { kind: 'todo', todos: [{ content: 'Step one', status: 'completed' }, { content: 'Step two', status: 'in_progress' }] });
  assert.deepEqual(renderTool('claude-code', us), {
    name: 'TodoWrite',
    input: {
      todos: [
        { content: 'Step one', status: 'completed', activeForm: 'Step one' },
        { content: 'Step two', status: 'in_progress', activeForm: 'Step two' },
      ],
    },
  });
});

test('classifyTool：Windows cmd.exe / pwsh.exe 命令数组解析', () => {
  assert.deepEqual(
    classifyTool('Bash', { command: ['C:\\Windows\\System32\\cmd.exe', '/c', 'dir /b'] }),
    { kind: 'shell', command: 'dir /b' },
  );
  assert.deepEqual(
    classifyTool('Bash', { command: ['C:\\Program Files\\PowerShell\\7\\pwsh.exe', '-Command', 'Get-ChildItem'] }),
    { kind: 'shell', command: 'Get-ChildItem' },
  );
});

test('classifyTool 与 renderTool：覆盖 Step Code 工具与双向归一', () => {
  const stepEdit = classifyTool('edit', {
    path: 'src/app.ts',
    edits: [{ oldText: 'const a = 1;', newText: 'const a = 2;' }],
  })!;
  assert.deepEqual(stepEdit, { kind: 'edit', path: 'src/app.ts', oldText: 'const a = 1;', newText: 'const a = 2;' });
  assert.deepEqual(renderTool('claude-code', stepEdit), {
    name: 'Edit',
    input: { file_path: 'src/app.ts', old_string: 'const a = 1;', new_string: 'const a = 2;' },
  });

  // 多处 replacement 的 edit 暂不坍缩，保留 unmapped 语义
  assert.equal(
    classifyTool('edit', {
      path: 'src/app.ts',
      edits: [
        { oldText: 'a', newText: 'b' },
        { oldText: 'c', newText: 'd' },
      ],
    }),
    undefined,
  );

  const stepFind = classifyTool('find', { pattern: '**/*.ts', path: 'packages' })!;
  assert.deepEqual(stepFind, { kind: 'glob', pattern: '**/*.ts', path: 'packages' });
  assert.deepEqual(renderTool('step-code', stepFind), {
    name: 'find',
    input: { pattern: '**/*.ts', path: 'packages' },
  });

  const stepGrep = classifyTool('grep', { pattern: 'foo', path: 'src', ignoreCase: true })!;
  assert.deepEqual(stepGrep, { kind: 'grep', pattern: 'foo', path: 'src', caseInsensitive: true });
  assert.deepEqual(renderTool('step-code', stepGrep), {
    name: 'grep',
    input: { pattern: 'foo', path: 'src', ignoreCase: true },
  });

  const bashTool = classifyTool('Bash', { command: 'pnpm test', timeout: 5000 })!;
  assert.deepEqual(renderTool('step-code', bashTool), {
    name: 'bash',
    input: { command: 'pnpm test', timeout: 5 },
  });

  assert.equal(isNativeToolName('step-code', 'find'), true);
  assert.equal(isNativeToolName('step-code', 'edit'), true);

  const devinFind = classifyTool('find_file_by_name', { pattern: '*.ts', path: 'packages' })!;
  assert.deepEqual(devinFind, { kind: 'glob', pattern: '*.ts', path: 'packages' });
  assert.deepEqual(renderTool('devin', devinFind), {
    name: 'find_file_by_name',
    input: { pattern: '*.ts', path: 'packages' },
  });

  const devinGrep = classifyTool('grep', { pattern: 'foo', path: 'src', glob_pattern: '*.ts', case_insensitive: true })!;
  assert.deepEqual(devinGrep, { kind: 'grep', pattern: 'foo', path: 'src', glob: '*.ts', caseInsensitive: true });
  assert.deepEqual(renderTool('devin', devinGrep), {
    name: 'grep',
    input: { pattern: 'foo', path: 'src', glob_pattern: '*.ts', case_insensitive: true },
  });

  const devinExec = classifyTool('exec', { command: 'pnpm test', workdir: '/repo', timeout: 5000 })!;
  assert.deepEqual(devinExec, { kind: 'shell', command: 'pnpm test', cwd: '/repo', timeoutMs: 5000 });
  assert.deepEqual(renderTool('claude-code', devinExec), {
    name: 'Bash',
    input: { command: 'pnpm test', timeout: 5000 },
  });

  assert.deepEqual(renderTool('devin', bashTool), {
    name: 'exec',
    input: { command: 'pnpm test', timeout: 5000 },
  });
  assert.equal(isNativeToolName('devin', 'exec'), true);
  assert.equal(isNativeToolName('devin', 'find_file_by_name'), true);
});

test('classifyTool 与 renderTool：覆盖 Kimi Code 工具与双向归一', () => {
  const kimiRead = classifyTool('Read', { path: 'src/a.ts', line_offset: 10, n_lines: 25 })!;
  assert.deepEqual(kimiRead, { kind: 'read', path: 'src/a.ts', offset: 10, limit: 25 });
  assert.deepEqual(renderTool('claude-code', kimiRead), {
    name: 'Read',
    input: { file_path: 'src/a.ts', offset: 10, limit: 25 },
  });
  assert.deepEqual(renderTool('kimi-code', kimiRead), {
    name: 'Read',
    input: { path: 'src/a.ts', line_offset: 10, n_lines: 25 },
  });

  const claudeEdit = classifyTool('Edit', {
    file_path: 'src/app.ts',
    old_string: 'old',
    new_string: 'new',
    replace_all: true,
  })!;
  assert.deepEqual(renderTool('kimi-code', claudeEdit), {
    name: 'Edit',
    input: { path: 'src/app.ts', old_string: 'old', new_string: 'new', replace_all: true },
  });

  const todoTool = classifyTool('TodoList', {
    todos: [
      { title: '写测试', status: 'in_progress' },
      { title: '完成迁移', status: 'done' },
    ],
  })!;
  assert.deepEqual(todoTool, {
    kind: 'todo',
    todos: [
      { content: '写测试', status: 'in_progress' },
      { content: '完成迁移', status: 'completed' },
    ],
  });
  assert.deepEqual(renderTool('kimi-code', todoTool), {
    name: 'TodoList',
    input: {
      todos: [
        { title: '写测试', status: 'in_progress' },
        { title: '完成迁移', status: 'done' },
      ],
    },
  });

  const grepTool = classifyTool('Grep', { pattern: 'foo', output_mode: 'count_matches', '-i': true })!;
  assert.deepEqual(grepTool, { kind: 'grep', pattern: 'foo', caseInsensitive: true, outputMode: 'count' });
  assert.deepEqual(renderTool('kimi-code', grepTool), {
    name: 'Grep',
    input: { pattern: 'foo', output_mode: 'count_matches', '-i': true },
  });

  const bashTool = classifyTool('Bash', { command: 'npm test', cwd: '/repo', timeout: 5000 })!;
  assert.deepEqual(renderTool('kimi-code', bashTool), {
    name: 'Bash',
    input: { command: 'npm test', cwd: '/repo', timeout: 5 },
  });

  assert.equal(isNativeToolName('kimi-code', 'TodoList'), true);
  assert.equal(isNativeToolName('kimi-code', 'Read'), true);
  assert.deepEqual(
    normalizeToolCall({ target: 'kimi-code', sourceAgent: 'claude-code', name: 'Read', input: { file_path: 'a.ts', offset: 3 } }),
    { name: 'Read', input: { path: 'a.ts', line_offset: 3 }, status: 'normalized' },
  );
});

test('classifyTool 与 renderTool：覆盖 WorkBuddy 工具与 Claude 风格归一', () => {
  const execTool = classifyTool('exec_command', { cmd: 'git status' })!;
  assert.deepEqual(renderTool('workbuddy', execTool), {
    name: 'Bash',
    input: { command: 'git status' },
  });
  assert.equal(isNativeToolName('workbuddy', 'TaskCreate'), true);
  assert.equal(isNativeToolName('workbuddy', 'present_files'), true);
  assert.deepEqual(
    normalizeToolCall({ target: 'workbuddy', sourceAgent: 'codex', name: 'TaskCreate', input: { subject: 'init' } }),
    { name: 'TaskCreate', input: { subject: 'init' }, status: 'native' },
  );
  assert.deepEqual(
    normalizeToolCall({ target: 'workbuddy', sourceAgent: 'kimi-code', name: 'Read', input: { path: 'src/a.ts', line_offset: 2 } }),
    { name: 'Read', input: { file_path: 'src/a.ts', offset: 2 }, status: 'normalized' },
  );
});

test('H-10 & M-3 tools: 秒/毫秒超时往返、严格键集合校验防未知键透传与 argv 安全引号拼接', () => {
  // H-10: kimi-code 与 step-code 的 timeout 为秒，classifyTool 按 sourceAgent 转为毫秒
  const kimiShell = classifyTool('Bash', { command: 'npm test', timeout: 30 }, 'kimi-code');
  assert.deepEqual(kimiShell, { kind: 'shell', command: 'npm test', timeoutMs: 30_000 });

  const kimiToClaude = normalizeToolCall({
    target: 'claude-code',
    sourceAgent: 'kimi-code',
    name: 'Bash',
    input: { command: 'npm test', timeout: 30 },
  });
  assert.deepEqual(kimiToClaude, {
    name: 'Bash',
    input: { command: 'npm test', timeout: 30_000 },
    status: 'normalized',
  });

  const kimiToStep = normalizeToolCall({
    target: 'step-code',
    sourceAgent: 'kimi-code',
    name: 'Bash',
    input: { command: 'npm test', timeout: 30 },
  });
  assert.deepEqual(kimiToStep, {
    name: 'bash',
    input: { command: 'npm test', timeout: 30 },
    status: 'normalized',
  });

  const stepToClaude = normalizeToolCall({
    target: 'claude-code',
    sourceAgent: 'step-code',
    name: 'bash',
    input: { command: 'pnpm test', timeout: 45 },
  });
  assert.deepEqual(stepToClaude, {
    name: 'Bash',
    input: { command: 'pnpm test', timeout: 45_000 },
    status: 'normalized',
  });

  // 往返：claude-code 30000ms -> kimi-code 30s -> claude-code 30000ms
  const claudeToKimi = normalizeToolCall({
    target: 'kimi-code',
    sourceAgent: 'claude-code',
    name: 'Bash',
    input: { command: 'npm test', timeout: 30_000 },
  });
  assert.deepEqual(claudeToKimi, {
    name: 'Bash',
    input: { command: 'npm test', timeout: 30 },
    status: 'normalized',
  });
  const backToClaude = normalizeToolCall({
    target: 'claude-code',
    sourceAgent: 'kimi-code',
    name: claudeToKimi.name,
    input: claudeToKimi.input,
  });
  assert.deepEqual(backToClaude, {
    name: 'Bash',
    input: { command: 'npm test', timeout: 30_000 },
    status: 'normalized',
  });

  // M-3: renderedInputMatchesRaw 严格比对键集合，未知源参数与目标不支持参数不得静默透传为 native
  const losses = new LossCollector();
  const stripped = normalizeToolCall({
    target: 'claude-code',
    sourceAgent: 'kimi-code',
    name: 'Bash',
    input: {
      command: 'ls',
      cwd: '/repo',
      dangerouslyDisableSandbox: true,
      run_in_background: true,
    },
    losses,
  });
  assert.equal(stripped.status, 'normalized');
  assert.deepEqual(stripped.input, { command: 'ls' });
  assert.deepEqual(stripped.droppedFields, ['cwd', 'dangerouslyDisableSandbox', 'run_in_background']);
  assert.equal(losses.entries_().length, 1);
  assert.equal(losses.entries_()[0]!.code, 'tool.fields-dropped');
  assert.equal(losses.entries_()[0]!.severity, 'warning');

  // M-3: argv 数组拼接保留含空格/元字符参数的引号
  assert.deepEqual(classifyTool('shell', { command: ['echo', 'hello world'] }), {
    kind: 'shell',
    command: "echo 'hello world'",
  });
  assert.deepEqual(classifyTool('shell', { command: ['rg', '-n', "it's $HOME; rm", 'src/a.ts'] }), {
    kind: 'shell',
    command: "rg -n 'it'\\''s $HOME; rm' src/a.ts",
  });
  assert.deepEqual(classifyTool('shell', { command: ['ls', '-la'] }), {
    kind: 'shell',
    command: 'ls -la',
  });
});
