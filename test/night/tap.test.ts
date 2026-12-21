import { test } from 'node:test';
import assert from 'node:assert/strict';
import { locationToFile, parseTap, type TapResult } from '../../src/night/tap.js';
import { IDS, loadFixture, parseFixtures, RUN_FIXTURES } from './helpers.js';

function byId(results: TapResult[], id: string): TapResult {
  const found = results.find((result) => result.id === id);
  assert.ok(found, `missing result ${id}; have ${results.map((r) => r.id).join(', ')}`);
  return found;
}

test('parses every real fixture into the 10 leaf tests without warnings', () => {
  for (const run of parseFixtures(RUN_FIXTURES)) {
    assert.equal(run.results.length, 10, `run ${run.runIndex}`);
    assert.deepEqual(run.warnings, [], `run ${run.runIndex}`);
  }
});

test('reports nested describe tests by full name path and omits the suite node', () => {
  const [run] = parseFixtures(['run-1.tap']);
  assert.equal(byId(run.results, IDS.sharedFirst).ok, true);
  assert.equal(byId(run.results, IDS.sharedSecond).ok, false);
  assert.equal(run.results.some((result) => result.name === 'visit counter'), false);
});

test('extracts error, file and duration from the YAML block', () => {
  const [run] = parseFixtures(['run-1.tap']);
  const random = byId(run.results, IDS.random);
  assert.equal(random.file, 'test/flaky-random.test.js');
  assert.equal(random.error, 'expected total <= 70, got 100 (quantity 10)');
  assert.equal(typeof random.durationMs, 'number');
  const broken = byId(run.results, IDS.broken);
  assert.match(broken.error ?? '', /^Expected values to be strictly equal:\n\n0 !== 0\.1$/);
  const shared = byId(run.results, IDS.sharedSecond);
  assert.match(shared.error ?? '', /1 !== 2/);
});

test('a passing test without a location inherits the file of its failing suite', () => {
  const [run] = parseFixtures(['run-1.tap']);
  assert.equal(byId(run.results, IDS.sharedFirst).file, 'test/flaky-shared-state.test.js');
});

test('a passing top-level test with no location has no file', () => {
  const [run] = parseFixtures(['run-4.tap']);
  const slug = run.results.find((result) => result.name === 'slugify lowercases and hyphenates words');
  assert.deepEqual(slug && { id: slug.id, file: slug.file }, { id: 'slugify lowercases and hyphenates words', file: '' });
});

test('uses the top-level subtest name as the file in process-isolation output', () => {
  const run = parseTap(loadFixture('spawn-eperm.tap'), 0);
  const ids = run.results.map((result) => result.id);
  assert.ok(ids.includes('test/broken-always.test.js'), ids.join(', '));
  assert.ok(run.results.every((result) => !result.ok && result.error === 'spawn EPERM'));
});

test('nested tests under a file-level subtest drop the file from the name path', () => {
  const tap = [
    'TAP version 13',
    '# Subtest: test\\\\a.test.js',
    '    # Subtest: group',
    '        # Subtest: inner \\# one',
    '        ok 1 - inner \\# one',
    '        1..1',
    '    ok 1 - group',
    '    # Subtest: skipped one',
    '    ok 2 - skipped one # SKIP not today',
    '    # Subtest: later',
    '    not ok 3 - later # TODO write it',
    '    1..3',
    'ok 1 - test\\\\a.test.js',
    '1..1',
  ].join('\n');
  const run = parseTap(tap, 3);
  assert.equal(run.runIndex, 3);
  assert.deepEqual(
    run.results.map(({ id, ok, directive }) => ({ id, ok, directive })),
    [
      { id: 'test/a.test.js > group > inner # one', ok: true, directive: undefined },
      { id: 'test/a.test.js > skipped one', ok: true, directive: 'skip' },
      { id: 'test/a.test.js > later', ok: false, directive: 'todo' },
    ],
  );
});

test('a known file wins: pass-only runs (no location in Node 25 TAP) get <file> > <name> ids', () => {
  // Real `node --test --test-reporter=tap test/stable-slug.test.js` output from sample-target/.
  const run = parseTap(loadFixture('pass-only-stable-slug.tap'), 0, { file: 'test\\stable-slug.test.js' });
  assert.deepEqual(run.warnings, []);
  assert.deepEqual(
    run.results.map(({ id, file, ok }) => ({ id, file, ok })),
    [
      { id: 'test/stable-slug.test.js > slugify lowercases and hyphenates words', file: 'test/stable-slug.test.js', ok: true },
      { id: 'test/stable-slug.test.js > slugify strips accents and punctuation', file: 'test/stable-slug.test.js', ok: true },
    ],
  );
  // Without the file the same output cannot name it: that is the bug the option fixes.
  assert.equal(parseTap(loadFixture('pass-only-stable-slug.tap'), 0).results[0].file, '');
});

test('a test gets the same id whether it passed or failed when the file is given', () => {
  const text = loadFixture('run-1.tap');
  const failing = text.slice(text.indexOf('# Subtest: a small order'), text.indexOf('# Subtest: visit counter'));
  const passing = '# Subtest: a small order stays under the small-order limit\nok 1 - a small order stays under the small-order limit\n';
  const file = 'test/flaky-random.test.js';
  const [fail] = parseTap(failing, 0, { file }).results;
  const [pass] = parseTap(passing, 1, { file }).results;
  assert.equal(fail.ok, false);
  assert.equal(pass.ok, true);
  assert.equal(fail.id, IDS.random);
  assert.equal(pass.id, IDS.random);
});

test('locationToFile handles rootDir, file URLs and paths outside a test folder', () => {
  assert.equal(locationToFile('C:\\work\\suite\\checks\\a.test.js:3:1', 'C:\\work\\suite'), 'checks/a.test.js');
  assert.equal(locationToFile('file:///srv/app/tests/unit/b.test.js:9:2'), 'tests/unit/b.test.js');
  assert.equal(locationToFile('/srv/app/c.test.js:1:1'), 'c.test.js');
});

test('truncated input never throws and reports what is missing', () => {
  const text = loadFixture('run-1.tap');
  for (let cut = 0; cut < text.length; cut += 97) {
    assert.doesNotThrow(() => parseTap(text.slice(0, cut), 0), `cut at ${cut}`);
  }
  const midYaml = text.slice(0, text.indexOf('operator:'));
  const run = parseTap(midYaml, 0);
  assert.equal(run.results.length, 1);
  assert.equal(run.results[0].ok, false);
  assert.ok(run.warnings.some((warning) => warning.includes('Unterminated YAML')), run.warnings.join('; '));
});

test('pathological lines parse in linear time with the same results', () => {
  const many = 50_000;
  const cases: [string, () => unknown][] = [
    ['spaces after ok', () => parseTap(`ok${' '.repeat(many)}\rx`, 0)],
    ['spaces between ok and a digit run', () => parseTap(`ok ${'1'.repeat(many)}${' '.repeat(many)}\r`, 0)],
    ['repeated hashes', () => parseTap(`ok 1 - ${'#'.repeat(many)}`, 0)],
    ['repeated hash and spaces', () => parseTap(`ok 1 - ${'# '.repeat(many)}x`, 0)],
    ['repeated :digits', () => locationToFile(`/a/b.test.js${':1'.repeat(many)}x`)],
    ['repeated trailing slashes', () => locationToFile('/a/test/b.test.js:1:1', `/a${'/'.repeat(many)}x`)],
  ];
  for (const [label, run] of cases) {
    const started = performance.now();
    run();
    const elapsed = performance.now() - started;
    assert.ok(elapsed < 100, `${label} took ${elapsed.toFixed(1)} ms`);
  }
  assert.deepEqual(parseTap(`ok 1 - ${'# '.repeat(many)}SKIP`, 0).results[0].directive, 'skip');
  assert.equal(parseTap(`ok${' '.repeat(many)}\rx`, 0).results[0].name, 'x');
  assert.equal(parseTap(`ok - a\u2028b`, 0).results.length, 0);
  assert.equal(locationToFile(`/srv/test/a.test.js${':1'.repeat(3)}`), 'test/a.test.js:1');
});

test('malformed input returns warnings instead of throwing', () => {
  assert.deepEqual(parseTap('', 0), { runIndex: 0, results: [], warnings: [] });
  const run = parseTap('garbage\n# Subtest: lost\n    ok', 1);
  assert.ok(run.warnings.length >= 2, run.warnings.join('; '));
  assert.doesNotThrow(() => parseTap(undefined as unknown as string, 2));
});
