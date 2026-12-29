"use strict";

// Synthetic capsule only. No Electron import, child process, listener, HTTP
// client, OS/browser profiles, optional paths or copied SQLite input.
const assert=require("node:assert/strict");
const fs=require("node:fs");
const path=require("node:path");
const {createHash}=require("node:crypto");

const REPO=path.resolve(__dirname,"..","..");
const RELEASE=path.join(REPO,".pack-chatcoder-dec22-rc4-isolated-0826");
const FRONT=path.join(RELEASE,"release-final","win-unpacked","resources","frontend");
// The authorized supervisor corroborates this exact known Windows folder
// through the OS. Never derive the installation from caller TEMP/LOCALAPPDATA.
const KNOWN_TEMP="C:\\Users\\yueyuqingtian\\AppData\\Local\\Temp";
const SOURCE="ec7ce399c1f9e586f56c4ea12ff7e183de5fdbc6f0e9a14e588773e5658b9afd";
const TREE="5898043e476a9263f6dfa74e9ea59fe17fb2438013e4dde3dbe5855f65fb7806";
const ENTRIES=Object.freeze({
  "index.html":"34e4b91b2d4be877c8894b7dc8adc6910c6aed7bb3f47f659282cd85626bb68a",
  "microapp.html":"78409f12ba2496d2da43ad9acfcac2be1f439fd64058790a2f9c290797f10cdb",
  "pet.html":"9811991c9b2c4586bf86198064c40b17c53f501c1fc444b010ac84f7c484932f",
});
const SCHEMA="chatcoder-gray-review-capsule-v1";
const UI="chatcoder-ui://workspace/index.html";
const PRIMARY=Object.freeze({id:11,name:"Gray Fixture Primary"});
const SIBLING=Object.freeze({id:12,name:"Gray Fixture Outside Scope"});
const SESSIONS=Object.freeze([
  Object.freeze({id:31,project:11,title:"Gray Fixture First",ids:Object.freeze([101,102])}),
  Object.freeze({id:32,project:11,title:"Gray Fixture Second",ids:Object.freeze([201,202])}),
  Object.freeze({id:33,project:12,title:"Gray Fixture Outside Session",ids:Object.freeze([301])}),
]);
const DATA=Object.freeze([
  Object.freeze([101,31,null,"user","Gray first user marker 101",0]),
  Object.freeze([102,31,null,"agent","Gray first reply marker 102",0]),
  Object.freeze([103,31,null,"agent","Gray deleted must not render 103",1]),
  Object.freeze([104,31,7,"agent","Gray child must not render 104",0]),
  Object.freeze([201,32,null,"user","Gray second user marker 201",0]),
  Object.freeze([202,32,null,"agent","Gray second reply marker 202",0]),
  Object.freeze([301,33,null,"user","Gray outside must not render 301",0]),
]);
const sha=bytes=>createHash("sha256").update(bytes).digest("hex");
const eq=(a,b)=>a.toLowerCase()===b.toLowerCase();
const below=(child,root)=>{
  const rel=path.relative(root,child);
  return rel!==""&&rel!==".."&&!rel.startsWith(".."+path.sep)&&!path.isAbsolute(rel);
};
function exact(item,kind){
  assert(typeof item==="string"&&/^[A-Za-z]:\\[^\\]/.test(item)&&eq(path.resolve(item),item),
    "gray fixture requires an exact canonical drive path");
  for(let at=item;path.dirname(at)!==at;at=path.dirname(at))
    assert(!fs.lstatSync(at).isSymbolicLink(),"gray fixture path has a link or junction");
  assert(eq(fs.realpathSync.native(item),item),"gray fixture path redirects");
  const s=fs.lstatSync(item);
  assert(kind==="dir"?s.isDirectory():s.isFile(),"unexpected gray fixture path kind");
  return s;
}
function verifyFinalVue(){
  assert(process.platform==="win32"&&eq(REPO,"D:\\myProject\\chatcoder"),"wrong gray-review workspace");
  exact(__filename,"file");exact(FRONT,"dir");
  const seen=new Map();
  function walk(dir,depth){
    assert(depth<=12,"frontend asset nesting too deep");
    for(const e of fs.readdirSync(dir,{withFileTypes:true})){
      const f=path.join(dir,e.name);
      assert(below(f,FRONT)&&!e.isSymbolicLink(),"invalid frontend asset path");
      if(e.isDirectory()){
        exact(f,"dir");
        walk(f,depth+1);
      }else{
        const stat=exact(f,"file");
        assert(stat.size<=64*1024*1024&&seen.size<601,"unexpected frontend asset size or count");
        seen.set(path.relative(FRONT,f).split(path.sep).join("/"),sha(fs.readFileSync(f)));
      }
    }
  }
  walk(FRONT,0);
  const list=[...seen].sort(([a],[b])=>a===b?0:a<b?-1:1);
  assert.equal(list.length,601);
  assert.deepEqual(list.filter(([n])=>!n.includes("/")&&n.endsWith(".html")).map(([n])=>n),
    Object.keys(ENTRIES).sort(),"three exact HTML entry files required");
  for(const [n,h] of Object.entries(ENTRIES))assert.equal(seen.get(n),h,"HTML entry bytes changed: "+n);
  assert.equal(sha(list.map(([n,h])=>n+"\0"+h+"\n").join("")),TREE,"released Vue bytes changed");
  return {fileCount:601,treeSha256:TREE,sourceSha256:SOURCE,entrySha256:{...ENTRIES}};
}
function supervisorOwnedRoot(nonce){
  assert(typeof nonce==="string"&&/^[a-f0-9]{32}$/.test(nonce),"expected a 32-character lowercase hex supervisor nonce");
  exact(KNOWN_TEMP,"dir");
  const root=path.join(KNOWN_TEMP,"ChatCoder-Gray-Review-"+nonce);
  assert(eq(path.dirname(root),KNOWN_TEMP)&&!below(root,REPO),"unexpected private root");
  exact(root,"dir");
  assert.deepEqual(fs.readdirSync(root),[],"supervisor must first supply a new empty guarded root");
  return root;
}
function createSyntheticCapsule(nonce){
  assert(!process.versions.electron&&/^(24|25)\./.test(process.versions.node),"Node 24/25 with built-in SQLite required");
  assert(!process.env.NODE_OPTIONS,"supervisor must clear NODE_OPTIONS");
  const vue=verifyFinalVue(),privateRoot=supervisorOwnedRoot(nonce);
  // No ACL changes or trust claims here. The approved supervisor alone must
  // create/check the OS DACL and process-tree network policy before invoking.
  const capsule=path.join(privateRoot,"capsule");
  fs.mkdirSync(capsule);
  exact(capsule,"dir");
  const dbPath=path.join(capsule,"review.sqlite3"),manifestPath=path.join(capsule,"review-manifest.json");
  // Reserve only a newly created file in the freshly made private directory.
  fs.closeSync(fs.openSync(dbPath,"wx",0o600));
  assert.equal(exact(dbPath,"file").nlink,1);
  const {DatabaseSync}=require("node:sqlite");
  const db=new DatabaseSync(dbPath);
  try{
    db.exec("PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON; PRAGMA trusted_schema=OFF;");
    db.exec(`BEGIN IMMEDIATE;
      CREATE TABLE projects(id INTEGER PRIMARY KEY,name TEXT NOT NULL) STRICT;
      CREATE TABLE sessions(id INTEGER PRIMARY KEY,project_id INTEGER NOT NULL REFERENCES projects(id),title TEXT NOT NULL,status TEXT NOT NULL) STRICT;
      CREATE TABLE messages(id INTEGER PRIMARY KEY,session_id INTEGER NOT NULL REFERENCES sessions(id),thread_id INTEGER,
        sender_type TEXT NOT NULL,msg_type TEXT NOT NULL,content TEXT NOT NULL,deleted INTEGER NOT NULL CHECK(deleted IN (0,1))) STRICT;`);
    const project=db.prepare("INSERT INTO projects (id,name) VALUES (?,?)");
    for(const p of [PRIMARY,SIBLING])project.run(p.id,p.name);
    const sess=db.prepare("INSERT INTO sessions (id,project_id,title,status) VALUES (?,?,?,'active')");
    for(const s of SESSIONS)sess.run(s.id,s.project,s.title);
    const entry=db.prepare("INSERT INTO messages (id,session_id,thread_id,sender_type,msg_type,content,deleted) VALUES (?,?,?,?,'text',?,?)");
    for(const [id,sid,thread,type,text,deleted] of DATA)entry.run(id,sid,thread,type,JSON.stringify({text}),deleted);
    db.exec("COMMIT;");
    assert.equal(db.prepare("PRAGMA integrity_check").get().integrity_check,"ok");
  }finally{db.close();}
  const dbInfo=exact(dbPath,"file");
  assert(dbInfo.nlink===1&&dbInfo.size>=4096&&dbInfo.size<=262144,"unexpected fixture SQLite footprint");
  assert.deepEqual(fs.readdirSync(capsule),["review.sqlite3"],"unexpected SQLite sidecars");
  const manifest={
    schema:SCHEMA,source_kind:"synthetic",sqlite_sha256:sha(fs.readFileSync(dbPath)),sqlite_bytes:dbInfo.size,project_id:PRIMARY.id,
  };
  fs.writeFileSync(manifestPath,JSON.stringify(manifest)+"\n",{encoding:"utf8",flag:"wx",mode:0o600,flush:true});
  assert.equal(exact(manifestPath,"file").nlink,1);
  assert.deepEqual(fs.readdirSync(capsule).sort(),["review-manifest.json","review.sqlite3"]);
  return {fixture:"dec22-gray-review-synthetic-v1",privateRoot,manifest,vue,
    seeded:{projects:2,sessions:3,messages:DATA.length,project:11,allowedSessions:[31,32],outsideSession:33},
    startedElectron:false,startedRust:false,openedNetwork:false,
    supervisorAclRequired:true,supervisorEgressRequired:true};
}

// Verify actual API receipts supplied by the trusted isolated supervisor. This
// function performs no input or network operations and does not infer UI parity.
function proveProjection({projects,sessions,pages,neighbor}){
  assert(Array.isArray(projects)&&projects.length===1&&projects[0]?.id===PRIMARY.id&&projects[0]?.name===PRIMARY.name);
  assert(Array.isArray(sessions)&&sessions.length===2);
  const listed=[...sessions].sort((a,b)=>a.id-b.id);
  for(const [i,s] of listed.entries()){
    assert(s.id===SESSIONS[i].id&&s.project_id===PRIMARY.id&&s.title===SESSIONS[i].title);
  }
  assert(Array.isArray(pages)&&pages.length===2);
  for(const [i,page] of pages.entries()){
    const session=SESSIONS[i],r=page.items;
    assert(Array.isArray(r)&&Array.isArray(page.context)&&page.context.length===0);
    assert.deepEqual(r.map(m=>m.id),session.ids);
    for(const row of r){
      const fixture=DATA.find(e=>e[0]===row.id);
      assert(fixture&&row.session_id===session.id&&row.turn_id===null&&row.thread_id===null&&
        row.sender_type===fixture[3]&&row.msg_type==="text"&&row.content?.text===fixture[4]);
    }
    assert.equal(page.has_before,false);assert.equal(page.has_after,false);
  }
  // A generic HTML fallback, a guessed ID, or disclosing the sibling is not PASS.
  assert(neighbor?.sessionId===SESSIONS[2].id&&[403,404].includes(neighbor.turnsStatus)&&
    [403,404].includes(neighbor.messagesStatus)&&neighbor.disclosed===false);
  return {selectedProject:PRIMARY.id,sessions:SESSIONS.slice(0,2).map(s=>s.id),
    messageIds:SESSIONS.slice(0,2).map(s=>[...s.ids]),outsideDenied:SESSIONS[2].id,
    excludedDeletedAndChild:true,uiCheckedByThisFunction:false};
}

// Supply this process's actual private-pipe receipt from the approved supervisor.
// The packaged host currently only sees the mounted workbench, not the roster,
// physical focus or opened history. Keep those qualifications independent.
function proveColdVue({manifest,ready,expectedEngineSha256}){
  assert(manifest?.schema===SCHEMA&&manifest.source_kind==="synthetic"&&manifest.project_id===PRIMARY.id&&
    /^[a-f0-9]{64}$/.test(manifest.sqlite_sha256)&&Number.isSafeInteger(manifest.sqlite_bytes)&&
    manifest.sqlite_bytes>=4096&&manifest.sqlite_bytes<=262144);
  assert(typeof expectedEngineSha256==="string"&&/^[a-f0-9]{64}$/.test(expectedEngineSha256));
  assert(ready?.event==="gray-review-ready"&&ready.source==="synthetic"&&ready.readOnly===true&&
    ready.frontendSourceSha256===SOURCE&&ready.engineSha256===expectedEngineSha256&&ready.ws===false);
  assert(ready.ui?.url===UI&&ready.ui.coldVue===true&&ready.ui.rootReady===true&&
    ready.ui.sessionHistoryUiChecked===false);
  return {vueColdStart:true,rosterChecked:false,sessionHistoryUiChecked:false,osEgressVerifiedByFixture:false,
    productionDataUsed:false,realTimeChecked:false};
}

if(require.main===module){
  const [flag,nonce,...other]=process.argv.slice(2);
  assert(flag==="--seed"&&other.length===0,"usage: node native-gray-review-fixture.cjs --seed <32-character lowercase hex nonce>");
  process.stdout.write(JSON.stringify(createSyntheticCapsule(nonce))+"\n");
}
module.exports={createSyntheticCapsule,verifyFinalVue,proveProjection,proveColdVue};
