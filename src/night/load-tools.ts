import type { ToolDefinition } from '@future-agi/omega-core';

/** The seven tools the cycle workflow names. */
export const NIGHT_TOOL_NAMES = [
  'prepare_workspace',
  'run_suite',
  'classify_results',
  'plan_fixes',
  'apply_fix',
  'verify_fix',
  'write_report',
] as const;

function isTool(value: unknown): value is ToolDefinition {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as Partial<ToolDefinition>;
  return typeof candidate.name === 'string' && typeof candidate.execute === 'function';
}

/** An export counts when it is an array of tools, or a `...Tools` factory that returns one. */
function toolsOf(name: string, value: unknown): ToolDefinition[] {
  const produced = typeof value === 'function' && /tools$/i.test(name) ? (value as () => unknown)() : value;
  return Array.isArray(produced) ? produced.filter(isTool) : [];
}

/** Picks the night tools out of a module's exports, whatever shape it exports them in. */
export function pickNightTools(moduleExports: Record<string, unknown>): { tools: ToolDefinition[]; missing: string[] } {
  const byName = new Map<string, ToolDefinition>();
  for (const [name, value] of Object.entries(moduleExports)) {
    for (const definition of toolsOf(name, value)) if (!byName.has(definition.name)) byName.set(definition.name, definition);
  }
  return {
    tools: NIGHT_TOOL_NAMES.flatMap((name) => byName.get(name) ?? []),
    missing: NIGHT_TOOL_NAMES.filter((name) => !byName.has(name)),
  };
}

/** The only place that loads `./tools.js`; exits 2 when any of the seven tools is missing. */
export async function loadNightTools(): Promise<ToolDefinition[]> {
  // A non-literal specifier keeps typecheck independent of the tools file.
  const specifier = new URL('./tools.js', import.meta.url).href;
  let moduleExports: Record<string, unknown> = {};
  try {
    moduleExports = (await import(specifier)) as Record<string, unknown>;
  } catch (error) {
    console.error(`Could not load ${specifier}: ${error instanceof Error ? error.message : String(error)}`);
  }
  const { tools, missing } = pickNightTools(moduleExports);
  if (missing.length > 0) {
    console.error(`T4 tools missing: ${missing.join(', ')}`);
    process.exit(2);
  }
  return tools;
}
