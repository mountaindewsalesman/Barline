"""Build real-piano test cases from ASAP (scores + downbeat annotations) and MAESTRO audio.
MAESTRO is one ~100 GB zip; single files are pulled with HTTP range requests.

  git clone --depth 1 https://github.com/fosfrancesco/asap-dataset ASAP
  python test/fetch_asap.py ASAP OUT  "Bach/Fugue/bwv_846" "Chopin/Ballades/1" ...
Writes OUT/<name>.musicxml, OUT/<name>.flac and OUT/<name>.truth.json
([{number, occurrence, t}] downbeat times in the flac's timeline).
"""
import csv, io, json, os, subprocess, sys, urllib.request, zipfile, ast

URL = 'https://storage.googleapis.com/magentadata/datasets/maestro/v3.0.0/maestro-v3.0.0.zip'

class HttpFile(io.RawIOBase):
    def __init__(self, url):
        self.url, self.pos = url, 0
        req = urllib.request.Request(url, method='HEAD')
        self.size = int(urllib.request.urlopen(req).headers['Content-Length'])
    def seekable(self): return True
    def readable(self): return True
    def tell(self): return self.pos
    def seek(self, off, whence=0):
        self.pos = off if whence == 0 else self.pos + off if whence == 1 else self.size + off
        return self.pos
    def readinto(self, b):
        n = min(len(b), self.size - self.pos)
        if n <= 0: return 0
        req = urllib.request.Request(self.url, headers={'Range': f'bytes={self.pos}-{self.pos + n - 1}'})
        data = urllib.request.urlopen(req).read()
        b[:len(data)] = data; self.pos += len(data); return len(data)

asap, out, folders = sys.argv[1], sys.argv[2], sys.argv[3:]
os.makedirs(out, exist_ok=True)
rows = list(csv.DictReader(open(f'{asap}/metadata.csv')))
ann = json.load(open(f'{asap}/asap_annotations.json'))
zf = zipfile.ZipFile(io.BufferedReader(HttpFile(URL), buffer_size=1 << 20))
for folder in folders:
    cand = [r for r in rows if r['folder'] == folder and r['maestro_audio_performance'] and ann.get(r['midi_performance'], {}).get('score_and_performance_aligned')]
    if not cand: print('no aligned MAESTRO performance for', folder); continue
    r = cand[0]
    name = folder.replace('/', '_')
    member = r['maestro_audio_performance'].replace('{maestro}', 'maestro-v3.0.0')
    start = float(r['start'] or 0); end = float(r['end']) if r['end'] else None
    pre = min(2.0, start)
    wav = f'{out}/{name}.wav'
    if not os.path.exists(f'{out}/{name}.flac'):
        print('fetching', member, flush=True)
        with zf.open(member) as src, open(wav, 'wb') as dst:
            while True:
                chunk = src.read(8 << 20)
                if not chunk: break
                dst.write(chunk)
        cmd = ['ffmpeg', '-loglevel', 'error', '-y', '-ss', str(start - pre), '-i', wav]
        if end: cmd += ['-t', str(end - start + pre + 2)]
        subprocess.run(cmd + ['-ac', '1', '-ar', '22050', f'{out}/{name}.flac'], check=True)
        os.remove(wav)
    # ASAP performance MIDI is a re-timed excerpt of the MAESTRO MIDI: find the offset from the first onsets
    import mido
    def onsets(m):
        t, o = 0, []
        for msg in m:
            t += msg.time
            if msg.type == 'note_on' and msg.velocity > 0: o.append(t)
        return o
    oa = onsets(mido.MidiFile(f'{asap}/{r["midi_performance"]}'))
    ob = onsets(mido.MidiFile(file=io.BytesIO(zf.read(r['maestro_midi_performance'].replace('{maestro}', 'maestro-v3.0.0')))))
    ob = [x for x in ob if x >= start - 0.05]
    offset = ob[0] - oa[0] - (start - pre)   # ASAP time + offset = time in our trimmed audio
    a = ann[r['midi_performance']]
    db = a['performance_downbeats']; mp = a['downbeats_score_map']
    db = ast.literal_eval(db) if isinstance(db, str) else db
    mp = ast.literal_eval(mp) if isinstance(mp, str) else mp
    seen, truth = {}, []
    for t, n in zip(db, mp):
        seen[n] = seen.get(n, 0) + 1
        truth.append({'number': str(n), 'occurrence': seen[n], 't': t + offset})
    json.dump(truth, open(f'{out}/{name}.truth.json', 'w'))
    subprocess.run(['cp', f'{asap}/{r["xml_score"]}', f'{out}/{name}.musicxml'])
    print(name, r['midi_performance'], len(truth), 'downbeats', flush=True)
