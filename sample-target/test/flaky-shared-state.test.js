import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { randomInt } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { increment, count } from '../src/counter.js';

const PAGE = 'home';

describe('visit counter', { concurrency: true }, () => {
  it('counts the first visit', async () => {
    await sleep(randomInt(1, 6));
    increment(PAGE);
    assert.ok(count(PAGE) >= 1);
  });

  it('counts the second visit', async () => {
    await sleep(randomInt(1, 6));
    assert.equal(increment(PAGE), 2);
  });
});
