// Checking what was read from the score pages against the recording, after a first alignment (every measure then
// has a stretch of audio):
//   - transpositions: a staff of a B-flat clarinet, a horn in F… is written in another key than it sounds. Over the
//     whole piece, its notes shifted by the right interval match the recording's chroma clearly better.
//     (Scans and notation-software PDFs: neither names the instruments. Only for scores whose lines all have the
//     same staves, so that staff k is the same instrument on every line.)
//   - key signatures (scans): a misread key moves many notes to wrong pitch classes, consistently. For each staff:
//     the key of the neighbouring lines for a short run of lines read differently, and other keys for every run
//     of lines, kept only when the notes they give match the sound of those measures better.
//   - clefs (scans): a wrong treble/bass clef moves notes by a sixth and more than an octave. Chroma hardly sees
//     that (the shift often lands on notes of the same chords); the recording's spectrum by register (semitones,
//     octaves kept) does somewhat better, but not reliably: lines whose clef the audio doubts are only flagged.

import { scoreFromSymbols } from './pdfnotes.js';
import { FPS, BAND0, NBANDS } from './audio.js';

const PC_NAME = ['C', 'D♭', 'D', 'E♭', 'E', 'F', 'F♯', 'G', 'A♭', 'A', 'B♭', 'B'];
// transposition in semitones (written -> sounding) -> instrument key ("in B♭")
export const transpName = d => PC_NAME[((d % 12) + 12) % 12];

// Per measure, from the aligned events: unit chroma (12) and unit log-spectrum by semitone (NBANDS).
function measureAudio(measures, events, chroma, bands) {
  const nF = Math.floor(chroma.length / 12);
  const A = measures.map(() => new Float64Array(12)), R = measures.map(() => new Float64Array(NBANDS));
  const ev = events.filter(e => e.measure < measures.length).sort((a, b) => a.t - b.t);
  const durs = ev.slice(1).map((e, i) => e.t - ev[i].t).sort((a, b) => a - b), med = durs.length ? durs[durs.length >> 1] : 2;
  ev.forEach((e, i) => {
    const t1 = i + 1 < ev.length ? ev[i + 1].t : e.t + med;
    const a = A[e.measure], r = R[e.measure];
    for (let f = Math.max(0, Math.round(e.t * FPS)); f < Math.min(nF, Math.round(t1 * FPS)); f++) {
      for (let c = 0; c < 12; c++) a[c] += chroma[f * 12 + c];
      if (bands) for (let b = 0; b < NBANDS; b++) r[b] += bands[f * NBANDS + b];
    }
  });
  for (const a of A) unit(a);
  for (const r of R) { let mx = 0; for (const v of r) mx = Math.max(mx, v); if (mx > 0) for (let b = 0; b < NBANDS; b++) r[b] = Math.log1p(100 * r[b] / mx); unit(r); }
  return { A, R };
}
function unit(v) { const n = Math.hypot(...v); if (n > 0) for (let i = 0; i < v.length; i++) v[i] /= n; return v; }
const dot = (a, b) => { let s = 0; for (let i = 0; i < a.length; i++) s += a[i] * b[i]; return s; };
// expected spectrum of a note: the fundamental and its first harmonics (octave, twelfth, two octaves)
function addNote(r, pitch) { for (const [d, w] of [[0, 1], [12, 0.6], [19, 0.4], [24, 0.3]]) { const b = pitch + d - BAND0; if (b >= 0 && b < NBANDS) r[b] += w; } }

// The checks. pages/systems/measures: the project's; events: the first alignment; chroma, bands: from align.js.
// build(): the score as read, with notes' staff kept (scoreFromSymbols opts.keepStaff).
// items: for scans, the symbols read (withStaffFixes applied), else null (then only transpositions are checked).
// fixed(si, k, kind): set by hand, leave alone (kind: 'key', 'clef', 'transp').
// Sets staff.transpAuto on the systems' staves itself (the other checks need it); returns the key changes and the
// doubted clefs (with the clef the audio would prefer): { transp: [{ staff, d }], keys: [{ si, staff, key }],
// clefDoubts: [{ si, staff, clef }] }.
export function checkWithAudio({ pages, systems, measures, events, chroma, bands, build, items = null, fixed = () => false }) {
  const { A, R } = measureAudio(measures, events, chroma, bands);
  const transp = checkTranspositions(systems, measures, build, A, fixed);
  if (!items) return { transp, keys: [], clefDoubts: [] };

  const nSt = Math.max(0, ...systems.map(s => s.staves.length));
  let bySys = new Map(); // si -> its items
  const index = list => { bySys = new Map(); for (const it of list) { if (!bySys.has(it.si)) bySys.set(it.si, []); bySys.get(it.si).push(it); } };
  index(items);
  const mOf = new Map(); measures.forEach((m, i) => { if (!mOf.has(m.system)) mOf.set(m.system, []); mOf.get(m.system).push(i); });
  // fit of the notes of systems `sis` (with the header items changed by `change`) to the audio, summed over
  // measures: f = cosine of the notes' pitch classes with the chroma, g = of their spectrum with the audio's
  const fit = (sis, change) => {
    const idx = sis.flatMap(si => mOf.get(si) || []); if (!idx.length) return { f: 0, g: 0, n: 0 };
    const sub = sis.flatMap(si => (bySys.get(si) || []).map(it => (it.hdr ? change(it) || it : it)));
    const heads = sub.filter(i => i.kind === 'head');
    const sc = scoreFromSymbols(pages, systems, idx.map(i => measures[i]), sub, heads);
    const H = idx.map(() => new Float64Array(12)), S = idx.map(() => new Float64Array(NBANDS));
    for (const n of sc.notes) {
      const j = sc.measures.findIndex(m => n.onsetQ >= m.startQ - 1e-9 && n.onsetQ < m.startQ + m.durQ - 1e-9);
      if (j >= 0) { H[j][((n.pitch % 12) + 12) % 12] += 1; addNote(S[j], n.pitch); }
    }
    let f = 0, g = 0, n = 0;
    H.forEach((h, j) => {
      const a = A[idx[j]], hn = Math.hypot(...h);
      if (hn === 0 || !a.some(v => v > 0)) return;
      f += dot(h, a) / hn; g += dot(unit(S[j]), R[idx[j]]); n++;
    });
    return { f, g, n };
  };
  const headCount = (si, k) => (bySys.get(si) || []).filter(i => i.kind === 'head' && i.staff === k).length;
  const hdrOf = (si, k, kind) => (bySys.get(si) || []).find(i => i.hdr && i.kind === kind && i.staff === k);

  // key signatures, per staff index: runs of consecutive lines with the same key
  const keys = [];
  for (let k = 0; k < nSt; k++) {
    const now = new Map(); // si -> key (as read, then corrected)
    systems.forEach((s, si) => { const it = hdrOf(si, k, 'key'); if (it) now.set(si, it.a); });
    const runsOf = () => {
      const runs = [];
      for (const [si, a] of [...now].sort((x, y) => x[0] - y[0])) {
        const last = runs[runs.length - 1];
        if (last && last.a === a && last.sis[last.sis.length - 1] === si - 1) last.sis.push(si); else runs.push({ a, sis: [si] });
      }
      return runs;
    };
    const set = v => it => (it.kind === 'key' && it.staff === k ? { ...it, a: v } : null);
    // lines whose key the key net read with high confidence are kept: the audio only judges the others
    const sure = r => r.sis.every(si => { const it = hdrOf(si, k, 'key'); return it && it.p != null && it.p >= (globalThis.SF_KEY_SURE ?? 0.95) && it.a === it.raw; });
    const usable = r => !r.sis.some(si => fixed(si, k, 'key')) && r.sis.reduce((n, si) => n + headCount(si, k), 0) >= 6 && !sure(r);
    const change = (r, v) => { for (const si of r.sis) now.set(si, v); };
    // 1. a short run (up to 8 lines) whose key differs from the lines on both sides (or the one side, at the start
    //    or end), which agree: most likely misread. Take the neighbours' key unless the audio prefers the run's own
    //    (a real change of key for a passage, printed as such, matches its sound clearly better).
    for (let pass = 0; pass < 3; pass++) {
      let any = false;
      const runs = runsOf();
      runs.forEach((r, ri) => {
        const p = runs[ri - 1], q = runs[ri + 1];
        const K = p && q ? (p.a === q.a ? p.a : null) : (p || q) && r.sis.length <= 2 ? (p || q).a : null;
        if (K == null || K === r.a || r.sis.length > 8 || !usable(r)) return;
        const cur = fit(r.sis, set(r.a)), alt = fit(r.sis, set(K));
        if (globalThis.SF_CHK_LOG) console.error('KEYNB', k, r.sis[0] + '-' + r.sis[r.sis.length - 1], r.a, '->', K, cur.n, +(alt.f - cur.f).toFixed(2));
        if (alt.f > cur.f) { change(r, K); any = true; }
      });
      if (!any) break;
    }
    // 2. any run: another key only when the audio is clearly better with it (a key read wrongly on every line)
    const runs = runsOf();
    runs.forEach((r, ri) => {
      if (!usable(r)) return;
      const cur = fit(r.sis, set(r.a));
      const nb = [runs[ri - 1], runs[ri + 1]].filter(Boolean).map(x => x.a);
      const alts = [];
      for (let v = -7; v <= 7; v++) if (v !== r.a) alts.push({ ...fit(r.sis, set(v)), v });
      const ok = alts.filter(alt => alt.f - cur.f >= Math.max(0.6, 0.03 * cur.n));
      const top = Math.max(...ok.map(x => x.f));
      // near ties (keys that differ only in notes this passage hardly uses) go to a neighbouring run's key
      const best = ok.filter(x => x.f >= top - Math.max(0.2, 0.02 * cur.n)).sort((x, y) => nb.includes(y.v) - nb.includes(x.v) || y.f - x.f)[0];
      if (globalThis.SF_CHK_LOG) console.error('KEY', k, r.sis[0] + '-' + r.sis[r.sis.length - 1], r.a, cur.n, cur.f.toFixed(2), JSON.stringify(alts.map(x => [x.v, +(x.f - cur.f).toFixed(2)]).sort((x, y) => y[1] - x[1]).slice(0, 3)), best ? '-> ' + best.v : '');
      if (best) change(r, best.v);
    });
    for (const [si, a] of now) if (a !== hdrOf(si, k, 'key').a) keys.push({ si, staff: k, key: a });
  }

  // clefs, line by line, with the corrected keys: only flagged, never changed. On test scans with clefs flipped on
  // purpose, no threshold told misreads from correct clefs well enough to change them unasked (a line is only a few
  // measures, and the notes read are noisy); these flags caught about half the misreads with about one line in 30 of
  // the correct ones flagged too.
  index(items.map(it => { const c = it.hdr && it.kind === 'key' && keys.find(x => x.si === it.si && x.staff === it.staff); return c ? { ...it, a: c.key } : it; }));
  const clefDoubts = [];
  systems.forEach((s, si) => {
    s.staves.forEach((st, k) => {
      const it = hdrOf(si, k, 'clef');
      if (!it || fixed(si, k, 'clef') || headCount(si, k) < 4) return;
      const mid = (st.top + st.bottom) / 2;
      const cur = fit([si], () => null);
      if (!cur.n) return;
      const alts = ['G', 'F'].filter(v => v !== it.a).map(v => ({ v, ...fit([si], x => (x === it ? { ...x, a: v, y: mid } : null)) }));
      const ok = alts.filter(a => a.g - cur.g >= 0.1 * cur.n && a.f - cur.f >= 0.03 * cur.n).sort((a, b) => b.g - a.g);
      if (globalThis.SF_CHK_LOG) console.error('CLEF', si, k, it.a, cur.n, JSON.stringify(alts.map(a => [a.v, +(a.g - cur.g).toFixed(2), +(a.f - cur.f).toFixed(2)])), ok[0] ? '-> ' + ok[0].v : '');
      if (ok[0]) clefDoubts.push({ si, staff: k, clef: ok[0].v });
    });
  });
  return { transp, keys, clefDoubts };
}

// Per staff index, over the whole piece: the shift of its pitch classes (0 to 11 semitones) that best matches the
// recording. Stored as written -> sounding: up to a minor third up, else down (B♭ -2, A -3, F -7, E♭ +3).
function checkTranspositions(systems, measures, build, A, fixed) {
  const out = [];
  const nSt = systems.length ? systems[0].staves.length : 0;
  if (nSt < 2 || systems.some(s => s.staves.length !== nSt)) return out; // staff k is not one instrument throughout
  const sc = build(); if (!sc) return out;
  const own = measures.map(() => Array.from({ length: nSt }, () => new Float64Array(12)));
  for (const n of sc.notes) {
    const j = sc.measures.findIndex(m => n.onsetQ >= m.startQ - 1e-9 && n.onsetQ < m.startQ + m.durQ - 1e-9);
    const k = +String(n.staff).split(':')[1];
    if (j >= 0 && k >= 0 && k < nSt) own[j][k][((n.pitch % 12) + 12) % 12] += 1;
  }
  for (let k = 0; k < nSt; k++) {
    if (systems.some(s => fixed(systems.indexOf(s), k, 'transp'))) continue;
    const was = systems[0].staves[k].transpAuto || 0;
    const ms = own.map((o, j) => j).filter(j => o_sum(own[j][k]) > 0 && A[j].some(v => v > 0));
    if (ms.reduce((s, j) => s + o_sum(own[j][k]), 0) < 30) continue;
    const fitD = d => ms.reduce((s, j) => {
      const h = new Float64Array(12);
      own[j].forEach((o, kk) => { for (let c = 0; c < 12; c++) h[kk === k ? (c + d) % 12 : c] += o[c]; });
      return s + dot(h, A[j]) / (Math.hypot(...h) || 1);
    }, 0);
    const f = Array.from({ length: 12 }, (_, d) => fitD(d));
    const best = f.indexOf(Math.max(...f));
    if (globalThis.SF_CHK_LOG) console.error('TRANSP', k, ms.length, f.map(v => +(v - f[0]).toFixed(1)).join(' '));
    const d = best !== 0 && f[best] - f[0] >= Math.max(1, 0.03 * ms.length) ? best : 0;
    const v = d === 0 ? 0 : d <= 3 ? d : d - 12;
    // (the notes were built with the transposition found before: the shift adds to it)
    const tot = ((((was + v) % 12) + 12) % 12), signed = tot === 0 ? 0 : tot <= 3 ? tot : tot - 12;
    if (signed !== was) { for (const s of systems) { if (signed) s.staves[k].transpAuto = signed; else delete s.staves[k].transpAuto; } out.push({ staff: k, d: signed }); }
  }
  return out;
}
const o_sum = h => h.reduce((a, b) => a + b, 0);
