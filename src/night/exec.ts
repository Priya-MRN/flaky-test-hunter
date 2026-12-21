import path from 'node:path';
import { PROJECT_ROOT, SandboxError, isInside, realSandboxRoot, resolveSandboxPath } from '../sandbox.js';
import { deniedGitOption, gitExecutable, runProcess, type Invocation, type ProcessResult } from '../tools/exec.js';

/**
 * Internal command runner for the night-shift workflow tools. It is never exposed to the model:
 * the tools build every argument list themselves, and this module refuses anything else.
 */

/** Default work root: `<project>/.nightshift-work` (git-ignored). */
export const DEFAULT_WORK_ROOT = path.join(PROJECT_ROOT, '.nightshift-work');
export const DEFAULT_COMMAND_TIMEOUT_MS = 120_000;

/** Where the disposable clones live: env `FTH_WORK_ROOT`, else {@link DEFAULT_WORK_ROOT}. */
export function defaultWorkRoot(): string {
  const fromEnv = process.env.FTH_WORK_ROOT?.trim();
  return path.resolve(fromEnv || DEFAULT_WORK_ROOT);
}

/** Where run records live: env `FTH_RUNS_DIR`, else `<project>/runs`. */
export function defaultRunsDir(): string {
  const fromEnv = process.env.FTH_RUNS_DIR?.trim();
  return path.resolve(fromEnv || path.join(PROJECT_ROOT, 'runs'));
}

const GIT_SUBCOMMANDS = new Set(['init', 'add', 'commit', 'switch', 'checkout', 'branch', 'status', 'diff', 'rev-parse', 'log', 'restore', 'config']);
/** Options that read a file from anywhere (commit message or template files). */
const GIT_EXTRA_DENIED = ['-F', '--file', '-t', '--template'];
const GIT_CONFIG_KEYS = new Set(['user.name', 'user.email']);
const NODE_FLAGS = new Set(['--test-reporter=tap', '--test-isolation=none']);
/** Keeps the user's global/system git config (hooks, signing, autocrlf) out of the clone. */
const GIT_ENV: Readonly<Record<string, string>> = { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0' };

export type WorkCommand = 'node' | 'git';

export interface WorkCommandRequest {
  readonly cmd: WorkCommand;
  readonly args: readonly string[];
  /** Must resolve inside the work root. */
  readonly cwd: string;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

function refuse(message: string): never {
  throw new SandboxError(message);
}

function checkInit(rest: readonly string[]): void {
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    if (arg === '-q' || arg === '--quiet' || arg.startsWith('--initial-branch=')) continue;
    if (arg === '-b' && rest[i + 1] !== undefined && !rest[i + 1].startsWith('-')) {
      i += 1;
      continue;
    }
    refuse(`git init argument "${arg}" is not allowed: only -q and -b <branch> (the cwd is the repository).`);
  }
}

function checkConfig(rest: readonly string[]): void {
  const args = rest[0] === '--local' ? rest.slice(1) : rest;
  if (args.length !== 2 || !GIT_CONFIG_KEYS.has(args[0])) {
    refuse('git config is only allowed as "config [--local] user.name|user.email <value>".');
  }
}

async function checkNodeArgs(cwd: string, args: readonly string[]): Promise<void> {
  if (args[0] !== '--test') refuse('This node call is not allowed: use "node --test [test files]".');
  for (const arg of args.slice(1)) {
    if (NODE_FLAGS.has(arg)) continue;
    if (arg.startsWith('-')) refuse(`node option "${arg}" is not allowed.`);
    await resolveSandboxPath(cwd, arg, { mustExist: true });
  }
}

function checkGitArgs(args: readonly string[]): void {
  const subcommand = args[0] ?? '';
  // args[0] must be the subcommand, so nothing (-c, -C, --git-dir, --work-tree) can come before it.
  if (!GIT_SUBCOMMANDS.has(subcommand)) refuse(`git "${subcommand}" is not allowed.`);
  const rest = args.slice(1);
  const denied = deniedGitOption(rest, GIT_EXTRA_DENIED);
  if (denied) refuse(`git option "${denied}" is not allowed.`);
  if (subcommand === 'init') checkInit(rest);
  if (subcommand === 'config') checkConfig(rest);
}

/** Validates a request and returns what to spawn and the real cwd. Throws a SandboxError otherwise. */
export async function planWorkCommand(workRoot: string, request: Omit<WorkCommandRequest, 'timeoutMs' | 'signal'>): Promise<{ invocation: Invocation; cwd: string }> {
  const root = await realSandboxRoot(workRoot);
  const cwd = await realSandboxRoot(request.cwd);
  if (!isInside(root, cwd)) refuse(`cwd "${request.cwd}" is outside the work root.`);
  const args = [...request.args];
  if (request.cmd === 'node') {
    await checkNodeArgs(cwd, args);
    return { invocation: { file: process.execPath, args }, cwd };
  }
  if (request.cmd === 'git') {
    checkGitArgs(args);
    return { invocation: { file: gitExecutable(), args, env: GIT_ENV }, cwd };
  }
  return refuse(`Command "${String(request.cmd)}" is not allowed.`);
}

/** Runs an allowlisted command (no shell, scrubbed env, timeout with tree kill, capped output). */
export async function runWorkCommand(workRoot: string, request: WorkCommandRequest): Promise<ProcessResult> {
  const { invocation, cwd } = await planWorkCommand(workRoot, request);
  return runProcess(invocation, cwd, request.timeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS, request.signal);
}
