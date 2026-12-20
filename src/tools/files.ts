import { mkdir, open, readFile, readdir, rename, stat, unlink, writeFile } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import path from "node:path";
import { tool, type JsonObject, type ToolDefinition } from "@future-agi/omega-core";
import {
  SandboxError,
  deniedSegmentReason,
  optionalInteger,
  optionalString,
  readRoot,
  realSandboxRoot,
  requireString,
  resolveSandboxPath,
  sandboxAnnotations,
  sha256,
  toolResult,
  type SandboxRootSource
} from "../sandbox.js";

export const DEFAULT_MAX_BYTES = 100_000;
const MAX_READ_BYTES = 1_000_000;
const BINARY_SNIFF_BYTES = 8 * 1024;
const MAX_LIST_ENTRIES = 2_000;
const LIST_SKIP = new Set(["node_modules", ".git"]);
const WRITE_DIRS = new Set(["src", "test"]);
const WRITE_EXTENSIONS = new Set([".js", ".ts", ".json", ".md"]);
const MAX_WRITE_CHARS = 1_000_000;

/* ---------- terminal_read ---------- */

export async function readSandboxFile(root: string, requested: string, maxBytes: number): Promise<JsonObject> {
  const target = await resolveSandboxPath(root, requested, { mustExist: true });
  const info = await stat(target.absolute);
  if (!info.isFile()) throw new SandboxError(`"${target.relative}" is not a file.`);
  const length = Math.min(info.size, Math.max(maxBytes, BINARY_SNIFF_BYTES));
  const buffer = Buffer.alloc(length);
  const handle = await open(target.absolute, "r");
  try {
    await handle.read(buffer, 0, length, 0);
  } finally {
    await handle.close();
  }
  if (buffer.subarray(0, BINARY_SNIFF_BYTES).includes(0)) throw new SandboxError(`"${target.relative}" looks binary (NUL byte); refused.`);
  return { path: target.relative, content: buffer.subarray(0, maxBytes).toString("utf8"), truncated: info.size > maxBytes };
}

/* ---------- terminal_list ---------- */

interface ListState {
  readonly entries: JsonObject[];
  truncated: boolean;
}

async function walk(directory: string, relative: string, depth: number, state: ListState): Promise<void> {
  const items = (await readdir(directory, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name));
  for (const item of items) {
    if (LIST_SKIP.has(item.name.toLowerCase()) || deniedSegmentReason(item.name)) continue;
    if (state.entries.length >= MAX_LIST_ENTRIES) {
      state.truncated = true;
      return;
    }
    const absolute = path.join(directory, item.name);
    const entryPath = relative === "." ? item.name : `${relative}/${item.name}`;
    const type = item.isSymbolicLink() ? "symlink" : item.isDirectory() ? "directory" : item.isFile() ? "file" : "other";
    const size = type === "file" ? (await stat(absolute)).size : null;
    state.entries.push({ path: entryPath, type, size });
    // Symlinks and junctions are listed but never followed.
    if (type === "directory" && depth > 1) await walk(absolute, entryPath, depth - 1, state);
  }
}

export async function listSandbox(root: string, requested: string, depth: number): Promise<JsonObject> {
  const target = await resolveSandboxPath(root, requested, { mustExist: true });
  if (!(await stat(target.absolute)).isDirectory()) throw new SandboxError(`"${target.relative}" is not a directory.`);
  const state: ListState = { entries: [], truncated: false };
  await walk(target.absolute, target.relative, depth, state);
  return { path: target.relative, depth, entries: state.entries, truncated: state.truncated };
}

/* ---------- terminal_write ---------- */

async function previousContent(absolute: string): Promise<Buffer | null> {
  try {
    return await readFile(absolute);
  } catch (error) {
    if ((error as { code?: string }).code === "ENOENT") return null;
    throw error;
  }
}

export async function writeSandboxFile(root: string, requested: string, content: string): Promise<JsonObject> {
  const target = await resolveSandboxPath(root, requested, { forWrite: true });
  const topDir = target.relative.split("/")[0] ?? "";
  if (!WRITE_DIRS.has(topDir) || target.relative === topDir) {
    throw new SandboxError(`Refused "${target.relative}": writes are allowed only under src/ or test/.`);
  }
  const extension = path.extname(target.relative).toLowerCase();
  if (!WRITE_EXTENSIONS.has(extension)) {
    throw new SandboxError(`Refused "${target.relative}": only .js, .ts, .json and .md files may be written.`);
  }
  if (content.length > MAX_WRITE_CHARS) throw new SandboxError(`Content is over ${MAX_WRITE_CHARS} characters.`);

  const previous = target.exists ? await previousContent(target.absolute) : null;
  await mkdir(path.dirname(target.absolute), { recursive: true });
  const temp = path.join(path.dirname(target.absolute), `.${path.basename(target.absolute)}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
  const data = Buffer.from(content, "utf8");
  try {
    await writeFile(temp, data, { flag: "wx" });
    await rename(temp, target.absolute);
  } catch (error) {
    await unlink(temp).catch(() => undefined);
    throw error;
  }
  return {
    path: target.relative,
    bytesWritten: data.length,
    previousSha256: previous === null ? null : sha256(previous),
    newSha256: sha256(data)
  };
}

/* ---------- tool definitions ---------- */

async function rootOf(source: SandboxRootSource): Promise<string> {
  return realSandboxRoot(readRoot(source));
}

export function createReadTool(rootSource: SandboxRootSource): ToolDefinition {
  return tool({
    name: "terminal_read",
    description: "Read a text file inside the sandbox. Refuses binary files, .env*, *.key and .git internals.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["path"],
      properties: {
        path: { type: "string", description: "Path relative to the sandbox root." },
        maxBytes: { type: "integer", minimum: 1, maximum: MAX_READ_BYTES, description: `Default ${DEFAULT_MAX_BYTES}.` }
      }
    },
    annotations: sandboxAnnotations({
      title: "Terminal Read",
      readOnly: true,
      destructive: false,
      idempotent: true,
      risk: "low",
      approval: "never",
      reason: "Reads text files inside the sandbox root only.",
      evidenceKinds: ["path", "content_preview"]
    }),
    async execute(input) {
      const root = await rootOf(rootSource);
      const maxBytes = optionalInteger(input, "maxBytes", DEFAULT_MAX_BYTES, 1, MAX_READ_BYTES);
      return toolResult("terminal_read", root, await readSandboxFile(root, requireString(input, "path"), maxBytes));
    }
  });
}

export function createListTool(rootSource: SandboxRootSource): ToolDefinition {
  return tool({
    name: "terminal_list",
    description: "List files and folders inside the sandbox (skips node_modules and .git).",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: [],
      properties: {
        path: { type: "string", description: 'Folder relative to the sandbox root. Default ".".' },
        depth: { type: "integer", minimum: 1, maximum: 5, description: "Default 2." }
      }
    },
    annotations: sandboxAnnotations({
      title: "Terminal List",
      readOnly: true,
      destructive: false,
      idempotent: true,
      risk: "low",
      approval: "never",
      reason: "Lists entries inside the sandbox root only.",
      evidenceKinds: ["path"]
    }),
    async execute(input) {
      const root = await rootOf(rootSource);
      const depth = optionalInteger(input, "depth", 2, 1, 5);
      return toolResult("terminal_list", root, await listSandbox(root, optionalString(input, "path", "."), depth));
    }
  });
}

export function createWriteTool(rootSource: SandboxRootSource): ToolDefinition {
  return tool({
    name: "terminal_write",
    description: "Write a .js/.ts/.json/.md file under src/ or test/ in the sandbox, atomically. Every call needs approval.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["path", "content", "reason"],
      properties: {
        path: { type: "string", description: "File under src/ or test/, relative to the sandbox root." },
        content: { type: "string", maxLength: MAX_WRITE_CHARS, description: "The full new file content." },
        reason: { type: "string", minLength: 1, description: "Why this change is needed." }
      }
    },
    mutating: true,
    annotations: sandboxAnnotations({
      title: "Terminal Write",
      readOnly: false,
      destructive: true,
      idempotent: true,
      risk: "high",
      approval: "always",
      reason: "It changes code in the sandbox; a person must approve every write.",
      evidenceKinds: ["path", "content_preview"]
    }),
    async execute(input) {
      const root = await rootOf(rootSource);
      const reason = requireString(input, "reason");
      const written = await writeSandboxFile(root, requireString(input, "path"), requireString(input, "content", true));
      return toolResult("terminal_write", root, { ...written, reason });
    }
  });
}
