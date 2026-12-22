import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { TestStats } from '../../src/night/classify.js';
import type { LedgerEntry } from '../../src/night/ledger.js';
import { completeBrief, flakyFilesOf, renderReport } from '../../src/night/report.js';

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

const FLAKY_FILES = ['test/flaky-random.test.js', 'test/flaky-shared-state.test.js', 'test/flaky-timing.test.js'];
const MISSES_TIMING = 'test/flaky-random.test.js is flaky at 32%. test/flaky-shared-state.test.js is flaky at 38%.';

test('completeBrief: a brief naming every flaky file is returned unchanged', () => {
  const brief = `${MISSES_TIMING} test/flaky-timing.test.js is flaky at 38%.`;
  assert.equal(completeBrief(brief, FLAKY_FILES), brief);
});

test('completeBrief: one missing file adds exactly one line naming only that file', () => {
  const completed = completeBrief(MISSES_TIMING, FLAKY_FILES);
  assert.equal(completed, `${MISSES_TIMING}\nAlso flaky (missed by the reporter-agent, added by the check): test/flaky-timing.test.js.`);
  assert.equal(completed.split('\n').length, MISSES_TIMING.split('\n').length + 1);
});

test('completeBrief: missing files are listed in a stable order', () => {
  const completed = completeBrief('Nothing named.', ['test/b.test.js', 'test/a.test.js', 'test/b.test.js']);
  assert.ok(completed.endsWith('added by the check): test/a.test.js, test/b.test.js.'), completed);
});

test('completeBrief: with no flaky tests the brief is unchanged', () => {
  assert.equal(completeBrief(MISSES_TIMING, []), MISSES_TIMING);
});

test('flakyFilesOf: flaky files once each, sorted; stable and broken tests left out', () => {
  const other: TestStats = { ...TEST, id: 'test/a.test.js > x', file: 'test/a.test.js', kind: 'flaky' };
  const stable: TestStats = { ...TEST, id: 'test/s.test.js > y', file: 'test/s.test.js', kind: 'stable' };
  assert.deepEqual(flakyFilesOf([TEST, stable, other, { ...TEST, id: `${FILE} > again` }]), ['test/a.test.js', FILE]);
});

test('renderReport: with no verified fix the latest attempt is shown', () => {
  const ledger: LedgerEntry[] = [
    entry('k-shared', 'planned', { file: FILE, category: 'shared-state', source: 'heuristic' }),
    entry('k-bug', 'skipped', { file: FILE, category: 'real-bug', source: 'model' }),
  ];
  const report = renderReport({ title: 'Morning report', cycles: ['c1'], tests: [TEST], ledger, infraErrors: [] });
  assert.ok(report.includes('| real-bug | model | - | skipped |'), report);
});
