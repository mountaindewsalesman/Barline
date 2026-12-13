// Score page loading (PDF via pdf.js, or bitmap images) and layout analysis:
// staff lines -> staves -> systems -> barlines -> measures.

import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';
pdfjs.GlobalWorkerOptions.workerSrc = new URL('../vendor/pdfjs/pdf.worker.min.mjs', import.meta.url).href;

const TARGET_WIDTH = 2200; // pages are rasterised to roughly this many pixels wide

export async function loadScoreFiles(files, onProgress = () => {}) {
  const pages = [];
  for (const file of files) {
    if (file.type === 'application/pdf' || /\.pdf$/i.test(file.name)) {
      const pdf = await pdfjs.getDocument({
        data: new Uint8Array(await file.arrayBuffer()),
        // decoders for scanned PDFs (JBIG2/CCITT, JPEG 2000), colour profiles and non-embedded fonts
        wasmUrl: new URL('../vendor/pdfjs/wasm/', import.meta.url).href,
        iccUrl: new URL('../vendor/pdfjs/iccs/', import.meta.url).href,
        standardFontDataUrl: new URL('../vendor/pdfjs/standard_fonts/', import.meta.url).href,
      }).promise;
      for (let i = 1; i <= pdf.numPages; i++) {
        onProgress(`Rendering ${file.name} page ${i}/${pdf.numPages}`);
        const page = await pdf.getPage(i);
        const vp0 = page.getViewport({ scale: 1 });
        const vp = page.getViewport({ scale: TARGET_WIDTH / vp0.width });
        const canvas = document.createElement('canvas');
        canvas.width = Math.round(vp.width); canvas.height = Math.round(vp.height);
        const ctx = canvas.getContext('2d');
        ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, canvas.width, canvas.height);
        await page.render({ canvasContext: ctx, viewport: vp, canvas }).promise;
        const straight = deskew(canvas);
        // text drawn with fonts: notation programs draw music symbols as characters of a music font,
        // which lets pdfnotes.js read the notes directly (not for scans, which are images)
        const glyphs = straight === canvas ? await pageGlyphs(page, vp) : [];
        pages.push({ canvas: straight, name: `${file.name} p${i}`, glyphs });
      }
    } else {
      onProgress(`Loading ${file.name}`);
      const bmp = await createImageBitmap(file);
      const canvas = document.createElement('canvas');
      canvas.width = bmp.width; canvas.height = bmp.height;
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(bmp, 0, 0);
      pages.push({ canvas: deskew(canvas), name: file.name });
    }
  }
  return pages;
}

// Every character on a PDF page with its position in page pixels: [{ch, x, y, size, font}]
// (x, y = the glyph origin, i.e. left end of its baseline; size = font size in pixels).
// getTextContent() merges neighbouring characters into runs and keeps only the first position, which
// loses the vertical position of each notehead, so walk the drawing operators and track the PDF text
// state (text matrix, font, spacing) for every glyph instead.
async function pageGlyphs(page, vp) {
  try {
    const ops = await page.getOperatorList();
    const O = pdfjs.OPS, F = ops.fnArray, A = ops.argsArray;
    const mul = (m, n) => [m[0] * n[0] + m[1] * n[2], m[0] * n[1] + m[1] * n[3], m[2] * n[0] + m[3] * n[2], m[2] * n[1] + m[3] * n[3], m[4] * n[0] + m[5] * n[2] + n[4], m[4] * n[1] + m[5] * n[3] + n[5]];
    const names = new Map();
    const fontInfo = id => {
      if (!names.has(id)) { let f = null; try { f = page.commonObjs.get(id); } catch { } names.set(id, { name: ((f && f.name) || '').replace(/^[A-Z]{6}\+/, ''), fm: (f && f.fontMatrix) || [0.001, 0, 0, 0.001, 0, 0] }); }
      return names.get(id);
    };
    let ctm = vp.transform.slice(), stack = [];
    let tm = [1, 0, 0, 1, 0, 0], tlm = tm, font = null, size = 1, cs = 0, ws = 0, hs = 1, lead = 0, rise = 0;
    const out = [];
    const td = (x, y) => { tlm = mul([1, 0, 0, 1, x, y], tlm); tm = tlm; };
    const show = glyphs => {
      for (const g of glyphs) {
        if (typeof g === 'number') { tm = mul([1, 0, 0, 1, -g / 1000 * size * hs, 0], tm); continue; }
        if (!g) continue;
        const trm = mul(mul([size * hs, 0, 0, size, 0, rise], tm), ctm);
        const u = g.unicode || '';
        if (u.trim()) out.push({ ch: u.codePointAt(0), x: trm[4], y: trm[5], size: Math.hypot(trm[2], trm[3]), font: font ? font.name : '' });
        const adv = (g.width || 0) * (font ? font.fm[0] : 0.001) * size + cs + (g.isSpace ? ws : 0);
        tm = mul([1, 0, 0, 1, adv * hs, 0], tm);
      }
    };
    for (let i = 0; i < F.length; i++) {
      const f = F[i], a = A[i];
      if (f === O.save) stack.push(ctm);
      else if (f === O.restore) ctm = stack.pop() || ctm;
      else if (f === O.transform) ctm = mul(a, ctm);
      else if (f === O.paintFormXObjectBegin) { stack.push(ctm); if (a && a[0]) ctm = mul(a[0], ctm); }
      else if (f === O.paintFormXObjectEnd) ctm = stack.pop() || ctm;
      else if (f === O.beginText) { tm = tlm = [1, 0, 0, 1, 0, 0]; }
      else if (f === O.setFont) { font = fontInfo(a[0]); size = a[1]; }
      else if (f === O.setTextMatrix) { tm = tlm = a.slice(0, 6).length === 6 ? a.slice(0, 6) : a[0]; }
      else if (f === O.moveText) td(a[0], a[1]);
      else if (f === O.setLeadingMoveText) { lead = -a[1]; td(a[0], a[1]); }
      else if (f === O.setLeading) lead = a[0];
      else if (f === O.nextLine) td(0, -lead);
      else if (f === O.setCharSpacing) cs = a[0];
      else if (f === O.setWordSpacing) ws = a[0];
      else if (f === O.setHScale) hs = a[0] / 100;
      else if (f === O.setTextRise) rise = a[0];
      else if (f === O.showText || f === O.showSpacedText) show(a[0]);
      else if (f === O.nextLineShowText) { td(0, -lead); show(a[0]); }
      else if (f === O.nextLineSetSpacingShowText) { ws = a[0]; cs = a[1]; td(0, -lead); show(a[2]); }
    }
    return out;
  } catch (err) { console.warn('could not read text of page', err); return []; }
}

// Scans are usually a little rotated; over a page width that moves a staff line by several pixels,
// which breaks the horizontal-line and vertical-barline tests. Find the angle at which the
// horizontal projection of the ink is sharpest (staff lines line up) and rotate the page by it.
export function estimateSkew(canvas, maxDeg = 2) {
  const { bin, w, h } = binarize(canvas);
  const xs = [], ys = [];
  // sample dark pixels on a sparse column grid (staff lines cover every column)
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x += 3) if (bin[y * w + x]) { xs.push(x - w / 2); ys.push(y); }
  if (xs.length < 1000) return 0;
  const prof = new Float64Array(h + 2 * w);
  const score = deg => {
    const t = Math.tan(deg * Math.PI / 180); prof.fill(0);
    for (let i = 0; i < xs.length; i++) prof[Math.round(ys[i] - xs[i] * t) + w]++;
    let s = 0; for (const v of prof) s += v * v; return s;
  };
  let best = 0, bestS = score(0);
  for (const step of [0.1, 0.02, 0.005]) {
    const c = best;
    for (let d = c - step * 5; d <= c + step * 5 + 1e-9; d += step) {
      if (Math.abs(d) > maxDeg) continue;
      const sc = score(d); if (sc > bestS) { bestS = sc; best = d; }
    }
  }
  return best;
}

function deskew(canvas) {
  const deg = estimateSkew(canvas);
  if (Math.abs(deg) < 0.02) return canvas; // < 1 px over 2200 px
  const out = document.createElement('canvas');
  out.width = canvas.width; out.height = canvas.height;
  const ctx = out.getContext('2d');
  ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, out.width, out.height);
  ctx.translate(out.width / 2, out.height / 2);
  ctx.rotate(-deg * Math.PI / 180); // ink lies along y = c + x·tan(deg): rotate it back
  ctx.translate(-out.width / 2, -out.height / 2);
  ctx.drawImage(canvas, 0, 0);
  return out;
}

// Pages sorted by file name order of selection is the user's responsibility; images keep selection order.

function binarize(canvas) {
  const { width: w, height: h } = canvas;
  const data = canvas.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, w, h).data;
  // Otsu threshold on luminance
  const hist = new Uint32Array(256);
  const lum = new Uint8Array(w * h);
  for (let i = 0, j = 0; i < lum.length; i++, j += 4) {
    const a = data[j + 3] / 255;
    const l = Math.round((0.299 * data[j] + 0.587 * data[j + 1] + 0.114 * data[j + 2]) * a + 255 * (1 - a));
    lum[i] = l; hist[l]++;
  }
  let sum = 0; for (let i = 0; i < 256; i++) sum += i * hist[i];
  let sumB = 0, wB = 0, best = 0, thr = 160;
  for (let t = 0; t < 256; t++) {
    wB += hist[t]; if (!wB) continue; const wF = lum.length - wB; if (!wF) break;
    sumB += t * hist[t];
    const mB = sumB / wB, mF = (sum - sumB) / wF; const between = wB * wF * (mB - mF) ** 2;
    if (between > best) { best = between; thr = t; }
  }
  thr = Math.min(Math.max(thr, 90), 210);
  const bin = new Uint8Array(w * h);
  for (let i = 0; i < bin.length; i++) bin[i] = lum[i] < thr ? 1 : 0;
  return { bin, lum, w, h };
}

// Detects staves and systems on one page. Returns { staffSpace, systems:[{x0,y0,x1,y1,staves:[{top,bottom,x0,x1}],barlines:[x]}] }
export function analyzePage(canvas, opts = {}) {
  const { bin, lum, w, h } = binarize(canvas);
  const B = (x, y) => bin[y * w + x];
  // hairlines (e.g. the thin system line joining orchestral staff groups) are anti-aliased to grey:
  // for connectivity use a looser darkness test over two adjacent columns
  const faint = (x, y) => lum[y * w + x] < 215 || (x + 1 < w && lum[y * w + x + 1] < 215);

  // 1. Staff-line rows: rows containing long horizontal black runs.
  const rowLong = new Float32Array(h);
  for (let y = 0; y < h; y++) {
    let run = 0, total = 0, gap = 0;
    const row = y * w;
    for (let x = 0; x < w; x++) {
      if (bin[row + x]) { run++; gap = 0; }
      else if (run > 0 && gap < 2) { gap++; } // tolerate tiny breaks
      else { if (run > w * 0.04) total += run; run = 0; gap = 0; }
    }
    if (run > w * 0.04) total += run;
    rowLong[y] = total;
  }
  const maxRow = Math.max(...rowLong);
  const rowThr = Math.max(w * 0.15, maxRow * 0.35);
  const lines = [], bands = []; // {y (center), y0, y1}
  for (let y = 0; y < h; y++) {
    if (rowLong[y] >= rowThr) {
      let y1 = y; while (y1 + 1 < h && rowLong[y1 + 1] >= rowThr) y1++;
      let len = 0; for (let k = y; k <= y1; k++) len = Math.max(len, rowLong[k]);
      if (y1 - y < 12) lines.push({ y: (y + y1) / 2, y0: y, y1, len });
      else bands.push({ y0: y, y1, len }); // a long beam or hairpin lying on staff lines
      y = y1;
    }
  }

  // 2. Group lines into 5-line staves with consistent spacing.
  // The dominant gap between consecutive line rows is the staff space; spurious long lines
  // (hairpins, beams, slurs over the staff) are skipped by looking for lines at multiples of it.
  const gaps = [];
  for (let k = 1; k < lines.length; k++) { const d = lines[k].y - lines[k - 1].y; if (d > 3 && d < h / 20) gaps.push(Math.round(d)); }
  const hist = new Map(); for (const g of gaps) for (const v of [g - 1, g, g + 1]) hist.set(v, (hist.get(v) || 0) + (v === g ? 2 : 1));
  let sp0 = 0, bestC = 0; for (const [v, c] of hist) if (c > bestC) { bestC = c; sp0 = v; }
  // refine to a fraction of a pixel: lines are predicted up to four spaces from a staff's first line
  { const near = gaps.filter(g => Math.abs(g - sp0) <= 1); if (near.length) { const fl = lines.slice(1).map((l, k) => l.y - lines[k].y).filter(d => Math.abs(d - sp0) <= 1.5); if (fl.length) sp0 = fl.reduce((a, b) => a + b, 0) / fl.length; } }
  // Lines under a long beam merge with it into one thick band; continue the spacing of the nearest
  // real line above or below into the band so the staff keeps its five lines.
  if (sp0 > 0 && bands.length) {
    const lt = Math.max(1, Math.round(median(lines.map(l => l.y1 - l.y0)) / 2)), add = [];
    for (const bd of bands) {
      const near = lines.filter(l => l.y < bd.y0 ? bd.y0 - l.y < 5 * sp0 : l.y > bd.y1 && l.y - bd.y1 < 5 * sp0);
      for (const l of near) for (let k = -5; k <= 5; k++) {
        const y = l.y + k * sp0;
        if (y >= bd.y0 - lt && y <= bd.y1 + lt && !add.some(a => Math.abs(a.y - y) < sp0 * 0.3) && !lines.some(m => Math.abs(m.y - y) < sp0 * 0.3))
          add.push({ y, y0: Math.round(y) - lt, y1: Math.round(y) + lt, len: bd.len });
      }
    }
    lines.push(...add); lines.sort((a, b) => a.y - b.y);
  }
  const staves = [];
  const used = new Uint8Array(lines.length);
  for (let i = 0; i < lines.length && sp0 > 0; i++) {
    if (used[i]) continue;
    const pick = [i];
    for (let k = 1; k < 5; k++) {
      // predict from the first line (a beam lying on a line shifts that line's centre by a few
      // pixels; predicting from the previous line would carry the error on)
      const target = lines[pick[0]].y + k * sp0;
      let best = -1, bd = Math.max(1.5, sp0 * 0.3);
      for (let j = pick[k - 1] + 1; j < lines.length && lines[j].y < target + sp0; j++) {
        const d = Math.abs(lines[j].y - target); if (!used[j] && d <= bd) { bd = d; best = j; }
      }
      if (best < 0) break;
      pick.push(best);
    }
    // a beam or slur exactly one space above the staff looks like a sixth line: while the next evenly
    // spaced line below is longer than the first one picked, slide the window down (staff lines run
    // the full width of the system, beams do not)
    while (pick.length === 5) {
      const target = lines[pick[4]].y + sp0, tol = Math.max(1.5, sp0 * 0.2);
      let nx = -1; for (let j = pick[4] + 1; j < lines.length && lines[j].y < target + sp0; j++) if (!used[j] && Math.abs(lines[j].y - target) <= tol) { nx = j; break; }
      if (nx < 0 || lines[nx].len <= lines[pick[0]].len) break;
      pick.shift(); pick.push(nx);
    }
    if (pick.length === 5) {
      const ys = pick.map(j => lines[j].y);
      staves.push({ top: lines[pick[0]].y0, bottom: lines[pick[4]].y1, lines: ys, space: (ys[4] - ys[0]) / 4 });
      pick.forEach(j => { used[j] = 1; });
      // lines strictly inside the staff are spurious: mark them used
      for (let j = pick[0]; j <= pick[4]; j++) used[j] = 1;
    }
  }
  if (opts.debugLines) opts.debugLines.push({ sp0, lines: lines.map(l => [Math.round(l.y), Math.round(l.len)]), staves: staves.map(s => s.lines.map(Math.round)) });
  if (!staves.length) return { staffSpace: 0, systems: [] };
  const space = median(staves.map(s => s.space));

  // 3. Horizontal extent of each staff: columns where (nearly) all five lines are black.
  for (const st of staves) {
    const cover = new Uint8Array(w);
    for (let x = 0; x < w; x++) {
      let c = 0;
      for (const ly of st.lines) {
        // scanned lines bow and tilt by a few pixels: accept ink within a fifth of a staff space
        const y = Math.round(ly), tol = Math.max(1, Math.round(st.space * 0.2));
        for (let d = -tol; d <= tol; d++) { const yy = y + d; if (yy >= 0 && yy < h && B(x, yy)) { c++; break; } }
      }
      cover[x] = c >= 4 ? 1 : 0;
    }
    // longest run allowing gaps up to 1 staff space
    let bestA = 0, bestB = 0, a = -1, lastOn = -1;
    for (let x = 0; x <= w; x++) {
      if (x < w && cover[x]) { if (a < 0) a = x; lastOn = x; }
      else if (a >= 0 && (x === w || x - lastOn > space)) {
        if (lastOn - a > bestB - bestA) { bestA = a; bestB = lastOn; }
        a = -1;
      }
    }
    st.x0 = bestA; st.x1 = bestB;
  }

  // 4. Group staves into systems: staves joined by a vertical line near their left edge.
  const connected = (s1, s2) => {
    const xa = Math.min(s1.x0, s2.x0) - Math.round(space * 3), xb = Math.max(s1.x0, s2.x0) + Math.round(space * 1.5);
    const y0 = Math.round(s1.bottom) + 1, y1 = Math.round(s2.top) - 1;
    if (y1 <= y0) return true;
    for (let x = Math.max(0, xa); x <= Math.min(w - 1, xb); x++) {
      let c = 0; for (let y = y0; y <= y1; y++) c += faint(x, y) ? 1 : 0;
      if (c >= (y1 - y0 + 1) * 0.9) return true;
    }
    return false;
  };
  const systems = [];
  let cur = [staves[0]];
  for (let k = 1; k < staves.length; k++) {
    const forced = opts.stavesPerSystem > 0;
    const join = forced ? cur.length < opts.stavesPerSystem : connected(staves[k - 1], staves[k]);
    if (join) cur.push(staves[k]); else { systems.push(cur); cur = [staves[k]]; }
  }
  systems.push(cur);
  if (!(opts.stavesPerSystem > 0)) mergeStrays(systems);

  // 5. Barlines in each system.
  const pre = systems.map(sts => {
    const x0 = Math.min(...sts.map(s => s.x0)), x1 = Math.max(...sts.map(s => s.x1));
    const y0 = sts[0].top, y1 = sts[sts.length - 1].bottom;
    const isBar = new Uint8Array(w);
    const outer = Math.round(space * 0.8);
    // per staff and column: fraction of the staff height that is dark. Thin barlines in downscaled
    // scans are anti-aliased to grey and broken in places, and the staff's ends are only known to a
    // pixel or two, so test darkness (over two columns) between slightly inset ends.
    const cov = sts.map(st => {
      const tol = Math.max(1, Math.round(st.space * 0.2)), a = Math.round(st.top) + tol, b = Math.round(st.bottom) - tol;
      const c = new Float32Array(w);
      for (let x = Math.max(0, x0 - Math.round(space)); x <= x1; x++) { let n = 0; for (let y = a; y <= b; y++) n += faint(x, y) ? 1 : 0; c[x] = n / (b - a + 1); }
      return c;
    });
    // a scanned barline may lean by a pixel or two between staves
    const lean = globalThis.SF_BAR_LEAN ?? Math.max(1, Math.round(space * 0.15));
    // Calibrate on the system's opening line, which is printed like its barlines: crisp engraving
    // keeps the strict threshold, a faded or broken scan lowers it by as much as that line is broken.
    let ref = 0;
    for (let x = Math.max(0, x0 - Math.round(space)); x <= x0 + Math.round(space * 0.5); x++) ref = Math.max(ref, Math.min(...cov.map(c => c[x])));
    const minCov = globalThis.SF_BAR_COV ?? (ref >= 0.8 ? Math.max(0.8, Math.min(0.95, ref - 0.07)) : 0.95);
    for (let x = x0; x <= x1; x++) {
      let ok = true;
      for (const c of cov) {
        let m = 0; for (let d = -lean; d <= lean; d++) if (x + d >= x0 && x + d <= x1) m = Math.max(m, c[x + d]);
        if (m < minCov) { ok = false; break; }
      }
      if (ok && cov.length) { // the column itself must be part of the line in at least one staff
        let m = 0; for (const c of cov) m = Math.max(m, c[x]); if (m < minCov) ok = false;
      }
      if (!ok) continue;
      // barlines do not stick out of the system (stems usually do, at one end). A stem continues
      // unbroken past the outer staff line; a slur, pedal mark or text that merely passes over the
      // barline leaves white between itself and the staff, so test the whole stretch, not one row.
      const out = (ya, yb) => { if (ya < 0 || yb >= h) return false; let n = 0; for (let y = ya; y <= yb; y++) n += faint(x, y) ? 1 : 0; return n >= 0.85 * (yb - ya + 1); };
      if (out(Math.round(y0) - outer, Math.round(y0) - 2) || out(Math.round(y1) + 2, Math.round(y1) + outer)) ok = false;
      isBar[x] = ok ? 1 : 0;
    }
    // group adjacent columns, reject thick blobs (beams/noteheads) by checking width
    const runs = [];
    for (let x = x0; x <= x1; x++) {
      if (!isBar[x]) continue;
      let e = x; while (e + 1 <= x1 && isBar[e + 1]) e++;
      if (e - x + 1 <= space * 0.8) runs.push([x, e]);
      x = e;
    }
    // Barlines run unbroken through the gaps between the staves they join (the whole grand staff,
    // or each instrument group in a score); stems stop at their own staff. Learn which gaps the
    // barlines bridge (at least two candidates other than the opening line cross it), then keep only
    // candidates that are continuous through every such gap, allowing for printing breaks.
    const gapBridged = (g, xa, xe) => {
      const ya = Math.round(sts[g].bottom) + 1, yb = Math.round(sts[g + 1].top) - 1;
      if (yb < ya) return true;
      for (let x = Math.max(0, xa - lean); x <= Math.min(w - 1, xe + lean); x++) {
        let n = 0; for (let y = ya; y <= yb; y++) n += faint(x, y) ? 1 : 0;
        if (n >= (yb - ya + 1) * 0.8) return true;
      }
      return false;
    };
    const bridges = runs.map(([xa, xe]) => sts.slice(1).map((_, g) => gapBridged(g, xa, xe)));
    if (opts.debug) opts.debug.push({ y0, minCov, lean, runs, bridges, isBarCols: [...isBar.keys()].filter(x => isBar[x]).length });
    return { x0, x1, y0, y1, sts, runs, bridges };
  });
  // Barline style is the same across a page: pool the votes of all systems with the same number of
  // staves (a system holding a single bar has only its closing barline to vote with).
  const votes = new Map();
  for (const r of pre) {
    const v = votes.get(r.sts.length) || new Array(r.sts.length - 1).fill(0);
    r.runs.forEach(([xa], k) => { if (xa - r.x0 >= space * 1.5) r.bridges[k].forEach((b, g) => { if (b) v[g]++; }); });
    votes.set(r.sts.length, v);
  }
  // each known notehead belongs to the nearest system (ledger-line notes can come closer to the
  // neighbouring system than to their own staff's 6-space window allows for)
  const ownHeads = pre.map(() => []);
  for (const hd of opts.heads || []) {
    let best = -1, bd = space * 6;
    pre.forEach((r, k) => { const d = hd.y < r.y0 ? r.y0 - hd.y : hd.y > r.y1 ? hd.y - r.y1 : 0; if (d <= bd && hd.x > r.x0 - space && hd.x < r.x1 + space) { bd = d; best = k; } });
    if (best >= 0) ownHeads[best].push(hd);
  }
  const result = pre.map(({ x0, x1, y0, y1, sts, runs, bridges }, si) => {
    // with known noteheads, stems are rejected by the notehead test below instead (some programs draw
    // section double barlines staff by staff, without crossing the gaps)
    const barred = opts.heads && opts.heads.length ? [] : votes.get(sts.length).map(n => n >= 2);
    let cands = runs.filter((_, k) => barred.every((need, g) => !need || bridges[k][g])).map(([xa, xe]) => (xa + xe) / 2);
    // PDFs from notation software tell us where the noteheads are (opts.heads, from the music font):
    // a stem is attached at a notehead's left or right edge, a barline never touches one.
    if (opts.heads && opts.heads.length) {
      const sysHeads = ownHeads[si];
      // a head outside the staves (on ledger lines) only owns a stem that reaches it
      const reaches = (c, hd) => {
        const ya = hd.y < y0 ? Math.round(hd.y) : Math.round(y1), yb = hd.y < y0 ? Math.round(y0) : Math.round(hd.y);
        if (hd.y >= y0 && hd.y <= y1) return true;
        for (let x = Math.round(c) - 1; x <= Math.round(c) + 1; x++) {
          if (x < 0 || x >= w) continue;
          let n = 0; for (let y = Math.max(0, ya); y <= Math.min(h - 1, yb); y++) n += faint(x, y) ? 1 : 0;
          if (n >= 0.8 * (yb - ya + 1)) return true;
        }
        return false;
      };
      cands = cands.filter(c => !sysHeads.some(hd => !hd.rest && (Math.abs(c - hd.x) < space * 0.3 || Math.abs(c - hd.x - hd.w) < space * 0.3) && reaches(c, hd)));
    }
    // merge double / repeat barlines; drop the system's opening line
    // (one staff's extent can run into a bracket drawn close to it, so locate the opening line from
    // the median staff start)
    const xStart = Math.max(x0, median(sts.map(s => s.x0)));
    const merged = [];
    for (const c of cands) {
      if (c - xStart < space * 1.5) continue;
      if (merged.length && c - merged[merged.length - 1] < space * 1.6) merged[merged.length - 1] = c;
      else merged.push(c);
    }
    // the closing barline is the system end
    if (merged.length && x1 - merged[merged.length - 1] < space * 1.6) merged.pop();
    // a start-repeat sign right after the clef and key signature is not the end of a bar: with known
    // noteheads, drop a first "barline" that has no note before it
    const noteIn = (a, b) => ownHeads[si].some(hd => hd.x > a && hd.x < b);
    if (merged.length && opts.heads && opts.heads.length && !noteIn(x0, merged[0])) merged.shift();
    // likewise a barline followed only by a courtesy key or time signature at the end of the system
    // (kept short, in case the music font's rests are not known)
    if (merged.length && opts.heads && opts.heads.length && x1 - merged[merged.length - 1] < space * 8 && !noteIn(merged[merged.length - 1], x1)) merged.pop();
    return {
      x0, x1, y0, y1,
      staves: sts.map(s => ({ top: s.top, bottom: s.bottom })),
      barlines: merged.map(Math.round),
    };
  });
  return { staffSpace: space, systems: result };
}

// If most systems have k > 1 staves, merge neighbouring groups that add up to k when they are
// spaced like staves within a system (missing bracket / brace detection).
function mergeStrays(systems) {
  const sizes = systems.map(s => s.length);
  const count = new Map(); sizes.forEach(k => count.set(k, (count.get(k) || 0) + 1));
  const k = [...count.entries()].sort((a, b) => b[1] - a[1])[0][0];
  if (k < 2) return;
  const intra = [];
  for (const s of systems) if (s.length === k) for (let i = 1; i < s.length; i++) intra.push(s[i].top - s[i - 1].bottom);
  if (!intra.length) return;
  const maxIntra = Math.max(...intra) * 1.25;
  for (let i = 0; i + 1 < systems.length; i++) {
    const a = systems[i], b = systems[i + 1];
    if (a.length < k && a.length + b.length <= k && b[0].top - a[a.length - 1].bottom <= maxIntra) {
      systems.splice(i, 2, [...a, ...b]); i--;
    }
  }
}

function median(a) { const s = [...a].sort((x, y) => x - y); return s[Math.floor(s.length / 2)] || 0; }

// Turn per-page analysis into the project's systems/measures arrays (reading order).
export function buildLayout(pages, analyses) {
  const systems = [], measures = [];
  analyses.forEach((an, pi) => {
    for (const s of an.systems) {
      systems.push({ page: pi, x0: s.x0, y0: s.y0, x1: s.x1, y1: s.y1, staves: s.staves, space: an.staffSpace });
      const si = systems.length - 1;
      const bounds = [s.x0, ...s.barlines, s.x1];
      for (let k = 0; k + 1 < bounds.length; k++) measures.push({ system: si, x0: bounds[k], x1: bounds[k + 1] });
    }
  });
  return { systems, measures };
}

// Re-split measures so that each system holds the number of measures the symbolic score says it has
// (MusicXML <print new-system>). Detected barlines are kept where the count matches; otherwise
// measures are spread evenly by duration.
export function fitMeasuresToScore(project, score) {
  const groups = [];
  score.measures.forEach((m, i) => { if (i === 0 || m.newSystem) groups.push([]); groups[groups.length - 1].push(m); });
  if (groups.length !== project.systems.length) return { ok: false, msg: `Score has ${groups.length} systems, image has ${project.systems.length}` };
  const measures = [];
  groups.forEach((g, si) => {
    const sys = project.systems[si];
    const existing = project.measures.filter(m => m.system === si);
    if (existing.length === g.length) { measures.push(...existing.map(m => ({ ...m }))); return; }
    const head = Math.min(sys.space * 6, (sys.x1 - sys.x0) * 0.12); // clef/key signature area belongs to the first measure
    const total = g.reduce((a, m) => a + m.durQ, 0);
    let x = sys.x0 + head;
    g.forEach((m, k) => {
      const wdt = (sys.x1 - sys.x0 - head) * m.durQ / total;
      measures.push({ system: si, x0: k === 0 ? sys.x0 : x, x1: x + wdt });
      x += wdt;
    });
  });
  project.measures = measures;
  return { ok: true };
}
