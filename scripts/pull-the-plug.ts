import { spawn, type ChildProcess } from 'node:child_process';
import { closeSync, existsSync, openSync, readdirSync, readSync, statSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { atomicWriteFile, readJsonOr } from '../src/night/fsx.js';
import { Ledger } from '../src/night/ledger.js';
import { cyclePaths, fileFromSlug, nightPaths, resolveNightConfig, type NightConfig } from '../src/night/paths.js';
import { cycleFiles, isValidNightId, nightFiles, readSavedCheckpoint, type SavedCheckpoint } from '../src/night/runner.js';
import type { ShiftState } from '../src/night/shift.js';
import { discoverTestFiles, INFRA_EXT, TAP_EXT } from '../src/night/suite.js';
import { git } from '../src/night/workspace.js';
import { PROJECT_ROOT } from '../src/sandbox.js';
import { killTree } from '../src/tools/exec.js';

/**
 * `npm run plug-test`: the automated pull-the-plug test. Starts a shift, kills its whole process tree in the
 * middle of cycle c1, restarts it, and checks that c1 resumed from its checkpoint without redoing work.
 */

const CYCLE = 'c1';
const HOURS = '0.5';
const RERUNS = 20;
const INTERVAL_MIN = '1';
const APPLY_WAIT_MS = 10 * 60_000;
const FALLBACK_MIN_TAPS = 5;
/** The resumed c1 must end before the shift's own 0.5 h deadline; this is only a safety net. */
const CYCLE_WAIT_MS = 40 * 60_000;
const EXIT_WAIT_MS = 30_000;
const POLL_MS = 250;
const APPLY_NODE = 'apply_fixes';
const RERUN_NODE = 'rerun';
const SHIFT_FLAGS = ['night', 'hours', 'reruns', 'interval_min', 'new'];
const FIX_KEY_TRAILER = 'Fix-Key: ';

type LogLine = Record<string, unknown>;
type Status = 'PASS' | 'FAIL';

interface Check {
  readonly id: string;
  readonly name: string;
  readonly status: Status;
  readonly detail: string;
}

/* ---------- small helpers ---------- */

function stamp(now: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
}

function seconds(fromMs: number, toMs: number): string {
  return `${((toMs - fromMs) / 1000).toFixed(1)} s`;
}

function say(line: string): void {
  console.log(`[plug-test] ${line}`);
}

function check(id: string, name: string, ok: boolean, detail: string): Check {
  return { id, name, status: ok ? 'PASS' : 'FAIL', detail };
}

/** npm's own CLI script, run with this Node binary: no shell and no PATH lookup of `npm`. */
function npmCliPath(): string {
  const nodeDir = path.dirname(process.execPath);
  const candidates = [
    process.env.npm_execpath,
    path.join(nodeDir, 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    path.join(nodeDir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
  ];
  const found = candidates.find((file) => file && path.isAbsolute(file) && path.basename(file) === 'npm-cli.js' && existsSync(file));
  if (!found) throw new Error(`npm-cli.js not found (tried ${candidates.filter(Boolean).join(', ')}).`);
  return found;
}

/** Our environment without npm configs that would read as shift flags (see `parseCliFlags`). */
function childEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const flag of SHIFT_FLAGS) delete env[`npm_config_${flag}`];
  return env;
}

function startShift(npmCli: string, nightId: string, fresh: boolean): ChildProcess {
  const args = [npmCli, 'run', 'shift', '--', '--night', nightId, '--hours', HOURS, '--reruns', String(RERUNS), '--interval-min', INTERVAL_MIN];
  if (fresh) args.push('--new');
  say(`start: npm ${args.slice(1).join(' ')}`);
  return spawn(process.execPath, args, {
    cwd: PROJECT_ROOT,
    env: childEnv(),
    shell: false,
    windowsHide: true,
    // Its own process group on POSIX, so the whole tree can be signalled at once.
    detached: process.platform !== 'win32',
    stdio: ['ignore', 'inherit', 'inherit'],
  });
}

function hasExited(child: ChildProcess): boolean {
  return child.exitCode !== null || child.signalCode !== null;
}

/** True when the child exited within `ms`. */
async function waitExit(child: ChildProcess, ms: number): Promise<boolean> {
  for (const until = Date.now() + ms; !hasExited(child) && Date.now() < until; ) await delay(POLL_MS);
  return hasExited(child);
}

/** Reads the shift log as it grows; keeps a partial last line until it is complete. */
class LogTail {
  readonly lines: LogLine[] = [];
  private offset = 0;
  private rest = Buffer.alloc(0);

  constructor(private readonly file: string) {}

  poll(): void {
    if (!existsSync(this.file)) return;
    const size = statSync(this.file).size;
    if (size <= this.offset) return;
    const chunk = Buffer.alloc(size - this.offset);
    const fd = openSync(this.file, 'r');
    try {
      readSync(fd, chunk, 0, chunk.length, this.offset);
    } finally {
      closeSync(fd);
    }
    this.offset = size;
    let data = Buffer.concat([this.rest, chunk]);
    for (let end = data.indexOf(0x0a); end >= 0; end = data.indexOf(0x0a)) {
      const text = data.subarray(0, end).toString('utf8').trim();
      data = data.subarray(end + 1);
      if (text === '') continue;
      try {
        this.lines.push(JSON.parse(text) as LogLine);
      } catch {
        // A line cut short by the kill: not an event.
      }
    }
    this.rest = data;
  }
}

/** Index of the first line at or after `from` for which `test` holds while the shift works on `cycleId`. */
function findInCycle(lines: readonly LogLine[], from: number, cycleId: string, test: (line: LogLine) => boolean): number {
  let current: unknown;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (line.kind === 'cycle.started') current = line.cycleId;
    if (index >= from && current === cycleId && test(line)) return index;
  }
  return -1;
}

function stepStarted(nodeId: string): (line: LogLine) => boolean {
  return (line) => line.kind === 'workflow.step.started' && line.nodeId === nodeId;
}

interface WaitResult<T> {
  readonly value?: T;
  readonly reason: 'found' | 'exited' | 'timeout';
}

async function waitFor<T>(tail: LogTail, child: ChildProcess, timeoutMs: number, probe: (elapsedMs: number) => T | undefined): Promise<WaitResult<T>> {
  const started = Date.now();
  for (;;) {
    tail.poll();
    const value = probe(Date.now() - started);
    if (value !== undefined) return { value, reason: 'found' };
    if (hasExited(child)) return { reason: 'exited' };
    if (Date.now() - started >= timeoutMs) return { reason: 'timeout' };
    await delay(POLL_MS);
  }
}

interface RunRecords {
  readonly taps: number;
  readonly infra: number;
  /** `<run>|<file>` of every record, TAP or infra, in directory order. */
  readonly slots: string[];
}

/** The records `run_suite` wrote under `<tapDir>/<run>/`. Temp files left by a kill are not records. */
function runRecords(tapDir: string): RunRecords {
  const records = { taps: 0, infra: 0, slots: [] as string[] };
  if (!existsSync(tapDir)) return records;
  for (const run of readdirSync(tapDir, { withFileTypes: true })) {
    if (!run.isDirectory() || !/^\d+$/.test(run.name)) continue;
    for (const name of readdirSync(path.join(tapDir, run.name))) {
      const ext = [TAP_EXT, INFRA_EXT].find((suffix) => name.endsWith(suffix));
      if (!ext) continue;
      if (ext === TAP_EXT) records.taps += 1;
      else records.infra += 1;
      records.slots.push(`${Number(run.name)}|${fileFromSlug(name.slice(0, -ext.length))}`);
    }
  }
  return records;
}

function describeCheckpoint(saved: SavedCheckpoint | undefined): string[] {
  if (!saved) return ['no checkpoint was saved before the kill'];
  const { checkpoint } = saved;
  return [
    `checkpoint id:     ${checkpoint.id}`,
    `workflow run:      ${saved.workflowRunId}`,
    `phase:             ${checkpoint.phase}`,
    `superstep:         ${checkpoint.superstep}`,
    `completedNodeIds:  ${checkpoint.completedNodeIds.join(', ') || '(none)'}`,
    `next nodes:        ${checkpoint.nextNodeIds.join(', ') || '(none)'}`,
  ];
}

/* ---------- the checks ---------- */

function checkNoRerun(lines: readonly LogLine[], resumedAt: number, endAt: number, saved: SavedCheckpoint | undefined): Check {
  const name = 'resumed run re-ran no completed node';
  if (!saved || resumedAt < 0) return check('a', name, false, 'no checkpoint or no `resumed` line');
  const completed = new Set(saved.checkpoint.completedNodeIds);
  const ran = lines.slice(resumedAt, endAt < 0 ? undefined : endAt).filter((line) => line.kind === 'workflow.step.started').map((line) => String(line.nodeId));
  const again = ran.filter((nodeId) => completed.has(nodeId));
  return check('a', name, again.length === 0, again.length === 0 ? `after resume ran: ${ran.join(', ') || '(none)'}` : `ran again: ${[...new Set(again)].join(', ')}`);
}

function checkTapFiles(config: NightConfig, nightId: string): Check {
  const name = `${CYCLE} TAP files = reruns x test files`;
  const files = discoverTestFiles(nightPaths(config, nightId).workDir);
  const records = runRecords(cyclePaths(config, nightId, CYCLE).tapDir);
  const expected = new Set(Array.from({ length: RERUNS }, (_, run) => files.map((file) => `${run}|${file}`)).flat());
  const seen = new Map<string, number>();
  for (const slot of records.slots) seen.set(slot, (seen.get(slot) ?? 0) + 1);
  const duplicates = [...seen].filter(([, count]) => count > 1).map(([slot]) => slot);
  const missing = [...expected].filter((slot) => !seen.has(slot));
  const extra = [...seen.keys()].filter((slot) => !expected.has(slot));
  const ok = records.slots.length === expected.size && duplicates.length + missing.length + extra.length === 0;
  const detail = `${RERUNS} x ${files.length} = ${expected.size} expected; found ${records.taps} TAP + ${records.infra} infra record(s)`;
  const problems = [
    duplicates.length ? `duplicates: ${duplicates.join(' ')}` : '',
    missing.length ? `missing: ${missing.join(' ')}` : '',
    extra.length ? `extra: ${extra.join(' ')}` : '',
  ].filter(Boolean);
  return check('b', name, ok, [detail, ...problems].join('; '));
}

async function checkFixes(config: NightConfig, nightId: string): Promise<Check> {
  const name = 'one `applied` ledger entry and one Fix-Key commit per fixKey';
  const ledger = new Ledger(nightPaths(config, nightId).ledgerFile);
  const entries = ledger.all();
  // Every fix that got as far as applied (a later verify may have verified or reverted it).
  const keys = [...new Set(entries.filter((entry) => entry.state === 'applied').map((entry) => entry.fixKey))];
  const { workDir } = nightPaths(config, nightId);
  // --reflog too: verify deletes the branch of a reverted fix, but HEAD's reflog still holds its commit.
  const commitsMatching = async (text: string) =>
    (await git(config, workDir, ['log', '--all', '--reflog', '--fixed-strings', `--grep=${text}`, '--format=%H'])).split('\n').filter(Boolean);
  const problems: string[] = [];
  for (const fixKey of keys) {
    const applied = entries.filter((entry) => entry.fixKey === fixKey && entry.state === 'applied').length;
    const commits = (await commitsMatching(`${FIX_KEY_TRAILER}${fixKey}`)).length;
    if (applied !== 1 || commits !== 1) problems.push(`${fixKey}: ${applied} applied, ${commits} commit(s)`);
  }
  const allCommits = (await commitsMatching(FIX_KEY_TRAILER)).length;
  if (allCommits !== keys.length) problems.push(`${allCommits} Fix-Key commit(s) for ${keys.length} applied fixKey(s)`);
  const states = keys.map((fixKey) => ledger.get(fixKey)?.state ?? '?');
  const detail = keys.length === 0 ? 'no fix was applied in this run (nothing to double-apply)' : `${keys.length} fixKey(s), ${allCommits} Fix-Key commit(s); now ${states.join(', ')}`;
  return check('c', name, problems.length === 0, problems.length === 0 ? detail : problems.join('; '));
}

function checkResumedLine(line: LogLine | undefined, saved: SavedCheckpoint | undefined): Check {
  const name = '`resumed` log line names the checkpoint';
  if (!line) return check('d', name, false, 'no `resumed` line for c1 after the restart');
  const ok = saved !== undefined && line.checkpointId === saved.checkpoint.id;
  return check('d', name, ok, `resumed at superstep ${String(line.superstep)} from checkpoint ${String(line.checkpointId)}${ok ? '' : ` (saved: ${saved?.checkpoint.id ?? 'none'})`}`);
}

function checkFinalStatus(line: LogLine | undefined): Check {
  const status = line ? String(line.status) : 'never ended';
  return check('e', `final ${CYCLE} status is succeeded`, status === 'succeeded', `cycle.ended status: ${status}`);
}

/* ---------- the test ---------- */

interface Timings {
  readonly label: string;
  readonly atMs: number;
}

async function stopGracefully(child: ChildProcess, shiftFile: string): Promise<string> {
  if (process.platform !== 'win32' && child.pid !== undefined) {
    try {
      process.kill(-child.pid, 'SIGINT');
    } catch {
      // Already gone.
    }
    if (await waitExit(child, EXIT_WAIT_MS)) return 'SIGINT to the process group (drain)';
  } else {
    // Windows cannot send Ctrl+C to a child without a shared console: stop only once nothing is in flight.
    for (const until = Date.now() + EXIT_WAIT_MS; Date.now() < until; await delay(POLL_MS)) {
      if (readJsonOr<Partial<ShiftState>>(shiftFile, {}).phase !== 'running') break;
    }
  }
  const phase = String(readJsonOr<Partial<ShiftState>>(shiftFile, {}).phase);
  await killTree(child.pid);
  await waitExit(child, EXIT_WAIT_MS);
  return process.platform === 'win32' ? `tree kill while the shift was ${phase} between cycles (no SIGINT on Windows)` : 'tree kill after SIGINT timed out';
}

function renderResult(nightId: string, trigger: string, checkpoint: string[], checks: readonly Check[], timings: readonly Timings[], stopMethod: string): string {
  const startMs = timings[0]?.atMs ?? 0;
  const lines = [
    `# Pull-the-plug test: night ${nightId}`,
    '',
    `Command: \`npm run shift -- --night ${nightId} --hours ${HOURS} --reruns ${RERUNS} --interval-min ${INTERVAL_MIN} --new\`, killed, then restarted without \`--new\`.`,
    `Platform: ${process.platform}. Trigger: ${trigger}. Stop after ${CYCLE}: ${stopMethod}.`,
    '',
    '## Checkpoint at the kill',
    '',
    '```text',
    ...checkpoint,
    '```',
    '',
    '## Checks',
    '',
    '| Check | Result | Detail |',
    '|---|---|---|',
    ...checks.map((item) => `| ${item.id}. ${item.name} | ${item.status} | ${item.detail.replaceAll('|', '\\|')} |`),
    '',
    '## Timings',
    '',
    '| Event | Time | Since start |',
    '|---|---|---|',
    ...timings.map((item) => `| ${item.label} | ${new Date(item.atMs).toISOString()} | ${seconds(startMs, item.atMs)} |`),
    '',
    `Overall: ${checks.every((item) => item.status === 'PASS') ? 'PASS' : 'FAIL'}`,
    '',
  ];
  return lines.join('\n');
}

async function main(): Promise<number> {
  const nightId = `plug-${stamp(new Date())}`;
  if (!isValidNightId(nightId)) throw new Error(`Bad night id ${nightId}`);
  const config = resolveNightConfig();
  const files = nightFiles(config.runsDir, nightId);
  const checkpointFile = cycleFiles(config.runsDir, nightId, CYCLE).checkpointFile;
  const tapDir = cyclePaths(config, nightId, CYCLE).tapDir;
  const npmCli = npmCliPath();
  say(`night ${nightId}; runs ${config.runsDir}; work root ${config.workRoot}`);

  const timings: Timings[] = [{ label: 'first shift started', atMs: Date.now() }];
  const mark = (label: string) => timings.push({ label, atMs: Date.now() });
  const tail = new LogTail(files.shiftLog);
  let child = startShift(npmCli, nightId, true);
  try {
    // 3. Wait for apply_fixes in c1; after 10 min fall back to the rerun step with enough TAP files.
    const triggered = await waitFor(tail, child, Number.POSITIVE_INFINITY, (elapsedMs) => {
      if (findInCycle(tail.lines, 0, CYCLE, stepStarted(APPLY_NODE)) >= 0) return `workflow.step.started ${APPLY_NODE} in ${CYCLE}`;
      if (elapsedMs < APPLY_WAIT_MS || findInCycle(tail.lines, 0, CYCLE, stepStarted(RERUN_NODE)) < 0) return undefined;
      const taps = runRecords(tapDir).taps;
      return taps >= FALLBACK_MIN_TAPS ? `fallback: ${RERUN_NODE} in ${CYCLE} with ${taps} TAP files (no ${APPLY_NODE} within 10 min)` : undefined;
    });
    if (!triggered.value) throw new Error(`the first shift ${triggered.reason} before the trigger fired`);
    const trigger = triggered.value;
    mark(`trigger: ${trigger}`);
    say(`trigger fired: ${trigger}`);

    // 4. Pull the plug: the whole tree, hard.
    await killTree(child.pid);
    if (!(await waitExit(child, EXIT_WAIT_MS))) throw new Error('the shift tree did not die after the kill');
    mark('process tree killed');
    say(`killed pid ${String(child.pid)} and its tree`);

    // 5. The checkpoint the restart will resume from.
    const saved = readSavedCheckpoint(checkpointFile);
    const checkpoint = describeCheckpoint(saved);
    for (const line of checkpoint) say(line);

    // 6. Restart without --new and wait for c1 to end.
    tail.poll();
    const restartAt = tail.lines.length;
    child = startShift(npmCli, nightId, false);
    mark('shift restarted');
    const ended = await waitFor(tail, child, CYCLE_WAIT_MS, () => {
      const index = findInCycle(tail.lines, restartAt, CYCLE, (line) => line.kind === 'cycle.ended');
      return index >= 0 ? index : undefined;
    });
    mark(`${CYCLE} ${ended.value === undefined ? `did not end (${ended.reason})` : 'ended'}`);
    const stopMethod = hasExited(child) ? 'the shift had already exited' : await stopGracefully(child, files.shiftFile);
    mark('shift stopped');

    // 7. The checks.
    tail.poll();
    const resumedAt = tail.lines.findIndex((line, index) => index >= restartAt && line.kind === 'resumed' && line.cycleId === CYCLE);
    const endLine = ended.value === undefined ? undefined : tail.lines[ended.value];
    const checks = [
      checkNoRerun(tail.lines, resumedAt, ended.value ?? -1, saved),
      checkTapFiles(config, nightId),
      await checkFixes(config, nightId),
      checkResumedLine(resumedAt >= 0 ? tail.lines[resumedAt] : undefined, saved),
      checkFinalStatus(endLine),
    ];

    const result = renderResult(nightId, trigger, checkpoint, checks, timings, stopMethod);
    const resultFile = path.join(files.runDir, 'plug-test-result.md');
    atomicWriteFile(resultFile, result);
    console.log(`\n${result}`);
    say(`wrote ${resultFile}`);
    return checks.every((item) => item.status === 'PASS') ? 0 : 1;
  } finally {
    if (!hasExited(child)) await killTree(child.pid);
  }
}

main().then(
  (code) => process.exit(code),
  (error: unknown) => {
    console.error(`[plug-test] FAIL: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  },
);
