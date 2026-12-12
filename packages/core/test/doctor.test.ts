import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  HARNESS_BASELINES,
  classifyVersionDrift,
  compareVersions,
  extractVersionString,
  formatDoctorMarkdownReport,
  formatDriftWarning,
  probeHarnessVersion,
  runDoctor,
  type DoctorProbeDeps,
} from '../src/doctor.ts';
import { SESSION_AGENTS } from '../src/sessions.ts';

function mockDeps(overrides: Partial<DoctorProbeDeps> = {}): Partial<DoctorProbeDeps> {
  return {
    platform: 'darwin',
    homeDir: '/Users/alice',
    env: {},
    exists: () => false,
    readText: () => undefined,
    exec: () => ({ code: 1, stdout: '', stderr: '' }),
    ...overrides,
  };
}

test('extractVersionString 与 compareVersions：覆盖各 harness 输出格式与 prerelease', () => {
  assert.equal(extractVersionString('2.1.332 (Claude Code)'), '2.1.332');
  assert.equal(extractVersionString('codex-cli 0.172.0'), '0.172.0');
  assert.equal(extractVersionString('WARNING: something\n0.2.2-rc.5\n'), '0.2.2-rc.5');
  assert.equal(extractVersionString('v1.1.75-hotfix.1'), '1.1.75-hotfix.1');
  assert.equal(extractVersionString('no version here'), undefined);

  assert.equal(compareVersions('2.1.312', '2.1.312'), 0);
  assert.equal(compareVersions('2.1.332', '2.1.312'), 1);
  assert.equal(compareVersions('2.1.300', '2.1.312'), -1);
  assert.equal(compareVersions('0.2.2-rc.5', '0.2.2-rc.1'), 1);
  assert.equal(compareVersions('0.2.2', '0.2.2-rc.1'), 1);
  assert.equal(compareVersions('1.1.75-hotfix.2', '1.1.75-hotfix.1'), 1);
  assert.equal(compareVersions('bad', '1.0.0'), undefined);
});

test('classifyVersionDrift：覆盖 not-installed / unknown / match / newer / older', () => {
  assert.equal(classifyVersionDrift(undefined, '0.167.0', false), 'not-installed');
  assert.equal(classifyVersionDrift(undefined, '0.167.0', true), 'unknown');
  assert.equal(classifyVersionDrift('7.37095.0', undefined, true), 'unknown');
  assert.equal(classifyVersionDrift('0.167.0', '0.167.0', true), 'match');
  assert.equal(classifyVersionDrift('0.172.0', '0.167.0', true), 'newer');
  assert.equal(classifyVersionDrift('0.163.0', '0.167.0', true), 'older');
});

test('probeHarnessVersion：覆盖 macOS Info.plist、CLI 输出、Windows app package.json 与缺失处理', () => {
  const codex = probeHarnessVersion(
    'codex',
    mockDeps({
      exists: (p) => p === '/Users/alice/.codex' || p === '/Users/alice/.npm-global/bin/codex',
      exec: (cmd) =>
        cmd.endsWith('/codex')
          ? { code: 0, stdout: 'codex-cli 0.176.0\n', stderr: '' }
          : { code: 1, stdout: '', stderr: '' },
    }),
  );
  assert.equal(codex.dataDirExists, true);
  assert.equal(codex.installedVersion, '0.176.0');
  assert.equal(codex.status, 'newer');
  assert.match(codex.warning ?? '', /0\.174\.0.*0\.176\.0/);

  const cursorPlist = '/Applications/Cursor.app/Contents/Info.plist';
  const cursor = probeHarnessVersion(
    'cursor',
    mockDeps({
      exists: (p) => p === '/Users/alice/Library/Application Support/Cursor' || p === cursorPlist,
      readText: (p) =>
        p === cursorPlist
          ? '<plist><dict><key>CFBundleShortVersionString</key><string>3.27.22</string></dict></plist>'
          : undefined,
    }),
  );
  assert.equal(cursor.installedVersion, '3.27.22');
  assert.equal(cursor.status, 'match');
  assert.equal(cursor.warning, undefined);

  const winCursorPkg = 'C:\\Users\\alice\\AppData\\Local\\Programs\\cursor\\resources\\app\\package.json';
  const winCursor = probeHarnessVersion(
    'cursor',
    mockDeps({
      platform: 'win32',
      homeDir: 'C:\\Users\\alice',
      env: {
        APPDATA: 'C:\\Users\\alice\\AppData\\Roaming',
        LOCALAPPDATA: 'C:\\Users\\alice\\AppData\\Local',
      },
      exists: (p) => p === 'C:\\Users\\alice\\AppData\\Roaming\\Cursor' || p === winCursorPkg,
      readText: (p) => (p === winCursorPkg ? JSON.stringify({ version: '3.32.10' }) : undefined),
    }),
  );
  assert.equal(winCursor.installedVersion, '3.32.10');
  assert.equal(winCursor.status, 'newer');

  const missing = probeHarnessVersion('opencode', mockDeps());
  assert.equal(missing.status, 'not-installed');
  assert.equal(missing.installedVersion, undefined);

  const stepPlist = '/Applications/StepCode.app/Contents/Info.plist';
  const stepCode = probeHarnessVersion(
    'step-code',
    mockDeps({
      exists: (p) => p === '/Users/alice/.stepcode' || p === stepPlist,
      readText: (p) =>
        p === stepPlist
          ? '<plist><dict><key>CFBundleShortVersionString</key><string>1.0.0</string></dict></plist>'
          : undefined,
    }),
  );
  assert.equal(stepCode.dataDirExists, true);
  assert.equal(stepCode.installedVersion, '1.0.0');
  assert.equal(stepCode.status, 'match');

  // 国际版 qoder：CLI 版本（1.1.103）应优先于 Electron App 壳版本（0.6.1）
  const qoderAppPlist = '/Applications/Qoder.app/Contents/Info.plist';
  const qoderIntl = probeHarnessVersion(
    'qoder',
    mockDeps({
      exists: (p) => p === '/Users/alice/.qoder' || p === '/Users/alice/.qoder/entry/qoder' || p === qoderAppPlist,
      readText: (p) =>
        p === qoderAppPlist
          ? '<plist><dict><key>CFBundleShortVersionString</key><string>0.6.1</string></dict></plist>'
          : undefined,
      exec: (cmd) =>
        cmd === '/Users/alice/.qoder/entry/qoder'
          ? { code: 0, stdout: '1.1.103', stderr: '' }
          : { code: 1, stdout: '', stderr: '' },
    }),
  );
  assert.equal(qoderIntl.dataDir, '/Users/alice/.qoder');
  assert.equal(qoderIntl.dataDirExists, true);
  assert.equal(qoderIntl.installedVersion, '1.1.103');
  assert.equal(qoderIntl.status, 'match');

  const qoderCnPlist = '/Applications/Qoder CN.app/Contents/Info.plist';
  const qoderCn = probeHarnessVersion(
    'qoder-cn',
    mockDeps({
      exists: (p) => p === '/Users/alice/.qoder-cn' || p === qoderCnPlist,
      readText: (p) =>
        p === qoderCnPlist
          ? '<plist><dict><key>CFBundleShortVersionString</key><string>1.1.75-hotfix.1</string></dict></plist>'
          : undefined,
    }),
  );
  assert.equal(qoderCn.dataDir, '/Users/alice/.qoder-cn');
  assert.equal(qoderCn.dataDirExists, true);
  assert.equal(qoderCn.installedVersion, '1.1.75-hotfix.1');
  assert.equal(qoderCn.status, 'match');

  const devinBin = '/Applications/Devin.app/Contents/Resources/app/extensions/windsurf/devin/bin/devin';
  const devinMac = probeHarnessVersion(
    'devin',
    mockDeps({
      exists: (p) => p === '/Users/alice/.local/share/devin/cli' || p === devinBin,
      exec: (cmd) => (cmd === devinBin ? { code: 0, stdout: 'devin 3000.15.14 (cfa79668e1a5)', stderr: '' } : { code: 1, stdout: '', stderr: '' }),
    }),
  );
  assert.equal(devinMac.dataDir, '/Users/alice/.local/share/devin/cli');
  assert.equal(devinMac.dataDirExists, true);
  assert.equal(devinMac.installedVersion, '3000.15.14');
  assert.equal(devinMac.status, 'match');

  const devinWinDir = 'C:\\Users\\alice\\AppData\\Roaming\\devin\\cli';
  const devinWin = probeHarnessVersion(
    'devin',
    mockDeps({
      platform: 'win32',
      homeDir: 'C:\\Users\\alice',
      env: { APPDATA: 'C:\\Users\\alice\\AppData\\Roaming' },
      exists: (p) => p === devinWinDir,
    }),
  );
  assert.equal(devinWin.dataDir, devinWinDir);
  assert.equal(devinWin.dataDirExists, true);
});

test('runDoctor 与 formatDoctorMarkdownReport：覆盖全部已登记 harness 且不泄露家目录或会话路径', () => {
  const report = runDoctor({
    sessionportVersion: '0.1.15',
    deps: mockDeps({
      exists: (p) => p === '/Users/alice/.codex' || p === '/Users/alice/.npm-global/bin/codex',
      exec: (cmd) =>
        cmd.endsWith('/codex')
          ? { code: 0, stdout: 'codex-cli 0.176.0', stderr: '' }
          : { code: 1, stdout: '', stderr: '' },
    }),
  });

  assert.equal(report.entries.length, SESSION_AGENTS.length);
  for (const agent of SESSION_AGENTS) {
    assert.ok(HARNESS_BASELINES[agent] !== undefined);
    assert.ok(report.entries.some((e) => e.agent === agent));
  }
  assert.equal(report.warnings.length, 1);

  const md = formatDoctorMarkdownReport(report);
  assert.match(md, /Sessionport: 0\.1\.15/);
  assert.match(md, /\| codex \| present \| 0\.176\.0 \| 0\.174\.0 \(2026-12-07\) \| newer \(unverified\) \|/);
  assert.ok(!md.includes('/Users/alice'), '诊断报告不得包含用户家目录路径');
  assert.ok(formatDriftWarning(report.entries.find((e) => e.agent === 'codex')!) !== undefined);
});

test('H-17 doctor: mock win32 不泄露宿主家目录、Devin Desktop 双轨基线、以及 Windows .cmd EINVAL 安全回退', async () => {
  const { defaultDataDirForAgent, execVersionProbe, parseWindowsCmdJsTarget } = await import('../src/doctor.ts');

  // 1. mock win32 + ~/x 环境变量必须按注入的 win32 homeDir 解析，绝不泄露 Linux 宿主路径
  const winDeps = {
    platform: 'win32' as const,
    homeDir: 'C:\\Users\\alice',
    env: {
      KIMI_HOME: '~/x',
      CLAUDE_CONFIG_DIR: '~\\claude-cfg',
      CHISEL_SESSION_DB: '~/devin-data/sessions.db',
    },
    exists: () => false,
  };
  assert.equal(defaultDataDirForAgent('kimi-code', winDeps), 'C:\\Users\\alice\\x');
  assert.equal(defaultDataDirForAgent('claude-code', winDeps), 'C:\\Users\\alice\\claude-cfg');
  assert.equal(defaultDataDirForAgent('devin', winDeps), 'C:\\Users\\alice\\devin-data');

  // 2. Devin Desktop 3.15.14 双轨基线应判定 match 而非 older；3.16.0 -> newer；3.14.0 -> older
  const devinPlist = '/Applications/Devin.app/Contents/Info.plist';
  const devinDesktopMatch = probeHarnessVersion(
    'devin',
    mockDeps({
      exists: (p) => p === '/Users/alice/.local/share/devin/cli' || p === devinPlist,
      readText: (p) =>
        p === devinPlist
          ? '<plist><dict><key>CFBundleShortVersionString</key><string>3.15.14</string></dict></plist>'
          : undefined,
    }),
  );
  assert.equal(devinDesktopMatch.installedVersion, '3.15.14');
  assert.equal(devinDesktopMatch.verifiedVersion, '3.15.14');
  assert.equal(devinDesktopMatch.status, 'match');
  assert.equal(devinDesktopMatch.warning, undefined);

  const devinDesktopNewer = probeHarnessVersion(
    'devin',
    mockDeps({
      exists: (p) => p === '/Users/alice/.local/share/devin/cli' || p === devinPlist,
      readText: (p) =>
        p === devinPlist
          ? '<plist><dict><key>CFBundleShortVersionString</key><string>3.16.0</string></dict></plist>'
          : undefined,
    }),
  );
  assert.equal(devinDesktopNewer.status, 'newer');

  const devinWinPkg = 'C:\\Users\\alice\\AppData\\Local\\Programs\\Devin\\resources\\app\\package.json';
  const devinWinOlder = probeHarnessVersion(
    'devin',
    mockDeps({
      platform: 'win32',
      homeDir: 'C:\\Users\\alice',
      env: { APPDATA: 'C:\\Users\\alice\\AppData\\Roaming', LOCALAPPDATA: 'C:\\Users\\alice\\AppData\\Local' },
      exists: (p) => p === 'C:\\Users\\alice\\AppData\\Roaming\\devin\\cli' || p === devinWinPkg,
      readText: (p) => (p === devinWinPkg ? JSON.stringify({ version: '3.14.0' }) : undefined),
    }),
  );
  assert.equal(devinWinOlder.status, 'older');

  // 3. parseWindowsCmdJsTarget 解析 npm .cmd 包装目标 JS 入口
  const npmShim = `@ECHO off\r\n"%_prog%"  "%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n`;
  assert.equal(
    parseWindowsCmdJsTarget(npmShim, 'C:\\Users\\alice\\AppData\\Roaming\\npm\\codex.cmd'),
    'C:\\Users\\alice\\AppData\\Roaming\\npm\\node_modules\\@openai\\codex\\bin\\codex.js',
  );

  // 4. execVersionProbe 遇 Node 24 Windows .cmd EINVAL 时优先以 process.execPath (shell: false) 执行解析出的 JS 入口
  const calls: Array<{ cmd: string; args: readonly string[]; shell?: unknown }> = [];
  const fakeEinval = Object.assign(new Error('spawnSync EINVAL'), { code: 'EINVAL' });
  const jsProbe = execVersionProbe('C:\\Users\\alice\\AppData\\Roaming\\npm\\codex.cmd', ['--version'], {
    execPath: 'C:\\Program Files\\nodejs\\node.exe',
    readText: () => npmShim,
    exists: (p) => p === 'C:\\Users\\alice\\AppData\\Roaming\\npm\\node_modules\\@openai\\codex\\bin\\codex.js',
    spawn: ((cmd: string, args: readonly string[], opts: { shell?: unknown }) => {
      calls.push({ cmd, args, shell: opts?.shell });
      if (calls.length === 1) {
        return { status: null, stdout: '', stderr: '', error: fakeEinval };
      }
      return { status: 0, stdout: 'codex-cli 0.174.0\n', stderr: '' };
    }) as never,
  });
  assert.equal(jsProbe.code, 0);
  assert.match(jsProbe.stdout, /0\.174\.0/);
  assert.equal(calls.length, 2);
  assert.equal(calls[1]!.cmd, 'C:\\Program Files\\nodejs\\node.exe');
  assert.equal(calls[1]!.shell, false);

  // 5. 非 Node .cmd 批处理且参数为固定 '--version' 时，无元字符路径回退 cmd.exe /d /s /c，含元字符路径拒绝
  const fallbackCalls: Array<{ cmd: string; args: readonly string[] }> = [];
  const nonNodeProbe = execVersionProbe('C:\\Users\\alice\\.qoder\\entry\\qoder.cmd', ['--version'], {
    readText: () => '@echo off\r\n"%~dp0qoder.exe" %*\r\n',
    exists: () => false,
    env: { ComSpec: 'C:\\Windows\\System32\\cmd.exe' },
    spawn: ((cmd: string, args: readonly string[]) => {
      fallbackCalls.push({ cmd, args });
      if (fallbackCalls.length === 1) {
        return { status: null, stdout: '', stderr: '', error: fakeEinval };
      }
      return { status: 0, stdout: '1.1.103\n', stderr: '' };
    }) as never,
  });
  assert.equal(nonNodeProbe.code, 0);
  assert.equal(nonNodeProbe.stdout.trim(), '1.1.103');
  assert.equal(fallbackCalls[1]!.cmd, 'C:\\Windows\\System32\\cmd.exe');

  const injectedCalls: number[] = [];
  const rejected = execVersionProbe('C:\\evil&calc.cmd', ['--version'], {
    readText: () => undefined,
    exists: () => false,
    spawn: (() => {
      injectedCalls.push(1);
      return { status: null, stdout: '', stderr: '', error: fakeEinval };
    }) as never,
  });
  assert.equal(rejected.code, -1);
  assert.equal(injectedCalls.length, 1, '含 shell 元字符的 .cmd 路径不得触发 cmd.exe 回退');
});
