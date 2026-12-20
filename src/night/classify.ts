import { joinId, type ParsedRun, type TapResult } from './tap.js';

export type TestKind = 'stable' | 'flaky' | 'broken';
export type SuspectCategory = 'random' | 'timing' | 'shared-state' | 'real-bug' | 'unknown';

export interface TestStats {
  id: string;
  file: string;
  name: string;
  runs: number;
  fails: number;
  failRate: number;
  kind: TestKind;
  sampleError?: string;
}

export interface ClassifyResult {
  tests: TestStats[];
}

export interface HistoryTest extends TestStats {
  firstCycle: string;
  lastCycle: string;
}

export interface History {
  /** Cycle ids already merged, oldest first; merging one again is a no-op. */
  cycles: string[];
  tests: Record<string, HistoryTest>;
}

interface Identity {
  id: string;
  file: string;
  name: string;
}

export function kindOf(runs: number, fails: number): TestKind {
  if (fails === 0) return 'stable';
  return fails >= runs ? 'broken' : 'flaky';
}

function statsFor(identity: Identity, runs: number, fails: number, sampleError?: string): TestStats {
  const stats: TestStats = {
    id: identity.id,
    file: identity.file,
    name: identity.name,
    runs,
    fails,
    failRate: runs === 0 ? 0 : fails / runs,
    kind: kindOf(runs, fails),
  };
  if (sampleError !== undefined) stats.sampleError = sampleError;
  return stats;
}

function byId<T extends { id: string }>(a: T, b: T): number {
  return a.id < b.id ? -1 : Number(a.id > b.id);
}

/**
 * Passing tests often carry no `location`, so a run may not know their file. Fill it in from
 * any run that did reveal it, as long as the name points at exactly one file.
 */
function reconcileFiles(results: TapResult[]): TapResult[] {
  const filesByName = new Map<string, Set<string>>();
  for (const result of results) {
    if (result.file === '') continue;
    const files = filesByName.get(result.name) ?? new Set<string>();
    files.add(result.file);
    filesByName.set(result.name, files);
  }
  return results.map((result) => {
    const files = filesByName.get(result.name);
    if (result.file !== '' || files?.size !== 1) return result;
    const [file] = files;
    return { ...result, file, id: joinId(file, result.name) };
  });
}

/** Per-test pass/fail counts over the runs of one cycle. Skipped and TODO tests are ignored. */
export function classify(runs: ParsedRun[]): ClassifyResult {
  const counted = reconcileFiles(runs.flatMap((run) => run.results).filter((result) => !result.directive));
  const groups = new Map<string, { identity: Identity; runs: number; fails: number; sampleError?: string }>();
  for (const result of counted) {
    const group = groups.get(result.id) ?? { identity: result, runs: 0, fails: 0 };
    group.runs += 1;
    if (!result.ok) {
      group.fails += 1;
      group.sampleError ??= result.error;
    }
    groups.set(result.id, group);
  }
  const tests = [...groups.values()].map((g) => statsFor(g.identity, g.runs, g.fails, g.sampleError));
  return { tests: tests.sort(byId) };
}

export function emptyHistory(): History {
  return { cycles: [], tests: {} };
}

/** Finds the history key for `test`, bridging ids recorded with and without a known file. */
function historyKeyFor(tests: Record<string, HistoryTest>, test: TestStats): string {
  if (tests[test.id]) return test.id;
  const sameName = Object.values(tests).filter((entry) => entry.name === test.name);
  if (test.file === '') {
    const withFile = sameName.filter((entry) => entry.file !== '');
    return withFile.length === 1 ? withFile[0].id : test.id;
  }
  return sameName.find((entry) => entry.file === '')?.id ?? test.id;
}

/**
 * Adds one cycle's counts to the running history. Pure (returns a new object) and idempotent
 * per `cycleId`, so replaying a cycle after a restart never double-counts it.
 */
export function mergeHistory(history: History | undefined, cycle: ClassifyResult, cycleId: string): History {
  const base = history ?? emptyHistory();
  if (base.cycles.includes(cycleId)) return base;
  const tests: Record<string, HistoryTest> = { ...base.tests };
  for (const test of cycle.tests) {
    const key = historyKeyFor(tests, test);
    const previous = tests[key];
    delete tests[key];
    // Prefer the identity that knows the file.
    const identity: Identity = test.file !== '' || !previous ? test : previous;
    const stats = statsFor(
      identity,
      (previous?.runs ?? 0) + test.runs,
      (previous?.fails ?? 0) + test.fails,
      test.sampleError ?? previous?.sampleError,
    );
    tests[identity.id] = { ...stats, firstCycle: previous?.firstCycle ?? cycleId, lastCycle: cycleId };
  }
  return { cycles: [...base.cycles, cycleId], tests };
}

const SHARED_STATE_RES = [
  /\bconcurrency\s*:\s*(?:true|[2-9]|\d{2,})\b/,
  /^(?:export\s+)?(?:let|var)\s+\w+/m,
  /^(?:export\s+)?const\s+\w+\s*=\s*(?:new\s+(?:Map|Set|WeakMap|WeakSet|Array)\b|\[|\{)/m,
];
const TIMING_RE = /\b(?:setTimeout|setInterval|sleep|timeouts?|race)\b/i;
const RANDOM_RE = /\brandom\w*\s*\(/i;
const ASSERTION_RE = /AssertionError|ERR_ASSERTION|Expected values|!==|\bexpected\b/i;

/**
 * Guesses why a test fails from its error and source text (pass the test file plus any module
 * it imports state from). Nondeterminism signals win, most specific first; an assertion with no
 * such signal is a real bug unless the test is known to be flaky.
 */
export function suspectCategory(
  errorText: string,
  sourceText: string,
  context: { kind?: TestKind } = {},
): SuspectCategory {
  const text = `${sourceText}\n${errorText}`;
  if (SHARED_STATE_RES.some((re) => re.test(sourceText))) return 'shared-state';
  if (TIMING_RE.test(text)) return 'timing';
  if (RANDOM_RE.test(text)) return 'random';
  if (errorText.trim() === '' || context.kind === 'flaky') return 'unknown';
  return ASSERTION_RE.test(errorText) ? 'real-bug' : 'unknown';
}
