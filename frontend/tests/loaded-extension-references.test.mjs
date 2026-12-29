/** V70 source-only fixtures: synthetic stored-message provenance and metadata projection. */
import {createRequire} from "node:module";
import {readFileSync} from "node:fs";
import {test} from "node:test";
import assert from "node:assert/strict";

const require=createRequire(new URL("../../client/package.json",import.meta.url));
const {transformSync}=require("esbuild");
const js=transformSync(readFileSync(new URL("../src/core/loadedExtensionReferences.ts",import.meta.url),"utf8"),
  {loader:"ts",format:"esm",target:"es2022"}).code;
const {loadedReferenceOwner,sameLoadedReferenceOwner,loadedReferenceProof,noLoadedReferenceView,
  registerLoadedReferenceReader,readLoadedReferenceView}
  =await import("data:text/javascript;base64,"+Buffer.from(js).toString("base64"));

const date="2026-12-19 07:00:01";
const ids={projectId:4,sessionId:7};
const project={id:4,path:"D:/synthetic-root",created_at:date,archived:false};
const session={id:7,project_id:4,created_at:date,status:"active",side_parent_id:null,side_kind:null};
const owner=()=>loadedReferenceOwner(ids,[project],[session]);
const ref=(kind,label,value="opaque-ref")=>({kind,label,value});
const user=(id,refs=[],extra={},args={})=>({id,session_id:7,turn_id:id+100,thread_id:null,sender_type:"user",
  sender_id:null,msg_type:"text",content:{text:"raw prompt not exportable",refs,...extra},created_at:date,...args});
const turn=(m,patch={})=>({id:m.turn_id,session_id:m.session_id,user_message_id:m.id,inherited:false,
  status:"completed",...patch});

test("only REST-accepted visible ordinary main rows contribute and values never become labels",()=>{
  const source=owner(),book=loadedReferenceProof();
  book.reset(source);
  const first=user(1,[ref("skill","Unit helper"),ref("skill","Unit helper"),ref("mcp","Saved connector"),
    ref("plugin","https://secret.example.dev/token","https://private.example.dev"),
    ref("skill","D:/secret/file","D:/private/raw"),{kind:"plugin",value:"raw-key-without-label"},
    {...ref("plugin","Hidden label"),private:true},ref("file","Never treat a file as a skill")]);
  const second=user(2,[ref("skill","Unit helper"),ref("plugin","Markdown 工具")]);
  const ws=user(3,[ref("skill","Unproved live row")]);
  const clone={...first};
  const other=user(4,[ref("skill","Neighbor")],{},{session_id:17});
  const privateRow=user(5,[ref("skill","Private")],{private:true});
  const branch=user(6,[ref("skill","Branch")],{},{thread_id:37});
  const copied=user(7,[ref("plugin","Copied history")],{fork_history:true});
  const synthetic=user(8,[ref("skill","Synthetic")],{scheduled_task_id:22});
  const deleted=user(9,[ref("skill","Deleted")],{},{deleted:true});
  const rolled=user(10,[ref("skill","Rolled back")]);
  const old=user(11,[ref("skill","Inherited")]);
  const steering=user(12,[ref("skill","Not a primary user message")]);
  const reasoning=user(13,[ref("skill","Private thought")],{thinking:true});
  const rows=[first,second,ws,other,privateRow,branch,copied,synthetic,deleted,rolled,old,steering,reasoning];
  const issues=new Map([[10,{status:"rolled_back"}],[11,{inherited:true}],[12,{user_message_id:999}]]);
  const turns=rows.map(m=>turn(m,issues.get(m.id)));
  book.begin(source)([first,second,other,privateRow,branch,copied,synthetic,deleted,rolled,old,steering,reasoning],turns);
  const evidence=book.read(source,rows,turns,false);
  assert.equal(evidence.status,"partial");
  assert.deepEqual(evidence.entries,[{kind:"skill",name:"Unit helper",count:2},
    {kind:"connector",name:"Saved connector",count:1},{kind:"plugin",name:"Markdown 工具",count:1}]);
  assert.ok(!/private|raw prompt|https:|D:|opaque/.test(JSON.stringify(evidence)));
  assert.equal(book.read(source,[clone],[turns[0]],false),noLoadedReferenceView);
  assert.equal(book.read(source,[first,clone],[turns[0]],false),noLoadedReferenceView);
  assert.equal(book.read(source,[first],[turns[0],turn(first)],false),noLoadedReferenceView);
  assert.equal(book.read(source,[first],[turn(first)],false),noLoadedReferenceView); // archive/WS lookalike
  assert.equal(book.read(source,[reasoning],[turns.at(-1)],false),noLoadedReferenceView);
});

test("empty scope, exact roster reuse, path changes and new generations cannot inherit evidence",()=>{
  assert.equal(loadedReferenceOwner(ids,[project,{...project}],[session]),undefined);
  assert.equal(loadedReferenceOwner(ids,[project],[{...session,project_id:null}]),undefined);
  assert.equal(loadedReferenceOwner(ids,[project],[{...session,side_kind:"side"}]),undefined);
  assert.equal(loadedReferenceOwner(ids,[{...project,archived:true}],[session]),undefined);
  const source=owner(), other=loadedReferenceOwner(ids,[{...project,created_at:"new birth"}],[session]);
  const changed=loadedReferenceOwner(ids,[{...project,path:"D:/other"}],[session]);
  assert.equal(sameLoadedReferenceOwner(source,other),false);
  assert.equal(sameLoadedReferenceOwner(source,changed),false);
  const row=user(1,[ref("skill","Old Mark")]),rowTurn=turn(row),book=loadedReferenceProof();
  book.reset(source);
  const prev=book.begin(source);
  prev([row],[rowTurn]);
  assert.equal(book.read(source,[row],[rowTurn],false).status,"loaded");
  assert.equal(book.read(other,[row],[rowTurn],false),noLoadedReferenceView);
  book.reset(other);
  book.reset(source); // A → B → A new REST receipt is required.
  prev([row],[rowTurn]); // delayed old request, even with same physical owner
  assert.equal(book.read(source,[row],[rowTurn],false),noLoadedReferenceView);
});

test("legitimate loaded empty differs from missing, rollback, partial window and in-place mutations",()=>{
  const source=owner(),book=loadedReferenceProof(),verified=user(1),verifiedTurn=turn(verified);
  book.reset(source);
  assert.equal(book.read(source,[],[],false),noLoadedReferenceView);
  book.begin(source)([verified],[verifiedTurn]);
  assert.deepEqual(book.read(source,[verified],[verifiedTurn],false),{status:"loaded",entries:[]});
  assert.deepEqual(book.read(source,[verified],[verifiedTurn],true),{status:"partial",entries:[]});
  assert.equal(book.read(source,[verified],[turn(verified,{status:"rolled_back"})],false),noLoadedReferenceView);
  verified.content.refs.push(ref("skill","Unverified Mutation"));
  assert.equal(book.read(source,[verified],[verifiedTurn],false),noLoadedReferenceView);
  book.begin(source)([verified]);
  book.begin(source)([{...verified},{...verified}]); // later malformed page must veto even an earlier object
  assert.deepEqual(book.read(source,[verified],[verifiedTurn],false),{status:"partial",entries:[]});
});

test("a reset or rollback drops retained base objects and pre-reset REST receipts",()=>{
  const source=owner(),book=loadedReferenceProof(),older=user(1,[ref("skill","Old")]),
    oldTurn=turn(older),latest=user(2,[ref("plugin","Now")]),latestTurn=turn(latest);
  book.reset(source);
  const stale=book.begin(source);
  stale([older],[oldTurn]);
  assert.equal(book.read(source,[older],[oldTurn],false).status,"loaded");
  book.reset(source);
  stale([older],[oldTurn]);
  assert.equal(book.read(source,[older],[oldTurn],false),noLoadedReferenceView);
  const current=book.begin(source);
  current([latest],[latestTurn]);
  assert.deepEqual(book.read(source,[older,latest],[oldTurn,latestTurn],false),
    {status:"partial",entries:[{kind:"plugin",name:"Now",count:1}]});
  book.reset(source);
  current([latest],[latestTurn]); // a local or remote rollback also cuts all old requests
  assert.equal(book.read(source,[older,latest],[oldTurn,latestTurn],false),noLoadedReferenceView);
});

test("raw scope lookalikes cannot read; disposal only releases that registration",()=>{
  const scope={...ids};
  const old=registerLoadedReferenceReader(scope,()=>({status:"loaded",entries:[]}));
  const newer=registerLoadedReferenceReader(scope,()=>({status:"partial",entries:[]}));
  assert.equal(readLoadedReferenceView({...scope},ids),noLoadedReferenceView);
  old();
  assert.equal(readLoadedReferenceView(scope,ids).status,"partial");
  newer();
  assert.equal(readLoadedReferenceView(scope,ids),noLoadedReferenceView);
});
