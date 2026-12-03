import type { AdapterWriteOptions, AdapterWriteOutcome, AgentAdapter } from '@sessionport/core';

import { readStepCodeSession } from './read.ts';
import { countStepCodeTarget } from './verify.ts';
import { appendStepCodeDelta, writeStepCodeSession } from './write.ts';

export const stepCodeAdapter: AgentAdapter = {
  id: 'step-code',
  displayName: 'Step Code',
  sourcePrefixes: ['step-code', 'stepcode', 'step'],
  read(input: string) {
    return readStepCodeSession(input);
  },
  async write(bundle, opts: AdapterWriteOptions): Promise<AdapterWriteOutcome> {
    const id = typeof opts.id === 'string' ? opts.id : undefined;
    const report = await writeStepCodeSession(bundle, {
      ...(opts as object),
      id,
      dryRun: opts.dryRun === true,
    });
    return {
      target: 'step-code',
      targetId: report.sessionId,
      paths: report.paths,
      unit: 'rows',
      units: report.rows.length + 1,
      report: report as unknown as AdapterWriteOutcome['report'],
    };
  },
  async appendDelta(targetPath, deltaBundle, opts: AdapterWriteOptions): Promise<AdapterWriteOutcome> {
    const report = await appendStepCodeDelta(targetPath, deltaBundle, {
      ...(opts as object),
      dryRun: opts.dryRun === true,
    });
    return {
      target: 'step-code',
      targetId: report.sessionId,
      paths: [targetPath],
      unit: 'rows',
      units: report.totalLines,
      report: report as unknown as AdapterWriteOutcome['report'],
    };
  },
  async countTarget(outcome) {
    return countStepCodeTarget(outcome.paths[0]!);
  },
};
