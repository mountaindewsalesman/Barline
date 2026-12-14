# trains the key signature net on keygen.py's crops (out/tr1..4.npz, out/va.npz); writes out/weights.json
import os, sys, json, base64, numpy as np, torch, torch.nn as nn, torch.nn.functional as Fn
torch.set_num_threads(4); torch.manual_seed(0)
D = os.environ.get('OUT', 'out') + '/'
tr = [np.load(D + f'tr{i}.npz') for i in range(1, 5)]
X = torch.tensor(np.concatenate([t['X'] for t in tr])).float().div(255).unsqueeze(1)
Y = torch.tensor(np.concatenate([t['Y'] for t in tr])).long()
va = np.load(D + 'va.npz'); Xv = torch.tensor(va['X']).float().div(255).unsqueeze(1); Yv = torch.tensor(va['Y']).long()
NC = 15

class Net(nn.Module):  # 60 x 96 -> 30x48 -> 15x24 -> 7x12 -> 3x6
    def __init__(s):
        super().__init__()
        s.c1 = nn.Conv2d(1, 8, 3, padding=1); s.c2 = nn.Conv2d(8, 16, 3, padding=1); s.c3 = nn.Conv2d(16, 24, 3, padding=1)
        s.c4 = nn.Conv2d(24, 32, 3, padding=1); s.f1 = nn.Linear(32 * 3 * 6, 48); s.f2 = nn.Linear(48, NC)
    def forward(s, x):
        for c in (s.c1, s.c2, s.c3, s.c4): x = Fn.max_pool2d(Fn.relu(c(x)), 2)
        return s.f2(Fn.relu(s.f1(x.flatten(1))))

def shift(x):  # random shifts of up to 2 px vertically, 3 px horizontally
    dy, dx = np.random.randint(-2, 3), np.random.randint(-3, 4)
    return torch.roll(x, (int(dy), int(dx)), (2, 3))

net = Net(); opt = torch.optim.Adam(net.parameters(), 2e-3)
E = int(sys.argv[1]) if len(sys.argv) > 1 else 14
sched = torch.optim.lr_scheduler.OneCycleLR(opt, 3e-3, total_steps=E * (len(X) // 256 + 1))
def evaluate():
    net.eval()
    with torch.no_grad(): p = torch.cat([net(Xv[i:i + 1000]) for i in range(0, len(Xv), 1000)]).softmax(1)
    net.train(); pred = p.argmax(1)
    return (pred == Yv).float().mean().item(), p
for ep in range(E):
    perm = torch.randperm(len(X)); tot = 0
    for i in range(0, len(X), 256):
        idx = perm[i:i + 256]; xb = shift(X[idx]); xb = xb * (0.85 + 0.15 * torch.rand(len(idx), 1, 1, 1))
        loss = Fn.cross_entropy(net(xb), Y[idx], label_smoothing=0.02)
        opt.zero_grad(); loss.backward(); opt.step(); sched.step(); tot += loss.item() * len(idx)
    acc, _ = evaluate(); print(ep, round(tot / len(X), 4), 'val', round(acc, 4), flush=True)
acc, p = evaluate()
pred = p.argmax(1); conf = p.max(1).values
for t in (0.5, 0.8, 0.9, 0.95):
    m = conf >= t; print(f'p>={t}: {m.float().mean():.3f} of crops, accuracy {(pred[m] == Yv[m]).float().mean():.4f}')
err = (pred != Yv).nonzero().flatten()[:30].tolist(); print('errors (true, predicted):', [(int(Yv[i]) - 7, int(pred[i]) - 7) for i in err])
torch.save(net.state_dict(), D + 'net.pt')

def q(w):
    w = w.detach().numpy().astype(np.float32); o = w.shape[0]; flat = w.reshape(o, -1)
    sc = np.abs(flat).max(1) / 127 + 1e-12; qi = np.round(flat / sc[:, None]).astype(np.int8)
    return {'shape': list(w.shape), 'q': base64.b64encode(qi.tobytes()).decode(), 's': base64.b64encode(sc.astype(np.float32).tobytes()).decode()}
L = ['c1', 'c2', 'c3', 'c4', 'f1', 'f2']; out = {}
for n in L:
    m = getattr(net, n); out[n] = q(m.weight); out[n]['b'] = base64.b64encode(m.bias.detach().numpy().astype(np.float32).tobytes()).decode()
json.dump(out, open(D + 'weights.json', 'w'))
for n in L:
    m = getattr(net, n); w = m.weight.data; flat = w.reshape(w.shape[0], -1); sc = flat.abs().max(1).values / 127 + 1e-12
    m.weight.data = (torch.round(flat / sc[:, None]) * sc[:, None]).reshape(w.shape)
print('quantised val', evaluate()[0])
