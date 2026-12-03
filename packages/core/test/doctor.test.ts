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
          ? { code: 0, stdout: 'codex-cli 0.172.0\n', stderr: '' }
          : { code: 1, stdout: '', stderr: '' },
    }),
  );
  assert.equal(codex.dataDirExists, true);
  assert.equal(codex.installedVersion, '0.172.0');
  assert.equal(codex.status, 'newer');
  assert.match(codex.warning ?? '', /0\.167\.0.*0\.172\.0/);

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
});

test('runDoctor 与 formatDoctorMarkdownReport：覆盖全部已登记 harness 且不泄露家目录或会话路径', () => {
  const report = runDoctor({
    sessionportVersion: '0.1.15',
    deps: mockDeps({
      exists: (p) => p === '/Users/alice/.codex' || p === '/Users/alice/.npm-global/bin/codex',
      exec: (cmd) =>
        cmd.endsWith('/codex')
          ? { code: 0, stdout: 'codex-cli 0.172.0', stderr: '' }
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
  assert.match(md, /\| codex \| present \| 0\.172\.0 \| 0\.167\.0 \(2026-11-09\) \| newer \(unverified\) \|/);
  assert.ok(!md.includes('/Users/alice'), '诊断报告不得包含用户家目录路径');
  assert.ok(formatDriftWarning(report.entries.find((e) => e.agent === 'codex')!) !== undefined);
});
