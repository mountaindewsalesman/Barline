"""Measure-start ground truth from BSED note-level alignments (Zenodo record 20344500).
For each measure, truth = median onset of the notes that start exactly on its downbeat.
  python test/bsed_truth.py BSED_DIR   (needs the *_<n>_*.csv note alignments; writes *.truth.json)
"""
import csv, glob, json, os, statistics, sys
d = sys.argv[1]
for f in sorted(glob.glob(f'{d}/BSED-*_[0-9]_*.csv')):
    by = {}
    for r in csv.DictReader(open(f), delimiter=';'):
        m = float(r['start_meas'])
        if abs(m - round(m)) < 1e-6: by.setdefault(int(round(m)), []).append(float(r['start_sec']))
    truth = [{'label': str(m), 't': statistics.median(v)} for m, v in sorted(by.items())]
    json.dump(truth, open(f[:-4] + '.truth.json', 'w'))
print('ok')
