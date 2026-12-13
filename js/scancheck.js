// Checking the key signatures read from a scan against the recording.
// A misread key signature moves many notes to wrong pitch classes, consistently, and the audio's chroma shows it
// whatever the font. After a first alignment, every measure has a stretch of audio; for each staff we try the
// key of the neighbouring lines for a short run of lines read differently, and other keys for every run of lines,
// and keep an alternative only when the notes it gives match the sound of those measures better.

import { scoreFromSymbols } from './pdfnotes.js';
import { FPS } from './audio.js';

// events: aligned [{measure, t}]; chroma: Float32Array (frames x 12) of the whole recording.
// Returns { keys: [{ si, staff, key }], clefs: [] } (si = system index).
export function checkScanWithAudio(pages, systems, measures, items, events, chroma, { fixed = () => false } = {}) {
  const nF = Math.floor(chroma.length / 12);
  // audio chroma of each measure (all its occurrences), unit length
  const A = measures.map(() => new Float64Array(12));
  const ev = events.slice().sort((a, b) => a.t - b.t);
  const durs = ev.slice(1).map((e, i) => e.t - ev[i].t).sort((a, b) => a - b), med = durs.length ? durs[durs.length >> 1] : 2;
  ev.forEach((e, i) => {
    const t1 = i + 1 < ev.length ? ev[i + 1].t : e.t + med;
    const a = A[e.measure]; if (!a) return;
    for (let f = Math.max(0, Math.round(e.t * FPS)); f < Math.min(nF, Math.round(t1 * FPS)); f++) for (let c = 0; c < 12; c++) a[c] += chroma[f * 12 + c];
  });
  for (const a of A) { const n = Math.hypot(...a); if (n > 0) for (let c = 0; c < 12; c++) a[c] /= n; }

  const bySys = new Map(); // si -> its items
  for (const it of items) { if (!bySys.has(it.si)) bySys.set(it.si, []); bySys.get(it.si).push(it); }
  const mOf = new Map(); measures.forEach((m, i) => { if (!mOf.has(m.system)) mOf.set(m.system, []); mOf.get(m.system).push(i); });
  // fit of the notes of systems `sis` (with the header items changed by `change`) to the audio: sum over
  // measures of the cosine between the notes' pitch-class histogram and the measure's chroma
  const fit = (sis, change) => {
    const idx = sis.flatMap(si => mOf.get(si) || []); if (!idx.length) return { f: 0, n: 0 };
    const sub = sis.flatMap(si => (bySys.get(si) || []).map(it => (it.hdr ? change(it) || it : it)));
    const heads = sub.filter(i => i.kind === 'head');
    const sc = scoreFromSymbols(pages, systems, idx.map(i => measures[i]), sub, heads);
    const H = idx.map(() => new Float64Array(12));
    for (const n of sc.notes) {
      const j = sc.measures.findIndex(m => n.onsetQ >= m.startQ - 1e-9 && n.onsetQ < m.startQ + m.durQ - 1e-9);
      if (j >= 0) H[j][((n.pitch % 12) + 12) % 12] += 1;
    }
    let f = 0, n = 0;
    H.forEach((h, j) => {
      const a = A[idx[j]], hn = Math.hypot(...h);
      if (hn === 0 || !a.some(v => v > 0)) return;
      let d = 0; for (let c = 0; c < 12; c++) d += h[c] * a[c];
      f += d / hn; n++;
    });
    return { f, n };
  };
  const headCount = (si, k) => (bySys.get(si) || []).filter(i => i.kind === 'head' && i.staff === k).length;
  const hdrOf = (si, k, kind) => (bySys.get(si) || []).find(i => i.hdr && i.kind === kind && i.staff === k);

  // key signatures, per staff index: runs of consecutive lines with the same key
  const keys = [];
  const nSt = Math.max(0, ...systems.map(s => s.staves.length));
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
    const usable = r => !r.sis.some(si => fixed(si, k, 'key')) && r.sis.reduce((n, si) => n + headCount(si, k), 0) >= 6;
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
  // Clefs are not checked this way: a clef read wrongly moves the notes by a third (treble <-> bass), which in
  // tonal music often lands on other notes of the same chords, and tests on real recordings could not tell
  // right from wrong reliably. The clef's shape in the image is the better evidence; fix the rest by hand.
  return { keys, clefs: [] };
}
