// Score-to-audio alignment: multiscale dynamic time warping on chroma features.

import { FPS, BAND0, NBANDS, audioChroma, notesChroma, notesPitch, audioPitch, NPITCH, monoResampled, percentile, refineOnsets } from './audio.js';
import { performanceFromScore } from './musicxml.js';

const ONSET_WEIGHT = () => globalThis.SF_ONSET_WEIGHT ?? 0.5;
const STATS = { cells: 0 }; // DTW cells evaluated (for the performance report)
const STEP_PEN = () => globalThis.SF_STEP_PEN ?? 0.3;
const FERMATA_HOLD = () => globalThis.SF_FERMATA_HOLD ?? 0; // fraction of the step penalty kept while a fermata is held
const FERMATA_MAX = () => globalThis.SF_FERMATA_MAX ?? 1;   // seconds of free holding per fermata step run
// Open ends: while the score waits on its first or last frame, audio costs at most this much per frame, so
// talking, tuning, applause or an encore before/after the piece is skipped instead of being matched to bars.
const OPEN_CAP = () => globalThis.SF_OPEN_CAP ?? 0.5;
const GAP_MIN = () => globalThis.SF_GAP_MIN ?? 3;     // seconds of silence that count as a pause (between movements)
const GAP_KEEP = 1;    // seconds of silence kept at each side of a pause (a written rest under a fermata still finds audio)
const SILENT = 0.03;                                   // silence threshold, relative to the loud (95th percentile) level

// cost between score frame i and audio frame j: cosine distance of chroma + Euclidean distance of onset features
function makeCost(X, Y) {
  const w = ONSET_WEIGHT(), wp = globalThis.SF_PITCH_W ?? 0;
  return (i, j) => {
    let dot = 0; for (let k = 0; k < 12; k++) dot += X.c[i * 12 + k] * Y.c[j * 12 + k];
    let c = 1 - dot;
    if (X.p && Y.p && wp) {
      let d = 0; const a = i * NPITCH, b = j * NPITCH; for (let k = 0; k < NPITCH; k++) d += X.p[a + k] * Y.p[b + k];
      c += wp * (1 - d);
    }
    if (X.o && Y.o) {
      let d = 0; for (let k = 0; k < 12; k++) { const v = X.o[i * 12 + k] - Y.o[j * 12 + k]; d += v * v; }
      c += w * Math.sqrt(d) / 2;
    }
    return c;
  };
}

function poolOnsets(o, n, factor) {
  const m = Math.ceil(n / factor), out = new Float32Array(m * 12);
  for (let i = 0; i < m; i++) for (let j = i * factor; j < Math.min(n, (i + 1) * factor); j++) for (let k = 0; k < 12; k++) out[i * 12 + k] = Math.max(out[i * 12 + k], o[j * 12 + k]);
  return out;
}

function downsample(feat, n, factor) {
  const m = Math.ceil(n / factor);
  const out = new Float32Array(m * 12);
  for (let i = 0; i < m; i++) {
    const c = out.subarray(i * 12, i * 12 + 12);
    for (let j = i * factor; j < Math.min(n, (i + 1) * factor); j++) for (let k = 0; k < 12; k++) c[k] += feat[j * 12 + k];
    let s = 0; for (let k = 0; k < 12; k++) s += c[k] * c[k]; s = Math.sqrt(s) || 1;
    for (let k = 0; k < 12; k++) c[k] /= s;
  }
  return { f: out, n: m };
}

// Banded DTW. X: n x 12, Y: m x 12. band(i) -> [lo, hi] column range for row i (inclusive).
// Step weights (diag 2, horiz 1, vert 1) so that paths of every slope cost the same.
// penalty: extra cost of a non-diagonal step; favours steady tempo through repetitive passages.
// holdPenalty (per score row, optional) replaces it for steps where only the audio advances
// (the score holds still): lowered at fermatas, but only for the first `maxFreeHold` columns of a
// hold, so a held chord cannot swallow a long stretch of similar-sounding music.
// Holding the score's first or last frame is free for audio the score does not explain (cost at the cap), but
// audio that sounds like that frame pays the usual step penalty: otherwise an ostinato or a repeated chord could
// be shifted by whole beats for free, the skipped first beat matched to the open start.
const openHold = (c, cap, pen) => globalThis.SF_OPEN_FREE ? 0 : pen * Math.max(0, 1 - c / cap);

function dtw(cost, n, m, band, penalty = 0, holdPenalty = null, maxFreeHold = Infinity, openCap = Infinity) {
  const lo = new Int32Array(n), hi = new Int32Array(n), off = new Int32Array(n + 1);
  for (let i = 0; i < n; i++) { const [a, b] = band(i); lo[i] = Math.max(0, a); hi[i] = Math.min(m - 1, b); off[i + 1] = off[i] + (hi[i] - lo[i] + 1); }
  STATS.cells += off[n];
  const D = new Float32Array(off[n]).fill(Infinity);
  const P = new Uint8Array(off[n]); // 0 diag, 1 up (i-1), 2 left (j-1)
  const run = new Uint16Array(off[n]); // consecutive hold steps ending at each cell
  const at = (i, j) => (j < lo[i] || j > hi[i]) ? -1 : off[i] + j - lo[i];
  for (let i = 0; i < n; i++) {
    for (let j = lo[i]; j <= hi[i]; j++) {
      const c = cost(i, j), pen = penalty, hold = holdPenalty ? holdPenalty[i] : penalty;
      const idx = off[i] + j - lo[i];
      if (i === 0 && j === 0) { D[idx] = c; continue; }
      let best = Infinity, dir = 0;
      if (i > 0 && j > 0) { const p = at(i - 1, j - 1); if (p >= 0 && D[p] + 2 * c < best) { best = D[p] + 2 * c; dir = 0; } }
      let up = -1;
      if (i > 0) { const p = at(i - 1, j); if (p >= 0 && D[p] + c + pen < best) { best = D[p] + c + pen; dir = 1; up = p; } }
      if (j > 0) { const p = idx - 1; if (j - 1 >= lo[i]) { const open = (i === 0 || i === n - 1) && openCap < Infinity, h = open ? openHold(c, openCap, pen) : run[p] < maxFreeHold ? hold : pen, ch = open ? Math.min(c, openCap) : c; if (D[p] + ch + h < best) { best = D[p] + ch + h; dir = 2; } } }
      D[idx] = best; P[idx] = dir; run[idx] = dir === 2 ? Math.min(65535, run[idx - 1] + 1) : dir === 1 ? run[up] : 0; // only a diagonal step ends a hold
    }
  }
  // backtrack from (n-1, m-1)
  const path = [];
  let i = n - 1, j = m - 1;
  if (at(i, j) < 0) throw new Error('Alignment band does not reach the end');
  while (i > 0 || j > 0) {
    path.push([i, j]);
    const d = P[at(i, j)];
    if (d === 0) { i--; j--; } else if (d === 1) i--; else j--;
  }
  path.push([0, 0]);
  return path.reverse();
}

// X, Y: { c: chroma (n*12), o: onset features (n*12) or null }
function alignFeatures(X, n, Y, m, hold, pen = STEP_PEN()) {
  const F = 4;
  const xs = downsample(X.c, n, F), ys = downsample(Y.c, m, F);
  const coarseHold = new Float32Array(xs.n).map((_, i) => { let p = Infinity; for (let k = i * F; k < Math.min(n, i * F + F); k++) p = Math.min(p, hold[k]); return p * F; });
  const coarse = dtw(makeCost({ c: xs.f, o: null }, { c: ys.f, o: null }), xs.n, ys.n, () => [0, ys.n - 1], pen * F, coarseHold, Math.round(FERMATA_MAX() * FPS / F), OPEN_CAP());
  // band for the fine pass: coarse path cells widened by a radius
  const R = 3;
  const cLo = new Int32Array(xs.n).fill(1e9), cHi = new Int32Array(xs.n).fill(-1);
  for (const [i, j] of coarse) { cLo[i] = Math.min(cLo[i], j); cHi[i] = Math.max(cHi[i], j); }
  return dtw(makeCost(X, Y), n, m, i => {
    const ci = Math.floor(i / F);
    let a = 1e9, b = -1;
    for (let k = Math.max(0, ci - R); k <= Math.min(xs.n - 1, ci + R); k++) { a = Math.min(a, cLo[k]); b = Math.max(b, cHi[k]); }
    return [(a - R) * F, (b + R + 1) * F - 1];
  }, pen, hold, Math.round(FERMATA_MAX() * FPS), OPEN_CAP());
}

const REFINE = () => globalThis.SF_REFINE ?? true;
const TWO_PASS = () => globalThis.SF_TWO_PASS ?? true;
const TEMPO_WINDOW = () => globalThis.SF_TEMPO_WINDOW ?? 8; // seconds of smoothing for the tempo curve

// performance timeline re-timed by a monotone function f (seconds -> seconds)
function warpPerformance(perf, f) {
  return {
    notes: perf.notes.map(n => { const a = f(n.t); return { ...n, t: a, dur: Math.max(0.01, f(n.t + n.dur) - a) }; }),
    measureStarts: perf.measureStarts.map(ms => ({ ...ms, t: f(ms.t) })),
    fermatas: perf.fermatas.map(x => ({ t: f(x.t), end: f(x.end) })),
    duration: f(perf.duration),
  };
}

// Notes read from a scan can be wrong (a misread step, clef or accidental, a smudge taken for a note). After a
// first alignment each note has a stretch of audio: a note whose pitch (fundamental, octave or twelfth) is far
// below the loudest semitone of those frames is probably not played, and counts less in the next pass.
function weighNotes(notes, firstJ, keep, A) {
  const nR = firstJ.length, lo = globalThis.SF_CLEAN_LO ?? -2.6, hi = globalThis.SF_CLEAN_HI ?? -1.3, wMin = globalThis.SF_CLEAN_MIN ?? 0.15;
  let nLow = 0;
  for (const nt of notes) {
    if (nt.onset === false) continue;
    const r = Math.min(nR - 1, Math.max(0, Math.round(nt.t * FPS)));
    const j0 = Math.max(0, Math.round(firstJ[r])), len = Math.max(2, Math.min(5, Math.round(nt.dur * FPS)));
    let sum = 0, cnt = 0;
    for (let d = 0; d < len; d++) {
      const j = j0 + d; if (j >= keep.length) break;
      const f = keep[j], B = A.bands.subarray(f * NBANDS, f * NBANDS + NBANDS);
      let mx = 0; for (let b = 0; b < NBANDS; b++) mx = Math.max(mx, B[b]);
      if (mx <= 0) continue;
      let e = 0; for (const iv of [0, 12, 19]) { const b = nt.pitch + iv - BAND0; if (b >= 0 && b < NBANDS) e = Math.max(e, B[b]); }
      sum += Math.log10(Math.max(e, mx * 1e-6) / mx); cnt++;
    }
    if (!cnt) continue;
    const s = sum / cnt;
    nt.w = Math.max(wMin, Math.min(1, (s - lo) / (hi - lo)));
    if (nt.w < 0.5) nLow++;
  }
  STATS.lowNotes = nLow;
}

// per score row: the first audio column reached by the path (where that score moment begins)
function rowStarts(path, n) {
  const r = new Float32Array(n).fill(-1);
  for (const [i, j] of path) if (r[i] < 0) r[i] = j;
  // the score's first frame: where the path leaves it (audio before that was skipped as not part of the piece)
  for (const [i, j] of path) if (i === 0) r[0] = j; else break;
  return r;
}

function interp(arr, x) {
  x = Math.min(arr.length - 1, Math.max(0, x));
  const i = Math.floor(x), fr = x - i;
  return i + 1 < arr.length ? arr[i] * (1 - fr) + arr[i + 1] * fr : arr[i];
}

// centred moving average over +-W, then made strictly increasing
function smoothMonotone(a, W) {
  const n = a.length, pre = new Float64Array(n + 1), out = new Float32Array(n);
  for (let i = 0; i < n; i++) pre[i + 1] = pre[i] + a[i];
  // symmetric window that shrinks towards the ends, so a steady tempo is reproduced exactly
  for (let i = 0; i < n; i++) { const w = Math.min(W, i, n - 1 - i); out[i] = (pre[i + w + 1] - pre[i - w]) / (2 * w + 1); }
  for (let i = 1; i < n; i++) out[i] = Math.max(out[i], out[i - 1] + 1e-3);
  return out;
}

// longest stretch of the score (nominal seconds) with no note sounding, x2.5 when a fermata lies on it
function longestRest(perf) {
  const iv = perf.notes.map(nt => [nt.t, nt.t + nt.dur]).sort((a, b) => a[0] - b[0]);
  let best = 0, end = iv.length ? iv[0][1] : 0;
  for (const [a, b] of iv) {
    if (a > end) {
      const ferm = perf.fermatas.some(f => f.end >= end - 1e-3 && f.t <= a + 1e-3);
      best = Math.max(best, (a - end) * (ferm ? 2.5 : 1));
    }
    end = Math.max(end, b);
  }
  return best;
}

function holdPenalties(perf, n, pen) {
  const hold = new Float32Array(n).fill(pen);
  const lastStart = perf.measureStarts[perf.measureStarts.length - 1].t;
  for (const f of perf.fermatas) {
    if (globalThis.SF_SKIP_FINAL && f.t >= lastStart - 1e-6) continue;
    for (let i = Math.max(0, Math.floor(f.t * FPS)); i < Math.min(n, Math.ceil(f.end * FPS) + Math.round(0.5 * FPS)); i++) hold[i] = pen * FERMATA_HOLD();
  }
  return hold;
}

// Runs the full alignment. Returns playback events [{measure, t}] in audio seconds
// (measure = index into the *score* measures).
// range: { start, end } in seconds limits the audio that is aligned (the rest is ignored).
export async function alignScoreToAudio(score, audioBuffer, onProgress = () => {}, range = {}) {
  const T = { t0: performance.now() }, lap = k => { T[k] = Math.round(performance.now() - T.t0); T.t0 = performance.now(); };
  STATS.cells = 0;
  onProgress('Resampling audio…');
  const samples = await monoResampled(audioBuffer);
  lap('resampleMs');
  onProgress('Computing audio chroma…');
  const A = await audioChroma(samples, p => onProgress(`Computing audio chroma… ${Math.round(p * 100)}%`));

  // the part of the recording to align, without leading / trailing silence
  const r0 = Math.max(0, Math.round((range.start || 0) * FPS)), r1 = Math.min(A.n - 1, Math.floor((range.end ?? Infinity) * FPS));
  const ref = percentile(A.energy.subarray(r0, r1 + 1), 0.95);
  const silent = f => A.energy[f] < ref * SILENT;
  let first = r0, last = r1;
  while (first < r1 && silent(first)) first++;
  while (last > first && silent(last)) last--;
  // pauses (between movements, before an encore): silence the score cannot explain is cut out of the audio that is
  // aligned, so no measure is stretched across it. Silence the score's own rests could fill is kept: the longest
  // written rest (no note sounding), at the recording's average tempo and longer under a fermata.
  const perf = performanceFromScore(score);
  const restMax = longestRest(perf) * ((last - first + 1) / FPS) / Math.max(1, perf.duration);
  const keepEach = Math.max(GAP_KEEP, restMax / 2 + 0.5);
  const keep = [], gaps = [], minGap = Math.round(Math.max(GAP_MIN(), 2 * keepEach + 1) * FPS), kf = Math.round(keepEach * FPS);
  for (let f = first; f <= last;) {
    if (!silent(f)) { keep.push(f++); continue; }
    let g = f; while (g <= last && silent(g)) g++;
    if (g - f >= minGap) { for (let x = f; x < f + kf; x++) keep.push(x); for (let x = g - kf; x < g; x++) keep.push(x); gaps.push([f, g]); }
    else for (let x = f; x < g; x++) keep.push(x);
    f = g;
  }

  lap('audioFeaturesMs');
  // rescale the nominal score timeline to the length of the recording so the warping path is close to diagonal
  const m = keep.length;
  const stretch = (m / FPS) / Math.max(1, perf.duration);
  let cur = warpPerformance(perf, t => t * stretch);
  const gather = src => { const out = new Float32Array(m * 12); keep.forEach((f, c) => out.set(src.subarray(f * 12, f * 12 + 12), c * 12)); return out; };
  const Y = { c: gather(A.chroma), o: gather(A.onset) };
  if (globalThis.SF_PITCH_W) { const AP = audioPitch(A.bands, A.energy, A.n); Y.p = new Float32Array(m * NPITCH); keep.forEach((f, c) => Y.p.set(AP.subarray(f * NPITCH, f * NPITCH + NPITCH), c * NPITCH)); }
  lap('scoreFeaturesMs');
  onProgress('Aligning (DTW)…');
  await new Promise(r => setTimeout(r, 20));

  // Pass 1 (loose tempo prior) only estimates the performer's local tempo. The score is re-timed by
  // that smoothed tempo curve, so that pass 2's tempo-steadiness penalty is relative to the actual
  // performance tempo rather than the written one (long accelerandi, slow sections, recitatives).
  let pass = 0, path, S, X;
  for (const pen of TWO_PASS() ? [STEP_PEN() * 0.3, STEP_PEN()] : [STEP_PEN()]) {
    if (pass++ > 0) {
      const firstJ = rowStarts(path, S.n);
      const W = Math.round(TEMPO_WINDOW() * FPS);
      const sm = smoothMonotone(firstJ, W);
      if (globalThis.SF_CLEAN) weighNotes(cur.notes, firstJ, keep, A);
      cur = warpPerformance(cur, t => interp(sm, t * FPS) / FPS);
    }
    S = notesChroma(cur.notes, cur.duration);
    X = { c: S.chroma, o: S.onset, p: globalThis.SF_PITCH_W ? notesPitch(cur.notes, cur.duration) : null };
    path = alignFeatures(X, S.n, Y, m, holdPenalties(cur, S.n, pen), pen);
  }
  lap('dtwMs');

  const firstJ = rowStarts(path, S.n);
  const toAudio = tScore => interp(keep, interp(firstJ, tScore * FPS)) / FPS;
  const events = cur.measureStarts.map(ms => ({ measure: ms.measure, t: toAudio(ms.t) }));
  // pitches that start exactly on each bar line (in the current score timeline)
  const starts = new Map();
  for (const nt of cur.notes) { if (nt.onset === false) continue; const k = Math.round(nt.t * 1000); (starts.get(k) || starts.set(k, []).get(k)).push(nt.pitch); }
  // a measure that starts with a note cannot start in a pause: it starts where the sound comes back
  events.forEach((ev, i) => {
    if (!starts.get(Math.round(cur.measureStarts[i].t * 1000))) return;
    const g = gaps.find(([a, b]) => ev.t * FPS >= a - 1 && ev.t * FPS < b);
    if (g) ev.t = g[1] / FPS;
  });
  if (REFINE()) {
    onProgress('Refining onsets…');
    const r = refineOnsets(samples, events.map((ev, i) => ({ t: ev.t, pitches: starts.get(Math.round(cur.measureStarts[i].t * 1000)) })));
    for (let i = 0; i < events.length; i++) if (!Number.isNaN(r[i])) events[i].t = r[i];
    for (let i = 1; i < events.length; i++) events[i].t = Math.max(events[i].t, events[i - 1].t + 0.01);
    lap('refineMs');
  }
  // the piece starts where the score's first frame is left (later than `first` if something precedes it)
  const startF = keep[Math.min(m - 1, firstJ[0])];
  if (startF <= first + 2) events[0].t = Math.min(events[0].t, first / FPS + 0.05);

  // where the music stops: from the last onset in the score on, while that chord still sounds (not into applause or an encore)
  let lastRow = 0; for (const nt of cur.notes) lastRow = Math.max(lastRow, Math.floor(nt.t * FPS));
  lastRow = Math.min(S.n - 1, lastRow);
  let ec = Math.round(firstJ[lastRow]);
  const maxHold = ec + 15 * FPS;
  while (ec + 1 < m && ec < maxHold && keep[ec + 1] === keep[ec] + 1 && !silent(keep[ec + 1])) {
    let dot = 0; for (let k = 0; k < 12; k++) dot += S.chroma[lastRow * 12 + k] * Y.c[(ec + 1) * 12 + k];
    if (dot < 0.6) break; ec++;
  }
  const musicEnd = Math.max(events[events.length - 1].t + 0.2, (keep[Math.min(m - 1, ec)] + 1) / FPS);
  events[events.length - 1].end = musicEnd;
  // a measure that is finished before a pause stops at the pause: the cursor waits at its barline
  for (const [gs, ge] of gaps) {
    const a = gs / FPS, b = ge / FPS;
    const k = events.findIndex((e, i) => e.t < a && (i + 1 === events.length || events[i + 1].t > a));
    if (k < 0 || k + 1 >= events.length) continue;
    const pre = a - events[k].t, post = Math.max(0, events[k + 1].t - b);
    if (pre / (pre + post + 1e-9) >= 0.6) events[k].end = Math.min(a + 0.1, events[k + 1].t);
  }
  delete T.t0;
  const timings = { ...T, passes: pass, scoreFrames: S.n, audioFrames: m, dtwCells: STATS.cells, lowNotes: STATS.lowNotes, fullMatrixCells: S.n * m, pauses: gaps.length };
  return { events, path, timings, audioStart: startF / FPS, audioEnd: (last + 1) / FPS, musicEnd, pauses: gaps.map(([a, b]) => [a / FPS, b / FPS]), chroma: A.chroma, bands: A.bands };
}
