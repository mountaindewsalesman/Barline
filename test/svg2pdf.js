// node test/svg2pdf.js out.pdf page1.svg page2.svg ...   (A4-proportioned pages)
const { chromium } = require('playwright'); const fs = require('fs');
(async () => {
  const [out, ...svgs] = process.argv.slice(2);
  const html = svgs.map(f => `<div class="pg">${fs.readFileSync(f, 'utf8').replace(/<svg([^>]*?)width="[^"]*"([^>]*?)height="[^"]*"/, '<svg$1$2').replace('<svg', '<svg width="100%" height="100%"')}</div>`).join('');
  const b = await chromium.launch(); const p = await b.newPage();
  await p.setContent(`<style>@page{size:210mm 297mm;margin:0}body{margin:0}.pg{width:210mm;height:297mm;page-break-after:always;overflow:hidden}</style>${html}`);
  await p.pdf({ path: out, width: '210mm', height: '297mm', printBackground: true });
  await b.close();
})();
