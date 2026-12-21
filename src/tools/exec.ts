import { spawn } from "node:child_process";
import { statSync } from "node:fs";
import path from "node:path";
import { tool, type JsonObject, type ToolDefinition } from "@future-agi/omega-core";
import {
  SandboxError,
  optionalInteger,
  readRoot,
  realSandboxRoot,
  requireString,
  requireStringArray,
  resolveSandboxPath,
  sandboxAnnotations,
  toolResult,
  type SandboxRootSource
} from "../sandbox.js";

export const MAX_TIMEOUT_MS = 120_000;
export const DEFAULT_TIMEOUT_MS = 60_000;
export const OUTPUT_CAP_CHARS = 20_000;
const ENV_ALLOWLIST = ["PATH", "SystemRoot", "TEMP", "TMP", "HOME", "USERPROFILE"] as const;
const GIT_SUBCOMMANDS = new Set(["status", "diff", "log"]);
/** git options that write files, run helpers or read outside the repository. */
const GIT_DENIED_OPTIONS = ["--output", "--ext-diff", "--textconv", "--no-index", "-O", "--exec", "--upload-pack", "--git-dir", "--work-tree"];

export interface Invocation {
  readonly file: string;
  readonly args: string[];
  /** Extra variables on top of the scrubbed environment. */
  readonly env?: Readonly<Record<string, string>>;
}

/** The first git option in `args` that writes files, runs helpers or reads outside the repository. */
export function deniedGitOption(args: readonly string[], extra: readonly string[] = []): string | undefined {
  const denied = [...GIT_DENIED_OPTIONS, ...extra];
  return args.find((arg) => denied.some((option) => arg === option || arg.startsWith(`${option}=`) || (option === "-O" && arg.startsWith("-O"))));
}

/** Windows install locations of git: an environment variable naming a base folder, and the path under it. */
const WINDOWS_GIT_LOCATIONS: readonly (readonly [string, string])[] = [
  ["ProgramFiles", "Git\\cmd\\git.exe"],
  ["ProgramFiles", "Git\\bin\\git.exe"],
  ["ProgramFiles(x86)", "Git\\cmd\\git.exe"],
  ["LOCALAPPDATA", "Programs\\Git\\cmd\\git.exe"]
];
const POSIX_GIT_LOCATIONS: readonly string[] = ["/usr/bin/git", "/usr/local/bin/git", "/opt/homebrew/bin/git"];

function isFile(file: string): boolean {
  try {
    return statSync(file).isFile();
  } catch {
    return false;
  }
}

/** The fixed absolute locations where git is looked for on `platform`, in order. */
export function gitCandidates(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string[] {
  if (platform !== "win32") return [...POSIX_GIT_LOCATIONS];
  return WINDOWS_GIT_LOCATIONS.flatMap(([variable, relative]) => {
    const base = env[variable]?.trim();
    return base && path.win32.isAbsolute(base) ? [path.win32.join(base, relative)] : [];
  });
}

/**
 * Finds git without spawning anything by name (so no PATH lookup): env `GIT_EXE` (an absolute path
 * of an existing file) wins, else the first of {@link gitCandidates} that exists.
 */
export function findGit(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform, exists: (file: string) => boolean = isFile): string {
  const pathApi = platform === "win32" ? path.win32 : path.posix;
  const fromEnv = env.GIT_EXE?.trim();
  if (fromEnv) {
    if (!pathApi.isAbsolute(fromEnv) || !exists(fromEnv)) throw new SandboxError(`GIT_EXE "${fromEnv}" must be the absolute path of an existing file.`);
    return fromEnv;
  }
  const candidates = gitCandidates(env, platform);
  const found = candidates.find((file) => exists(file));
  if (found) return found;
  throw new SandboxError(`git was not found in any fixed location (${candidates.join(", ") || "none"}); set GIT_EXE to the absolute path of git.`);
}

let gitPath: string | undefined;

/** Absolute path of git, resolved once per process by {@link findGit} instead of on every call. */
export function gitExecutable(): string {
  gitPath ??= findGit();
  return gitPath;
}

/** Absolute path of taskkill.exe under the Windows system folder, never a PATH lookup. */
function taskkillExecutable(): string {
  const systemRoot = process.env.SystemRoot?.trim();
  const base = systemRoot && path.win32.isAbsolute(systemRoot) ? systemRoot : "C:\\Windows";
  return path.win32.join(base, "System32", "taskkill.exe");
}

/** Checks a request against the allowlist and returns what to spawn. Throws for anything else. */
export async function planInvocation(root: string, command: string, args: string[]): Promise<Invocation> {
  if (command === "node") {
    if (args[0] !== "--test") throw new SandboxError('This node call is not allowed: use "node --test [test files inside the sandbox]".');
    for (const arg of args.slice(1)) {
      if (arg.startsWith("-")) throw new SandboxError(`node option "${arg}" is not allowed; only test file paths may follow --test.`);
      await resolveSandboxPath(root, arg, { mustExist: true });
    }
    // The running Node binary, not a PATH lookup, so a planted "node" cannot be picked up.
    return { file: process.execPath, args };
  }
  if (command === "git") {
    if (!GIT_SUBCOMMANDS.has(args[0] ?? "")) throw new SandboxError("This git call is not allowed: use git status, diff or log.");
    const denied = deniedGitOption(args.slice(1));
    if (denied) throw new SandboxError(`git option "${denied}" is not allowed.`);
    return { file: gitExecutable(), args };
  }
  throw new SandboxError(`Command "${command}" is not allowed. Allowed: node --test, git status|diff|log.`);
}

function sandboxEnv(extra: Readonly<Record<string, string>> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...extra };
  for (const key of ENV_ALLOWLIST) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  return env;
}

/**
 * Kills a process and all its children hard: `taskkill /T /F` on Windows, SIGKILL to its process group
 * elsewhere (the process must have been spawned `detached`). Resolves once the kill has been delivered.
 */
export function killTree(pid: number | undefined): Promise<void> {
  return new Promise((resolve) => {
    if (pid === undefined) {
      resolve();
      return;
    }
    if (process.platform === "win32") {
      spawn(taskkillExecutable(), ["/pid", String(pid), "/T", "/F"], { shell: false, windowsHide: true, stdio: "ignore" })
        .on("error", () => resolve())
        .on("exit", () => resolve());
      return;
    }
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      // Already gone.
    }
    resolve();
  });
}

class CappedText {
  text = "";
  truncated = false;
  append(chunk: string): void {
    const room = OUTPUT_CAP_CHARS - this.text.length;
    if (chunk.length > room) this.truncated = true;
    if (room > 0) this.text += chunk.slice(0, room);
  }
}

export interface ProcessResult extends JsonObject {
  exitCode: number | null;
  signal: string | null;
  timedOut: boolean;
  durationMs: number;
  stdout: string;
  stderr: string;
  truncated: boolean;
}

/** Spawns without a shell in `cwd` with a scrubbed env, kills the tree on timeout and caps output. */
export function runProcess(invocation: Invocation, cwd: string, timeoutMs: number, signal?: AbortSignal): Promise<ProcessResult> {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const stdout = new CappedText();
    const stderr = new CappedText();
    let timedOut = false;
    let settled = false;
    const child = spawn(invocation.file, invocation.args, {
      cwd,
      env: sandboxEnv(invocation.env),
      shell: false,
      windowsHide: true,
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"]
    });
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => stdout.append(chunk));
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => stderr.append(chunk));

    let fallback: NodeJS.Timeout | undefined;
    const stop = () => {
      void killTree(child.pid);
      // If a grandchild keeps the pipes open, settle anyway shortly after the kill.
      fallback = setTimeout(() => finish(null, "SIGKILL"), 5_000);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      stop();
    }, timeoutMs);
    const onAbort = () => stop();
    signal?.addEventListener("abort", onAbort, { once: true });

    const finish = (exitCode: number | null, exitSignal: string | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (fallback) clearTimeout(fallback);
      signal?.removeEventListener("abort", onAbort);
      resolve({
        exitCode,
        signal: exitSignal,
        timedOut,
        durationMs: Date.now() - started,
        stdout: stdout.text,
        stderr: stderr.text,
        truncated: stdout.truncated || stderr.truncated
      });
    };
    child.on("error", (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new SandboxError(`Could not start "${invocation.file}": ${error.message}`));
    });
    child.on("close", (code, closeSignal) => finish(code, closeSignal));
  });
}

export function createExecTool(rootSource: SandboxRootSource): ToolDefinition {
  return tool({
    name: "terminal_exec",
    description: "Run an allowlisted command in the sandbox: `node --test [test files]` or `git status|diff|log`. No shell. A non-zero exit code is a normal result.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["command", "args"],
      properties: {
        command: { type: "string", enum: ["node", "git"], description: "node (only with --test) or git (only status, diff, log)." },
        args: { type: "array", items: { type: "string" }, description: 'Arguments, e.g. ["--test", "test/flaky-random.test.js"] or ["status"].' },
        timeoutMs: { type: "integer", minimum: 1, maximum: MAX_TIMEOUT_MS, description: `Default ${DEFAULT_TIMEOUT_MS}.` }
      }
    },
    mutating: true,
    annotations: sandboxAnnotations({
      title: "Terminal Exec",
      readOnly: false,
      destructive: false,
      idempotent: false,
      risk: "medium",
      approval: "never",
      reason: "Runs only the allowlist (node --test, git status/diff/log) without a shell, inside the sandbox root.",
      evidenceKinds: ["command", "stdout", "stderr"],
      timeoutMs: MAX_TIMEOUT_MS + 10_000
    }),
    async execute(input, context) {
      const root = await realSandboxRoot(readRoot(rootSource));
      const command = requireString(input, "command");
      const args = requireStringArray(input, "args");
      const timeoutMs = optionalInteger(input, "timeoutMs", DEFAULT_TIMEOUT_MS, 1, MAX_TIMEOUT_MS);
      const invocation = await planInvocation(root, command, args);
      const result = await runProcess(invocation, root, timeoutMs, context?.signal);
      return toolResult("terminal_exec", root, { command, args, ...result });
    }
  });
}
