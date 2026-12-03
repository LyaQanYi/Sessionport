import type { AdapterWriteOptions, AdapterWriteOutcome, AgentAdapter } from '@sessionport/core';

import { readWorkBuddySession } from './read.ts';
import { appendWorkBuddyDelta, countWorkBuddyTarget, writeWorkBuddySession } from './write.ts';

export const workbuddyAdapter: AgentAdapter = {
  id: 'workbuddy',
  displayName: 'WorkBuddy',
  sourcePrefixes: ['workbuddy', 'wb'],
  read(input: string) {
    return readWorkBuddySession(input);
  },
  async write(bundle, opts: AdapterWriteOptions): Promise<AdapterWriteOutcome> {
    const report = await writeWorkBuddySession(bundle, {
      ...(opts as object),
      sessionId: typeof opts.id === 'string' ? opts.id : undefined,
      dryRun: opts.dryRun === true,
    });
    return {
      target: 'workbuddy',
      targetId: report.sessionId,
      paths: report.paths,
      unit: 'rows',
      units: report.totalLines,
      report: report as unknown as AdapterWriteOutcome['report'],
    };
  },
  async appendDelta(targetPath, deltaBundle, opts: AdapterWriteOptions): Promise<AdapterWriteOutcome> {
    const report = await appendWorkBuddyDelta(targetPath, deltaBundle, {
      ...(opts as object),
      sessionId: typeof opts.id === 'string' ? opts.id : undefined,
      dryRun: opts.dryRun === true,
    });
    return {
      target: 'workbuddy',
      targetId: report.sessionId,
      paths: report.paths,
      unit: 'rows',
      units: report.totalLines,
      report: report as unknown as AdapterWriteOutcome['report'],
    };
  },
  countTarget(outcome) {
    return countWorkBuddyTarget(outcome);
  },
};
