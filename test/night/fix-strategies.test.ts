import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, posix } from 'node:path';
import { applyFixStrategy, type FixCategory, type StrategyContext } from '../../src/night/fix-strategies.js';
import { readSample, SAMPLE_TARGET_DIR, tempDir } from './helpers.js';

const RUNS = 20;

function context(file: string): StrategyContext {
  return { file, readImport: (specifier) => readSample(posix.join(posix.dirname(file), specifier)) };
}

function fix(category: FixCategory, file: string) {
  return applyFixStrategy(category, readSample(file), context(file));
}

/** `node --check`: the edited test file must still parse. */
function assertParses(dir: string, file: string): void {
  const result = spawnSync(process.execPath, ['--check', file], { cwd: dir, encoding: 'utf8' });
  assert.equal(result.status, 0, `${file} does not parse: ${result.stderr}`);
}

test('random pins randomInt to an in-range value and drops the unused import', () => {
  const result = fix('random', 'test/flaky-random.test.js');
  assert.equal(result.changed, true);
  assert.match(result.newText, /const quantity = 5 \/\* pinned: was a random int in \[1, 11\) \*\//);
  assert.doesNotMatch(result.newText, /randomInt|node:crypto/);
  assert.match(result.newText, /assert\.ok\(\s*total <= MAX_SMALL_ORDER_TOTAL/, 'the assertion is kept');
  assert.match(result.explanation, /randomInt\(1, 11\) -> 5/);
});

test('timing awaits the job instead of racing the timer', () => {
  const result = fix('timing', 'test/flaky-timing.test.js');
  assert.equal(result.changed, true);
  assert.match(result.newText, /const winner = await job;/);
  assert.doesNotMatch(result.newText, /Promise\.race|const timeout =/);
  assert.match(result.newText, /assert\.equal\(winner, 'race-condition'\)/);
});

test('shared-state runs the suite serially and resets the module state first', () => {
  const result = fix('shared-state', 'test/flaky-shared-state.test.js');
  assert.equal(result.changed, true);
  assert.doesNotMatch(result.newText, /concurrency/);
  assert.match(result.newText, /import \{ describe, it, before \} from 'node:test';/);
  assert.match(result.newText, /import \{ increment, count, reset \} from '\.\.\/src\/counter\.js';/);
  assert.match(result.newText, /describe\('visit counter', \(\) => \{\n {2}before\(\(\) => reset\(\)\);\n/);
  assert.match(result.explanation, /src\/counter\.js/);
});

test('real-bug never changes the test and points at the source line', () => {
  const result = fix('real-bug', 'test/broken-always.test.js');
  assert.equal(result.changed, false);
  assert.equal(result.newText, readSample('test/broken-always.test.js'));
  assert.match(result.explanation, /src\/cart\.js:19 `return quantity > BULK_THRESHOLD \? BULK_RATE : 0;` \(in bulkDiscount\)/);
});

test('real-bug skip reason says "every run" only for a broken test', () => {
  const file = 'test/flaky-shared-state.test.js';
  const flaky = applyFixStrategy('real-bug', readSample(file), { ...context(file), kind: 'flaky' });
  assert.equal(flaky.changed, false);
  assert.equal(flaky.explanation.includes('every run'), false, flaky.explanation);
  assert.match(flaky.explanation, /categorised as a real bug; not auto-fixed \(report only\)/);
  const broken = applyFixStrategy('real-bug', readSample('test/broken-always.test.js'), { ...context('test/broken-always.test.js'), kind: 'broken' });
  assert.ok(broken.explanation.includes('fails on every run'));
});

test('unknown and non-matching strategies leave the file alone', () => {
  for (const category of ['unknown', 'random', 'timing', 'shared-state'] as const) {
    const result = fix(category, 'test/stable-cart.test.js');
    assert.equal(result.changed, false, category);
    assert.equal(result.newText, readSample('test/stable-cart.test.js'), category);
  }
});

test('CRLF files keep CRLF line endings', () => {
  const crlf = readSample('test/flaky-timing.test.js').replace(/\r?\n/g, '\r\n');
  const result = applyFixStrategy('timing', crlf, context('test/flaky-timing.test.js'));
  assert.equal(result.changed, true);
  assert.equal(result.newText.replace(/\r\n/g, ''), result.newText.replace(/\r?\n/g, ''), 'no bare LF');
  assert.ok(result.newText.includes('\r\n'));
});

// Needs child processes: run with process spawning allowed (it fails with spawn EPERM in a locked-down sandbox).
test(`fixed flaky tests parse and pass ${RUNS}/${RUNS} in a copy of sample-target`, (t) => {
  const dir = tempDir(t);
  cpSync(SAMPLE_TARGET_DIR, dir, { recursive: true, filter: (source) => !/node_modules/.test(source) });
  const cases: [FixCategory, string][] = [
    ['random', 'test/flaky-random.test.js'],
    ['timing', 'test/flaky-timing.test.js'],
    ['shared-state', 'test/flaky-shared-state.test.js'],
  ];
  for (const [category, file] of cases) {
    const target = join(dir, file);
    const result = applyFixStrategy(category, readFileSync(target, 'utf8'), {
      file,
      readImport: (specifier) => readFileSync(join(dirname(target), specifier), 'utf8'),
    });
    assert.equal(result.changed, true, file);
    writeFileSync(target, result.newText);
    assertParses(dir, file);
    for (let run = 0; run < RUNS; run += 1) {
      const outcome = spawnSync(process.execPath, ['--test', '--test-isolation=none', '--test-reporter=tap', file], { cwd: dir, encoding: 'utf8' });
      assert.equal(outcome.status, 0, `${file} failed on run ${run + 1}:\n${outcome.stdout}${outcome.stderr}`);
    }
  }
  assert.equal(readSample('test/flaky-random.test.js').includes('randomInt(1, 11)'), true, 'sample-target itself is untouched');
});
