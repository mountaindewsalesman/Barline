# Clef net training

`js/clefnet.js` is trained on synthetic crops only. To retrain (Python 3 with numpy, Pillow, torch):

    git clone --depth 1 --filter=blob:none --sparse https://github.com/musescore/MuseScore ms && (cd ms && git sparse-checkout set fonts)
    export FONTS=$PWD/ms/fonts OUT=$PWD/out OMP_NUM_THREADS=1; mkdir -p out
    TR=bravura,petaluma,gootville,maestro,broadway,jazz,mscore
    for i in 1 2 3 4; do python3 test/clefnet/gen.py out/tr$i.npz 30000 $TR ${i}000 & done
    python3 test/clefnet/gen.py out/va.npz 6000 leland 99; wait
    python3 test/clefnet/train.py 12          # ~3 min on 4 CPU cores; Leland (held out) ~99.9%
    python3 test/clefnet/tojs.py js/clefnet.js

`gen.py` draws a staff with a clef (G, F or C, header size or clef-change size) or something else (key and time
signatures, notes, rests, barlines, braces, text, a clef only partly in view, an empty staff) in the middle of the
window, adds context around it, skews, blurs, adds noise and binarises like a scan, then samples it exactly as
`crop()` in `js/clefnet.js` does. Set `SF_NO_CLEFNET = true` in the page (or `NONET=1` for `test/run.js`) to compare
with the shape rules alone.
