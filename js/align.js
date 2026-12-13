// Score-to-audio alignment: multiscale dynamic time warping on chroma features.

import { FPS, audioChroma, notesChroma, monoResampled, percentile } from './audio.js';
import { performanceFromScore } from './musicxml.js';

const ONSET_WEIGHT = () => globalThis.SF_ONSET_WEIGHT ?? 0.5;
const STEP_PEN = () => globalThis.SF_STEP_PEN ?? 0.3;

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
// pen: extra cost of a non-diagonal step; favours steady tempo through repetitive passages
function dtw(cost, n, m, band, pen = 0) {
  const lo = new Int32Array(n), hi = new Int32Array(n), off = new Int32Array(n + 1);
  for (let i = 0; i < n; i++) { const [a, b] = band(i); lo[i] = Math.max(0, a); hi[i] = Math.min(m - 1, b); off[i + 1] = off[i] + (hi[i] - lo[i] + 1); }
  const D = new Float32Array(off[n]).fill(Infinity);
  const P = new Uint8Array(off[n]); // 0 diag, 1 up (i-1), 2 left (j-1)
  const at = (i, j) => (j < lo[i] || j > hi[i]) ? -1 : off[i] + j - lo[i];
  for (let i = 0; i < n; i++) {
    for (let j = lo[i]; j <= hi[i]; j++) {
      const c = cost(i, j);
      const idx = off[i] + j - lo[i];
      if (i === 0 && j === 0) { D[idx] = c; continue; }
      let best = Infinity, dir = 0;
      if (i > 0 && j > 0) { const p = at(i - 1, j - 1); if (p >= 0 && D[p] + 2 * c < best) { best = D[p] + 2 * c; dir = 0; } }
      if (i > 0) { const p = at(i - 1, j); if (p >= 0 && D[p] + c + pen < best) { best = D[p] + c + pen; dir = 1; } }
      if (j > 0) { const p = idx - 1; if (j - 1 >= lo[i] && D[p] + c + pen < best) { best = D[p] + c + pen; dir = 2; } }
      D[idx] = best; P[idx] = dir;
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
function alignFeatures(X, n, Y, m) {
  const F = 4;
  const xs = downsample(X.c, n, F), ys = downsample(Y.c, m, F);
  const coarse = dtw(makeCost({ c: xs.f, o: null }, { c: ys.f, o: null }), xs.n, ys.n, () => [0, ys.n - 1], STEP_PEN() * F);
  // band for the fine pass: coarse path cells widened by a radius
  const R = 3;
  const cLo = new Int32Array(xs.n).fill(1e9), cHi = new Int32Array(xs.n).fill(-1);
  for (const [i, j] of coarse) { cLo[i] = Math.min(cLo[i], j); cHi[i] = Math.max(cHi[i], j); }
  return dtw(makeCost(X, Y), n, m, i => {
    const ci = Math.floor(i / F);
    let a = 1e9, b = -1;
    for (let k = Math.max(0, ci - R); k <= Math.min(xs.n - 1, ci + R); k++) { a = Math.min(a, cLo[k]); b = Math.max(b, cHi[k]); }
    return [(a - R) * F, (b + R + 1) * F - 1];
  }, STEP_PEN());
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
  perf.duration *= stretch;
  const S = notesChroma(perf.notes, perf.duration);
  onProgress('Aligning (DTW)…');
  await new Promise(r => setTimeout(r, 20));
  const Y = { c: A.chroma.subarray(first * 12, (last + 1) * 12), o: A.onset.subarray(first * 12, (last + 1) * 12) };
  const path = alignFeatures({ c: S.chroma, o: S.onset }, S.n, Y, last - first + 1);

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
