# Shift proof: night-2026-12-22-2019

Exported by `npm run proof:export -- --night night-2026-12-22-2019` from `runs/night-2026-12-22-2019/`. Every file here is a
byte-for-byte copy, or (`shift-events.jsonl`) a verbatim subset of the lines of `shift.log.jsonl` in their original
order. Nothing was re-serialised or edited. All numbers below are computed from these files.

## Timeline

| Fact | Value |
|---|---|
| `shift.json` startedAt | 2026-12-22T14:49:10.210Z |
| `shift.json` deadline | 2026-12-22T21:04:10.210Z |
| `shift.json` phase | done |
| `shift.started` | 2026-12-22T14:49:10.217Z (resumed: false) |
| `shift.started` with resumed: true | 0 |
| `shift.done` | 2026-12-22T21:00:32.945Z |
| First heartbeat | 2026-12-22T14:50:10.320Z |
| Last heartbeat | 2026-12-22T21:00:13.532Z |
| Heartbeats | 371 |
| Heartbeat span (first to last) | 6 h 10 m |
| Longest gap between heartbeats | 60 s |
| `cycle.ended` | 35 (failed 0, succeeded 35) |
| Last cycle | c35 (succeeded) |

`shift-events.jsonl` keeps 408 of 17519 lines of `shift.log.jsonl`: `shift.started` 1, `heartbeat` 371, `cycle.ended` 35, `shift.done` 1.

## Fixes (ledger, final state per fix key)

| State | Count | Fix keys |
|---|---|---|
| `skipped` | 1 | `fix:test/broken-always.test.js:real-bug:f20904a8674623893e6b5aba6eaac23e9899cc450e30b61ca5c9043db3c835ab` |
| `verified` | 3 | `fix:test/flaky-random.test.js:random:b49314262fa7cc88d6736ff058e7a31350e4364c843000f596b29fee0605e031`<br>`fix:test/flaky-shared-state.test.js:shared-state:14b6f8814b3b837e92fb1cc9603a538965e0ea247101262a187de5d1d03648e7`<br>`fix:test/flaky-timing.test.js:timing:e2f37cd7c016487a08731bd32266687a0182c10a9421393fb1978f60dd95ee82` |

## Files

| File | Source | Bytes |
|---|---|---|
| `shift.json` | byte-for-byte copy | 198 |
| `ledger.jsonl` | byte-for-byte copy | 6225 |
| `history.json` | byte-for-byte copy | 4865 |
| `morning-report.md` | byte-for-byte copy | 4269 |
| `morning-brief.md` | byte-for-byte copy | 341 |
| `shift-events.jsonl` | verbatim line subset of `shift.log.jsonl` | 57222 |

Kept locally (too big to commit), checksums in `SHA256SUMS`:

| File | Source | Bytes |
|---|---|---|
| `shift.log.jsonl` | original, not committed | 24474919 |
| `trace.json` | original, not committed | 17302551 |
| `workflow-runs.json` | original, not committed | 62433861 |

## Verify

```sh
sha256sum -c --ignore-missing SHA256SUMS          # files in this folder
grep -c '"kind":"heartbeat"' shift-events.jsonl  # 371
(cd runs/night-2026-12-22-2019 && sha256sum shift.log.jsonl trace.json workflow-runs.json)  # originals, on the machine that ran it
```
