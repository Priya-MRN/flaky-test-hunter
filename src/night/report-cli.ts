import path from 'node:path';
import { existsSync } from 'node:fs';
import { PROJECT_ROOT } from '../sandbox.js';
import { isMainModule, nightFlag, parseCliFlags, runCli, UsageError } from './cli.js';
import { defaultRunsDir } from './exec.js';
import { writeMorningReport } from './morning.js';
import { nightFiles } from './runner.js';

/** `evidence/` holds byte-for-byte proof; nothing may be written there. */
export const EVIDENCE_DIR = path.join(PROJECT_ROOT, 'evidence');

function isInsideDir(dir: string, target: string): boolean {
  const relative = path.relative(path.resolve(dir), path.resolve(target));
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

/** Rebuilds `morning-report.md` and `morning-report.html` of a night from its run folder. Returns the two paths. */
export function rebuildReport(runsDir: string, nightId: string, now = new Date()): { markdown: string; html: string } {
  const files = nightFiles(runsDir, nightId);
  if (isInsideDir(EVIDENCE_DIR, files.runDir)) throw new UsageError(`Refusing to write into evidence/ (${files.runDir}); it holds byte-for-byte proof.`);
  if (!existsSync(files.historyFile) && !existsSync(path.join(files.runDir, 'ledger.jsonl'))) {
    throw new UsageError(`No run folder with history.json or ledger.jsonl for night "${nightId}" in ${runsDir}.`);
  }
  writeMorningReport(files.runDir, { now });
  return { markdown: files.morningReport, html: files.morningReportHtml };
}

/** `npm run report -- --night <id>`: re-render a night's morning report (Markdown and HTML) from its run folder. */
async function main(): Promise<number> {
  const { strings } = parseCliFlags(process.argv.slice(2), ['night']);
  if (strings.night === undefined) throw new UsageError('--night <id> is required.');
  const { markdown, html } = rebuildReport(defaultRunsDir(), nightFlag(strings.night, new Date()));
  console.log(`Wrote ${markdown}`);
  console.log(`Wrote ${html}`);
  return 0;
}

if (isMainModule(import.meta.url)) runCli(main);
