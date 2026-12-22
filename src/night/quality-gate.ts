import path from 'node:path';
import { atomicWriteJson, readJsonOr } from './fsx.js';
import { isMainModule, nightFlag, parseCliFlags, runCli, UsageError } from './cli.js';
import { defaultRunsDir } from './exec.js';
import { SONAR_PROJECT_KEY, type QualityGate } from './handover.js';

/** What `runs/<night>/quality-gate.json` holds. */
export interface QualityGateFile {
  status: string;
  checkedAt: string;
  projectKey: string;
}

export const QUALITY_GATE_FILE = 'quality-gate.json';

/** The SonarQube Cloud API call that returns the quality gate of a branch. */
export function qualityGateUrl(projectKey = SONAR_PROJECT_KEY, branch = 'main'): string {
  const query = new URLSearchParams({ projectKey, branch });
  return `https://sonarcloud.io/api/qualitygates/project_status?${query.toString()}`;
}

/** Reads `projectStatus.status` from the API's answer; throws when it is missing. */
export function parseQualityGate(body: unknown, checkedAt: Date, projectKey = SONAR_PROJECT_KEY): QualityGateFile {
  const projectStatus = typeof body === 'object' && body !== null ? (body as { projectStatus?: unknown }).projectStatus : undefined;
  const status = typeof projectStatus === 'object' && projectStatus !== null ? (projectStatus as { status?: unknown }).status : undefined;
  if (typeof status !== 'string' || status === '') throw new Error('The SonarQube answer has no projectStatus.status.');
  return { status, checkedAt: checkedAt.toISOString(), projectKey };
}

/** The saved gate of a night, or undefined when it was never checked (or the file is not valid). */
export function readQualityGate(runDir: string): QualityGate | undefined {
  const saved = readJsonOr<Partial<QualityGateFile> | undefined>(path.join(runDir, QUALITY_GATE_FILE), undefined);
  if (!saved || typeof saved.status !== 'string' || saved.status === '') return undefined;
  return {
    status: saved.status,
    ...(typeof saved.checkedAt === 'string' ? { checkedAt: saved.checkedAt } : {}),
    ...(typeof saved.projectKey === 'string' ? { projectKey: saved.projectKey } : {}),
  };
}

/** `npm run sonar:status -- --night <id>`: fetch the main branch's quality gate into `runs/<id>/quality-gate.json`. */
async function main(): Promise<number> {
  const { strings } = parseCliFlags(process.argv.slice(2), ['night']);
  if (strings.night === undefined) throw new UsageError('--night <id> is required.');
  const runDir = path.join(defaultRunsDir(), nightFlag(strings.night, new Date()));
  const response = await fetch(qualityGateUrl(), { signal: AbortSignal.timeout(15_000) });
  if (!response.ok) throw new Error(`SonarQube answered ${response.status} ${response.statusText}.`);
  const gate = parseQualityGate(await response.json(), new Date());
  const file = path.join(runDir, QUALITY_GATE_FILE);
  atomicWriteJson(file, gate);
  console.log(`Quality gate ${gate.status} (${gate.projectKey}, main). Wrote ${file}`);
  return 0;
}

if (isMainModule(import.meta.url)) runCli(main);
