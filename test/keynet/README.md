# Key signature net training

`js/keynet.js` is trained on synthetic crops only. To retrain (Python 3 with numpy, Pillow, torch), with the fonts
folder of MuseScore's repository as for `test/clefnet/`:

    export FONTS=$PWD/ms/fonts OUT=$PWD/out OMP_NUM_THREADS=1; mkdir -p out
    TR=bravura,petaluma,gootville,maestro,broadway,jazz,mscore
    for i in 1 2 3 4; do python3 test/keynet/keygen.py out/tr$i.npz 20000 $TR ${i}000 & done
    python3 test/keynet/keygen.py out/va.npz 4000 leland 99; wait
    python3 test/keynet/train.py 14          # ~15 min on 4 CPU cores; Leland (held out) ~97%
    python3 test/keynet/tojs.py js/keynet.js

`keygen.py` draws the start of a staff: a clef (header size, sometimes smaller), 0–7 sharps or flats (sometimes after
naturals cancelling an old key), perhaps a start-repeat sign and a time signature, then notes with accidentals, rests
and barlines; braces, barlines and the neighbouring staves with their own clefs and keys. It skews, blurs, adds noise
and binarises like a scan (with `test/clefnet/gen.py`), then samples the window exactly as `keyAt()` in
`js/keynet.js` does: from half a space left of the clef, 16 spaces wide. Set `SF_NO_KEYNET = true` in the page to
compare with the shape rules alone.
