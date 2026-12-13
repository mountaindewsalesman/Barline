// End-to-end run of the real app in headless Chromium:
//   node test/demo.js <score.pdf> <audio> <score.musicxml> <out-prefix> [settings JSON] [seconds]
// Loads the files through the UI, detects the layout, fits measures to the MusicXML,
// auto-aligns, exports a video and saves a screenshot of the editor.
const { chromium } = require('playwright');
const http = require('http'), fs = require('fs'), path = require('path');
const root = path.resolve(__dirname, '..');
const types = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.md': 'text/plain' };
const srv = http.createServer((q, r) => {
  const f = path.join(root, decodeURIComponent(q.url.split('?')[0]));
  fs.readFile(f, (e, d) => { if (e) { r.writeHead(404); r.end(); return; } r.writeHead(200, { 'Content-Type': types[path.extname(f)] || 'application/octet-stream' }); r.end(d); });
}).listen(8770);

(async () => {
  const [pdf, audio, xml, out, settingsJson, seconds] = process.argv.slice(2);
  const b = await chromium.launch();
  const p = await b.newPage({ viewport: { width: 1600, height: 1000 }, acceptDownloads: true });
  p.on('console', m => { if (m.type() === 'error') console.error('[page]', m.text()); });
  p.on('dialog', d => d.accept());
  // STREAM=1: exercise the stream-to-disk export path with an origin-private file instead of the save dialog
  if (process.env.STREAM) await p.addInitScript(() => { window.showSaveFilePicker = async () => (await navigator.storage.getDirectory()).getFileHandle('export.mp4', { create: true }); });
  else await p.addInitScript(() => { delete window.showSaveFilePicker; });
  await p.goto('http://localhost:8770/index.html');
  const st = () => p.textContent('#status');
  const waitStatus = async re => { for (let i = 0; i < 1200; i++) { const s = await st(); if (re.test(s)) return s; await p.waitForTimeout(250); } throw new Error('timeout: ' + await st()); };

  await p.setInputFiles('#fScore', pdf);
  console.log(await waitStatus(/Detected|Error/));
  await p.setInputFiles('#fAudio', audio);
  console.log(await waitStatus(/Audio loaded|Could not/));
  await p.setInputFiles('#fSym', xml);
  console.log(await waitStatus(/Loaded .* measures|Could not/));
  console.log('layout:', (await p.innerText('#layoutStat')).replace(/\n/g, ' | '));
  if (/differ/.test(await p.innerText('#layoutStat'))) { await p.click('#bFit'); console.log(await st()); }
  await p.click('#bAlign');
  console.log(await waitStatus(/Aligned|failed/));

  if (settingsJson) await p.evaluate(s => {
    const S = window.scoreFollow.project.settings; Object.assign(S, JSON.parse(s));
    window.scoreFollow.renderer.invalidate();
  }, settingsJson);
  await p.evaluate(() => window.scoreFollow.seek(40));
  await p.waitForTimeout(300);
  await p.screenshot({ path: out + '-editor.png' });

  if (seconds) await p.evaluate(sec => { window.scoreFollow.project.endTime = Math.min(window.scoreFollow.project.endTime, sec); }, +seconds);
  const t0 = Date.now();
  if (process.env.STREAM) {
    await p.click('#bExport');
    await p.waitForFunction(() => /Done|failed/.test(document.querySelector('#exportStat').textContent), null, { timeout: 0 });
    const dl = p.waitForEvent('download', { timeout: 0 });
    await p.evaluate(async () => { const f = await (await (await navigator.storage.getDirectory()).getFileHandle('export.mp4')).getFile(); const a = document.createElement('a'); a.href = URL.createObjectURL(f); a.download = 'x.mp4'; a.click(); });
    await (await dl).saveAs(out + '.mp4');
  } else {
    const dl = p.waitForEvent('download', { timeout: 0 });
    await p.click('#bExport');
    await (await dl).saveAs(out + '.mp4');
  }
  console.log('export:', await p.textContent('#exportStat'), `(${((Date.now() - t0) / 1000).toFixed(0)}s wall)`);
  await b.close(); srv.close();
})().catch(e => { console.error(e); process.exit(1); });
