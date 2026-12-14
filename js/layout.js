// Score page loading (PDF via pdf.js, or bitmap images) and layout analysis:
// staff lines -> staves -> systems -> barlines -> measures.

import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';
pdfjs.GlobalWorkerOptions.workerSrc = new URL('../vendor/pdfjs/pdf.worker.min.mjs', import.meta.url).href;

const TARGET_WIDTH = 2200; // pages are rasterised to roughly this many pixels wide

export async function loadScoreFiles(files, onProgress = () => {}) {
  const pages = [];
  for (const file of files) {
    if (file.type === 'application/pdf' || /\.pdf$/i.test(file.name)) {
      const pdf = await pdfjs.getDocument({ fontExtraProperties: true, // keeps font names (the music font is told by name)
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
        pages.push({ canvas: straight, name: `${file.name} p${i}`, glyphs, segs: glyphs.segs || [] });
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
    let ctm = vp.transform.slice(), stack = [], lw = 1;
    // straight horizontal and vertical strokes and thin filled rectangles (staff lines, barlines,
    // stems, ledger lines), in page pixels: {x0, y0, x1, y1, w} with x0 <= x1, y0 <= y1
    const segs = [];
    const P = pdfjs.DrawOPS || { moveTo: 0, lineTo: 1, curveTo: 2, quadraticCurveTo: 3, closePath: 4 };
    const strokeOps = new Set([O.stroke, O.closeStroke, O.fillStroke, O.eoFillStroke, O.closeFillStroke, O.closeEOFillStroke]);
    const fillOps = new Set([O.fill, O.eoFill, O.fillStroke, O.eoFillStroke, O.closeFillStroke, O.closeEOFillStroke]);
    const addSeg = (ax, ay, bx, by, wd) => {
      const dx = Math.abs(bx - ax), dy = Math.abs(by - ay);
      if (dy <= Math.max(0.5, dx * 0.01) || dx <= Math.max(0.5, dy * 0.01))
        segs.push({ x0: Math.min(ax, bx), y0: Math.min(ay, by), x1: Math.max(ax, bx), y1: Math.max(ay, by), w: wd });
    };
    const pathSegs = (op, data) => {
      if (!data) return;
      const sc = Math.sqrt(Math.abs(ctm[0] * ctm[3] - ctm[1] * ctm[2])) || 1;
      const T = (x, y) => [ctm[0] * x + ctm[2] * y + ctm[4], ctm[1] * x + ctm[3] * y + ctm[5]];
      const subs = []; let cur = null, bad = false;
      for (let k = 0; k < data.length;) {
        const c = data[k++];
        if (c === P.moveTo) { cur = { pts: [T(data[k], data[k + 1])], bad: false }; subs.push(cur); k += 2; }
        else if (c === P.lineTo) { if (cur) cur.pts.push(T(data[k], data[k + 1])); k += 2; }
        else if (c === P.curveTo) { if (cur) cur.bad = true; k += 6; }
        else if (c === P.quadraticCurveTo) { if (cur) cur.bad = true; k += 4; }
        else if (c === P.closePath) { if (cur) cur.closed = true; }
        else { bad = true; break; }
      }
      if (bad) return;
      for (const sp of subs) {
        if (sp.bad) continue;
        if (strokeOps.has(op)) for (let k = 1; k < sp.pts.length; k++) addSeg(sp.pts[k - 1][0], sp.pts[k - 1][1], sp.pts[k][0], sp.pts[k][1], lw * sc);
        if (fillOps.has(op) && sp.pts.length >= 4 && sp.pts.length <= 5) {
          const xs = sp.pts.map(p => p[0]), ys = sp.pts.map(p => p[1]);
          const xa = Math.min(...xs), xb = Math.max(...xs), ya = Math.min(...ys), yb = Math.max(...ys);
          if (!sp.pts.every(p => (Math.abs(p[0] - xa) < 0.2 || Math.abs(p[0] - xb) < 0.2) && (Math.abs(p[1] - ya) < 0.2 || Math.abs(p[1] - yb) < 0.2))) continue;
          if (xb - xa >= yb - ya) addSeg(xa, (ya + yb) / 2, xb, (ya + yb) / 2, yb - ya); else addSeg((xa + xb) / 2, ya, (xa + xb) / 2, yb, xb - xa);
        }
      }
    };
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
      if (f === O.save) stack.push([ctm, lw]);
      else if (f === O.restore) { const t = stack.pop(); if (t) [ctm, lw] = t; }
      else if (f === O.setLineWidth) lw = a[0];
      else if (f === O.setGState) { for (const [k, v] of a[0] || []) if (k === 'LW') lw = v; }
      else if (f === O.constructPath) pathSegs(a[0], a[1] && a[1][0]);
      else if (f === O.transform) ctm = mul(a, ctm);
      else if (f === O.paintFormXObjectBegin) { stack.push([ctm, lw]); if (a && a[0]) ctm = mul(a[0], ctm); }
      else if (f === O.paintFormXObjectEnd) { const t = stack.pop(); if (t) [ctm, lw] = t; }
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
    out.segs = segs;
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

export function binarize(canvas) {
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
  // Scans: paper with noise and blurred thin lines that Otsu's threshold (between paper and solid
  // ink) loses. Average 3 pixels along the row (keeps horizontal lines, lowers the noise) and use a
  // threshold just below the paper level instead. Clean renders (no paper noise) keep Otsu's.
  let P = 128; for (let t = 129; t < 256; t++) if (hist[t] > hist[P]) P = t;
  let lo = P; while (lo > 0 && hist[lo - 1] > hist[P] / 2) lo--;
  const sigma = (P - lo) / 1.18; // half width at half maximum of the paper peak, on the dark side
  if (sigma >= 1 || P <= 252) {
    const sm = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) { const r = y * w; sm[r] = lum[r]; sm[r + w - 1] = lum[r + w - 1]; for (let x = 1; x < w - 1; x++) sm[r + x] = (lum[r + x - 1] + lum[r + x] + lum[r + x + 1]) / 3; }
    let n = 0, K = 0; const cut = lum.length * 0.01; for (let t = 0; t < 256; t++) { n += hist[t]; if (n >= cut) { K = t; break; } }
    const t2 = Math.min(P - 4 * sigma / Math.sqrt(3), P - 0.25 * (P - K));
    if (globalThis.SF_BIN_LOG) globalThis.SF_BIN_LOG.push({ P, sigma, K, thr, t2 });
    if (t2 > thr) {
      // a thin line that falls between two pixel rows is two light rows: count a pixel as ink also when it
      // and its upper or lower neighbour are together as dark as one ink pixel
      const T = P - t2, bin = new Uint8Array(w * h);
      for (let i = 0; i < bin.length; i++) {
        const d = P - sm[i];
        if (d >= T) { bin[i] = 1; continue; }
        if (d < T * 0.4) continue;
        const du = i >= w ? P - sm[i - w] : 0, dd = i + w < bin.length ? P - sm[i + w] : 0;
        if (d + Math.max(du, dd) >= T * 1.5) bin[i] = 1;
      }
      return { bin, lum, w, h, scan: true };
    }
  }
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
  // loose: a row also counts ink in the rows just above and below it, so a line that runs at a slight slant
  // (a bowed scan) and steps from one pixel row to the next still reads as one long run
  const longRows = loose => {
    const r = new Float32Array(h);
    for (let y = 0; y < h; y++) {
      let run = 0, total = 0, gap = 0;
      const row = y * w, up = loose && y > 0 ? row - w : row, dn = loose && y + 1 < h ? row + w : row;
      for (let x = 0; x < w; x++) {
        if (bin[row + x] || bin[up + x] || bin[dn + x]) { run++; gap = 0; }
        else if (run > 0 && gap < 2) { gap++; } // tolerate tiny breaks
        else { if (run > w * 0.04) total += run; run = 0; gap = 0; }
      }
      if (run > w * 0.04) total += run;
      r[y] = total;
    }
    return r;
  };
  const rowLong = longRows(false);
  const maxRow = Math.max(...rowLong);
  const rowThr = Math.max(w * 0.15, maxRow * 0.35);
  const findLines = (rl, lines, bands) => {
    for (let y = 0; y < h; y++) {
      if (rl[y] >= rowThr) {
        let y1 = y; while (y1 + 1 < h && rl[y1 + 1] >= rowThr) y1++;
        let len = 0; for (let k = y; k <= y1; k++) len = Math.max(len, rl[k]);
        if (y1 - y < 12) lines.push({ y: (y + y1) / 2, y0: y, y1, len });
        else if (bands) bands.push({ y0: y, y1, len }); // a long beam or hairpin lying on staff lines
        y = y1;
      }
    }
  };
  const lines = [], bands = []; // {y (center), y0, y1}
  findLines(rowLong, lines, bands);
  // slanted lines found only by the loose test are added where no line was found; they rank below every
  // line found the strict way (len 0) when a staff's five lines are chosen, so a slanted beam next to a
  // staff cannot displace one of its lines
  { const lz = []; findLines(longRows(true), lz, null);
    for (const l of lz) if (!lines.some(m => Math.abs(m.y - l.y) < 4) && l.y1 - l.y0 < 8) lines.push({ ...l, len: 0, loose: true });
    lines.sort((a, b) => a.y - b.y); }

  // 2. Group lines into 5-line staves with consistent spacing.
  // The dominant gap between consecutive line rows is the staff space; spurious long lines
  // (hairpins, beams, slurs over the staff) are skipped by looking for lines at multiples of it.
  const gaps = [], strict = lines.filter(l => !l.loose);
  for (let k = 1; k < strict.length; k++) { const d = strict[k].y - strict[k - 1].y; if (d > 3 && d < h / 20) gaps.push(Math.round(d)); }
  const hist = new Map(); for (const g of gaps) for (const v of [g - 1, g, g + 1]) hist.set(v, (hist.get(v) || 0) + (v === g ? 2 : 1));
  let sp0 = 0, bestC = 0; for (const [v, c] of hist) if (c > bestC) { bestC = c; sp0 = v; }
  // refine to a fraction of a pixel: lines are predicted up to four spaces from a staff's first line
  { const near = gaps.filter(g => Math.abs(g - sp0) <= 1); if (near.length) { const fl = strict.slice(1).map((l, k) => l.y - strict[k].y).filter(d => Math.abs(d - sp0) <= 1.5); if (fl.length) sp0 = fl.reduce((a, b) => a + b, 0) / fl.length; } }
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
  // PDFs from notation software draw staff lines and barlines as vector strokes: use their exact
  // coordinates instead of the pixels when the page has them (opts.segs, from pageGlyphs)
  const vecStaves = opts.segs && opts.segs.length ? vectorStaves(opts.segs, w) : [];
  if (vecStaves.length) staves.splice(0, staves.length, ...vecStaves);
  if (!staves.length) return { staffSpace: 0, systems: [] };
  const space = median(staves.map(s => s.space));

  // 3. Horizontal extent of each staff: columns where (nearly) all five lines are black.
  for (const st of staves) {
    if (st.vec) continue; // extent already known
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
    // Pages curve near the binding and scans bow: past the core run the lines can drift further than the
    // tolerance. Follow them outwards column by column, letting the expected line positions move by up to a
    // pixel per column (to where the five lines are darkest), across gaps of up to a staff space.
    const tolF = Math.max(1, Math.round(st.space * 0.2));
    const ink = (xx, d) => { let c = 0; for (const ly of st.lines) { const y = Math.round(ly + d); if ((y >= 1 && y < h - 1) && (B(xx, y) || B(xx, y - 1) || B(xx, y + 1))) c++; } return c; };
    const follow = (x, step) => {
      // lock on where the lines are at the end of the core run, then track them
      let dy = 0, bc = -1, last = x;
      for (let d = -tolF; d <= tolF; d++) { const c = ink(x, d) * 10 - Math.abs(d); if (c > bc) { bc = c; dy = d; } }
      for (let xx = x + step; xx >= 0 && xx < w && Math.abs(xx - last) <= space; xx += step) {
        let best = dy; bc = -1;
        for (const d of [dy, dy - 1, dy + 1]) { const c = ink(xx, d); if (c > bc) { bc = c; best = d; } }
        if (bc >= 4 && Math.abs(best) <= space) { dy = best; last = xx; }
      }
      return last;
    };
    st.x0 = bestB > bestA ? Math.min(bestA, follow(bestA, -1)) : bestA;
    st.x1 = bestB > bestA ? Math.max(bestB, follow(bestB, 1)) : bestB;
  }

  // 4. Group staves into systems: staves joined by a vertical line near their left edge.
  const connected = (s1, s2) => {
    const xa = Math.min(s1.x0, s2.x0) - Math.round(space * 3), xb = Math.max(s1.x0, s2.x0) + Math.round(space * 1.5);
    const y0 = Math.round(s1.bottom) + 1, y1 = Math.round(s2.top) - 1;
    if (y1 <= y0) return true;
    if (s1.vec && opts.segs.some(g => g.x1 - g.x0 < 1 && g.x0 >= xa && g.x0 <= xb && g.y0 <= y0 + 1 && g.y1 >= y1 - 1)) return true;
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
    if (vecStaves.length) { // barlines straight from the vector strokes
      const xs = vectorBarlines(opts.segs, sts, space, x0, x1);
      return { x0, x1, y0, y1, sts, runs: xs.map(x => [x, x]), bridges: xs.map(() => sts.slice(1).map(() => true)) };
    }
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
      // in a system of three or more staves one staff may show a print break (the rest must be whole)
      let ok = true, weak = sts.length >= 3 ? 1 : 0;
      for (const c of cov) {
        let m = 0; for (let d = -lean; d <= lean; d++) if (x + d >= x0 && x + d <= x1) m = Math.max(m, c[x + d]);
        if (m < minCov && !(m >= 0.6 && weak-- > 0)) { ok = false; break; }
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
      // a thick or a double/repeat barline is wider: allowed where it can be checked through the gaps between staves
      if (e - x + 1 <= space * (sts.length >= 2 ? 2 : 0.8)) runs.push([x, e]);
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
    // shape of a candidate inside the staves, row by row (staff-line rows skipped): the dark run through its
    // middle. A barline is a straight stroke about a line thick; a time signature's "1" is thicker, an
    // arpeggio's wavy line sways from side to side.
    const shape = (xa, xe) => {
      const xm = Math.round((xa + xe) / 2), lim = Math.round(space * 0.8), ws = [], cs = [];
      let head = 0; // the longest stretch of rows (in spaces) with a notehead-wide blob on one side of the stroke
      for (const st of sts) {
        const lt = Math.max(1, Math.round(st.space * 0.12)), pts = [];
        let wideFrom = null;
        for (let y = Math.round(st.top) + lt + 1; y <= Math.round(st.bottom) - lt - 1; y++) {
          if (st.lines && st.lines.some(ly => Math.abs(y - ly) <= lt)) continue;
          let c = -1; for (let d = 0; d <= Math.max(2, lean) && c < 0; d++) { if (faint(xm + d, y)) c = xm + d; else if (faint(xm - d, y)) c = xm - d; }
          if (c < 0) { wideFrom = null; continue; }
          let a = c, b = c; while (c - a < lim && faint(a - 1, y)) a--; while (b - c < lim && faint(b + 1, y)) b++;
          ws.push(b - a + 1); pts.push([y, (a + b) / 2]);
          // a notehead sits on one side of its stem; a tie, slur or beam crossing a barline runs on both sides
          if (Math.max(xm - a, b - xm) >= space * 0.7 && Math.min(xm - a, b - xm) <= space * 0.3) { if (wideFrom === null) wideFrom = y; head = Math.max(head, (y - wideFrom + 1) / space); } else wideFrom = null;
        }
        // sway: deviation of the row centres from a straight line through this staff
        if (pts.length > 4) {
          const n = pts.length, my = pts.reduce((q, p) => q + p[0], 0) / n, mx = pts.reduce((q, p) => q + p[1], 0) / n;
          let sxy = 0, syy = 0; for (const [y, x] of pts) { sxy += (y - my) * (x - mx); syy += (y - my) ** 2; }
          const k = syy ? sxy / syy : 0; for (const [y, x] of pts) cs.push(Math.abs(x - mx - k * (y - my)));
        }
      }
      const med = v => { const q = [...v].sort((a, b) => a - b); return q.length ? q[q.length >> 1] : 0; };
      return { width: med(ws) / space, sway: cs.length ? cs.reduce((a, b) => a + b, 0) / cs.length / space : 0, head };
    };
    // inside the system only (its opening and closing lines are handled below)
    const shapes = runs.map(([xa, xe]) => shape(xa, xe));
    if (!globalThis.SF_NO_BARSHAPE) for (let k = runs.length - 1; k >= 0; k--) {
      const [xa, xe] = runs[k], q = shapes[k];
      if (xa - x0 < space * 1.5 || x1 - xe < space * 1.6) continue;
      let bad = q.width > 0.55 || q.sway > 0.075 || q.head >= 0.5;
      if (xe - xa + 1 > space * 0.8) {
        // a double, thick or repeat barline: one or two strokes, each straight, the thick one up to 0.8 space wide
        const strokes = [];
        for (let x = xa; x <= xe; x++) {
          if (Math.min(...cov.map(c => c[x])) < minCov * 0.85) continue;
          let e = x; while (e + 1 <= xe && Math.min(...cov.map(c => c[e + 1])) >= minCov * 0.85) e++;
          strokes.push([x, e]); x = e;
        }
        // (anti-aliasing joins the strokes, so they are measured together, centred on the pair)
        const r = strokes.length && strokes.length <= 2 ? shape(strokes[0][0], strokes[strokes.length - 1][1]) : null;
        const span = r && strokes[strokes.length - 1][1] - strokes[0][0] + 1;
        bad = !r || span > space * 1.3 || r.width > span / space + 0.3 || r.sway > 0.075 || r.head >= 0.5;
      }
      if (bad) { runs.splice(k, 1); shapes.splice(k, 1); bridges.splice(k, 1); }
    }
    if (opts.debug) opts.debug.push({ y0, minCov, lean, runs, bridges, shapes: shapes.map(q => [+q.width.toFixed(2), +q.sway.toFixed(3), +q.head.toFixed(2)]), space, isBarCols: [...isBar.keys()].filter(x => isBar[x]).length });
    return { x0, x1, y0, y1, sts, runs, bridges, cov, minCov, shape };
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
  const result = pre.map(({ x0, x1, y0, y1, sts, runs, bridges, cov, minCov, shape }, si) => {
    // with known noteheads, stems are rejected by the notehead test below instead (some programs draw
    // section double barlines staff by staff, without crossing the gaps)
    // (heads found in a scan's image, opts.approxHeads, are not exact enough for that: keep the image tests)
    const exactHeads = opts.heads && opts.heads.length && !opts.approxHeads;
    const barred = exactHeads ? [] : votes.get(sts.length).map(n => n >= 2);
    let cands = runs.filter((_, k) => barred.every((need, g) => !need || bridges[k][g])).map(([xa, xe]) => (xa + xe) / 2);
    // section double barlines are sometimes drawn staff by staff, without crossing the gaps: keep a line
    // through every staff that has a second thin line a fraction of a space beside it in some staff
    // (white between the two), both stopping at the staff edges, where chord stems run on. Not near
    // the system end, where a courtesy time signature's strokes could pass for the second line.
    if (barred.some(Boolean)) {
      // a line that stops at the staff's edges in every staff (a stem runs on past one of them)
      const clean = (xa, xe) => sts.every(st => {
        for (const y of [Math.round(st.top - space * 0.5), Math.round(st.bottom + space * 0.5)])
          for (let x = xa - 1; x <= xe + 1; x++) if (y >= 0 && y < h && x >= 0 && x < w && faint(x, y)) return false;
        return true;
      });
      // the second line of the pair, in some staff: [xa, xe] of the twin, or null
      const twin = (xa, xe) => {
        for (const c of cov) for (const dir of [-1, 1]) {
          const from = dir < 0 ? xa : xe;
          let gap = false;
          for (let d = 1; d <= Math.round(space * 0.8); d++) {
            const x = from + dir * d; if (x < x0 || x > x1) break;
            if (c[x] < 0.3) gap = true;
            else if (gap && d >= space * 0.2 && c[x] >= minCov) { let e = x; while (c[e + dir] >= minCov && Math.abs(e - x) < space * 0.5) e += dir; return dir < 0 ? [e, x] : [x, e]; }
          }
        }
        return null;
      };
      runs.forEach(([xa, xe]) => {
        const m = (xa + xe) / 2;
        if (xa - x0 < space * 1.5 || x1 - xe < space * 9 || cands.includes(m) || !clean(xa, xe)) return;
        const tw = twin(xa, xe);
        if (tw && clean(tw[0], tw[1])) cands.push(m);
      });
      cands.sort((a, b) => a - b);
    }
    // PDFs from notation software tell us where the noteheads are (opts.heads, from the music font):
    // a stem is attached at a notehead's left or right edge, a barline never touches one.
    if (exactHeads) {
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
    if (opts.debug && opts.debug[si]) Object.assign(opts.debug[si], { barred, cands: cands.map(Math.round) });
    const noteAfter = xa => ownHeads[si].some(hd => hd.x > xa && hd.x < x1);
    // (a stack of time signature digits can fill the staff's height too, but is no thin straight line)
    const straight = x => { if (!shape || globalThis.SF_NO_BARSHAPE) return true; const q = shape(x, x); return q.width <= 0.55 && q.sway <= 0.075; };
    // is there a line through every staff at the right end of the system (a closing or final barline)?
    const closedAtEnd = () => {
      for (let x = Math.max(0, Math.round(x1 - space * 1.5)); x <= Math.min(w - 1, Math.round(x1 + space * 0.5)); x++) {
        if (sts.every(st => { const a = Math.round(st.top) + 1, b = Math.round(st.bottom) - 1; let n = 0; for (let y = a; y <= b; y++) n += faint(x, y) ? 1 : 0; return n >= (b - a + 1) * 0.97; }) && straight(x)) return true;
      }
      return false;
    };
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
    // A courtesy key or time signature at the end of a line follows the last barline, and the staff
    // lines run on past it with no closing barline. A short stretch after the last barline that is
    // not closed by a barline is that courtesy signature, not a bar. (Heads found in a scan's image can be
    // that signature's digits or accidentals: only exact heads, from a PDF's music font, say otherwise.)
    else if (!globalThis.SF_NOCOURTESY && merged.length && x1 - merged[merged.length - 1] < space * 9 && !closedAtEnd() && !(exactHeads && noteAfter(merged[merged.length - 1]))) merged.pop();
    // a start-repeat sign right after the clef and key signature is not the end of a bar: with known
    // noteheads, drop a first "barline" that has no note before it
    const noteIn = (a, b) => ownHeads[si].some(hd => hd.x > a && hd.x < b);
    if (merged.length && opts.heads && opts.heads.length && !noteIn(x0, merged[0])) merged.shift();
    // likewise a barline followed only by a courtesy key or time signature at the end of the system
    // (kept short, in case the music font's rests are not known)
    if (merged.length && opts.heads && opts.heads.length && x1 - merged[merged.length - 1] < space * 8 && !noteIn(merged[merged.length - 1], x1)) merged.pop();
    // where the music starts, after the clef, key and time signature (the cursor starts there)
    const firstEnd = merged.length ? merged[0] : x1;
    let musicX = null;
    const own = ownHeads[si].filter(hd => hd.x > xStart + space && hd.x < firstEnd);
    if (own.length) musicX = Math.min(...own.map(hd => hd.x)) - space * 0.5;
    else {
      // image only: the first gap of a staff space or more, across all staves, after the clef
      const lt = Math.max(1, Math.round(space * 0.15));
      const ink = x => sts.some(st => {
        for (let y = Math.round(st.top) - lt; y <= Math.round(st.bottom) + lt; y++)
          if (y >= 0 && y < h && B(x, y) && !st.lines.some(ly => Math.abs(y - ly) <= lt)) return true;
        return false;
      });
      let seen = 0, gap = 0;
      for (let x = Math.round(xStart + space * 0.5); x < Math.min(firstEnd, xStart + space * 14); x++) {
        if (ink(x)) { if (gap >= space * 0.9 && seen >= space * 1.5) { musicX = x - space * 0.5; break; } seen++; gap = 0; } else gap++;
      }
    }
    if (musicX !== null && (musicX - x0 > (firstEnd - x0) * 0.6 || musicX <= x0)) musicX = null;
    return {
      x0, x1, y0, y1,
      staves: sts.map(s => ({ top: s.top, bottom: s.bottom })),
      barlines: merged.map(Math.round),
      musicX: musicX === null ? null : Math.round(musicX),
    };
  });
  // systems without a clear gap after the key signature: use the width found on the page's other
  // systems (the clef and key signature are usually the same on every line)
  const leads = result.filter(r => r.musicX != null).map(r => r.musicX - r.x0);
  if (leads.length) {
    const lead = median(leads);
    for (const r of result) if (r.musicX == null && r.x0 + lead < (r.barlines[0] ?? r.x1) - space) r.musicX = Math.round(r.x0 + lead);
  }
  return { staffSpace: space, systems: result };
}

// Five evenly spaced long horizontal strokes with the same extent make a staff.
function vectorStaves(segs, pageW) {
  const hs = segs.filter(g => g.y1 - g.y0 < 0.75 && g.x1 - g.x0 > 1).map(g => ({ y: (g.y0 + g.y1) / 2, x0: g.x0, x1: g.x1, w: g.w }))
    .sort((a, b) => a.y - b.y || a.x0 - b.x0);
  // leave out flat beams (thicker than most horizontal strokes, which are staff and ledger lines)
  const medW = median(hs.map(g => g.w));
  for (let k = hs.length - 1; k >= 0; k--) if (hs[k].w > medW * 2.5) hs.splice(k, 1);
  // join the pieces of one line (some programs draw staff lines bar by bar)
  const rows = [];
  for (let i = 0; i < hs.length;) {
    let j = i; while (j + 1 < hs.length && hs[j + 1].y - hs[i].y < 0.6) j++;
    const same = hs.slice(i, j + 1).sort((a, b) => a.x0 - b.x0);
    let r = null;
    for (const g of same) {
      if (r && g.x0 <= r.x1 + 3) { r.x1 = Math.max(r.x1, g.x1); r.w = Math.min(r.w, g.w); }
      else { r = { ...g }; rows.push(r); }
    }
    i = j + 1;
  }
  const L = rows.filter(r => r.x1 - r.x0 > pageW * 0.12).sort((a, b) => a.y - b.y);
  const staves = [], used = new Uint8Array(L.length);
  for (let i = 0; i < L.length; i++) {
    if (used[i]) continue;
    const same = (a, b) => Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0) >= 0.95 * Math.max(a.x1 - a.x0, b.x1 - b.x0);
    const pick = [i];
    for (let j = i + 1; j < L.length && pick.length < 5; j++) {
      if (used[j] || !same(L[i], L[j])) continue;
      const d = L[j].y - L[pick[pick.length - 1]].y, d0 = pick.length > 1 ? L[pick[1]].y - L[pick[0]].y : d;
      if (d < 2) continue;
      if (pick.length > 1 && Math.abs(d - d0) > Math.max(0.6, d0 * 0.06)) break;
      if (pick.length === 1 && d > pageW * 0.04) break;
      pick.push(j);
    }
    if (pick.length < 5) continue;
    const ls = pick.map(j => L[j]), sp = (ls[4].y - ls[0].y) / 4;
    if (ls.some(l => l.w > sp * 0.3)) continue; // flat beams, not lines
    pick.forEach(j => { used[j] = 1; });
    staves.push({ top: ls[0].y - ls[0].w / 2, bottom: ls[4].y + ls[4].w / 2, lines: ls.map(l => l.y), space: sp,
      x0: median(ls.map(l => l.x0)), x1: median(ls.map(l => l.x1)), vec: true });
  }
  return staves.sort((a, b) => a.top - b.top);
}

// Vertical strokes at one x that together cover every staff of the system, each piece starting at a
// staff's top line and ending at a staff's bottom line (stems end wherever their note or beam is).
function vectorBarlines(segs, sts, space, x0, x1) {
  const tol = space * 0.3, yTop = sts[0].lines[0] - tol, yBot = sts[sts.length - 1].lines[4] + tol;
  // (a stroke may also run from one staff's edge to the next staff's, across the gap)
  const atEdge = y => sts.some(s => Math.abs(y - s.lines[0]) <= tol || Math.abs(y - s.lines[4]) <= tol);
  const atTop = atEdge, atBot = atEdge;
  const vs = segs.filter(g => g.x1 - g.x0 < 1 && g.x0 > x0 - space && g.x0 < x1 + space && g.y1 > yTop && g.y0 < yBot && g.y1 - g.y0 > space && atTop(g.y0) && atBot(g.y1))
    .sort((a, b) => a.x0 - b.x0);
  const out = [];
  for (let i = 0; i < vs.length;) {
    let j = i; while (j + 1 < vs.length && vs[j + 1].x0 - vs[j].x0 <= 1) j++;
    const cl = vs.slice(i, j + 1).sort((a, b) => a.y0 - b.y0);
    const ivs = [];
    for (const g of cl) { const l = ivs[ivs.length - 1]; if (l && g.y0 <= l.y1 + 1.5) l.y1 = Math.max(l.y1, g.y1); else ivs.push({ y0: g.y0, y1: g.y1 }); }
    if (sts.every(s => ivs.some(iv => iv.y0 <= s.lines[0] + tol && iv.y1 >= s.lines[4] - tol))) out.push(cl.reduce((a, g) => a + g.x0, 0) / cl.length);
    i = j + 1;
  }
  return out;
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
      systems.push({ page: pi, x0: s.x0, y0: s.y0, x1: s.x1, y1: s.y1, staves: s.staves, space: an.staffSpace, musicX: s.musicX ?? null });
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
