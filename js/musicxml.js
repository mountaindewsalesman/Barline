// MusicXML (.musicxml / .xml / .mxl) and Standard MIDI File parsing into a
// common "symbolic score" structure:
//
// {
//   measures: [{ index, number, startQ, durQ, newSystem, newPage }],   // score (written) order
//   notes:    [{ onsetQ, durQ, pitch }],                               // onsets in quarter notes, score order
//   playOrder:[measureIndex, ...],                                     // repeats / voltas unfolded
//   tempo:    quarter notes per minute (first marked tempo, or 100),
//   tempoMap: [{ q, bpm }]                                             // tempo changes by score position
// }

// ---------------------------------------------------------------- zip (.mxl)

async function inflateRaw(bytes) {
  const ds = new DecompressionStream('deflate-raw');
  const stream = new Blob([bytes]).stream().pipeThrough(ds);
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

export async function unzip(buffer) {
  const u8 = new Uint8Array(buffer);
  const dv = new DataView(buffer);
  // find End Of Central Directory record
  let eocd = -1;
  for (let i = u8.length - 22; i >= Math.max(0, u8.length - 65557); i--) {
    if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('Not a zip file');
  const count = dv.getUint16(eocd + 10, true);
  let p = dv.getUint32(eocd + 16, true);
  const files = {};
  const dec = new TextDecoder();
  for (let n = 0; n < count; n++) {
    if (dv.getUint32(p, true) !== 0x02014b50) break;
    const method = dv.getUint16(p + 10, true);
    const csize = dv.getUint32(p + 20, true);
    const nameLen = dv.getUint16(p + 28, true);
    const extraLen = dv.getUint16(p + 30, true);
    const commentLen = dv.getUint16(p + 32, true);
    const localOff = dv.getUint32(p + 42, true);
    const name = dec.decode(u8.subarray(p + 46, p + 46 + nameLen));
    p += 46 + nameLen + extraLen + commentLen;
    const lNameLen = dv.getUint16(localOff + 26, true);
    const lExtraLen = dv.getUint16(localOff + 28, true);
    const dataStart = localOff + 30 + lNameLen + lExtraLen;
    const data = u8.subarray(dataStart, dataStart + csize);
    files[name] = { method, data };
  }
  return {
    names: Object.keys(files),
    async read(name) {
      const f = files[name];
      if (!f) throw new Error('Missing ' + name);
      if (f.method === 0) return f.data;
      if (f.method === 8) return inflateRaw(f.data);
      throw new Error('Unsupported zip compression ' + f.method);
    },
  };
}

// MusicXML may be UTF-8 or UTF-16 (e.g. Sibelius/Dolet exports); honour the byte-order mark.
function decodeText(u8) {
  if (u8[0] === 0xff && u8[1] === 0xfe) return new TextDecoder('utf-16le').decode(u8);
  if (u8[0] === 0xfe && u8[1] === 0xff) return new TextDecoder('utf-16be').decode(u8);
  if (u8[0] === 0x3c && u8[1] === 0x00) return new TextDecoder('utf-16le').decode(u8);
  return new TextDecoder().decode(u8);
}

export async function loadMusicXMLFile(file) {
  const buf = await file.arrayBuffer();
  const u8 = new Uint8Array(buf);
  let text;
  if (u8[0] === 0x50 && u8[1] === 0x4b) { // "PK": compressed .mxl
    const zip = await unzip(buf);
    let root = null;
    if (zip.names.includes('META-INF/container.xml')) {
      const c = new TextDecoder().decode(await zip.read('META-INF/container.xml'));
      const m = c.match(/full-path="([^"]+)"/);
      if (m) root = m[1];
    }
    if (!root) root = zip.names.find(n => !n.startsWith('META-INF') && /\.(xml|musicxml)$/i.test(n));
    text = decodeText(await zip.read(root));
  } else {
    text = decodeText(u8);
  }
  return parseMusicXML(text);
}

// ---------------------------------------------------------------- MusicXML

const STEP = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };
const kid = (el, name) => { for (const c of el.children) if (c.localName === name) return c; return null; };
const kids = (el, name) => [...el.children].filter(c => c.localName === name);
const num = (el, name, d = 0) => { const k = el && kid(el, name); return k ? parseFloat(k.textContent) : d; };

export function parseMusicXML(text) {
  const doc = new DOMParser().parseFromString(text, 'application/xml');
  if (doc.querySelector('parsererror')) throw new Error('Invalid MusicXML');
  let root = doc.documentElement;
  if (root.localName === 'score-timewise') throw new Error('score-timewise MusicXML is not supported; export as partwise');
  const parts = kids(root, 'part');
  if (!parts.length) throw new Error('No parts in MusicXML');

  // measure info is taken from the first part (layout & repeats), durations from all parts
  const nMeasures = Math.max(...parts.map(p => kids(p, 'measure').length));
  const measures = [];
  for (let i = 0; i < nMeasures; i++) measures.push({ index: i, number: String(i + 1), durQ: 0, newSystem: i === 0, newPage: i === 0, repeatStart: false, repeatEnd: 0, endings: null, sounds: [] });

  const notes = [];
  const tempoEvents = [];
  const fermatas = new Map(); // onsetQ -> durQ (longest), from notes and rests in any part

  // first pass: durations per measure (max over parts)
  const perPartMeasures = parts.map(p => kids(p, 'measure'));
  const measureLen = new Array(nMeasures).fill(0);
  const timeSigLen = new Array(nMeasures).fill(0);
  perPartMeasures.forEach(ms => {
    let divisions = 1;
    let beats = 4, beatType = 4;
    ms.forEach((m, i) => {
      let pos = 0, maxPos = 0, lastDur = 0;
      for (const el of m.children) {
        if (el.localName === 'attributes') {
          const d = kid(el, 'divisions'); if (d) divisions = parseFloat(d.textContent);
          const t = kid(el, 'time');
          if (t) { beats = num(t, 'beats', 4); beatType = num(t, 'beat-type', 4); }
        } else if (el.localName === 'note') {
          if (kid(el, 'grace')) continue;
          const dur = num(el, 'duration') / divisions;
          if (kid(el, 'chord')) { pos -= lastDur; }
          pos += dur; lastDur = dur;
          maxPos = Math.max(maxPos, pos);
        } else if (el.localName === 'backup') { pos -= num(el, 'duration') / divisions; }
        else if (el.localName === 'forward') { pos += num(el, 'duration') / divisions; maxPos = Math.max(maxPos, pos); }
      }
      measureLen[i] = Math.max(measureLen[i], maxPos);
      timeSigLen[i] = beats * 4 / beatType;
    });
  });
  let q = 0;
  measures.forEach((m, i) => {
    m.durQ = measureLen[i] > 0 ? measureLen[i] : timeSigLen[i] || 4;
    m.startQ = q; q += m.durQ;
  });
  const totalQ = q;

  // second pass: notes, layout, repeats
  perPartMeasures.forEach((ms, pi) => {
    let divisions = 1, transpose = 0;
    ms.forEach((m, i) => {
      const M = measures[i];
      if (pi === 0) {
        if (m.getAttribute('number')) M.number = m.getAttribute('number');
        if (m.getAttribute('implicit') === 'yes') M.implicit = true;
      }
      let pos = 0, lastDur = 0;
      for (const el of m.children) {
        const name = el.localName;
        if (name === 'attributes') {
          const d = kid(el, 'divisions'); if (d) divisions = parseFloat(d.textContent);
          const tr = kid(el, 'transpose'); if (tr) transpose = num(tr, 'chromatic') + 12 * num(tr, 'octave-change');
        } else if (name === 'print' && pi === 0) {
          if (el.getAttribute('new-system') === 'yes') M.newSystem = true;
          if (el.getAttribute('new-page') === 'yes') { M.newPage = true; M.newSystem = true; }
        } else if (name === 'barline' && pi === 0) {
          const rep = kid(el, 'repeat');
          if (rep) {
            if (rep.getAttribute('direction') === 'forward') M.repeatStart = true;
            if (rep.getAttribute('direction') === 'backward') M.repeatEnd = parseInt(rep.getAttribute('times') || '2', 10);
          }
          const end = kid(el, 'ending');
          if (end && (end.getAttribute('type') === 'start' || !M.endings)) {
            const nums = (end.getAttribute('number') || '').split(/[ ,]+/).map(s => parseInt(s, 10)).filter(n => !isNaN(n));
            if (nums.length) M.endings = nums;
          }
        } else if (name === 'sound' || name === 'direction') {
          const s = name === 'sound' ? el : kid(el, 'sound');
          if (s) {
            if (s.getAttribute('tempo')) tempoEvents.push({ q: M.startQ + pos, bpm: parseFloat(s.getAttribute('tempo')) });
            if (pi === 0) M.sounds.push(Object.fromEntries([...s.attributes].map(a => [a.name, a.value])));
          }
        } else if (name === 'note') {
          if (kid(el, 'grace')) continue;
          const dur = num(el, 'duration') / divisions;
          if (kid(el, 'chord')) pos -= lastDur;
          const nots = kid(el, 'notations');
          if (nots && kid(nots, 'fermata')) { const q0 = M.startQ + pos; fermatas.set(q0, Math.max(fermatas.get(q0) || 0, dur)); }
          const p = kid(el, 'pitch');
          if (p && !kid(el, 'rest')) {
            const midi = 12 * (num(p, 'octave', 4) + 1) + STEP[kid(p, 'step').textContent.trim()] + num(p, 'alter', 0) + transpose;
            const tieStop = kids(el, 'tie').some(t => t.getAttribute('type') === 'stop');
            notes.push({ onsetQ: M.startQ + pos, durQ: dur, pitch: Math.round(midi), tied: tieStop });
          }
          pos += dur; lastDur = dur;
        } else if (name === 'backup') pos -= num(el, 'duration') / divisions;
        else if (name === 'forward') pos += num(el, 'duration') / divisions;
      }
    });
  });

  // propagate volta numbers through multi-measure endings
  let curEnding = null;
  perPartMeasures[0].forEach((m, i) => {
    for (const b of kids(m, 'barline')) {
      const e = kid(b, 'ending');
      if (e && e.getAttribute('type') === 'start') curEnding = measures[i].endings;
    }
    if (curEnding && !measures[i].endings) measures[i].endings = curEnding;
    for (const b of kids(m, 'barline')) {
      const e = kid(b, 'ending');
      if (e && (e.getAttribute('type') === 'stop' || e.getAttribute('type') === 'discontinue')) curEnding = null;
    }
  });

  notes.sort((a, b) => a.onsetQ - b.onsetQ || a.pitch - b.pitch);
  tempoEvents.sort((a, b) => a.q - b.q);
  const tempo = tempoEvents.length ? tempoEvents[0].bpm : 100;
  return finish({ measures, notes, tempo, tempoMap: tempoEvents.length ? tempoEvents : [{ q: 0, bpm: tempo }], totalQ, source: 'musicxml',
    fermatas: [...fermatas].map(([onsetQ, durQ]) => ({ onsetQ, durQ })).sort((a, b) => a.onsetQ - b.onsetQ) });
}

function finish(score) {
  score.playOrder = unfoldRepeats(score.measures);
  return score;
}

// Unfold repeat barlines, voltas and the common D.C./D.S. al Fine/Coda markings.
export function unfoldRepeats(measures) {
  const order = [];
  const n = measures.length;
  const passCount = new Map(); // backward-repeat measure -> times taken
  let repeatStart = 0, pass = 1;
  let jumped = false; // after D.C./D.S. we ignore repeats and honour fine / to-coda
  const segno = measures.findIndex(m => m.sounds && m.sounds.some(s => s.segno));
  const coda = measures.findIndex(m => m.sounds && m.sounds.some(s => s.coda));
  let i = 0, guard = 0;
  while (i < n && guard++ < n * 20) {
    const m = measures[i];
    if (m.repeatStart && !jumped && (order.length === 0 || order[order.length - 1] !== i)) {
      if (repeatStart !== i) { repeatStart = i; pass = 1; }
    }
    if (m.endings && !jumped && !m.endings.includes(pass)) {
      // skip this volta: advance to the next measure not in this ending group
      let j = i; while (j < n && measures[j].endings && !measures[j].endings.includes(pass)) j++;
      i = j; continue;
    }
    order.push(i);
    const snd = m.sounds || [];
    if (jumped && snd.some(s => s.fine)) break;
    if (jumped && coda >= 0 && snd.some(s => s.tocoda)) { i = coda; jumped = false; continue; }
    if (m.repeatEnd && !jumped) {
      const taken = passCount.get(i) || 0;
      if (taken < m.repeatEnd - 1) {
        passCount.set(i, taken + 1); pass = taken + 2; i = repeatStart; continue;
      }
      pass = 1; repeatStart = i + 1;
    }
    if (!jumped && snd.some(s => s.dacapo === 'yes')) { jumped = true; i = 0; continue; }
    if (!jumped && segno >= 0 && snd.some(s => s.dalsegno)) { jumped = true; i = segno; continue; }
    i++;
  }
  return order;
}

// quarter-note position -> seconds using the tempo map
export function makeQToSec(score) {
  const tm = score.tempoMap && score.tempoMap.length ? score.tempoMap : [{ q: 0, bpm: score.tempo || 100 }];
  const pts = [{ q: 0, s: 0, bpm: tm[0].bpm }];
  for (const t of tm) {
    const last = pts[pts.length - 1];
    if (t.q <= last.q) { last.bpm = t.bpm; continue; }
    pts.push({ q: t.q, s: last.s + (t.q - last.q) * 60 / last.bpm, bpm: t.bpm });
  }
  return q => {
    let k = pts.length - 1; while (k > 0 && pts[k].q > q) k--;
    return pts[k].s + (q - pts[k].q) * 60 / pts[k].bpm;
  };
}

// Builds a performance timeline (in nominal seconds) by unfolding the score's playOrder.
// Returns { notes:[{t, dur, pitch, onset}], measureStarts:[{measure, t}], duration }
export function performanceFromScore(score) {
  const q2s = makeQToSec(score);
  const byMeasure = score.measures.map(() => []);
  for (const nt of score.notes) {
    // assign notes to the measure containing the onset
    let lo = 0, hi = score.measures.length - 1;
    while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (score.measures[mid].startQ <= nt.onsetQ + 1e-9) lo = mid; else hi = mid - 1; }
    byMeasure[lo].push(nt);
  }
  const notes = [], measureStarts = [], fermatas = [];
  let t = 0;
  for (const mi of score.playOrder) {
    const m = score.measures[mi];
    const s0 = q2s(m.startQ), s1 = q2s(m.startQ + m.durQ);
    measureStarts.push({ measure: mi, t });
    for (const f of score.fermatas || []) {
      if (f.onsetQ >= m.startQ - 1e-9 && f.onsetQ < m.startQ + m.durQ - 1e-9) fermatas.push({ t: t + q2s(f.onsetQ) - s0, end: t + q2s(f.onsetQ + f.durQ) - s0 });
    }
    for (const nt of byMeasure[mi]) {
      const a = q2s(nt.onsetQ), b = q2s(nt.onsetQ + nt.durQ);
      notes.push({ t: t + a - s0, dur: b - a, pitch: nt.pitch, onset: !nt.tied });
    }
    t += s1 - s0;
  }
  return { notes, measureStarts, fermatas, duration: t };
}

// ---------------------------------------------------------------- MIDI

export function parseMIDI(buffer) {
  const dv = new DataView(buffer);
  let p = 0;
  const str = n => { let s = ''; for (let i = 0; i < n; i++) s += String.fromCharCode(dv.getUint8(p + i)); return s; };
  if (str(4) !== 'MThd') throw new Error('Not a MIDI file');
  const hdrLen = dv.getUint32(4); const ntracks = dv.getUint16(10); const ppq = dv.getUint16(12);
  if (ppq & 0x8000) throw new Error('SMPTE-timed MIDI not supported');
  p = 8 + hdrLen;
  const events = []; // {tick, type, ...}
  for (let tr = 0; tr < ntracks && p < dv.byteLength; tr++) {
    if (str(4) !== 'MTrk') break;
    const len = dv.getUint32(p + 4); p += 8; const end = p + len;
    let tick = 0, running = 0;
    const vlq = () => { let v = 0, b; do { b = dv.getUint8(p++); v = (v << 7) | (b & 0x7f); } while (b & 0x80); return v; };
    while (p < end) {
      tick += vlq();
      let st = dv.getUint8(p);
      if (st & 0x80) p++; else st = running;
      if (st === 0xff) {
        const type = dv.getUint8(p++); const l = vlq();
        if (type === 0x51) events.push({ tick, type: 'tempo', uspq: (dv.getUint8(p) << 16) | (dv.getUint8(p + 1) << 8) | dv.getUint8(p + 2) });
        if (type === 0x58) events.push({ tick, type: 'ts', num: dv.getUint8(p), den: 2 ** dv.getUint8(p + 1) });
        p += l;
      } else if (st === 0xf0 || st === 0xf7) { p += vlq(); }
      else {
        running = st;
        const hi = st & 0xf0, ch = st & 0x0f;
        const d1 = dv.getUint8(p++); const d2 = (hi === 0xc0 || hi === 0xd0) ? 0 : dv.getUint8(p++);
        if (ch === 9) continue; // drums carry no pitch information
        if (hi === 0x90 && d2 > 0) events.push({ tick, type: 'on', pitch: d1, ch, tr });
        else if (hi === 0x80 || (hi === 0x90 && d2 === 0)) events.push({ tick, type: 'off', pitch: d1, ch, tr });
      }
    }
    p = end;
  }
  events.sort((a, b) => a.tick - b.tick);
  // notes in quarter notes
  const open = new Map(); const notes = []; const tempoMap = []; const tsEvents = [];
  for (const e of events) {
    const q = e.tick / ppq;
    if (e.type === 'on') { const k = e.tr * 2048 + e.ch * 128 + e.pitch; if (!open.has(k)) open.set(k, []); open.get(k).push(q); }
    else if (e.type === 'off') { const k = e.tr * 2048 + e.ch * 128 + e.pitch; const s = open.get(k); if (s && s.length) { const q0 = s.shift(); notes.push({ onsetQ: q0, durQ: Math.max(0.01, q - q0), pitch: e.pitch }); } }
    else if (e.type === 'tempo') tempoMap.push({ q, bpm: 60e6 / e.uspq });
    else if (e.type === 'ts') tsEvents.push({ q, len: e.num * 4 / e.den });
  }
  notes.sort((a, b) => a.onsetQ - b.onsetQ);
  const totalQ = notes.reduce((m, n) => Math.max(m, n.onsetQ + n.durQ), 0);
  // measures from time signatures
  if (!tsEvents.length || tsEvents[0].q > 0) tsEvents.unshift({ q: 0, len: 4 });
  const measures = []; let q = 0, k = 0;
  while (q < totalQ - 1e-6) {
    while (k + 1 < tsEvents.length && tsEvents[k + 1].q <= q + 1e-6) k++;
    const len = tsEvents[k].len;
    measures.push({ index: measures.length, number: String(measures.length + 1), startQ: q, durQ: len, newSystem: false, newPage: false, sounds: [] });
    q += len;
  }
  const tempo = tempoMap.length ? tempoMap[0].bpm : 120;
  return finish({ measures, notes, tempo, tempoMap: tempoMap.length ? tempoMap : [{ q: 0, bpm: tempo }], totalQ, source: 'midi', noRepeats: true });
}
