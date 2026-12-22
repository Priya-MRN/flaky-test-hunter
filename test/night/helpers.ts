import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { TestContext } from 'node:test';
import type { History } from '../../src/night/classify.js';
import type { ShiftEvent } from '../../src/night/handover.js';
import type { LedgerEntry } from '../../src/night/ledger.js';
import type { ReportInput } from '../../src/night/report.js';
import { parseTap, type ParsedRun } from '../../src/night/tap.js';

export const FIXTURES_DIR = fileURLToPath(new URL('./fixtures/', import.meta.url));
export const SAMPLE_TARGET_DIR = fileURLToPath(new URL('../../sample-target/', import.meta.url));

/** Real `node --test --test-isolation=none --test-reporter=tap` captures from sample-target/. */
export const RUN_FIXTURES = ['run-1.tap', 'run-2.tap', 'run-3.tap', 'run-4.tap'] as const;

export function loadFixture(name: string): string {
  return readFileSync(join(FIXTURES_DIR, name), 'utf8');
}

export function parseFixtures(names: readonly string[]): ParsedRun[] {
  return names.map((name, index) => parseTap(loadFixture(name), index));
}

export function readSample(relativePath: string): string {
  return readFileSync(join(SAMPLE_TARGET_DIR, relativePath), 'utf8');
}

/** The committed proof of the 6-hour night: read only, never written. */
export const EVIDENCE_0908 = fileURLToPath(new URL('../../evidence/night-2026-12-21-0908/', import.meta.url));

function jsonLines<T>(file: string): T[] {
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line) as T);
}

/** The report input of night-2026-12-21-0908, from its evidence files. */
export function evidenceReportInput(): ReportInput {
  const history = JSON.parse(readFileSync(join(EVIDENCE_0908, 'history.json'), 'utf8')) as History;
  const shift = JSON.parse(readFileSync(join(EVIDENCE_0908, 'shift.json'), 'utf8')) as { startedAt: string; deadline: string };
  // From proof.md (`cycle.ended`: succeeded 30, waiting 1; last cycle c31, waiting).
  const cycleOutcomes = [
    ...history.cycles.map((cycleId) => ({ cycleId, state: 'succeeded' as const })),
    { cycleId: 'c31', state: 'waiting' as const },
  ];
  return {
    title: 'Morning report: night night-2026-12-21-0908',
    nightId: 'night-2026-12-21-0908',
    cycles: history.cycles,
    tests: Object.values(history.tests).sort((a, b) => a.id.localeCompare(b.id)),
    ledger: jsonLines<LedgerEntry>(join(EVIDENCE_0908, 'ledger.jsonl')),
    infraErrors: [],
    shift: { startedAt: shift.startedAt, deadline: shift.deadline, over: true },
    cycleOutcomes,
  };
}

/** The `shift.log.jsonl` lines kept in the 0908 evidence (`shift-events.jsonl`). */
export function evidenceShiftEvents(): ShiftEvent[] {
  return jsonLines<ShiftEvent>(join(EVIDENCE_0908, 'shift-events.jsonl'));
}

/** A night with one stable test and nothing to do. */
export const CLEAN_REPORT_INPUT: ReportInput = {
  title: 'Morning report: night clean',
  nightId: 'clean',
  cycles: ['c1'],
  tests: [{ id: 'test/a.test.js > ok', file: 'test/a.test.js', name: 'ok', runs: 20, fails: 0, failRate: 0, kind: 'stable' }],
  ledger: [],
  infraErrors: [],
  cycleOutcomes: [{ cycleId: 'c1', state: 'succeeded' }],
};

/** A fresh temp folder removed when the test ends. */
export function tempDir(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'night-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

export const IDS = {
  broken: 'test/broken-always.test.js > bulkDiscount applies at exactly the bulk threshold',
  random: 'test/flaky-random.test.js > a small order stays under the small-order limit',
  timing: 'test/flaky-timing.test.js > slug job finishes before the timeout',
  sharedFirst: 'test/flaky-shared-state.test.js > visit counter > counts the first visit',
  sharedSecond: 'test/flaky-shared-state.test.js > visit counter > counts the second visit',
} as const;
