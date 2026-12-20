const counts = new Map();

/**
 * Records one visit for a key and returns the new count.
 * @param {string} key
 * @returns {number}
 */
export function increment(key) {
  const next = (counts.get(key) ?? 0) + 1;
  counts.set(key, next);
  return next;
}

/**
 * @param {string} key
 * @returns {number}
 */
export function count(key) {
  return counts.get(key) ?? 0;
}

export function reset() {
  counts.clear();
}
