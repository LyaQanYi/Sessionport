import { readFileSync } from 'node:fs';

import type { AdapterWriteOptions, AdapterWriteOutcome, AgentAdapter } from '@sessionport/core';

import { readQoderSession } from './read.ts';
import type { QoderVariant } from './wire.ts';
import { qoderDisplayName } from './wire.ts';
import { writeQoderSession } from './write.ts';

function makeQoderAdapter(variant: QoderVariant): AgentAdapter {
  return {
    id: variant,
    displayName: qoderDisplayName(variant),
    sourcePrefixes: variant === 'qoder-cn' ? ['qoder-cn', 'qodercn'] : ['qoder'],
    read(input: string) {
      return readQoderSession(input, { variant });
    },
    async write(bundle, opts: AdapterWriteOptions): Promise<AdapterWriteOutcome> {
      const sessionId = typeof opts.id === 'string' ? opts.id : undefined;
      const report = await writeQoderSession(bundle, {
        ...(opts as object),
        variant,
        sessionId,
        dryRun: opts.dryRun === true,
      });
      return {
        target: variant,
        targetId: report.sessionId,
        paths: [report.path],
        unit: 'rows',
        units: report.rows.length,
        report: report as unknown as AdapterWriteOutcome['report'],
      };
    },
    async countTarget(outcome) {
      try {
        const text = readFileSync(outcome.paths[0]!, 'utf8');
        return { exists: true, units: text.split('\n').filter((line) => line.trim().length > 0).length };
      } catch {
        return { exists: false, units: 0 };
      }
    },
  };
}

export const qoderAdapter: AgentAdapter = makeQoderAdapter('qoder');
export const qoderCnAdapter: AgentAdapter = makeQoderAdapter('qoder-cn');
