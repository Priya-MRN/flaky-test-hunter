# Morning report: night night-2026-12-21-0908

Cycles: c1, c2, c3, c4, c5, c6, c7, c8, c9, c10, c11, c12, c13, c14, c15, c16, c17, c18, c19, c20, c21, c22, c23, c24, c25, c26, c27, c28, c29, c30.
Tests: 10 (stable 6, flaky 3, broken 1). Infrastructure errors: 0 (not counted as test failures).

## Flaky tests

| Test | Flake rate | Category | Source | Fix branch | Verdict |
|---|---|---|---|---|---|
| test/flaky-random.test.js > a small order stays under the small-order limit | 31% (187/600) | random | heuristic | nightshift/night-2026-12-21-0908/flaky-random-random | verified |
| test/flaky-shared-state.test.js > visit counter > counts the second visit | 31% (185/600) | real-bug | model | - | skipped |
| test/flaky-timing.test.js > slug job finishes before the timeout | 39% (234/600) | random | model | nightshift/night-2026-12-21-0908/flaky-timing-random | verified |

## Needs a human: real bug

- `test/broken-always.test.js > bulkDiscount applies at exactly the bulk threshold` fails 600/600: Expected values to be strictly equal: / 0 !== 0.1. Real bug: the test fails on every run, so the code under test is wrong, not the test. Not auto-fixed (report only). Look at src/cart.js:19 `return quantity > BULK_THRESHOLD ? BULK_RATE : 0;` (in bulkDiscount).

## Infrastructure errors (not test failures)

None.
