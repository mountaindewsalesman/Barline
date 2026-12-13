"""Generate a synthetic test case: MusicXML (with a repeat + system breaks), engraved
SVG pages (Verovio), and a rubato audio rendering with known measure start times.

    pip install verovio numpy
    python test/make_test_assets.py out_dir
"""
import json, math, random, sys, wave, os
import numpy as np
import verovio

out = sys.argv[1] if len(sys.argv) > 1 else 'test/assets'
os.makedirs(out, exist_ok=True)
random.seed(4)

N_MEAS = 20
PROG = [[0, 4, 7], [9, 0, 4], [5, 9, 0], [7, 11, 2]]  # C Am F G (pitch classes)
STEPS = ['C', 'C', 'D', 'D', 'E', 'F', 'F', 'G', 'G', 'A', 'A', 'B']
ALTER = [0, 1, 0, 1, 0, 0, 1, 0, 1, 0, 1, 0]

measures = []  # list of (rh notes [(pitch, dur_q)], lh chord pitches)
for m in range(N_MEAS):
    ch = PROG[(m // 2) % 4] if m < 16 else PROG[(m * 3) % 4]
    rh = []
    for b in range(8):  # eighth notes
        pc = random.choice(ch + [ch[0] + 2])
        rh.append((72 + pc % 12, 0.5))
    lh = [48 + ch[0], 48 + ch[1] + (12 if ch[1] < ch[0] else 0)]
    measures.append((rh, lh))

def pitch_xml(p):
    pc, octv = p % 12, p // 12 - 1
    alt = f'<alter>{ALTER[pc]}</alter>' if ALTER[pc] else ''
    return f'<pitch><step>{STEPS[pc]}</step>{alt}<octave>{octv}</octave></pitch>'

REPEAT_END = 7  # measures 0..7 repeated
xml = ['<?xml version="1.0" encoding="UTF-8"?>',
       '<score-partwise version="3.1"><part-list><score-part id="P1"><part-name>Piano</part-name></score-part></part-list><part id="P1">']
for i, (rh, lh) in enumerate(measures):
    xml.append(f'<measure number="{i + 1}">')
    if i > 0 and i % 4 == 0:
        xml.append('<print new-system="yes"/>')
    if i == 0:
        xml.append('<attributes><divisions>2</divisions><key><fifths>0</fifths></key><time><beats>4</beats><beat-type>4</beat-type></time>'
                   '<staves>2</staves><clef number="1"><sign>G</sign><line>2</line></clef><clef number="2"><sign>F</sign><line>4</line></clef></attributes>'
                   '<direction placement="above"><direction-type><metronome><beat-unit>quarter</beat-unit><per-minute>100</per-minute></metronome></direction-type><sound tempo="100"/></direction>')
        xml.append('<barline location="left"><bar-style>heavy-light</bar-style><repeat direction="forward"/></barline>')
    for p, d in rh:
        xml.append(f'<note>{pitch_xml(p)}<duration>1</duration><voice>1</voice><type>eighth</type><staff>1</staff></note>')
    xml.append('<backup><duration>8</duration></backup>')
    for half in range(2):
        for k, p in enumerate(lh):
            chord = '<chord/>' if k else ''
            xml.append(f'<note>{chord}{pitch_xml(p)}<duration>4</duration><voice>2</voice><type>half</type><staff>2</staff></note>')
    if i == REPEAT_END:
        xml.append('<barline location="right"><bar-style>light-heavy</bar-style><repeat direction="backward"/></barline>')
    if i == N_MEAS - 1:
        xml.append('<barline location="right"><bar-style>light-heavy</bar-style></barline>')
    xml.append('</measure>')
xml.append('</part></score-partwise>')
mxl = '\n'.join(xml)
open(f'{out}/test.musicxml', 'w').write(mxl)

# ---- engrave
tk = verovio.toolkit()
tk.setOptions({'pageWidth': 2100, 'pageHeight': 2970, 'scale': 45, 'breaks': 'encoded', 'adjustPageHeight': False,
               'header': 'none', 'footer': 'none', 'pageMarginTop': 100, 'pageMarginBottom': 100})
tk.loadData(mxl)
for p in range(1, tk.getPageCount() + 1):
    open(f'{out}/page{p}.svg', 'w').write(tk.renderToSVG(p))
print('pages', tk.getPageCount())

# ---- synthesize with rubato
SR = 44100
order = list(range(0, REPEAT_END + 1)) * 2 + list(range(REPEAT_END + 1, N_MEAS))
lead = 1.7
t = lead
truth = []
events = []
for k, mi in enumerate(order):
    bpm = 100 + 22 * math.sin(k / 3.0)   # strong tempo variation
    qs = 60 / bpm
    truth.append({'measure': mi, 't': t})
    rh, lh = measures[mi]
    q = 0
    for p, d in rh:
        events.append((t + q * qs, d * qs, p, 0.30)); q += d
    for half in range(2):
        for p in lh:
            events.append((t + half * 2 * qs, 2 * qs, p, 0.22))
    t += 4 * qs
total = t + 2.0
audio = np.zeros(int(total * SR) + SR)
for (st, dur, p, amp) in events:
    f0 = 440 * 2 ** ((p - 69) / 12)
    n = int((dur + 0.6) * SR)
    tt = np.arange(n) / SR
    env = np.exp(-tt * 2.5) * np.minimum(1, tt / 0.005)
    env[int(dur * SR):] *= np.exp(-(tt[int(dur * SR):] - dur) * 12)
    sig = sum(np.sin(2 * np.pi * f0 * h * tt) / h ** 1.5 for h in range(1, 6))
    a = int(st * SR)
    audio[a:a + n] += amp * env * sig
audio += np.random.default_rng(0).normal(0, 0.002, len(audio))
audio /= np.abs(audio).max() * 1.1
pcm = (audio * 32767).astype('<i2')
with wave.open(f'{out}/test.wav', 'wb') as w:
    w.setnchannels(1); w.setsampwidth(2); w.setframerate(SR); w.writeframes(pcm.tobytes())
json.dump(truth, open(f'{out}/truth.json', 'w'))
print('audio', total, 's; events', len(truth))
