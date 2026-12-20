import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classify, mergeHistory, suspectCategory, type TestStats } from '../../src/night/classify.js';
import { parseTap } from '../../src/night/tap.js';
import { IDS, parseFixtures, readSample, RUN_FIXTURES } from './helpers.js';

function statsById(tests: TestStats[], id: string): TestStats {
  const found = tests.find((stats) => stats.id === id);
  assert.ok(found, `missing ${id}; have ${tests.map((s) => s.id).join(', ')}`);
  return found;
}

const { tests } = classify(parseFixtures(RUN_FIXTURES));

test('classifies the sample suite from real runs', () => {
  assert.equal(tests.length, 10);
  assert.equal(statsById(tests, IDS.broken).kind, 'broken');
  assert.equal(statsById(tests, IDS.random).kind, 'flaky');
  assert.equal(statsById(tests, IDS.timing).kind, 'flaky');
  assert.equal(statsById(tests, IDS.sharedSecond).kind, 'flaky');
  assert.equal(statsById(tests, IDS.sharedFirst).kind, 'stable');
});

test('stable-* tests are stable', () => {
  const stableNames = ['cartTotal sums price times quantity', 'slugify strips accents and punctuation'];
  for (const name of stableNames) {
    const stats = tests.find((s) => s.name === name);
    assert.equal(stats?.kind, 'stable', name);
    assert.equal(stats?.fails, 0, name);
  }
});

test('failRate is fails / runs, and passing runs are merged with failing ones by file', () => {
  const random = statsById(tests, IDS.random);
  assert.deepEqual([random.runs, random.fails, random.failRate], [4, 2, 0.5]);
  assert.equal(statsById(tests, IDS.timing).failRate, 0.25);
  assert.equal(statsById(tests, IDS.broken).failRate, 1);
  assert.equal(statsById(tests, IDS.broken).sampleError?.includes('0 !== 0.1'), true);
});

test('skipped and TODO tests are ignored', () => {
  const run = parseTap('ok 1 - a # SKIP\nnot ok 2 - b # TODO\nok 3 - c\n', 0);
  assert.deepEqual(classify([run]).tests.map((s) => s.id), ['c']);
});

test('mergeHistory accumulates two cycles and is idempotent per cycle id', () => {
  const [r1, r2, r3, r4] = parseFixtures(RUN_FIXTURES);
  const cycleA = classify([r1, r2]);
  const cycleB = classify([r3, r4]);
  // In cycle B the timing test passed both times, so its file is unknown there.
  assert.equal(cycleB.tests.some((s) => s.id === 'slug job finishes before the timeout'), true);

  const once = mergeHistory(undefined, cycleA, 'cycle-a');
  const history = mergeHistory(once, cycleB, 'cycle-b');
  assert.deepEqual(history.cycles, ['cycle-a', 'cycle-b']);
  assert.equal(Object.keys(history.tests).length, 10);
  const timing = history.tests[IDS.timing];
  assert.deepEqual([timing.runs, timing.fails, timing.kind], [4, 1, 'flaky']);
  assert.deepEqual([timing.firstCycle, timing.lastCycle], ['cycle-a', 'cycle-b']);
  assert.equal(history.tests[IDS.broken].kind, 'broken');
  assert.equal(mergeHistory(history, cycleB, 'cycle-b'), history);
  assert.equal(once.cycles.length, 1, 'input history is not mutated');
});

test('a test that passed in one cycle and failed in another is flaky overall', () => {
  const pass = classify([parseTap('ok 1 - t\n', 0)]);
  const fail = classify([parseTap('not ok 1 - t\n', 0)]);
  assert.equal(pass.tests[0].kind, 'stable');
  assert.equal(fail.tests[0].kind, 'broken');
  const history = mergeHistory(mergeHistory(undefined, pass, '1'), fail, '2');
  assert.equal(history.tests.t.kind, 'flaky');
});

/** The test file plus the sample modules it imports, as a fixer would hand them over. */
function sourceWithImports(testFile: string): string {
  const source = readSample(testFile);
  const imports = [...source.matchAll(/from '\.\.\/(src\/[\w-]+\.js)'/g)].map((m) => readSample(m[1]));
  return [source, ...imports].join('\n');
}

test('suspectCategory matches the answer key in sample-target/README.md', () => {
  const answerKey: [string, string, string][] = [
    ['test/flaky-random.test.js', IDS.random, 'random'],
    ['test/flaky-timing.test.js', IDS.timing, 'timing'],
    ['test/flaky-shared-state.test.js', IDS.sharedSecond, 'shared-state'],
    ['test/broken-always.test.js', IDS.broken, 'real-bug'],
  ];
  for (const [file, id, expected] of answerKey) {
    const stats = statsById(tests, id);
    const category = suspectCategory(stats.sampleError ?? '', sourceWithImports(file), { kind: stats.kind });
    assert.equal(category, expected, file);
  }
});

test('suspectCategory falls back to unknown without a signal', () => {
  assert.equal(suspectCategory('', 'test("x", () => {})'), 'unknown');
  assert.equal(suspectCategory('Expected values to be strictly equal', 'plain', { kind: 'flaky' }), 'unknown');
  assert.equal(suspectCategory('TypeError: boom', 'plain', { kind: 'broken' }), 'unknown');
});
