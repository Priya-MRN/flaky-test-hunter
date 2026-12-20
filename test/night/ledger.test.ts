import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fixKeyFor, Ledger } from '../../src/night/ledger.js';
import { tempDir } from './helpers.js';

const KEY = fixKeyFor('test/flaky-random.test.js', 'random', 'abc123');

function lineCount(file: string): number {
  return readFileSync(file, 'utf8').split('\n').filter((line) => line !== '').length;
}

test('fixKeyFor has the documented format', () => {
  assert.equal(KEY, 'fix:test/flaky-random.test.js:random:abc123');
  assert.equal(fixKeyFor('test\\a.test.js', 'timing', 'f00'), 'fix:test/a.test.js:timing:f00');
});

test('record is idempotent per (fixKey, state)', (t) => {
  const file = join(tempDir(t), 'nested', 'ledger.jsonl');
  const ledger = new Ledger(file);
  const first = ledger.record(KEY, 'applied', { patch: 1 });
  const again = new Ledger(file).record(KEY, 'applied', { patch: 2 });
  assert.deepEqual(again, first);
  assert.equal(lineCount(file), 1);
  assert.equal(ledger.has(KEY, 'applied'), true);
  assert.equal(ledger.has(KEY, 'verified'), false);
});

test('the latest state wins', (t) => {
  let tick = 0;
  const ledger = new Ledger(join(tempDir(t), 'ledger.jsonl'), { now: () => new Date(Date.UTC(2026, 11, 20, 0, 0, tick++)) });
  ledger.record(KEY, 'planned');
  ledger.record(KEY, 'applied');
  ledger.record('fix:other:timing:1', 'skipped');
  ledger.record(KEY, 'reverted');
  assert.equal(ledger.get(KEY)?.state, 'reverted');
  assert.equal(ledger.get(KEY)?.ts, '2026-12-20T00:00:03.000Z');
  assert.equal(ledger.get('fix:missing:x:0'), undefined);
  assert.deepEqual(ledger.all().map((entry) => entry.state), ['planned', 'applied', 'skipped', 'reverted']);
});

test('a truncated last line is ignored and the next append still parses', (t) => {
  const file = join(tempDir(t), 'ledger.jsonl');
  const ledger = new Ledger(file);
  ledger.record(KEY, 'planned');
  appendFileSync(file, '{"ts":"2026-12-20T00:00:00.000Z","fixKey":"fix:x","sta');
  assert.deepEqual(ledger.all().map((entry) => entry.state), ['planned']);
  ledger.record(KEY, 'applied');
  assert.deepEqual(ledger.all().map((entry) => entry.state), ['planned', 'applied']);
});

test('rejects an unknown state', (t) => {
  const ledger = new Ledger(join(tempDir(t), 'ledger.jsonl'));
  assert.throws(() => ledger.record(KEY, 'done' as never), /Unknown ledger state/);
});
