import { buildHandover, type Card, type Chip, type HandoverModel, type HandoverSources, type Lane, type Link, type NeedsItem, type Timeline, type Tone } from './handover.js';
import { escapeHtml, htmlLine, plural, type Line, type ReportInput } from './report.js';

/**
 * The morning report as the "Night Shift handover" page: one self-contained HTML file, inline CSS, no script, no web
 * fonts, every value escaped. Cards and lanes are `<details>`; the phone layout is CSS only (`@media`).
 */

const FONT = '"Instrument Sans", Inter, system-ui, -apple-system, "Segoe UI", sans-serif';
const MONO = '"JetBrains Mono", ui-monospace, Consolas, monospace';
const BANDS = ['#0E1A40', '#111E49', '#142352', '#17295C', '#1B3066', '#203872', '#26427E'];

function bands(): string {
  const step = 100 / BANDS.length;
  const stops = BANDS.map((colour, index) => `${colour} ${(index * step).toFixed(2)}% ${((index + 1) * step).toFixed(2)}%`);
  return `linear-gradient(90deg, ${stops.join(', ')})`;
}

const STYLE = `
* { box-sizing: border-box; }
html { background: #0A1230; }
body { margin: 0; background: #0A1230; color: #FFFFFF; font: 15px/1.45 ${FONT}; }
main { max-width: 1480px; margin: 0 auto; padding: 18px 32px 28px; display: flex; flex-direction: column; gap: 22px; }
h1, h2, h3, p { margin: 0; }
code, .mono { font-family: ${MONO}; }
code { font-size: 0.86em; overflow-wrap: anywhere; }
a { color: #1F4FC4; }
summary { cursor: pointer; list-style: none; }
summary::-webkit-details-marker { display: none; }
summary:focus-visible, a:focus-visible { outline: 3px solid #5B9BFF; outline-offset: 2px; border-radius: 6px; }
.narrow { display: none; }
.muted { color: #B4C2E2; }
.tone-ok { color: #3DD6B0; }
.tone-stop { color: #FF8674; }
.tone-need { color: #FFB938; }
.tone-muted { color: #D3DDF3; }

.top { display: flex; align-items: center; gap: 14px; flex-wrap: wrap; color: #D3DDF3; }
.brand { display: inline-flex; align-items: center; gap: 8px; font-weight: 700; color: #FFFFFF; }
.top .when { font-size: 13px; }
.top .night { margin-left: auto; font-size: 13px; color: #B4C2E2; }

.hero { display: flex; flex-wrap: wrap; gap: 22px; align-items: stretch; }
.hello { flex: 1 1 360px; display: flex; flex-direction: column; gap: 10px; justify-content: center; }
.status { display: inline-flex; align-items: center; gap: 8px; font-weight: 600; }
.dot { width: 10px; height: 10px; border-radius: 50%; background: currentColor; }
h1 { font-size: 54px; line-height: 1.05; font-weight: 700; letter-spacing: -0.01em; }
.summary { color: #D3DDF3; font-size: 17px; max-width: 46ch; }
.result { flex: 1 1 380px; display: flex; flex-direction: column; gap: 12px; justify-content: center; }
.nums { display: flex; gap: 26px; align-items: flex-end; flex-wrap: wrap; }
.num b { display: block; font-size: 48px; line-height: 1; font-weight: 700; }
.num.big b { font-size: 72px; }
.num span { color: #B4C2E2; font-size: 13px; }
.cellbar { display: flex; gap: 9px; flex-wrap: wrap; }
.cellbar .grp { display: flex; gap: 3px; }
.cellbar i { width: 16px; height: 22px; border-radius: 3px; display: block; }
.c-stable { background: #4A5A86; }
.c-fixed { background: #3DD6B0; }
.c-unfixed { background: #FFB938; }
.c-bug { background: #FF8674; }
.caption { font-size: 13px; color: #B4C2E2; }
.needs { flex: 1 1 340px; background: #FFB938; color: #0E1737; border-radius: 18px; padding: 18px 22px; display: flex; flex-direction: column; gap: 10px; }
.needs h2 { font-size: 22px; }
.needs ol { margin: 0; padding-left: 22px; display: grid; gap: 4px; font-weight: 600; }
.needs code { font-weight: 600; }
.needs details { margin-top: 2px; }
.needs summary { display: inline-block; background: #0E1737; color: #FFFFFF; border-radius: 999px; padding: 6px 14px; font-weight: 600; font-size: 14px; }
.needs ul { margin: 10px 0 0; padding-left: 18px; display: grid; gap: 6px; font-size: 13px; }
.clear { flex: 1 1 340px; background: #15224F; border-radius: 18px; padding: 18px 22px; display: flex; flex-direction: column; gap: 6px; justify-content: center; }
.clear h2 { font-size: 22px; color: #3DD6B0; }

.timeline { --cols: 220px 1fr 150px; background: #0E1A40; background-image: ${bands()}; border-radius: 18px; padding: 18px 22px; display: flex; flex-direction: column; gap: 12px; }
.tl-head { display: flex; flex-wrap: wrap; align-items: baseline; gap: 6px 14px; }
.tl-head h2 { font-size: 20px; }
.chips { margin-left: auto; display: flex; gap: 8px; flex-wrap: wrap; }
.chip { border-radius: 999px; padding: 4px 12px; font-size: 13px; font-weight: 600; border: 1px solid currentColor; }
.lanes { position: relative; display: flex; flex-direction: column; }
.lane summary { display: grid; grid-template-columns: var(--cols); align-items: center; min-height: 38px; gap: 12px; }
.ln { display: flex; align-items: center; gap: 10px; min-width: 0; }
.sq { color: #B4C2E2; font-weight: 600; min-width: 1.2em; }
.lname { font-weight: 600; }
.lane .who { display: none; }
.bar { position: relative; height: 20px; border-radius: 4px; background: rgba(255, 255, 255, 0.04); }
.bar i { position: absolute; top: 0; bottom: 0; border-radius: 3px; }
.s-succeeded { background: #3DD6B0; }
.s-waiting, .s-running { background: #FFB938; }
.s-failed { background: #FF8674; }
.s-unknown { background: #4A5A86; }
.lres { font-size: 13px; color: #D3DDF3; text-align: right; }
.ldetail { margin: 2px 0 10px; padding: 10px 14px; background: rgba(10, 18, 48, 0.55); border-radius: 10px; font-size: 14px; color: #D3DDF3; display: grid; gap: 4px; }
.marks { position: absolute; inset: 0; display: grid; grid-template-columns: var(--cols); gap: 12px; pointer-events: none; }
.track { position: relative; }
.marks i { position: absolute; top: 0; bottom: 0; border-left: 2px dashed #FF8674; }
.axis { display: grid; grid-template-columns: var(--cols); gap: 12px; font-size: 12px; color: #B4C2E2; height: 16px; }
.axis .track span { position: absolute; transform: translateX(-50%); white-space: nowrap; }
.axis .track span:first-child { transform: none; }
.axis .track span:last-child { transform: translateX(-100%); }
.legend { display: flex; gap: 16px; flex-wrap: wrap; font-size: 13px; color: #D3DDF3; }
.legend i { display: inline-block; width: 12px; height: 12px; border-radius: 3px; margin-right: 6px; vertical-align: -1px; }

.bottom { display: grid; grid-template-columns: 1.4fr 1fr; gap: 22px; align-items: start; }
.cards .grid { display: grid; grid-template-columns: 1fr 1fr; gap: 14px; }
.card { background: #FFFFFF; color: #0E1737; border-radius: 16px; padding: 16px 18px; border: 2px solid transparent; }
.card[open] { border-color: #CFE0FF; }
.card summary { display: flex; flex-direction: column; gap: 4px; }
.ctitle { color: #46557A; font-weight: 600; }
.cval { font-size: 40px; line-height: 1.1; font-weight: 700; }
.card .more { color: #1F4FC4; font-size: 13px; font-weight: 600; }
.card .tone-ok { color: #0B6E58; }
.card .tone-stop { color: #AE2E24; }
.card .tone-need { color: #8A5200; }
.card .tone-muted { color: #0E1737; }
.card dl { margin: 12px 0 0; padding-top: 10px; border-top: 1px solid #E6EBF5; display: grid; grid-template-columns: 70px 1fr; gap: 6px 10px; font-size: 14px; }
.card dt { color: #46557A; font-weight: 600; }
.card dd { margin: 0; }
.card ul { margin: 0; padding-left: 18px; display: grid; gap: 4px; }
.trust { background: #FFFFFF; color: #0E1737; border-radius: 16px; padding: 18px 20px; display: flex; flex-direction: column; gap: 12px; }
.trust h2 { font-size: 20px; }
.rows { list-style: none; margin: 0; padding: 0; }
.rows li { display: grid; grid-template-columns: 26px 1fr auto; gap: 8px; align-items: center; padding: 8px 0; border-bottom: 1px solid #E6EBF5; }
.mark { width: 22px; height: 22px; border-radius: 50%; display: inline-grid; place-items: center; font-size: 13px; font-weight: 700; color: #FFFFFF; }
.mark.tone-ok { background: #0B6E58; color: #FFFFFF; }
.mark.tone-need { background: #FFF4DC; color: #8A5200; }
.mark.tone-stop { background: #AE2E24; color: #FFFFFF; }
.rows b { text-align: right; font-weight: 600; }
.rows b.tone-ok { color: #0B6E58; }
.rows b.tone-need { color: #8A5200; background: #FFF4DC; border-radius: 6px; padding: 1px 8px; }
.rows b.tone-stop { color: #AE2E24; }
.notproven { background: #FFF4DC; border-left: 5px solid #FFB938; border-radius: 10px; padding: 12px 14px; }
.notproven h3 { color: #8A5200; font-size: 15px; margin-bottom: 6px; }
.notproven ul { margin: 0; padding-left: 18px; display: grid; gap: 4px; font-size: 14px; }
.brief summary { color: #1F4FC4; font-weight: 600; font-size: 14px; }
.brief p { color: #46557A; font-size: 13px; margin-top: 6px; }
.brief blockquote { margin: 8px 0 0; padding: 8px 12px; border-left: 3px solid #E6EBF5; font-size: 14px; }
footer { color: #B4C2E2; font-size: 13px; border-top: 1px solid #1B3066; padding-top: 12px; }

@media (max-width: 759px) {
  main { padding: 16px; gap: 18px; }
  .wide { display: none; }
  .narrow { display: inline; }
  h2.narrow { display: block; }
  h1 { font-size: 44px; }
  .top .night { margin-left: 0; }
  .hero, .hello, .result { display: flex; flex-direction: column; }
  .hero > * { flex: 1 1 auto; }
  .bottom { display: contents; }
  .hero { order: 1; }
  .cards { order: 2; }
  .timeline { order: 3; background: #0E1A40; }
  .trust { order: 4; }
  footer { order: 5; }
  .cards h2 { font-size: 20px; margin-bottom: 10px; }
  .cards .grid { grid-template-columns: 1fr; gap: 0; background: #FFFFFF; border-radius: 16px; overflow: hidden; }
  .card { border-radius: 0; border: 0; border-bottom: 1px solid #E6EBF5; }
  .card[open] { background: #F7F9FD; }
  .card summary { flex-direction: row; align-items: baseline; justify-content: space-between; }
  .cval { font-size: 28px; }
  .tl-head { display: contents; }
  .tl-head h2 { order: 1; }
  .tl-head .muted, .axis, .legend, .marks, .bar { display: none; }
  .lanes { order: 2; }
  .chips { order: 3; margin-left: 0; }
  .lane { position: relative; padding-bottom: 12px; }
  .lane:not(:last-of-type)::after { content: ""; position: absolute; left: 15px; top: 32px; bottom: 0; width: 2px; background: #3DD6B0; }
  .lane summary { grid-template-columns: 1fr auto; align-items: start; }
  .ln { display: grid; grid-template-columns: 32px 1fr; column-gap: 12px; align-items: center; }
  .sq { grid-row: span 2; width: 32px; height: 32px; border-radius: 8px; background: #3DD6B0; color: #0A1230; display: grid; place-items: center; }
  .lane .who { display: block; color: #B4C2E2; font-size: 13px; }
  .lres { padding-top: 6px; }
  .ldetail { margin-left: 44px; }
}

@media print {
  * { print-color-adjust: exact; -webkit-print-color-adjust: exact; }
  main { max-width: none; padding: 12px; }
  details > *:not(summary) { display: block; }
  details::details-content { content-visibility: visible; display: contents; }
  .card, .lane, .trust, .needs, .clear { break-inside: avoid; }
}
`;

const LOGO =
  '<svg width="22" height="22" viewBox="0 0 22 22" aria-hidden="true" focusable="false">' +
  '<path d="M4 6h8M4 11h14M4 16h10" stroke="#3DD6B0" stroke-width="3" stroke-linecap="round" fill="none"/></svg>';

const MARKS: Record<Tone, string> = { ok: '✓', need: '!', stop: '✕', muted: '·' };

function esc(value: string | number): string {
  return escapeHtml(String(value));
}

function link(target: Link): string {
  return `<a href="${esc(target.href)}">${esc(target.label)}</a>`;
}

function items(lines: readonly Line[]): string {
  return lines.map((line) => `<li>${htmlLine(line)}</li>`).join('');
}

function chip(value: Chip, className: string): string {
  return `<span class="${className} tone-${value.tone}">${esc(value.text)}</span>`;
}

/* ---------- hero ---------- */

function topLine(model: HandoverModel): string {
  const when = model.when ? `<span class="mono when">${esc(model.when)}</span>` : '';
  const night = model.nightId ? `<span class="mono night">${esc(model.nightId)}</span>` : '';
  return `<header class="top"><span class="brand">${LOGO}Flaky Test Hunter</span>${when}${night}</header>`;
}

function cellBar(model: HandoverModel): string {
  const { tests } = model;
  const group = (n: number, cls: string) => (n > 0 ? `<span class="grp">${`<i class="${cls}"></i>`.repeat(n)}</span>` : '');
  const cells = group(tests.stable, 'c-stable') + group(tests.fixed, 'c-fixed') + group(tests.unfixed, 'c-unfixed') + group(tests.bugs, 'c-bug');
  return `<div class="cellbar" role="img" aria-label="${esc(tests.caption)}">${cells}</div><p class="caption mono">${esc(tests.caption)}</p>`;
}

function needsBlock(needs: readonly NeedsItem[]): string {
  if (needs.length === 0) return '<aside class="clear"><h2>All clear.</h2><p>Nothing waits for you.</p></aside>';
  const things = needs.length === 1 ? '1 thing for you' : `${needs.length} things for you`;
  const titles = needs.map((item) => `<li>${htmlLine(item.title)}</li>`).join('');
  const details = items(needs.flatMap((item) => item.details));
  return `<aside class="needs"><h2>${esc(things)}</h2><ol>${titles}</ol><details><summary>See the details</summary><ul>${details}</ul></details></aside>`;
}

function hero(model: HandoverModel): string {
  const stops =
    model.stops === undefined ? '' : `<div class="num tone-${model.stops === 0 ? 'ok' : 'stop'}"><b>${esc(model.stops)}</b><span>stops</span></div>`;
  return [
    '<section class="hero">',
    '<div class="hello">',
    `<p class="status tone-${model.status.tone}"><span class="dot"></span>${esc(model.status.text)}</p>`,
    '<h1>Good morning.</h1>',
    `<p class="summary">${esc(model.summary)}</p>`,
    '</div>',
    '<div class="result"><div class="nums">',
    `<div class="num big tone-ok"><b>${esc(model.fixed)}</b><span>flaky tests fixed</span></div>`,
    stops,
    `<div class="num tone-need"><b>${esc(model.waiting)}</b><span>waiting for you</span></div>`,
    `</div>${cellBar(model)}</div>`,
    needsBlock(model.needs),
    '</section>',
  ].join('\n');
}

/* ---------- timeline ---------- */

function bar(timeline: Timeline): string {
  const cells = timeline.cells.map((cell) => `<i class="s-${cell.state}" style="left:${cell.left}%;width:${cell.width}%" title="${esc(`${cell.cycleId}: ${cell.state}`)}"></i>`);
  return `<span class="bar" aria-hidden="true">${cells.join('')}</span>`;
}

function lane(item: Lane, cells: string): string {
  const who = item.who.map((member) => member.split(':')[0]).join(', ');
  return [
    '<details class="lane"><summary>',
    `<span class="ln"><b class="sq">${item.n}</b><span class="lname">${esc(item.name)}</span><span class="who">${esc(who)}</span></span>`,
    cells,
    `<span class="lres mono">${esc(item.result)}</span>`,
    '</summary><div class="ldetail">',
    `<p>${esc(item.does)}</p>`,
    `<p><strong>Who:</strong> ${esc(item.who.join('; '))}</p>`,
    `<p><strong>Check:</strong> ${esc(item.check)}</p>`,
    '</div></details>',
  ].join('');
}

function timelineBlock(timeline: Timeline): string {
  const every = timeline.everyMinutes === undefined ? '' : `one cycle about every ${plural(timeline.everyMinutes, 'minute')} · `;
  const chips = timeline.chips.map((item) => chip(item, 'chip')).join('');
  const cells = bar(timeline);
  const marks = timeline.resumeMarks.map((left) => `<i style="left:${left}%"></i>`).join('');
  const axis = timeline.axis.map((tick) => `<span style="left:${tick.left}%">${esc(tick.label)}</span>`).join('');
  const { legend } = timeline;
  return [
    '<section class="timeline">',
    '<div class="tl-head">',
    `<h2><span class="wide">${esc(plural(timeline.cycles, 'cycle'))}, 6 steps each</span><span class="narrow">Every cycle, 6 steps</span></h2>`,
    `<p class="muted">${esc(every)}one block per cycle${timeline.timed ? '' : ', in cycle order'}</p>`,
    `<p class="chips">${chips}</p>`,
    '</div>',
    '<div class="lanes">',
    ...timeline.lanes.map((item) => lane(item, cells)),
    marks === '' ? '' : `<div class="marks" aria-hidden="true"><span></span><span class="track">${marks}</span><span></span></div>`,
    '</div>',
    axis === '' ? '' : `<div class="axis mono" aria-hidden="true"><span></span><span class="track">${axis}</span><span></span></div>`,
    `<p class="legend"><span><i class="s-succeeded"></i>succeeded ${esc(legend.succeeded)}</span><span><i class="s-waiting"></i>waiting or cut off ${esc(legend.waiting)}</span><span><i class="s-failed"></i>failed ${esc(legend.failed)}</span></p>`,
    '</section>',
  ].join('\n');
}

/* ---------- cards, trust, footer ---------- */

function card(item: Card): string {
  const what = item.what.length > 0 ? `<ul>${items(item.what)}</ul>` : 'None.';
  return [
    `<details class="card" id="card-${esc(item.id)}"><summary>`,
    `<span class="ctitle">${esc(item.title)}</span><b class="cval tone-${item.tone}">${esc(item.value)}</b><span class="more">See the details</span>`,
    '</summary><dl>',
    `<dt>What</dt><dd>${what}</dd>`,
    `<dt>Who</dt><dd>${esc(item.who)}</dd>`,
    `<dt>Link</dt><dd>${link(item.link)}</dd>`,
    `<dt>Checked</dt><dd>${esc(item.checked)}</dd>`,
    '</dl></details>',
  ].join('');
}

function trustBlock(model: HandoverModel): string {
  const rows = model.trust.map(
    (row) => `<li><span class="mark tone-${row.tone}" aria-hidden="true">${MARKS[row.tone]}</span><span>${esc(row.label)}</span><b class="tone-${row.tone}">${esc(row.value)}</b></li>`,
  );
  const brief = model.brief
    ? `<details class="brief"><summary>The 5-line brief (reporter-agent, local model)</summary><p>${esc(model.brief.label)}</p><blockquote>${model.brief.lines.map((line) => esc(line)).join('<br>')}</blockquote></details>`
    : '';
  return [
    '<section class="trust">',
    '<h2>Can you trust it?</h2>',
    `<ul class="rows">${rows.join('')}</ul>`,
    `<div class="notproven"><h3>Not proven</h3><ul>${items(model.notProven)}</ul></div>`,
    brief,
    '</section>',
  ].join('\n');
}

/** The handover page for a model. */
export function renderHandoverHtml(model: HandoverModel): string {
  const title = model.nightId ? `Night shift handover · ${model.nightId}` : 'Night shift handover';
  return [
    '<!doctype html>',
    '<html lang="en">',
    '<head>',
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<title>${esc(title)}</title>`,
    `<style>${STYLE}</style>`,
    '</head>',
    '<body>',
    '<main>',
    topLine(model),
    hero(model),
    timelineBlock(model.timeline),
    '<div class="bottom">',
    `<section class="cards"><h2 class="narrow">What got done</h2><div class="grid">${model.cards.map(card).join('\n')}</div></section>`,
    trustBlock(model),
    '</div>',
    `<footer><p>Every number comes from <code>ledger.jsonl</code>, <code>history.json</code> and <code>shift.json</code>. Built with Tirion, runs on Omega. — the night crew · ${link(model.links.repo)}</p></footer>`,
    '</main>',
    '</body>',
    '</html>',
    '',
  ].join('\n');
}

/** The morning report as one self-contained HTML page (the night shift handover). */
export function renderReportHtml(input: ReportInput, sources: HandoverSources = {}): string {
  return renderHandoverHtml(buildHandover(input, sources));
}
