// Score-to-audio alignment: multiscale dynamic time warping on chroma features.

import { FPS, audioChroma, notesChroma, monoResampled, percentile } from './audio.js';
import { performanceFromScore } from './musicxml.js';

const ONSET_WEIGHT = () => globalThis.SF_ONSET_WEIGHT ?? 0.5;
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
function alignFeatures(X, n, Y, m, hold) {
  const pen = STEP_PEN();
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

// Runs the full alignment. Returns playback events [{measure, t}] in audio seconds
// (measure = index into the *score* measures).
export async function alignScoreToAudio(score, audioBuffer, onProgress = () => {}) {
  onProgress('Resampling audio…');
  const samples = await monoResampled(audioBuffer);
  onProgress('Computing audio chroma…');
  const A = await audioChroma(samples, p => onProgress(`Computing audio chroma… ${Math.round(p * 100)}%`));

  // trim leading / trailing silence so the path is not forced through it
  const ref = percentile(A.energy, 0.95);
  let first = 0, last = A.n - 1;
  while (first < A.n - 1 && A.energy[first] < ref * 0.03) first++;
  while (last > first && A.energy[last] < ref * 0.03) last--;

  const perf = performanceFromScore(score);
  // rescale the nominal score timeline to the length of the recording so the warping path is close to diagonal
  const stretch = ((last - first + 1) / FPS) / Math.max(1, perf.duration);
  for (const nt of perf.notes) { nt.t *= stretch; nt.dur *= stretch; }
  for (const ms of perf.measureStarts) ms.t *= stretch;
  for (const f of perf.fermatas) { f.t *= stretch; f.end *= stretch; }
  perf.duration *= stretch;
  const S = notesChroma(perf.notes, perf.duration);
  onProgress('Aligning (DTW)…');
  await new Promise(r => setTimeout(r, 20));
  const Y = { c: A.chroma.subarray(first * 12, (last + 1) * 12), o: A.onset.subarray(first * 12, (last + 1) * 12) };
  const hold = new Float32Array(S.n).fill(STEP_PEN());
  // a fermata on the final bar says nothing about timing (the recording just ends), so skip it
  const lastStart = perf.measureStarts[perf.measureStarts.length - 1].t;
  for (const f of perf.fermatas) {
    if (globalThis.SF_SKIP_FINAL && f.t >= lastStart - 1e-6) continue;
    for (let i = Math.max(0, Math.floor(f.t * FPS)); i < Math.min(S.n, Math.ceil(f.end * FPS) + Math.round(0.5 * FPS)); i++) hold[i] = STEP_PEN() * FERMATA_HOLD();
  }
  const path = alignFeatures({ c: S.chroma, o: S.onset }, S.n, Y, last - first + 1, hold);

  // for each score frame: first audio frame reached on the path (an onset is where a row begins)
  const firstJ = new Float32Array(S.n).fill(-1);
  for (const [i, j] of path) if (firstJ[i] < 0) firstJ[i] = j;
  const toAudio = tScore => {
    const x = Math.min(S.n - 1, Math.max(0, tScore * FPS));
    const i = Math.floor(x), fr = x - i;
    const j = i + 1 < S.n ? firstJ[i] * (1 - fr) + firstJ[i + 1] * fr : firstJ[i];
    return (j + first) / FPS;
  };
  const events = perf.measureStarts.map(ms => ({ measure: ms.measure, t: toAudio(ms.t) }));
  events[0].t = Math.min(events[0].t, (first) / FPS + 0.05);
  return { events, path, audioStart: first / FPS, audioEnd: (last + 1) / FPS };
}
