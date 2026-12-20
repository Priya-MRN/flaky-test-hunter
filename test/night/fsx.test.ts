import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { atomicWriteFile, atomicWriteJson, readJsonOr } from '../../src/night/fsx.js';
import { tempDir } from './helpers.js';

test('atomic write creates parent folders and leaves no tmp files', (t) => {
  const dir = tempDir(t);
  const target = join(dir, 'a', 'b', 'state.json');
  atomicWriteJson(target, { n: 1 });
  atomicWriteJson(target, { n: 2 });
  atomicWriteFile(join(dir, 'a', 'b', 'note.txt'), 'hello');
  assert.deepEqual(readJsonOr(target, null), { n: 2 });
  assert.deepEqual(readdirSync(join(dir, 'a', 'b')).sort(), ['note.txt', 'state.json']);
});

test('a crash after the tmp write but before the rename keeps the old file', (t) => {
  const dir = tempDir(t);
  const target = join(dir, 'state.json');
  atomicWriteJson(target, { version: 'old' });
  let tmpSeen = '';
  assert.throws(() =>
    atomicWriteJson(target, { version: 'new' }, {
      onBeforeRename: (tmp) => {
        tmpSeen = tmp;
        assert.deepEqual(JSON.parse(readFileSync(tmp, 'utf8')), { version: 'new' });
        throw new Error('simulated crash');
      },
    }),
  /simulated crash/);
  assert.match(tmpSeen, new RegExp(`state\\.json\\.${process.pid}\\.[0-9a-f]+\\.tmp$`));
  assert.deepEqual(readJsonOr(target, null), { version: 'old' });
  assert.equal(existsSync(tmpSeen), false);
});

test('a tmp file left by a killed process does not affect the target', (t) => {
  const dir = tempDir(t);
  const target = join(dir, 'state.json');
  atomicWriteJson(target, { version: 'old' });
  writeFileSync(`${target}.99999.dead.tmp`, '{"version":"ne');
  assert.deepEqual(readJsonOr(target, null), { version: 'old' });
  atomicWriteJson(target, { version: 'new' });
  assert.deepEqual(readJsonOr(target, null), { version: 'new' });
});

test('readJsonOr returns the fallback for a missing or invalid file', (t) => {
  const dir = tempDir(t);
  assert.deepEqual(readJsonOr(join(dir, 'missing.json'), { empty: true }), { empty: true });
  writeFileSync(join(dir, 'bad.json'), '{not json');
  assert.equal(readJsonOr(join(dir, 'bad.json'), 7), 7);
});
