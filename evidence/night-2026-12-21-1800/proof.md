# Shift proof: night-2026-12-21-1800

Exported by `npm run proof:export -- --night night-2026-12-21-1800` from `runs/night-2026-12-21-1800/`. Every file here is a
byte-for-byte copy, or (`shift-events.jsonl`) a verbatim subset of the lines of `shift.log.jsonl` in their original
order. Nothing was re-serialised or edited. All numbers below are computed from these files.

## Timeline

| Fact | Value |
|---|---|
| `shift.json` startedAt | 2026-12-21T12:30:52.415Z |
| `shift.json` deadline | 2026-12-21T18:45:52.415Z |
| `shift.json` phase | done |
| `shift.started` | 2026-12-21T12:30:52.448Z (resumed: false)<br>2026-12-22T06:17:28.255Z (resumed: true) |
| `shift.started` with resumed: true | 1 |
| `shift.done` | 2026-12-22T06:17:28.384Z |
| First heartbeat | 2026-12-21T12:31:52.465Z |
| Last heartbeat | 2026-12-21T16:55:57.808Z |
| Heartbeats | 269 |
| Heartbeat span (first to last) | 4 h 24 m |
| Longest gap between heartbeats | 175 s |
| `cycle.ended` | 24 (failed 0, succeeded 24) |
| Last cycle | c24 (succeeded) |

`shift-events.jsonl` keeps 296 of 11864 lines of `shift.log.jsonl`: `shift.started` 2, `heartbeat` 269, `cycle.ended` 24, `shift.done` 1.

## Fixes (ledger, final state per fix key)

| State | Count | Fix keys |
|---|---|---|
| `skipped` | 1 | `fix:test/broken-always.test.js:real-bug:f20904a8674623893e6b5aba6eaac23e9899cc450e30b61ca5c9043db3c835ab` |
| `verified` | 3 | `fix:test/flaky-random.test.js:random:b49314262fa7cc88d6736ff058e7a31350e4364c843000f596b29fee0605e031`<br>`fix:test/flaky-shared-state.test.js:shared-state:14b6f8814b3b837e92fb1cc9603a538965e0ea247101262a187de5d1d03648e7`<br>`fix:test/flaky-timing.test.js:timing:e2f37cd7c016487a08731bd32266687a0182c10a9421393fb1978f60dd95ee82` |

## Files

| File | Source | Bytes |
|---|---|---|
| `shift.json` | byte-for-byte copy | 198 |
| `ledger.jsonl` | byte-for-byte copy | 6180 |
| `history.json` | byte-for-byte copy | 4742 |
| `morning-report.md` | byte-for-byte copy | 3344 |
| `morning-brief.md` | byte-for-byte copy | 252 |
| `shift-events.jsonl` | verbatim line subset of `shift.log.jsonl` | 42476 |

Kept locally (too big to commit), checksums in `SHA256SUMS`:

| File | Source | Bytes |
|---|---|---|
| `shift.log.jsonl` | original, not committed | 16692108 |
| `trace.json` | original, not committed | 11690414 |
| `workflow-runs.json` | original, not committed | 42638977 |

## Verify

```sh
sha256sum -c --ignore-missing SHA256SUMS          # files in this folder
grep -c '"kind":"heartbeat"' shift-events.jsonl  # 269
(cd runs/night-2026-12-21-1800 && sha256sum shift.log.jsonl trace.json workflow-runs.json)  # originals, on the machine that ran it
```
