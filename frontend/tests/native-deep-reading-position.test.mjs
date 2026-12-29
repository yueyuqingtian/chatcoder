import assert from "node:assert/strict";
import {createRequire} from "node:module";
import {fileURLToPath} from "node:url";
import {readFile} from "node:fs/promises";
import {test} from "node:test";
const require=createRequire(new URL("../../client/package.json",import.meta.url));
const {build}=require("esbuild");
const {outputFiles}=await build({
  entryPoints:[fileURLToPath(new URL("../src/native-stream/readingPosition.ts",import.meta.url))],
  bundle:true,write:false,format:"esm",platform:"node",target:"es2022",
});
const {readBookmarkPage,exactBookmarkTurn,readingBookmarkTurn,sameVerifiedTurn,rememberBookmark,readBookmark,recallReading}=
  await import("data:text/javascript;base64,"+Buffer.from(outputFiles[0].contents).toString("base64"));

const created="2026-11-27T01:02:00.000Z",spot={id:11,turn:5,offset:-20,created,role:"user"};
const row=(id,other={})=>({id,session_id:99,thread_id:null,turn_id:5,sender_type:"user",msg_type:"text",created_at:created,
  content:{text:"synthetic"},...other});
const turn=(other={})=>({id:5,session_id:99,status:"completed",inherited:false,user_message_id:11,
  started_at:created,completed_at:created,...other});
const pack=(items,context=[])=>({items,context,before_id:items[0]?.id,after_id:items.at(-1)?.id,has_before:true,has_after:true,revision:7});

test("raw original birth, owning turn and scope, never a context or neighboring fallback",()=>{
  const exact=row(11),before=row(9),after=row(12),verified=readBookmarkPage(pack([before,exact,after],[row(1)]),spot,99);
  assert.equal(verified.message,exact);
  assert.deepEqual(verified.page.items,[before,exact,after]);
  assert.equal(readBookmarkPage(pack([before,after],[exact]),spot,99),undefined);
  assert.equal(readBookmarkPage(pack([before,exact,{...exact},after]),spot,99),undefined);
  assert.equal(readBookmarkPage(pack([before, row(11,{created_at:"2026-12-01T00:00:00Z"}),after]),spot,99),undefined);
  assert.equal(readBookmarkPage(pack([before, row(11,{turn_id:6}),after]),spot,99),undefined);
  assert.equal(readBookmarkPage(pack([before,row(11,{sender_type:"agent"}),after]),spot,99),undefined);
  assert.equal(readBookmarkPage(pack([before,exact,after]),{...spot,role:"agent"},99),undefined);
  assert.equal(readBookmarkPage(pack([before,row(11,{sender_type:"agent"}),after]),{...spot,role:"agent"},99)
    .message.sender_type,"agent");
  assert.equal(readBookmarkPage(pack([before, row(11,{thread_id:4}),after]),spot,99),undefined);
  assert.equal(readBookmarkPage(pack([before, row(11,{session_id:100}),after]),spot,99),undefined);
  assert.equal(readBookmarkPage({...pack([before,exact,after]),before_id:0},spot,99),undefined);
});

test("the Rust point read must give exactly the authorized settled user or agent turn",()=>{
  const user=row(11),agent=row(12,{sender_type:"agent"}),good=turn();
  assert.equal(exactBookmarkTurn([good],user),good);
  assert.equal(exactBookmarkTurn([good],agent),good);
  assert.equal(exactBookmarkTurn([good,{...good}],user),undefined);
  assert.equal(exactBookmarkTurn([turn({session_id:100})],user),undefined);
  assert.equal(exactBookmarkTurn([turn({id:6})],user),undefined);
  assert.equal(exactBookmarkTurn([turn({inherited:true})],user),undefined);
  assert.equal(exactBookmarkTurn([turn({status:"rolled_back"})],user),undefined);
  assert.equal(exactBookmarkTurn([turn({user_message_id:12})],user),undefined);
  for(const incomplete of [
    {user_message_id:undefined},{started_at:undefined},{completed_at:undefined},
    {inherited:undefined},{started_at:"not-a-date"},{completed_at:123},{user_message_id:"11"},
  ]){
    assert.equal(exactBookmarkTurn([turn(incomplete)],user),undefined);
    assert.equal(exactBookmarkTurn([turn(incomplete)],agent),undefined);
  }
  assert.equal(readingBookmarkTurn(row(11,{sender_type:"system"}),good),false);
  assert.equal(sameVerifiedTurn(user,{...good},good),true);
  assert.equal(sameVerifiedTurn(user,{...good,status:"failed"},good),false);
  assert.equal(sameVerifiedTurn(user,{...good,completed_at:"2026-12-01T00:00:00Z"},good),false);
});

test("bookmark memory is scoped and does not turn deep snapshot objects into V74 automatic proof",()=>{
  const message=row(11),window={},port={window,identity:"owner",visit:{},ready:false,bookmarkReady:true,
    containsBookmark  :(item)=>item===message};
  assert.equal(rememberBookmark(port,{...message},turn(),-20),false);
  assert.equal(rememberBookmark(port,message,turn(),-20),true);
  assert.deepEqual(readBookmark(port),spot);
  assert.equal(readBookmark({...port,window:{}}),undefined);
  assert.equal(readBookmark({...port,identity:"same id different birth"}),undefined);
  assert.equal(recallReading(port),undefined);
  assert.equal(readBookmark({...port,bookmarkReady:false}),undefined);
});

test("one explicit detach commits only after raw and turn proof, with generic history and auto backdrop separate",async()=>{
  const readSource=(path)=>readFile(new URL("../src/"+path,import.meta.url),"utf8");
  const [history,host,context,scroll]=await Promise.all([
    readSource("native/historyWindow.ts"),readSource("native/conversation.ts"),
    readSource("native-stream/turnContext.ts"),readSource("native-stream/scroll.ts"),
  ]);
  const resume=history.slice(history.indexOf("async function locateBookmark"),history.indexOf("async function extend"));
  assert.match(resume,/get<unknown>\(path,signal,\{verifyCurrent:current\}\)/);
  assert.match(resume,/const result=readBookmarkPage[\s\S]+await resolveTurn[\s\S]+readingBookmarkTurn[\s\S]+confirmTurn[\s\S]+beforeCommit\(receipt\)[\s\S]+slice\.value=next/);
  assert.match(resume,/undo\(\)\{[\s\S]*?if\(!hasSlot\(\)\)return false;[\s\S]*?bookmarkParked\.value=true;[\s\S]*?slice\.value=prior;/);
  assert.doesNotMatch(resume,/api\.messagePage|\bcancel\(|\blatest\(|\bnoteProof\(/);
  assert.match(host,/if\(!knownRustBookmarkTransport\(\)\|\|!verifyCurrent\(\)\)return;/);
  assert.match(host,/get<unknown>\("\/turns\/sessions\/"\+sid\+"\?turn_ids="\+spot\.turn,signal,\{verifyCurrent:current\}\)/);
  assert.match(context,/watch\(\(\)=>host\.bookmarkWindow\?\.\(\),active=>\{if\(active\)cancel\(\);\},\{flush:"sync"\}\)/);
  assert.match(context,/!disposed&&!host\.bookmarkWindow\?\.\(\)&&request===token/);
  assert.match(scroll,/!m\.bookmarkWindow && !bookmarkBusy\.value &&\s+el\.scrollTop/);
  assert.match(scroll,/if\(recallPreview\)return;\s+if\(bookmarkVisual\)return;/);
  assert.match(scroll,/if\(bookmarkVisual\)\{job\(\);return;\}/);
  assert.match(scroll,/draft|bookmarkIntent/);
  assert.match(scroll,/sameVerifiedTurn\(receipt\.message,turn,receipt\.turn\)/);
  assert.match(scroll,/window\.addEventListener\("blur",retireBookmark\)/);
  assert.match(scroll,/!event\.isTrusted\|\|event\.defaultPrevented\|\|!port\?\.resumeBookmark/);
  assert.match(history,/function onBrowse\(trusted=false\)\{[\s\S]*?if\(trusted&&!slice\.value\?\.bookmark\)finishBookmarkHold\(\);/);
  assert.match(scroll,/onPointerdownPassive[\s\S]*?browseReading\(\);\s*read\(\)\.onBrowse\?\.\(true\)/);
  assert.doesNotMatch(scroll.slice(scroll.indexOf("function onScroll"),scroll.indexOf("const events =")),/onBrowse|finishBookmarkHold/);
  const find=await readSource("native-stream/find.ts");
  assert.match(find,/function open[\s\S]*viewport\.interruptRecall\(\);\s*read\(\)\.onBrowse\?\.\(trusted\);/);
});
