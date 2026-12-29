import test from "node:test";
import assert from "node:assert/strict";
import {createRequire} from "node:module";
import {fileURLToPath} from "node:url";

const {buildSync}=createRequire(new URL("../../client/package.json",import.meta.url))("esbuild");
const src=buildSync({stdin:{resolveDir:fileURLToPath(new URL("../src/",import.meta.url)),contents:
  'export {createStreamReducer} from "./native-stream/stream";'},
  platform:"node",format:"esm",loader:{".vue":"empty"},bundle:true,write:false});
const {createStreamReducer}=await import("data:text/javascript;base64,"+Buffer.from(src.outputFiles[0].contents).toString("base64"));
test("手动压缩成功刷新，失败不终止轮次，旧会话与回放帧不污染提示",t=>{
  const state={sessionId:1,runId:11,turns:[],messages:[],running:true,live:"",thinking:""};
  let refresh=0;
  const s=createStreamReducer({read:()=>state,write:p=>Object.assign(state,p),refresh:()=>refresh++});
  t.after(()=>s.dispose());
  const emit=(event,payload={},replay=false)=>s.receive({event,replay,payload:{session_id:1,turn_id:11,...payload}});
  emit("compact.started",{used_tokens:901200,context_window:1000000});
  emit("compact.failed",{error:"其它会话",session_id:2});
  emit("compact.failed",{error:"前一轮",turn_id:10});
  assert.equal(state.compacting.usedTokens,901200);
  emit("compact.failed",{error:"服务不可用"});
  assert.equal(state.compactFailure,"服务不可用");
  assert.equal(state.running,true);
  emit("compact.started");
  assert.equal(state.compactFailure,"");
  emit("compact.completed",{trigger:"manual"});
  assert.equal(state.compacting,null);
  assert.equal(refresh,1);
  emit("compact.failed",{error:"过期"},true);
  assert.equal(state.compactFailure,"");
});
