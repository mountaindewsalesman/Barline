# Score Follow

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

1. **Score**: load a PDF or page images (scans work; ~150–300 dpi is ideal). Staves, systems and barlines are
   detected automatically. Check the blue system boxes and green barlines on the page view. Fix them with the
   tools: drag barlines and system edges, *Add barline*, *Remove barline*, *Draw system*, *Delete system*.
   If a system's staves are not grouped correctly, set *Staves / system* and re-detect.
2. **Timing**. Choose one of these:
   * **Auto-align** (recommended): also load a **MusicXML** (or MIDI) of the piece, then click *Auto-align to audio*.
     If the barline count differs from the MusicXML, *Fit measures to MusicXML* re-splits each system using the
     MusicXML's system breaks (works when the MusicXML came from OMR of the same edition, e.g. Audiveris).
   * **Tap**: play the audio and press **M** at each downbeat, or **S** at the start of each system. With **S**,
     the measures in between are spread over the system automatically.
   * **Spread evenly** as a rough start, then fix markers.
   The timeline shows one marker per measure (orange = a new line starts). Drag markers, edit the selected one
   (measure number, time), press Del to delete, use ←/→ to nudge, and Ctrl+Z to undo. Repeats are handled by
   pointing markers at the measure that is played (auto-align unfolds repeats, voltas and D.C./D.S. from the MusicXML).
3. **Video**: pick the output format (16:9, 9:16, 1:1, 4:3, 21:9, custom) and a style:
   * **Lines**: N systems at once (*auto* fits as many full-width systems as the aspect ratio allows).
     *staggered* = half-page turns (the line that just finished is replaced while you play the next one),
     *paged* = the whole block turns at once, *rolling* = lines scroll up smoothly.
   * **Horizontal scroll**: all systems stitched into one strip with a fixed playhead.
     *Constant speed* stretches each measure to its duration, so the music moves at an even pace.
   * Cursor: bar, measure box, both or none; colours; crop padding.
4. **Export**: renders every frame offline (faster than real time) and muxes the original audio into an MP4
   (H.264 + AAC/Opus, or VP9/WebM where H.264 encoding is unavailable). Needs Chrome, Edge or Safari (WebCodecs).

*Save project* stores the pages, layout, timings and settings in one JSON file. Audio is not stored; load it again after opening a project.

## Getting MusicXML for auto-alignment

The aligner needs the notes. In order of preference:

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
It is optional and only needed when no MusicXML/MIDI exists. A desktop/Python version would add install friction for little gain.

## Layout of the code

| file | what |
|---|---|
| `js/layout.js` | PDF/image loading (pdf.js), staff-line → staff → system → barline detection, fitting measures to MusicXML |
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

Results on real concert recordings (MAESTRO audio, ASAP downbeat annotations), measure-start error:

| piece | measures | median | 90th pct | within 0.5 s |
|---|---|---|---|---|
| Bach, Fugue BWV 846 | 26 | 28 ms | 80 ms | 100 % |
| Chopin, Ballade no. 1 | 264 | 55 ms | 241 ms | 93 % |
| Haydn, Sonata Hob. XVI:39/iii (with repeats) | 242 | 22 ms | 57 ms | 100 % |
| Mozart, Sonata K. 332/i | 229 | 23 ms | 57 ms | 100 % |
| Schubert, Impromptu D. 899/3 | 86 | 66 ms | 160 ms | 100 % |
| Liszt, Mephisto Waltz no. 1 | 903 | 79 ms | 592 ms | 88 % |
| Debussy, Pour le piano/i | 162 | 36 ms | 102 ms | 98 % |
