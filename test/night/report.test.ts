import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { TestStats } from '../../src/night/classify.js';
import type { LedgerEntry } from '../../src/night/ledger.js';
import { renderReport } from '../../src/night/report.js';

const FILE = 'test/flaky-shared-state.test.js';
const TEST: TestStats = { id: `${FILE} > counts visits`, file: FILE, name: 'counts visits', runs: 13, fails: 4, failRate: 4 / 13, kind: 'flaky' };

function entry(fixKey: string, state: LedgerEntry['state'], data: Record<string, unknown>): LedgerEntry {
  return { ts: '2026-12-21T00:00:00.000Z', fixKey, state, data };
}

test('renderReport: a verified fix is shown even when a later attempt for the same file was skipped', () => {
  const ledger: LedgerEntry[] = [
    entry('k-shared', 'planned', { file: FILE, category: 'shared-state', source: 'heuristic' }),
    entry('k-shared', 'applied', { file: FILE, category: 'shared-state', branch: 'nightshift/n/flaky-shared-state-shared-state' }),
    entry('k-shared', 'verified', { file: FILE, branch: 'nightshift/n/flaky-shared-state-shared-state', fails: 0 }),
    entry('k-bug', 'planned', { file: FILE, category: 'real-bug', source: 'model' }),
    entry('k-bug', 'skipped', { file: FILE, category: 'real-bug', reason: 'categorised as a real bug' }),
  ];
  const report = renderReport({ title: 'Morning report', cycles: ['c1', 'c13'], tests: [TEST], ledger, infraErrors: [] });
  const row = report.split('\n').find((line) => line.startsWith(`| ${TEST.id}`));
  assert.equal(
    row,
    `| ${TEST.id} | 31% (4/13) | shared-state | heuristic | nightshift/n/flaky-shared-state-shared-state | verified; also tried: real-bug (skipped) |`,
  );
});

test('renderReport: with no verified fix the latest attempt is shown', () => {
  const ledger: LedgerEntry[] = [
    entry('k-shared', 'planned', { file: FILE, category: 'shared-state', source: 'heuristic' }),
    entry('k-bug', 'skipped', { file: FILE, category: 'real-bug', source: 'model' }),
  ];
  const report = renderReport({ title: 'Morning report', cycles: ['c1'], tests: [TEST], ledger, infraErrors: [] });
  assert.ok(report.includes('| real-bug | model | - | skipped |'), report);
});
