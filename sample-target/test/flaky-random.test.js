import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomInt } from 'node:crypto';
import { cartTotal } from '../src/cart.js';

const MAX_SMALL_ORDER_TOTAL = 70;

test('a small order stays under the small-order limit', () => {
  // Random quantity 1..10 at price 10: quantities 8, 9 and 10 exceed the limit (~30% of runs).
  const quantity = randomInt(1, 11);
  const total = cartTotal([{ price: 10, quantity }]);
  assert.ok(
    total <= MAX_SMALL_ORDER_TOTAL,
    `expected total <= ${MAX_SMALL_ORDER_TOTAL}, got ${total} (quantity ${quantity})`,
  );
});
