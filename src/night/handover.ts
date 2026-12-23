import {
  allCycles,
  briefOf,
  bugHintOf,
  assertionOf,
  byCycle,
  cycleLines,
  duration,
  factsFrom,
  hhmm,
  infraLines,
  isFixed,
  misjudged,
  percent,
  plural,
  reverts,
  stateWords,
  timeOf,
  totalRuns,
  verifiedByFile,
  type CycleState,
  type Facts,
  type FixView,
  type Line,
  type MorningReportModel,
  type ReportInput,
} from './report.js';
import { crewRoster } from './workflow.js';

/**
 * The night shift handover: the HTML morning report as data. Every number comes from the night's files (the report
 * input, `shift.log.jsonl` events, `quality-gate.json`, the pull-the-plug result); a value that is missing is left out
 * or shown as "not checked", never as a default.
 */

export const REPO_URL = 'https://github.com/Priya-MRN/flaky-test-hunter';
export const SONAR_PROJECT_KEY = 'Priya-MRN_flaky-test-hunter';
export const SONAR_URL = `https://sonarcloud.io/summary/overall?id=${SONAR_PROJECT_KEY}`;

/** One line of `shift.log.jsonl` the handover reads (the driver's own lines, not Omega events). */
export interface ShiftEvent {
  readonly kind: string;
  readonly timestamp: string;
  readonly cycleId?: string;
  readonly resumed?: boolean;
  readonly status?: string;
  readonly nextNodeIds?: readonly string[];
}

/** `runs/<night>/quality-gate.json`, written by `npm run sonar:status`. */
export interface QualityGate {
  readonly status: string;
  readonly checkedAt?: string;
  readonly projectKey?: string;
}

/** The latest `runs/plug-*\/plug-test-result.md`. */
export interface PlugTest {
  readonly nightId: string;
  readonly passed: boolean;
  readonly superstep?: number;
}

/** What the handover reads beyond the Markdown report's input. All optional. */
export interface HandoverSources {
  readonly events?: readonly ShiftEvent[];
  readonly qualityGate?: QualityGate;
  readonly plugTest?: PlugTest;
  /** True when `evidence/<night>/SHA256SUMS` exists. */
  readonly evidenceChecksums?: boolean;
}

export type Tone = 'ok' | 'stop' | 'need' | 'muted';
export type CellState = CycleState | 'unknown';

export interface Link {
  readonly href: string;
  readonly label: string;
}

export interface NeedsItem {
  readonly title: Line;
  readonly details: readonly Line[];
}

export interface Lane {
  readonly n: number;
  readonly name: string;
  readonly who: readonly string[];
  readonly result: string;
  readonly does: string;
  readonly check: string;
}

export interface TimelineCell {
  readonly cycleId: string;
  readonly state: CellState;
  /** Percent of the bar. */
  readonly left: number;
  readonly width: number;
}

export interface Chip {
  readonly tone: Tone;
  readonly text: string;
}

export interface Timeline {
  readonly cycles: number;
  readonly everyMinutes?: number;
  /** True when the cells sit on a real time axis; false when they are only in cycle order. */
  readonly timed: boolean;
  readonly cells: readonly TimelineCell[];
  readonly lanes: readonly Lane[];
  readonly chips: readonly Chip[];
  /** Percent positions of the restarts (dashed lines). */
  readonly resumeMarks: readonly number[];
  readonly axis: ReadonlyArray<{ readonly left: number; readonly label: string }>;
  readonly legend: Readonly<Record<'succeeded' | 'waiting' | 'failed', number>>;
}

export interface Card {
  readonly id: string;
  readonly title: string;
  readonly value: string;
  readonly tone: Tone;
  /** The short word in the card's corner ("Fixed", "Needs you"). */
  readonly badge: string;
  readonly what: readonly Line[];
  readonly who: string;
  readonly link: Link;
  readonly checked: string;
}

export interface TrustRow {
  readonly label: string;
  readonly value: string;
  readonly tone: Tone;
}

export interface TestCells {
  readonly stable: number;
  readonly fixed: number;
  readonly unfixed: number;
  readonly bugs: number;
  readonly caption: string;
}

/** One line of the "Overnight activity" list: a real moment of the shift, from `shift.json` and the shift log. */
export interface Activity {
  /** "03:38", UTC. */
  readonly time: string;
  readonly title: string;
  readonly detail: string;
  readonly tone: Tone;
}

export interface HandoverModel {
  readonly nightId?: string;
  /** "Mon 21 Dec · 03:38 – 09:53 UTC · 6 h 15 m"; absent without shift times. */
  readonly when?: string;
  readonly status: Chip;
  readonly summary: string;
  readonly fixed: number;
  /** Restarts of the shift driver; undefined without a shift log (a single `npm run cycle`). */
  readonly stops?: number;
  readonly waiting: number;
  readonly tests: TestCells;
  readonly needs: readonly NeedsItem[];
  /** Start, every stop and restart, and the end; empty without a shift start time. */
  readonly activity: readonly Activity[];
  readonly timeline: Timeline;
  readonly cards: readonly Card[];
  readonly trust: readonly TrustRow[];
  readonly notProven: readonly Line[];
  readonly brief?: MorningReportModel['brief'];
  readonly links: { readonly repo: Link; readonly sonar: Link; readonly evidence?: Link };
}

/* ---------- small helpers ---------- */

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function dayOf(date: Date): string {
  return `${DAYS[date.getUTCDay()]} ${date.getUTCDate()} ${MONTHS[date.getUTCMonth()]}`;
}

function branches(n: number, word = 'branch'): string {
  return `${n} ${word}${n === 1 ? '' : 'es'}`;
}

function number(n: number): string {
  return n.toLocaleString('en-US');
}

function eventTime(event: ShiftEvent | undefined): Date | undefined {
  return timeOf(event?.timestamp);
}

/* ---------- the shift window ---------- */

interface Window {
  readonly start?: Date;
  readonly end?: Date;
  readonly running: boolean;
  /** True when the end is a recorded shift end, not just the last log line. */
  readonly finished: boolean;
}

function windowOf(input: ReportInput, events: readonly ShiftEvent[]): Window {
  const shift = input.shift;
  const done = events.find((event) => event.kind === 'shift.done');
  const start = timeOf(shift?.startedAt) ?? eventTime(events.find((event) => event.kind === 'shift.started'));
  const ended = timeOf(shift?.endedAt) ?? eventTime(done);
  const running = shift !== undefined && !shift.over && ended === undefined;
  const end = ended ?? (running ? timeOf(shift?.now) : eventTime(events.at(-1)));
  return { start, end: start && end && end > start ? end : undefined, running, finished: ended !== undefined || shift?.over === true };
}

function whenOf(window: Window): string | undefined {
  const { start, end } = window;
  if (!start) return undefined;
  if (!end) return `${dayOf(start)} · from ${hhmm(start)} UTC`;
  const still = window.running ? ' (still running)' : '';
  return `${dayOf(start)} · ${hhmm(start)} – ${hhmm(end)} UTC${still} · ${duration(end.getTime() - start.getTime())}`;
}

/* ---------- needs you ---------- */

interface Branches {
  /** One verified fix per flaky file: the first one planned. */
  readonly kept: readonly FixView[];
  /** The other verified fixes of the same files. */
  readonly spare: ReadonlyArray<{ readonly view: FixView; readonly kept: FixView }>;
}

function branchesOf(facts: Facts): Branches {
  const kept: FixView[] = [];
  const spare: Array<{ view: FixView; kept: FixView }> = [];
  for (const verified of verifiedByFile(facts).values()) {
    const [first, ...rest] = verified;
    kept.push(first);
    spare.push(...rest.map((view) => ({ view, kept: first })));
  }
  return { kept, spare };
}

function branchName(view: FixView): string {
  return view.branch ?? '(no branch)';
}

function reranText(view: FixView): string {
  return view.runs === undefined ? 'verified' : `${view.fails ?? 0} fails in ${view.runs} reruns`;
}

function needsOf(facts: Facts, found: Branches): NeedsItem[] {
  const items: NeedsItem[] = facts.broken.map((entry) => {
    const hint = bugHintOf(entry);
    const details: Line[] = [
      [{ code: entry.test.id }, `: fails ${entry.test.fails}/${entry.test.runs} runs, `, { code: assertionOf(entry.test.sampleError) }],
    ];
    if (hint?.snippet) details.push(['Look at ', { code: hint.location }, hint.fn ? ` in ${hint.fn}: ` : ': ', { code: hint.snippet }]);
    return { title: hint ? ['Fix the real bug at ', { code: hint.location }] : ['Fix the real bug in ', { code: entry.test.file }], details };
  });
  if (found.kept.length > 0) {
    items.push({
      title: [`Review and merge ${branches(found.kept.length, 'fix branch')}`],
      details: found.kept.map((view) => [
        { code: branchName(view) },
        ' fixes ',
        { code: view.file },
        ` (${view.category}, ${reranText(view)}). Review with `,
        { code: `git diff main..${view.branch ?? ''}` },
      ]),
    });
  }
  if (found.spare.length > 0) {
    items.push({
      title: [`Delete ${branches(found.spare.length, 'spare branch')}`],
      details: found.spare.map(({ view, kept }) => [
        { code: branchName(view) },
        `: a second ${view.category} fix for `,
        { code: view.file },
        '; keep ',
        { code: branchName(kept) },
        '. Delete with ',
        { code: `git branch -D ${view.branch ?? ''}` },
      ]),
    });
  }
  const unfixed = facts.flaky.filter((entry) => !isFixed(entry));
  if (unfixed.length > 0) {
    items.push({
      title: [`Fix ${plural(unfixed.length, 'flaky test')} by hand`],
      details: unfixed.map((entry) => [{ code: entry.test.id }, `: flaky ${percent(entry.test.failRate)}. ${stateWords(entry.fix)}.`]),
    });
  }
  return items;
}

/* ---------- the timeline ---------- */

const LANES: ReadonlyArray<{ name: string; crew: readonly string[]; nodes: readonly string[]; does: string }> = [
  { name: 'Prepare', crew: ['workspace-keeper'], nodes: ['prepare'], does: 'Makes a fresh, disposable copy of the test suite for the cycle.' },
  { name: 'Rerun', crew: ['rerunner'], nodes: ['rerun'], does: 'Runs every test file many times and keeps the TAP output.' },
  {
    name: 'Classify + diagnose',
    crew: ['classifier', 'triage-agent'],
    nodes: ['classify', 'diagnose'],
    does: 'Sorts tests into stable, flaky and broken, then the triage agent names the cause of each failure.',
  },
  {
    name: 'Plan + apply fixes',
    crew: ['fix-planner', 'fixer'],
    nodes: ['plan_fixes', 'apply_fixes'],
    does: 'Turns each cause into a fix plan and applies it once, on its own nightshift branch. Real bugs are only reported.',
  },
  { name: 'Verify', crew: ['rerunner'], nodes: ['verify'], does: 'Reruns each applied fix on its branch and keeps or reverts it.' },
  {
    name: 'Report + brief',
    crew: ['report-writer', 'reporter-agent'],
    nodes: ['report', 'brief', 'final'],
    does: 'Writes the cycle report and this morning report; the reporter agent writes the short brief.',
  },
];

function laneOfNode(node: string | undefined): number | undefined {
  const index = LANES.findIndex((lane) => node !== undefined && lane.nodes.includes(node));
  return index < 0 ? undefined : index + 1;
}

function cycleStates(input: ReportInput, events: readonly ShiftEvent[], cycles: readonly string[]): Map<string, CellState> {
  const states = new Map<string, CellState>(cycles.map((id) => [id, 'unknown']));
  for (const event of events) {
    if (event.kind !== 'cycle.ended' || !event.cycleId) continue;
    const status = event.status;
    states.set(event.cycleId, status === 'succeeded' || status === 'failed' ? status : 'waiting');
  }
  for (const outcome of input.cycleOutcomes ?? []) states.set(outcome.cycleId, outcome.state);
  return states;
}

/** Each cycle's start: its `cycle.started` line, else (a trimmed log) its `cycle.ended` line. */
function cycleTimes(events: readonly ShiftEvent[]): Map<string, Date> {
  const started = new Map<string, Date>();
  const ended = new Map<string, Date>();
  for (const event of events) {
    const at = eventTime(event);
    if (!at || !event.cycleId) continue;
    if (event.kind === 'cycle.started' && !started.has(event.cycleId)) started.set(event.cycleId, at);
    if (event.kind === 'cycle.ended') ended.set(event.cycleId, at);
  }
  for (const [id, at] of ended) if (!started.has(id)) started.set(id, at);
  return started;
}

function pct(at: Date, start: Date, span: number): number {
  return Math.round(((at.getTime() - start.getTime()) / span) * 10000) / 100;
}

function cellsOf(cycles: readonly string[], states: Map<string, CellState>, times: Map<string, Date>, window: Window): { cells: TimelineCell[]; timed: boolean } {
  const n = Math.max(cycles.length, 1);
  const slot = 100 / n;
  const width = Math.round(Math.min(slot * 0.7, 2.4) * 100) / 100;
  const { start, end } = window;
  const timed = start !== undefined && end !== undefined && cycles.length > 0 && cycles.every((id) => times.has(id));
  const cells = cycles.map((cycleId, index) => {
    const state = states.get(cycleId) ?? 'unknown';
    const at = times.get(cycleId);
    const left = timed && at && start && end ? pct(at, start, end.getTime() - start.getTime()) : index * slot + (slot - width) / 2;
    return { cycleId, state, left: Math.min(Math.max(left, 0), 100 - width), width };
  });
  return { cells, timed };
}

function axisOf(window: Window): Timeline['axis'] {
  const { start, end } = window;
  if (!start || !end) return [];
  const span = end.getTime() - start.getTime();
  const labels = [{ left: 0, label: hhmm(start) }];
  const hour = 3_600_000;
  for (let t = Math.ceil(start.getTime() / hour) * hour; t < end.getTime(); t += hour) {
    const left = pct(new Date(t), start, span);
    if (left > 6 && left < 90) labels.push({ left, label: hhmm(new Date(t)) });
  }
  labels.push({ left: 100, label: `${hhmm(end)} UTC` });
  return labels;
}

function everyMinutesOf(cycles: readonly string[], times: Map<string, Date>): number | undefined {
  const starts = cycles.flatMap((id) => (times.has(id) ? [(times.get(id) as Date).getTime()] : [])).sort((a, b) => a - b);
  if (starts.length < 2) return undefined;
  return Math.round(((starts.at(-1) as number) - starts[0]) / (starts.length - 1) / 60_000);
}

interface Restart {
  readonly stopped?: Date;
  readonly resumed: Date;
  readonly step?: number;
}

/** Every real restart: a `shift.started` line with `resumed: true`. */
export function restartsOf(events: readonly ShiftEvent[]): Restart[] {
  return events.flatMap((event, index) => {
    const resumed = eventTime(event);
    if (event.kind !== 'shift.started' || event.resumed !== true || !resumed) return [];
    const later = events.slice(index + 1);
    const nextStart = later.findIndex((other) => other.kind === 'shift.started');
    const resumedCycle = (nextStart < 0 ? later : later.slice(0, nextStart)).find((other) => other.kind === 'resumed');
    const step = laneOfNode(resumedCycle?.nextNodeIds?.[0]);
    const stopped = eventTime(events[index - 1]);
    return [{ resumed, ...(stopped ? { stopped } : {}), ...(step === undefined ? {} : { step }) }];
  });
}

function maxHeartbeatGap(events: readonly ShiftEvent[]): number | undefined {
  const beats = events.flatMap((event) => (event.kind === 'heartbeat' && eventTime(event) ? [(eventTime(event) as Date).getTime()] : []));
  if (beats.length < 2) return undefined;
  let max = 0;
  for (let index = 1; index < beats.length; index += 1) max = Math.max(max, beats[index] - beats[index - 1]);
  return Math.round(max / 1000);
}

function chipsOf(events: readonly ShiftEvent[], restarts: readonly Restart[]): Chip[] {
  if (!events.some((event) => event.kind === 'shift.started')) return [];
  if (restarts.length === 0) {
    const gap = maxHeartbeatGap(events);
    return [{ tone: 'ok', text: `No interruptions${gap === undefined ? '' : ` · max gap ${gap} s`}` }];
  }
  return restarts.map((restart) => {
    const stopped = restart.stopped ? `Stopped ${hhmm(restart.stopped)} → resumed` : 'Resumed';
    const step = restart.step === undefined ? '' : ` at step ${restart.step}`;
    return { tone: 'stop', text: `${stopped} ${hhmm(restart.resumed)}${step}` };
  });
}

/** The night as a short list of moments: the start, each stop and restart, and the end. */
function activityOf(window: Window, restarts: readonly Restart[], cycles: number, everyMinutes: number | undefined): Activity[] {
  const { start, end } = window;
  if (!start) return [];
  const every = everyMinutes === undefined ? '' : `, one about every ${plural(everyMinutes, 'minute')}`;
  const items: Activity[] = [{ time: hhmm(start), title: 'Shift started', detail: `The crew ran ${plural(cycles, 'cycle')}${every}.`, tone: 'muted' }];
  for (const restart of restarts) {
    if (restart.stopped) items.push({ time: hhmm(restart.stopped), title: 'Interrupted', detail: 'The shift driver stopped. This is its last log line before the stop.', tone: 'stop' });
    const step = restart.step === undefined ? 'The shift driver started again.' : `Resumed by itself at step ${restart.step} of ${LANES.length}.`;
    items.push({ time: hhmm(restart.resumed), title: 'Recovered', detail: step, tone: 'ok' });
  }
  if (!end) return items;
  if (window.running) items.push({ time: hhmm(end), title: 'Still running', detail: 'This report was written during the shift.', tone: 'need' });
  else if (window.finished) items.push({ time: hhmm(end), title: 'Handover', detail: 'The shift ended and this report was written.', tone: 'ok' });
  else items.push({ time: hhmm(end), title: 'Last activity', detail: 'The last line of the shift log.', tone: 'muted' });
  return items;
}

function countBy<T extends string>(values: Iterable<T>, value: T): number {
  return [...values].filter((item) => item === value).length;
}

/** "5 × 0/20" (verified and reverted fixes grouped by their reruns). */
function rerunGroups(views: readonly FixView[]): string {
  const groups = new Map<string, number>();
  for (const view of views) {
    if ((view.state !== 'verified' && view.state !== 'reverted') || view.runs === undefined) continue;
    const key = `${view.fails ?? 0}/${view.runs}`;
    groups.set(key, (groups.get(key) ?? 0) + 1);
  }
  return [...groups].map(([key, n]) => `${n} × ${key}`).join(' · ');
}

function lanesOf(facts: Facts, states: Map<string, CellState>): Lane[] {
  const { input, views } = facts;
  const total = states.size;
  const done = countBy(states.values(), 'succeeded');
  const kind = (k: string) => input.tests.filter((test) => test.kind === k).length;
  const fixBranches = new Set(views.flatMap((view) => (view.branch && view.state !== 'skipped' ? [view.branch] : []))).size;
  const state = (s: string) => views.filter((view) => view.state === s).length;
  const results = [
    plural(total, 'cycle'),
    `${number(totalRuns(input.tests))} runs`,
    `${kind('flaky')} flaky · ${plural(kind('broken'), 'bug')}`,
    branches(fixBranches),
    rerunGroups(views) || 'none',
    'this page',
  ];
  const checks = [
    '',
    ` ${plural(input.infraErrors.length, 'infrastructure error')} (runs with no test results).`,
    ` ${input.tests.length} tests: ${kind('stable')} stable, ${kind('flaky')} flaky, ${kind('broken')} broken.`,
    ` ${state('skipped')} skipped (real bugs are only reported).`,
    ` ${state('verified')} kept, ${state('reverted')} reverted.`,
    ' Its numbers come from ledger.jsonl, history.json and shift.json.',
  ];
  const roles = new Map(crewRoster().map((member) => [member.id, member.role]));
  return LANES.map((lane, index) => ({
    n: index + 1,
    name: lane.name,
    who: lane.crew.map((id) => `${id}: ${roles.get(id) ?? ''}`),
    result: results[index],
    does: lane.does,
    check: `Finished in ${done} of ${plural(total, 'cycle')}.${checks[index]}`,
  }));
}

function timelineOf(facts: Facts, events: readonly ShiftEvent[], window: Window, restarts: readonly Restart[]): Timeline {
  const cycles = allCycles(facts.input).sort(byCycle);
  const states = cycleStates(facts.input, events, cycles);
  const times = cycleTimes(events);
  const { cells, timed } = cellsOf(cycles, states, times, window);
  const { start, end } = window;
  const resumeMarks =
    timed && start && end ? restarts.map((restart) => pct(restart.resumed, start, end.getTime() - start.getTime())).filter((left) => left >= 0 && left <= 100) : [];
  const everyMinutes = everyMinutesOf(cycles, times);
  const stateValues = [...states.values()];
  return {
    cycles: cycles.length,
    ...(everyMinutes === undefined ? {} : { everyMinutes }),
    timed,
    cells,
    lanes: lanesOf(facts, states),
    chips: chipsOf(events, restarts),
    resumeMarks,
    axis: timed ? axisOf(window) : [],
    legend: {
      succeeded: countBy(stateValues, 'succeeded'),
      waiting: countBy(stateValues, 'waiting') + countBy(stateValues, 'running'),
      failed: countBy(stateValues, 'failed'),
    },
  };
}

/* ---------- cards and trust ---------- */

function gateValue(gate: QualityGate | undefined): { value: string; tone: Tone } {
  if (!gate) return { value: 'not checked', tone: 'need' };
  if (gate.status === 'OK') return { value: 'Passed', tone: 'ok' };
  if (gate.status === 'ERROR') return { value: 'Failed', tone: 'stop' };
  return { value: gate.status, tone: 'need' };
}

const GATE_BADGES: Record<Tone, string> = { ok: 'Verified', stop: 'Failing', need: 'Unverified', muted: 'Unverified' };

function flakyBadge(fixed: number, flaky: number): string {
  if (flaky === 0) return 'None found';
  return fixed === flaky ? 'Fixed' : `${fixed} of ${flaky}`;
}

function cardsOf(facts: Facts, found: Branches, sources: HandoverSources, links: HandoverModel['links']): Card[] {
  const { input } = facts;
  const fixed = facts.flaky.filter(isFixed).length;
  const keptByFile = new Map(found.kept.map((view) => [view.file, view]));
  const proofLink = links.evidence ?? links.repo;
  const kind = (k: string) => input.tests.filter((test) => test.kind === k).length;
  const gate = gateValue(sources.qualityGate);
  return [
    {
      id: 'flaky',
      title: 'Flaky tests fixed',
      value: String(fixed),
      tone: 'ok',
      badge: flakyBadge(fixed, facts.flaky.length),
      what: facts.flaky.map((entry) => {
        const kept = keptByFile.get(entry.test.file);
        const rate = ` · flaky ${percent(entry.test.failRate)} (${entry.test.fails}/${entry.test.runs}) · `;
        return kept ? [{ code: entry.test.id }, rate, { code: branchName(kept) }, ` · ${reranText(kept)}`] : [{ code: entry.test.id }, `${rate}${stateWords(entry.fix)}`];
      }),
      who: 'classifier and triage-agent found the cause; fix-planner and fixer made the branch; rerunner verified it.',
      link: proofLink,
      checked: found.kept.length > 0 ? `Each kept fix was rerun on its branch: ${rerunGroups(found.kept)}.` : 'No fix was verified.',
    },
    {
      id: 'bugs',
      title: 'Real bugs found',
      value: String(facts.broken.length),
      tone: facts.broken.length > 0 ? 'stop' : 'ok',
      badge: facts.broken.length > 0 ? 'Needs you' : 'None',
      what: facts.broken.map((entry) => {
        const hint = bugHintOf(entry);
        return [{ code: entry.test.id }, ': ', { code: assertionOf(entry.test.sampleError) }, ...(hint ? [' · look at ', { code: hint.location }] : [])];
      }),
      who: 'classifier (the test fails every run); the crew only reports real bugs, it never fixes them.',
      link: links.repo,
      checked: facts.broken.map((entry) => `Failed ${entry.test.fails} of ${entry.test.runs} runs.`).join(' ') || 'No test failed every run.',
    },
    {
      id: 'runs',
      title: 'Test runs',
      value: number(totalRuns(input.tests)),
      tone: 'muted',
      badge: 'Done',
      what: [[`${input.tests.length} tests over ${plural(allCycles(input).length, 'cycle')}: ${kind('stable')} stable, ${kind('flaky')} flaky, ${kind('broken')} broken.`]],
      who: 'rerunner, in a disposable copy of the suite.',
      link: proofLink,
      checked: `${plural(input.infraErrors.length, 'infrastructure error')} (runs that gave no test results, not counted as failures).`,
    },
    {
      id: 'sonar',
      title: 'SonarQube quality gate',
      value: gate.value,
      tone: gate.tone,
      badge: GATE_BADGES[gate.tone],
      what: [['The SonarQube Cloud quality gate of the main branch.']],
      who: 'SonarQube Cloud; read by npm run sonar:status.',
      link: links.sonar,
      checked: sources.qualityGate?.checkedAt ? `Checked ${sources.qualityGate.checkedAt}.` : 'Not checked for this night.',
    },
  ];
}

function trustOf(facts: Facts, events: readonly ShiftEvent[], sources: HandoverSources, nightId: string | undefined): TrustRow[] {
  const gate = gateValue(sources.qualityGate);
  const rows: TrustRow[] = [{ label: 'SonarQube gate', ...gate }];
  const plug = sources.plugTest;
  if (plug?.passed) {
    const step = plug.superstep === undefined ? '' : `, resumed at superstep ${plug.superstep}`;
    rows.push({ label: 'Pull-the-plug test', value: `Passed${step} (${plug.nightId})`, tone: 'ok' });
  }
  const cycles = allCycles(facts.input);
  const states = cycleStates(facts.input, events, cycles);
  const known = [...states.values()].filter((state) => state !== 'unknown');
  if (known.length > 0) {
    const failed = countBy(known, 'failed');
    rows.push({ label: 'Cycles', value: `${countBy(known, 'succeeded')}/${states.size} done, ${failed} failed`, tone: failed > 0 ? 'stop' : 'ok' });
  }
  if (sources.evidenceChecksums && nightId) rows.push({ label: 'Evidence checksums', value: `SHA256SUMS in evidence/${nightId}`, tone: 'ok' });
  return rows;
}

function notProvenOf(facts: Facts, found: Branches): Line[] {
  const runs = found.kept.flatMap((view) => (view.runs === undefined ? [] : [view.runs]));
  const first: Line = [runs.length > 0 ? `${Math.min(...runs)} clean reruns make a fix likely, not certain.` : 'Clean reruns make a fix likely, not certain.'];
  const wrongStrategies: Line[] = found.spare.map(({ view, kept }) => [
    `A ${view.category} fix for `,
    { code: view.file },
    ` also passed (${reranText(view)}), though the kept fix says the cause is ${kept.category}: passing reruns do not prove the cause.`,
  ]);
  const review: Line[] = found.kept.length > 0 ? [['Review every branch before merging.']] : [];
  return [first, ...misjudged(facts), ...wrongStrategies, ...reverts(facts), ...cycleLines(facts.input), ...infraLines(facts.input.infraErrors), ...review];
}

/* ---------- the model ---------- */

function summaryOf(facts: Facts, stops: number | undefined, running: boolean): string {
  const fixed = facts.flaky.filter(isFixed).length;
  const flaky = facts.flaky.length;
  const bugs = facts.broken.length;
  const parts: string[] = [];
  if (facts.input.tests.length === 0) parts.push('No test results yet.');
  else if (flaky === 0) parts.push('No flaky tests found.');
  else if (fixed === flaky) parts.push(flaky === 1 ? 'The 1 flaky test is fixed.' : `All ${flaky} flaky tests are fixed.`);
  else parts.push(`${fixed} of ${plural(flaky, 'flaky test')} fixed.`);
  const all = running ? 'so far' : 'all night';
  if (stops !== undefined) parts.push(stops === 0 ? `No stops ${all}.` : `${plural(stops, 'stop')}, resumed each time.`);
  if (bugs > 0) parts.push(`${plural(bugs, 'real bug')} ${bugs === 1 ? 'waits' : 'wait'} for you.`);
  return parts.join(' ');
}

function statusOf(needs: number, stops: number | undefined, running: boolean): Chip {
  if (needs > 0) return { tone: 'need', text: 'Needs your attention' };
  if (stops === undefined) return { tone: 'ok', text: running ? 'Running.' : 'Finished.' };
  if (running) return { tone: stops === 0 ? 'ok' : 'stop', text: stops === 0 ? 'Running. No stops so far.' : `Running, with ${plural(stops, 'stop')}` };
  return stops === 0 ? { tone: 'ok', text: 'Finished. No stops all night.' } : { tone: 'stop', text: `Finished, with ${plural(stops, 'stop')}` };
}

function testCellsOf(facts: Facts): TestCells {
  const stable = facts.input.tests.filter((test) => test.kind === 'stable').length;
  const fixed = facts.flaky.filter(isFixed).length;
  const unfixed = facts.flaky.length - fixed;
  const bugs = facts.broken.length;
  const parts = [
    plural(facts.input.tests.length, 'test'),
    `${stable} stable`,
    ...(fixed > 0 ? [`${fixed} flaky, fixed`] : []),
    ...(unfixed > 0 ? [`${unfixed} flaky, not fixed`] : []),
    ...(bugs > 0 ? [plural(bugs, 'real bug')] : []),
  ];
  return { stable, fixed, unfixed, bugs, caption: parts.join(' · ') };
}

/** The handover as data: a pure function of the report input and the extra sources. */
export function buildHandover(input: ReportInput, sources: HandoverSources = {}): HandoverModel {
  const facts = factsFrom(input);
  const events = sources.events ?? [];
  const window = windowOf(input, events);
  const restarts = restartsOf(events);
  const stops = events.some((event) => event.kind === 'shift.started') ? restarts.length : undefined;
  const found = branchesOf(facts);
  const needs = needsOf(facts, found);
  const links: HandoverModel['links'] = {
    repo: { href: REPO_URL, label: 'GitHub repository' },
    sonar: { href: SONAR_URL, label: 'SonarQube Cloud' },
    ...(sources.evidenceChecksums && input.nightId ? { evidence: { href: `${REPO_URL}/tree/main/evidence/${input.nightId}`, label: `evidence/${input.nightId}` } } : {}),
  };
  const when = whenOf(window);
  const brief = briefOf(input.brief);
  const timeline = timelineOf(facts, events, window, restarts);
  return {
    ...(input.nightId ? { nightId: input.nightId } : {}),
    ...(when ? { when } : {}),
    status: statusOf(needs.length, stops, window.running),
    summary: summaryOf(facts, stops, window.running),
    fixed: facts.flaky.filter(isFixed).length,
    ...(stops === undefined ? {} : { stops }),
    waiting: needs.length,
    tests: testCellsOf(facts),
    needs,
    activity: activityOf(window, restarts, timeline.cycles, timeline.everyMinutes),
    timeline,
    cards: cardsOf(facts, found, sources, links),
    trust: trustOf(facts, events, sources, input.nightId),
    notProven: notProvenOf(facts, found),
    ...(brief ? { brief } : {}),
    links,
  };
}
