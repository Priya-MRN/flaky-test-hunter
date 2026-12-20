import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomInt } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { slugify } from '../src/slug.js';

const TIMEOUT_MS = 5;

async function slowSlug(title) {
  await sleep(randomInt(3, 8));
  return slugify(title);
}

test('slug job finishes before the timeout', async () => {
  const job = slowSlug('Race Condition');
  const timeout = sleep(TIMEOUT_MS, 'timeout');
  const winner = await Promise.race([job, timeout]);
  assert.equal(winner, 'race-condition');
});
