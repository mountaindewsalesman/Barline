# Synthetic training crops for the key signature net: the start of a staff (a clef, then 0-7 sharps or flats,
# then perhaps a time signature, then music), drawn with SMuFL fonts, degraded like a scan and binarised.
# Output: crops of 60 x 96 (10 x 16 staff spaces at 6 px per space) whose left edge is just before the clef,
# area-averaged from the binary image the same way js/keynet.js samples a page. Label: sharps - flats + 7 (0..14).
import sys, os, math, random
import numpy as np
from PIL import Image
import importlib.util
_spec = importlib.util.spec_from_file_location('clefgen', os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'clefnet', 'gen.py'))
clefgen = importlib.util.module_from_spec(_spec); sys.modules['clefgen'] = clefgen; _spec.loader.exec_module(clefgen)
from clefgen import (MUSIC, Scene, ACC, CLEF_CH, CLEF_LINE, KEY_SHIFT, RESTS, G, F, C,
                 note, key_sig, time_sig, stuff_left, degrade)

ROWS, COLS, PPS = 60, 96, 6
LEFT = 0.5   # spaces of the window left of the clef's left edge

def sample(B, x0, cy, sp):
    """area average of B over ROWS x COLS cells of sp/6 px, the window's left edge at x0, centred on cy"""
    f = sp / PPS
    def weights(c0, n, size):
        Wt = np.zeros((n, size), np.float32)
        for i in range(n):
            a = c0 + i * f; b = a + f
            for p in range(max(0, math.floor(a)), min(size, math.ceil(b))):
                Wt[i, p] = min(b, p + 1) - max(a, p)
        return Wt
    Wy = weights(cy - ROWS / 2 * f, ROWS, B.shape[0]); Wx = weights(x0, COLS, B.shape[1])
    return (Wy @ B.astype(np.float32) @ Wx.T) / (f * f)

def music(sc, path, x, lt):
    """notes (some with accidentals, some chords), rests and barlines up to the window's end"""
    while x < sc.W:
        r = random.random()
        if r < 0.72:
            L = random.choice(np.arange(-3, 7.5, 0.5))
            if random.random() < 0.3: x = sc.glyph(path, ACC[random.choice('#bn')], x, L)[1] + sc.sp * random.uniform(0.1, 0.3)
            x0, x1 = note(sc, path, x + sc.sp * 0.6, L, lt=lt)
            for _ in range(random.choice([0, 0, 0, 1, 2])): note(sc, path, (x0 + x1) / 2, L + random.choice([1, 1.5, 2, 2.5, 3.5]), stem=False, lt=lt)
            x = x1 + sc.sp * random.uniform(0.5, 2.5)
        elif r < 0.9:
            x = sc.glyph(path, random.choice(RESTS), x, 2)[1] + sc.sp * random.uniform(0.6, 2.5)
        else:
            sw = max(1, sc.sp * random.uniform(0.08, 0.18)); sc.vline(x, sc.y(0), sc.y(4), sw); x += sc.sp * random.uniform(1, 2)

def scene(key, path):
    sp = random.uniform(7.0, 26.0)
    W, H = int(sp * 19), int(sp * 16)
    top = sp * 6 + random.uniform(-0.15, 0.15) * sp
    sc = Scene(sp, W, H, top)
    lt = max(1.0, sp * random.uniform(0.07, 0.17))
    gap_up, gap_dn = sp * random.uniform(2.5, 9), sp * random.uniform(2.5, 9)
    slope = random.uniform(-0.004, 0.004)
    sc.staff(top, lt, slope=slope)
    nb_up = random.random() < 0.6; nb_dn = random.random() < 0.6
    if nb_up: sc.staff(top - gap_up - 4 * sp, lt, slope=slope)
    if nb_dn: sc.staff(top + 4 * sp + gap_dn, lt, slope=slope)
    sys_top = top - (gap_up + 4 * sp if nb_up and random.random() < 0.7 else 0)
    sys_bot = top + 4 * sp + (gap_dn + 4 * sp if nb_dn and random.random() < 0.7 else 0)
    # the clef: a header clef (or, sometimes, a smaller one, as after a clef change at the line's end)
    clef = random.choices([G, F, C], [0.45, 0.4, 0.15])[0]
    ch = random.choice(CLEF_CH[clef]); line = CLEF_LINE[clef][0] + random.uniform(-0.1, 0.1)
    cx0 = W / 2 - (COLS / PPS / 2 - LEFT) * sp   # the window, centred on the image, starts LEFT spaces before the clef
    # (degrade() skews and scales about the image's centre)
    scale = random.uniform(0.9, 1.08) if random.random() < 0.9 else random.uniform(0.7, 0.85)
    x0, x1, _, _ = sc.glyph(path, ch, cx0, line, scale=scale)
    stuff_left(sc, path, x0 - sp * random.uniform(0.2, 0.6), lt, sys_top, sys_bot, True)
    # neighbouring staves: their own clefs and keys at about the same x
    for yy, on in ((top - gap_up - 4 * sp, nb_up), (top + 4 * sp + gap_dn, nb_dn)):
        if on and random.random() < 0.8:
            c2 = random.choice([G, F]); sub = Scene.__new__(Scene); sub.__dict__.update(sc.__dict__); sub.top = yy
            xx = sub.glyph(path, CLEF_CH[c2][0], cx0 + random.uniform(-0.3, 0.3) * sp, CLEF_LINE[c2][0])[1]
            k2 = key if random.random() < 0.8 else random.randint(-7, 7)
            if k2: key_sig(sub, path, xx + sp * random.uniform(0.3, 1.0), c2, abs(k2), '#' if k2 > 0 else 'b', sp * random.uniform(0.05, 0.3))
    x = x1 + sp * random.uniform(0.25, 1.1)
    # a key change at the start of the line: naturals cancelling the old key, then the new one
    if random.random() < 0.06:
        old = random.choice([k for k in range(-7, 8) if k and abs(k) != abs(key)] or [1])
        x = key_sig_naturals(sc, path, x, clef, old, sp * random.uniform(0.05, 0.3)) + sp * random.uniform(0.2, 0.8)
    if key: x = key_sig(sc, path, x, clef, abs(key), '#' if key > 0 else 'b', sp * random.uniform(-0.05, 0.35))
    x += sp * random.uniform(0.4, 1.4)
    if random.random() < 0.08:   # a start-repeat sign
        sw = max(1, sp * random.uniform(0.08, 0.18)); sc.vline(x, sc.y(0), sc.y(4), sw * 3); sc.vline(x + sp * 0.5, sc.y(0), sc.y(4), sw)
        for L in (1.5, 2.5): sc.d.ellipse([x + sp * 0.8, sc.y(L) - sp * 0.22, x + sp * 1.2, sc.y(L) + sp * 0.22], fill=255)
        x += sp * 1.8
    if random.random() < 0.4: x = time_sig(sc, path, x) + sp * random.uniform(0.6, 1.5)
    music(sc, path, x + sp * random.uniform(0, 0.8), lt)
    if random.random() < 0.3:
        sc.text(random.choice(['Allegro', 'p', 'cresc.', 'dolce', 'f', 'Andante', '3', 'mf', '12', '45']), random.uniform(0, W * 0.7), sc.y(random.choice([-2, -1.5, 6, 7])), sp * random.uniform(1.4, 2.6))
    return sc, x0

def key_sig_naturals(sc, path, x, clef, old, gap):
    from clefgen import SHARP_LINES_G, FLAT_LINES_G
    lines = SHARP_LINES_G if old > 0 else FLAT_LINES_G
    sh = KEY_SHIFT.get(clef, 0)
    for i in range(abs(old)):
        L = lines[i] + sh
        if old > 0 and L > 3.6: L -= 3.5
        x = sc.glyph(path, ACC['n'], x, L)[1] + gap
    return x

def make(n, fonts, seed):
    random.seed(seed); np.random.seed(seed % (2 ** 32))
    X = np.zeros((n, ROWS, COLS), np.uint8); Y = np.zeros(n, np.uint8)
    for i in range(n):
        key = random.choices(range(-7, 8), [3, 3, 4, 5, 6, 7, 8, 10, 8, 7, 6, 5, 4, 3, 3])[0]
        path = MUSIC[random.choice(fonts)]
        sc, x0 = scene(key, path)
        B = degrade(sc)
        # the window starts a little left of the clef (as js/keynet.js places it), with some error
        wx = x0 - (LEFT + random.uniform(-0.35, 0.35)) * sc.sp
        X[i] = np.clip(sample(B, wx, sc.top + 2 * sc.sp, sc.sp) * 255 + 0.5, 0, 255).astype(np.uint8); Y[i] = key + 7
    return X, Y

if __name__ == '__main__':
    out, n, fonts, seed = sys.argv[1], int(sys.argv[2]), sys.argv[3].split(','), int(sys.argv[4])
    X, Y = make(n, fonts, seed)
    np.savez_compressed(out, X=X, Y=Y)
