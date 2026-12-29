from pathlib import Path
import json,sys,re,csv,collections,math,statistics,hashlib
q=Path(sys.argv[2]).resolve()
a=q/'baseline';b=q/sys.argv[1]
def read(f):return json.loads(f.read_text(encoding='utf8'))
pre=read(a/'contract.json');post=read(b/'contract.json')
def ops(contract):
 return {(m.upper(),p):d for p,ms in contract['paths'].items() for m,d in ms.items()}
source=ops(pre);target=ops(post)
for side,obj in ((a,source),(b,target)):
 for path in re.findall(r'@ws_router\.websocket\("([^"]+)"\)',(side/'server/app/gateway/ws.py').read_text(encoding='utf8')):
  obj[('WS',path)]={'operationId':'websocket','tags':['websocket']}
def lookup(f):
 d={}
 for sample in read(f):
  m=sample.get('method','GET')
  r=sample['name'].split('?')[0]
  p=r if r.startswith('/') else '/api/'+r
  if (m,p) not in source:
   matches=[path for meth,path in source if meth==m and re.fullmatch(re.sub(r'\{[^}]+\}','[0-9]+',path),p)]
   assert len(matches)==1,matches
   p=matches[0]
  assert (m,p) not in d,(m,p)
  d[m,p]=sample
 return d
before=lookup(a/'controlled.json');after=lookup(b/'controlled.json');snap=lookup(b/'snapshot.json')
print('contracts',len(source),len(target),'new',target.keys()-source.keys(),'missing',source.keys()-target.keys())
print('shapes changed params',[(k,source[k].get("operationId")) for k in source.keys()&target.keys() if source[k]!=target[k]][:15])
print('components equal',pre.get("components")==post.get("components"))
rows=[];diffs=[];measured=0; ranking=[]
def fmt(x):return round(x,3) if isinstance(x,float) and math.isfinite(x) else x
def metric(r,keys=('status','n','cold','median','p95','bytes')):return [fmt(r.get(k,'')) for k in keys]
for key in sorted(source.keys()|target.keys()):
 m,p=key; desc=source.get(key,target[key]) if key in target else source[key]
 old,new=before.get(key,{}),after.get(key,{})
 newSnap=snap.get(key,{})
 group=','.join(desc.get('tags',[]))
 if key not in source:status='新增'
 elif key not in target:status='缺失'
 elif source[key]!=target[key]:status='契约差异'
 else:status='签名一致'
 if old and new:
  success=old['status']==new['status'] and old['status'] in (101,200,201,204)
  measured+=int(success)
  if not success:coverage='缺失夹具：无回滚快照' if old['status']==new['status']==404 else '失败，需查验'
  else:
   coverage= 'WS 接受→断开' if m=='WS' else '合成只读' if m=='GET' else '隔离写入'
   if old['shape']!=new['shape']:diffs.append((key,old['shape'],new['shape']));coverage+='（响应形状变化）'
   ranking.append([new['median'],key,old['median'],new['p95'],newSnap.get('median',''),newSnap.get('p95','')])
 else:
  if any(x in p for x in ('/credentials','/login','/debug/','/quota','/desktop','/community','/test','/sync','/providers','/plugin','/cloud','/update-check','/market','/install','/models')):coverage='未计时：依赖隔离外部环境或专用适配器'
  else:coverage='未计时：需专用状态或写入夹具'
 rows.append([m,p,group,desc['operationId'],status,coverage]+metric(old)+metric(new)+metric(newSnap,('cold','median','p95')))
print('timed',measured,'rows',len(rows),'changes',str(diffs)[:1200],flush=True)
with (q/'api-comparison.csv').open('w',encoding='utf-8-sig',newline='') as f:
 w=csv.writer(f)
 w.writerow(['方法','路径模板','分组','操作','契约','场景']+[label+'_'+k for label in ['基线','候选'] for k in ['状态','次数','首次ms','热中位ms','热P95ms','字节']]+['快照首次ms','快照热中位ms','快照热P95ms']);w.writerows(rows)
with (q/'api-ranking.csv').open('w',encoding='utf-8-sig',newline='') as f:
 w=csv.writer(f);w.writerow(['序号','方法','路径','基线热中位ms','候选热中位ms','候选热P95ms','候选UI快照热中位ms','候选UI快照热P95ms'])
 for n,(m,key,old,p95,smed,sp95) in enumerate(sorted(ranking,reverse=True),1):
  w.writerow([n,*key,*map(fmt,[old,m,p95,smed,sp95])])
for m,k,o,p95,sm,sp in sorted(ranking,reverse=True):
 if sm or o>30 or m>30 or '/usage' in k[1] or k[1].endswith('messages/page') or '/diagnostics' in k[1]:
  print(k[0],k[1],*map(fmt,[o,m,p95,sm,sp]))
for src in [a,b]:
 print(src.name, [line for line in (src/'control.log').read_text(encoding='utf-8').splitlines() if line.startswith(('init/migrate','write queue','mutation_invalidation','count ','Counter'))])
