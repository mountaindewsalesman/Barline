# Barline

A browser tool for making **score-following videos**: the printed score plays along with a recording, one or
more systems (lines) at a time or as a single horizontally scrolling strip, with a playbar and/or a highlighted
measure. Everything runs client-side in a static page, so it can be hosted on GitHub Pages. No build step and no server.

```
score (PDF / scans) ──► layout detection ──► systems + measures (editable)
MusicXML / MIDI ───────► symbolic score ──┐
audio ─────────────────► chroma + onsets ─┴► DTW alignment ──► measure timings (editable timeline)
                                                                   │
                         settings (aspect, lines, style) ──► renderer ──► MP4 (WebCodecs)
```

## Workflow

1. **Score**: load a PDF or page images. Engraved PDFs and scans both work, including IMSLP-style
   black-and-white scans (JBIG2/CCITT); scanned pages are straightened automatically. Staves, systems and
   barlines are detected automatically. Check the blue system boxes and green barlines on the page view. Fix them with the
   tools: drag barlines and system edges, *Add barline*, *Remove barline*, *Draw system*, *Delete system*.
   If a system's staves are not grouped correctly, set *Staves / system* and re-detect.
   **Audio**: an audio file (WAV, FLAC, MP3, AAC/M4A, Ogg…) or a video (MP4, MOV, MKV, WebM): only its
   soundtrack is read, so large concert videos are fine.
2. **Timing**. Choose one of these:
   * **Auto-align** (recommended): also load a **MusicXML** (or MIDI) of the piece, then click *Auto-align to audio*.
     If the barline count differs from the MusicXML, *Fit measures to MusicXML* re-splits each system using the
     MusicXML's system breaks (works when the MusicXML came from OMR of the same edition, e.g. Audiveris).
   * **Tap**: play the audio and press **M** at each downbeat, or **S** at the start of each system. With **S**,
     the measures in between are spread over the system automatically.
   * **Spread evenly** as a rough start, then fix markers.
   The timeline shows one marker per measure (orange = a new line starts). Drag markers, edit the selected one
   (measure number, time), press Del to delete, use ←/→ to nudge, and Ctrl+Z to undo. Right-click a marker to delete it
   (or everything after it), or empty timeline to add a measure marker, a line change, a layout change or the In/Out
   point there. Hovering over anything in the timeline says what it does, and **?** lists all shortcuts.
   To fix a run of markers that are off by the same amount, select them together: Shift-drag on empty timeline
   (box select), Ctrl/⌘-click to toggle one, Shift-click for a range, Ctrl/⌘-A for all. Dragging any selected marker
   moves them all; Alt-drag on the first or last one stretches the selection about the other end. ←/→ and Del act on the
   whole selection, Esc clears it. Selected markers never pass the unselected markers on either side.
   **Pauses and ends.** Auto-align cuts long silences (between movements, before an encore) out of the audio before
   matching, so no measure is stretched across them. Only silence longer than the score's own longest written rest is cut
   (3 s at least), so fermata rests in slow passages keep their time. The measure before a pause gets an end time (dashed grey
   line in the timeline): the cursor stops at its barline and waits until the next measure starts. The last measure also
   ends where the music does. The score may finish before the recording does, so applause or an encore after the piece
   (or talking before it) is left unmatched and the video's end is set just after the music. Press E to end the measure
   under the playhead at that point (Shift+E removes it), and drag the dashed line to adjust it. **[ In** / **Out ]**
   (keys [ and ]) set where the aligned audio and the exported video start and end. Their blue flags are always in
   the ruler: drag them in from the ends (they snap to the playhead), click one to type a time, and Del resets it. Repeats are handled by
   pointing markers at the measure that is played (auto-align unfolds repeats, voltas and D.C./D.S. from the MusicXML).
3. **Video**: pick the output format (16:9, 9:16, 1:1, 4:3, 21:9, custom) and a style:
   * **Lines**: systems shown a screen at a time. With *Lines: auto*, each screen holds as many upcoming systems as fit
     without making any of them noticeably smaller, side by side when they are tall. A quartet passage may then show 3
     lines and a full-orchestra passage 2 side by side. *Columns* forces lines side by side. For a different layout in
     one passage, press **＋ Layout** in the timeline at that point (or double-click the ruler there) and choose lines and
     columns in the Timing panel. The purple flag in the ruler can be dragged, Del removes the selected one, and every
     flag starts a new screen.
     *staggered* = half-page turns (the line that just finished is replaced while you play the next one),
     *paged* = the whole screen turns at once, *rolling* = lines scroll up smoothly (single column).
   * **Crop**: each line is cropped to everything printed with it (notes far above or below, slurs, dynamics, tempo
     marks) up to a white gap of *Crop gap* staff spaces. With the **Crop** tool in the page view, drag a line's top or
     bottom edge to set its crop by hand; double-click the line to return to the automatic crop.
   * **Horizontal scroll**: all systems stitched into one strip with a fixed playhead.
     *Constant speed* stretches each measure to its duration, so the music moves at an even pace.
   * Cursor: bar, measure box, both or none; colours; crop padding.
4. **Export**: renders every frame offline (faster than real time) and muxes the original audio into an MP4
   (H.264 + AAC/Opus, or VP9/WebM where H.264 encoding is unavailable). Needs Chrome, Edge or Safari (WebCodecs).

The video shows the **original page images**, cropped and moved: nothing is re-engraved, so the edition
looks exactly as printed, and the MusicXML is used only for timing.

*Save project* stores the pages, layout, timings and settings in one JSON file. Audio is not stored; load it again after opening a project.

## Getting MusicXML for auto-alignment

The aligner needs the notes. In order of preference:

* **Nothing extra, for PDFs exported from notation software.** A MuseScore PDF (or any PDF in a SMuFL music font such as
  Bravura or Leland) carries its notes as music-font characters and its staff lines and barlines as vector strokes.
  Barline reads both straight from the PDF (no image recognition needed): noteheads,
  clefs, key signatures, accidentals, rests, repeats and voltas give pitches and rhythms per measure. On seven MuseScore piano
  scores (Bach to Liszt) it found the exact measure count on six and 93–99% of pitches correctly; alignment from the PDF
  alone is within 0.25 s for 88–100% of measures on those six. Sibelius PDFs (Helsinki/Opus fonts) are read too
  (tested on a Sibelius 2026 chamber score). If the PDF also contains the parts, remove those pages (*Remove page*) so that only
  the score is followed.
* **Nothing extra, for scans (rougher).** Pages without readable music fonts (scans, photos, page images) are read from
  the image: staff lines are removed, then filled and hollow noteheads, clefs, key signatures, accidentals and repeat
  signs are found, and each note is given its pitch and its position in the measure. Rhythm is only approximate
  (onsets from the horizontal position), and 60–90% of pitches come out right, depending on how dense and clean the
  page is. That is enough for alignment on most pieces. On six piano scores (rendered, then degraded like a 300 dpi
  scan: rotated, blurred, noisy JPEG), 79–100% of measures were aligned within 0.25 s from the scan alone. Expect
  more misplaced markers than with MusicXML: fix them in the timeline, or use one of the options below for
  difficult scores (orchestral scores, handwriting, very dense textures).
  Clefs are recognised by a small neural net (`js/clefnet.js`, about 21k weights, a few ms per symbol in the browser).
  At the start of each staff it looks at the symbols in turn and takes the first one it is sure is a clef. It passes
  over braces, brackets, bar numbers and stray marks, and names the clef as treble, bass or C. C clefs are placed on
  their line (alto, tenor…). Within a line it finds clef changes, including small ones that touch a rest or a note,
  and it drops shapes that only look like clefs. On the six test scans this raised the share of correctly read pitches
  by 3–9 points on four of them (Haydn .85→.92, Mozart .74→.81, Chopin .73→.76, Debussy .63→.72) and the measures
  aligned within 0.25 s (Debussy 79→86%, Mozart 93→95%, Haydn 97→100%). Where it is unsure, simple shape rules decide.
  It was trained only on synthetic staves drawn with eight music fonts and degraded like scans, so it does not depend
  on one publisher's clef shapes. A font left out of training was read 99.9% right. On a Sibelius orchestral page and
  a real 1900s engraved scan (Scriabin), it fixed every clef the shape rules got wrong (bassoon, timpani and double
  bass lines, and treble clefs read as C). See `test/clefnet/` to retrain it.
  Key signatures are read by a second small net (`js/keynet.js`, about 40k weights). It looks at the clef and the 16
  staff spaces after it at once and names the key (7 flats to 7 sharps). Shape rules alone lost accidentals that
  touch each other, or flats whose stems went with the staff lines, and read 5 flats as 3 and 6 sharps as 4. On 14
  test scans the net reads 1858 of 1860 staff lines right (the rules: 1423); the pitches read right rose on the
  dense pieces (Scriabin op. 8/11 .58→.80, Debussy *Reflets* .59→.68). Trained on synthetic staff starts only
  (seven fonts, held-out font 97%); see `test/keynet/`. Where the net is unsure, the rules decide.
  Key signatures are then checked twice. On the page, a line whose key differs from the lines around it, or from the
  other staves of a piano system, is taken as misread (a key the net is sure of is not outvoted). After the first
  alignment, each run of lines the net is not sure of is checked against the recording: a short run read differently
  from its neighbours takes their key when that sounds better, and any run takes another key when that sounds
  clearly better; the alignment is then run again.
  Barlines found in a scan must be thin straight strokes: a time signature's "1", an arpeggio's wavy line, or a stem
  lined up with a stem in the other staff (it has a notehead at one end) is not taken for one, and a courtesy time
  signature at a line's end is not a bar. On 14 test scans the bars found match the score on 13 (one differs by one
  bar, as in the PDF); before, extra bars on Islamey, Scriabin's Sonata 5 and Schumann's Toccata shifted every later
  bar.
  The page view labels each staff with its clef and key (blue: read from the page, purple ♪: corrected from the audio,
  orange ✎: set by hand). Click a label to set the clef, key or transposition yourself, for one line or for all
  following ones, then auto-align again.
  Clefs are not corrected from the audio, only flagged: a wrong treble/bass clef moves notes by a sixth and more than
  an octave, and comparing the notes' register with the recording's spectrum points to about half of the misread clefs,
  but also to some correct ones (about one line in 30). Lines whose clef the audio doubts are marked in red with "?":
  look at the clef on the page.
* **Transposing instruments** (B♭ clarinet, horn in F, …). Neither PDFs nor scans name the instruments, so their notes
  are read as written. After the first alignment, each staff's notes are compared with the recording at every
  transposition, over the whole piece; a staff that clearly sounds in another key is transposed (and the alignment
  run again), and its label says "in B♭". This works for scores whose lines all have the same staves. In scores
  that hide empty staves, a staff's position no longer names one instrument: set transpositions by hand, or use MusicXML.
* Otherwise, one of the options below.
* **Existing MusicXML/MIDI** of the same edition (MuseScore, IMSLP, OpenScore, publisher files). If it comes from a
  different edition, the system breaks won't match. Auto-align still works if the measure counts match, so fix barlines by hand.
* **Optical music recognition with [Audiveris](https://github.com/Audiveris/audiveris)** (free, best open-source OMR;
  Java desktop app). It cannot run in a browser, so run it locally:

  ```bash
  audiveris -batch -export -output out/ score.pdf     # writes out/score.mxl
  ```

  OMR output does not need to be perfect. Alignment only needs roughly correct pitches and rhythms, and the timeline
  editor fixes the rest. Because Audiveris keeps the PDF's system breaks, *Fit measures to MusicXML* then gives exact measure counts.
* A **MIDI** file also works for alignment; map measures by hand if it has no system information.

## Why a static web app?

All of the interactive work (page rendering via pdf.js, layout analysis, chroma/onset features, DTW, preview,
H.264 encoding via WebCodecs) is fast enough in the browser. A 10-minute piece aligns in a few seconds, and 1080p
exports run faster than real time. The only heavy step that can't run in the browser is full OMR (Audiveris, Java).
It is optional: Barline reads notes from PDFs and scans itself, and full OMR only helps on scores too hard for that. A desktop/Python version would add install friction for little gain.

## Layout of the code

| file | what |
|---|---|
| `js/layout.js` | PDF/image loading (pdf.js), staff-line → staff → system → barline detection, fitting measures to MusicXML |
| `js/pdfnotes.js` | reads notes from the music-font glyphs of notation-software PDFs |
| `js/bitmapnotes.js` | reads notes from scanned pages (staff-line removal, noteheads, clefs, keys, accidentals, repeats) |
| `js/clefnet.js` | small neural net that recognises clefs on scanned pages (weights inline, plain-JS inference) |
| `js/keynet.js` | small neural net that reads key signatures on scanned pages (layers shared with `clefnet.js`) |
| `js/scancheck.js` | checks notes read from the pages against the recording: transpositions, key signatures, doubtful clefs |
| `js/musicxml.js` | MusicXML / .mxl / MIDI parsing, repeat + volta + D.C./D.S. unfolding, tempo map |
| `js/audio.js` | decoding, waveform, chroma and decaying onset features (audio and score side) |
| `js/align.js` | multiscale DTW with a tempo-steadiness penalty, measure-time extraction |
| `js/render.js` | frame compositor (lines: staggered/paged/rolling; scroll: natural/constant-speed) |
| `js/export.js` | offline encoding with [mediabunny](https://github.com/Vanilagy/mediabunny) |
| `js/main.js` | UI: page editor, timeline, preview, settings, project files |
| `vendor/` | pdf.js and mediabunny (vendored, no CDN needed) |

## Tests

`test/` holds a headless benchmark that runs the browser code in Chromium (Playwright) against ground truth:

```bash
git clone --depth 1 https://github.com/fosfrancesco/asap-dataset ASAP
pip install mido verovio
python test/fetch_asap.py ASAP real Chopin/Ballades/1 Mozart/Piano_Sonatas/12-1   # pulls MAESTRO audio by HTTP range
ASSETS=real test/bench.sh Chopin_Ballades_1 Mozart_Piano_Sonatas_12-1
python test/engrave.py real/X.musicxml eng/X && node test/svg2pdf.js real/X.pdf eng/X-*.svg
node test/demo.js real/X.pdf real/X.flac real/X.musicxml demo/X '{"mode":"scroll"}' 60    # full UI run → MP4
```

Results on **real recordings** (measure-start error against human-verified annotations; default settings, no manual fixes):

**Orchestra**: [Beethoven Symphony Excerpt Dataset](https://zenodo.org/records/20344500): 20 excerpts from all nine
symphonies, 4 historical recordings each (Furtwängler, Karajan, Toscanini, Bernstein, Monteux, Blomstedt, …;
original tuning), aligned from the *written-pitch* MusicXML (transposing instruments), 15–23 staves:

| recordings | measures | median error | within 0.25 s | within 0.5 s | within 1 s |
|---|---|---|---|---|---|
| 80 | 1008 | 40 ms | 93.7 % | 98.1 % | 99.4 % |

Layout detection on the dataset's 20 engraved orchestral PDFs finds every system in all 20, with exact barline counts in 18 (the other 2 are off by one, fixed by *Fit measures to MusicXML*).

**Piano**: MAESTRO concert audio with [ASAP](https://github.com/fosfrancesco/asap-dataset) downbeat annotations:

| piece | measures | median error | mean error | within 0.5 s |
|---|---|---|---|---|
| Bach, Fugue BWV 846 | 26 | 10 ms | 15 ms | 100 % |
| Haydn, Sonata Hob. XVI:39/iii (with repeats) | 242 | 7 ms | 9 ms | 100 % |
| Mozart, Sonata K. 332/i | 229 | 8 ms | 12 ms | 100 % |
| Schubert, Impromptu D. 899/3 | 84 | 12 ms | 64 ms | 98 % |
| Debussy, Pour le piano/i | 162 | 10 ms | 53 ms | 98 % |
| Chopin, Ballade no. 1 | 264 | 11 ms | 60 ms | 97 % |
| Liszt, Mephisto Waltz no. 1 | 900 | 21 ms | 137 ms | 93 % |

**Whole movements** ([Beethoven Symphony Dataset](https://zenodo.org/records/20344500), score MIDI at nominal tempo
with no fermatas; the reference is the dataset's automatic alignment, so take these as indicative):

| recording | length | notes | bars | median error | within 0.5 s | within 1 s |
|---|---|---|---|---|---|---|
| Eroica/i, Karajan 1962 | 14.8 min | 27 k | 665 | 137 ms | 89 % | 97 % |
| Ninth/iv, Furtwängler 1955 | 25.1 min | 49 k | 887 | 164 ms | 82 % | 93 % |

The Ninth's misses cluster in the recitatives, the "vor Gott" fermata and the prestissimo coda: places where a
conductor departs furthest from the page. Alignment runs in two passes (a loose pass gives a smoothed tempo
curve, the score is re-timed by it, then a strict pass). Each bar time is then refined to the actual attack: chroma frames (46 ms hop, 186 ms
window) can't place an attack precisely, and with reverb, pedal or soft entries a frame only resembles the new
chord once the old sound has faded, so raw DTW times run 40–90 ms late on real recordings (but not on clean
synthetic audio). Within ±0.2 s of the DTW estimate, a fine-hop (11.6 ms) spectral flux restricted to the pitches
that begin on that downbeat finds the attack; the bar moves there only if the attack clearly stands out.
This removed the piano bias (+39 ms → −1 ms); orchestral bar starts still read ~30 ms late against the human
annotations, where soft string and wind entries build up gradually.

### Performance (single thread, headless Chromium on a cloud VM)

| stage | cost |
|---|---|
| PDF render (pdf.js, 2200 px wide) | 60–150 ms / page |
| layout analysis | ~100 ms / page ≈ 10 ms / staff (piano), 5 ms / staff (orchestra) |
| alignment, piano (2–11 min) | 100–150× realtime (Chopin Ballade 9 min: 4.7 s, of which 0.8 s onset refinement) |
| alignment, Eroica/i (15 min, 27 k notes) | 9.3 s (2.2 s onset refinement), ~270 MB heap |
| alignment, Ninth/iv (25 min, 49 k notes) | 17.4 s (features 7 s, DTW 6.6 s, refinement 2.7 s), ~520 MB heap |
| video export 1080p | ~3× realtime (static lines), ~3× (scroll) |
| video export 4K | ~1× realtime |

Alignment cost grows with audio length, not note density: score features are cheap and the banded multiscale
DTW visits ~13 % of the full cost matrix. Export streams straight to disk where the browser supports the
File System Access API (Chrome/Edge), so long 4K videos don't have to fit in memory.

Hardest material: virtuoso piano writing with heavy pedal (Liszt, the Chopin coda), where some bars are off by
1–4 s and need a drag in the timeline. What made the biggest differences while tuning on these recordings:
an onset feature next to chroma, a penalty on tempo jumps (repetitive passages), and letting the score hold
freely for a short time at notated fermatas (Beethoven 5).

To rerun the orchestral benchmark: download `BSED.zip` from the Zenodo record, run
`python test/bsed_truth.py <dir with the note-alignment CSVs>`, put `X.musicxml`, `X.wav` and `X.truth.json` side by side,
and run `RESULT=out.jsonl ASSETS=dir test/bench.sh X ...; python test/summarize.py out.jsonl`.
