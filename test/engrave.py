"""Engrave a MusicXML file to SVG pages with Verovio (keeps the file's own system/page breaks),
then (with test/svg2pdf.js) to a PDF that can be loaded into the app like any score.
  python test/engrave.py in.musicxml out_prefix
"""
import sys, verovio
src, out = sys.argv[1], sys.argv[2]
tk = verovio.toolkit()
tk.setOptions({'pageWidth': 2100, 'pageHeight': 2970, 'scale': 38, 'breaks': 'line', 'header': 'auto', 'footer': 'none',
               'pageMarginTop': 80, 'pageMarginBottom': 80, 'pageMarginLeft': 80, 'pageMarginRight': 80})
tk.loadFile(src)
n = tk.getPageCount()
for p in range(1, n + 1):
    open(f'{out}-{p:03d}.svg', 'w').write(tk.renderToSVG(p))
print(n)
