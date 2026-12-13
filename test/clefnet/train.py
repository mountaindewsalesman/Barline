import os, sys, json, base64, numpy as np, torch, torch.nn as nn, torch.nn.functional as Fn
torch.set_num_threads(4); torch.manual_seed(0)
D = os.environ.get('OUT', 'out') + '/'
tr = [np.load(D + f'tr{i}.npz') for i in range(1, 5)] + [np.load(D + f) for f in sys.argv[2:]]
X = torch.tensor(np.concatenate([t['X'] for t in tr])).float().div(255).unsqueeze(1)
Y = torch.tensor(np.concatenate([t['Y'] for t in tr])).long()
va = np.load(D + 'va.npz'); Xv = torch.tensor(va['X']).float().div(255).unsqueeze(1); Yv = torch.tensor(va['Y']).long()

class Net(nn.Module):
    def __init__(s):
        super().__init__()
        s.c1 = nn.Conv2d(1, 8, 3, padding=1); s.c2 = nn.Conv2d(8, 16, 3, padding=1); s.c3 = nn.Conv2d(16, 24, 3, padding=1)
        s.f1 = nn.Linear(24 * 7 * 3, 32); s.f2 = nn.Linear(32, 4)
    def forward(s, x):
        x = Fn.max_pool2d(Fn.relu(s.c1(x)), 2); x = Fn.max_pool2d(Fn.relu(s.c2(x)), 2); x = Fn.max_pool2d(Fn.relu(s.c3(x)), 2)
        return s.f2(Fn.relu(s.f1(x.flatten(1))))

def shift(x):  # random shifts of up to 2 px (a third of a space)
    dx, dy = np.random.randint(-2, 3, 2)
    return torch.roll(x, (int(dy), int(dx)), (2, 3))

net = Net(); opt = torch.optim.Adam(net.parameters(), 2e-3)
E = int(sys.argv[1]) if len(sys.argv) > 1 else 12
sched = torch.optim.lr_scheduler.OneCycleLR(opt, 3e-3, total_steps=E * (len(X) // 256 + 1))
def evaluate():
    net.eval()
    with torch.no_grad(): p = net(Xv).softmax(1)
    net.train(); pred = p.argmax(1)
    cm = np.zeros((4, 4), int)
    for a, b in zip(Yv.tolist(), pred.tolist()): cm[a, b] += 1
    return (pred == Yv).float().mean().item(), cm, p
for ep in range(E):
    perm = torch.randperm(len(X)); tot = 0
    for i in range(0, len(X), 256):
        idx = perm[i:i + 256]; xb = shift(X[idx]); xb = xb * (0.85 + 0.15 * torch.rand(len(idx), 1, 1, 1))
        loss = Fn.cross_entropy(net(xb), Y[idx], label_smoothing=0.02)
        opt.zero_grad(); loss.backward(); opt.step(); sched.step(); tot += loss.item() * len(idx)
    acc, cm, _ = evaluate(); print(ep, round(tot / len(X), 4), 'val', round(acc, 4), flush=True)
acc, cm, p = evaluate(); print(cm)
torch.save(net.state_dict(), D + 'net.pt')

# export: int8 weights with a scale per output channel, biases float32, base64
def q(w):
    w = w.detach().numpy().astype(np.float32); o = w.shape[0]; flat = w.reshape(o, -1)
    sc = np.abs(flat).max(1) / 127 + 1e-12; qi = np.round(flat / sc[:, None]).astype(np.int8)
    return {'shape': list(w.shape), 'q': base64.b64encode(qi.tobytes()).decode(), 's': base64.b64encode(sc.astype(np.float32).tobytes()).decode()}
out = {}
for n in ['c1', 'c2', 'c3', 'f1', 'f2']:
    m = getattr(net, n); out[n] = q(m.weight); out[n]['b'] = base64.b64encode(m.bias.detach().numpy().astype(np.float32).tobytes()).decode()
json.dump(out, open(D + 'weights.json', 'w'))
# quantised accuracy
for n in ['c1', 'c2', 'c3', 'f1', 'f2']:
    m = getattr(net, n); w = m.weight.data; flat = w.reshape(w.shape[0], -1); sc = flat.abs().max(1).values / 127 + 1e-12
    m.weight.data = (torch.round(flat / sc[:, None]) * sc[:, None]).reshape(w.shape)
print('quantised val', evaluate()[0])
