import type { ToolDefinition } from "@future-agi/omega-core";
import { defaultSandboxRoot, type SandboxRootSource } from "./src/sandbox.js";
import { createExecTool } from "./src/tools/exec.js";
import { createListTool, createReadTool, createWriteTool } from "./src/tools/files.js";

export interface SandboxToolOptions {
  /** Sandbox root. Defaults to env `FTH_SANDBOX_ROOT`, else `<project>/sample-target`, read on every call. */
  readonly root?: SandboxRootSource;
}

/** The four sandboxed tools: terminal_exec, terminal_read, terminal_write, terminal_list. */
export function createSandboxTools(options: SandboxToolOptions = {}): ToolDefinition[] {
  const root = options.root ?? defaultSandboxRoot;
  return [createExecTool(root), createReadTool(root), createWriteTool(root), createListTool(root)];
}

export const sandboxTools = createSandboxTools();
