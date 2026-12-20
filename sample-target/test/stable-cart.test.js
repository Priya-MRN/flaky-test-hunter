import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cartTotal, bulkDiscount } from '../src/cart.js';

test('cartTotal sums price times quantity', () => {
  const items = [
    { price: 4, quantity: 2 },
    { price: 1.5, quantity: 3 },
  ];
  assert.equal(cartTotal(items), 12.5);
});

test('cartTotal of an empty cart is zero', () => {
  assert.equal(cartTotal([]), 0);
});

test('bulkDiscount gives no discount on small orders', () => {
  assert.equal(bulkDiscount(3), 0);
});
