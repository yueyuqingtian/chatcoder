import assert from "node:assert/strict";
import {createRequire} from "node:module";
import {readFileSync} from "node:fs";
import {test} from "node:test";

const {transformSync}=createRequire(import.meta.resolve("vite"))("esbuild");
const source=readFileSync(new URL("../src/features/collaboration/roomExport.ts",import.meta.url),"utf8");
const {code}=transformSync(source,{loader:"ts",format:"esm",target:"es2022"});
const {formatRoomHistory,roomExportOwnerMatches,roomExportRoundKind,roomExportMaxRounds,roomExportMaxBytes}=await import(
  "data:text/javascript;base64,"+Buffer.from(code).toString("base64"));
const owner={room:61,project:2};
const hostile=["# fake heading","<img src='https://fixture.invalid/never'>","![tracker](https://fixture.invalid/also-never)",
  "~~~~~~","backticks \u0060\u0060\u0060\u0060","</code><script>neverExecute()</script>","[x]: https://fixture.invalid","footer"].join("\n");
const settled=(id=40,text=hostile)=>({
  id,started:1_791_000_000_000,running:false,prompt:text,
  path:"hiddenAbsolutePath",resources:{path:"hiddenRefPath"},approval_note:{label:"hiddenApproval"},
  jobs:[{agent:"codex",state:"done",text:"visible reply",job_id:"hiddenJobId",role_name:"hiddenRole",
    model_name:"hiddenModel",error:"hiddenError",account_id:"hiddenAccount",thinking:"hiddenThinking",
    files:["hiddenFiles"],tools:[{args:"hiddenToolArgument"}]}],
});

test("literal Markdown cannot render supplied headings, HTML, images, or fence escapes",()=>{
  const result=formatRoomHistory(owner,[settled(),settled(41,"明行\r\n下一行\u0085![](/a)\u2028[链接](https://fixture.invalid/b)\u2029<img>\x00\u202e绝不越界")]);
  assert.match(result,/已加载历史 2 轮/);
  assert.match(result,/^## 轮次 #40$/m);
  assert.match(result,/^### Codex · 已完成$/m);
  for(const line of hostile.split("\n"))assert(result.split("\n").includes("    "+line));
  assert(result.includes("    明行\n    下一行\n    ![](/a)\n    [链接](https://fixture.invalid/b)\n    <img>绝不越界"));
  assert(!result.includes("\r"));
  assert(!result.includes("hidden"));
  assert(!result.split("\n").some(line=>line.startsWith("<img")||line.startsWith("![")||line.startsWith("~~~~")||line.startsWith("[x]:")));
});
test("wrong room/project, a duplicate or just-live input never becomes exported history",()=>{
  assert.equal(roomExportOwnerMatches(settled(),owner),true);
  for(const wrong of [{room_id:62},{project_id:1},{room_id:null}])
    assert.equal(formatRoomHistory(owner,[{...settled(),...wrong}]),undefined);
  for(const live of [{running:true},{stopping:true},{pending:{id:"secret-p"}},{pending_list:[null]},
    {jobs:[{state:"queued",text:"secret"}]}]){
    const row={...settled(),...live};
    assert.equal(roomExportRoundKind(row),"live");
    assert.equal(formatRoomHistory(owner,[row]),undefined);
  }
  assert.equal(roomExportRoundKind({...settled(),stopping:"false"}),"invalid");
  assert.equal(formatRoomHistory(owner,[settled(41),settled(40)]),undefined);
  assert.equal(formatRoomHistory(owner,[settled(),settled()]),undefined);
});
test("format never silently truncates excessive rounds or UTF-8 text",()=>{
  assert.equal(formatRoomHistory(owner,Array.from({length:roomExportMaxRounds+1},(_,i)=>settled(i+1))),undefined);
  const oversized="\u{1f4dd}".repeat(roomExportMaxBytes/4);
  assert.equal(formatRoomHistory(owner,[settled(1,oversized)]),undefined);
  assert.match(formatRoomHistory(owner,[settled(1,"ready")],true),/1 loaded historical rounds/);
});
