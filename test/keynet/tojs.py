# writes the weights from train.py (out/weights.json) into js/keynet.js
import json, os, re, sys
w = json.load(open(os.environ.get('OUT', 'out') + '/weights.json'))
lines = [f"  {n}: {{ shape: {w[n]['shape']}, q: '{w[n]['q']}', s: '{w[n]['s']}', b: '{w[n]['b']}' }}," for n in ['c1', 'c2', 'c3', 'c4', 'f1', 'f2']]
p = sys.argv[1] if len(sys.argv) > 1 else 'js/keynet.js'
src = open(p).read()
src = re.sub(r'const WEIGHTS = \{\n.*?\};', lambda m: 'const WEIGHTS = {\n' + '\n'.join(lines) + '\n};', src, flags=re.S)
open(p, 'w').write(src)
