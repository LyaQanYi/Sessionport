import type { AdapterWriteOptions, AdapterWriteOutcome, AgentAdapter } from '@sessionport/core';

import { readKimiBundle } from './read.ts';
import { countKimiTarget } from './verify.ts';
import { appendKimiDelta, writeKimiSession } from './write.ts';

export const kimiCodeAdapter: AgentAdapter = {
  id: 'kimi-code',
  displayName: 'Kimi Code',
  sourcePrefixes: ['kimi'],
  read(input: string) {
    return readKimiBundle(input);
  },
  async write(bundle, opts: AdapterWriteOptions): Promise<AdapterWriteOutcome> {
    const report = await writeKimiSession(bundle, {
      ...(opts as object),
      sessionId: typeof opts.id === 'string' ? opts.id : undefined,
      dryRun: opts.dryRun === true,
    });
    return {
      target: 'kimi-code',
      targetId: report.sessionId,
      paths: report.paths,
      unit: 'events',
      units: report.totalWireLines,
      report: report as unknown as AdapterWriteOutcome['report'],
    };
  },
  async appendDelta(targetPath, deltaBundle, opts: AdapterWriteOptions): Promise<AdapterWriteOutcome> {
    const report = await appendKimiDelta(targetPath, deltaBundle, {
      ...(opts as object),
      sessionId: typeof opts.id === 'string' ? opts.id : undefined,
      dryRun: opts.dryRun === true,
    });
    return {
      target: 'kimi-code',
      targetId: report.sessionId,
      paths: report.paths,
      unit: 'events',
      units: report.totalWireLines,
      report: report as unknown as AdapterWriteOutcome['report'],
    };
  },
  countTarget(outcome, opts) {
    return countKimiTarget(outcome, opts);
  },
};
