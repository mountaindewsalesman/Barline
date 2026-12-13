// Frame compositor: draws the video frame for time t into a 2D context.
//
// project = { pages:[{canvas}], systems:[{page,x0,y0,x1,y1,space}], measures:[{system,x0,x1}],
//             events:[{measure,t}], endTime, settings }

export const DEFAULT_SETTINGS = {
  width: 1920, height: 1080, fps: 30,
  mode: 'lines',            // 'lines' | 'scroll'
  lines: 'auto',            // 'auto' | number of systems visible at once
  lineMode: 'staggered',    // 'staggered' (half-page turns) | 'paged' | 'rolling'
  margin: 0.04,             // fraction of the frame kept free on each side
  padding: 1.0,             // margin around a system's printed marks, in staff spaces
  cropGap: 3,               // white space (staff spaces) that ends a system's marks above/below it
  columns: 'auto',          // 'auto' | number of lines side by side (tall orchestral systems)
  cursor: 'both',           // 'bar' | 'box' | 'both' | 'none'
  cursorColor: '#e0245e', cursorWidth: 4,
  boxColor: 'rgba(255, 200, 0, 0.25)',
  background: '#ffffff',
  dimOthers: false,
  scrollStretch: false,     // scroll mode: stretch measures so the score moves at constant speed
  scrollSpeed: 220,         // px per second at 1080p when stretching
  playhead: 0.33,           // scroll mode: playhead position across the frame
  scrollHeight: 0.55,       // scroll mode: height of the strip relative to the frame
};

// ---------------------------------------------------------------- timing helpers

export function eventIndexAt(events, t) {
  let lo = 0, hi = events.length - 1, k = -1;
  while (lo <= hi) { const mid = (lo + hi) >> 1; if (events[mid].t <= t) { k = mid; lo = mid + 1; } else hi = mid - 1; }
  return k;
}

export function eventEnd(project, k) {
  const ev = project.events;
  const nx = k + 1 < ev.length ? ev[k + 1].t : Math.max(ev[k].t + 0.5, project.endTime || ev[k].t + 2);
  // e.end: the measure finished before a pause (or the end); the cursor waits at its barline until the next one
  const end = ev[k].end;
  return end > ev[k].t + 0.05 && end < nx ? end : nx;
}

// position in the score at time t: { k, measure, frac }
export function scorePosition(project, t) {
  const ev = project.events;
  if (!ev.length) return null;
  let k = eventIndexAt(ev, t);
  if (k < 0) return { k: 0, measure: ev[0].measure, frac: 0, before: true };
  const a = ev[k].t, b = eventEnd(project, k);
  return { k, measure: ev[k].measure, frac: Math.min(1, Math.max(0, (t - a) / (b - a))) };
}

// Consecutive events on the same system form a "visit" (one line shown in the video).
export function computeVisits(project) {
  const visits = [];
  project.events.forEach((e, k) => {
    const m = project.measures[e.measure]; if (!m) return;
    const last = visits[visits.length - 1];
    if (last && last.system === m.system && project.measures[project.events[k - 1].measure].x0 <= m.x0) { last.lastEvent = k; }
    else visits.push({ system: m.system, firstEvent: k, lastEvent: k });
  });
  for (const v of visits) v.start = project.events[v.firstEvent].t;
  return visits;
}

// Dark-pixel mask of a page, computed once per canvas.
const inkMasks = new WeakMap();
function inkMask(canvas) {
  let m = inkMasks.get(canvas);
  if (!m) {
    const w = canvas.width, h = canvas.height, d = canvas.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, w, h).data;
    const dark = new Uint8Array(w * h);
    for (let i = 0; i < w * h; i++) dark[i] = d[i * 4] * 0.3 + d[i * 4 + 1] * 0.59 + d[i * 4 + 2] * 0.11 < 160 && d[i * 4 + 3] > 128 ? 1 : 0;
    m = { w, h, dark }; inkMasks.set(canvas, m);
  }
  return m;
}
const rowInk = (m, y, xa, xb) => { let n = 0; const o = y * m.w; for (let x = xa; x < xb; x++) n += m.dark[o + x]; return n; };

// Vertical extent of what belongs to a system: everything printed above and below its staves (high
// and low notes with their stems and ledger lines, slurs, dynamics, tempo and expression marks) up to
// the first clear white band, and never past the emptiest band between it and the next system.
const extentCache = new WeakMap();
function systemExtent(project, s, prev, next) {
  const gapSp = project.settings.cropGap ?? 3;
  const canvas = project.pages[s.page].canvas, key = [s.x0, s.x1, s.y0, s.y1, prev && prev.y1, next && next.y0, gapSp].join();
  let c = extentCache.get(s); if (c && c.key === key && c.canvas === canvas) return c;
  const m = inkMask(canvas), sp = s.space || 10;
  const xa = Math.max(0, Math.round(s.x0)), xb = Math.min(m.w, Math.round(s.x1));
  const thr = Math.max(2, (xb - xa) * 0.001); // ignore specks
  const ink = y => rowInk(m, y, xa, xb) >= thr;
  // the split between two systems: middle of the longest blank run, else the row with least ink
  const split = (ya, yb) => {
    ya = Math.max(0, Math.round(ya)); yb = Math.min(m.h - 1, Math.round(yb));
    let best = null, run = 0, bestRun = 0, minInk = Infinity, minY = (ya + yb) >> 1;
    for (let y = ya; y <= yb; y++) {
      const n = rowInk(m, y, xa, xb);
      if (n < thr) { run++; if (run > bestRun) { bestRun = run; best = y - (run >> 1); } } else run = 0;
      if (n < minInk || (n === minInk && Math.abs(y - (ya + yb) / 2) < Math.abs(minY - (ya + yb) / 2))) { minInk = n; minY = y; }
    }
    return bestRun > 0 ? best : minY;
  };
  const lim0 = prev ? split(prev.y1, s.y0) : 0, lim1 = next ? split(s.y1, next.y0) : m.h - 1;
  const maxGap = sp * gapSp;
  let top = Math.round(s.y0), gap = 0;
  for (let y = Math.round(s.y0) - 1; y >= lim0; y--) { if (ink(y)) { top = y; gap = 0; } else if (++gap > maxGap) break; }
  let bot = Math.round(s.y1); gap = 0;
  for (let y = Math.round(s.y1) + 1; y <= lim1; y++) { if (ink(y)) { bot = y; gap = 0; } else if (++gap > maxGap) break; }
  c = { key, canvas, top, bot, lim0, lim1 }; extentCache.set(s, c);
  return c;
}

export function cropRect(project, si) {
  const s = project.systems[si];
  const pad = project.settings.padding;
  const same = project.systems.filter(o => o.page === s.page && o !== s);
  const prev = same.filter(o => o.y1 <= s.y0).sort((a, b) => b.y1 - a.y1)[0];
  const next = same.filter(o => o.y0 >= s.y1).sort((a, b) => a.y0 - b.y0)[0];
  const sp = s.space || 10;
  const page = project.pages[s.page].canvas;
  const e = systemExtent(project, s, prev, next);
  // a margin of `padding` staff spaces around the ink, within the split to the neighbours
  let y0 = Math.max(e.lim0, e.top - sp * pad), y1 = Math.min(e.lim1, e.bot + sp * pad);
  // edges set by hand in the page editor win
  if (s.cropTop != null) y0 = Math.max(0, Math.min(s.cropTop, s.y0));
  if (s.cropBot != null) y1 = Math.min(page.height, Math.max(s.cropBot, s.y1));
  const x0 = Math.max(0, s.x0 - sp * 1.5), x1 = Math.min(page.width, s.x1 + sp * 1.5);
  return { x0, y0, x1, y1, w: x1 - x0, h: y1 - y0 };
}

// Line mode shows the score as a sequence of "screens", each a grid of consecutive lines
// (rows x cols, filled column by column like the pages of a book). The layout in force comes from
// the settings (lines, columns: a number or 'auto') and from layout markers on the timeline
// (project.layouts: [{t, lines, columns}]), each of which also starts a new screen.
// Auto: a screen takes as many upcoming lines as fit without making any of them noticeably smaller
// than it would be shown alone, side by side when they are tall, so the number of lines follows the
// size of the systems (e.g. 3 lines for a quartet passage, 2 side by side for full orchestra).
export function buildScreens(project, crops = project.systems.map((_, i) => cropRect(project, i)), visits = computeVisits(project)) {
  const S = project.settings;
  const W = S.width, H = S.height, mx = W * S.margin, my = H * S.margin, gut = W * S.margin;
  const AW = W - 2 * mx, AH = H - 2 * my;
  const grid = (items, r, c) => {
    const slotW = (AW - gut * (c - 1)) / c, slotH = AH / r;
    return { rows: r, cols: c, slotW, slotH, scale: Math.min(...items.map(it => Math.min(slotW / it.w, slotH / it.h))) };
  };
  const best = (items, cols, k = items.length) => {
    let g = null;
    for (const c of cols ? [cols] : [1, 2, 3]) {
      if (c > k && !cols) continue;
      const r = Math.ceil(k / c);
      if (!cols && (r - 1) * c >= k) continue; // a whole empty column
      const o = grid(items, r, c);
      if (!g || o.scale > g.scale * 1.001) g = o;
    }
    return g;
  };
  const marks = (project.layouts || []).slice().sort((a, b) => a.t - b.t);
  const specAt = t => { let sp = { lines: S.lines, columns: S.columns, mark: -1 }; marks.forEach((m, i) => { if (m.t <= t + 1e-6) sp = { lines: m.lines, columns: m.columns, mark: i }; }); return sp; };
  const screens = [];
  for (let i = 0; i < visits.length;) {
    const spec = specAt(visits[i].start);
    const cols = spec.columns !== 'auto' && spec.columns != null ? Math.max(1, parseInt(spec.columns, 10)) : 0;
    const sameSeg = j => j < visits.length && specAt(visits[j].start).mark === spec.mark;
    const items = [crops[visits[i].system]]; let j = i + 1, g;
    if (spec.lines !== 'auto' && spec.lines != null) {
      const n = Math.max(1, parseInt(spec.lines, 10));
      while (items.length < n && sameSeg(j)) items.push(crops[visits[j++].system]);
      g = best(items, cols, n); // keep the grid of n slots even if the segment ends early
    } else {
      const alone = it => best([it], 0).scale;
      let minAlone = alone(items[0]);
      while (items.length < 8 && sameSeg(j)) {
        const it = crops[visits[j].system], cand = [...items, it], ma = Math.min(minAlone, alone(it));
        if (best(cand, cols).scale < ma * 0.9) break;
        items.push(it); minAlone = ma; j++;
      }
      g = best(items, cols);
    }
    screens.push({ first: i, last: j - 1, ...g, x0: mx, y0: my, gut });
    i = j;
  }
  return screens;
}
// position of slot j of a screen
const slotPos = (scr, j) => ({ x: scr.x0 + Math.floor(j / scr.rows) * (scr.slotW + scr.gut), y: scr.y0 + (j % scr.rows) * scr.slotH });

// for the settings panel: "2-3 lines at a time, side by side"
export function screenSummary(project) {
  const sc = buildScreens(project);
  if (!sc.length) return '';
  const n = sc.map(s => s.last - s.first + 1), lo = Math.min(...n), hi = Math.max(...n), side = sc.some(s => s.cols > 1);
  return `${lo === hi ? lo : lo + '–' + hi} line(s) at a time${side ? ', side by side where they are tall' : ''}`;
}

function median(a) { const s = [...a].sort((x, y) => x - y); return s[Math.floor(s.length / 2)] || 0; }
function pctl(a, p) { const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor(p * s.length))] || 0; }
const ease = x => x < 0 ? 0 : x > 1 ? 1 : x * x * (3 - 2 * x);

// ---------------------------------------------------------------- renderer

// x where the music of a measure starts: after the clef, key and time signature in the first
// measure of a system (system.musicX, from layout analysis), else at its left barline
export function musicStart(sys, m) {
  return sys && sys.musicX != null && Math.abs(m.x0 - sys.x0) < 2 && sys.musicX > m.x0 && sys.musicX < m.x1 ? sys.musicX : m.x0;
}

export class Renderer {
  constructor(project) { this.project = project; this.invalidate(); }

  invalidate() { this._cache = null; }

  prepare() {
    if (this._cache) return this._cache;
    const P = this.project, S = P.settings;
    const crops = P.systems.map((_, i) => cropRect(P, i));
    const visits = computeVisits(P);
    const screens = buildScreens(P, crops, visits);
    this._cache = { crops, visits, screens };
    if (S.mode === 'scroll') this._cache.strip = this.buildStrip();
    return this._cache;
  }

  render(ctx, t) {
    const P = this.project, S = P.settings;
    ctx.save();
    ctx.fillStyle = S.background; ctx.fillRect(0, 0, S.width, S.height);
    if (!P.systems.length || !P.events.length) {
      ctx.fillStyle = '#888'; ctx.font = `${S.height / 30}px sans-serif`; ctx.textAlign = 'center';
      ctx.fillText(P.systems.length ? 'No timing yet: align, tap or spread measures' : 'Load a score', S.width / 2, S.height / 2);
      ctx.restore(); return;
    }
    this.prepare();
    if (S.mode === 'scroll') this.renderScroll(ctx, t); else this.renderLines(ctx, t);
    ctx.restore();
  }

  drawSystem(ctx, si, dx, dy, scale, alpha = 1) {
    const P = this.project; const c = this._cache.crops[si];
    const page = P.pages[P.systems[si].page].canvas;
    ctx.globalAlpha = alpha;
    ctx.drawImage(page, c.x0, c.y0, c.w, c.h, dx, dy, c.w * scale, c.h * scale);
    ctx.globalAlpha = 1;
  }

  drawCursor(ctx, si, pos, dx, dy, scale) {
    const P = this.project, S = P.settings; const c = this._cache.crops[si];
    const sys = P.systems[si], m = P.measures[pos.measure];
    const sp = sys.space || 10;
    const X = x => dx + (x - c.x0) * scale, Y = y => dy + (y - c.y0) * scale;
    if ((S.cursor === 'box' || S.cursor === 'both') && !pos.before) {
      ctx.fillStyle = S.boxColor;
      ctx.fillRect(X(m.x0), Y(sys.y0 - sp * 1.5), (m.x1 - m.x0) * scale, (sys.y1 - sys.y0 + sp * 3) * scale);
    }
    if (S.cursor === 'bar' || S.cursor === 'both') {
      const a = musicStart(sys, m), x = X(a + (m.x1 - a) * pos.frac);
      ctx.fillStyle = S.cursorColor;
      ctx.fillRect(x - S.cursorWidth / 2, Y(sys.y0 - sp * 2), S.cursorWidth, (sys.y1 - sys.y0 + sp * 4) * scale);
    }
  }

  renderLines(ctx, t) {
    const P = this.project, S = P.settings;
    const { visits, screens, crops } = this._cache;
    const pos = scorePosition(P, t);
    let c = visits.findIndex(v => pos.k >= v.firstEvent && pos.k <= v.lastEvent);
    if (c < 0) c = 0;
    let si = screens.findIndex(s => c >= s.first && c <= s.last); if (si < 0) si = 0;
    const scr = screens[si], next = screens[si + 1];
    // draw visit vi in slot j of screen sc (yOff: rolling animation)
    const place = (sc, j, vi, yOff = 0) => {
      const v = visits[vi]; if (!v) return;
      const cr = crops[v.system], q = slotPos(sc, j);
      const s = Math.min(sc.scale, sc.slotW / cr.w, sc.slotH / cr.h);
      const dx = q.x + (sc.slotW - cr.w * s) / 2, dy = q.y + yOff + (sc.slotH - cr.h * s) / 2;
      const active = vi === c;
      this.drawSystem(ctx, v.system, dx, dy, s, S.dimOthers && !active ? 0.45 : 1);
      if (active) this.drawCursor(ctx, v.system, pos, dx, dy, s);
    };
    const nSlots = scr.rows * scr.cols, idx = c - scr.first;
    const sameShape = next && next.rows === scr.rows && next.cols === scr.cols;
    if (S.lineMode === 'paged' || !sameShape) {
      // (a change of layout always turns the whole screen)
      for (let j = 0; j < nSlots; j++) if (scr.first + j <= scr.last) place(scr, j, scr.first + j);
    } else if (S.lineMode === 'rolling' && scr.cols === 1) {
      // lines move up one slot when a line is finished
      const u = 1 - ease((t - visits[c].start) / 0.45), my = scr.y0;
      ctx.save(); ctx.beginPath(); ctx.rect(0, my * 0.5, S.width, S.height - my); ctx.clip();
      for (let k = -1; k < nSlots; k++) {
        const vi = c + k; if (vi < 0 || vi >= visits.length) continue;
        const sc = vi <= scr.last ? scr : next;
        place({ ...sc, y0: scr.y0 }, 0, vi, (k + (c > 0 ? u : 0)) * scr.slotH);
      }
      ctx.restore();
    } else {
      // staggered: a finished slot already shows the line that will take its place on the next screen
      for (let j = 0; j < nSlots; j++) {
        if (j < idx && next.first + j <= next.last) place(next, j, next.first + j);
        else if (scr.first + j <= scr.last) place(scr, j, scr.first + j);
      }
    }
  }

  buildStrip() {
    const P = this.project, S = P.settings;
    const crops = P.systems.map((_, i) => cropRect(P, i));
    const H = S.height * S.scrollHeight;
    const ratio = median(P.systems.map((s, i) => (s.y1 - s.y0) / crops[i].h));
    const staffSpan = H * ratio; // every system's staff area is scaled to this height
    const speed = S.scrollSpeed * S.height / 1080;
    const segs = []; let x = 0;
    P.events.forEach((e, k) => {
      const m = P.measures[e.measure]; if (!m) return;
      const sys = P.systems[m.system];
      const s = staffSpan / (sys.y1 - sys.y0);
      const w = S.scrollStretch ? Math.max(4, (eventEnd(P, k) - e.t) * speed) : (m.x1 - m.x0) * s;
      segs.push({ k, measure: e.measure, x, w, s, system: m.system });
      x += w;
    });
    return { segs, total: x, staffSpan };
  }

  renderScroll(ctx, t) {
    const P = this.project, S = P.settings;
    const { strip, crops } = this._cache;
    const pos = scorePosition(P, t);
    const seg = strip.segs.find(s => s.k === pos.k) || strip.segs[0];
    // the first measure of a line also holds the clef and key signature: start the cursor after them
    const sm = P.measures[seg.measure], lead = sm ? (musicStart(P.systems[sm.system], sm) - sm.x0) / Math.max(1, sm.x1 - sm.x0) : 0;
    const cursorX = seg.x + seg.w * (lead + (1 - lead) * pos.frac);
    const off = S.width * S.playhead - cursorX;
    const cy = S.height / 2;
    for (const g of strip.segs) {
      const dx = g.x + off;
      if (dx > S.width || dx + g.w < 0) continue;
      const m = P.measures[g.measure], sys = P.systems[g.system], c = crops[g.system];
      const page = P.pages[sys.page].canvas;
      const sysMid = (sys.y0 + sys.y1) / 2;
      const dy = cy - (sysMid - c.y0) * g.s;
      ctx.drawImage(page, m.x0, c.y0, m.x1 - m.x0, c.h, dx, dy, g.w, c.h * g.s);
      if (g.k === pos.k && (S.cursor === 'box' || S.cursor === 'both') && !pos.before) {
        const sp = (sys.space || 10) * g.s;
        ctx.fillStyle = S.boxColor;
        ctx.fillRect(dx, cy - strip.staffSpan / 2 - sp * 1.5, g.w, strip.staffSpan + sp * 3);
      }
    }
    if (S.cursor === 'bar' || S.cursor === 'both') {
      const sp = (P.systems[seg.system].space || 10) * seg.s;
      ctx.fillStyle = S.cursorColor;
      ctx.fillRect(S.width * S.playhead - S.cursorWidth / 2, cy - strip.staffSpan / 2 - sp * 2, S.cursorWidth, strip.staffSpan + sp * 4);
    }
  }
}
