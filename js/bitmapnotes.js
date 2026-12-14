// Reading notes from scanned scores (page images). layout.js has found the staves, systems and
// measures; this module finds the symbols the aligner needs in the image itself:
//   - noteheads: filled (quarter and shorter) and hollow (half, whole), each with its staff step,
//   - the clef at the start of every staff, and the key signature after it.
// The symbols go to pdfnotes.js's scoreFromSymbols, the same path as notes read from a PDF's music
// font, which turns them into pitches (clef + key + step) and onsets (position in the measure).
// Classic image processing, no trained model: staff lines are removed, filled heads are the small solid
// cores a beam, stem or letter does not have, hollow heads are the small enclosed holes a ring of ink
// of notehead size surrounds. Each head needs a stem (except whole notes).

import { binarize } from './layout.js';
import { scoreFromSymbols } from './pdfnotes.js';
import { clefAt, crop } from './clefnet.js';
import { keyAt } from './keynet.js';

const DEBUG = () => globalThis.SF_BMP_DEBUG;

// Entry point: pages (with canvas), layout systems and measures -> rough score, or null when too few notes.
export function scoreFromBitmap(pages, systems, measures, items = bitmapSymbols(pages, systems), opts = {}) {
  const heads = items.filter(i => i.kind === 'head');
  if (heads.length < 8) return null;
  const sc = scoreFromSymbols(pages, systems, measures, items, heads, { bitmap: true, heads: heads.length }, opts);
  if (sc) sc.source = 'scan';
  return sc;
}

export function bitmapSymbols(pages, systems) {
  const items = [], cache = new Map(), ctxs = [];
  systems.forEach((sys, si) => {
    const page = pages[sys.page];
    if (!cache.has(sys.page)) cache.set(sys.page, binarize(page.canvas));
    const img = cache.get(sys.page);
    // vertical room: up to half way to the neighbouring systems of the page
    const same = systems.filter(s => s.page === sys.page);
    const above = same.filter(s => s.y1 <= sys.y0).reduce((a, s) => Math.max(a, s.y1), -Infinity);
    const below = same.filter(s => s.y0 >= sys.y1).reduce((a, s) => Math.min(a, s.y0), Infinity);
    const sp = sys.space;
    const y0 = Math.max(0, Math.round(Math.max(sys.y0 - sp * 6, above === -Infinity ? -1e9 : (above + sys.y0) / 2)));
    const y1 = Math.min(img.h - 1, Math.round(Math.min(sys.y1 + sp * 6, below === Infinity ? 1e9 : (below + sys.y1) / 2)));
    const x0 = Math.max(0, Math.round(sys.x0 - sp)), x1 = Math.min(img.w - 1, Math.round(sys.x1 + sp));
    ctxs.push({ si, ...systemPrepare(img, sys, x0, y0, x1, y1) });
  });
  // the size of a single head's solid core, in staff spaces, over the whole score (most small cores are heads)
  const small = [];
  for (const c of ctxs) for (const k of c.cores) { const sp = c.sys.space; if (k.w >= sp * 0.25 && k.w <= sp * 1.4 && k.h >= sp * 0.15 && k.h <= sp * 1.2) small.push([k.w / sp, k.h / sp]); }
  const med = i => { const v = small.map(x => x[i]).sort((a, b) => a - b); return v.length ? v[v.length >> 1] : 0; };
  const size = { w: med(0) || 0.6, h: med(1) || 0.45 };
  for (const c of ctxs) for (const it of systemSymbols(c, size)) items.push({ ...it, si: c.si });
  voteKeys(items, systems);
  return items;
}

// The key signature is printed again at the start of every line and changes rarely. A line whose key differs
// from the lines before and after it (which agree) was misread. At the first and last line, the other staves of
// the same system decide. Per staff index, so transposing instruments keep their own key.
const SURE = 0.95; // key net confidence above which a line's key is not voted over
function voteKeys(items, systems) {
  const hdr = new Map(); // `${si}:${k}` -> key item
  for (const it of items) if (it.kind === 'key' && it.hdr) hdr.set(it.si + ':' + it.staff, it);
  // a piano (or harp) grand staff: its two staves share the key. Accidentals are missed (merged, faint)
  // far more often than invented, so where they disagree on the number of sharps or flats, the larger one counts.
  systems.forEach((s, si) => {
    if (s.staves.length !== 2) return; // a grand staff (3 staves can be a transposing instrument with piano)
    const ks = s.staves.map((_, k) => hdr.get(si + ':' + k)).filter(Boolean);
    // a key the net is sure of decides (unless both are sure, and differ)
    const sure = ks.filter(x => x.p >= SURE);
    if (ks.length === 2 && sure.length === 1) {
      const o = ks.find(x => x !== sure[0]);
      if (o.a === 0 || Math.sign(o.a) === Math.sign(sure[0].a)) o.a = sure[0].a; // (a transposing pair can differ)
      return;
    }
    if (sure.length === 2) return;
    if (ks.length < 2 || !(ks.every(x => x.a > 0) || ks.every(x => x.a < 0))) return;
    const most = ks.reduce((b, x) => (Math.abs(x.a) > Math.abs(b.a) ? x : b)).a;
    for (const x of ks) x.a = most;
  });
  const nSt = Math.max(0, ...systems.map(s => s.staves.length));
  for (let k = 0; k < nSt; k++) {
    const seq = systems.map((s, si) => hdr.get(si + ':' + k)).filter(Boolean);
    const was = seq.map(it => it.a);
    for (let i = 0; i < seq.length; i++) {
      if (seq[i].p >= SURE) continue;
      const prev = was[i - 1], next = was[i + 1];
      if (prev !== undefined && next !== undefined) { if (was[i] !== prev && prev === next) seq[i].a = prev; continue; }
      const nb = prev ?? next, nb2 = i === 0 ? was[2] : was[i - 2];
      if (nb === undefined || was[i] === nb || nb2 !== nb) continue;
      // first or last line: its other staves read the neighbours' key too
      const others = systems[seq[i].si].staves.map((_, j) => j === k ? null : hdr.get(seq[i].si + ':' + j)).filter(Boolean);
      const twin = (seq[i - 1] || seq[i + 1]).si, same = others.filter(o => { const n = hdr.get(twin + ':' + o.staff); return n && n.a === o.a; });
      if (others.length && same.length === others.length) seq[i].a = nb;
    }
  }
}

// The clef and key signature of each staff as used for the notes: set by hand (staff.clef / staff.key), else
// corrected from the audio (staff.clefAuto / staff.keyAuto), else as read from the image. Returns new items.
// Clefs: 'G', 'F', 'C' (alto, C on the middle line) or 'C4' (tenor).
export function withStaffFixes(items, systems) {
  return items.map(it => {
    if (!it.hdr) return it;
    const st = systems[it.si] && systems[it.si].staves[it.staff];
    if (!st) return it;
    if (it.kind === 'key') { const v = st.key ?? st.keyAuto; return v == null ? it : { ...it, a: v }; }
    const v = st.clef ?? st.clefAuto; if (v == null) return it;
    const sp = (st.bottom - st.top) / 4;
    return { ...it, a: v === 'C4' ? 'C' : v, y: v === 'C4' ? st.top + sp : (st.top + st.bottom) / 2 };
  });
}

// what was read from the image for each staff: Map `${si}:${k}` -> { clef, key }
export function headerOf(items) {
  const m = new Map();
  for (const it of items) if (it.hdr) { const k = it.si + ':' + it.staff, o = m.get(k) || {}; o[it.kind] = it.c4 ? 'C4' : it.a; m.set(k, o); }
  return m;
}

// ---------------------------------------------------------------- one system

// pass 1: clean ink, clefs and keys, solid cores
function systemPrepare(img, sys, X0, Y0, X1, Y1) {
  const W = X1 - X0 + 1, H = Y1 - Y0 + 1, sp = sys.space;
  const M = new Uint8Array(W * H);
  for (let y = 0; y < H; y++) M.set(img.bin.subarray((Y0 + y) * img.w + X0, (Y0 + y) * img.w + X0 + W), y * W);
  const M0 = M.slice(); // with the staff lines
  const at = (x, y) => (x >= 0 && y >= 0 && x < W && y < H ? M[y * W + x] : 0);

  // 1. line thickness, then remove staff lines and ledger-line positions: a vertical ink run through a
  //    line that is not much thicker than the line is the line itself
  const lt = lineThickness(M, W, H, sys, X0, Y0);
  const maxRun = Math.max(lt + 2, Math.round(lt * 1.6));
  const lineYs = [];
  for (const st of sys.staves) {
    const ls = st.lines || [0, 1, 2, 3, 4].map(k => st.top + (st.bottom - st.top) * k / 4);
    const s = (ls[4] - ls[0]) / 4;
    for (let k = -5; k <= 9; k++) lineYs.push(ls[0] + k * s); // 5 ledger positions above, 5 below
  }
  for (const ly of lineYs) {
    const yc = Math.round(ly - Y0), r = lt + 1;
    if (yc < -r || yc >= H + r) continue;
    for (let x = 0; x < W; x++) {
      for (let y = Math.max(0, yc - r); y <= Math.min(H - 1, yc + r); y++) {
        if (!M[y * W + x]) continue;
        let a = y; while (a > 0 && M[(a - 1) * W + x]) a--;
        let b = y; while (b < H - 1 && M[(b + 1) * W + x]) b++;
        if (b - a + 1 <= maxRun) for (let k = a; k <= b; k++) M[k * W + x] = 0;
        y = b;
      }
    }
  }

  // integral image of the cleaned ink
  const I = new Uint32Array((W + 1) * (H + 1));
  for (let y = 0; y < H; y++) { let row = 0; for (let x = 0; x < W; x++) { row += M[y * W + x]; I[(y + 1) * (W + 1) + x + 1] = I[y * (W + 1) + x + 1] + row; } }
  const box = (x, y, w, h) => { // ink count in [x, x+w) x [y, y+h)
    const a = Math.max(0, x), b = Math.max(0, y), c = Math.min(W, x + w), d = Math.min(H, y + h);
    if (c <= a || d <= b) return 0;
    return I[d * (W + 1) + c] - I[b * (W + 1) + c] - I[d * (W + 1) + a] + I[b * (W + 1) + a];
  };

  const out = [];
  // 2. clef and key signature at the start of every staff; heads are looked for after them
  const starts = sys.staves.map((st, k) => {
    const h = staffHeader(M, W, H, st, sys, X0, Y0, at, M0);
    out.push({ kind: 'clef', staff: k, a: h.clef, b: 0, x: X0 + h.clefX, y: h.clefY, hdr: true, p: h.net, c4: h.clef === 'C' && Math.abs(h.clefY - st.top - (st.bottom - st.top) / 4) < (st.bottom - st.top) / 8 });
    out.push({ kind: 'key', staff: k, a: h.key, raw: h.key, p: h.keyP, x: X0 + h.clefX + 1, y: (st.top + st.bottom) / 2, hdr: true });
    return h.end;
  });

  // 3. filled noteheads: centres of boxes (0.65 x 0.6 spaces) that are almost all ink
  const bw = Math.max(3, Math.round(sp * 0.65)), bh = Math.max(3, Math.round(sp * 0.6)), need = bw * bh * 0.9;
  const core = new Uint8Array(W * H);
  for (let y = 0; y + bh <= H; y++) for (let x = 0; x + bw <= W; x++) if (box(x, y, bw, bh) >= need) core[(y + (bh >> 1)) * W + x + (bw >> 1)] = 1;
  return { sys, X0, Y0, W, H, M, M0, lt, starts, out, cores: components(core, W, H) };
}

// pass 2: noteheads, clef changes, accidentals
function systemSymbols(ctx, size) {
  const { sys, X0, Y0, W, H, M, M0, lt, starts, out, cores } = ctx, sp = sys.space;
  const at = (x, y) => (x >= 0 && y >= 0 && x < W && y < H ? M[y * W + x] : 0);
  const cw = size.w * sp, ch = size.h * sp;
  const rej = (c, why) => { if (DEBUG()) out.push({ kind: 'rej', why, x: c.x + c.w / 2 + X0, y: c.y + c.h / 2 + Y0 }); };
  for (const c of cores) {
    // heads a third apart touch and share one tall core: split it one space per head
    const n = Math.max(1, Math.round((c.h - ch) / sp) + 1);
    if (c.w > Math.max(cw * 1.6, sp * 0.6) || c.w < cw * 0.4 || c.h > ch + (n - 1) * sp + sp * 0.45 || n > 4) { rej(c, `big${(c.w / sp).toFixed(1)}x${(c.h / sp).toFixed(1)}`); continue; } // beams, clefs, letters
    // sharps and naturals: their vertical strokes cross the solid part, reaching well above and below it
    // (a stem runs along a head's edge, outside its core)
    // (a stem through a chord passes one side of each head; a sharp has strokes on both sides)
    let thL = 0, thR = 0;
    for (let x = c.x - 2; x < c.x + c.w + 2; x++) if (inkRun(at, x, c.y - 1, 0, -1) > sp * 0.5 && inkRun(at, x, c.y + c.h, 0, 1) > sp * 0.5) { if (x < c.x + c.w / 2) thL++; else thR++; }
    if (thL && thR) { rej(c, 'acc'); continue; }
    const cx = c.x + c.w / 2;
    for (let i = 0; i < n; i++) {
      const cy = c.y + (c.h - (n - 1) * sp) / 2 + i * sp;
      const k = staffOf(sys, cy + Y0); if (k < 0) continue;
      if (cx + X0 < starts[k]) continue;
      // the solid area around the core is a notehead's width: not a thick slanted beam or bold letter
      const hw = runAround(at, Math.round(cx), Math.round(cy), 1, 0);
      if (hw < sp * 0.95 || hw > sp * 2.8) { rej(c, `w${(hw / sp).toFixed(1)}`); continue; }
      const xl = cx - inkRun(at, Math.round(cx), Math.round(cy), -1, 0) + 1, xr = cx + inkRun(at, Math.round(cx), Math.round(cy), 1, 0) - 1;
      if (!hasStem(at, cx, cy, sp, xl, xr)) { rej(c, 'stem'); continue; }
      out.push(headItem(sys, k, cx + X0, cy + Y0, 'black', hw));
    }
  }

  // 4. hollow noteheads: enclosed holes surrounded by a notehead-sized ring. Removing the staff lines can
  // open the ring of a head in a space (its top and bottom lie on lines), so look in the image with the
  // lines too (where the lines close the ring); a head on a line is found in the cleaned image first.
  const at0 = (x, y) => (x >= 0 && y >= 0 && x < W && y < H ? M0[y * W + x] : 0);
  const cand = [...holes(M, W, H, sp).map(c => [c, at]), ...holes(M0, W, H, sp).map(c => [c, at0])];
  for (const [c, at] of cand) {
    if (c.h < sp * 0.22 || c.h > sp * 0.85 || c.w < sp * 0.3 || c.w > sp * 1.15) continue;
    // an oval hole, not a box left between staff lines, stems and beams
    if (c.n > c.w * c.h * 0.86) { rej(c, 'Hfill'); continue; }
    const cx = Math.round(c.x + c.w / 2), cy = Math.round(c.y + c.h / 2);
    const k = staffOf(sys, cy + Y0); if (k < 0 || cx + X0 < starts[k]) continue;
    // a hole reaching from one staff line to the next is the space between them, closed off left and right
    // by other symbols (a head's hole lies inside its own ring)
    {
      const ls = (sys.staves[k].lines || []).map(y => y - Y0);
      const touch = yy => ls.some(ly => Math.abs(yy - ly) <= lt / 2 + 1.5);
      if (touch(c.y - 1) && touch(c.y + c.h)) { rej(c, 'Hspace'); continue; }
    }
    // strokes reaching well past the hole on both sides: a sharp or natural (a head has a stem on one side at most)
    const ext = x => Math.max(inkRun(at, x, c.y - 1, 0, -1) - (c.y > 0 ? 0 : 0), inkRun(at, x, c.y + c.h, 0, 1));
    let lExt = 0, rExt = 0;
    for (let x = c.x - 2; x <= c.x + 1; x++) lExt = Math.max(lExt, ext(x));
    for (let x = c.x + c.w - 2; x <= c.x + c.w + 1; x++) rExt = Math.max(rExt, ext(x));
    if (lExt > sp * 0.8 && rExt > sp * 0.8) { rej(c, 'Hacc'); continue; }
    if (out.some(h => h.kind === 'head' && Math.abs(h.x - cx - X0) < sp * 0.7 && Math.abs(h.y - cy - Y0) < sp * 0.6)) continue;
    // ring thickness on each side of the hole
    const left = inkRun(at, c.x - 1, cy, -1, 0), right = inkRun(at, c.x + c.w, cy, 1, 0);
    const up = inkRun(at, cx, c.y - 1, 0, -1), down = inkRun(at, cx, c.y + c.h, 0, 1);
    const ow = c.w + left + right, oh = c.h + up + down;
    if (ow < sp * 0.95 || ow > sp * 2.4 || oh < sp * 0.65 || oh > sp * 1.35 + (at === at0 ? 2 * lt : 0)) { rej(c, `Hsz${(ow / sp).toFixed(1)}x${(oh / sp).toFixed(1)}`); continue; }
    const vmax = sp * 0.5 + (at === at0 ? lt + 1 : 0); // with the lines, a line can lie on the ring
    if (up > vmax || down > vmax || left < 1 || right < 1) { rej(c, `Hud${up},${down},${left},${right}`); continue; }
    // a solid ring: ink fills the ellipse around the hole (a slur meeting a stem leaves a thin, partial loop)
    let ring = 0, ringInk = 0;
    const rx = ow / 2, ry = oh / 2, ox = c.x - left + rx, oy = cy;
    for (let y = Math.floor(oy - ry); y <= Math.ceil(oy + ry); y++) for (let x = Math.floor(ox - rx); x <= Math.ceil(ox + rx); x++) {
      if (((x - ox) / rx) ** 2 + ((y - oy) / ry) ** 2 > 0.8 || (y >= 0 && x >= 0 && y < H && x < W && c.lab[y * W + x] === c.id)) continue;
      ring++; if (at(x, y)) ringInk++;
    }
    if (ringInk < ring * 0.75) { rej(c, `Hring${(ringInk / ring).toFixed(2)}`); continue; }
    const stem = hasStem(at0, cx, cy, sp, c.x - left, c.x + c.w + right - 1);
    // without a stem only a whole note (wide, with thick sides)
    if (!stem && (ow < sp * 1.4 || Math.min(left, right) < sp * 0.15)) { rej(c, 'Hstem'); continue; }
    out.push(headItem(sys, k, cx + X0, cy + Y0, stem ? 'half' : 'whole', ow));
  }
  clefsAndAccidentals(M, W, H, sys, X0, Y0, starts, out, M0);
  repeatSigns(M, W, H, sys, X0, Y0, out);
  if (DEBUG()) DEBUG()({ sys, X0, Y0, W, H, M, lt, starts, items: out });
  return out;
}

function headItem(sys, k, x, y, a, w) {
  const st = sys.staves[k], s = (st.bottom - st.top) / 4;
  return { kind: 'head', staff: k, a, x, y, size: w * 4 / 1.18, step: Math.round((st.bottom - y) / (s / 2)) };
}

// the staff whose band (with 5 ledger lines either side) holds y, nearest first
function staffOf(sys, y) {
  let best = -1, bd = Infinity;
  sys.staves.forEach((st, k) => { const d = y < st.top ? st.top - y : y > st.bottom ? y - st.bottom : 0; if (d < bd) { bd = d; best = k; } });
  return best >= 0 && bd <= sys.space * 5.5 ? best : -1;
}

function lineThickness(M, W, H, sys, X0, Y0) {
  const runs = [];
  for (const st of sys.staves) for (const ly of st.lines || [st.top, st.bottom]) {
    const yc = Math.round(ly - Y0);
    for (let x = Math.round(W * 0.1); x < W * 0.9; x += 7) {
      let y = yc; if (y < 0 || y >= H) continue;
      if (!M[y * W + x]) { if (y > 0 && M[(y - 1) * W + x]) y--; else if (y + 1 < H && M[(y + 1) * W + x]) y++; else continue; }
      let a = y; while (a > 0 && M[(a - 1) * W + x]) a--;
      let b = y; while (b < H - 1 && M[(b + 1) * W + x]) b++;
      runs.push(b - a + 1);
    }
  }
  runs.sort((a, b) => a - b);
  return runs.length ? runs[runs.length >> 1] : 2;
}

// length of the ink run through (x, y) along (dx, dy), both ways
function runAround(at, x, y, dx, dy) { return inkRun(at, x, y, dx, dy) + inkRun(at, x - dx, y - dy, -dx, -dy); }
// ink pixels from (x, y) on along (dx, dy), tolerating 1-pixel gaps
function inkRun(at, x, y, dx, dy) {
  let n = 0, gap = 0;
  while (n + gap < 4000) {
    if (at(x, y)) { n += 1 + gap; gap = 0; } else if (++gap > 1) break;
    x += dx; y += dy;
  }
  return n;
}

// a stem: a vertical stroke at least 2.2 spaces long starting at the head and going up or down,
// within the head's width either side of its centre
// xl, xr: the head's left and right edges; a stem is attached at one of them (not a barline or another
// note's stem nearby)
function hasStem(at, cx, cy, sp, xl, xr) {
  const need = sp * 2.2, cols = [];
  for (let x = Math.round(xl) - 1; x <= Math.round(xl + sp * 0.3); x++) cols.push(x);
  for (let x = Math.round(xr - sp * 0.3); x <= Math.round(xr) + 1; x++) cols.push(x);
  for (const x of cols) {
    if (inkRun(at, x, Math.round(cy - sp * 0.2), 0, -1) >= need) return true;
    if (inkRun(at, x, Math.round(cy + sp * 0.2), 0, 1) >= need) return true;
  }
  return false;
}

// connected components (4-neighbour) of a 0/1 mask: [{x, y, w, h, n}]
function components(mask, W, H, labels = null) {
  const lab = labels || new Int32Array(W * H), out = [], stack = [];
  for (let i = 0; i < W * H; i++) {
    if (!mask[i] || lab[i]) continue;
    const id = out.length + 1;
    let x0 = W, y0 = H, x1 = -1, y1 = -1, n = 0; lab[i] = id; stack.push(i);
    while (stack.length) {
      const j = stack.pop(), x = j % W, y = (j - x) / W; n++;
      if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
      if (x > 0 && mask[j - 1] && !lab[j - 1]) { lab[j - 1] = id; stack.push(j - 1); }
      if (x < W - 1 && mask[j + 1] && !lab[j + 1]) { lab[j + 1] = id; stack.push(j + 1); }
      if (y > 0 && mask[j - W] && !lab[j - W]) { lab[j - W] = id; stack.push(j - W); }
      if (y < H - 1 && mask[j + W] && !lab[j + W]) { lab[j + W] = id; stack.push(j + W); }
    }
    out.push({ id, x: x0, y: y0, w: x1 - x0 + 1, h: y1 - y0 + 1, n });
  }
  return out;
}

// white regions fully enclosed by ink and smaller than a notehead
function holes(M, W, H, sp) {
  const white = new Uint8Array(W * H), lab = new Int32Array(W * H);
  for (let i = 0; i < W * H; i++) white[i] = M[i] ? 0 : 1;
  return components(white, W, H, lab).map(c => ({ ...c, lab })).filter(c => c.x > 0 && c.y > 0 && c.x + c.w < W && c.y + c.h < H && c.w < sp * 1.5 && c.h < sp * 1.2 && c.n >= c.w * c.h * 0.35);
}

// ---------------------------------------------------------------- clef and key signature

// Columns of ink at the start of a staff, split into symbols: clef, then sharps or flats.
// Returns { clef: 'G'|'F'|'C', clefX, key (fifths, + sharps / - flats), end (page x after which notes may stand) }
function staffHeader(M, W, H, st, sys, X0, Y0, at, M0) {
  const s = (st.bottom - st.top) / 4, top = Math.round(st.top - Y0), bot = Math.round(st.bottom - Y0);
  const ya = Math.max(0, Math.round(top - s * 3)), yb = Math.min(H - 1, Math.round(bot + s * 3));
  // symbols are told apart by the ink inside the staff (text above or below it, like bar numbers, does not count)
  const colInk = x => { let n = 0; for (let y = top + 1; y < bot; y++) n += M[y * W + x]; return n; };
  // symbols = runs of columns with ink, from the staff start for up to 16 spaces
  const xa = Math.max(0, Math.round(sys.x0 - X0 + s * 0.2)), xb = Math.min(W - 1, Math.round(xa + s * 16));
  const segs = [];
  for (let x = xa, cur = null; x <= xb + 1; x++) {
    const ink = x <= xb && colInk(x) > 0;
    if (ink) { if (!cur) cur = { x0: x, x1: x }; else cur.x1 = x; }
    else if (cur) { segs.push(cur); cur = null; }
  }
  const ext = g => { let a = Infinity, b = -1; for (let x = g.x0; x <= g.x1; x++) for (let y = ya; y <= yb; y++) if (M[y * W + x]) { if (y < a) a = y; if (y > b) b = y; } return { a, b, h: b - a + 1, w: g.x1 - g.x0 + 1 }; };
  // vertical strokes: columns whose longest ink run is over 1.4 spaces, grouped
  const strokes = g => {
    let n = 0, prev = false;
    for (let x = g.x0; x <= g.x1; x++) {
      let best = 0, run = 0; for (let y = ya; y <= yb; y++) { if (M[y * W + x]) { run++; if (run > best) best = run; } else run = 0; }
      const isS = best >= s * 1.4; if (isS && !prev) n++; prev = isS;
    }
    return n;
  };
  // start after the opening barline (a thin stroke through the whole staff) if there is one near the start:
  // braces and brackets stand before it
  let i = 0;
  for (let j = 0; j < segs.length && segs[j].x0 - xa < s * 3; j++) { const e = ext(segs[j]); if (e.w < s * 0.5 && e.a <= top + 1 && e.b >= bot - 1) i = j + 1; }
  while (i < segs.length && ext(segs[i]).w < s * 0.4) i++; // further thin lines
  // the clef: the first symbol the net calls a clef with confidence, passing over symbols it is sure are none
  // (a brace or bracket, a bar number, a stray mark); where it is unsure, the shape rules below decide
  let clef = 'G', clefX = sys.x0 - X0, clefY = (st.top + st.bottom) / 2, end = sys.x0, netP = null, clefFound = false, clefEnd = 0;
  if (M0 && !globalThis.SF_NO_CLEFNET) {
    for (let j = i; j < segs.length && segs[j].x0 - (segs[i] || segs[j]).x0 < s * 6; j++) {
      const g = segs[j], wd = g.x1 - g.x0 + 1;
      // a wide run of ink can be a clef touching the next symbol: look at its left part too
      const xs = wd > s * 3.2 ? [(g.x0 + g.x1) / 2, g.x0 + s * 1.3] : [(g.x0 + g.x1) / 2];
      let best = null;
      for (const x of xs) { const r = clefAt(M0, W, H, x, st.top - Y0, st.bottom - Y0); if (!best || (r.kind && (!best.kind || r.p > best.p))) best = r; }
      if (best.kind && best.p >= 0.6) { i = j; netP = best; break; }
      if (best.kind || best.p < 0.7) { i = j; break; } // unsure: the rules look at this symbol
    }
  }
  if (i < segs.length) {
    const g = segs[i], e = ext(g);
    clefX = g.x0;
    if (netP) clef = netP.kind;
    else if (e.a < top - s * 0.5 && e.b > bot + s * 0.4) clef = 'G';
    else if (e.b < bot - s * 0.6) clef = 'F';
    else if (e.h > s * 3.4 && e.a > top - s * 0.6) clef = 'C';
    else clef = e.a < top - s * 0.3 ? 'G' : 'F';
    // a C clef is centred on its line: alto (middle line) or tenor (fourth line) and others
    if (clef === 'C' && e.h > s * 3 && e.h < s * 5) clefY = Y0 + (e.a + e.b) / 2;
    end = g.x1 + X0; i++; clefFound = true; clefEnd = g.x1;
  }
  // key signature: accidentals of one kind after the clef, each one piece of ink (they can overlap in x),
  // 1.6 to 3.6 spaces tall: 2 vertical strokes = sharp, 1 stroke with the bowl at its foot = flat
  let key = 0, kind = 0;
  {
    const kx0 = Math.max(0, Math.round(end - X0) + 1), kx1 = Math.min(W - 1, kx0 + Math.round(s * 16));
    const w = kx1 - kx0 + 1, h = yb - ya + 1, sub = new Uint8Array(w * h), lab = new Int32Array(w * h);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) sub[y * w + x] = M[(ya + y) * W + kx0 + x];
    const comps = components(sub, w, h, lab)
      .filter(c => c.y + ya < bot && c.y + c.h + ya > top && c.h >= s * 1.6 && c.h <= s * 3.6 && c.w >= s * 0.3 && c.w <= s * 1.7)
      .sort((p, q) => p.x - q.x);
    let right = Math.round(end - X0) - kx0;
    for (const c of comps) {
      if (c.x - right > s * 2.2) break;
      const st = [];
      for (let x = c.x, cur = null; x < c.x + c.w; x++) {
        let best = 0, run = 0; for (let y = c.y; y < c.y + c.h; y++) { if (lab[y * w + x] === c.id) { if (++run > best) best = run; } else run = 0; }
        if (best >= s * 1.2) { if (cur && x - cur.x1 <= 1) { cur.x1 = x; cur.len = Math.max(cur.len, best); } else st.push(cur = { x0: x, x1: x, len: best }); }
      }
      // a flat's bowl can make a short second stroke on its right: only strokes over 70% of the tallest count
      const top2 = st.length ? Math.max(...st.map(q => q.len)) : 0, long = st.filter(q => q.len >= top2 * 0.7);
      const k = long.length === 2 ? 1 : long.length === 1 && long[0].x0 - c.x < c.w * 0.45 ? -1 : 0;
      if (!k || (kind && k !== kind)) break;
      kind = k; key++; right = Math.max(right, c.x + c.w - 1);
      end = kx0 + right + X0;
    }
  }
  // the key net reads the whole stretch after the clef at once, which survives what breaks the rules above
  // (a flat whose stem was lost with the staff lines, accidentals touching each other or the clef). Where it is
  // sure, it decides; where it counts more accidentals than the rules found, the header reaches further.
  let keyP = null;
  if (M0 && !globalThis.SF_NO_KEYNET && clefFound) {
    const r = keyAt(M0, W, H, clefX, st.top - Y0, st.bottom - Y0);
    keyP = r.p;
    if (r.p >= (globalThis.SF_KEYNET_P ?? 0.6) && r.key !== key * kind) {
      if (Math.abs(r.key) > key) end = Math.max(end, clefEnd + X0 + s * (0.4 + 1.05 * Math.abs(r.key)));
      key = Math.abs(r.key); kind = Math.sign(r.key);
    }
  }
  // time signature: one symbol column spanning the staff right after
  i = segs.findIndex(g => g.x0 + X0 > end);
  if (i >= 0) {
    const g = segs[i], e = ext(g);
    if (g.x0 + X0 - end < s * 2.5 && e.h > s * 3.2 && e.h < s * 4.8 && e.a > top - s * 0.6) end = g.x1 + X0;
  }
  return { clef, clefX, clefY, key: key * kind || 0, keyP, end: end + s * 0.3, net: netP && netP.p };
}

// ---------------------------------------------------------------- clef changes and accidentals

// Shapes made of one piece of ink (after staff-line removal):
//   clef changes inside a line: a treble clef is a tall shape (over 3.6 spaces) crossing the middle of
//   the staff with no notehead in it; a bass clef a curve in the upper half of the staff with two dots
//   right of it; accidentals: a shape 1.6 to 3.6 spaces tall just left of a notehead.
function clefsAndAccidentals(M, W, H, sys, X0, Y0, starts, out, M0) {
  const lab = new Int32Array(W * H), comps = components(M, W, H, lab);
  const heads = out.filter(i => i.kind === 'head');
  const sp = sys.space;
  // a head belongs to a component when some of its ink lies near the head's centre (a hollow head's centre is white)
  const holds = (c, x, y) => {
    const r = Math.round(sp * 0.6), lx = Math.round(x - X0), ly = Math.round(y - Y0);
    if (lx < c.x - r || lx > c.x + c.w + r || ly < c.y - r || ly > c.y + c.h + r) return false;
    for (let yy = Math.max(0, ly - r); yy <= Math.min(H - 1, ly + r); yy += 2) for (let xx = Math.max(0, lx - r); xx <= Math.min(W - 1, lx + r); xx += 2) if (lab[yy * W + xx] === c.id) return true;
    return false;
  };
  // vertical strokes of a component: column groups whose own vertical run is over 1.2 spaces -> [{x, top, bot}]
  const strokes = c => {
    const res = []; let cur = null;
    for (let x = c.x; x < c.x + c.w; x++) {
      let best = 0, bt = 0, run = 0, rt = 0;
      for (let y = c.y; y < c.y + c.h; y++) { if (lab[y * W + x] === c.id) { if (!run) rt = y; run++; if (run > best) { best = run; bt = rt; } } else run = 0; }
      if (best >= sp * 1.2) { if (cur && x - cur.x1 <= 1) { cur.x1 = x; cur.top = Math.min(cur.top, bt); cur.bot = Math.max(cur.bot, bt + best - 1); } else res.push(cur = { x0: x, x1: x, top: bt, bot: bt + best - 1 }); }
    }
    return res;
  };
  for (const c of comps) {
    const cx = c.x + c.w / 2 + X0, cy = c.y + c.h / 2 + Y0;
    const k = staffOf(sys, cy); if (k < 0) continue;
    const st = sys.staves[k], s = (st.bottom - st.top) / 4, top = st.top, bot = st.bottom;
    if (cx < starts[k] - s) continue;
    const y0 = c.y + Y0, y1 = c.y + c.h - 1 + Y0;
    const hasHead = heads.some(h => h.staff === k && holds(c, h.x, h.y));
    // the header's own clef, seen again in pieces (no clef change stands right after the opening clef)
    const hc = out.find(o => o.hdr && o.kind === 'clef' && o.staff === k);
    const nearHdr = hc && c.x + X0 < hc.x + s * 3;
    // the net has the last word on a clef change: it drops shapes it is sure are something else and names the kind.
    // It also finds clef changes the shape rules miss (small clefs touching a rest or a note, C clefs): any piece of
    // ink of a clef's size that it is sure about
    const useNet = M0 && !globalThis.SF_NO_CLEFNET;
    let r = null;
    // (a narrow piece holding a notehead is a note with its stem: not asked)
    if (useNet && !nearHdr && c.h > s * 1.8 && c.h < s * 8 && c.w > s * 0.8 && c.w < s * 3 && y0 < bot && y1 > top && !(hasHead && c.w < s * 1.6)) {
      r = clefAt(M0, W, H, c.x + c.w / 2, st.top - Y0, st.bottom - Y0);
      if (globalThis.SF_CLEFNET_LOG) globalThis.SF_CLEFNET_LOG.push({ k, x: c.x + X0, y: cy, probs: r.probs, crop: Array.from(crop(M0, W, H, c.x + c.w / 2, (st.top + st.bottom) / 2 - Y0, s)) });
      if (r.kind && r.p >= 0.9) {
        if (!out.some(o => o.kind === 'clef' && o.mid && o.staff === k && Math.abs(o.x - c.x - X0) < s * 2))
          out.push({ kind: 'clef', staff: k, a: r.kind, b: 0, x: c.x + X0, y: r.kind === 'C' ? y0 + c.h / 2 : cy, mid: true });
        continue;
      }
    }
    const clefChange = (a, y) => {
      if (r && !r.kind && r.p >= 0.8) return false;
      out.push({ kind: 'clef', staff: k, a, b: 0, x: c.x + X0, y, mid: true }); return true;
    };
    // treble clef (also a small one before a barline)
    if (!nearHdr && !hasHead && c.h > s * 3.6 && c.h < s * 8 && c.w > s * 1.1 && c.w < s * 2.8 && y0 < top + s && y1 > bot - s * 0.5 && c.n > c.w * c.h * 0.12) {
      if (strokes(c).length <= 2) { if (clefChange('G', cy)) continue; }
    }
    // bass clef: a curve from about the top line down to the second line, two dots on its right
    if (!nearHdr && !hasHead && c.h > s * 1.8 && c.h < s * 3.6 && c.w > s * 1.1 && c.w < s * 2.8 && Math.abs(y0 - top) < s * 0.8 && y1 < bot - s * 0.3) {
      const dots = comps.filter(d => d !== c && d.w < s * 0.6 && d.h < s * 0.6 && d.w > s * 0.15 && d.x >= c.x + c.w - s * 0.3 && d.x < c.x + c.w + s * 0.8);
      const dy = d => d.y + d.h / 2 + Y0;
      if (dots.some(d => Math.abs(dy(d) - (top + s * 0.5)) < s * 0.4) && dots.some(d => Math.abs(dy(d) - (top + s * 1.5)) < s * 0.4)) {
        if (clefChange('F', cy)) continue;
      }
    }
    // accidental: right next to a head on its left, about centred on it
    if (hasHead || c.h < s * 1.6 || c.h > s * 3.6 || c.w > s * 1.6 || c.w < s * 0.35) continue;
    const right = c.x + c.w - 1 + X0;
    const head = heads.filter(h => h.staff === k && h.x - right > 0 && h.x - right < s * 2.6 && h.y > y0 - s * 0.2 && h.y < y1 + s * 0.2)
      .sort((a, b) => a.x - b.x)[0];
    if (!head) continue;
    const sk = strokes(c);
    let a = null;
    if (sk.length >= 2) {
      const L = sk[0], Rr = sk[sk.length - 1];
      // natural: left stroke reaches higher, right stroke lower; sharp: both reach well past the centre either way
      if (L.top < Rr.top - s * 0.5 && Rr.bot > L.bot + s * 0.5) a = 0; else a = 1;
    } else if (sk.length === 1) {
      // flat: one stroke on the left, the bowl at its lower end
      const S = sk[0];
      if (S.x0 - c.x < c.w * 0.4 && S.bot + Y0 > head.y - s * 0.2) a = -1;
    }
    if (a === null) continue;
    // the note the accidental belongs to: its centre (the flat's bowl) is level with the head
    const ay = a === -1 ? y1 - s * 0.5 : cy;
    const st2 = sys.staves[k], ss = (st2.bottom - st2.top) / 4;
    out.push({ kind: 'acc', staff: k, a, x: c.x + X0, y: ay, step: Math.round((st2.bottom - ay) / (ss / 2)) });
  }
}

// Repeat signs: a thick barline through the first staff with two dots, in its 2nd and 3rd spaces, on
// its left (end of a repeat) or right (start). Dots are looked for as solid ink at those two places with
// white between and around them (the dots may touch each other through scraps of staff line).
function repeatSigns(M, W, H, sys, X0, Y0, out) {
  const st = sys.staves[0], s = (st.bottom - st.top) / 4, top = Math.round(st.top - Y0), bot = Math.round(st.bottom - Y0);
  const ink = (x, y) => (x >= 0 && y >= 0 && x < W && y < H ? M[y * W + x] : 0);
  const full = x => { for (let y = top + 2; y <= bot - 2; y += 2) if (!ink(x, y)) return false; return true; };
  const solid = (cx, cy, r) => { let n = 0, t = 0; for (let y = cy - r; y <= cy + r; y++) for (let x = cx - r; x <= cx + r; x++) { t++; n += ink(x, y); } return n >= t * 0.7; };
  const clear = (cx, cy, r) => { let n = 0, t = 0; for (let y = cy - r; y <= cy + r; y++) for (let x = cx - r; x <= cx + r; x++) { t++; n += ink(x, y); } return n <= t * 0.25; };
  const r = Math.max(1, Math.round(s * 0.12));
  // a dot: solid, and short along its row (not a notehead)
  const dot = (x, y) => solid(x, y, r) && runAround((a, b) => ink(a, b), x, y, 1, 0) <= s * 0.75;
  const dotsAt = x => dot(x, Math.round(bot - s * 1.5)) && dot(x, Math.round(bot - s * 2.5)) && clear(x, Math.round(bot - s * 0.5), r) && clear(x, Math.round(bot - s * 3.5), r);
  // full-staff vertical lines: [xa, xb] column runs
  const lines = [];
  for (let x = 0, run = 0; x <= W; x++) { if (x < W && full(x)) { run++; continue; } if (run) lines.push([x - run, x - 1]); run = 0; }
  const thick = Math.max(4, Math.round(s * 0.35));
  for (let i = 0; i < lines.length; i++) {
    const [xa, xb] = lines[i];
    if (xb - xa + 1 < thick) continue;
    // a repeat barline is a thick and a thin line; the dots are on the thin line's side
    const left = i > 0 && xa - lines[i - 1][1] <= s * 0.8 ? lines[i - 1] : null;
    const right = i + 1 < lines.length && lines[i + 1][0] - xb <= s * 0.8 ? lines[i + 1] : null;
    const sides = [];
    if (left) sides.push([left[0] - s * 1.6, left[0] - 1]); // end of a repeat: dots before the thin line
    if (right) sides.push([right[1] + 1, right[1] + s * 1.6]); // start of a repeat: dots after it
    for (const [from, to] of sides) {
      for (let x = Math.round(from); x <= Math.round(to); x++) if (dotsAt(x)) { out.push({ kind: 'repeatDot', staff: 0, x: x + X0, y: bot - s * 2 + Y0 }); break; }
    }
  }
}

// Noteheads found in the image, as layout.js takes them ({x: left edge, y, w} per page), so that a second
// layout pass on scans can use them like the noteheads of a PDF's music font.
export function scanHeadBoxes(pages, systems) {
  const per = pages.map(() => []);
  for (const it of bitmapSymbols(pages, systems)) if (it.kind === 'head') {
    const sys = systems[it.si], w = sys.space * 1.18;
    per[sys.page].push({ x: it.x - w / 2, y: it.y, w });
  }
  return per;
}
