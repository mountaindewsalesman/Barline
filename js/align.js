// Score-to-audio alignment: multiscale dynamic time warping on chroma features.

import { FPS, audioChroma, notesChroma, monoResampled, percentile, refineOnsets } from './audio.js';
import { performanceFromScore } from './musicxml.js';

const ONSET_WEIGHT = () => globalThis.SF_ONSET_WEIGHT ?? 0.5;
const STATS = { cells: 0 }; // DTW cells evaluated (for the performance report)
const STEP_PEN = () => globalThis.SF_STEP_PEN ?? 0.3;
const FERMATA_HOLD = () => globalThis.SF_FERMATA_HOLD ?? 0; // fraction of the step penalty kept while a fermata is held
const FERMATA_MAX = () => globalThis.SF_FERMATA_MAX ?? 1;   // seconds of free holding per fermata step run

// cost between score frame i and audio frame j: cosine distance of chroma + Euclidean distance of onset features
function makeCost(X, Y) {
  const w = ONSET_WEIGHT();
  return (i, j) => {
    let dot = 0; for (let k = 0; k < 12; k++) dot += X.c[i * 12 + k] * Y.c[j * 12 + k];
    let c = 1 - dot;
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
function dtw(cost, n, m, band, penalty = 0, holdPenalty = null, maxFreeHold = Infinity) {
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
      if (j > 0) { const p = idx - 1; if (j - 1 >= lo[i]) { const h = run[p] < maxFreeHold ? hold : pen; if (D[p] + c + h < best) { best = D[p] + c + h; dir = 2; } } }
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
  const coarse = dtw(makeCost({ c: xs.f, o: null }, { c: ys.f, o: null }), xs.n, ys.n, () => [0, ys.n - 1], pen * F, coarseHold, Math.round(FERMATA_MAX() * FPS / F));
  // band for the fine pass: coarse path cells widened by a radius
  const R = 3;
  const cLo = new Int32Array(xs.n).fill(1e9), cHi = new Int32Array(xs.n).fill(-1);
  for (const [i, j] of coarse) { cLo[i] = Math.min(cLo[i], j); cHi[i] = Math.max(cHi[i], j); }
  return dtw(makeCost(X, Y), n, m, i => {
    const ci = Math.floor(i / F);
    let a = 1e9, b = -1;
    for (let k = Math.max(0, ci - R); k <= Math.min(xs.n - 1, ci + R); k++) { a = Math.min(a, cLo[k]); b = Math.max(b, cHi[k]); }
    return [(a - R) * F, (b + R + 1) * F - 1];
  }, pen, hold, Math.round(FERMATA_MAX() * FPS));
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

// per score row: the first audio column reached by the path (where that score moment begins)
function rowStarts(path, n) {
  const r = new Float32Array(n).fill(-1);
  for (const [i, j] of path) if (r[i] < 0) r[i] = j;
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
export async function alignScoreToAudio(score, audioBuffer, onProgress = () => {}) {
  const T = { t0: performance.now() }, lap = k => { T[k] = Math.round(performance.now() - T.t0); T.t0 = performance.now(); };
  STATS.cells = 0;
  onProgress('Resampling audio…');
  const samples = await monoResampled(audioBuffer);
  lap('resampleMs');
  onProgress('Computing audio chroma…');
  const A = await audioChroma(samples, p => onProgress(`Computing audio chroma… ${Math.round(p * 100)}%`));

  // trim leading / trailing silence so the path is not forced through it
  const ref = percentile(A.energy, 0.95);
  let first = 0, last = A.n - 1;
  while (first < A.n - 1 && A.energy[first] < ref * 0.03) first++;
  while (last > first && A.energy[last] < ref * 0.03) last--;

  lap('audioFeaturesMs');
  const perf = performanceFromScore(score);
  // rescale the nominal score timeline to the length of the recording so the warping path is close to diagonal
  const m = last - first + 1;
  const stretch = (m / FPS) / Math.max(1, perf.duration);
  let cur = warpPerformance(perf, t => t * stretch);
  const Y = { c: A.chroma.subarray(first * 12, (last + 1) * 12), o: A.onset.subarray(first * 12, (last + 1) * 12) };
  lap('scoreFeaturesMs');
  onProgress('Aligning (DTW)…');
  await new Promise(r => setTimeout(r, 20));

  // Pass 1 (loose tempo prior) only estimates the performer's local tempo. The score is re-timed by
  // that smoothed tempo curve, so that pass 2's tempo-steadiness penalty is relative to the actual
  // performance tempo rather than the written one (long accelerandi, slow sections, recitatives).
  let pass = 0, path, S;
  for (const pen of TWO_PASS() ? [STEP_PEN() * 0.3, STEP_PEN()] : [STEP_PEN()]) {
    if (pass++ > 0) {
      const firstJ = rowStarts(path, S.n);
      const W = Math.round(TEMPO_WINDOW() * FPS);
      const sm = smoothMonotone(firstJ, W);
      cur = warpPerformance(cur, t => interp(sm, t * FPS) / FPS);
    }
    S = notesChroma(cur.notes, cur.duration);
    path = alignFeatures({ c: S.chroma, o: S.onset }, S.n, Y, m, holdPenalties(cur, S.n, pen), pen);
  }
  lap('dtwMs');

  const firstJ = rowStarts(path, S.n);
  const toAudio = tScore => (interp(firstJ, tScore * FPS) + first) / FPS;
  const events = cur.measureStarts.map(ms => ({ measure: ms.measure, t: toAudio(ms.t) }));
  if (REFINE()) {
    onProgress('Refining onsets…');
    // pitches that start exactly on each bar line (in the current score timeline)
    const starts = new Map();
    for (const nt of cur.notes) { if (nt.onset === false) continue; const k = Math.round(nt.t * 1000); (starts.get(k) || starts.set(k, []).get(k)).push(nt.pitch); }
    const r = refineOnsets(samples, events.map((ev, i) => ({ t: ev.t, pitches: starts.get(Math.round(cur.measureStarts[i].t * 1000)) })));
    for (let i = 0; i < events.length; i++) if (!Number.isNaN(r[i])) events[i].t = r[i];
    for (let i = 1; i < events.length; i++) events[i].t = Math.max(events[i].t, events[i - 1].t + 0.01);
    lap('refineMs');
  }
  events[0].t = Math.min(events[0].t, (first) / FPS + 0.05);
  delete T.t0;
  const timings = { ...T, passes: pass, scoreFrames: S.n, audioFrames: last - first + 1, dtwCells: STATS.cells, fullMatrixCells: S.n * (last - first + 1) };
  return { events, path, timings, audioStart: first / FPS, audioEnd: (last + 1) / FPS };
}
