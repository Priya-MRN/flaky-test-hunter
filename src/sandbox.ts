import { createHash } from "node:crypto";
import { realpath } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { JsonObject, JsonValue, ToolAnnotations, ToolEvidenceKind, ToolRiskLevel } from "@future-agi/omega-core";

/** Project root: the folder above `src/`. */
export const PROJECT_ROOT = fileURLToPath(new URL("..", import.meta.url));

/** Default sandbox: `<project>/sample-target`, overridden by env `FTH_SANDBOX_ROOT`. */
export function defaultSandboxRoot(): string {
  const fromEnv = process.env.FTH_SANDBOX_ROOT?.trim();
  return fromEnv ? path.resolve(fromEnv) : path.resolve(PROJECT_ROOT, "sample-target");
}

/** Where the tools get their root: a fixed path, or a function read on every call. */
export type SandboxRootSource = string | (() => string);

export function readRoot(source: SandboxRootSource): string {
  return typeof source === "function" ? source() : source;
}

export class SandboxError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SandboxError";
  }
}

export interface SandboxPathOptions {
  /** The target must already exist. */
  readonly mustExist?: boolean;
  /** The path is a write target: `node_modules/` is refused too. */
  readonly forWrite?: boolean;
}

export interface SandboxPath {
  /** Real absolute path inside the sandbox. */
  readonly absolute: string;
  /** Path relative to the sandbox root, with `/` separators ("." for the root). */
  readonly relative: string;
  readonly exists: boolean;
}

const caseInsensitive = process.platform === "win32";

function samePathKey(value: string): string {
  return caseInsensitive ? value.toLowerCase() : value;
}

export function isInside(root: string, candidate: string): boolean {
  const rel = path.relative(samePathKey(root), samePathKey(candidate));
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/** Returns the reason a path segment is refused, or undefined when it is allowed. */
export function deniedSegmentReason(segment: string, forWrite = false): string | undefined {
  const name = segment.toLowerCase();
  if (name === ".env" || name.startsWith(".env.")) return "environment files (.env, .env.*) are never accessible";
  if (name.endsWith(".key")) return "key files (*.key) are never accessible";
  if (name === ".git") return ".git internals are never accessible";
  if (forWrite && name === "node_modules") return "node_modules/ is never writable";
  return undefined;
}

function assertAllowedSegments(relative: string, forWrite: boolean): void {
  for (const segment of relative.split(/[\\/]+/)) {
    const reason = deniedSegmentReason(segment, forWrite);
    if (reason) throw new SandboxError(`Refused "${relative}": ${reason}.`);
  }
}

function errorCode(error: unknown): string | undefined {
  return typeof error === "object" && error !== null && "code" in error ? String((error as { code: unknown }).code) : undefined;
}

/** Real path of the sandbox root; a clear error when it is missing. */
export async function realSandboxRoot(root: string): Promise<string> {
  try {
    return await realpath(root);
  } catch (error) {
    throw new SandboxError(`Sandbox root "${root}" is not accessible (${errorCode(error) ?? "error"}).`);
  }
}

/** Real path of `target`, or of its nearest existing ancestor joined with the missing tail. */
async function realpathOrAncestor(target: string): Promise<{ real: string; exists: boolean }> {
  const missing: string[] = [];
  let current = target;
  for (;;) {
    try {
      const real = await realpath(current);
      return { real: missing.length ? path.join(real, ...missing.reverse()) : real, exists: missing.length === 0 };
    } catch (error) {
      if (errorCode(error) !== "ENOENT") throw error;
      const parent = path.dirname(current);
      if (parent === current) throw error;
      missing.push(path.basename(current));
      current = parent;
    }
  }
}

/**
 * Resolves `requested` inside the sandbox root. Refuses `..` escapes, absolute paths elsewhere,
 * symlinks or junctions that point out, and denied names (`.env*`, `*.key`, `.git`, `node_modules` for writes).
 */
export async function resolveSandboxPath(root: string, requested: string, options: SandboxPathOptions = {}): Promise<SandboxPath> {
  if (typeof requested !== "string" || requested.trim() === "" || requested.includes("\0")) {
    throw new SandboxError("A non-empty path without NUL characters is required.");
  }
  const realRoot = await realSandboxRoot(root);
  const lexical = path.resolve(realRoot, requested);
  if (!isInside(realRoot, lexical)) throw new SandboxError(`Refused "${requested}": it is outside the sandbox root.`);
  assertAllowedSegments(path.relative(realRoot, lexical), options.forWrite ?? false);

  const { real, exists } = await realpathOrAncestor(lexical);
  if (!isInside(realRoot, real)) throw new SandboxError(`Refused "${requested}": it resolves outside the sandbox root.`);
  const relative = path.relative(realRoot, real).split(path.sep).join("/") || ".";
  assertAllowedSegments(relative, options.forWrite ?? false);
  if (options.mustExist && !exists) throw new SandboxError(`Not found: "${requested}" does not exist in the sandbox.`);
  return { absolute: real, relative, exists };
}

export function sha256(data: string | Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

/** Adds the shared evidence block every tool result carries. */
export function toolResult(tool: string, root: string, data: JsonObject): JsonObject {
  return { ...data, evidence: { tool, sandboxRoot: root, checkedAt: new Date().toISOString() } };
}

export interface SandboxAnnotationOptions {
  readonly title: string;
  readonly readOnly: boolean;
  readonly destructive: boolean;
  readonly idempotent: boolean;
  readonly risk: ToolRiskLevel;
  readonly approval: "never" | "always";
  readonly reason: string;
  readonly evidenceKinds: readonly ToolEvidenceKind[];
  readonly timeoutMs?: number;
}

/** One builder for every tool's annotations, so the four tools share one shape. */
export function sandboxAnnotations(options: SandboxAnnotationOptions): ToolAnnotations {
  return {
    title: options.title,
    readOnly: options.readOnly,
    destructive: options.destructive,
    idempotent: options.idempotent,
    risk: options.risk,
    approval: { mode: options.approval, reason: options.reason },
    evidence: { required: true, kinds: options.evidenceKinds, maxPreviewChars: 1200, redact: ["token", "password", "secret"] },
    provenance: { kind: "local", source: "flaky-test-hunter" },
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs })
  };
}

/* Input readers: the runtime validates against the JSON schema, but execute() checks again. */

export function requireString(input: JsonObject, key: string, allowEmpty = false): string {
  const value = input[key];
  if (typeof value !== "string" || (!allowEmpty && value === "")) throw new SandboxError(`"${key}" must be a non-empty string.`);
  return value;
}

export function optionalString(input: JsonObject, key: string, fallback: string): string {
  return input[key] === undefined ? fallback : requireString(input, key);
}

export function optionalInteger(input: JsonObject, key: string, fallback: number, min: number, max: number): number {
  const value: JsonValue | undefined = input[key];
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw new SandboxError(`"${key}" must be an integer from ${min} to ${max}.`);
  }
  return value;
}

export function requireStringArray(input: JsonObject, key: string): string[] {
  const value = input[key];
  if (!Array.isArray(value) || !value.every((item): item is string => typeof item === "string")) {
    throw new SandboxError(`"${key}" must be an array of strings.`);
  }
  return value;
}
