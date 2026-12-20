import { cpSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { SandboxError, deniedSegmentReason, isInside, resolveSandboxPath, sha256 } from '../sandbox.js';
import type { ProcessResult } from '../tools/exec.js';
import { runWorkCommand } from './exec.js';
import { atomicWriteJson, readJsonOr } from './fsx.js';
import { nightPaths, type NightConfig } from './paths.js';

export const MAIN_BRANCH = 'main';
const GIT_TIMEOUT_MS = 60_000;
const GIT_USER = { name: 'Night Shift', email: 'nightshift@localhost' } as const;

export function gitTry(config: NightConfig, workDir: string, args: readonly string[]): Promise<ProcessResult> {
  return runWorkCommand(config.workRoot, { cmd: 'git', args, cwd: workDir, timeoutMs: GIT_TIMEOUT_MS });
}

/** Runs git and returns trimmed stdout; throws with git's message on a non-zero exit. */
export async function git(config: NightConfig, workDir: string, args: readonly string[]): Promise<string> {
  const result = await gitTry(config, workDir, args);
  if (result.exitCode !== 0) {
    throw new Error(`git ${args[0]} failed (exit ${String(result.exitCode)}): ${(result.stderr || result.stdout).trim().slice(0, 300)}`);
  }
  return result.stdout.trim();
}

export async function branchExists(config: NightConfig, workDir: string, branch: string): Promise<boolean> {
  return (await gitTry(config, workDir, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`])).exitCode === 0;
}

/**
 * Puts the clone back on a clean `main` (a crash may have left it on a fix branch with edits;
 * the clone is disposable and only ever holds the tools' own changes) and checks that `main`
 * still holds just the baseline commit. Returns the baseline sha.
 */
export async function ensureCleanMain(config: NightConfig, workDir: string): Promise<string> {
  await git(config, workDir, ['checkout', '-q', '-f', MAIN_BRANCH]);
  const status = await git(config, workDir, ['status', '--porcelain']);
  if (status !== '') throw new Error(`The work clone has untracked or changed files on ${MAIN_BRANCH}: ${status.slice(0, 200)}`);
  const subjects = await git(config, workDir, ['log', '--format=%s', MAIN_BRANCH]);
  if (subjects !== 'baseline') throw new Error(`${MAIN_BRANCH} of the work clone must hold only the baseline commit.`);
  return git(config, workDir, ['rev-parse', MAIN_BRANCH]);
}

export interface Workspace {
  workDir: string;
  baseSha: string;
}

/** Copies the source suite into a fresh clone and commits `baseline`; on a later call, only verifies. */
export async function prepareWorkspace(config: NightConfig, nightId: string): Promise<Workspace & { created: boolean }> {
  const paths = nightPaths(config, nightId);
  const workDir = paths.workDir;
  if (!isInside(config.workRoot, workDir)) throw new SandboxError('The work clone must be inside the work root.');
  mkdirSync(workDir, { recursive: true });
  const prepared = existsSync(path.join(workDir, '.git')) && (await branchExists(config, workDir, MAIN_BRANCH));
  if (!prepared) {
    // Also completes a prepare that crashed halfway: every step below is safe to repeat.
    cpSync(config.sourceDir, workDir, {
      recursive: true,
      force: true,
      filter: (source) => source === config.sourceDir || !deniedSegmentReason(path.basename(source), true),
    });
    await git(config, workDir, ['init', '-q', '-b', MAIN_BRANCH]);
    await git(config, workDir, ['config', '--local', 'user.name', GIT_USER.name]);
    await git(config, workDir, ['config', '--local', 'user.email', GIT_USER.email]);
    await git(config, workDir, ['add', '-A']);
    await git(config, workDir, ['commit', '-q', '-m', 'baseline']);
  }
  const baseSha = await ensureCleanMain(config, workDir);
  atomicWriteJson(paths.workspaceFile, { nightId, workDir, baseSha });
  return { workDir, baseSha, created: !prepared };
}

/** The prepared clone of a night; throws when prepare_workspace has not run. */
export function readWorkspace(config: NightConfig, nightId: string): Workspace {
  const paths = nightPaths(config, nightId);
  const saved = readJsonOr<Partial<Workspace>>(paths.workspaceFile, {});
  if (typeof saved.baseSha !== 'string' || !existsSync(path.join(paths.workDir, '.git'))) {
    throw new Error(`Night "${nightId}" has no prepared workspace; run prepare_workspace first.`);
  }
  return { workDir: paths.workDir, baseSha: saved.baseSha };
}

/** Reads a file of the clone, refusing paths that leave it. */
export async function readCloneFile(workDir: string, relative: string): Promise<string> {
  const target = await resolveSandboxPath(workDir, relative, { mustExist: true });
  return readFileSync(target.absolute, 'utf8');
}

/** sha256 of a test file on `main`, which never moves from the baseline commit. */
export async function baselineFileSha(workDir: string, relative: string): Promise<string> {
  return sha256(await readCloneFile(workDir, relative));
}
