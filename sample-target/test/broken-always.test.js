import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bulkDiscount, BULK_THRESHOLD, BULK_RATE } from '../src/cart.js';

test('bulkDiscount applies at exactly the bulk threshold', () => {
  assert.equal(bulkDiscount(BULK_THRESHOLD), BULK_RATE);
});
