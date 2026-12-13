# Synthetic training crops for the clef net: a staff with a symbol in the middle of the window
# (a clef: G/F/C, or something else: accidentals, time signatures, notes, rests, barlines, braces, text...),
# random context left/right/above/below, drawn with SMuFL fonts, then degraded like a scan and binarised.
# Output: crops of 60 x 30 (10 x 5 staff spaces at 6 px per space), area-averaged from the binary image,
# the same way js/clefnet.js samples a page.
import sys, math, random
import numpy as np
from PIL import Image, ImageDraw, ImageFont, ImageFilter

import os
FD = os.environ.get('FONTS', 'fonts') + '/'   # the fonts folder of MuseScore's repository
MUSIC = {
    'bravura': 'bravura/Bravura.otf', 'leland': 'leland/Leland.otf', 'petaluma': 'petaluma/Petaluma.otf',
    'gootville': 'gootville/Gootville.otf', 'maestro': 'finalemaestro/FinaleMaestro.otf',
    'broadway': 'finalebroadway/FinaleBroadway.otf', 'jazz': 'musejazz/MuseJazz.otf', 'mscore': 'mscore/MScore.otf',
}
TEXT = ['FreeSerif.ttf', 'FreeSerifBold.ttf', 'FreeSerifItalic.ttf', 'FreeSans.ttf', 'edwin/Edwin-Roman.otf',
        'edwin/Edwin-Italic.otf', 'edwin/Edwin-Bold.otf']
ROWS, COLS, PPS = 60, 30, 6
NONE, G, F, C = 0, 1, 2, 3

_fc = {}
def font(path, size):
    k = (path, size)
    if k not in _fc: _fc[k] = ImageFont.truetype(FD + path, size)
    return _fc[k]

_has = {}
def has(path, ch):
    k = (path, ch)
    if k not in _has:
        f = font(path, 100)
        nd = f.getbbox(chr(0x10FFFD), anchor='ls')
        m = f.getmask(ch)
        _has[k] = m.getbbox() is not None and f.getbbox(ch, anchor='ls') != nd
    return _has[k]

class Scene:
    def __init__(s, sp, W, H, top):
        s.sp, s.W, s.H, s.top = sp, W, H, top  # top: y of the staff's top line in px
        s.img = Image.new('L', (W, H), 0); s.d = ImageDraw.Draw(s.img)
    def y(s, line):  # y of a staff position in px: line 0 = top line, 4 = bottom line, 0.5 steps = spaces
        return s.top + line * s.sp
    def glyph(s, path, ch, x, line, scale=1.0, xc=False):
        """draw a SMuFL glyph with its origin (baseline) at staff position `line`; x = left edge, or centre if xc"""
        if not has(path, ch): path = MUSIC['bravura']
        size = max(4, round(4 * s.sp * scale)); f = font(path, size)
        bb = f.getbbox(ch, anchor='ls')
        if xc: x = x - (bb[0] + bb[2]) / 2
        s.d.text((x, s.y(line)), ch, font=f, fill=255, anchor='ls')
        return x + bb[0], x + bb[2], s.y(line) + bb[1], s.y(line) + bb[3]
    def width(s, path, ch, scale=1.0):
        if not has(path, ch): path = MUSIC['bravura']
        bb = font(path, max(4, round(4 * s.sp * scale))).getbbox(ch, anchor='ls'); return bb[2] - bb[0]
    def text(s, txt, x, y, size, path=None):
        path = path or random.choice(TEXT)
        s.d.text((x, y), txt, font=font(path, max(4, round(size))), fill=255, anchor='ls')
    def vline(s, x, y0, y1, w):
        s.d.rectangle([x - w / 2, y0, x + w / 2, y1], fill=255)
    def staff(s, top, lt, x0=0, x1=None, slope=0.0):
        x1 = s.W if x1 is None else x1
        for k in range(5):
            y = top + k * s.sp
            s.d.polygon([(x0, y - lt / 2), (x1, y - lt / 2 + slope * (x1 - x0)), (x1, y + lt / 2 + slope * (x1 - x0)), (x0, y + lt / 2)], fill=255)

ACC = {'#': '', 'b': '', 'n': ''}
SHARP_LINES_G = [0, 1.5, -0.5, 1, 2.5, 0.5, 2]       # staff positions (0 = top line) of the sharps in a treble key
FLAT_LINES_G = [2, 0.5, 2.5, 1, 3, 1.5, 3.5]
CLEF_CH = {G: [''] * 6 + ['', ''], F: [''] * 6 + [''], C: ['']}
CLEF_LINE = {G: [3] * 20 + [4], F: [1] * 20 + [2], C: [2] * 6 + [1] * 3 + [3]}   # baseline position (0 = top line)
KEY_SHIFT = {G: 0, F: 1, C: 0.5}   # bass keys sit a step lower than treble keys
NOTEHEADS = ['', '', '', '', '']
RESTS = ['', '', '', '', '', '', '']
TIMEDIG = [chr(0xE080 + i) for i in range(10)]
DYN = ['', '', '', '', '', '']
MISC = ['', '', '', '', '', '', '', '', '']  # ornaments, articulations, fermata

def note(sc, path, x, line, stem=None, lt=1.0):
    """a notehead centred at x on staff position `line`, with a stem and ledger lines"""
    ch = random.choice(NOTEHEADS)
    x0, x1, _, _ = sc.glyph(path, ch, x, line + 0.5 * 0 + 0, xc=True)  # SMuFL heads: origin at the centre line
    for L in np.arange(-1, line - 0.01 + 0.5, 1) if line <= -1 else []:
        pass
    # ledger lines
    if line <= -1:
        for L in np.arange(-1, line - 0.01, -1): sc.d.rectangle([x0 - sc.sp * 0.3, sc.y(L) - lt / 2, x1 + sc.sp * 0.3, sc.y(L) + lt / 2], fill=255)
    if line >= 5:
        for L in np.arange(5, line + 0.01, 1): sc.d.rectangle([x0 - sc.sp * 0.3, sc.y(L) - lt / 2, x1 + sc.sp * 0.3, sc.y(L) + lt / 2], fill=255)
    if ch != '' and (stem if stem is not None else random.random() < 0.85):
        up = line > 2 if random.random() < 0.85 else line <= 2
        sw = max(1, sc.sp * random.uniform(0.08, 0.14))
        if up: sc.vline(x1 - sw / 2, sc.y(line - 3.5), sc.y(line), sw)
        else: sc.vline(x0 + sw / 2, sc.y(line), sc.y(line + 3.5), sw)
    return x0, x1

def key_sig(sc, path, x, clef, n, kind, gap):
    lines = SHARP_LINES_G if kind == '#' else FLAT_LINES_G
    sh = KEY_SHIFT.get(clef, 0)
    for i in range(n):
        L = lines[i] + sh
        if kind == '#' and L > 3.6: L -= 3.5
        x0, x1, _, _ = sc.glyph(path, ACC[kind], x, L)
        x = x1 + gap
    return x

def time_sig(sc, path, x):
    r = random.random()
    if r < 0.2: return sc.glyph(path, random.choice(['', '']), x, 2)[1]
    a, b = random.choice([('2', '4'), ('3', '4'), ('4', '4'), ('6', '8'), ('3', '8'), ('2', '2'), ('12', '8'), ('9', '8'), ('5', '4'), ('3', '2')])
    xe = x
    for row, s in ((1, a), (3, b)):
        xx = x
        for ch in s: xx = sc.glyph(path, TIMEDIG[int(ch)], xx, row)[1]
        xe = max(xe, xx)
    return xe

def stuff_right(sc, path, x, clef, lt):
    """what follows on the right: key signature, time signature, notes"""
    r = random.random()
    if r < 0.55 and clef:
        n = random.choice([1, 1, 2, 2, 3, 3, 4, 5, 6, 7]); x = key_sig(sc, path, x, clef, n, random.choice('#b'), sc.sp * random.uniform(0.05, 0.3))
        x += sc.sp * random.uniform(0.4, 1.2)
    if random.random() < 0.4: x = time_sig(sc, path, x) + sc.sp * random.uniform(0.6, 1.5)
    while x < sc.W:
        if random.random() < 0.8:
            L = random.choice(np.arange(-3, 7.5, 0.5))
            if random.random() < 0.25: x = sc.glyph(path, ACC[random.choice('#bn')], x, L)[1] + sc.sp * 0.2
            x0, x1 = note(sc, path, x + sc.sp * 0.6, L, lt=lt)
            if random.random() < 0.3: note(sc, path, (x0 + x1) / 2, L + random.choice([1, 1.5, 2, 2.5]), stem=False, lt=lt)
            x = x1 + sc.sp * random.uniform(0.6, 3)
        else:
            x = sc.glyph(path, random.choice(RESTS), x, 2)[1] + sc.sp * random.uniform(0.6, 2.5)

def stuff_left(sc, path, x, lt, sys_top, sys_bot, first):
    """what stands on the left, ending at x: a system start (barline, brace, bracket) or notes, a barline"""
    r = random.random()
    sw = max(1, sc.sp * random.uniform(0.08, 0.18))
    if first:
        if r < 0.75:
            bx = x - sc.sp * random.uniform(0.6, 1.6)
            sc.vline(bx, sys_top, sys_bot, sw)
            if random.random() < 0.6:   # brace or bracket further left
                gx = bx - sc.sp * random.uniform(0.3, 1.0)
                if random.random() < 0.6:
                    h = sys_bot - sys_top; f = font(path if has(path, '') else MUSIC['bravura'], max(4, round(h)))
                    bb = f.getbbox('', anchor='ls')
                    sc.d.text((gx - bb[2], sys_bot), '', font=f, fill=255, anchor='ls')
                else:
                    tw = sc.sp * random.uniform(0.4, 0.6); sc.d.rectangle([gx - tw, sys_top - sc.sp * 0.3, gx, sys_bot + sc.sp * 0.3], fill=255)
                    sc.glyph(path, '', gx - tw, -0.3 + (sys_top - sc.top) / sc.sp, scale=1)
        if random.random() < 0.4:  # bar number or instrument label
            sc.text(str(random.randint(2, 250)), x - sc.sp * random.uniform(1.5, 0.2), sc.y(random.uniform(-1.2, -2.2)), sc.sp * random.uniform(1.2, 2.2))
    else:
        if r < 0.5:
            bx = x - sc.sp * random.uniform(0.4, 1.5); sc.vline(bx, sc.y(0), sc.y(4), sw)
            if random.random() < 0.2: sc.vline(bx - sc.sp * 0.5, sc.y(0), sc.y(4), sw * 2.5)
            x = bx - sc.sp * 0.8
        while x > 0:
            L = random.choice(np.arange(-3, 7.5, 0.5))
            x0, x1 = note(sc, path, x - sc.sp * 0.8, L, lt=lt)
            x = x0 - sc.sp * random.uniform(0.6, 3)

def target(sc, path, cls, cx, lt, first):
    """draw the symbol in the middle; returns its clef (for the key) and its x extent"""
    if cls != NONE:
        ch = random.choice(CLEF_CH[cls]); line = random.choice(CLEF_LINE[cls])
        scale = random.uniform(0.92, 1.08) if first or random.random() < 0.5 else random.uniform(0.68, 0.85)
        line += random.uniform(-0.12, 0.12)
        x0, x1, _, _ = sc.glyph(path, ch, cx, line, scale=scale, xc=True)
        return cls, x0, x1
    r = random.random(); clef = random.choice([G, F, C])
    if r < 0.2:    # key signature accidentals
        kind = random.choice('#bn'); n = random.randint(1, 4)
        w = sc.width(path, ACC[kind]); x = cx - w * random.uniform(0.5, n - 0.5)
        x1 = key_sig(sc, path, x, clef, n, kind if kind != 'n' else random.choice('#b'), sc.sp * random.uniform(0.05, 0.3))
        return clef, x, x1
    if r < 0.33:   # time signature
        x0 = cx - sc.sp * random.uniform(0.6, 1.2); return clef, x0, time_sig(sc, path, x0)
    if r < 0.58:   # notes / chords with accidentals
        L = random.choice(np.arange(-3, 7.5, 0.5))
        if random.random() < 0.35: sc.glyph(path, ACC[random.choice('#bn')], cx - sc.sp * random.uniform(1.3, 1.9), L)
        x0, x1 = note(sc, path, cx, L, lt=lt)
        for _ in range(random.choice([0, 0, 1, 2, 3])): note(sc, path, cx, L + random.choice([1, 1.5, 2, 2.5, 3.5]), stem=False, lt=lt)
        return None, x0, x1
    if r < 0.68:   # rest
        x0, x1, _, _ = sc.glyph(path, random.choice(RESTS), cx, random.choice([2, 2, 1, 3]), xc=True); return None, x0, x1
    if r < 0.78:   # barlines, repeats
        sw = max(1, sc.sp * random.uniform(0.08, 0.18)); k = random.random()
        sc.vline(cx, sc.y(0), sc.y(4), sw)
        if k < 0.5: sc.vline(cx + sc.sp * 0.5, sc.y(0), sc.y(4), sw * random.choice([1, 3]))
        if k < 0.25:
            for L in (1.5, 2.5): sc.d.ellipse([cx - sc.sp * 0.6, sc.y(L) - sc.sp * 0.22, cx - sc.sp * 0.2, sc.y(L) + sc.sp * 0.22], fill=255)
        return None, cx - sw, cx + sc.sp * 0.6
    if r < 0.84:   # brace / bracket (a system start drawn at the window's centre)
        if random.random() < 0.6:
            h = sc.sp * random.uniform(9, 20); f = font(path if has(path, '') else MUSIC['bravura'], max(4, round(h)))
            bb = f.getbbox('', anchor='ls'); yb = sc.y(4) + random.uniform(0.2, 0.7) * h
            sc.d.text((cx - (bb[0] + bb[2]) / 2, yb), '', font=f, fill=255, anchor='ls')
        else:
            tw = sc.sp * random.uniform(0.4, 0.6); sc.d.rectangle([cx - tw / 2, 0, cx + tw / 2, sc.H], fill=255)
        return None, cx - sc.sp, cx + sc.sp
    if r < 0.92:   # text in the staff area / dynamics / ornaments
        if random.random() < 0.5:
            t = random.choice(['8', '15', '3', 'p', 'f', 'B', 'S', 'Pno.', 'a', '6', 'rit.', 'Ob.', 'Vl.', 'II', 'Ped.', 'Cl.', 'tr'])
            sc.text(t, cx - sc.sp * random.uniform(0.5, 1.5), sc.y(random.uniform(1, 5)), sc.sp * random.uniform(1.5, 3.5))
        else:
            sc.glyph(path, random.choice(DYN + MISC), cx, random.uniform(-1, 6), xc=True, scale=random.uniform(0.8, 1.4))
        return None, cx - sc.sp, cx + sc.sp
    if r < 0.96:   # a clef only partly in the window (the net sees its edge)
        c2 = random.choice([G, F, C]); off = random.choice([-1, 1]) * sc.sp * random.uniform(1.9, 2.6)
        sc.glyph(path, CLEF_CH[c2][0], cx + off, CLEF_LINE[c2][0], xc=True)
        return c2, cx, cx
    return None, cx, cx    # empty staff

def scene(cls, path, rng_first=None):
    sp = random.uniform(7.0, 26.0)
    first = random.random() < 0.7 if rng_first is None else rng_first
    W, H = int(sp * 18), int(sp * 16)
    top = sp * 6 + random.uniform(-0.15, 0.15) * sp   # staff centred near the window's middle (staff-finding error)
    sc = Scene(sp, W, H, top)
    lt = max(1.0, sp * random.uniform(0.07, 0.17))
    # this staff and neighbours above/below
    gap_up, gap_dn = sp * random.uniform(2.5, 9), sp * random.uniform(2.5, 9)
    slope = random.uniform(-0.004, 0.004)
    sc.staff(top, lt, slope=slope)
    nb_up = random.random() < 0.6; nb_dn = random.random() < 0.6
    if nb_up: sc.staff(top - gap_up - 4 * sp, lt, slope=slope)
    if nb_dn: sc.staff(top + 4 * sp + gap_dn, lt, slope=slope)
    sys_top = top - (gap_up + 4 * sp if nb_up and random.random() < 0.7 else 0)
    sys_bot = top + 4 * sp + (gap_dn + 4 * sp if nb_dn and random.random() < 0.7 else 0)
    cx = W / 2 + random.uniform(-0.35, 0.35) * sp
    clef, x0, x1 = target(sc, path, cls, cx, lt, first)
    # neighbours' own symbols, roughly at the same x (other staves' clefs or notes)
    for yy, on in ((top - gap_up - 4 * sp, nb_up), (top + 4 * sp + gap_dn, nb_dn)):
        if on and random.random() < 0.7:
            c2 = random.choice([G, F, C]); sub = Scene.__new__(Scene); sub.__dict__.update(sc.__dict__); sub.top = yy
            sub.glyph(path, CLEF_CH[c2][0], cx + random.uniform(-0.5, 0.5) * sp, CLEF_LINE[c2][0], xc=True)
    if cls == NONE and clef in (G, F, C) and random.random() < 0.6 and x0 - sp * 3 > 0:
        # a clef on the left of the accidentals / time signature
        sc.glyph(path, CLEF_CH[clef][0], x0 - sp * random.uniform(1.6, 2.2), CLEF_LINE[clef][0], xc=True)
        stuff_left(sc, path, x0 - sp * 3.2, lt, sys_top, sys_bot, first)
    else:
        stuff_left(sc, path, x0 - sp * random.uniform(0.2, 0.8), lt, sys_top, sys_bot, first)
    stuff_right(sc, path, x1 + sp * random.uniform(0.3, 1.2), clef if cls != NONE else None, lt)
    if random.random() < 0.3:  # text or a slur above/below
        sc.text(random.choice(['Allegro', 'p', 'cresc.', 'dolce', 'f', 'Andante', '3', 'mf']), random.uniform(0, W * 0.7), sc.y(random.choice([-2, -1.5, 6, 7])), sp * random.uniform(1.4, 2.6))
    return sc, cx

def degrade(sc):
    im = sc.img
    # skew/rotate/shear the page a little
    a = math.radians(random.uniform(-1.5, 1.5)); sh = random.uniform(-0.04, 0.04); sx = random.uniform(0.88, 1.15)
    cx, cy = sc.W / 2, sc.H / 2
    ca, sa = math.cos(a), math.sin(a)
    # inverse map: output (x,y) -> input
    m = [ca / sx, sa / sx + sh, 0, -sa, ca, 0]
    m[2] = cx - m[0] * cx - m[1] * cy; m[5] = cy - m[3] * cx - m[4] * cy
    im = im.transform(im.size, Image.AFFINE, m, resample=Image.BILINEAR)
    arr = np.asarray(im, np.float32) / 255
    b = random.uniform(0, 0.12) * sc.sp
    if b > 0.3: arr = np.asarray(Image.fromarray((arr * 255).astype(np.uint8)).filter(ImageFilter.GaussianBlur(b)), np.float32) / 255
    arr = arr + np.random.normal(0, random.uniform(0, 0.25), arr.shape)
    if random.random() < 0.3:   # blotchy paper / toner: low-frequency noise
        lo = np.random.normal(0, 1, (max(2, sc.H // 20), max(2, sc.W // 20))).astype(np.float32)
        lo = np.asarray(Image.fromarray(lo).resize((sc.W, sc.H), Image.BILINEAR)) * random.uniform(0.05, 0.2)
        arr = arr + lo
    th = random.uniform(0.3, 0.65)
    B = (arr > th).astype(np.uint8)
    if random.random() < 0.15:  # speckles
        n = int(B.size * random.uniform(0.0002, 0.002)); ys = np.random.randint(0, sc.H, n); xs = np.random.randint(0, sc.W, n); B[ys, xs] = 1
    return B

def sample(B, cx, cy, sp):
    """area average of the binary image over ROWS x COLS cells of sp/6 px around (cx, cy) -- as js/clefnet.js"""
    f = sp / PPS
    def weights(c0, n, size):
        Wt = np.zeros((n, size), np.float32)
        for i in range(n):
            a = c0 + i * f; b = a + f
            for p in range(max(0, math.floor(a)), min(size, math.ceil(b))):
                Wt[i, p] = min(b, p + 1) - max(a, p)
        return Wt
    Wy = weights(cy - ROWS / 2 * f, ROWS, B.shape[0]); Wx = weights(cx - COLS / 2 * f, COLS, B.shape[1])
    return (Wy @ B.astype(np.float32) @ Wx.T) / (f * f)

def make(n, fonts, seed):
    random.seed(seed); np.random.seed(seed % (2 ** 32))
    X = np.zeros((n, ROWS, COLS), np.uint8); Y = np.zeros(n, np.uint8)
    for i in range(n):
        cls = random.choices([NONE, G, F, C], [0.46, 0.2, 0.2, 0.14])[0]
        path = MUSIC[random.choice(fonts)]
        sc, cx = scene(cls, path)
        B = degrade(sc)
        X[i] = np.clip(sample(B, cx, sc.top + 2 * sc.sp, sc.sp) * 255 + 0.5, 0, 255).astype(np.uint8); Y[i] = cls
    return X, Y

if __name__ == '__main__':
    out, n, fonts, seed = sys.argv[1], int(sys.argv[2]), sys.argv[3].split(','), int(sys.argv[4])
    X, Y = make(n, fonts, seed)
    np.savez_compressed(out, X=X, Y=Y)
