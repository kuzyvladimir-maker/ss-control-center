import csv,sys,collections,re
B='/root/.openclaw/workspace/data/adjustments/cases/'
def rd(p):
    with open(p,newline='',encoding='utf-8') as f: return list(csv.DictReader(f))
def f(x):
    try: return float(x)
    except: return None
for st in ('salutem','amzcommerce'):
    print('#####',st)
    cr=rd(B+st+'/credits.csv'); pe=rd(B+st+'/penalties.csv'); q=rd(B+st+'/queue.csv')
    print('credits rows',len(cr),'uniq tx',len({r['transaction_id'] for r in cr}))
    c=collections.defaultdict(lambda:[0,0.0])
    for r in cr:
        k=(r['kind'],r['matched_in']); c[k][0]+=1; c[k][1]+=f(r['amount_usd']) or 0
    for k,v in sorted(c.items()): print(' ',k,v[0],round(v[1],2))
    print(' credits total',round(sum(f(r['amount_usd']) or 0 for r in cr),2))
    bad=[r for r in cr if f(r['amount_usd']) is None]; print(' bad amounts',len(bad))
    print('penalties rows',len(pe),'uniq tx',len({r['transaction_id'] for r in pe}),'sum',round(sum(f(r['amount_usd']) or 0 for r in pe),2),'bad',sum(1 for r in pe if f(r['amount_usd']) is None))
    for col in ('status','class','disputable','carrier'):
        c=collections.defaultdict(lambda:[0,0.0])
        for r in pe: c[r[col]][0]+=1; c[r[col]][1]+=f(r['amount_usd']) or 0
        print(' by',col); 
        for k,v in sorted(c.items(),key=lambda x:-x[1][1])[:25]: print('   ',k[:60],v[0],round(v[1],2))
    pt={r['transaction_id'] for r in pe}; ct={r['credit_tx'] for r in pe if r['credit_tx']}
    print(' penalties with credit_tx',len(ct),'credit_tx not in credits',len(ct-{r['transaction_id'] for r in cr}))
    cm=collections.Counter(r['credit_tx'] for r in pe if r['credit_tx']); print(' credit_tx reused by >1 penalty',sum(1 for v in cm.values() if v>1))
    print(' queue rows',len(q),'uniq order',len({r['order_id'] for r in q}),'sum',round(sum(f(r['amount_usd']) or 0 for r in q),2))
    c=collections.defaultdict(lambda:[0,0.0])
    for r in q: k=r['status'].split('_')[0]; c[k][0]+=1; c[k][1]+=f(r['amount_usd']) or 0
    for k,v in sorted(c.items(),key=lambda x:-x[1][1]): print('   q',k,v[0],round(v[1],2))
    # overlap
    po={r['order_id'] for r in pe}; qo={r['order_id'] for r in q}
    print(' orders pen',len(po),'queue',len(qo),'both',len(po&qo),'only pen',len(po-qo),'only queue',len(qo-po))
    pc=collections.defaultdict(set)
    for r in pe:
        for cid in re.split(r'[|;]',r['case_id']):
            if cid: pc[cid].add(r['transaction_id'])
    qc=collections.defaultdict(set)
    for r in q:
        for cid in re.split(r'[|;]',r['case_id']):
            if cid: qc[cid].add(r['order_id'])
    print(' case ids pen',len(pc),'queue',len(qc),'both',len(set(pc)&set(qc)))
    multi=sum(1 for r in pe if re.search(r'[|;]',r['case_id'])); print(' penalties with multiple case ids',multi,' no case',sum(1 for r in pe if not r['case_id']))
    multiq=sum(1 for r in q if re.search(r'[|;]',r['case_id'])); print(' queue multi case',multiq,'no case',sum(1 for r in q if not r['case_id']))
    # orders duplicated in penalties
    oc=collections.Counter(r['order_id'] for r in pe); print(' orders w/ >1 penalty tx',sum(1 for v in oc.values() if v>1))
    # credits matched order
    print(' credits matched_order empty',sum(1 for r in cr if not r['matched_order']), 'last posted',max(r['posted_utc'] for r in cr),'first_seen max',max(r['first_seen_et'] for r in cr))
    print(' penalties last posted',max(r['posted_utc'] for r in pe),'first_seen max',max(r['first_seen_et'] for r in pe))
    # credit orders that are in penalties
    print(' credits orders in penalties',sum(1 for r in cr if r['matched_order'] in po),'in queue',sum(1 for r in cr if r['matched_order'] in qo))
    print(' queue credited-status amount',round(sum(f(r['amount_usd']) or 0 for r in q if 'CREDIT' in r['status'] and 'NOT' not in r['status'] and 'AWAIT' not in r['status']),2))
    print(' queue amount where order not in penalties',round(sum(f(r['amount_usd']) or 0 for r in q if r['order_id'] not in po),2))
