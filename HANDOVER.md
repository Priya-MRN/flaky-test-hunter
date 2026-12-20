# Handover: Flaky Test Hunter

Last updated: 2026-12-20. Read this first when picking the project up in a new session.

## What this is

A personal learning project (not JKZ/PSC work, so no Jira ticket). It is an Omega agent, scaffolded by `omega init`, meant to become an "overnight crew": rerun a test suite, find flaky tests, diagnose them, fix them and verify the fix.

- Folder: `D:\LaravelProjectsWithDocker\income_stream\flaky-test-hunter`
- GitHub: https://github.com/Priya-MRN/flaky-test-hunter.git (set as `origin`)
- Tools: Omega v1.5.0 (`omega`), Ollama v0.40.22. Tirion v0.5.0 is also installed but not used here.

## State right now

| Area | State |
|---|---|
| Model | `ollama:llama3.2:3b`, free and local, no API key. Set in `omega.agent.json` and in the agent copy inside `omega.workflow.json`. |
| `quickstart.ts` | Builds the provider from the spec's model (it used to be hard-wired to `echo`). |
| `npm start` | Worked on 2026-12-19: type check passed and the model gave a real answer. |
| Studio (`omega dev`) | Worked on 2026-12-19 at http://127.0.0.1:4191/. Not running now. |
| Tools | All four in `tools.ts` (`terminal_exec`, `terminal_read`, `terminal_write`, `terminal_list`) are still **stubs**: they return "stubbed" and do nothing. |
| Evals | `omega.eval.json` still checks for the text "Echo:", so every case will fail with the real model. Not run. |
| Workflow | One step: input → agent → output. |
| Git | First commit `85df2fa` pushed to `main` on 2026-12-20. Repo is **public**, MIT licence. |
| First-run posture | 82%. "Proof gates" and "Release packet" still need review. |

## Gotchas

- **Ollama must be running.** After a reboot, start the Ollama app before `npm start` or Studio.
- **`omega run` needs flags.** It won't pick Ollama from the spec alone:
  `omega run --spec omega.agent.json --backend ollama --model llama3.2:3b --input "..."`
- **The 3B model is weak with tools.** In tests it printed tool calls as plain text instead of making them, and made up repo details. Expect to outgrow it.
- **PC limits:** 15.9 GB RAM, Intel HD 4600 graphics, so only small local models are practical.
- **Claude subscription route not finished.** `omega login claude --oauth` failed because Omega can't use the `claude.cmd` npm shim. The fix is to pass the real binary:
  `omega login claude --oauth --claude-bin "$env:APPDATA\npm\node_modules\@anthropic-ai\claude-code\bin\claude.exe"`
  Not run. It is unconfirmed whether this can power the agent or only `omega chat`. It would also bill whichever Claude account is signed in.
- **Studio is not a sandbox.** It runs the project's code with your own files, network and environment. On Windows the local sandbox can't block network access (`omega doctor` warning).
- **Secrets:** `.omega/studio.key` and `.env` are git-ignored. Check `.env.example` and `.omega/` for secrets before the first commit.

## Unrelated files in this folder

None now. On 2026-12-20 the stock-list files (`handwritten-stock-list.txt`, `diary-stock-list.xlsx`, `ssm-stock-list.xlsx`, `missing-orders-check.xlsx`) were moved to `D:\LaravelProjectsWithDocker\income_stream\puvi`, outside this project.

## Next steps (agreed plan)

1. ~~Connect a real model~~ (done: Ollama).
2. **Make a tiny practice target:** a small folder with 3 or 4 tests, one of them flaky on purpose (for example, it fails at random).
3. **Make `terminal_exec` real** so the agent can run that suite. Then ask it in Studio: "run the tests 10 times and tell me which ones fail sometimes". To move a tool from stub to real, replace it in `tools.ts` and delete its entry from `omega.capabilities.json`.
4. **Make the other three tools real:** read, then list, then write last (it changes files).
5. **Rewrite the evals** with real checks, such as "the agent names the flaky test".
6. Only then: overnight runs, release checks (`omega first-run status --json`) and deploy.

Also open: make the first commit and push to `origin` (needs a yes from the owner first).

## Commands

```bash
omega doctor                                  # check setup
npm start                                     # run the agent once
omega dev                                     # open Studio in the browser
npm run typecheck
omega validate --spec omega.agent.json --json
omega workflow validate omega.workflow.json --json
omega first-run status --json                 # what's left before release
```

Studio link with the key (Git Bash, in this folder):
`echo "http://127.0.0.1:4191/#t=$(cat .omega/studio.key)"`

Studio docs: https://docs.futureagi.com/docs/omega/components/studio
