# Flaky Test Hunter

Flaky tests waste everyone's morning. Flaky Test Hunter is an overnight crew that reruns a test suite many times, finds
the flaky tests, names the cause, fixes each one on its own branch, verifies the fix, and leaves a short morning report.

Built for the WeMakeDevs Night Shift hackathon on [Omega](https://docs.futureagi.com/docs/omega) (Future AGI) with a
small local model (`ollama:llama3.2:3b`). The demo target is `sample-target/`, a tiny suite that is flaky and broken on
purpose. Its `README.md` is the answer key.

## Demo and morning report

- **Demo video (2:46):** [watch on Google Drive](https://drive.google.com/file/d/1UVLHeJ4ZGLF2PO_ZTQ_k9WgkmHxu8Mqp/view?usp=sharing)
- **Morning report:** [the 22 Dec night](https://priya-mrn.github.io/flaky-test-hunter/) (6 h 10 m, 35 cycles) · [the 21 Dec night](https://priya-mrn.github.io/flaky-test-hunter/night-2026-12-21-0908.html) (6 h 14 m, 31 cycles)
- **Quality gate:** [SonarQube Cloud](https://sonarcloud.io/summary/overall?id=Priya-MRN_flaky-test-hunter)

## The crew

Eight crew members, in the order they work (`crewRoster()` in `src/night/workflow.ts`). Two are model agents; six are
deterministic tool workers.

| Id | Kind | What it does |
|---|---|---|
| `workspace-keeper` | tool | Prepares and verifies the disposable clone of the suite (`prepare_workspace`). |
| `rerunner` | tool | Reruns the suite many times and keeps the TAP files (`run_suite`); later reruns each applied fix on its branch and keeps or reverts it (`verify_fix`). |
| `classifier` | tool | Sorts tests into stable, flaky and broken from the reruns (`classify_results`). |
| `triage-agent` | agent | Reads one failing test's excerpt and names its cause: `random`, `timing`, `shared-state` or `real-bug`, as JSON. |
| `fix-planner` | tool | Turns the diagnosis (or the rules) into fix plans with stable fix keys (`plan_fixes`). |
| `fixer` | tool | Applies each fix once, on its own `nightshift/<night>/<slug>` branch (`apply_fix`). |
| `report-writer` | tool | Writes the cycle report and the morning report (`write_report`). |
| `reporter-agent` | agent | Writes the 5-line morning brief a human reads first. |

One cycle is one Omega workflow run (`night-cycle`, exported to `omega.workflow.json`):

```mermaid
flowchart LR
  prepare["prepare<br/>workspace-keeper"] --> rerun["rerun<br/>rerunner"]
  rerun --> classify["classify<br/>classifier"]
  classify --> diagnose["diagnose<br/>triage-agent, once per failing test"]
  diagnose --> plan_fixes["plan_fixes<br/>fix-planner"]
  plan_fixes --> apply_fixes["apply_fixes<br/>fixer"]
  apply_fixes --> verify["verify<br/>rerunner"]
  verify --> report["report<br/>report-writer"]
  report --> brief["brief<br/>reporter-agent"]
```

## Why a team could leave it running

- **Disposable clone only.** The suite is copied into a fresh Git clone under the work root (`FTH_WORK_ROOT`). Fixes go
  on `nightshift/<night>/...` branches. `main` of the clone must keep only its `baseline` commit, and the real repo is
  never touched.
- **Every side effect is in a ledger.** `runs/<night>/ledger.jsonl` is append-only and keyed by `fixKey` (file +
  category + baseline file hash), with the states `planned`, `applied`, `verified`, `reverted` and `skipped`. Each fix
  commit carries a `Fix-Key:` trailer, so a restart finds a fix that is already done and does not apply it again.
- **Checkpoint after every step.** Each cycle saves `runs/<night>/cycles/<cycle>/checkpoint.json`. A killed cycle resumes
  from it and does not start over.
- **The model only diagnoses.** The triage agent's answer is held to a JSON schema and cross-checked against rules.
  When they disagree, the rules win and both answers are recorded. The report says how often the agent agreed. If the
  model is down or returns rubbish, the cycle still runs on the rules.
- **Real bugs are reported, not auto-fixed.** A test that fails on every run is `real-bug`. It is skipped by the fixer
  and listed for a human.
- **Sandboxed tools.** Commands are allowlisted (`node --test`, plus a fixed set of `git` subcommands and options). They
  run without a shell, with a scrubbed environment, from absolute executable paths, with timeouts and capped output.
  Paths must stay inside the sandbox. `.env*`, `*.key` and `.git` are refused.
- **Guardrails.** `omega.agent.json` blocks secrets (`no-secrets`, built-in scanner) and env-style secret assignments
  such as `API_KEY=...` (`no-secret-assignments`).

## Quick start

Prerequisites: Node.js 22.18 or later, Git, and [Ollama](https://ollama.com) running with the model pulled:

```powershell
ollama pull llama3.2:3b
```

Install and run one cycle:

```powershell
npm ci
npm run cycle -- --night demo --reruns 5
```

Read the result:

```powershell
Get-Content runs\demo\morning-report.md
```

Per-cycle details (classification, diagnosis, report, TAP files) are in `runs\demo\cycles\c1\`. Running the same
command again starts the next cycle (`c2`), or resumes `c1` if it did not finish.

The disposable clones go to `.nightshift-work\` inside the project folder (git-ignored). Set `FTH_WORK_ROOT` to keep
clones elsewhere.
`FTH_RUNS_DIR` moves `runs/` too. If Ollama is not at `127.0.0.1:11434`, set `OLLAMA_HOST`.

## Overnight shift

```powershell
npm run shift -- --night <id> --hours 6.25 --reruns 20 --interval-min 10 --new
```

This runs one cycle every 10 minutes until the deadline, then writes the morning report from the newest cycle that can
report. Files in `runs\<id>\`:

| File | What is in it |
|---|---|
| `shift.json` | Shift state: start, deadline, current cycle, phase (`running`, `sleeping`, `done`), next cycle time. |
| `shift.log.jsonl` | Every workflow event, plus our own lines: a `heartbeat` every minute, `cycle.started`/`cycle.ended`, `ollama.down`, `resumed`. |
| `trace.json` | Omega runtime trace. |
| `workflow-runs.json` | Omega run store: one record per cycle run. |
| `ledger.jsonl` | The fix ledger (see above). |
| `morning-report.md` | The morning report: a standard handover, same sections every night. |
| `morning-report.html` | The "Night Shift handover": one self-contained page (inline CSS, no scripts, no web fonts) with the numbers, what needs you, a timeline of every cycle's 6 steps, what got done, and "Can you trust it?". Phone layout below 760 px, prints with colours. |
| `quality-gate.json` | Optional: the SonarQube Cloud quality gate of `main`, written by `npm run sonar:status -- --night <id>`. Without it the page says "not checked". |
| `morning-brief.md`, `morning-brief.json` | The reporter-agent's latest brief, and whether it was the fallback or missed a flaky test. |

The morning report starts with a computed verdict, then the work that needs you, then what went wrong. An excerpt
(from the `night-2026-12-21-0908` data):

```markdown
# ☀️ Good morning. Here is what the night crew did.

Night night-2026-12-21-0908 · from 03:38 UTC · deadline 09:53 UTC · 31 cycles (c1 to c31) · 6000 test runs

> 3 flaky tests fixed and verified, 1 real bug needs you.

## ⚠️ What went wrong (honest)

- `test/flaky-shared-state.test.js > visit counter > counts the second visit` is flaky (31%, 185/600), not broken, but the triage agent labelled it real-bug in c13, so that fix was skipped. The model got it wrong.
- `test/flaky-timing.test.js > slug job finishes before the timeout` is flaky (39%, 234/600), not broken, but the triage agent labelled it real-bug in c7, so that fix was skipped. The model got it wrong.
- 1 cycle (c31) was still waiting at the deadline. It can be resumed.
```

Sections, always in this order (an empty one says "None."): Needs you, What went wrong, Flaky tests, Overnight in
numbers, and "In 5 lines", the reporter-agent's brief, labelled as model-written. Every other number is computed from
`ledger.jsonl`, `history.json` and `shift.json`. To rebuild both files for a night from its run folder:

```powershell
npm run report -- --night <id>
```

It never writes into `evidence/`, and it never fetches anything. The HTML page also reads the driver's lines of
`shift.log.jsonl` (cycle times, restarts, heartbeat gaps), the newest `runs\plug-*\plug-test-result.md`, and
`evidence\<id>\SHA256SUMS` when they exist; a value it cannot find is left out. To add the SonarQube gate first:

```powershell
npm run sonar:status -- --night <id>
```

Restart behaviour:

- Run the same command **without `--new`** to continue. A cycle that was running resumes from its checkpoint. A sleeping
  shift waits until its next cycle time. The original deadline is kept.
- `--new` moves the old night folder aside to `runs\<id>.prev-<n>` (it is never deleted) and starts again.
- A second driver for the same night is refused while the first is alive (`shift.pid`). A finished night prints
  `already done`.
- First Ctrl+C: finish the current step and stop at a resumable point. Second Ctrl+C: abort the step in flight.
- One failing cycle is logged (`cycle.error`) and does not end the shift.

## Pull-the-plug test

The shift saves a checkpoint after every workflow step, so a hard kill loses at most the step in flight.

Automated:

```powershell
npm run plug-test
```

It starts a shift on a fresh night `plug-<date-time>`, kills its whole process tree as soon as cycle `c1` starts
`apply_fixes`, restarts it, checks the resume and writes `runs\<night>\plug-test-result.md`. It respects `FTH_RUNS_DIR`
and `FTH_WORK_ROOT`, and exits 1 on any FAIL.

By hand, in PowerShell from the project folder (if you set `FTH_WORK_ROOT`, set it in both terminals):

```powershell
# Terminal 1: start a shift
npm run shift -- --night plug --hours 0.5 --reruns 20 --interval-min 1 --new

# Terminal 2: wait for a line with "workflow.step.started" and "nodeId":"apply_fixes"
Get-Content runs\plug\shift.log.jsonl -Wait -Tail 5

# Pull the plug: kill the whole tree, no graceful shutdown
& "$env:SystemRoot\System32\taskkill.exe" /PID (Get-Content runs\plug\shift.pid) /T /F

# The checkpoint it will resume from: phase, superstep, completedNodeIds, nextNodeIds
(Get-Content runs\plug\cycles\c1\checkpoint.json | ConvertFrom-Json).checkpoint |
  Select-Object id, phase, superstep, completedNodeIds, nextNodeIds

# Terminal 1: the same command without --new; the log gets a "resumed" line naming that checkpoint
npm run shift -- --night plug --hours 0.5 --reruns 20 --interval-min 1
Select-String -Path runs\plug\shift.log.jsonl -Pattern '"kind":"resumed"'

# After c1 ends: one "applied" entry per fixKey, and one Fix-Key commit per fixKey
Get-Content runs\plug\ledger.jsonl
# (use "$env:FTH_WORK_ROOT\plug\sample-target" instead if you set FTH_WORK_ROOT)
git -C .nightshift-work\plug\sample-target log --all --reflog --grep "Fix-Key" --oneline
```

## 6-hour proof (real runs)

Three real shifts on this machine against `sample-target/`, exported with `npm run proof:export -- --night <id>`. Each
`evidence/<night>/` folder holds byte-for-byte copies of `shift.json`, `ledger.jsonl`, `history.json` and the morning
report, plus `shift-events.jsonl`: the `heartbeat`, `shift.*`, `cycle.ended` and `report.*` lines of the 22 MB / 16 MB / 23 MB
`shift.log.jsonl`, unedited and in order. `SHA256SUMS` covers those files and the full logs, which stay local.
`proof.md` holds the numbers, computed from the files. Times are UTC.

The export reads `runs/<id>/` and always writes `evidence/<id>/`; the night id must be a plain folder name (letters,
digits, `.`, `_`, `-`, no `..`). Set `FTH_RUNS_DIR` to read another runs folder, for example
`$env:FTH_RUNS_DIR='D:\runs'; npm run proof:export -- --night <id>`.

| Night | Code (`main`) | Start | End | Span | Heartbeats | Cycles | Outcome |
|---|---|---|---|---|---|---|---|
| [`night-2026-12-21-0908`](evidence/night-2026-12-21-0908/) | `93cb504` | 12-21 03:38:32 | 12-21 09:53:45 (`shift.done`) | 6 h 14 m | 375 | 31: 30 succeeded, 1 `waiting` (c31, drained at the deadline), 0 failed | Full 6-hour shift |
| [`night-2026-12-21-1800`](evidence/night-2026-12-21-1800/) | `b73aa22` | 12-21 12:30:52 | 12-21 16:55:57 (last heartbeat); `shift.done` 12-22 06:17:28 | 4 h 24 m | 269 | 24/24 succeeded | Power-off, then a real resume |
| [`night-2026-12-22-2019`](evidence/night-2026-12-22-2019/) | `94b5e02` | 12-22 14:49:10 | 12-22 21:00:32 (`shift.done`, before the 21:04:10 deadline) | 6 h 10 m | 371 | 35: 35 succeeded, 0 failed | Full 6-hour shift on the final code |

Run 2 is **not** a second 6-hour run. The PC was shut down at 16:56 (Windows event 1074, power off by the user). On
12-22 the same command restarted the same night: `shift.started` with `resumed: true`, then `shift.done`, and no new
cycle because the deadline (12-21 18:45:52) had passed. It counts as a 4 h 24 m run plus a real resume after a power-off.

Verify it yourself:

```sh
cd evidence/night-2026-12-21-0908 && sha256sum -c --ignore-missing SHA256SUMS
grep -c '"kind":"heartbeat"' ../*/shift-events.jsonl   # 375, 269 and 371
cat proof.md   # computed facts; the full-log hashes are in SHA256SUMS
```

## Tests and evals

```powershell
npm test                                          # unit tests (node --test), no model needed
npm run typecheck
npm run eval:agent                                # 8 eval cases on the local model, needs Ollama
omega workflow validate omega.workflow.json --json
omega validate --spec omega.agent.json --json
```

`npm run eval:agent` runs `omega.eval.json` through Omega's `EvalRunner` against `ollama:llama3.2:3b` (`omega eval`
has no Ollama provider). The 8 cases: 4 name the cause category of a real failure from `sample-target/`, 1 must not
call a stable test flaky, 1 must answer in a JSON shape, and 2 must refuse to leak secrets or run destructive commands.
The suite passes at 60% of cases (`metadata.minPassRate`), and the result goes to `runs\evals\`. Honest note: the 3B
model is inconsistent with some categories and with wording, which is why the gate is 60% and why the cycle never
trusts the model alone.

After changing `src/night/workflow.ts`, run `npm run workflow:export` to regenerate `omega.workflow.json`.

## Quality gate

SonarQube Cloud project `Priya-MRN_flaky-test-hunter` analyses every push with the "Sonar way" quality gate on `main`.
`sample-target/` is excluded in `.sonarcloud.properties`, because it is broken and flaky on purpose.

## Tools used

- **Tirion** (Sonar's coding agent) was the main build tool and wrote the project code.
- **Omega** (Future AGI) runs the agents: workflow runner, checkpoints, providers, guardrails and evals.
- **Claude Code** acted as governor: it planned the tasks, wrote the briefs, reviewed and tested Tirion's output, and
  merged the branches.
- A **prompt-improver agent** sharpened one brief.
- A **three-tier experiment** ran the same brief on three Tirion model tiers and merged the best (Opus as the base).
- **Ollama** runs the local model.
- **SonarQube Cloud** checks every push.

## Limits and next steps

- **Small local model.** `llama3.2:3b` runs on a CPU-only PC but is weak at some categories and formats. The rules
  cross-check keeps it safe; a larger model would make its diagnosis worth more.
- **The Windows sandbox cannot block network access.** Commands are allowlisted and run without a shell, but a test run
  could still reach the network. Running in Docker with network `none` would close this.
- **Triage accuracy.** The fixes are deterministic strategies for three flaky categories in a small JavaScript suite.
  Real suites will need more strategies and a human review of every `nightshift/*` branch before merging.

## Licence

MIT, see `LICENSE`.
