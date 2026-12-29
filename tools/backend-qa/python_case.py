import os, sys, time, asyncio, statistics, math, json, subprocess, socket
from pathlib import Path
from collections import Counter
import httpx
from sqlalchemy import insert, text, update
from sqlalchemy.ext.asyncio import create_async_engine, async_sessionmaker
from app.main import app
from app.persistence.database import database_info, init_db,engine, async_session_factory,Base
from app.persistence.migrations import run_migrations
from app.persistence.models.project import Project
from app.persistence.models.message import Session, Message
from app.persistence.models.turn import Turn
from app.persistence.write_behind import GlobalWriteQueue, WriteItem
assert Path.cwd().parent.parent.name.startswith("chatcoder-synthetic-") and not Path('qa_bench.db').exists()
assert Path(database_info()["path"]).resolve() == Path("qa_bench.db").resolve()
home=Path.cwd().parent; origin=home/'workspace'; origin.mkdir(exist_ok=True)
def fail_net(self,target): raise OSError('network blocked for seed QA')
def f(cmd):
 assert origin.is_relative_to(home)
 return subprocess.run(['git','-C',str(origin),*cmd], check=True,capture_output=True).stdout.decode().strip()
if not (origin/'.git').is_dir():
 f(['init','-q'])
 for i in range(200):
  p=origin/('w'+str(i%6))/('c'+str(i)+'.ts')
  p.parent.mkdir(exist_ok=True)
  p.write_text('export const qa=' + str(i),encoding='utf8')
 f(['add','--','.']);f(['-c','user.email=qa@localhost','-c','user.name=QA','-c','commit.gpgsign=false','commit','-m','fixture'])
sha=f(['rev-parse','HEAD'])
(origin/'w0/c0.ts').write_text('export const qa=555\n', encoding='utf8')
print('synthetic workspace initialized')
def ms(start):return round(1000*(time.perf_counter()-start),3)
async def setup():
 start=time.perf_counter()
 await init_db()
 times=[ms(start)]
 for _ in range(2):
  start=time.perf_counter()
  async with async_session_factory() as db:
   verified=await run_migrations(db)
   assert verified['errors']==0,verified
  times.append(ms(start))
 rw=create_async_engine(os.environ['DATABASE_URL'])
 async with rw.begin() as conn:
  already=await conn.scalar(text('SELECT count(*) FROM sessions'))
  indexes=(await conn.execute(text("SELECT name FROM sqlite_master WHERE type='index' AND name NOT LIKE 'sqlite_%'"))).scalars().all()
  print('init/migrate1/2 ms',times, 'explicit indexes',len(indexes),'existing rows',already)
  if not already:
   await conn.execute(insert(Project.__table__).values(id=1,name='QA',path=str(origin)))
   await conn.execute(insert(Session.__table__),[dict(id=i,project_id=1,title=f'Session {i}',last_prompt_tokens=4096) for i in range(1,31)])
   await conn.execute(insert(Turn.__table__),[dict(id=i,session_id=1,status='completed',token_usage=80) for i in range(1,201)])
   def row(i):
    kind=('text','tool_call','tool_result','thinking','text')[i%5]
    return dict(id=i,session_id=1,turn_id=(i+9)//10,thread_id=None if i%43 else 99,sender_type='user' if i%10==1 else 'agent',sender_id=1,msg_type=kind,content={'text':f'qa{i} '+('long fixture tokens ' * 32)},token_usage=42,deleted=(i%41==0))
   await conn.execute(insert(Message.__table__),[row(i) for i in range(1,2001)])
  count=await conn.scalar(text("SELECT count(*) FROM messages WHERE deleted=0 AND thread_id IS NULL AND msg_type IN ('text','tool_call','tool_result')"))
  print('count', count,flush=True)
 await rw.dispose()
 return count
REPS=20

async def extra(ac, results):
 from collections import defaultdict
 records=defaultdict(list)
 conf=app.openapi()
 async def req(m,p,b=None):
  start=time.perf_counter()
  r=await ac.request(m,'/api/'+p,json=b)
  elapsed=ms(start)
  if r.status_code not in (200,201,204):
   print('NON-OK',m,p,r.status_code,r.text[:80],flush=True)
   return {}
  out=r.json() if r.content else {}
  route=next((nm for nm,group in conf['paths'].items() if m.lower() in group and re.fullmatch(re.sub(r'\{[^}]+}',r'[0-9]+',nm),'/api/'+p)),None)
  assert route,(m,p)
  records[(m,route)].append((elapsed,len(r.content),r.status_code,sorted(out.keys()) if isinstance(out,dict) else []))
  return out
 import re
 for idx in range(REPS+1):
  url=f'https://qa.invalid/{idx}'
  b=await req('POST','browser/bookmarks',{'url':url,'title':'sample'})
  if 'item' in b:
   k='browser/bookmarks/'+str(b['item']['id'])
   await req('PATCH',k,{'title':'changed'})
   await req('DELETE',k)
  await req('POST','browser/bookmarks/import',{'items':[{'title':'synthetic','url':url+'import'}]})
  h=await req('POST','browser/history',{'url':url})
  if h.get('item'):await req('DELETE','browser/history/'+str(h['item']['id']))
  await req('DELETE','browser/history')
  session=await req('POST','sessions',{'project_id':1,'title':f'temporary{idx}'})
  if 'id' in session:
   sid=str(session['id'])
   await req('PATCH','sessions/'+sid,{'title':'renamed'})
   await req('POST','sessions/'+sid+'/goal',{'text':'QA'})
   await req('DELETE','sessions/'+sid+'/goal')
  await req('PATCH','projects/1',{'name':f'edited-{idx}'})
  assert origin.is_relative_to(home) and (origin/'.git').exists()
  p='projects/1/files/'
  fn=f'only-test-{idx}.ts'
  await req('POST',p+'create',{'path':fn,'type':'file','content':'test'})
  await req('POST',p+'rename',{'src':fn,'dst':'r'+fn})
  await req('POST',p+'duplicate',{'path':'r'+fn,'dst':'tmp'+fn})
  target=(origin/('tmp'+fn)).resolve()
  assert target.parent==origin and target.read_text().strip()=='test'
  await req('POST',p+'delete',{'path':'tmp'+fn,'permanent':True})
 for route in ['/ws/global','/ws/sessions/{session_id}','/ws/collaboration','/ws/collaboration/{room_id}']:
  for _ in range(REPS+1):
   url=re.sub(r'\{[^}]+}',r'1',route)
   frames=iter([{'type':'websocket.connect'},{'type':'websocket.disconnect','code':1000}])
   async def receive():return next(frames)
   sent=[]
   async def send(data): sent.append(data['type'])
   start=time.perf_counter()
   await app({'type':'websocket','asgi':{'version':'3.0','spec_version':'2.3'},'http_version':'1.1','scheme':'ws','server':('isolated',80),'client':('isolated',3456),'path':url,'raw_path':url.encode(),'query_string':b'','headers':[], 'subprotocols':[]},receive,send)
   assert 'websocket.accept' in sent,sent
   records[('WS',route)].append((ms(start),0,101,['accept/disconnect']))
 for (m,route),rows in records.items():
  samples=[x[0] for x in rows]; warm=samples[1:] or samples
  results.append(dict(name=route,method=m,status=rows[0][2],n=len(rows),cold=samples[0],median=round(statistics.median(warm),3),p95=sorted(warm)[math.ceil(len(warm)*.95)-1],bytes=rows[0][1],lag=None,shape=rows[0][3]))

async def run():
 socket.socket.connect=fail_net
 count=await setup()
 (home/'contract.json').write_text(json.dumps(app.openapi(),sort_keys=True),encoding='utf8')
 paths_to_query=("""
 projects projects/1 projects/1/read-file?path=w0/c0.ts projects/1/stat?path=w0/c0.ts projects/1/tree projects/1/files/search?q=c18 projects/1/repo-candidates projects/1/worktrees
 sessions sessions/mention-candidates sessions/subsession-index sessions/1/side-sessions sessions/1 sessions/1/bg-processes sessions/1/fork-history sessions/1/goal sessions/1/compactions sessions/1/suggestions/latest 
 git/repos?project_id=1 git/status-all?project_id=1 git/diff-stat?project_id=1 git/status?project_id=1 git/diff?project_id=1&path=w0/c0.ts git/log?project_id=1 git/commit?project_id=1&sha=SHA git/commit/diff?project_id=1&sha=SHA&path=w0/c0.ts git/branches?project_id=1 git/stashes?project_id=1
 turns/1/rollback_preview turns/1/changes turns/sessions/1/messages/page turns/sessions/1/messages/search?q=qa1 turns/sessions/1/outline turns/sessions/1/messages turns/sessions/1/subagents turns/sessions/1/usage turns/sessions/1/tasks turns/sessions/1/artifacts turns/sessions/1/products turns/sessions/1/snapshots turns/sessions/1/revert_lock turns/sessions/1/audit turns/sessions/1
 models providers scheduled-tasks scheduled-tasks/meta/validate?cron=0%200%20*%20*%20* profiles permission-profiles exec-policy/tools exec-policy hooks memories memories/counts plugins/installed microapps microapps-ext debug/settings db/policy?project_id=1 browser/bookmarks browser/bookmarks/export browser/history skills mcp-servers skills/repos settings/workspace settings/global usage/stats usage/records approvals/pending subagents runtime/limits workflows/limits workflows/pool workflows/templates sessions/1/workflows collaboration/resources collaboration/session-candidates collaboration/roles collaboration/rooms diagnostics/context diagnostics/performance diagnostics symbol-index/workspaces utils/scan-rules-docs?path=ORIGIN utils/browse-dirs?path=ORIGIN health
 """).replace('SHA',sha).replace('ORIGIN',origin.as_posix()).split()
 results=[]
 async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app,raise_app_exceptions=False),base_url='http://isolated') as ac:
  for path in paths_to_query:
   samples=[]; statuses=[]; loop=[]
   try:
    for i in range(REPS+1):
     tracker=[]
     async def timer():
      while 1:
       t=time.perf_counter()
       await asyncio.sleep(.001)
       tracker.append(max(0,ms(t)-1))
     monitor=asyncio.create_task(timer())
     await asyncio.sleep(0)
     start=time.perf_counter()
     res=await ac.get('/api/'+path)
     samples.append(ms(start))
     await asyncio.sleep(.001)
     monitor.cancel(); await asyncio.gather(monitor,return_exceptions=True)
     loop.append(max(tracker,default=0))
     statuses.append(res.status_code)
     if res.status_code!=200: break
     if path=='turns/sessions/1/usage':assert res.json()['message_count']==count, res.json()
    if res.status_code==200:
     obj=res.json()
     shape=sorted(list(obj)) if isinstance(obj,dict) else (len(obj), sorted(list(obj[0])) if len(obj) and isinstance(obj[0],dict) else [])
     if path.endswith('messages/page'): assert len(obj['items'])<=100
    else:shape=None
    results.append(dict(name=path.replace(origin.as_posix(),'ORIGIN').replace(sha,'SHA'),status=max(statuses),n=len(samples),cold=samples[0],median=statistics.median(samples[1:] or samples),p95=sorted(samples[1:] or samples)[math.ceil(.95*len(samples[1:] or samples))-1],bytes=len(res.content),lag=round(max(loop),3),shape=shape))
   except Exception as ex:
    print('ERROR',path.split('?')[0], type(ex).__name__,str(ex)[:240],flush=True)
    continue
   if len(results)%20==0: print('measured',len(results),flush=True)

  if home.name!="baseline":
   selected=['projects/1/files/search?q=c18','projects/1/repo-candidates','git/repos?project_id=1','git/status-all?project_id=1','git/diff-stat?project_id=1','git/status?project_id=1','git/log?project_id=1','git/stashes?project_id=1','git/branches?project_id=1']
   snaps=[]
   for path in selected:
    times=[]
    for _ in range(REPS+1):
     t=time.perf_counter(); response=await ac.get('/api/'+path, headers={'X-ChatCoder-Snapshot':'1'})
     assert response.status_code==200,(path,response.status_code)
     if not times: initial=response.content
     else: assert response.content==initial, path
     times.append(ms(t))
    snaps.append(dict(name=path,cold=times[0],median=statistics.median(times[1:]),p95=sorted(times[1:])[math.ceil(.95*REPS)-1],bytes=len(initial)))
   (home/'snapshot.json').write_text(json.dumps(snaps,indent=1),encoding='utf8')
   print('snapshot',[(r['name'],r['median']) for r in snaps],flush=True)
   path='/api/projects/1/files/search?q=needle_qas'
   first=await ac.get(path,headers={'X-ChatCoder-Snapshot':'1'})
   assert first.json()==[]
   create=await ac.post('/api/projects/1/files/create',json={'type':'file','path':'needle_qas.ts'})
   assert create.status_code==200
   again=await ac.get(path,headers={'X-ChatCoder-Snapshot':'1'})
   assert again.json()==['needle_qas.ts'],again.json()
   (origin/'needle_qas2.ts').write_text('temp',encoding='utf8')
   fresh=await ac.get(path)
   assert set(fresh.json())=={'needle_qas.ts','needle_qas2.ts'}
   await asyncio.sleep(.75)
   newest=await ac.get(path,headers={'X-ChatCoder-Snapshot':'1'})
   assert set(newest.json())==set(fresh.json())
   print('mutation_invalidation:PASS, unflagged_fresh:PASS, external_ttl:PASS',flush=True)

  await extra(ac,results)
 print(Counter(r['status'] for r in results), [r['name'] for r in results if r['status'] not in [200,101]])
 for r in sorted(results,key=lambda x:-x['median'])[:12]: print(r['name'],r['status'],r['median'],r['p95'],r['bytes'],r['lag'])
 (home/'controlled.json').write_text(json.dumps(results,indent=1),encoding='utf8')
 await engine.dispose()
 called=[]
 async def sink(batch): called.extend([i.seq for i in batch])
 q=GlobalWriteQueue(sink=sink); q.enqueue(WriteItem(kind='message', payload={'text':'offline'}));await q.wait_until(1)
 start=time.perf_counter(); await q.shutdown();print('write queue shutdown ms',ms(start),'saved',called,flush=True)
if __name__=="__main__":
 asyncio.run(run())
