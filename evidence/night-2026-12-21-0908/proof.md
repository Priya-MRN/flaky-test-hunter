# Shift proof: night-2026-12-21-0908

Exported by `npm run proof:export -- --night night-2026-12-21-0908` from `runs/night-2026-12-21-0908/`. Every file here is a
byte-for-byte copy, or (`shift-events.jsonl`) a verbatim subset of the lines of `shift.log.jsonl` in their original
order. Nothing was re-serialised or edited. All numbers below are computed from these files.

## Timeline

| Fact | Value |
|---|---|
| `shift.json` startedAt | 2026-12-21T03:38:31.686Z |
| `shift.json` deadline | 2026-12-21T09:53:31.686Z |
| `shift.json` phase | done |
| `shift.started` | 2026-12-21T03:38:32.406Z (resumed: false) |
| `shift.started` with resumed: true | 0 |
| `shift.done` | 2026-12-21T09:53:45.687Z |
| First heartbeat | 2026-12-21T03:39:32.435Z |
| Last heartbeat | 2026-12-21T09:53:37.057Z |
| Heartbeats | 375 |
| Heartbeat span (first to last) | 6 h 14 m |
| Longest gap between heartbeats | 61 s |
| `cycle.ended` | 31 (failed 0, succeeded 30, waiting 1) |
| Last cycle | c31 (waiting) |

`shift-events.jsonl` keeps 409 of 19603 lines of `shift.log.jsonl`: `shift.started` 1, `cycle.ended` 31, `heartbeat` 375, `report.failed` 1, `shift.done` 1.

## Fixes (ledger, final state per fix key)

| State | Count | Fix keys |
|---|---|---|
| `skipped` | 3 | `fix:test/broken-always.test.js:real-bug:f20904a8674623893e6b5aba6eaac23e9899cc450e30b61ca5c9043db3c835ab`<br>`fix:test/flaky-timing.test.js:real-bug:e2f37cd7c016487a08731bd32266687a0182c10a9421393fb1978f60dd95ee82`<br>`fix:test/flaky-shared-state.test.js:real-bug:14b6f8814b3b837e92fb1cc9603a538965e0ea247101262a187de5d1d03648e7` |
| `verified` | 5 | `fix:test/flaky-random.test.js:random:b49314262fa7cc88d6736ff058e7a31350e4364c843000f596b29fee0605e031`<br>`fix:test/flaky-shared-state.test.js:shared-state:14b6f8814b3b837e92fb1cc9603a538965e0ea247101262a187de5d1d03648e7`<br>`fix:test/flaky-timing.test.js:timing:e2f37cd7c016487a08731bd32266687a0182c10a9421393fb1978f60dd95ee82`<br>`fix:test/flaky-shared-state.test.js:random:14b6f8814b3b837e92fb1cc9603a538965e0ea247101262a187de5d1d03648e7`<br>`fix:test/flaky-timing.test.js:random:e2f37cd7c016487a08731bd32266687a0182c10a9421393fb1978f60dd95ee82` |

## Files

| File | Source | Bytes |
|---|---|---|
| `shift.json` | byte-for-byte copy | 199 |
| `ledger.jsonl` | byte-for-byte copy | 10811 |
| `history.json` | byte-for-byte copy | 4795 |
| `morning-report.md` | byte-for-byte copy | 1322 |
| `shift-events.jsonl` | verbatim line subset of `shift.log.jsonl` | 57552 |

Kept locally (too big to commit), checksums in `SHA256SUMS`:

| File | Source | Bytes |
|---|---|---|
| `shift.log.jsonl` | original, not committed | 23386672 |
| `trace.json` | original, not committed | 20052025 |
| `workflow-runs.json` | original, not committed | 56949417 |

## Verify

```sh
sha256sum -c --ignore-missing SHA256SUMS          # files in this folder
grep -c '"kind":"heartbeat"' shift-events.jsonl  # 375
(cd runs/night-2026-12-21-0908 && sha256sum shift.log.jsonl trace.json workflow-runs.json)  # originals, on the machine that ran it
```
