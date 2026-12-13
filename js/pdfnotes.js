// Reading notes from PDFs made by notation software (MuseScore, Sibelius, Dorico, Finale, …).
// These programs draw music symbols as characters of a music font. With the staves, systems and
// measures found by layout.js, the characters give pitches (staff position + clef + key signature +
// accidentals) and the order of events in each bar (horizontal position), which is all the aligner
// needs: a "rough score" in the same format as parseMusicXML's output, one measure per detected measure.

import { unfoldRepeats } from './musicxml.js';

// ---------------------------------------------------------------- glyph identification

// SMuFL (Standard Music Font Layout): MuseScore 3/4 (Emmentaler/Leland/Bravura…), Dorico, Finale 27+.
const SMUFL = new Map([
  [0xE0A0, ['head', 'breve']], [0xE0A1, ['head', 'breve']], [0xE0A2, ['head', 'whole']],
  [0xE0A3, ['head', 'half']], [0xE0A4, ['head', 'black']],
  [0xE050, ['clef', 'G', 0]], [0xE051, ['clef', 'G', -2]], [0xE052, ['clef', 'G', -1]], [0xE053, ['clef', 'G', 1]],
  [0xE054, ['clef', 'G', 2]], [0xE055, ['clef', 'G', -1]], [0xE056, ['clef', 'G', -1]], [0xE057, ['clef', 'G', -1]],
  [0xE05C, ['clef', 'C', 0]], [0xE05D, ['clef', 'C', -1]],
  [0xE062, ['clef', 'F', 0]], [0xE063, ['clef', 'F', -2]], [0xE064, ['clef', 'F', -1]], [0xE065, ['clef', 'F', 1]], [0xE066, ['clef', 'F', 2]],
  [0xE07A, ['clef', 'G', 0]], [0xE07B, ['clef', 'C', 0]], [0xE07C, ['clef', 'F', 0]], // clef changes
  [0xE260, ['acc', -1]], [0xE261, ['acc', 0]], [0xE262, ['acc', 1]], [0xE263, ['acc', 2]], [0xE264, ['acc', -2]],
  [0xE4E3, ['rest']], [0xE4E4, ['rest']], [0xE4E5, ['rest']], [0xE4E6, ['rest']], [0xE4E7, ['rest']], [0xE4E8, ['rest']], [0xE4E9, ['rest']],
  [0xE4C0, ['fermata']], [0xE4C1, ['fermata']],
  [0xE040, ['repeat', 'start']], [0xE041, ['repeat', 'end']], [0xE042, ['repeat', 'both']], [0xE044, ['repeatDot']],
  ...[...Array(10).keys()].map(d => [0xE080 + d, ['digit', d]]),
  [0xE08A, ['timeC', 4]], [0xE08B, ['timeC', 2]],
]);

// Legacy 8-bit layout of the Sonata family (Sibelius Opus/Helsinki/Inkpen, Finale Maestro/Petrucci/
// Engraver…). The codes differ between fonts and versions, so these are only candidates: noteheads are
// accepted only if they sit on the staff grid like noteheads (see identify()). Codes may arrive as
// WinAnsi, MacRoman or Microsoft-symbol (0xF0xx) characters, depending on the PDF.
const LEGACY = new Map([
  [0x26, ['clef', 'G', 0]], [0x3F, ['clef', 'F', 0]], [0x42, ['clef', 'C', 0]],
  [0xCF, ['head', 'black']], [0x153, ['head', 'black']],     // Ï (WinAnsi) / œ (MacRoman)
  [0xFA, ['head', 'half']], [0x2D9, ['head', 'half']],       // ú / ˙
  [0x77, ['head', 'whole']],                                 // w
  [0x23, ['acc', 1]], [0x62, ['acc', -1]], [0x6E, ['acc', 0]],
  [0xDC, ['acc', 2]], [0x2039, ['acc', 2]], [0xBA, ['acc', -2]],
  // rests: ∑ whole (bar), Ó half, Œ quarter, ‰ eighth, ≈ 16th, ® 32nd
  [0x2211, ['rest']], [0xD3, ['rest']], [0x152, ['rest']], [0x2030, ['rest']], [0x2248, ['rest']], [0xAE, ['rest']],
  [0x55, ['fermata']], [0x75, ['fermata']],                  // U above, u below
  ...[...Array(10).keys()].map(d => [0x30 + d, ['digit', d]]),
  [0x63, ['timeC', 4]], [0x43, ['timeC', 2]],                // c common time, C cut time
]);
const MUSIC_FONT = /opus|helsinki|inkpen|reprise|norfolk|pori|maestro|petrucci|engraver|jazz|sonata|broadway|tamburo|lelandia|november|bravura|leland|petaluma|emmentaler|mscore|gonville|musejazz|finale|sebastian|ashmusic|golden age|legacy/i;

function lookup(g) {
  const ch = g.ch >= 0xF000 && g.ch <= 0xF0FF ? g.ch - 0xF000 : g.ch;
  if (ch >= 0xE000 && ch <= 0xF8FF) return SMUFL.get(ch) || null;
  if (MUSIC_FONT.test(g.font) && !/text|special/i.test(g.font)) return LEGACY.get(ch) || null; // "… Text" fonts hold dynamics and words, "… Special" brackets and lines
  return null;
}

// ---------------------------------------------------------------- geometry helpers

const staffSpace = st => (st.bottom - st.top) / 4;
// staff position in half-spaces above the bottom line (0 = bottom line, 8 = top line)
const stepOf = (st, y) => (st.bottom - y) / (staffSpace(st) / 2);

// the staff of a system a glyph belongs to (nearest staff band), or -1 when outside the system
function staffIndex(sys, x, y) {
  if (x < sys.x0 - sys.space * 2 || x > sys.x1 + sys.space) return -1;
  let best = -1, bd = Infinity;
  sys.staves.forEach((st, k) => {
    const d = y < st.top ? st.top - y : y > st.bottom ? y - st.bottom : 0;
    if (d < bd) { bd = d; best = k; }
  });
  return bd <= staffSpace(sys.staves[best]) * 6 ? best : -1;
}

// diatonic note number (7 per octave, C0 = 0) -> MIDI
const LETTER_SEMI = [0, 2, 4, 5, 7, 9, 11];
const dnToMidi = (dn, alter) => 12 * (Math.floor(dn / 7) + 1) + LETTER_SEMI[((dn % 7) + 7) % 7] + alter;
const SHARP_ORDER = [3, 0, 4, 1, 5, 2, 6], FLAT_ORDER = [6, 2, 5, 1, 4, 0, 3]; // F C G D A E B / B E A D G C F

// clef -> diatonic number of the bottom staff line
function clefBase(clef) {
  if (!clef) return 30; // E4: treble
  if (clef.type === 'G') return 30 + 7 * clef.oct;        // reference G4 on line 2
  if (clef.type === 'F') return 30 - 12 + 7 * clef.oct;   // reference F3 on line 4 -> bottom line G2
  return 28 - clef.line * 2 + 2 + 7 * clef.oct;            // C4 on the clef's line (line 1 = bottom)
}

// ---------------------------------------------------------------- main entry

// Returns a score ({measures, notes, tempoMap, playOrder, fermatas, source:'pdf', stats}) or null
// when the pages carry no recognisable music font.
export function scoreFromPdfGlyphs(pages, systems, measures, opts = {}) {
  const r = glyphSymbols(pages, systems);
  return r && scoreFromSymbols(pages, systems, measures, r.items, r.heads, { legacyOffset: r.offset, staffShifts: r.shift.size }, opts);
}

// Music-font characters -> symbols [{si, staff, kind, a, b, x, y, size, step}] (step: half-spaces above the bottom line)
function glyphSymbols(pages, systems) {
  // 1. classify glyphs; keep those inside a system
  const items = [];
  systems.forEach((sys, si) => {
    for (const g of pages[sys.page].glyphs || []) {
      const id = lookup(g); if (!id) continue;
      const k = staffIndex(sys, g.x, g.y); if (k < 0) continue;
      items.push({ ...g, si, staff: k, kind: id[0], a: id[1], b: id[2] });
    }
  });
  let heads = items.filter(i => i.kind === 'head');
  if (heads.length < 8) return null;

  // 2. noteheads must sit on the half-space grid of their staff. For fonts whose glyph origin is not
  // at the notehead's centre, estimate the constant offset (in half-spaces) and correct for it.
  const frac = heads.map(h => { const s = stepOf(systems[h.si].staves[h.staff], h.y); return s - Math.round(s); });
  const offset = circularMean(frac);
  const onGrid = frac.filter(f => Math.abs(wrapHalf(f - offset)) < 0.25).length / frac.length;
  if (onGrid < 0.7) return null; // not noteheads after all
  // grace notes are drawn smaller (than other notes on a staff of the same size: piano or cue staves
  // can be printed larger or smaller than the rest of the score)
  const rel = h => h.size / staffSpace(systems[h.si].staves[h.staff]);
  const sizes = heads.map(rel).sort((a, b) => a - b), medSize = sizes[sizes.length >> 1];
  heads = heads.filter(h => rel(h) > medSize * 0.85);
  // In SMuFL a G clef's origin is on the G line (step 2) and an F clef's on the F line (step 6). If the
  // clefs of a staff say the staff sits a whole number of lines away from where layout analysis put
  // it (a beam or ledger line taken for a staff line), shift that staff's steps accordingly.
  const shift = new Map();
  for (const c of items) {
    if (c.kind !== 'clef' || c.a === 'C' || c.ch < 0xE000) continue;
    const st = systems[c.si].staves[c.staff], d = (c.a === 'G' ? 2 : 6) - Math.round(stepOf(st, c.y));
    if (d % 2 === 0 && d !== 0 && Math.abs(d) <= 4) shift.set(c.si + ':' + c.staff, d);
  }
  for (const it of items) if (it.kind === 'head' || it.kind === 'acc') {
    it.step = Math.round(stepOf(systems[it.si].staves[it.staff], it.y) - offset) + (shift.get(it.si + ':' + it.staff) || 0);
  }
  return { items, heads, offset, shift };
}

// Symbols (from the music font, or found in the image by bitmapnotes.js) -> rough score.
// items: every symbol; heads: the noteheads among them that count as notes (grace notes left out).
// A {kind:'key', a: fifths} item gives a staff's key signature directly (else it is read from the accidentals).
// A staff's transposition (staff.transp set by hand, else staff.transpAuto found from the audio, in semitones from
// written to sounding pitch) is applied to its notes. opts.keepStaff: notes keep staff: 'si:k'.
export function scoreFromSymbols(pages, systems, measures, items, heads, extraStats = {}, opts = {}) {
  // 3. per system and staff: clefs and key signature
  const byStaff = new Map(); // `${si}:${k}` -> items sorted by x
  for (const it of items) { const key = it.si + ':' + it.staff; if (!byStaff.has(key)) byStaff.set(key, []); byStaff.get(key).push(it); }
  for (const arr of byStaff.values()) arr.sort((a, b) => a.x - b.x);

  const clefOf = new Map(), keyOf = new Map(); // carried from system to system per staff index
  const lastClef = [], lastKey = [];
  systems.forEach((sys, si) => {
    sys.staves.forEach((st, k) => {
      const arr = byStaff.get(si + ':' + k) || [];
      const clefs = arr.filter(i => i.kind === 'clef').map(c => ({
        x: c.x, type: c.a, oct: c.b || 0,
        line: c.a === 'C' ? Math.min(5, Math.max(1, Math.round(stepOf(st, c.y) / 2) + 1)) : 0,
      }));
      const nStaves = sys.staves.length;
      const fallback = lastClef[k] || { x: -1, type: nStaves === 2 && k === 1 ? 'F' : 'G', oct: 0, line: 0 };
      clefOf.set(si + ':' + k, { list: clefs, start: clefs.length && clefs[0].x < sys.x0 + staffSpace(st) * 4 ? clefs[0] : fallback });
      if (clefs.length) lastClef[k] = clefs[clefs.length - 1];
      // key signature: the run of accidentals right after the opening clef, before any note
      let key = lastKey[k] ?? 0;
      const c0 = clefs.length && clefs[0].x < sys.x0 + staffSpace(st) * 4 ? clefs[0] : null;
      const given = arr.find(i => i.kind === 'key');
      if (given) key = given.a;
      else if (c0) {
        const sp = staffSpace(st), firstHead = arr.find(i => i.kind === 'head' && i.x > c0.x);
        const run = []; let x = c0.x;
        for (const i of arr) {
          if (i.x <= c0.x || (firstHead && i.x >= firstHead.x - sp * 0.5)) continue;
          if (i.kind !== 'acc' || i.x - x > sp * 4.5 || (run.length && i.a !== run[0].a)) break;
          if (i.a !== 1 && i.a !== -1) break;
          // an accidental with a note of its pitch right after it belongs to that note
          if (arr.some(h => h.kind === 'head' && h.step === i.step && h.x > i.x && h.x - i.x < sp * 2)) break;
          // key signatures follow a fixed order: sharps F C G D A E B, flats B E A D G C F
          const letter = (((clefBase(clefs[0]) + i.step) % 7) + 7) % 7;
          if (letter !== (i.a > 0 ? SHARP_ORDER : FLAT_ORDER)[run.length]) break;
          run.push(i); x = i.x;
        }
        run.forEach(i => { i.keySig = true; });
        key = run.length ? run.length * run[0].a : 0;
      }
      keyOf.set(si + ':' + k, key); lastKey[k] = key;
    });
  });

  // 4. measures, time signatures and repeats
  let durQ = 4;
  const out = measures.map((m, i) => ({ index: i, number: String(i + 1), startQ: 0, durQ: 4, newSystem: i === 0 || measures[i - 1].system !== m.system, newPage: false, repeatStart: false, repeatEnd: 0, endings: null, sounds: [] }));
  measures.forEach((m, i) => {
    const sys = systems[m.system], sp = sys.space;
    if (out[i].newSystem && i > 0) out[i].newPage = systems[measures[i - 1].system].page !== sys.page;
    // time signature: digits (or C / cut C) on the first staff near the start of the measure
    const first = (byStaff.get(m.system + ':0') || []).filter(it => it.x >= m.x0 - sp && it.x < Math.min(m.x1, m.x0 + sp * 12));
    const tc = first.find(it => it.kind === 'timeC');
    const digits = first.filter(it => it.kind === 'digit' && !first.some(h => h.kind === 'head' && h.x < it.x));
    const st = sys.staves[0];
    if (tc) durQ = tc.a;
    else if (digits.length >= 2) {
      const mid = (st.top + st.bottom) / 2;
      const num = digits.filter(d => d.y < mid + staffSpace(st) * 0.5 && d.y <= mid).map(d => d.a).join('');
      const den = digits.filter(d => d.y > mid).map(d => d.a).join('');
      if (num && den && +den > 0) durQ = +num * 4 / +den;
    }
    out[i].durQ = durQ;
    // repeat signs: repeat glyphs, or repeat dots beside a barline
    const near = x => items.filter(it => it.si === m.system && it.staff === 0 && Math.abs(it.x - x) < sp * 2.5);
    const atStart = near(m.x0), atEnd = near(m.x1);
    if (atStart.some(it => (it.kind === 'repeat' && it.a !== 'end') || (it.kind === 'repeatDot' && it.x > m.x0))) out[i].repeatStart = true;
    // at the start of a line the repeat sign stands after the clef and key, before the first note
    if (out[i].newSystem && !out[i].repeatStart) {
      const firstHead = Math.min(...heads.filter(h => h.si === m.system && h.x > m.x0 && h.x < m.x1).map(h => h.x));
      if (items.some(it => it.si === m.system && it.staff === 0 && it.kind === 'repeatDot' && it.x > m.x0 && it.x < firstHead && it.x < m.x0 + sp * 14)) out[i].repeatStart = true;
    }
    if (atEnd.some(it => (it.kind === 'repeat' && it.a !== 'start') || (it.kind === 'repeatDot' && it.x < m.x1))) out[i].repeatEnd = 2;
  });
  // voltas: "1." / "2." written above the first staff at the start of a measure
  measures.forEach((m, i) => {
    const sys = systems[m.system], top = sys.staves[0].top, sp = sys.space;
    const txt = (pages[sys.page].glyphs || []).filter(g => g.y < top && g.y > top - sp * 8 && g.x >= m.x0 - sp && g.x < m.x0 + sp * 3);
    const n = txt.find(g => g.ch >= 0x31 && g.ch <= 0x33 && txt.some(d => d.ch === 0x2E && d.x > g.x && d.x - g.x < sp * 2));
    if (n) out[i].endings = [n.ch - 0x30];
  });
  // an ending lasts until the next ending or the end of its repeat
  for (let i = 0; i < out.length; i++) if (out[i].endings && !out[i].repeatEnd && i + 1 < out.length && !out[i + 1].endings && out[i].endings[0] === 1) out[i + 1].endings = out[i].endings;
  let q = 0; for (const m of out) { m.startQ = q; q += m.durQ; }

  // 5. notes: pitch from staff step + clef + key + accidentals; onset from x within the measure
  const notes = [], fermatas = [];
  measures.forEach((m, i) => {
    const sys = systems[m.system], sp = sys.space;
    const inM = it => it.si === m.system && it.x >= m.x0 - sp * 0.3 && it.x < m.x1 - sp * 0.2;
    const mHeads = heads.filter(inM), rests = items.filter(it => it.kind === 'rest' && inM(it));
    if (!mHeads.length) return;
    // onset clusters across all staves: chords and simultaneous notes share an x (within 0.6 space)
    const xs = [...mHeads, ...rests].map(h => h.x).sort((a, b) => a - b);
    const clusters = []; for (const x of xs) { if (!clusters.length || x - clusters[clusters.length - 1].x1 > sp * 0.6) clusters.push({ x0: x, x1: x }); else clusters[clusters.length - 1].x1 = x; }
    const xStart = clusters[0].x0, span = Math.max(sp, m.x1 - xStart);
    const onsetOf = x => { const c = clusters.find(c => x >= c.x0 - 1e-6 && x <= c.x1 + 1e-6) || clusters[0]; return out[i].startQ + out[i].durQ * (c.x0 - xStart) / span; };
    const altered = new Map(); // `${staff}:${dn}` -> alter, for the rest of the bar
    for (const h of mHeads.sort((a, b) => a.x - b.x)) {
      const st = sys.staves[h.staff], cs = clefOf.get(m.system + ':' + h.staff);
      let clef = cs.start; for (const c of cs.list) if (c.x < h.x) clef = c;
      const dn = clefBase(clef) + h.step;
      const key = keyOf.get(m.system + ':' + h.staff), letter = ((dn % 7) + 7) % 7;
      let alter = key > 0 && SHARP_ORDER.slice(0, key).includes(letter) ? 1 : key < 0 && FLAT_ORDER.slice(0, -key).includes(letter) ? -1 : 0;
      const acc = (byStaff.get(m.system + ':' + h.staff) || []).filter(a => a.kind === 'acc' && !a.keySig && a.step === h.step && h.x - a.x > 0 && h.x - a.x < staffSpace(st) * 4);
      const slot = h.staff + ':' + dn;
      if (acc.length) altered.set(slot, acc[acc.length - 1].a);
      if (altered.has(slot)) alter = altered.get(slot);
      notes.push({ onsetQ: onsetOf(h.x), durQ: 0, pitch: dnToMidi(dn, alter) + (st.transp ?? st.transpAuto ?? 0), tied: false, staff: m.system + ':' + h.staff, x: h.x });
    }
    for (const f of items.filter(it => it.kind === 'fermata' && it.si === m.system && it.x >= m.x0 && it.x < m.x1)) {
      fermatas.push({ onsetQ: onsetOf(clusters.reduce((b, c) => Math.abs(c.x0 - f.x) < Math.abs(b.x0 - f.x) ? c : b).x0), durQ: 1 });
    }
  });
  // durations: until the next onset in the same staff, at most to the end of the measure
  const byStaffNotes = new Map();
  for (const n of notes) { if (!byStaffNotes.has(n.staff)) byStaffNotes.set(n.staff, []); byStaffNotes.get(n.staff).push(n); }
  for (const arr of byStaffNotes.values()) {
    const onsets = [...new Set(arr.map(n => n.onsetQ))].sort((a, b) => a - b);
    for (const n of arr) {
      const mEnd = out.find(m => n.onsetQ >= m.startQ - 1e-9 && n.onsetQ < m.startQ + m.durQ - 1e-9);
      const next = onsets.find(o => o > n.onsetQ + 1e-9);
      const end = mEnd ? mEnd.startQ + mEnd.durQ : n.onsetQ + 1;
      n.durQ = Math.max(0.05, Math.min(next ?? end, end) - n.onsetQ);
    }
  }
  notes.forEach(n => { if (!opts.keepStaff) delete n.staff; delete n.x; });
  notes.sort((a, b) => a.onsetQ - b.onsetQ || a.pitch - b.pitch);

  const score = { measures: out, notes, tempoMap: [{ q: 0, bpm: 100 }], tempo: 100, fermatas, source: 'pdf',
    stats: { notes: notes.length, measures: out.length, repeats: out.filter(m => m.repeatStart || m.repeatEnd).length, ...extraStats } };
  score.playOrder = unfoldRepeats(out);
  return score;
}

// mean of values in [-0.5, 0.5) treated as phases on a circle of period 1
function circularMean(v) {
  let sx = 0, sy = 0; for (const f of v) { sx += Math.cos(2 * Math.PI * f); sy += Math.sin(2 * Math.PI * f); }
  return Math.atan2(sy, sx) / (2 * Math.PI);
}
const wrapHalf = f => f - Math.round(f);

// Notehead boxes for layout analysis: [{x, y, w}] in page pixels (x = left edge, w = width).
// Widths follow SMuFL proportions (1 em = 4 staff spaces): black/half noteheads ~1.18 spaces wide.
export function noteheadBoxes(glyphs) {
  const W = { black: 0.295, half: 0.295, whole: 0.42, breve: 0.6 };
  const out = [];
  for (const g of glyphs || []) {
    const id = lookup(g);
    if (id && id[0] === 'head') out.push({ x: g.x, y: g.y, w: g.size * W[id[1]] });
    else if (id && id[0] === 'rest') out.push({ x: g.x, y: g.y, w: g.size * 0.3, rest: true }); // marks a bar as non-empty
  }
  return out;
}
