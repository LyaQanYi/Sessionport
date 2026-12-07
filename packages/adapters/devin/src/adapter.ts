import type { AdapterWriteOptions, AdapterWriteOutcome, AgentAdapter } from '@sessionport/core';

import { readDevinSession } from './read.ts';
import { countDevinTarget } from './verify.ts';
import { appendDevinDelta, writeDevinSession } from './write.ts';

export const devinAdapter: AgentAdapter = {
  id: 'devin',
  displayName: 'Devin',
  sourcePrefixes: ['devin', 'devin-cli', 'devin-desktop'],
  read(input: string) {
    return readDevinSession(input);
  },
  async write(bundle, opts: AdapterWriteOptions): Promise<AdapterWriteOutcome> {
    const id = typeof opts.id === 'string' ? opts.id : undefined;
    const report = await writeDevinSession(bundle, {
      ...(opts as object),
      id,
      dryRun: opts.dryRun === true,
    });
    return {
      target: 'devin',
      targetId: report.sessionId,
      paths: report.paths,
      unit: 'rows',
      units: report.nodeCount,
      report: report as unknown as AdapterWriteOutcome['report'],
    };
  },
  async appendDelta(targetPath, deltaBundle, opts: AdapterWriteOptions): Promise<AdapterWriteOutcome> {
    const report = await appendDevinDelta(targetPath, deltaBundle, {
      ...(opts as object),
      dryRun: opts.dryRun === true,
    });
    return {
      target: 'devin',
      targetId: report.sessionId,
      paths: report.paths,
      unit: 'rows',
      units: report.totalNodes,
      report: report as unknown as AdapterWriteOutcome['report'],
    };
  },
  async countTarget(outcome, opts) {
    const dbOrHome = outcome.paths[0] ?? (typeof opts.home === 'string' ? opts.home : undefined);
    return countDevinTarget(outcome.targetId, dbOrHome);
  },
};
