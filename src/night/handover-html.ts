import {
  buildHandover,
  type Activity,
  type Card,
  type Chip,
  type HandoverModel,
  type HandoverSources,
  type Lane,
  type Link,
  type NeedsItem,
  type Timeline,
  type Tone,
} from './handover.js';
import { escapeHtml, htmlLine, plural, type Line, type ReportInput } from './report.js';

/**
 * The morning report as the "Night Shift handover" page: one self-contained HTML file, inline CSS, no script, no web
 * fonts, every value escaped. One narrow column that reads the same on a phone and a laptop: a dark summary block,
 * a grid of result cards, the night's activity, what waits for you, then the proof. Cards, needs and lanes are
 * `<details>`; the phone layout is CSS only (`@media`).
 */

const FONT = '"Instrument Sans", Inter, system-ui, -apple-system, "Segoe UI", sans-serif';
const MONO = '"JetBrains Mono", ui-monospace, Consolas, monospace';

const STYLE = `
* { box-sizing: border-box; }
html { background: #F5F6F8; }
body { margin: 0; background: #F5F6F8; color: #0F172A; font: 15px/1.45 ${FONT}; }
main { max-width: 880px; margin: 0 auto; padding: 20px 16px 28px; display: flex; flex-direction: column; gap: 12px; }
h1, h2, h3, p { margin: 0; }
h2 { font-size: 17px; line-height: 1.3; font-weight: 700; }
code, .mono { font-family: ${MONO}; }
code { font-size: 0.86em; overflow-wrap: anywhere; }
a { color: #1F4FC4; }
svg { flex: none; }
summary { cursor: pointer; list-style: none; }
summary::-webkit-details-marker { display: none; }
summary:focus-visible, a:focus-visible { outline: 3px solid #5B9BFF; outline-offset: 2px; border-radius: 6px; }
.narrow { display: none; }
.muted { color: #5B6475; font-size: 13px; }
.tone-ok { color: #0B6E4F; }
.tone-stop { color: #AE2E24; }
.tone-need { color: #8A5200; }
.tone-muted { color: #0F172A; }
.pill, .chip { display: inline-flex; align-items: center; border-radius: 999px; padding: 2px 10px; font-size: 12px; line-height: 1.5; font-weight: 700; }
.pill.tone-ok, .chip.tone-ok { background: #DDF5E7; }
.pill.tone-need, .chip.tone-need { background: #FFEFD2; }
.pill.tone-stop, .chip.tone-stop { background: #FDE3DD; }
.pill.tone-muted, .chip.tone-muted { background: #EEF1F5; color: #46557A; }
.sec-head { display: flex; align-items: center; justify-content: space-between; gap: 6px 12px; flex-wrap: wrap; }
.chips { display: flex; gap: 6px; flex-wrap: wrap; }

.hero { background: #0F1B33; color: #FFFFFF; border-radius: 14px; padding: 18px 22px 20px; display: flex; flex-direction: column; gap: 8px; }
.hero-top { display: flex; align-items: center; justify-content: space-between; gap: 8px 12px; flex-wrap: wrap; }
.brand { display: inline-flex; align-items: center; gap: 8px; font-size: 14px; font-weight: 700; letter-spacing: 0.04em; text-transform: uppercase; }
.brand svg { color: #7FE3C0; }
.status { display: inline-flex; align-items: center; gap: 6px; border-radius: 999px; padding: 3px 11px; font-size: 12px; font-weight: 700; letter-spacing: 0.03em; text-transform: uppercase; background: rgba(255, 255, 255, 0.08); }
.dot { width: 7px; height: 7px; border-radius: 50%; background: currentColor; }
.hero .tone-ok { color: #4ADE9F; }
.hero .tone-stop { color: #FF9B8A; }
.hero .tone-need { color: #FBBF5A; }
.hero .tone-muted { color: #D3DDF3; }
h1 { font-size: 30px; line-height: 1.15; font-weight: 700; letter-spacing: -0.01em; margin-top: 6px; }
.summary { color: #D3DDF3; }
.meta { display: flex; gap: 2px 14px; flex-wrap: wrap; color: #9FB0CF; font-size: 12px; }
.nums { display: grid; grid-template-columns: repeat(auto-fit, minmax(96px, 1fr)); gap: 12px; margin-top: 8px; }
.num b { display: block; font-size: 30px; line-height: 1.15; font-weight: 700; }
.num span { color: #B9C4D9; font-size: 13px; }
.meter { height: 8px; border-radius: 999px; background: #26365A; overflow: hidden; margin-top: 6px; }
.meter i { display: block; height: 100%; border-radius: 999px; background: #4ADE9F; }
.meter-cap { display: flex; justify-content: space-between; gap: 12px; color: #B9C4D9; font-size: 13px; }
.meter-cap b { color: #FFFFFF; font-size: 12px; }
.cellbar { display: flex; gap: 6px; flex-wrap: wrap; margin-top: 6px; }
.cellbar .grp { display: flex; gap: 3px; }
.cellbar i { width: 12px; height: 12px; border-radius: 3px; display: block; }
.c-stable { background: #4A5A86; }
.c-fixed { background: #4ADE9F; }
.c-unfixed { background: #FBBF5A; }
.c-bug { background: #FF9B8A; }
.caption { color: #9FB0CF; font-size: 12px; }

.cards .grid { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; }
.card { background: #FFFFFF; border: 1px solid #E3E7ED; border-radius: 14px; padding: 14px 16px; min-width: 0; }
.card[open] { grid-column: 1 / -1; border-color: #B9CCF5; }
.card summary { display: flex; flex-direction: column; gap: 2px; }
.chead { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 8px; }
.cval { font-size: 28px; line-height: 1.2; font-weight: 700; overflow-wrap: anywhere; }
.ctitle { font-weight: 600; }
.card .more { color: #1F4FC4; font-size: 12px; font-weight: 600; margin-top: 2px; }
.card dl { margin: 12px 0 0; padding-top: 10px; border-top: 1px solid #E3E7ED; display: grid; grid-template-columns: 70px 1fr; gap: 6px 10px; font-size: 14px; }
.card dt { color: #5B6475; font-weight: 600; }
.card dd { margin: 0; min-width: 0; }
.card ul { margin: 0; padding-left: 18px; display: grid; gap: 4px; }

.activity, .timeline, .trust, .clear { background: #FFFFFF; border: 1px solid #E3E7ED; border-radius: 14px; padding: 16px 18px; }
.events { list-style: none; margin: 12px 0 0; padding: 0; }
.events li { position: relative; display: grid; grid-template-columns: 22px 1fr; column-gap: 12px; padding-bottom: 14px; }
.events li:last-child { padding-bottom: 0; }
.events li:not(:last-child)::after { content: ""; position: absolute; left: 10px; top: 26px; bottom: 2px; width: 1px; background: #D5DAE3; }
.events .n { text-align: center; font-weight: 600; }
.ev { font-weight: 700; }
.evd { color: #5B6475; font-size: 14px; margin-top: 2px; }
.tz { margin-top: 10px; }

.needs { background: #FFF9EC; border: 1px solid #F1D9A6; border-radius: 14px; padding: 16px 18px 6px; }
.need { border-top: 1px solid #F1E3C2; }
.need:first-of-type { border-top: 0; margin-top: 6px; }
.need summary { display: grid; grid-template-columns: 22px 1fr 18px; gap: 12px; align-items: center; padding: 10px 0; }
.ntitle { font-weight: 700; min-width: 0; }
.nsub { display: block; color: #5B6475; font-size: 13px; font-weight: 400; }
.go { color: #46557A; transition: transform 0.15s; }
.need[open] .go { transform: rotate(90deg); }
.need ul { margin: 0 0 12px 34px; padding-left: 16px; display: grid; gap: 6px; font-size: 13px; }
.clear { display: flex; flex-direction: column; gap: 4px; }
.clear p { color: #5B6475; }

.timeline { --cols: 190px 1fr 118px; display: flex; flex-direction: column; gap: 10px; }
.tl-head { display: flex; flex-wrap: wrap; align-items: baseline; gap: 2px 12px; }
.lanes { position: relative; display: flex; flex-direction: column; }
.lane summary { display: grid; grid-template-columns: var(--cols); align-items: center; min-height: 34px; gap: 12px; }
.ln { display: flex; align-items: center; gap: 10px; min-width: 0; }
.sq { color: #5B6475; font-weight: 600; min-width: 1.2em; }
.lname { font-weight: 600; }
.lane .who { display: none; }
.bar { position: relative; height: 16px; border-radius: 4px; background: #F0F2F6; }
.bar i { position: absolute; top: 0; bottom: 0; border-radius: 3px; }
.s-succeeded { background: #2FBF8F; }
.s-waiting, .s-running { background: #F0A92B; }
.s-failed { background: #E5604F; }
.s-unknown { background: #B4BDCC; }
.lres { font-size: 12px; color: #46557A; text-align: right; }
.ldetail { margin: 2px 0 10px; padding: 10px 14px; background: #F5F6F8; border-radius: 10px; font-size: 14px; color: #2B3550; display: grid; gap: 4px; }
.marks { position: absolute; inset: 0; display: grid; grid-template-columns: var(--cols); gap: 12px; pointer-events: none; }
.track { position: relative; }
.marks i { position: absolute; top: 0; bottom: 0; border-left: 2px dashed #E5604F; }
.axis { display: grid; grid-template-columns: var(--cols); gap: 12px; font-size: 11px; color: #5B6475; height: 16px; }
.axis .track span { position: absolute; transform: translateX(-50%); white-space: nowrap; }
.axis .track span:first-child { transform: none; }
.axis .track span:last-child { transform: translateX(-100%); }
.legend { display: flex; gap: 4px 16px; flex-wrap: wrap; font-size: 13px; color: #46557A; }
.legend i { display: inline-block; width: 12px; height: 12px; border-radius: 3px; margin-right: 6px; vertical-align: -1px; }

.trust { display: flex; flex-direction: column; gap: 10px; }
.rows { list-style: none; margin: 0; padding: 0; }
.rows li { display: grid; grid-template-columns: 26px minmax(110px, auto) 1fr; gap: 4px 10px; align-items: center; padding: 8px 0; border-bottom: 1px solid #E3E7ED; }
.mark { width: 22px; height: 22px; border-radius: 50%; display: inline-grid; place-items: center; font-size: 13px; font-weight: 700; }
.mark.tone-ok { background: #0B6E4F; color: #FFFFFF; }
.mark.tone-need { background: #FFEFD2; color: #8A5200; }
.mark.tone-stop { background: #AE2E24; color: #FFFFFF; }
.mark.tone-muted { background: #EEF1F5; color: #46557A; }
.rows b { text-align: right; font-weight: 600; overflow-wrap: anywhere; }
.notproven { background: #FFF9EC; border-left: 4px solid #F0A92B; border-radius: 10px; padding: 12px 14px; }
.notproven h3 { color: #8A5200; font-size: 15px; margin-bottom: 6px; }
.notproven ul { margin: 0; padding-left: 18px; display: grid; gap: 4px; font-size: 14px; }
.brief summary { color: #1F4FC4; font-weight: 600; font-size: 14px; }
.brief p { color: #5B6475; font-size: 13px; margin-top: 6px; }
.brief blockquote { margin: 8px 0 0; padding: 8px 12px; border-left: 3px solid #E3E7ED; font-size: 14px; }
footer { color: #5B6475; font-size: 13px; text-align: center; padding: 8px 4px 0; }

@media (max-width: 759px) {
  main { padding: 12px 10px 22px; gap: 10px; }
  .wide { display: none; }
  .narrow { display: inline; }
  .hero { padding: 16px 16px 18px; }
  h1 { font-size: 26px; }
  .num b { font-size: 26px; }
  .cards .grid { gap: 10px; }
  .card { padding: 12px 14px; }
  .cval { font-size: 24px; }
  .card dl { grid-template-columns: 1fr; gap: 2px; }
  .card dd { margin-bottom: 8px; }
  .activity, .timeline, .trust, .clear, .needs { padding-left: 14px; padding-right: 14px; }
  .need ul { margin-left: 0; }
  .tl-head .muted, .axis, .legend, .marks, .bar { display: none; }
  .lane { position: relative; padding-bottom: 12px; }
  .lane:last-of-type { padding-bottom: 0; }
  .lane:not(:last-of-type)::after { content: ""; position: absolute; left: 13px; top: 30px; bottom: 0; width: 2px; background: #BFEBDB; }
  .lane summary { grid-template-columns: 1fr auto; align-items: start; }
  .ln { display: grid; grid-template-columns: 28px 1fr; column-gap: 12px; align-items: center; }
  .sq { grid-row: span 2; width: 28px; height: 28px; border-radius: 8px; background: #DDF5E7; color: #0B6E4F; display: grid; place-items: center; }
  .lane .who { display: block; color: #5B6475; font-size: 13px; }
  .lres { padding-top: 5px; }
  .ldetail { margin-left: 40px; }
  .rows li { grid-template-columns: 26px 1fr; }
  .rows b { grid-column: 2; text-align: left; }
}

@media (max-width: 359px) {
  .cards .grid { grid-template-columns: 1fr; }
}

@media print {
  * { print-color-adjust: exact; -webkit-print-color-adjust: exact; }
  html, body { background: #FFFFFF; }
  main { max-width: none; padding: 12px; }
  details > *:not(summary) { display: block; }
  details::details-content { content-visibility: visible; display: contents; }
  .card, .lane, .trust, .needs, .clear, .activity { break-inside: avoid; }
}
`;

/** A small line icon: paths on a 24 by 24 grid, drawn in the text colour. */
function icon(paths: string, size = 20): string {
  return (
    `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" ` +
    `stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">${paths}</svg>`
  );
}

const MOON = '<path d="M20 14.5A8 8 0 0 1 9.5 4a8 8 0 1 0 10.5 10.5Z"/>';
const CHEVRON = '<path d="m9 6 6 6-6 6"/>';
const BRANCH =
  '<circle cx="6" cy="6" r="2.5"/><circle cx="6" cy="18" r="2.5"/><circle cx="18" cy="18" r="2.5"/><path d="M6 8.5v7M18 15.5V10a3 3 0 0 0-3-3h-3M14 4.5 11.5 7 14 9.5"/>';
const CARD_ICONS: Record<string, string> = {
  flaky: '<path d="M9 3h6M10 3v6l-5 9a2 2 0 0 0 1.8 3h10.4a2 2 0 0 0 1.8-3l-5-9V3M7.5 15h9"/>',
  bugs: '<rect x="8" y="7" width="8" height="12" rx="4"/><path d="M12 7V4M8 11H4M20 11h-4M8 15H4M20 15h-4M9 5 7.5 3.5M15 5l1.5-1.5"/>',
  runs: '<path d="M4 12a8 8 0 0 1 13.7-5.7L20 8.5M20 4v4.5h-4.5M20 12a8 8 0 0 1-13.7 5.7L4 15.5M4 20v-4.5h4.5"/>',
  sonar: '<path d="M12 3 5 6v5c0 4.4 2.9 8.3 7 10 4.1-1.7 7-5.6 7-10V6l-7-3Z"/><path d="m9 12 2 2 4-4"/>',
};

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

function cellBar(model: HandoverModel): string {
  const { tests } = model;
  const group = (n: number, cls: string) => (n > 0 ? `<span class="grp">${`<i class="${cls}"></i>`.repeat(n)}</span>` : '');
  const cells = group(tests.stable, 'c-stable') + group(tests.fixed, 'c-fixed') + group(tests.unfixed, 'c-unfixed') + group(tests.bugs, 'c-bug');
  return `<div class="cellbar" role="img" aria-label="${esc(tests.caption)}">${cells}</div><p class="caption mono">${esc(tests.caption)}</p>`;
}

/** The share of the night's cycles that finished, as a bar. Nothing without a cycle. */
function meter(timeline: Timeline): string {
  if (timeline.cycles === 0) return '';
  const done = timeline.legend.succeeded;
  const percent = Math.round((done / timeline.cycles) * 1000) / 10;
  const label = `${done} of ${plural(timeline.cycles, 'cycle')} finished`;
  return [
    `<div class="meter" role="img" aria-label="${esc(label)}"><i style="width:${percent}%"></i></div>`,
    `<p class="meter-cap"><span>${esc(label)}</span><b class="mono">${percent}%</b></p>`,
  ].join('');
}

function hero(model: HandoverModel): string {
  const stops =
    model.stops === undefined ? '' : `<div class="num tone-${model.stops === 0 ? 'ok' : 'stop'}"><b>${esc(model.stops)}</b><span>stops</span></div>`;
  const when = model.when ? `<span class="when">${esc(model.when)}</span>` : '';
  const night = model.nightId ? `<span class="night">${esc(model.nightId)}</span>` : '';
  return [
    '<section class="hero">',
    '<header class="hero-top">',
    `<span class="brand">${icon(MOON)}Night shift</span>`,
    `<p class="status tone-${model.status.tone}"><span class="dot"></span>${esc(model.status.text)}</p>`,
    '</header>',
    '<h1>Good morning.</h1>',
    `<p class="summary">${esc(model.summary)}</p>`,
    `<p class="meta mono"><span>Flaky Test Hunter</span>${when}${night}</p>`,
    '<div class="nums">',
    `<div class="num big tone-ok"><b>${esc(model.fixed)}</b><span>flaky tests fixed</span></div>`,
    stops,
    `<div class="num tone-need"><b>${esc(model.waiting)}</b><span>waiting for you</span></div>`,
    '</div>',
    meter(model.timeline),
    cellBar(model),
    '</section>',
  ].join('\n');
}

/* ---------- cards ---------- */

function card(item: Card): string {
  const what = item.what.length > 0 ? `<ul>${items(item.what)}</ul>` : 'None.';
  return [
    `<details class="card" id="card-${esc(item.id)}"><summary>`,
    `<span class="chead">${icon(CARD_ICONS[item.id] ?? '')}<span class="pill tone-${item.tone}">${esc(item.badge)}</span></span>`,
    `<b class="cval tone-${item.tone}">${esc(item.value)}</b><span class="ctitle">${esc(item.title)}</span><span class="more">See the details</span>`,
    '</summary><dl>',
    `<dt>What</dt><dd>${what}</dd>`,
    `<dt>Who</dt><dd>${esc(item.who)}</dd>`,
    `<dt>Link</dt><dd>${link(item.link)}</dd>`,
    `<dt>Checked</dt><dd>${esc(item.checked)}</dd>`,
    '</dl></details>',
  ].join('');
}

/* ---------- overnight activity ---------- */

function activityBlock(activity: readonly Activity[], chips: readonly Chip[]): string {
  if (activity.length === 0) return '';
  const rows = activity.map(
    (item, index) =>
      `<li><b class="n tone-${item.tone}">${index + 1}</b><div><p class="ev"><span class="mono">${esc(item.time)}</span> · ${esc(item.title)}</p><p class="evd">${esc(item.detail)}</p></div></li>`,
  );
  return [
    '<section class="activity">',
    `<div class="sec-head"><h2>Overnight activity</h2><p class="chips">${chips.map((item) => chip(item, 'chip')).join('')}</p></div>`,
    `<ol class="events">${rows.join('')}</ol>`,
    '<p class="muted tz">Times are in UTC.</p>',
    '</section>',
  ].join('\n');
}

/* ---------- your attention ---------- */

function needsBlock(needs: readonly NeedsItem[]): string {
  if (needs.length === 0) {
    return '<aside class="clear"><div class="sec-head"><h2>All clear.</h2><span class="pill tone-ok">0 pending</span></div><p>Nothing waits for you.</p></aside>';
  }
  const rows = needs.map(
    (item) =>
      `<details class="need"><summary>${icon(BRANCH)}<span class="ntitle">${htmlLine(item.title)}<span class="nsub">See the details</span></span>` +
      `<span class="go">${icon(CHEVRON, 18)}</span></summary><ul>${items(item.details)}</ul></details>`,
  );
  return [
    '<aside class="needs">',
    `<div class="sec-head"><h2>Your attention required</h2><span class="pill tone-need">${needs.length} pending</span></div>`,
    rows.join('\n'),
    '</aside>',
  ].join('\n');
}

/* ---------- every cycle, 6 steps ---------- */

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
  const cells = bar(timeline);
  const marks = timeline.resumeMarks.map((left) => `<i style="left:${left}%"></i>`).join('');
  // The column is narrow: an hour mark that would sit under the end label is left out.
  const ticks = timeline.axis.filter((tick, index, all) => index === all.length - 1 || tick.left < 82);
  const axis = ticks.map((tick) => `<span style="left:${tick.left}%">${esc(tick.label)}</span>`).join('');
  const { legend } = timeline;
  return [
    '<section class="timeline">',
    '<div class="tl-head">',
    `<h2><span class="wide">${esc(plural(timeline.cycles, 'cycle'))}, 6 steps each</span><span class="narrow">Every cycle, 6 steps</span></h2>`,
    `<p class="muted">${esc(every)}one block per cycle${timeline.timed ? '' : ', in cycle order'}</p>`,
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

/* ---------- trust, footer ---------- */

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
    hero(model),
    `<section class="cards"><div class="grid">${model.cards.map(card).join('\n')}</div></section>`,
    activityBlock(model.activity, model.timeline.chips),
    needsBlock(model.needs),
    timelineBlock(model.timeline),
    trustBlock(model),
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
