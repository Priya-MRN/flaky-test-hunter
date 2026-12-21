# Handover: Flaky Test Hunter

Last updated: 2026-12-21. Read this first when picking the project up in a new session. `README.md` explains the project and every command; this file is the working state.

## What this is

A personal project (not JKZ/PSC work, so no Jira ticket), entered in the WeMakeDevs Night Shift hackathon. It is an Omega overnight crew: it reruns a test suite, finds flaky tests, diagnoses them, fixes them on `nightshift/*` branches of a disposable clone, verifies the fix and writes a morning report.

- Folder: `D:\LaravelProjectsWithDocker\income_stream\flaky-test-hunter`
- GitHub: https://github.com/Priya-MRN/flaky-test-hunter.git (set as `origin`)
- Tools: Omega v1.5.0 (`omega`), Ollama v0.40.22. Tirion wrote the code; Claude Code governed (briefs, reviews, merges).

## State right now

| Area | State |
|---|---|
| Model | `ollama:llama3.2:3b`, free and local, no API key (`CREW_MODEL` in `src/night/workflow.ts`, and `omega.agent.json`). |
| Crew workflow | Built: 8 crew members (2 agents, 6 tool workers), cycle `prepare -> rerun -> classify -> diagnose -> plan_fixes -> apply_fixes -> verify -> report -> brief`, checkpoint after every step. `omega.workflow.json` is exported from it (`npm run workflow:export`) and validates. |
| Night tools | Built in `src/night/tools.ts`: clone, reruns, classifier, fix planner with rules cross-check, fixer on `nightshift/*` branches, verifier, reports. Fix ledger `runs/<night>/ledger.jsonl`. |
| Sandbox tools | The four `terminal_*` tools in `tools.ts` / `src/tools/` are real and sandboxed to `sample-target/` (no longer stubs). |
| CLIs | `npm run cycle`, `npm run shift`, `npm run plug-test` (automated pull-the-plug test). |
| Tests | `npm test` (unit tests in `test/` and `test/night/`). |
| Evals | `omega.eval.json` has 8 real cases (diagnosis, stable, JSON format, 2 safety); `npm run eval:agent` runs them on Ollama with a 60% gate. |
| Quality gate | SonarQube Cloud, "Sonar way" on `main`, `sample-target/` excluded. |
| Docs | `README.md` rewritten for the hackathon submission on 2026-12-21. |
| Git | Repo is **public**, MIT licence. Work is done on `tirion/lane-*` branches and merged into `main`. |
| First-run posture | 82%. "Proof gates" and "Release packet" still need review (only needed for an Omega release, not for the hackathon). |

## Gotchas

- **Ollama must be running.** After a reboot, start the Ollama app before `npm start` or Studio.
- **`omega run` needs flags.** It won't pick Ollama from the spec alone:
  `omega run --spec omega.agent.json --backend ollama --model llama3.2:3b --input "..."`
- **`omega eval` has no Ollama provider.** Use `npm run eval:agent` instead.
- **The 3B model is weak with tools.** In tests it printed tool calls as plain text instead of making them, and made up repo details. That is why the crew agents get no tools and the rules cross-check the triage agent.
- **Set `FTH_WORK_ROOT`.** Without it the clones go to the fixed default in `src/night/exec.ts` (`D:/LaravelProjectsWithDocker/income_stream/nightshift-work`), which only exists on this PC.
- **PowerShell drops the `--`** of `npm run shift -- --night x`. `src/night/cli.ts` handles it, so the flags still work.
- **PC limits:** 15.9 GB RAM, Intel HD 4600 graphics, so only small local models are practical.
- **Claude subscription route not finished.** `omega login claude --oauth` failed because Omega can't use the `claude.cmd` npm shim. The fix is to pass the real binary:
  `omega login claude --oauth --claude-bin "$env:APPDATA\npm\node_modules\@anthropic-ai\claude-code\bin\claude.exe"`
  Not run. It is unconfirmed whether this can power the agent or only `omega chat`. It would also bill whichever Claude account is signed in.
- **Studio is not a sandbox.** It runs the project's code with your own files, network and environment. On Windows the local sandbox can't block network access (`omega doctor` warning).
- **Secrets:** `.omega/studio.key` and `.env` are git-ignored. Check `.env.example` and `.omega/` for secrets before the first commit.

## Unrelated files in this folder

None now. On 2026-12-20 the stock-list files (`handwritten-stock-list.txt`, `diary-stock-list.xlsx`, `ssm-stock-list.xlsx`, `missing-orders-check.xlsx`) were moved to `D:\LaravelProjectsWithDocker\income_stream\puvi`, outside this project.

## Next steps (open items for the submission)

1. **Final 6-hour run log:** run `npm run shift -- --night <id> --hours 6.25 --reruns 20 --interval-min 10 --new` overnight and keep `runs/<id>/shift.log.jsonl` and `morning-report.md` as evidence.
2. **Demo video:** show the crew, one cycle, the morning report and the pull-the-plug test.
3. **Submission form:** fill it in, linking the GitHub repo and the SonarQube Cloud project.

Pushing to `origin` still needs a yes from the owner first.

## Commands

```bash
omega doctor                                  # check setup
npm start                                     # run the agent once
omega dev                                     # open Studio in the browser
npm test
npm run typecheck
npm run cycle -- --night demo --reruns 5      # one crew cycle
npm run plug-test                             # automated pull-the-plug test
npm run eval:agent                            # evals on Ollama
omega validate --spec omega.agent.json --json
omega workflow validate omega.workflow.json --json
omega first-run status --json                 # what's left before release
```

Studio link with the key (Git Bash, in this folder):
`echo "http://127.0.0.1:4191/#t=$(cat .omega/studio.key)"`

Studio docs: https://docs.futureagi.com/docs/omega/components/studio
