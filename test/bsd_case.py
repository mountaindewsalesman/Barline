"""Turn a BSD note-alignment CSV (Zenodo 20344500, full movements) into
  <name>.score.mid   score MIDI at the nominal tempo (repeats already unfolded, as performed)
  <name>.truth.json  measure-start times [{label, t}] (median aligned onset of the downbeat notes)
  python test/bsd_case.py file.csv
"""
import csv, json, statistics, sys
import mido
src = sys.argv[1]; base = src[:-4]
rows = list(csv.DictReader(open(src), delimiter=';'))
TPQ = 480
mid = mido.MidiFile(ticks_per_beat=TPQ); tr = mido.MidiTrack(); mid.tracks.append(tr)
ev = []
# bar starts (performance order) from each note's position within its bar
def barlen(ts): n, d = map(int, ts.split('/')); return n * 4 / d
bars = {}
for r in rows:
    m = float(r['start_meas']); frac = m - int(m + 1e-9)
    q0 = round(float(r['start_quarter']) - frac * barlen(r['time_sig']), 3)
    bars.setdefault(q0, r['time_sig'])
shift = -min(bars)  # first bar may start before quarter 0 (anacrusis): shift everything to start at 0
bars = {round(q + shift, 3): v for q, v in bars.items()}
for r in rows: r['start_quarter'] = str(float(r['start_quarter']) + shift)
bar_starts = sorted(bars)
last_ts = None
for q in bar_starts:
    if bars[q] != last_ts:
        n, d = map(int, bars[q].split('/')); ev.append((q, 0, mido.MetaMessage('time_signature', numerator=n, denominator=d, time=0))); last_ts = bars[q]
last_tempo = None
for r in sorted(rows, key=lambda r: float(r['start_quarter'])):
    q = float(r['start_quarter'])
    if r['tempo_qpm'] and r['tempo_qpm'] != last_tempo:
        ev.append((q, 0, mido.MetaMessage('set_tempo', tempo=int(60e6 / float(r['tempo_qpm'])), time=0))); last_tempo = r['tempo_qpm']
    p = int(r['pitch']); dq = max(0.05, float(r['duration_quarter']))
    if not 0 <= p <= 127: continue  # unpitched percussion
    ev.append((q, 2, mido.Message('note_on', note=p, velocity=80, time=0)))
    ev.append((q + dq, 1, mido.Message('note_off', note=p, velocity=0, time=0)))
ev.sort(key=lambda e: (e[0], e[1]))
t = 0
for q, _, m in ev:
    tick = round(q * TPQ); m.time = tick - t; t = tick; tr.append(m)
mid.save(base + '.score.mid')
# truth: downbeats in performance order -> our MIDI measure index (measures rebuilt from time signatures)
down = {}
for r in rows:
    m = float(r['start_meas'])
    if abs(m - round(m)) < 1e-6 and r['start_sec']: down.setdefault(float(r['start_quarter']), []).append(float(r['start_sec']))
# the app's MIDI parser rebuilds bars from the time signatures, which now sit on bar starts
q = 0.0; starts = []; k = 0; ch = [(bq, bars[bq]) for bq in bar_starts]
endq = max(float(r['start_quarter']) for r in rows)
while q <= endq + 1e-6:
    while k + 1 < len(ch) and ch[k + 1][0] <= q + 1e-6: k += 1
    starts.append(q); q += barlen(ch[k][1])
idx = {round(s, 3): i for i, s in enumerate(starts)}
truth = [{'label': str(idx[round(q, 3)] + 1), 't': statistics.median(v)} for q, v in sorted(down.items()) if round(q, 3) in idx]
json.dump(truth, open(base + '.truth.json', 'w'))
print(base, 'notes', len(rows), 'measures', len(starts), 'truth downbeats', len(truth), 'unmatched', len(down) - len(truth))
