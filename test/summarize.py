import json, sys, statistics as st
rs=[json.loads(l) for l in open(sys.argv[1])]
allerr_n=sum(r['n'] for r in rs)
w=lambda k: sum(float(r[k][:-1])*r['n'] for r in rs)/allerr_n
print(f"{len(rs)} recordings, {allerr_n} measures | median-of-medians {1000*st.median(r['median'] for r in rs):.0f}ms | <0.25s {w('lt250'):.1f}% <0.5s {w('lt500'):.1f}% <1s {w('lt1000'):.1f}%")
for r in sorted(rs,key=lambda r:-r['mean'])[:int(sys.argv[2]) if len(sys.argv)>2 else 6]: print('  ',r['case'][:55], 'mean %.2fs max %.2fs'%(r['mean'],r['max']), '<0.5s',r['lt500'])
b = [r['signedMedian'] for r in rs if 'signedMedian' in r]
if b: print(f"   timing bias (median signed error, + = late): median over recordings {1000*st.median(b):+.0f}ms")
