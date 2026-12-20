# Sample target for Flaky Test Hunter

A tiny Node.js suite (built-in `node --test`, no dependencies) with known stable, flaky and broken tests. This table is the answer key for evals.

Run: `npm test` (or `node --test`) from this folder.

| Test file | Kind | Root cause | Correct fix |
| --- | --- | --- | --- |
| `test/stable-cart.test.js` | stable | None. | None. |
| `test/stable-slug.test.js` | stable | None. | None. |
| `test/flaky-random.test.js` | flaky-random | The order quantity is drawn with `crypto.randomInt(1, 11)`; quantities 8-10 push the total over the limit (~30% of runs). | Use a fixed, deterministic quantity (or inject a seeded/stubbed random source) so the input is the same on every run. |
| `test/flaky-timing.test.js` | flaky-timing | `Promise.race` between a fixed 5 ms timeout and a job that sleeps a random 3-7 ms; the job loses whenever its delay exceeds 5 ms (more often under load). | Await the job directly (no tight race), or use mocked timers (`mock.timers` from `node:test`) so the outcome does not depend on wall-clock scheduling. |
| `test/flaky-shared-state.test.js` | flaky-shared-state | Both tests share the module-level counter in `src/counter.js`, which is never reset, and run concurrently; the second test assumes the first already incremented, so it fails whenever it runs first. | Call `reset()` in a `beforeEach` hook and make each test set up its own state (assert on its own increments), and do not rely on order or run them concurrently. |
| `test/broken-always.test.js` | broken | Off-by-one in `bulkDiscount` (`src/cart.js`): it uses `quantity > BULK_THRESHOLD` so exactly 10 units get no discount. | Change the comparison to `quantity >= BULK_THRESHOLD`. |
