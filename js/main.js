import { loadScoreFiles, analyzePage, buildLayout, fitMeasuresToScore } from './layout.js';
import { scoreFromPdfGlyphs, noteheadBoxes } from './pdfnotes.js';
import { bitmapSymbols, scoreFromBitmap, scanHeadBoxes, withStaffFixes, headerOf } from './bitmapnotes.js';
import { checkWithAudio, transpName } from './scancheck.js';
import { loadMusicXMLFile, parseMIDI } from './musicxml.js';
import { decodeAudioFile, waveformPeaks } from './audio.js';
import { alignScoreToAudio } from './align.js';
import { Renderer, DEFAULT_SETTINGS, scorePosition, eventIndexAt, computeVisits, screenSummary, cropRect, musicStart } from './render.js';
import { exportVideo, chooseFormat } from './export.js';

const $ = id => document.getElementById(id);

// ------------------------------------------------------------------ state
export const project = { pages: [], systems: [], measures: [], events: [], layouts: [], startTime: 0, endTime: 0, userEnd: false, settings: { ...DEFAULT_SETTINGS } };
let score = null;            // symbolic score from MusicXML / MIDI
let audioBuffer = null, peaks = null;
const renderer = new Renderer(project);
let curTime = 0, playing = false, selEvent = -1, curPage = 0, selLayout = -1;
// selected In or Out point of the timeline ('in' | 'out' | null)
let selIO = null;
let autoEnd = null; // where the aligner found the music to end (the Out point goes back there when reset)
// selected timing markers (indices into project.events); selEvent is the one shown in the inspector
let selSet = new Set();
window.barline = { project, get score() { return score; }, renderer, seek: t => seek(t), get tl() { return tl; }, get selSet() { return selSet; } }; // for debugging / automation

let lastStatus = '';
function status(msg) { lastStatus = msg; $('status').textContent = msg; $('status').title = msg; }
// a hint while the mouse is over something in the timeline; the last status comes back when it leaves
function hint(msg) { $('status').textContent = msg || lastStatus; }
const fmt = t => { t = Math.max(0, t); const m = Math.floor(t / 60); return `${m}:${(t - m * 60).toFixed(2).padStart(5, '0')}`; };
const label = i => (score && score.measures[i] && project.measures.length === score.measures.length) ? score.measures[i].number : String(i + 1);
const duration = () => project.endTime || (audioBuffer ? audioBuffer.duration : (project.events.length ? project.events[project.events.length - 1].t + 2 : 10));
// the whole recording (the Out point can be dragged up to its end)
const audioEnd = () => (audioBuffer ? audioBuffer.duration : Math.max(duration(), project.events.length ? project.events[project.events.length - 1].t + 2 : 10));
function clearSel() { selEvent = -1; selSet = new Set(); selLayout = -1; selIO = null; }

// ------------------------------------------------------------------ undo
const undoStack = [], redoStack = [];
const snapshot = () => JSON.stringify({ s: project.systems, m: project.measures, e: project.events, l: project.layouts, st: project.startTime, et: project.endTime, ue: project.userEnd });
function pushUndo() { undoStack.push(snapshot()); if (undoStack.length > 200) undoStack.shift(); redoStack.length = 0; }
function restore(snap) { const o = JSON.parse(snap); project.systems = o.s; project.measures = o.m; project.events = o.e; project.layouts = o.l || []; if (o.et !== undefined) { project.startTime = o.st || 0; project.endTime = o.et; project.userEnd = !!o.ue; } selSet = new Set(); selEvent = -1; selLayout = -1; selIO = null; changed(); }
function undo() { if (!undoStack.length) return; redoStack.push(snapshot()); restore(undoStack.pop()); }
function redo() { if (!redoStack.length) return; undoStack.push(snapshot()); restore(redoStack.pop()); }

// Re-sorts systems (page, y) and measures (system, x) after edits; remaps event measure indices.
// Items flagged `_del` are dropped (events pointing at them are dropped as well).
function reindex() {
  const sysOrder = project.systems.map((s, i) => ({ s, i })).filter(o => !o.s._del).sort((a, b) => a.s.page - b.s.page || a.s.y0 - b.s.y0);
  const sysMap = new Map(sysOrder.map((o, k) => [o.i, k]));
  const ms = project.measures.map((m, i) => ({ m, i })).filter(o => !o.m._del && sysMap.has(o.m.system));
  ms.forEach(o => { o.m.system = sysMap.get(o.m.system); });
  ms.sort((a, b) => a.m.system - b.m.system || a.m.x0 - b.m.x0);
  const mMap = new Map(ms.map((o, k) => [o.i, k]));
  project.systems = sysOrder.map(o => o.s);
  project.measures = ms.map(o => o.m);
  project.events = project.events.filter(e => mMap.has(e.measure)).map(e => ({ ...e, measure: mMap.get(e.measure) }));
}

function changed() {
  project.events.sort((a, b) => a.t - b.t);
  // notes read from the PDF follow the measures: rebuild them when barlines were added or removed
  if (fromPages(score) && score.measures.length !== project.measures.length) score = pdfScore() || score;
  if (selEvent >= project.events.length) selEvent = -1;
  selSet = new Set([...selSet].filter(k => k < project.events.length));
  if (selEvent >= 0 && !selSet.size) selSet.add(selEvent);
  renderer.invalidate();
  updateStats(); drawPage(); drawTimeline(); drawPreview(); updateInspector();
}

function updateStats() {
  const P = project;
  let txt = P.pages.length ? `${P.pages.length} page(s) · ${P.systems.length} systems · ${P.measures.length} measures` : 'No score loaded.';
  let warn = false;
  if (score) {
    txt += `<br>${score.source === 'pdf' ? 'Notes read from the PDF' : score.source === 'scan' ? 'Notes read from the scanned pages' : `Symbolic score (${score.source})`}: ${score.measures.length} measures, ${score.notes.length} notes, ${score.playOrder.length} measures played with repeats`;
    if (P.measures.length && score.measures.length !== P.measures.length) { txt += `<br>⚠ measure counts differ: fix barlines or use “Fit measures to MusicXML”.`; warn = true; }
  }
  if (P.systems.length) txt += `<br>Video shows ${P.settings.mode === 'scroll' ? 'a scrolling strip' : (screenSummary(P) || 'lines as set (needs timing)')}.`;
  $('layoutStat').innerHTML = txt; $('layoutStat').classList.toggle('warn', warn);
  const nVis = P.events.length ? computeVisits(P).length : 0;
  $('timingStat').innerHTML = `${P.events.length} timing markers · ${nVis} line changes` + (audioBuffer ? `<br>Audio ${fmt(audioBuffer.duration)}` : '<br>No audio loaded');
  $('bAlign').disabled = !((score || P.pages.some(p => p.glyphs && p.glyphs.length)) && audioBuffer && P.measures.length);
}

// ------------------------------------------------------------------ file loading
$('fScore').onchange = async e => {
  const files = [...e.target.files].sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
  if (!files.length) return;
  try {
    status('Loading score…');
    project.pages = await loadScoreFiles(files, status);
    curPage = 0; project.systems = []; project.measures = []; project.events = []; project.layouts = [];
    undoStack.length = 0;
    fitPageZoom();
    await detect();
  } catch (err) { console.error(err); status('Error: ' + err.message); }
  e.target.value = '';
};

$('fAudio').onchange = async e => {
  const f = e.target.files[0]; if (!f) return;
  try {
    status('Decoding audio…');
    stop();
    audioBuffer = await decodeAudioFile(f, p => status(`Decoding audio… ${Math.round(p * 100)}%`));
    peaks = waveformPeaks(audioBuffer);
    project.startTime = 0; project.endTime = audioBuffer.duration; project.userEnd = false;
    tl.t0 = 0; tl.pps = Math.max(5, tl.width() / audioBuffer.duration);
    status(`Audio loaded: ${f.name}${/^video\//.test(f.type) || /\.(mp4|mov|m4v|mkv|webm|avi)$/i.test(f.name) ? ' (audio track from the video)' : ''}`);
    changed();
  } catch (err) { console.error(err); status('Could not decode audio: ' + err.message); }
  e.target.value = '';
};

$('fSym').onchange = async e => {
  const f = e.target.files[0]; if (!f) return;
  try {
    score = /\.midi?$/i.test(f.name) ? parseMIDI(await f.arrayBuffer()) : await loadMusicXMLFile(f);
    status(`Loaded ${f.name}: ${score.measures.length} measures, ${score.notes.length} notes`);
    changed();
  } catch (err) { console.error(err); status('Could not read file: ' + err.message); }
  e.target.value = '';
};

async function detect() {
  if (!project.pages.length) return;
  if (project.events.length && !confirm('Re-detecting the layout replaces all systems and measures, and drops timing markers that no longer fit. Continue?')) return;
  pushUndo();
  const analyses = [];
  for (let i = 0; i < project.pages.length; i++) {
    status(`Analysing page ${i + 1}/${project.pages.length}…`);
    await new Promise(r => setTimeout(r));
    analyses.push(analyzePage(project.pages[i].canvas, { stavesPerSystem: parseInt($('sStaves').value, 10), heads: noteheadBoxes(project.pages[i].glyphs), segs: project.pages[i].segs }));
  }
  let { systems, measures } = buildLayout(project.pages, analyses);
  // scanned pages: find the noteheads in the image and analyse those pages again with them (empty measures at
  // the ends of lines, where the music starts)
  const scans = project.pages.map(p => !noteheadBoxes(p.glyphs).length);
  if (scans.some(Boolean) && systems.length) {
    status('Looking for notes in the scanned pages…');
    await new Promise(r => setTimeout(r));
    const boxes = scanHeadBoxes(project.pages, systems);
    for (let i = 0; i < project.pages.length; i++) {
      if (!scans[i] || !boxes[i].length) continue;
      status(`Analysing page ${i + 1}/${project.pages.length} again with its notes…`);
      await new Promise(r => setTimeout(r));
      analyses[i] = analyzePage(project.pages[i].canvas, { stavesPerSystem: parseInt($('sStaves').value, 10), heads: boxes[i], approxHeads: true });
    }
    ({ systems, measures } = buildLayout(project.pages, analyses));
  }
  project.systems = systems; project.measures = measures;
  project.events = project.events.filter(ev => ev.measure < measures.length);
  let msg = `Detected ${systems.length} systems and ${measures.length} measures. Check them on the page and fix if needed.`;
  if (!score || fromPages(score)) {
    const ps = pdfScore();
    if (ps) { score = ps; msg += ps.source === 'scan' ? ` Found ${ps.notes.length} notes in the scanned pages, enough for auto-align (load a MusicXML or MIDI to use that instead).` : ` Read ${ps.notes.length} notes from the PDF's music font, enough for auto-align (load a MusicXML or MIDI to use that instead).`; }
  }
  status(msg);
  changed();
}
$('bDetect').onclick = detect;

$('bFit').onclick = () => {
  if (!score) return status('Load a MusicXML file first.');
  if (score.source !== 'musicxml') return status('System breaks are only known from MusicXML.');
  pushUndo();
  const r = fitMeasuresToScore(project, score);
  status(r.ok ? 'Measures fitted to the MusicXML system breaks.' : r.msg);
  changed();
};

// ------------------------------------------------------------------ timing
// The score used for alignment: a loaded MusicXML/MIDI, or else the notes read from the PDF's music font
// (rebuilt from the current systems and measures, so barline fixes in the page editor are taken into account).
// (or, for scans, from the noteheads, clefs and keys found in the page images: see bitmapnotes.js)
const fromPages = s => !!s && (s.source === 'pdf' || s.source === 'scan');
let scanCache = { key: '', items: null }; // symbols found in the images depend on the systems only
function pdfScore(opts = {}) {
  if (!project.measures.length) return null;
  const glyph = project.pages.some(p => p.glyphs && p.glyphs.length) ? scoreFromPdfGlyphs(project.pages, project.systems, project.measures, opts) : null;
  if (glyph) return glyph;
  const key = JSON.stringify(project.systems.map(s => [s.page, s.x0, s.x1, s.y0, s.y1, s.staves.map(t => [t.top, t.bottom])]));
  if (scanCache.key !== key) scanCache = { key, items: bitmapSymbols(project.pages, project.systems) };
  return scoreFromBitmap(project.pages, project.systems, project.measures, withStaffFixes(scanCache.items, project.systems), opts);
}
// clefs and keys read from a scan, per staff (for the page view), or null when the notes do not come from a scan
function scanHeaders() {
  if (!score || score.source !== 'scan' || !scanCache.items) return null;
  if (!scanCache.hdr) scanCache.hdr = headerOf(scanCache.items);
  return scanCache.hdr;
}
function alignmentScore() { return score && !fromPages(score) ? score : pdfScore(); }

$('bAlign').onclick = async () => {
  try {
    $('bAlign').disabled = true;
    const t0 = performance.now();
    const sc = alignmentScore();
    if (!sc) throw new Error('no MusicXML/MIDI loaded and no notes could be read from the score pages');
    if (fromPages(sc)) score = sc;
    // In/Out points limit the audio that is aligned (the end only when it was set by hand)
    const range = { start: project.startTime || 0, end: project.userEnd ? project.endTime : Infinity };
    let res = await alignScoreToAudio(sc, audioBuffer, status, range);
    pushUndo();
    // notes read from the pages (scan or notation-software PDF): check transpositions, and for scans the key
    // signatures and clefs, against the recording; then align again with the corrections (set by hand: kept)
    let fixes = '';
    if (fromPages(sc)) {
      status('Checking the notes read from the pages against the recording…');
      await new Promise(r => setTimeout(r, 20));
      const scan = sc.source === 'scan' && scanCache.items;
      const chk = checkWithAudio({ pages: project.pages, systems: project.systems, measures: project.measures, events: res.events, chroma: res.chroma, bands: res.bands,
        build: () => pdfScore({ keepStaff: true }), items: scan ? withStaffFixes(scanCache.items, project.systems) : null,
        fixed: (si, k, kind) => project.systems[si].staves[k][kind] != null });
      for (const c of chk.keys) project.systems[c.si].staves[c.staff].keyAuto = c.key;
      for (const s of project.systems) for (const st of s.staves) delete st.clefDoubt;
      for (const c of chk.clefDoubts) project.systems[c.si].staves[c.staff].clefDoubt = c.clef;
      if (chk.keys.length || chk.transp.length) {
        const nk = new Set(chk.keys.map(c => c.si + ':' + c.staff)).size;
        const parts = [nk ? `${nk} key signature${nk > 1 ? 's' : ''}` : '',
          ...chk.transp.map(c => c.d ? `staff ${c.staff + 1} is a transposing instrument in ${transpName(c.d)}` : `staff ${c.staff + 1} is not transposing`)];
        fixes = `corrected from the audio: ${parts.filter(Boolean).join(', ')}${scan ? ', see the page view' : ''}`;
        score = pdfScore();
        res = await alignScoreToAudio(score, audioBuffer, status, range);
      }
      const nd = chk.clefDoubts.length;
      if (nd) fixes += `${fixes ? '; ' : ''}${nd} clef${nd > 1 ? 's' : ''} worth checking (marked ? on the page)`;
    }
    res.chroma = res.bands = null;
    project.events = res.events.filter(e => e.measure < project.measures.length);
    autoEnd = Math.min(audioBuffer.duration, res.musicEnd + 1.5);
    if (!project.userEnd) project.endTime = autoEnd;
    const extra = [fixes, res.pauses.length ? `${res.pauses.length} pause${res.pauses.length > 1 ? 's' : ''} found` : '', res.musicEnd < res.audioEnd - 3 ? `music ends at ${fmt(res.musicEnd)}` : ''].filter(Boolean).join(', ');
    status(`Aligned ${project.events.length} measures in ${((performance.now() - t0) / 1000).toFixed(1)} s${extra ? ' (' + extra + ')' : ''}. Play it back and drag markers to fix mistakes.`);
    changed();
  } catch (err) { console.error(err); status('Alignment failed: ' + err.message); }
  $('bAlign').disabled = false;
};

function setInOut(isIn) {
  pushUndo();
  if (isIn) project.startTime = Math.max(0, Math.min(curTime, duration() - 0.5));
  else { project.endTime = Math.max(curTime, (project.startTime || 0) + 0.5); project.userEnd = true; }
  changed();
}
// the In point back at the start, the Out point back at the end of the music (or of the recording)
function resetInOut(isIn) {
  pushUndo();
  if (isIn) project.startTime = 0;
  else { project.endTime = autoEnd ?? audioEnd(); project.userEnd = false; }
  changed();
}
$('bIn').onclick = () => setInOut(true);
$('bOut').onclick = () => setInOut(false);

$('bSpread').onclick = () => {
  if (!project.measures.length) return;
  pushUndo();
  const order = score && score.measures.length === project.measures.length ? score.playOrder : project.measures.map((_, i) => i);
  const weight = i => score && score.measures.length === project.measures.length ? score.measures[i].durQ : project.measures[i].x1 - project.measures[i].x0;
  const total = order.reduce((a, i) => a + weight(i), 0);
  const end = duration();
  let t = 0;
  project.events = order.map(i => { const e = { measure: i, t }; t += weight(i) / total * end; return e; });
  changed();
};

$('bClearAfter').onclick = () => { pushUndo(); project.events = project.events.filter(e => e.t < curTime); changed(); };

function nextMeasureFor(k) {
  if (k < 0) return 0;
  if (score && score.measures.length === project.measures.length) {
    const ok = project.events.slice(0, k + 1).every((e, i) => score.playOrder[i] === e.measure);
    if (ok && k + 1 < score.playOrder.length) return score.playOrder[k + 1];
  }
  return Math.min(project.measures.length - 1, project.events[k].measure + 1);
}

function tap(systemTap) {
  if (!project.measures.length) return;
  const t = curTime;
  const k = eventIndexAt(project.events, t);
  pushUndo();
  if (!systemTap) {
    project.events.push({ measure: nextMeasureFor(k), t });
  } else {
    // start of the next system; fill the rest of the previous system evenly
    const prev = k >= 0 ? project.events[k] : null;
    const curSys = prev ? project.measures[prev.measure].system : -1;
    const first = project.measures.findIndex(m => m.system === curSys + 1);
    if (first < 0) return;
    if (prev) {
      const rest = project.measures.map((m, i) => ({ m, i })).filter(o => o.m.system === curSys && o.i > prev.measure);
      const all = [project.measures[prev.measure], ...rest.map(o => o.m)];
      const total = all.reduce((a, m) => a + m.x1 - m.x0, 0);
      let tt = prev.t + (all[0].x1 - all[0].x0) / total * (t - prev.t);
      for (const o of rest) { project.events.push({ measure: o.i, t: tt }); tt += (o.m.x1 - o.m.x0) / total * (t - prev.t); }
    }
    project.events.push({ measure: first, t });
  }
  changed();
}

// ------------------------------------------------------------------ event inspector
// ------------------------------------------------------------------ layout markers
// project.layouts: [{t, lines, columns}] — from time t on, line mode shows `lines` lines in
// `columns` columns ('auto' = fit as many as the systems' size allows); each also starts a new screen.

const layoutLabel = L => `${L.lines === 'auto' ? 'auto' : L.lines + ' line' + (L.lines > 1 ? 's' : '')}${L.columns === 'auto' ? '' : ' ×' + L.columns + ' col'}`;
function addLayout(t) {
  pushUndo();
  const L = { t, lines: 'auto', columns: 'auto' };
  project.layouts.push(L); project.layouts.sort((a, b) => a.t - b.t);
  clearSel(); selLayout = project.layouts.indexOf(L);
  status('Layout change added: choose lines and columns in the Timing panel; drag its flag in the ruler to move it, Delete removes it.');
  changed();
}
$('bAddLayout').onclick = () => addLayout(curTime);
$('lyLines').onchange = $('lyCols').onchange = () => {
  const L = project.layouts[selLayout]; if (!L) return;
  pushUndo(); L.lines = $('lyLines').value; L.columns = $('lyCols').value; changed();
};
$('lyDel').onclick = () => { if (selLayout >= 0) deleteSelection(); };
function updateInspector() {
  $('ioInspector').classList.toggle('hidden', !selIO);
  if (selIO) {
    $('ioName').textContent = selIO === 'in' ? 'In point' : 'Out point';
    if (document.activeElement !== $('ioTime')) $('ioTime').value = (selIO === 'in' ? project.startTime || 0 : outTime()).toFixed(2);
  }
  const L = project.layouts[selLayout];
  $('lyInspector').classList.toggle('hidden', !L);
  if (L) { $('lyTime').textContent = fmt(L.t); $('lyLines').value = String(L.lines); $('lyCols').value = String(L.columns); }
  const has = selEvent >= 0 && selEvent < project.events.length;
  $('evInspector').classList.toggle('hidden', !has);
  if (!has) return;
  const e = project.events[selEvent];
  $('evIdx').textContent = `${selEvent + 1} of ${project.events.length}` + (selSet.size > 1 ? ` · ${selSet.size} selected` : '');
  if (document.activeElement !== $('evMeasure')) $('evMeasure').value = e.measure + 1;
  if (document.activeElement !== $('evTime')) $('evTime').value = e.t.toFixed(3);
}
$('ioTime').onchange = () => {
  const v = parseFloat($('ioTime').value); if (!selIO || isNaN(v)) return;
  pushUndo();
  if (selIO === 'in') project.startTime = Math.max(0, Math.min(v, outTime() - 0.5));
  else { project.endTime = Math.min(audioEnd(), Math.max(v, (project.startTime || 0) + 0.5)); project.userEnd = true; }
  changed();
};
$('bKeys').onclick = () => $('keysPop').classList.toggle('hidden');
$('bKeysClose').onclick = () => $('keysPop').classList.add('hidden');
$('ioReset').onclick = () => { if (selIO) resetInOut(selIO === 'in'); };
$('evMeasure').onchange = () => {
  const v = parseInt($('evMeasure').value, 10) - 1;
  if (selEvent < 0 || isNaN(v) || v < 0 || v >= project.measures.length) return;
  pushUndo(); project.events[selEvent].measure = v; changed();
};
$('evTime').onchange = () => {
  const v = parseFloat($('evTime').value); if (selEvent < 0 || isNaN(v)) return;
  pushUndo(); const e = project.events[selEvent]; e.t = v; changed(); selEvent = project.events.indexOf(e); selSet = new Set([selEvent]); changed();
};

// ------------------------------------------------------------------ settings
const S = project.settings;
function bindSettings() {
  const map = [
    ['sFps', 'fps', Number], ['sMode', 'mode'], ['sLines', 'lines'], ['sLineMode', 'lineMode'], ['sDim', 'dimOthers', null, 'checked'],
    ['sStretch', 'scrollStretch', null, 'checked'], ['sSpeed', 'scrollSpeed', Number], ['sPlayhead', 'playhead', Number], ['sStripH', 'scrollHeight', Number],
    ['sPad', 'padding', Number], ['sGap', 'cropGap', Number], ['sCols', 'columns'], ['sCursor', 'cursor'], ['sCurColor', 'cursorColor'], ['sBg', 'background'],
  ];
  for (const [id, key, conv, prop = 'value'] of map) {
    $(id)[prop] = S[key];
    $(id).oninput = $(id).onchange = () => { const v = $(id)[prop]; S[key] = conv ? conv(v) : v; settingsChanged(); };
  }
  $('sBoxColor').value = rgbaToHex(S.boxColor);
  $('sBoxColor').oninput = () => { S.boxColor = hexToRgba($('sBoxColor').value, 0.28); settingsChanged(); };
  const preset = `${S.width}x${S.height}`;
  $('sPreset').value = [...$('sPreset').options].some(o => o.value === preset) ? preset : 'custom';
  $('sW').value = S.width; $('sH').value = S.height;
  $('customSize').classList.toggle('hidden', $('sPreset').value !== 'custom');
  $('sPreset').onchange = () => {
    const v = $('sPreset').value;
    $('customSize').classList.toggle('hidden', v !== 'custom');
    if (v !== 'custom') { const [w, h] = v.split('x').map(Number); S.width = w; S.height = h; $('sW').value = w; $('sH').value = h; }
    settingsChanged();
  };
  $('sW').onchange = $('sH').onchange = () => { S.width = Math.max(64, +$('sW').value); S.height = Math.max(64, +$('sH').value); settingsChanged(); };
}
function settingsChanged() {
  document.querySelectorAll('.lines-only').forEach(e => e.classList.toggle('hidden', S.mode !== 'lines'));
  document.querySelector('.scroll-only').classList.toggle('hidden', S.mode !== 'scroll');
  renderer.invalidate(); layoutPreview(); drawPreview(); updateStats();
}
const hexToRgba = (h, a) => `rgba(${parseInt(h.slice(1, 3), 16)}, ${parseInt(h.slice(3, 5), 16)}, ${parseInt(h.slice(5, 7), 16)}, ${a})`;
const rgbaToHex = c => { const m = c.match(/\d+/g); return m ? '#' + m.slice(0, 3).map(v => (+v).toString(16).padStart(2, '0')).join('') : c; };

// ------------------------------------------------------------------ page editor
const pc = $('pageCanvas'), pctx = pc.getContext('2d');
const CLEF_NAME = { G: 'treble', F: 'bass', C: 'alto', C4: 'tenor' };
const keyName = v => (v === 0 ? 'no ♯/♭' : Math.abs(v) + (v > 0 ? '♯' : '♭'));
let staffLabels = [];
let hoverSys = -1; // the system under the mouse on the page: its clef labels are shown
const TRANSP = [0, -2, -3, -7, 3, -9, 2, -5, -14, -12, 12];
const trName = v => (v === 0 ? 'as written' : `in ${transpName(v)} (${v > 0 ? '+' : '−'}${Math.abs(v)})`);
let pageScale = 1;
function fitPageZoom() { drawPage(); }
function drawPage() {
  const page = project.pages[curPage];
  $('pageLabel').textContent = project.pages.length ? ` page ${curPage + 1} / ${project.pages.length} ` : '–';
  if (!page) { pc.width = pc.height = 0; return; }
  const avail = $('pageScroll').clientWidth - 16;
  pageScale = avail / page.canvas.width * parseFloat($('pageZoom').value);
  const dpr = devicePixelRatio || 1;
  pc.style.width = page.canvas.width * pageScale + 'px'; pc.style.height = page.canvas.height * pageScale + 'px';
  pc.width = Math.round(page.canvas.width * pageScale * dpr); pc.height = Math.round(page.canvas.height * pageScale * dpr);
  const k = pageScale * dpr;
  pctx.setTransform(k, 0, 0, k, 0, 0);
  pctx.imageSmoothingQuality = 'high';
  pctx.drawImage(page.canvas, 0, 0);
  const pos = project.events.length ? scorePosition(project, curTime) : null;
  const lw = 1 / pageScale;
  project.systems.forEach((s, si) => {
    if (s.page !== curPage) return;
    pctx.fillStyle = 'rgba(79,140,255,0.06)'; pctx.fillRect(s.x0, s.y0, s.x1 - s.x0, s.y1 - s.y0);
    pctx.strokeStyle = 'rgba(79,140,255,0.9)'; pctx.lineWidth = 2 * lw; pctx.strokeRect(s.x0, s.y0, s.x1 - s.x0, s.y1 - s.y0);
    pctx.fillStyle = 'rgba(79,140,255,0.9)'; pctx.font = `${12 * lw}px sans-serif`;
    pctx.fillText(`S${si + 1}`, s.x0 - 26 * lw, s.y0 + 12 * lw);
  });
  // what the video shows of each line: dashed; bold with handles when the Crop tool is active
  const cropping = tool() === 'crop';
  project.systems.forEach((s, si) => {
    if (s.page !== curPage) return;
    const c = cropRect(project, si), manual = s.cropTop != null || s.cropBot != null;
    if (!cropping && !manual && si !== hoverSys) return; // only while cropping, when set by hand, or under the mouse
    pctx.save();
    pctx.strokeStyle = manual ? 'rgba(230,120,0,0.95)' : 'rgba(230,120,0,0.6)'; pctx.lineWidth = (cropping ? 2 : 1) * lw;
    pctx.setLineDash([6 * lw, 4 * lw]); pctx.strokeRect(c.x0, c.y0, c.w, c.h); pctx.setLineDash([]);
    if (cropping) {
      pctx.fillStyle = 'rgba(230,120,0,0.95)';
      for (const y of [c.y0, c.y1]) pctx.fillRect((c.x0 + c.x1) / 2 - 20 * lw, y - 3 * lw, 40 * lw, 6 * lw);
      if (manual) { pctx.font = `${11 * lw}px sans-serif`; pctx.fillText('manual crop (double-click to reset)', c.x0 + 4 * lw, c.y0 - 4 * lw); }
    }
    pctx.restore();
  });
  project.measures.forEach((m, mi) => {
    const s = project.systems[m.system]; if (!s || s.page !== curPage) return;
    if (pos && pos.measure === mi) { pctx.fillStyle = 'rgba(255,200,0,0.3)'; pctx.fillRect(m.x0, s.y0, m.x1 - m.x0, s.y1 - s.y0); }
    pctx.strokeStyle = 'rgba(0,170,90,0.95)'; pctx.lineWidth = 2 * lw;
    pctx.beginPath(); pctx.moveTo(m.x0, s.y0 - 6 * lw); pctx.lineTo(m.x0, s.y1 + 6 * lw); pctx.stroke();
    pctx.fillStyle = 'rgba(0,140,70,1)'; pctx.font = `bold ${11 * lw}px sans-serif`;
    const nEv = project.events.filter(e => e.measure === mi).length;
    pctx.fillText(label(mi) + (nEv === 0 && project.events.length ? ' ∅' : nEv > 1 ? ` ×${nEv}` : ''), m.x0 + 3 * lw, s.y0 - 4 * lw);
  });
  // scans: the clef and key signature each staff is read with (click to change)
  staffLabels = [];
  const hdr = scanHeaders();
  if (hdr) project.systems.forEach((s, si) => {
    if (s.page !== curPage) return;
    s.staves.forEach((st, k) => {
      const r = hdr.get(si + ':' + k); if (!r) return;
      const how = st.clef != null || st.key != null || st.transp != null ? 'user' : st.clefAuto != null || st.keyAuto != null || st.transpAuto != null ? 'auto' : 'read';
      const tr = st.transp ?? st.transpAuto ?? 0;
      const doubt = st.clef == null && st.clefDoubt;
      // labels as read are shown for the line under the mouse; doubtful, corrected and hand-set ones always
      if (how === 'read' && !doubt && si !== hoverSys) return;
      const txt = `${CLEF_NAME[st.clef ?? st.clefAuto ?? r.clef] || r.clef}${doubt ? '?' : ''} · ${keyName(st.key ?? st.keyAuto ?? r.key ?? 0)}${tr ? ` · in ${transpName(tr)}` : ''}${how === 'user' ? ' ✎' : how === 'auto' ? ' ♪' : ''}`;
      pctx.font = `${11 * lw}px sans-serif`;
      const w = pctx.measureText(txt).width + 8 * lw, x = s.x0 + 2 * lw, y = st.bottom + 3 * lw, h = 15 * lw;
      pctx.fillStyle = 'rgba(255,255,255,0.85)'; pctx.fillRect(x, y, w, h);
      pctx.fillStyle = doubt ? '#d0103a' : how === 'user' ? '#c25e00' : how === 'auto' ? '#7a3cc9' : '#2f6fdf';
      pctx.strokeStyle = pctx.fillStyle; pctx.lineWidth = lw; pctx.strokeRect(x, y, w, h);
      pctx.fillText(txt, x + 4 * lw, y + 11 * lw);
      staffLabels.push({ si, k, x0: x, y0: y, x1: x + w, y1: y + h });
    });
  });
  if (pos) {
    const m = project.measures[pos.measure], s = m && project.systems[m.system];
    if (s && s.page === curPage) {
      const a = musicStart(s, m), x = a + (m.x1 - a) * pos.frac;
      pctx.fillStyle = S.cursorColor; pctx.fillRect(x - 1.5 * lw, s.y0 - 10 * lw, 3 * lw, s.y1 - s.y0 + 20 * lw);
    }
  }
  if (drag && drag.type === 'newsys' && drag.rect) {
    const r = drag.rect; pctx.strokeStyle = '#e0245e'; pctx.lineWidth = 2 * lw; pctx.strokeRect(r.x0, r.y0, r.x1 - r.x0, r.y1 - r.y0);
  }
}
$('pageZoom').oninput = drawPage;
$('bPrevPage').onclick = () => { curPage = Math.max(0, curPage - 1); drawPage(); };
$('bNextPage').onclick = () => { curPage = Math.min(project.pages.length - 1, curPage + 1); drawPage(); };
// drop a page that is not part of the music to follow (title page, parts printed after the score…)
$('bDelPage').onclick = () => {
  if (!project.pages.length) return;
  const p = curPage;
  if (!confirm(`Remove page ${p + 1} (${project.pages[p].name}) from the project? Its systems, measures and timing markers are removed too, and this cannot be undone.`)) return;
  project.pages.splice(p, 1);
  project.systems.forEach(s => { if (s.page === p) s._del = true; else if (s.page > p) s.page--; });
  reindex();
  undoStack.length = 0; redoStack.length = 0;
  curPage = Math.max(0, Math.min(p, project.pages.length - 1));
  if (fromPages(score)) score = project.pages.length ? pdfScore() : null;
  status(`Removed page ${p + 1}.`);
  changed();
};
new ResizeObserver(() => drawPage()).observe($('pageScroll'));
pc.addEventListener('mouseleave', () => { if (hoverSys >= 0 && !$('staffFix')) { hoverSys = -1; drawPage(); } });

// editor for one staff's clef and key signature (scans): "auto" = as read from the image / corrected from the audio
function openStaffFix(lab, ev) {
  closeStaffFix();
  const st = project.systems[lab.si].staves[lab.k], r = scanHeaders().get(lab.si + ':' + lab.k) || {};
  const box = document.createElement('div'); box.id = 'staffFix';
  const autoC = st.clefAuto ?? r.clef, autoK = st.keyAuto ?? r.key ?? 0;
  const opt = (v, txt, sel) => `<option value="${v}"${sel ? ' selected' : ''}>${txt}</option>`;
  box.innerHTML = `<div class="sfTitle">Line S${lab.si + 1}, staff ${lab.k + 1}</div>${st.clef == null && st.clefDoubt ? `<div class="sfNote">The recording fits a ${CLEF_NAME[st.clefDoubt]} clef better here: check the clef on the page.</div>` : ''}
    <label>Clef <select id="sfClef">${opt('', `auto (${CLEF_NAME[autoC] || autoC}${st.clefAuto != null ? ', from audio' : ''})`, st.clef == null)}${Object.entries(CLEF_NAME).map(([v, n]) => opt(v, n, st.clef === v)).join('')}</select></label>
    <label>Key <select id="sfKey">${opt('', `auto (${keyName(autoK)}${st.keyAuto != null ? ', from audio' : ''})`, st.key == null)}${Array.from({ length: 15 }, (_, i) => 7 - i).map(v => opt(v, keyName(v), st.key === v)).join('')}</select></label>
    <label title="Written to sounding pitch: B♭ clarinet or trumpet −2, A clarinet −3, horn in F −7, alto sax −9, tenor sax −14">Sounds <select id="sfTr">${opt('', `auto (${trName(st.transpAuto ?? 0)}${st.transpAuto != null ? ', from audio' : ''})`, st.transp == null)}${TRANSP.map(v => opt(v, trName(v), st.transp === v)).join('')}</select></label>
    <label class="sfAll"><input type="checkbox" id="sfFwd"> also for the following lines of this staff</label>`;
  box.style.left = Math.min(innerWidth - 260, ev.clientX + 8) + 'px'; box.style.top = Math.min(innerHeight - 140, ev.clientY + 8) + 'px';
  document.body.appendChild(box);
  const apply = () => {
    pushUndo();
    const c = $('sfClef').value, kv = $('sfKey').value, tv = $('sfTr').value;
    const targets = $('sfFwd').checked ? project.systems.slice(lab.si).map(s => s.staves[lab.k]).filter(Boolean) : [st];
    for (const t of targets) {
      if (c) t.clef = c; else delete t.clef;
      if (kv !== '') t.key = +kv; else delete t.key;
      if (tv !== '') t.transp = +tv; else delete t.transp;
    }
    if (fromPages(score)) score = pdfScore();
    status(`Line S${lab.si + 1}, staff ${lab.k + 1}: ${c ? CLEF_NAME[c] + ' clef' : 'clef as read'}, ${kv !== '' ? keyName(+kv) : 'key as read'}${targets.length > 1 ? ` (and ${targets.length - 1} following lines)` : ''}. Auto-align again to use it.`);
    changed();
  };
  $('sfClef').onchange = apply; $('sfKey').onchange = apply; $('sfTr').onchange = apply;
  $('sfFwd').onchange = () => { if ($('sfClef').value || $('sfKey').value !== '' || $('sfTr').value !== '') apply(); };
}
function closeStaffFix() { const b = $('staffFix'); if (b) b.remove(); }
document.addEventListener('mousedown', ev => { const b = $('staffFix'); if (b && !b.contains(ev.target)) closeStaffFix(); }, true);
document.addEventListener('keydown', ev => { if (ev.key === 'Escape') closeStaffFix(); });
const tool = () => document.querySelector('input[name=tool]:checked').value;
let drag = null;
function pagePoint(ev) { const r = pc.getBoundingClientRect(); return { x: (ev.clientX - r.left) / pageScale, y: (ev.clientY - r.top) / pageScale }; }
function systemAt(p, slack = 0) {
  return project.systems.findIndex(s => s.page === curPage && p.x >= s.x0 - slack && p.x <= s.x1 + slack && p.y >= s.y0 - slack - (s.space || 10) * 2 && p.y <= s.y1 + slack + (s.space || 10) * 2);
}
function hitTest(p) {
  const tol = 7 / pageScale;
  const si = systemAt(p, tol);
  if (si < 0) return null;
  const s = project.systems[si];
  const ms = project.measures.map((m, i) => ({ m, i })).filter(o => o.m.system === si);
  for (let k = 1; k < ms.length; k++) if (Math.abs(ms[k].m.x0 - p.x) < tol) return { type: 'bar', si, a: ms[k - 1].i, b: ms[k].i };
  if (Math.abs(p.y - s.y0) < tol) return { type: 'edge', si, edge: 'y0' };
  if (Math.abs(p.y - s.y1) < tol) return { type: 'edge', si, edge: 'y1' };
  if (Math.abs(p.x - s.x0) < tol) return { type: 'edge', si, edge: 'x0' };
  if (Math.abs(p.x - s.x1) < tol) return { type: 'edge', si, edge: 'x1' };
  const mo = ms.find(o => p.x >= o.m.x0 && p.x <= o.m.x1);
  return mo ? { type: 'measure', si, mi: mo.i } : { type: 'system', si };
}
function cropHit(p) {
  const tol = 8 / pageScale;
  for (let si = 0; si < project.systems.length; si++) {
    if (project.systems[si].page !== curPage) continue;
    const c = cropRect(project, si);
    if (p.x < c.x0 - tol || p.x > c.x1 + tol) continue;
    if (Math.abs(p.y - c.y0) < tol) return { type: 'crop', si, edge: 'top' };
    if (Math.abs(p.y - c.y1) < tol) return { type: 'crop', si, edge: 'bot' };
  }
  return null;
}
pc.addEventListener('mousemove', ev => {
  const p = pagePoint(ev);
  if (drag) return pageDrag(p);
  const hs = systemAt(p, 10 / pageScale);
  if (hs !== hoverSys) { hoverSys = hs; drawPage(); }
  if (tool() === 'crop') { pc.style.cursor = cropHit(p) ? 'ns-resize' : 'default'; return; }
  if (tool() === 'select' && staffLabels.some(l => p.x >= l.x0 && p.x <= l.x1 && p.y >= l.y0 && p.y <= l.y1)) { pc.style.cursor = 'pointer'; return; }
  const h = tool() === 'select' ? hitTest(p) : null;
  pc.style.cursor = !h ? 'crosshair' : h.type === 'bar' || (h.type === 'edge' && h.edge[0] === 'x') ? 'ew-resize' : h.type === 'edge' ? 'ns-resize' : 'pointer';
});
pc.addEventListener('mousedown', ev => {
  if (!project.pages.length) return;
  const p = pagePoint(ev); const T = tool();
  if (T === 'addsys') { drag = { type: 'newsys', start: p, rect: null }; return; }
  if (T === 'crop') { const h = cropHit(p); if (h) { pushUndo(); drag = h; } return; }
  if (T === 'addbar') {
    const si = systemAt(p); if (si < 0) return;
    const mi = project.measures.findIndex(m => m.system === si && p.x > m.x0 && p.x < m.x1); if (mi < 0) return;
    pushUndo();
    const m = project.measures[mi];
    const nm = { system: si, x0: p.x, x1: m.x1 }; project.measures.push(nm); m.x1 = p.x;
    reindex();
    // keep the mouse button down to slide the new barline into place
    const b = project.measures.indexOf(nm), a = project.measures.indexOf(m);
    if (a >= 0 && b >= 0) drag = { type: 'bar', si: nm.system, a, b };
    changed(); return;
  }
  if (T === 'delbar') {
    const h = hitTest(p); if (!h || h.type !== 'bar') return;
    pushUndo();
    project.measures[h.a].x1 = project.measures[h.b].x1; project.measures[h.b]._del = true;
    reindex(); changed(); return;
  }
  if (T === 'delsys') {
    const si = systemAt(p); if (si < 0) return;
    pushUndo();
    project.systems[si]._del = true; project.measures.forEach(m => { if (m.system === si) m._del = true; });
    reindex(); changed(); return;
  }
  const lab = staffLabels.find(l => p.x >= l.x0 && p.x <= l.x1 && p.y >= l.y0 && p.y <= l.y1);
  if (lab) { openStaffFix(lab, ev); return; }
  const h = hitTest(p); if (!h) return;
  if (h.type === 'bar' || h.type === 'edge') { pushUndo(); drag = h; return; }
  if (h.type === 'measure') {
    // seek to this measure (cycle through repeated occurrences)
    const occ = project.events.map((e, k) => ({ e, k })).filter(o => o.e.measure === h.mi);
    if (occ.length) { const nxt = occ.find(o => o.e.t > curTime + 0.01) || occ[0]; selEvent = nxt.k; selSet = new Set([nxt.k]); seek(nxt.e.t); }
  }
});
pc.addEventListener('dblclick', ev => {
  if (tool() !== 'crop') return;
  const p = pagePoint(ev);
  const si = project.systems.findIndex((s, i) => { if (s.page !== curPage) return false; const c = cropRect(project, i); return p.x >= c.x0 && p.x <= c.x1 && p.y >= c.y0 && p.y <= c.y1; });
  if (si < 0) return;
  const s = project.systems[si]; if (s.cropTop == null && s.cropBot == null) return;
  pushUndo(); delete s.cropTop; delete s.cropBot; status(`Line S${si + 1}: automatic crop restored.`); changed();
});
document.querySelectorAll('input[name=tool]').forEach(r => r.addEventListener('change', drawPage));
function pageDrag(p) {
  if (drag.type === 'newsys') {
    drag.rect = { x0: Math.min(drag.start.x, p.x), y0: Math.min(drag.start.y, p.y), x1: Math.max(drag.start.x, p.x), y1: Math.max(drag.start.y, p.y) };
    drawPage(); return;
  }
  const s = project.systems[drag.si];
  if (drag.type === 'crop') {
    if (drag.edge === 'top') s.cropTop = Math.min(s.y0, p.y); else s.cropBot = Math.max(s.y1, p.y);
    renderer.invalidate(); drawPage(); drawPreview(); return;
  }
  const ms = project.measures.filter(m => m.system === drag.si);
  if (drag.type === 'bar') {
    const a = project.measures[drag.a], b = project.measures[drag.b];
    const x = Math.min(b.x1 - 4, Math.max(a.x0 + 4, p.x)); a.x1 = x; b.x0 = x;
  } else if (drag.edge === 'x0') { const x = Math.min(ms[0].x1 - 4, p.x); s.x0 = x; ms[0].x0 = x; }
  else if (drag.edge === 'x1') { const x = Math.max(ms[ms.length - 1].x0 + 4, p.x); s.x1 = x; ms[ms.length - 1].x1 = x; }
  else if (drag.edge === 'y0') s.y0 = Math.min(s.y1 - 4, p.y);
  else s.y1 = Math.max(s.y0 + 4, p.y);
  renderer.invalidate(); drawPage(); drawPreview();
}
window.addEventListener('mouseup', () => {
  if (!drag) return;
  if (drag.type === 'newsys' && drag.rect && drag.rect.x1 - drag.rect.x0 > 20 && drag.rect.y1 - drag.rect.y0 > 10) {
    pushUndo();
    const r = drag.rect;
    const sp = project.systems.length ? project.systems[0].space : (r.y1 - r.y0) / 8;
    project.systems.push({ page: curPage, ...r, staves: [{ top: r.y0, bottom: r.y1 }], space: sp });
    project.measures.push({ system: project.systems.length - 1, x0: r.x0, x1: r.x1 });
    reindex();
    status('System added with one measure: use “Add barline” to split it.');
  }
  drag = null; changed();
});

// ------------------------------------------------------------------ timeline
const tc = $('timeline'), tctx = tc.getContext('2d');
const tl = { t0: 0, pps: 40, width: () => tc.clientWidth, drag: null };
const RULER = 18;
function tx(t) { return (t - tl.t0) * tl.pps; }
function tt(x) { return x / tl.pps + tl.t0; }
function drawTimeline() {
  const dpr = devicePixelRatio || 1, W = tc.clientWidth, H = tc.clientHeight;
  if (tc.width !== Math.round(W * dpr) || tc.height !== Math.round(H * dpr)) { tc.width = Math.round(W * dpr); tc.height = Math.round(H * dpr); }
  const c = tctx; c.setTransform(dpr, 0, 0, dpr, 0, 0);
  c.fillStyle = '#121419'; c.fillRect(0, 0, W, H);
  // ruler
  c.fillStyle = '#1f2229'; c.fillRect(0, 0, W, RULER);
  const steps = [0.1, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300];
  const step = steps.find(s => s * tl.pps > 70) || 600;
  c.fillStyle = '#9aa1b2'; c.font = '10px sans-serif'; c.strokeStyle = '#2c303a'; c.lineWidth = 1;
  for (let t = Math.floor(tl.t0 / step) * step; tx(t) < W; t += step) {
    const x = Math.round(tx(t)) + 0.5; c.beginPath(); c.moveTo(x, RULER - 6); c.lineTo(x, H); c.stroke();
    c.fillText(fmt(t).replace(/\.00$/, ''), x + 3, 12);
  }
  // waveform
  const wy = RULER + (H - RULER - 22) / 2, wh = (H - RULER - 30) / 2;
  if (peaks) {
    c.fillStyle = '#3a5f9e';
    for (let x = 0; x < W; x++) {
      const a = Math.floor(tt(x) * peaks.perSec), b = Math.max(a + 1, Math.floor(tt(x + 1) * peaks.perSec));
      let m = 0; for (let i = Math.max(0, a); i < Math.min(peaks.peaks.length, b); i++) m = Math.max(m, peaks.peaks[i]);
      const h = Math.sqrt(m) * wh; c.fillRect(x, wy - h, 1, h * 2 || 1);
    }
  }
  // outside the In/Out points (not aligned, not in the video)
  c.fillStyle = '#0008';
  if (project.endTime) { const x = tx(project.endTime); c.fillRect(x, RULER, W - x, H); }
  if (project.startTime > 0) { const x = tx(project.startTime); c.fillRect(0, RULER, x, H); }
  // measure ends before a pause: hatched until the next marker, with a grey tick that can be dragged
  project.events.forEach((e, k) => {
    if (!(e.end > e.t)) return;
    const a = tx(e.end), nx = project.events[k + 1]?.t ?? project.endTime ?? e.end + 1, b = tx(nx);
    if (b < 0 || a > W || b <= a) return;
    c.fillStyle = 'rgba(160,160,170,0.18)'; c.fillRect(a, RULER, b - a, H - RULER);
    c.strokeStyle = '#b8bcc8'; c.lineWidth = 2; c.setLineDash([3, 3]); c.beginPath(); c.moveTo(Math.round(a) + 0.5, RULER); c.lineTo(Math.round(a) + 0.5, H); c.stroke(); c.setLineDash([]);
    if (b - a > 40) { c.fillStyle = '#b8bcc8'; c.font = '10px sans-serif'; c.fillText('pause', a + 4, RULER + 12); }
  });
  // markers
  const visits = project.events.length ? computeVisits(project) : [];
  const sysStart = new Set(visits.map(v => v.firstEvent));
  project.events.forEach((e, k) => {
    const x = Math.round(tx(e.t)) + 0.5; if (x < -40 || x > W + 40) return;
    const sel = k === selEvent || selSet.has(k), sysChange = sysStart.has(k);
    c.strokeStyle = sel ? '#ffffff' : sysChange ? '#ff9f2e' : '#36c06e'; c.lineWidth = sel ? 2 : sysChange ? 2 : 1;
    c.beginPath(); c.moveTo(x, RULER); c.lineTo(x, H); c.stroke();
    if (sysChange || tl.pps * ((project.events[k + 1]?.t ?? e.t + 1) - e.t) > 18 || sel) {
      c.fillStyle = sel ? '#fff' : sysChange ? '#ff9f2e' : '#36c06e'; c.font = sel || sysChange ? 'bold 10px sans-serif' : '10px sans-serif';
      c.fillText(label(e.measure), x + 3, H - 6);
    }
  });
  // layout markers: flags in the ruler
  project.layouts.forEach((L, i) => {
    const x = Math.round(tx(L.t)) + 0.5; if (x < -60 || x > W + 60) return;
    const sel = i === selLayout;
    c.strokeStyle = c.fillStyle = sel ? '#ffffff' : '#b07cff'; c.lineWidth = sel ? 2 : 1;
    c.beginPath(); c.moveTo(x, 0); c.lineTo(x, H); c.stroke();
    const txt = layoutLabel(L); c.font = 'bold 10px sans-serif'; const tw = c.measureText(txt).width;
    c.fillRect(x, 1, tw + 8, RULER - 2); c.fillStyle = '#121419'; c.fillText(txt, x + 4, RULER - 5);
  });
  // In and Out points: a line with a flag in the ruler, always shown so they can be dragged in from the ends
  for (const which of ['in', 'out']) {
    const t = which === 'in' ? project.startTime || 0 : outTime(), x = Math.round(tx(t)) + 0.5;
    if (x < -60 || x > W + 60) continue;
    const sel = selIO === which, col = sel ? '#ffffff' : '#38bdf8';
    c.strokeStyle = c.fillStyle = col; c.lineWidth = sel ? 3 : 2;
    c.beginPath(); c.moveTo(x, 0); c.lineTo(x, H); c.stroke();
    c.font = 'bold 10px sans-serif';
    const txt = which === 'in' ? '[ In' : 'Out ]', tw = c.measureText(txt).width + 8, fx = which === 'in' ? x : x - tw;
    c.fillRect(fx, 1, tw, RULER - 2); c.fillStyle = '#121419'; c.fillText(txt, fx + 4, RULER - 5);
  }
  if (tl.drag && tl.drag.type === 'band') { c.fillStyle = 'rgba(255,255,255,0.12)'; c.fillRect(Math.min(tl.drag.x0, tl.drag.x1), RULER, Math.abs(tl.drag.x1 - tl.drag.x0), H - RULER); }
  // playhead
  const px = tx(curTime); c.fillStyle = '#e0245e'; c.fillRect(px - 1, 0, 2, H);
  $('timeLabel').textContent = fmt(curTime);
}
new ResizeObserver(drawTimeline).observe(tc);
const outTime = () => project.endTime || duration();
// the In or Out point at x: its flag in the ruler, or its line below
function ioAt(x, y) {
  const xi = tx(project.startTime || 0), xo = tx(outTime());
  if (y < RULER) { if (x >= xi - 3 && x <= xi + 30) return 'in'; if (x >= xo - 34 && x <= xo + 3) return 'out'; return null; }
  const di = Math.abs(x - xi), dO = Math.abs(x - xo);
  if (Math.min(di, dO) > 5) return null;
  return di <= dO ? 'in' : 'out';
}
function markerAt(x) {
  let best = -1, bd = 6;
  project.events.forEach((e, k) => { const d = Math.abs(tx(e.t) - x); if (d < bd) { bd = d; best = k; } });
  return best;
}
function endAt(x) {
  let best = -1, bd = 5;
  project.events.forEach((e, k) => { if (!(e.end > e.t)) return; const d = Math.abs(tx(e.end) - x); if (d < bd) { bd = d; best = k; } });
  return best;
}
function layoutAt(x) {
  let best = -1, bd = 8;
  project.layouts.forEach((L, i) => { const d = x - tx(L.t); if (d > -4 && d < 60 && Math.abs(d) < bd + 50) { if (best < 0 || Math.abs(d) < bd) { bd = Math.abs(d); best = i; } } });
  return best;
}
tc.addEventListener('mousedown', ev => {
  const r = tc.getBoundingClientRect(), x = ev.clientX - r.left, y = ev.clientY - r.top;
  closeCtxMenu();
  if (ev.button !== 0) return;
  if (y < RULER) {
    const io = ioAt(x, y);
    if (io) { clearSel(); selIO = io; tl.drag = { type: 'io', which: io, moved: false }; updateInspector(); drawTimeline(); return; }
    const li = layoutAt(x);
    if (li >= 0) { clearSel(); selLayout = li; tl.drag = { type: 'layout', i: li, moved: false }; updateInspector(); drawTimeline(); return; }
    tl.drag = { type: 'pan', x, t0: tl.t0 }; tc.style.cursor = 'grabbing'; return;
  }
  selLayout = -1; selIO = null;
  const ek = endAt(x);
  if (ek >= 0 && markerAt(x) < 0) { tl.drag = { type: 'end', k: ek, moved: false }; return; }
  const k = markerAt(x);
  if (k >= 0) {
    if (ev.ctrlKey || ev.metaKey) { // toggle
      if (selSet.has(k)) { selSet.delete(k); if (selEvent === k) selEvent = selSet.size ? [...selSet][0] : -1; updateInspector(); drawTimeline(); return; }
      selSet.add(k);
    } else if (ev.shiftKey && selEvent >= 0) { // range from the current marker
      for (let i = Math.min(selEvent, k); i <= Math.max(selEvent, k); i++) selSet.add(i);
    } else if (!selSet.has(k)) selSet = new Set([k]);
    selEvent = k;
    const ks = [...selSet].sort((a, b) => a - b);
    // Alt on the first or last selected marker stretches the selection about its other end
    const stretch = ev.altKey && ks.length > 1 && (k === ks[0] || k === ks[ks.length - 1]);
    tl.drag = { type: 'marker', k, ks, t0: ks.map(i => project.events[i].t), x0: x, stretch, moved: false };
    updateInspector(); drawTimeline(); return;
  }
  const io = ioAt(x, y);
  if (io) { clearSel(); selIO = io; tl.drag = { type: 'io', which: io, moved: false }; updateInspector(); drawTimeline(); return; }
  if (ev.shiftKey) { tl.drag = { type: 'band', x0: x, x1: x, base: new Set(selSet) }; return; } // box select
  clearSel(); updateInspector();
  tl.drag = { type: 'seek' }; seek(tt(x));
});
window.addEventListener('mousemove', ev => {
  const r = tc.getBoundingClientRect(), x = ev.clientX - r.left;
  if (!tl.drag) { if (ev.target === tc) timelineHover(x, ev.clientY - r.top); return; }
  if (tl.drag.type === 'pan') { tl.t0 = Math.max(0, tl.drag.t0 - (x - tl.drag.x) / tl.pps); drawTimeline(); }
  else if (tl.drag.type === 'seek') seek(tt(x));
  else if (tl.drag.type === 'io') {
    const d = tl.drag;
    if (!d.moved) { pushUndo(); d.moved = true; }
    // snaps to the playhead
    let t = Math.abs(x - tx(curTime)) < 6 ? curTime : tt(x);
    if (d.which === 'in') project.startTime = Math.max(0, Math.min(t, outTime() - 0.5));
    else { project.endTime = Math.min(audioEnd(), Math.max(t, (project.startTime || 0) + 0.5)); project.userEnd = true; }
    hint(`${d.which === 'in' ? 'In' : 'Out'} point: ${fmt(d.which === 'in' ? project.startTime : project.endTime)}`);
    renderer.invalidate(); drawTimeline(); drawPreview(); updateInspector();
  }
  else if (tl.drag.type === 'layout') {
    if (!tl.drag.moved) { pushUndo(); tl.drag.moved = true; }
    project.layouts[tl.drag.i].t = Math.max(0, tt(x));
    renderer.invalidate(); drawTimeline(); drawPreview(); updateInspector();
  }
  else if (tl.drag.type === 'marker') {
    const d = tl.drag, E = project.events;
    if (!d.moved) { if (Math.abs(x - d.x0) < 2) return; pushUndo(); d.moved = true; }
    const sel = new Set(d.ks), base = new Map(d.ks.map((i, j) => [i, d.t0[j]]));
    // markers may not pass the unselected markers next to them
    const lo = i => (i > 0 && !sel.has(i - 1) ? E[i - 1].t + 0.01 : i === 0 ? 0 : -Infinity);
    const hi = i => (i + 1 < E.length && !sel.has(i + 1) ? E[i + 1].t - 0.01 : Infinity);
    if (d.stretch) {
      // the other end stays put; markers in between scale with the dragged one
      const first = d.ks[0], last = d.ks[d.ks.length - 1], anchor = d.k === first ? base.get(last) : base.get(first);
      const span = base.get(d.k) - anchor, target = Math.min(hi(d.k), Math.max(lo(d.k), tt(x)));
      let f = span ? (target - anchor) / span : 1; f = Math.max(0.05, f);
      for (const i of d.ks) { const t = anchor + (base.get(i) - anchor) * f; if (E[i].end > E[i].t) E[i].end += t - E[i].t; E[i].t = t; }
    } else {
      let dt = tt(x) - tt(d.x0), dlo = -Infinity, dhi = Infinity;
      for (const i of d.ks) { dlo = Math.max(dlo, lo(i) - base.get(i)); dhi = Math.min(dhi, hi(i) - base.get(i)); }
      dt = Math.min(dhi, Math.max(dlo, dt));
      for (const i of d.ks) { const t = base.get(i) + dt; if (E[i].end > E[i].t) E[i].end += t - E[i].t; E[i].t = t; }
    }
    renderer.invalidate(); drawTimeline(); drawPreview(); updateInspector();
  }
  else if (tl.drag.type === 'end') {
    const d = tl.drag, E = project.events, e = E[d.k];
    if (!d.moved) { pushUndo(); d.moved = true; }
    const nx = E[d.k + 1]?.t ?? Math.max(project.endTime || 0, e.t + 1);
    e.end = Math.min(nx, Math.max(e.t + 0.06, tt(x)));
    renderer.invalidate(); drawTimeline(); drawPreview();
  }
  else if (tl.drag.type === 'band') {
    const d = tl.drag; d.x1 = x;
    const a = tt(Math.min(d.x0, d.x1)), b = tt(Math.max(d.x0, d.x1));
    selSet = new Set(d.base); project.events.forEach((e, i) => { if (e.t >= a && e.t <= b) selSet.add(i); });
    if (selSet.size && (selEvent < 0 || !selSet.has(selEvent))) selEvent = Math.min(...selSet);
    updateInspector(); drawTimeline();
  }
});
window.addEventListener('mouseup', () => {
  const d = tl.drag; tl.drag = null;
  if (d && d.type === 'pan') tc.style.cursor = 'grab';
  if (d && (d.type === 'marker' || d.type === 'layout' || d.type === 'end' || d.type === 'io') && d.moved) changed(); else if (d && d.type === 'band') drawTimeline();
});
// what is under the mouse: cursor and a hint in the status line
function timelineHover(x, y) {
  let cur = 'default', h = '';
  const io = ioAt(x, y), li = y < RULER ? layoutAt(x) : -1, k = y >= RULER ? markerAt(x) : -1, ek = y >= RULER && k < 0 ? endAt(x) : -1;
  if (k >= 0) { cur = 'ew-resize'; h = `Measure ${label(project.events[k].measure)} at ${fmt(project.events[k].t)}: drag to move · Delete removes it · right-click for more`; }
  else if (io) { cur = 'ew-resize'; h = `${io === 'in' ? 'In' : 'Out'} point: drag to move (snaps to the playhead) · Delete resets it`; }
  else if (li >= 0) { cur = 'ew-resize'; h = 'Layout change: drag to move · click to set lines and columns · Delete removes it'; }
  else if (ek >= 0) { cur = 'ew-resize'; h = 'End of a measure before a pause: drag to adjust · Shift+E at the playhead removes it'; }
  else if (y < RULER) { cur = 'grab'; h = 'Ruler: drag to scroll · double-click to add a layout change here'; }
  else h = 'Click to move the playhead · Shift-drag to select markers · right-click to add markers';
  tc.style.cursor = cur; hint(h);
}
tc.addEventListener('mouseleave', () => { if (!tl.drag) hint(''); });
tc.addEventListener('dblclick', ev => {
  const r = tc.getBoundingClientRect(), x = ev.clientX - r.left, y = ev.clientY - r.top;
  if (y < RULER && layoutAt(x) < 0 && !ioAt(x, y)) addLayout(tt(x));
});

// right-click menu: what can be done with the marker under the mouse, or at that time
let ctxMenu = null;
function closeCtxMenu() { if (ctxMenu) { ctxMenu.remove(); ctxMenu = null; } }
function openCtxMenu(ev, items) {
  closeCtxMenu();
  const m = document.createElement('div'); m.className = 'ctxMenu';
  for (const it of items) {
    if (it === '-') { m.appendChild(document.createElement('hr')); continue; }
    const b = document.createElement('button'); b.textContent = it.label; if (it.danger) b.className = 'danger';
    b.onclick = () => { closeCtxMenu(); it.run(); }; m.appendChild(b);
  }
  document.body.appendChild(m); ctxMenu = m;
  const w = m.offsetWidth, h = m.offsetHeight;
  m.style.left = Math.min(ev.clientX, innerWidth - w - 4) + 'px'; m.style.top = Math.max(4, Math.min(ev.clientY, innerHeight - h - 4)) + 'px';
}
document.addEventListener('mousedown', ev => { if (ctxMenu && !ctxMenu.contains(ev.target)) closeCtxMenu(); }, true);
tc.addEventListener('contextmenu', ev => {
  ev.preventDefault();
  const r = tc.getBoundingClientRect(), x = ev.clientX - r.left, y = ev.clientY - r.top, t = Math.max(0, tt(x));
  const k = y >= RULER ? markerAt(x) : -1, io = ioAt(x, y), li = layoutAt(x);
  const here = [
    { label: 'Add a measure marker here', run: () => { seek(t); tap(false); } },
    { label: 'Add a line change here', run: () => { seek(t); tap(true); } },
    { label: 'Add a layout change here', run: () => addLayout(t) },
    '-',
    { label: 'Set In point here', run: () => { seek(t); setInOut(true); } },
    { label: 'Set Out point here', run: () => { const c = curTime; curTime = Math.min(t, audioEnd()); setInOut(false); curTime = Math.min(c, duration()); changed(); } },
  ];
  if (k >= 0) {
    if (!selSet.has(k)) { clearSel(); selSet = new Set([k]); selEvent = k; }
    const n = selSet.size;
    openCtxMenu(ev, [
      { label: n > 1 ? `Delete ${n} selected markers` : `Delete marker (measure ${label(project.events[k].measure)})`, danger: true, run: deleteSelection },
      { label: 'Delete all markers after this one', danger: true, run: () => { pushUndo(); const t0 = project.events[k].t; project.events = project.events.filter(e => e.t <= t0); clearSel(); changed(); } },
      { label: 'Play from here', run: () => { seek(project.events[k].t); play(); } },
    ]);
  } else if (io) {
    clearSel(); selIO = io;
    openCtxMenu(ev, [{ label: io === 'in' ? 'Reset In point (start of the recording)' : 'Reset Out point (end of the music)', danger: true, run: () => resetInOut(io === 'in') }]);
  } else if (y < RULER && li >= 0) {
    clearSel(); selLayout = li;
    openCtxMenu(ev, [{ label: 'Delete layout change', danger: true, run: deleteSelection }]);
  } else openCtxMenu(ev, here);
  updateInspector(); drawTimeline();
});
// Delete: whatever is selected in the timeline
function deleteSelection() {
  if (selSet.size) { pushUndo(); project.events = project.events.filter((_, i) => !selSet.has(i)); clearSel(); changed(); return true; }
  if (selLayout >= 0) { pushUndo(); project.layouts.splice(selLayout, 1); clearSel(); changed(); return true; }
  if (selIO) { const w = selIO; selIO = null; resetInOut(w === 'in'); return true; }
  return false;
}
tc.addEventListener('wheel', ev => {
  ev.preventDefault();
  const r = tc.getBoundingClientRect(), x = ev.clientX - r.left;
  if (ev.shiftKey || Math.abs(ev.deltaX) > Math.abs(ev.deltaY)) { tl.t0 = Math.max(0, tl.t0 + (ev.deltaX || ev.deltaY) / tl.pps); }
  else { const t = tt(x); tl.pps = Math.min(2000, Math.max(1, tl.pps * Math.exp(-ev.deltaY * 0.002))); tl.t0 = Math.max(0, t - x / tl.pps); }
  drawTimeline();
}, { passive: false });
$('bZoomIn').onclick = () => { const c = tt(tl.width() / 2); tl.pps *= 1.5; tl.t0 = Math.max(0, c - tl.width() / 2 / tl.pps); drawTimeline(); };
$('bZoomOut').onclick = () => { const c = tt(tl.width() / 2); tl.pps /= 1.5; tl.t0 = Math.max(0, c - tl.width() / 2 / tl.pps); drawTimeline(); };
$('bZoomFit').onclick = () => { tl.t0 = 0; tl.pps = tl.width() / Math.max(1, duration()); drawTimeline(); };

// ------------------------------------------------------------------ preview + playback
const pv = $('preview'), pvctx = pv.getContext('2d');
function layoutPreview() {
  const wrap = $('previewWrap'); const aw = wrap.clientWidth - 20, ah = wrap.clientHeight - 20;
  const k = Math.min(aw / S.width, ah / S.height); const dpr = devicePixelRatio || 1;
  pv.style.width = S.width * k + 'px'; pv.style.height = S.height * k + 'px';
  pv.width = Math.max(1, Math.round(S.width * k * dpr)); pv.height = Math.max(1, Math.round(S.height * k * dpr));
}
function drawPreview() {
  pvctx.setTransform(pv.width / S.width, 0, 0, pv.height / S.height, 0, 0);
  pvctx.imageSmoothingQuality = 'high';
  renderer.render(pvctx, curTime);
}
new ResizeObserver(() => { layoutPreview(); drawPreview(); }).observe($('previewWrap'));

let actx = null, src = null, startedAt = 0, clockStart = 0, lastPageSync = -1;
function seek(t) {
  curTime = Math.max(0, Math.min(t, duration()));
  if (playing) { stop(); play(); }
  followPage(); drawTimeline(); drawPreview(); drawPage();
}
function followPage() {
  const pos = project.events.length ? scorePosition(project, curTime) : null;
  if (!pos) return;
  const m = project.measures[pos.measure]; if (!m) return;
  const pg = project.systems[m.system].page;
  if (pg !== curPage) { curPage = pg; lastPageSync = -1; }
  // keep the current system visible in the page pane
  if (pos.measure !== lastPageSync) {
    lastPageSync = pos.measure;
    const s = project.systems[m.system], sc = $('pageScroll');
    const y = s.y0 * pageScale;
    if (y < sc.scrollTop || y > sc.scrollTop + sc.clientHeight - (s.y1 - s.y0) * pageScale) sc.scrollTop = y - 40;
  }
}
function play() {
  if (playing) return;
  playing = true; $('bPlay').textContent = '❚❚ Pause';
  if (audioBuffer) {
    actx = actx || new AudioContext();
    src = actx.createBufferSource(); src.buffer = audioBuffer; src.connect(actx.destination);
    src.start(0, curTime); startedAt = actx.currentTime - curTime;
  } else { clockStart = performance.now() / 1000 - curTime; }
  requestAnimationFrame(loop);
}
function stop() {
  if (!playing) return;
  playing = false; $('bPlay').textContent = '▶ Play';
  if (src) { try { src.stop(); } catch { } src = null; }
}
function loop() {
  if (!playing) return;
  curTime = audioBuffer ? actx.currentTime - startedAt : performance.now() / 1000 - clockStart;
  if (curTime >= duration()) { curTime = duration(); stop(); }
  const W = tl.width();
  if (tx(curTime) > W * 0.9 || tx(curTime) < 0) tl.t0 = Math.max(0, curTime - W * 0.1 / tl.pps);
  followPage(); drawTimeline(); drawPreview(); drawPage();
  requestAnimationFrame(loop);
}
$('bPlay').onclick = () => playing ? stop() : play();

window.addEventListener('keydown', ev => {
  if (ev.target.tagName === 'INPUT' && ev.target.type !== 'range' && ev.target.type !== 'checkbox' && ev.target.type !== 'radio') return;
  if (ev.target.tagName === 'SELECT') return;
  const k = ev.key;
  if (k === ' ') { ev.preventDefault(); playing ? stop() : play(); }
  else if (k === 'm' || k === 'M') tap(false);
  else if (k === 's' || k === 'S') tap(true);
  else if (k === 'Delete' || k === 'Backspace') { if (deleteSelection()) ev.preventDefault(); }
  else if ((k === 'ArrowLeft' || k === 'ArrowRight') && selSet.size) {
    // nudge the selection; it does not pass the markers around it
    ev.preventDefault(); pushUndo();
    const E = project.events, ks = [...selSet].sort((a, b) => a - b), sel = selSet;
    let dt = (k === 'ArrowLeft' ? -1 : 1) * (ev.shiftKey ? 0.1 : 0.02);
    for (const i of ks) {
      if (i > 0 && !sel.has(i - 1)) dt = Math.max(dt, E[i - 1].t + 0.01 - E[i].t); else if (i === 0) dt = Math.max(dt, -E[i].t);
      if (i + 1 < E.length && !sel.has(i + 1)) dt = Math.min(dt, E[i + 1].t - 0.01 - E[i].t);
    }
    for (const i of ks) { E[i].t += dt; if (E[i].end > E[i].t - dt) E[i].end += dt; }
    changed();
  }
  else if (k === '[' || k === ']') setInOut(k === '[');
  else if ((k === 'e' || k === 'E') && !ev.ctrlKey && !ev.metaKey) {
    // the measure under the playhead ends here (a pause follows); Shift+E removes its end
    const E = project.events, i = eventIndexAt(E, curTime); if (i < 0) return;
    pushUndo();
    if (ev.shiftKey) delete E[i].end; else if (curTime > E[i].t + 0.05) E[i].end = curTime;
    changed();
  }
  else if (k === 'Escape') { closeCtxMenu(); clearSel(); updateInspector(); drawTimeline(); }
  else if ((ev.ctrlKey || ev.metaKey) && (k === 'a' || k === 'A') && project.events.length) {
    ev.preventDefault(); selSet = new Set(project.events.map((_, i) => i)); selEvent = 0; updateInspector(); drawTimeline();
  }
  else if ((ev.ctrlKey || ev.metaKey) && (k === 'z' || k === 'Z')) { ev.preventDefault(); ev.shiftKey ? redo() : undo(); }
  else if ((ev.ctrlKey || ev.metaKey) && (k === 'y' || k === 'Y')) { ev.preventDefault(); redo(); }
});

// ------------------------------------------------------------------ export
let abortCtl = null;
$('bExport').onclick = async () => {
  if (!project.events.length) return status('Nothing to export yet: add timing first.');
  stop();
  abortCtl = new AbortController();
  $('bExport').disabled = true; $('bCancel').classList.remove('hidden'); $('exportProg').classList.remove('hidden');
  const t0 = performance.now();
  try {
    const start = Math.min(project.startTime || 0, duration() - 0.5), end = $('sRange').value === 'test' ? Math.min(duration(), start + 20) : duration();
    // Chrome/Edge: write straight to a file the user picks (constant memory for long pieces)
    let fileHandle = null;
    if (window.showSaveFilePicker) {
      const fmt = await chooseFormat(project, !!audioBuffer);
      try {
        fileHandle = await window.showSaveFilePicker({ suggestedName: `score-follow.${fmt.ext}`, types: [{ description: 'Video', accept: { [fmt.mime]: ['.' + fmt.ext] } }] });
      } catch (e) { if (e.name === 'AbortError') throw new Error('Export cancelled'); fileHandle = null; }
    }
    const { blob, file, ext, vcodec, acodec } = await exportVideo({
      renderer, project, audioBuffer, start, end, signal: abortCtl.signal, fileHandle,
      onProgress: (p, msg) => { $('exportProg').value = p; $('exportStat').textContent = msg; },
    });
    if (blob) { const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = `score-follow.${ext}`; a.click(); }
    const size = (blob || file).size;
    $('exportStat').textContent = `Done in ${((performance.now() - t0) / 1000).toFixed(0)} s: ${(size / 1e6).toFixed(1)} MB (${vcodec}${acodec ? ' + ' + acodec : ', no audio'})`;
  } catch (err) { console.error(err); $('exportStat').textContent = 'Export failed: ' + err.message; }
  $('bExport').disabled = false; $('bCancel').classList.add('hidden'); $('exportProg').classList.add('hidden');
};
$('bCancel').onclick = () => abortCtl && abortCtl.abort();

// ------------------------------------------------------------------ project save / load
$('bSave').onclick = async () => {
  const pages = project.pages.map(p => ({ name: p.name, data: p.canvas.toDataURL('image/png'), glyphs: p.glyphs || [], segs: p.segs || [] }));
  const data = { app: 'barline', version: 1, settings: S, systems: project.systems, measures: project.measures, events: project.events, layouts: project.layouts, startTime: project.startTime, endTime: project.endTime, userEnd: project.userEnd, score, pages };
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([JSON.stringify(data)], { type: 'application/json' }));
  a.download = 'project.barline.json'; a.click();
};
$('fProject').onchange = async e => {
  const f = e.target.files[0]; if (!f) return;
  try {
    const data = JSON.parse(await f.text());
    if (data.app !== 'barline' && data.app !== 'scorefollow') throw new Error('Not a Barline project');
    project.pages = await Promise.all(data.pages.map(async p => {
      const img = new Image(); img.src = p.data; await img.decode();
      const canvas = document.createElement('canvas'); canvas.width = img.width; canvas.height = img.height;
      canvas.getContext('2d').drawImage(img, 0, 0); return { name: p.name, canvas, glyphs: p.glyphs || [], segs: p.segs || [] };
    }));
    Object.assign(S, data.settings);
    project.systems = data.systems; project.measures = data.measures; project.events = data.events; project.layouts = data.layouts || []; project.endTime = data.endTime; project.startTime = data.startTime || 0; project.userEnd = !!data.userEnd;
    score = data.score || null;
    curPage = 0; undoStack.length = 0;
    bindSettings(); settingsChanged(); changed();
    status('Project loaded. Load the audio file again to play and export.');
  } catch (err) { console.error(err); status('Could not open project: ' + err.message); }
  e.target.value = '';
};

// ------------------------------------------------------------------ init
bindSettings(); settingsChanged(); changed();
status('Load a score (PDF or images) and an audio recording to begin.');
