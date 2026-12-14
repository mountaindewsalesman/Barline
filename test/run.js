// node test/run.js <cmd> args...   (serves repo root + an assets dir on :8765, or $PORT)
//   align <score> <audio> [truth.json]     layout <page files...>
//   pdfscore <pdf> [ref.musicxml]          alignpdf <pdf> <audio> [truth.json]
const { chromium } = require('playwright');
const http = require('http'), fs = require('fs'), path = require('path');
const root = path.resolve(__dirname, '..'), assets = process.env.ASSETS || '/tmp';
const PORT = +process.env.PORT || 8765;
const types = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css' };
const srv = http.createServer((q, r) => {
  const u = decodeURIComponent(q.url.split('?')[0]);
  const f = u.startsWith('/assets/') ? path.join(assets, u.slice(8)) : path.join(root, u);
  fs.readFile(f, (e, d) => { if (e) { r.writeHead(404); r.end(); return; } r.writeHead(200, { 'Content-Type': types[path.extname(f)] || 'application/octet-stream' }); r.end(d); });
}).listen(PORT);
// truth: [{label, t}] (printed measure number, first occurrence) or [{measure, t}] or [{number, occurrence, t}] where number = 0-based measure index (ASAP downbeats_score_map)
function report(r, truth) {
  const occ = {}, ours = new Map();
  r.events.forEach(e => { const n = String(e.measure); occ[n] = (occ[n] || 0) + 1; ours.set(n + '#' + occ[n], e.t); });
  const byLabel = new Map(); r.events.forEach(e => { const l = r.numbers[e.measure]; if (!byLabel.has(l)) byLabel.set(l, e.t); });
  const errs = [], signed = []; let missing = 0;
  truth.forEach((g, i) => {
    let t;
    if (g.label !== undefined) t = byLabel.get(g.label);
    else if (g.number !== undefined) t = ours.get(g.number + '#' + g.occurrence);
    else t = r.events[i] && r.events[i].measure === g.measure ? r.events[i].t : undefined;
    if (t === undefined) missing++; else { errs.push(Math.abs(t - g.t)); signed.push(t - g.t); }
  });
  const n = errs.length; errs.sort((a, b) => a - b);
  const pc = x => (100 * errs.filter(e => e < x).length / n).toFixed(0) + '%';
  signed.sort((a, b) => a - b);
  const res = { n, missing, signedMedian: signed[n >> 1], mean: errs.reduce((a, b) => a + b, 0) / n, median: errs[n >> 1], p90: errs[Math.floor(n * 0.9)], max: errs[n - 1], lt250: pc(0.25), lt500: pc(0.5), lt1000: pc(1) };
  console.log(`truth ${truth.length} measures, matched ${n}, unmatched ${missing} | mean ${(res.mean * 1000).toFixed(0)}ms median ${(res.median * 1000).toFixed(0)}ms p90 ${(res.p90 * 1000).toFixed(0)}ms max ${(res.max).toFixed(2)}s bias ${(res.signedMedian * 1000).toFixed(0)}ms | <0.25s ${res.lt250} <0.5s ${res.lt500} <1s ${res.lt1000}`);
  if (process.env.RESULT) fs.appendFileSync(process.env.RESULT, JSON.stringify({ case: process.argv[4], ...res, timings: r.timings, decodeMs: r.decodeMs, notes: r.notes, measures: r.nMeasures }) + '\n');
}
(async () => {
  const b = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required'] });
  const p = await b.newPage();
  p.on('console', m => { if (m.type() === 'error') console.error('[page]', m.text()); });
  // G='{"SF_X":1,...}': globals for the aligner's tuning knobs
  if (process.env.G) await p.addInitScript(`Object.assign(globalThis, ${process.env.G})`);
  if (process.env.OW) await p.addInitScript(`window.__ow = ${process.env.OW}`);
  if (process.env.SP) await p.addInitScript(`window.__sp = ${process.env.SP}`);
  if (process.env.FH) await p.addInitScript(`window.__fh = ${process.env.FH}`);
  if (process.env.SF) await p.addInitScript(`window.__sf = ${process.env.SF}`);
  if (process.env.FM) await p.addInitScript(`window.__fm = ${process.env.FM}`);
  if (process.env.TP) await p.addInitScript(`window.__tp = ${process.env.TP}`);
  if (process.env.TW) await p.addInitScript(`window.__tw = ${process.env.TW}`);
  if (process.env.RF) await p.addInitScript(`window.__rf = ${process.env.RF}`);
  if (process.env.BL) await p.addInitScript(`window.__bl = ${process.env.BL}`);
  if (process.env.BC) await p.addInitScript(`window.__bc = ${process.env.BC}`);
  if (process.env.NETLOG) await p.addInitScript('globalThis.SF_CLEFNET_LOG = []');
  if (process.env.NONET) await p.addInitScript('globalThis.SF_NO_CLEFNET = true');
  await p.goto(`http://localhost:${PORT}/test/harness.html`); await p.waitForFunction('window.ready'); if (process.env.NOVEC) await p.evaluate(() => { window.NOVEC = true; }); if (process.env.DETAIL) await p.evaluate(() => { window.DETAIL = true; });
  if (process.env.CHKLOG) await p.evaluate(() => { globalThis.SF_CHK_LOG = 1; });
  if (process.env.INJECT) await p.evaluate(v => { window.INJECT = v; }, process.env.INJECT); if (process.env.NOCHECK) await p.evaluate(() => { window.NOCHECK = true; }); // NOVEC=1: image detection only
  const [cmd, ...args] = process.argv.slice(2);
  try {
    if (cmd === 'align') {
      const r = await p.evaluate(([s, a]) => runAlign(s, a), [`/assets/${args[0]}`, `/assets/${args[1]}`]);
      console.log(`aligned ${r.events.length} measure events (score has ${r.nMeasures} measures, ${r.notes} notes) in ${(r.ms / 1000).toFixed(1)}s`);
      console.log('timing', JSON.stringify({ decodeMs: r.decodeMs, ...r.timings, heapMB: r.heapMB }));
      if (args[2]) report(r, JSON.parse(fs.readFileSync(path.join(assets, args[2]))));
      if (process.env.DUMP) fs.writeFileSync(process.env.DUMP, JSON.stringify(r.events));
    } else if (cmd === 'scanscore') { // scanscore <ref.musicxml|-> <page images...>
      console.log(JSON.stringify(await p.evaluate(([r, u]) => runScanScore(u, r), [args[0] === '-' ? null : `/assets/${args[0]}`, args.slice(1).map(a => `/assets/${a}`)])));
    } else if (cmd === 'alignscan') { // alignscan <audio> <truth.json> <page images...>
      const r = await p.evaluate(([a, u]) => runAlignScan(u, a), [`/assets/${args[0]}`, args.slice(2).map(a => `/assets/${a}`)]);
      console.log(`aligned ${r.events.length} measure events from notes found in the images (${r.nMeasures} measures, ${r.notes} notes) in ${(r.ms / 1000).toFixed(1)}s`);
      report(r, JSON.parse(fs.readFileSync(path.join(assets, args[1]))));
      if (process.env.DUMP) fs.writeFileSync(process.env.DUMP, JSON.stringify(r.events));
    } else if (cmd === 'scanclefs') { // scanclefs <page images...>: header clefs per system
      console.log(JSON.stringify(await p.evaluate(u => scanHeaderClefs(u), args.map(a => `/assets/${a}`))));
    } else if (cmd === 'scandebug') { // scandebug <system index> <out.png> <page images...>
      const r = await p.evaluate(([si, u]) => scanDebug(u, si), [+args[0], args.slice(2).map(a => `/assets/${a}`)]);
      fs.writeFileSync(args[1], Buffer.from(r.png.split(',')[1], 'base64')); console.log('line thickness', r.lt, 'systems', r.systems, 'space', r.sp);
    } else if (cmd === 'pdfscore') {
      console.log(JSON.stringify(await p.evaluate(([a, b]) => runPdfScore(a, b), [`/assets/${args[0]}`, args[1] ? `/assets/${args[1]}` : null])));
    } else if (cmd === 'alignpdf') {
      const r = await p.evaluate(([s, a]) => runAlignPdf(s, a), [`/assets/${args[0]}`, `/assets/${args[1]}`]);
      console.log(`aligned ${r.events.length} measure events from the PDF's own notes (${r.nMeasures} measures, ${r.notes} notes) in ${(r.ms / 1000).toFixed(1)}s`);
      if (args[2]) report(r, JSON.parse(fs.readFileSync(path.join(assets, args[2]))));
      if (process.env.DUMP) fs.writeFileSync(process.env.DUMP, JSON.stringify(r.events));
    } else if (cmd === 'layoutdebug') { // layoutdebug <page index> <page images...>
      console.log(JSON.stringify(await p.evaluate(([pg, u]) => scanLayoutDebug(u, pg), [+args[0], args.slice(1).map(a => `/assets/${a}`)])));
    } else if (cmd === 'scanbars') { // scanbars <page images...>: measures per system as read from the images
      console.log(JSON.stringify(await p.evaluate(u => scanBars(u), args.map(a => `/assets/${a}`))));
    } else if (cmd === 'layout') {
      const r = await p.evaluate(u => runLayout(u), args.map(a => `/assets/${a}`));
      console.log(JSON.stringify(r));
    }
  } catch (e) { console.error('FAILED', e.message); }
  await b.close(); srv.close();
})();
