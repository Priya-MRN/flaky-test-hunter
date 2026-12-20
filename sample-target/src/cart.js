/**
 * Sums price * quantity for every line item.
 * @param {{ price: number, quantity: number }[]} items
 * @returns {number}
 */
export function cartTotal(items) {
  return items.reduce((sum, item) => sum + item.price * item.quantity, 0);
}

export const BULK_THRESHOLD = 10;
export const BULK_RATE = 0.1;

/**
 * Returns the discount rate for a line: orders of BULK_THRESHOLD or more units get BULK_RATE.
 * @param {number} quantity
 * @returns {number}
 */
export function bulkDiscount(quantity) {
  return quantity > BULK_THRESHOLD ? BULK_RATE : 0;
}
