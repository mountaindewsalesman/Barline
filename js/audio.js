// Audio decoding, waveform overview and chroma feature extraction.

export const FEATURE_SR = 22050;
export const FEATURE_HOP = 1024;               // ~21.5 frames per second
export const FPS = FEATURE_SR / FEATURE_HOP;
const NFFT = 4096;
const COMPRESS = 20; // log compression of per-frame normalised chroma energy

// Decodes an audio file, or the audio track of a video (MP4, MOV, MKV, WebM…). mediabunny reads only
// the audio packets from the file, so a large video never has to be loaded into memory whole; if it
// cannot handle the file (format, or no WebCodecs audio decoder in this browser) fall back to the
// browser's own decodeAudioData.
export async function decodeAudioFile(file, onProgress = () => {}) {
  try {
    const buf = await decodeWithMediabunny(file, onProgress);
    if (buf) return buf;
  } catch (err) { console.warn('mediabunny could not decode', file.name, err); }
  const ctx = new (window.AudioContext || window.webkitAudioContext)();
  try { return await ctx.decodeAudioData(await file.arrayBuffer()); } finally { ctx.close(); }
}

async function decodeWithMediabunny(file, onProgress) {
  const { Input, BlobSource, ALL_FORMATS, AudioBufferSink } = await import('../vendor/mediabunny/mediabunny.min.mjs');
  const input = new Input({ source: new BlobSource(file), formats: ALL_FORMATS });
  const track = await input.getPrimaryAudioTrack();
  if (!track) throw new Error('no audio track in ' + file.name);
  if (!(await track.canDecode())) return null;
  const duration = await track.computeDuration();
  const sr = track.sampleRate, nch = Math.min(2, track.numberOfChannels);
  const total = Math.ceil(duration * sr) + 1;
  const chans = Array.from({ length: nch }, () => new Float32Array(total));
  let k = 0;
  for await (const { buffer, timestamp } of new AudioBufferSink(track).buffers()) {
    // place by timestamp so the audio keeps its position relative to the start of the file
    const at = Math.round(Math.max(0, timestamp) * sr);
    for (let c = 0; c < nch; c++) {
      const src = buffer.getChannelData(Math.min(c, buffer.numberOfChannels - 1));
      const n = Math.min(src.length, total - at); if (n > 0) chans[c].set(src.subarray(0, n), at);
    }
    if (++k % 200 === 0) onProgress(Math.min(1, timestamp / duration));
  }
  const out = new AudioBuffer({ length: total, numberOfChannels: nch, sampleRate: sr });
  chans.forEach((d, c) => out.copyToChannel(d, c));
  return out;
}

export async function monoResampled(audioBuffer, sr = FEATURE_SR) {
  const len = Math.ceil(audioBuffer.duration * sr);
  const off = new OfflineAudioContext(1, len, sr);
  const src = off.createBufferSource();
  src.buffer = audioBuffer; src.connect(off.destination); src.start();
  const out = await off.startRendering();
  return out.getChannelData(0);
}

// min/max peaks for drawing the waveform: `perSec` buckets per second
export function waveformPeaks(audioBuffer, perSec = 100) {
  const ch = audioBuffer.getChannelData(0);
  const ch2 = audioBuffer.numberOfChannels > 1 ? audioBuffer.getChannelData(1) : null;
  const step = Math.max(1, Math.floor(audioBuffer.sampleRate / perSec));
  const n = Math.ceil(ch.length / step);
  const peaks = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    let m = 0; const e = Math.min(ch.length, (i + 1) * step);
    for (let j = i * step; j < e; j++) { const v = Math.abs(ch2 ? (ch[j] + ch2[j]) / 2 : ch[j]); if (v > m) m = v; }
    peaks[i] = m;
  }
  return { peaks, perSec };
}

// iterative radix-2 complex FFT, in place
function fft(re, im) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) { [re[i], re[j]] = [re[j], re[i]]; [im[i], im[j]] = [im[j], im[i]]; }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = -2 * Math.PI / len, wr = Math.cos(ang), wi = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let cr = 1, ci = 0;
      for (let k = 0; k < len / 2; k++) {
        const a = i + k, b = a + len / 2;
        const tr = re[b] * cr - im[b] * ci, ti = re[b] * ci + im[b] * cr;
        re[b] = re[a] - tr; im[b] = im[a] - ti; re[a] += tr; im[a] += ti;
        const t = cr * wr - ci * wi; ci = cr * wi + ci * wr; cr = t;
      }
    }
  }
}

// Returns { chroma: Float32Array(nFrames*12) L2-normalised, energy: Float32Array(nFrames), n }
// Frame f is centred on sample f * FEATURE_HOP, i.e. on time f / FPS.
export async function audioChroma(samples, onProgress = () => {}) {
  const n = Math.max(1, Math.floor(samples.length / FEATURE_HOP) + 1);
  const win = new Float32Array(NFFT);
  for (let i = 0; i < NFFT; i++) win[i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / NFFT);
  // bin -> pitch class with a semitone-wide triangular weighting
  const binPc = [], binW = [];
  for (let k = 1; k < NFFT / 2; k++) {
    const f = k * FEATURE_SR / NFFT;
    if (f < 80 || f > 5000) { binPc.push(-1); binW.push(0); continue; }
    const p = 69 + 12 * Math.log2(f / 440);
    const r = Math.round(p);
    binPc.push(((r % 12) + 12) % 12); binW.push(1 - Math.abs(p - r));
  }
  // bin -> semitone band (for onset detection)
  const binBand = [];
  for (let k = 1; k < NFFT / 2; k++) {
    const f = k * FEATURE_SR / NFFT;
    const p = Math.round(69 + 12 * Math.log2(Math.max(f, 1) / 440));
    binBand.push(f < 60 || f > 8000 ? -1 : p - BAND0);
  }
  const bands = new Float32Array(n * NBANDS);
  const chroma = new Float32Array(n * 12);
  const energy = new Float32Array(n);
  const re = new Float32Array(NFFT), im = new Float32Array(NFFT);
  for (let f = 0; f < n; f++) {
    const off = f * FEATURE_HOP - NFFT / 2;
    let e = 0;
    for (let i = 0; i < NFFT; i++) { const v = samples[off + i] || 0; re[i] = v * win[i]; im[i] = 0; e += v * v; }
    energy[f] = Math.sqrt(e / NFFT);
    fft(re, im);
    const c = chroma.subarray(f * 12, f * 12 + 12);
    for (let k = 1; k < NFFT / 2; k++) {
      const pc = binPc[k - 1]; if (pc < 0) continue;
      const mag = Math.hypot(re[k], im[k]);
      c[pc] += binW[k - 1] * mag * mag;
      const b = binBand[k - 1]; if (b >= 0 && b < NBANDS) bands[f * NBANDS + b] += mag * mag;
    }
    if (f % 500 === 0) { onProgress(f / n); await new Promise(r => setTimeout(r)); }
  }
  // log compression + normalisation; quiet frames become a neutral vector
  const ref = percentile(energy, 0.95) || 1;
  for (let f = 0; f < n; f++) {
    const c = chroma.subarray(f * 12, f * 12 + 12);
    if (energy[f] < ref * 0.01) { c.fill(1 / Math.sqrt(12)); continue; }
    let mx = 0; for (let k = 0; k < 12; k++) mx = Math.max(mx, c[k]);
    let s = 0; for (let k = 0; k < 12; k++) { c[k] = Math.log1p(COMPRESS * c[k] / mx); s += c[k] * c[k]; }
    s = Math.sqrt(s) || 1; for (let k = 0; k < 12; k++) c[k] /= s;
  }
  return { chroma, energy, n, onset: audioOnsets(bands, n), bands };
}

export const BAND0 = 24, NBANDS = 96; // bands: semitones from MIDI 24 (C1), energy per frame
const DECAY = Array.from({ length: 10 }, (_, k) => Math.sqrt(1 - k / 10));

// Decaying locally-normalised onset features per pitch class (in the spirit of DLNCO, Ewert/Müller 2009).
function audioOnsets(bands, n) {
  const ref = percentile(bands.filter((_, i) => i % 7 === 0), 0.99) || 1;
  const raw = new Float32Array(n * 12);
  for (let f = 1; f < n; f++) {
    for (let b = 0; b < NBANDS; b++) {
      const d = Math.log1p(1000 * bands[f * NBANDS + b] / ref) - Math.log1p(1000 * bands[(f - 1) * NBANDS + b] / ref);
      if (d > 0) raw[f * 12 + (b + BAND0) % 12] += d;
    }
  }
  return decayNormalise(raw, n);
}

function decayNormalise(raw, n) {
  // local normalisation by the max onset strength within +-1.5 s
  const norm = new Float32Array(n);
  for (let f = 0; f < n; f++) { let s = 0; for (let k = 0; k < 12; k++) s += raw[f * 12 + k] ** 2; norm[f] = Math.sqrt(s); }
  const W = Math.round(1.5 * FPS), local = new Float32Array(n);
  for (let f = 0; f < n; f++) { let m = 0; for (let g = Math.max(0, f - W); g <= Math.min(n - 1, f + W); g++) m = Math.max(m, norm[g]); local[f] = m; }
  const out = new Float32Array(n * 12);
  for (let f = 0; f < n; f++) {
    const sc = local[f] > 1e-6 ? 1 / local[f] : 0;
    for (let k = 0; k < 12; k++) {
      const v = raw[f * 12 + k] * sc; if (!v) continue;
      for (let d = 0; d < DECAY.length && f + d < n; d++) out[(f + d) * 12 + k] += v * DECAY[d];
    }
  }
  return out;
}

// The frames each note sounds in, with its amplitude: an attack that decays to a sustained level, then (with
// SF_PEDAL > 0) a tail of that many seconds' decay after the written end, as a held pedal leaves notes ringing.
function forNoteFrames(notes, n, fn) {
  const tau = globalThis.SF_PEDAL ?? 0, tailW = globalThis.SF_PEDAL_W ?? 0.5;
  for (const nt of notes) {
    const a = Math.floor(nt.t * FPS), b = Math.max(a + 1, Math.ceil((nt.t + nt.dur) * FPS));
    const w = nt.w ?? 1; // weight: below 1 for notes the recording does not seem to play (misread from a scan)
    const amp = f => { const age = (f - a) / FPS; return w * (nt.onset === false ? 0.6 * Math.exp(-age) : Math.exp(-age * 1.2) * 0.7 + 0.3); };
    for (let f = a; f < b && f < n; f++) fn(f, nt.pitch, amp(f));
    if (tau > 0) { const end = amp(b - 1) * tailW, tl = Math.ceil(3 * tau * FPS); for (let f = b; f < b + tl && f < n; f++) fn(f, nt.pitch, end * Math.exp(-(f - b) / FPS / tau)); }
  }
}

// Pitch-resolved features (one value per semitone, MIDI PITCH0..PITCH0+NPITCH-1): unlike chroma they keep the
// register, which tells dense chromatic textures apart. Score side: notes with their harmonics; audio side: the
// semitone spectrum. Both log-compressed per frame and L2-normalised.
export const PITCH0 = 33, NPITCH = 72; // A1 .. G#7
export function notesPitch(notes, duration) {
  const n = Math.max(1, Math.ceil(duration * FPS) + 1), P = new Float32Array(n * NPITCH);
  const harmonics = [[0, 1], [12, 0.5], [19, 0.33], [24, 0.25], [28, 0.2], [31, 0.15]];
  forNoteFrames(notes, n, (f, pitch, amp) => { for (const [iv, w] of harmonics) { const k = pitch + iv - PITCH0; if (k >= 0 && k < NPITCH) P[f * NPITCH + k] += amp * w; } });
  return normPitch(P, n, null);
}
export function audioPitch(bands, energy, n) {
  const P = new Float32Array(n * NPITCH);
  for (let f = 0; f < n; f++) for (let k = 0; k < NPITCH; k++) P[f * NPITCH + k] = bands[f * NBANDS + PITCH0 + k - BAND0];
  return normPitch(P, n, energy);
}
function normPitch(P, n, energy) {
  const ref = energy ? percentile(energy, 0.95) || 1 : 0, C = globalThis.SF_PITCH_COMP ?? 50;
  for (let f = 0; f < n; f++) {
    const c = P.subarray(f * NPITCH, f * NPITCH + NPITCH);
    let mx = 0; for (let k = 0; k < NPITCH; k++) mx = Math.max(mx, c[k]);
    if ((energy && energy[f] < ref * 0.01) || mx < 1e-9) { c.fill(1 / Math.sqrt(NPITCH)); continue; }
    let s = 0; for (let k = 0; k < NPITCH; k++) { c[k] = Math.log1p(C * c[k] / mx); s += c[k] * c[k]; }
    s = Math.sqrt(s) || 1; for (let k = 0; k < NPITCH; k++) c[k] /= s;
  }
  return P;
}

// weight of an accented attack in the score's onset features: in repeated chords and ostinati the accents are
// often the only thing that tells one beat from the next
const ACCENT = () => globalThis.SF_ACCENT ?? 2.5;

// Synthetic chroma from symbolic notes: [{t, dur, pitch, onset}] in seconds
export function notesChroma(notes, duration) {
  const n = Math.max(1, Math.ceil(duration * FPS) + 1);
  const chroma = new Float32Array(n * 12);
  const harmonics = [[0, 1], [12, 0.5], [19, 0.33], [24, 0.25], [28, 0.2]];
  forNoteFrames(notes, n, (f, pitch, amp) => { for (const [iv, w] of harmonics) chroma[f * 12 + (pitch + iv) % 12] += amp * w; });
  for (let f = 0; f < n; f++) {
    const c = chroma.subarray(f * 12, f * 12 + 12);
    let s = 0; for (let k = 0; k < 12; k++) s += c[k];
    if (s < 1e-6) { c.fill(1 / Math.sqrt(12)); continue; }
    let mx = 0; for (let k = 0; k < 12; k++) mx = Math.max(mx, c[k]);
    let q = 0; for (let k = 0; k < 12; k++) { c[k] = Math.log1p(COMPRESS * (c[k] / mx) ** 2); q += c[k] * c[k]; }
    q = Math.sqrt(q); for (let k = 0; k < 12; k++) c[k] /= q;
  }
  // onset impulses for the score side
  const raw = new Float32Array(n * 12);
  for (const nt of notes) {
    if (nt.onset === false) continue;
    const f = Math.round(nt.t * FPS); if (f >= n) continue;
    raw[f * 12 + nt.pitch % 12] += (nt.w ?? 1) * (nt.acc ? ACCENT() : 1);
  }
  for (let i = 0; i < raw.length; i++) raw[i] = Math.sqrt(raw[i]);
  return { chroma, n, onset: decayNormalise(raw, n) };
}

export function percentile(arr, p) {
  const s = Float32Array.from(arr).sort();
  return s[Math.min(s.length - 1, Math.floor(p * s.length))];
}

// Onset refinement. Chroma frames (46 ms hop, 186 ms window) cannot place an attack precisely, and with
// reverb, pedal or soft entries the frames only "look like" the new chord once the old sound has faded,
// so DTW times land late. For each event we look near its DTW time at a fine hop for an attack in the
// pitches the score says begin there, and move the event onto it when the attack is clear.
// events: [{t, pitches:[midi]}] (seconds); returns refined times (NaN = keep the DTW time).
const R_NFFT = 2048, R_HOP = 256;
export function refineOnsets(samples, events, { radius = 0.2, sigma = 0.1, minContrast = 2 } = {}) {
  const sr = FEATURE_SR, win = new Float32Array(R_NFFT);
  for (let i = 0; i < R_NFFT; i++) win[i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / R_NFFT);
  const re = new Float32Array(R_NFFT), im = new Float32Array(R_NFFT);
  const out = new Float64Array(events.length).fill(NaN);
  for (let e = 0; e < events.length; e++) {
    const { t, pitches } = events[e];
    if (!pitches || !pitches.length) continue;
    // FFT bins belonging to each target pitch: fundamental, octave and twelfth, +-0.5 semitone
    const bins = [];
    for (const p of new Set(pitches)) for (const h of [0, 12, 19]) {
      const f0 = 440 * 2 ** ((p + h - 69) / 12);
      const lo = Math.max(1, Math.floor(f0 * 2 ** (-0.5 / 12) * R_NFFT / sr)), hi = Math.ceil(f0 * 2 ** (0.5 / 12) * R_NFFT / sr);
      if (hi < R_NFFT / 2) bins.push([lo, hi]);
    }
    if (!bins.length) continue;
    const f0 = Math.floor((t - radius) * sr / R_HOP) - 1, f1 = Math.ceil((t + radius) * sr / R_HOP);
    const band = [];
    for (let f = f0; f <= f1; f++) {
      const off = f * R_HOP - R_NFFT / 2;
      for (let i = 0; i < R_NFFT; i++) { re[i] = (samples[off + i] || 0) * win[i]; im[i] = 0; }
      fft(re, im);
      band.push(bins.map(([lo, hi]) => { let s = 0; for (let k = lo; k <= hi; k++) s += re[k] * re[k] + im[k] * im[k]; return s; }));
    }
    let ref = 0; for (const b of band) for (const v of b) ref = Math.max(ref, v);
    if (!ref) continue;
    const nov = [];
    for (let i = 1; i < band.length; i++) {
      let d = 0; for (let k = 0; k < bins.length; k++) d += Math.max(0, Math.log1p(1000 * band[i][k] / ref) - Math.log1p(1000 * band[i - 1][k] / ref));
      nov.push(d);
    }
    // frame i of nov is centred at (f0 + 1 + i) * R_HOP; prefer peaks near the DTW estimate
    let best = -1, bestScore = 0;
    for (let i = 0; i < nov.length; i++) {
      const ti = (f0 + 1 + i) * R_HOP / sr, sc = nov[i] * Math.exp(-((ti - t) ** 2) / (2 * sigma * sigma));
      if (sc > bestScore) { bestScore = sc; best = i; }
    }
    const sorted = [...nov].sort((a, b) => a - b), med = sorted[sorted.length >> 1] || 1e-9;
    if (best >= 0 && nov[best] > minContrast * med) out[e] = (f0 + 1 + best) * R_HOP / sr;
  }
  return out;
}
