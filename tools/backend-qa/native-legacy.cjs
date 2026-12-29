"use strict";
// Only pinned in-tree DDL; unrelated databases, paths and credential stores are not accepted.
const fs=require("node:fs");
const path=require("node:path");
const assert=require("node:assert/strict");
const {spawnSync}=require("node:child_process");
const {DatabaseSync}=require("node:sqlite");
module.exports=function legacy(ctx){
  const {exe,sha,env,root,newDir,local,ddlFile,out}=ctx;
  const area=newDir("schema-copy");
  const source=path.join(area,"older.sqlite3");
  const target=path.join(area,"upgraded.sqlite3");
  const second=path.join(area,"copy.sqlite3");
  const bad=path.join(area,"unsupported.sqlite3");
  const reject=path.join(area,"must-not-publish.sqlite3");
  const main=fs.readFileSync(ddlFile,"utf8").replace(/\r\n/g,"\n");
  assert.equal(require("node:crypto").createHash("sha256").update(main).digest("hex"),"a555a046a30c9a25ba5d4cafa87f655c1314861ff9e53167325de4b01c2f0445");
  const skip=/^CREATE TABLE (browser_bookmarks|browser_history) /;
  const old=main.split("\n").filter(line=>!skip.test(line)).map(line=>{
    if(line.startsWith("CREATE TABLE sessions (")){
      return line.replace("message_revision INTEGER DEFAULT '0' NOT NULL, ","")
                 .replace("goal_text VARCHAR(2000), ","");
    }
    if(line.startsWith("CREATE TABLE turns ("))return line.replace("plan_status VARCHAR(20), ","");
    return line;
  }).join("\n");
  for(const p of [source,bad]){
    assert(!fs.existsSync(p));
    const db=new DatabaseSync(p);
    try{
      db.exec("PRAGMA trusted_schema=OFF;PRAGMA foreign_keys=ON;BEGIN IMMEDIATE;");
      db.exec(old);
      db.exec("INSERT INTO projects(id,name,path,auto_scan_rules,pinned,archived,is_worktree) VALUES(1,'fixture','unused',0,0,0,0)");
      db.exec("INSERT INTO sessions(id,project_id,title,status,pinned,permission_mode,last_prompt_tokens,goal_status,goal_turns_used) VALUES(1,1,'保留','active',0,'default',0,'none',0)");
      db.exec("INSERT INTO turns(id,session_id,status,user_message_id,token_usage) VALUES(1,1,'cancelled',1,0)");
      db.prepare("INSERT INTO messages(id,session_id,turn_id,sender_type,msg_type,content,token_usage,deleted) VALUES(1,1,1,'user','text',?,0,0)").run(JSON.stringify({text:"保留正文 🌱"}));
      if(p===bad)db.exec("ALTER TABLE sessions RENAME COLUMN title TO unknown_field");
      db.exec("COMMIT;");
    } finally{db.close();}
  }
  function call(file,dest,expected){
    assert.equal(sha(exe),out.sha256);
    for(const p of [file,dest].filter(Boolean))assert.equal(path.dirname(p),area);
    const args=dest?["--upgrade-schema"]:["--schema-check"];
    const before=sha(file);
    const cliEnv={SystemRoot:env.SystemRoot,WINDIR:env.WINDIR,TEMP:root,TMP:root,
        PATH:env.PATH,HOME:env.HOME,USERPROFILE:env.USERPROFILE,LOCALAPPDATA:env.LOCALAPPDATA,
        APPDATA:env.APPDATA,CHATCODER_SQLITE:file};
    if(dest)cliEnv.CHATCODER_SQLITE_UPGRADE_TARGET=dest;
    const result=spawnSync(exe,args,{cwd:area,windowsHide:true,encoding:"utf8",env:cliEnv,timeout:15000});
    assert.equal(result.error,undefined);
    assert.equal(sha(file),before);
    const report=JSON.parse(result.stdout);
    assert.equal(report.schema_status,expected,JSON.stringify(report.issues));
    assert.equal(report.supported,expected!=="unsupported");
    assert.equal(result.status===0,report.supported);
    assert.equal(report.source_untouched,true);
    return report;
  }
  const baseline=sha(source);
  const needs=call(source,null,"upgradeable");
  assert.deepEqual(needs.added_columns.slice().sort(),["sessions.goal_text","sessions.message_revision","turns.plan_status"]);
  assert.deepEqual(needs.added_tables.slice().sort(),["browser_bookmarks","browser_history"]);
  assert(needs.added_indexes.length>0);
  assert(call(source,target,"current").changed);
  const firstHash=sha(target);
  const existing=call(source,target,"unsupported");
  assert.equal(sha(target),firstHash);
  assert.equal(call(target,null,"current").added_columns.length,0);
  assert(!call(target,second,"current").changed);
  assert.equal(sha(source),baseline);
  assert.equal(sha(target),firstHash);
  const invalid=call(bad,reject,"unsupported");
  assert(!fs.existsSync(reject));
  for(const file of [target,second]){
    local(file,c=>{
      assert.equal(c.prepare("PRAGMA integrity_check").get().integrity_check,"ok");
      assert.equal(c.prepare("PRAGMA foreign_key_check").all().length,0);
      assert.equal(c.prepare("PRAGMA application_id").get().application_id,0);
      const r=c.prepare("SELECT s.title,s.goal_text,s.message_revision,t.user_message_id,t.status,t.plan_status,m.content FROM sessions s JOIN turns t ON t.session_id=s.id JOIN messages m ON t.user_message_id=m.id WHERE s.id=1").get();
      assert.deepEqual({...r},{title:"保留",goal_text:null,message_revision:0,user_message_id:1,status:"cancelled",plan_status:null,content:JSON.stringify({text:"保留正文 🌱"})});
    });
  }
  return {isolated:true,sourceIdentical:true,addedColumns:needs.added_columns,addedTables:needs.added_tables,
      addedIndexes:needs.added_indexes.length,repeatNoChanges:true,targetNotOverwritten:existing.issues,
      unsupportedNotPublished:invalid.issues,commands:6,desktopProfileBound:false};
};
