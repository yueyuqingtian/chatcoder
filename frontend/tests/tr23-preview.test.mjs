/** plan-tr23-1 在同一个 Vue 组件树内渲染真实工具组、思考预览与流式尾，检查是否重复占行。 */
import test from "node:test";
import assert from "node:assert/strict";
import {createRequire} from "node:module";
import {readFileSync} from "node:fs";
import {fileURLToPath} from "node:url";
import {createSSRApp,h} from "vue";
import {renderToString} from "vue/server-renderer";
import {parse,compileScript} from "vue/compiler-sfc";

const require=createRequire(import.meta.url);
const {build}=require("esbuild");
const res=await build({
  stdin:{resolveDir:fileURLToPath(new URL("../src/native-stream/",import.meta.url)),
    contents:'export {default as Group} from "./NativeToolGroup.vue"; export {default as Tail} from "./NativeLiveTail.vue"; export {provideActiveReadOwner} from "./liveReadOwner";'},
  platform:"node",format:"cjs",external:["vue","naive-ui"],write:false,bundle:true,
  loader:{".css":"empty"},
  plugins:[{name:"isolated-preview",setup(b){
    b.onLoad({filter:/\.vue$/},({path})=>{
      if(!/Native(?:ToolGroup|LiveTail)\.vue$/.test(path)){
        return {contents:/ThinkingRow\.vue$/.test(path)
          ?'import {h} from "vue";export default p=>h("aside",p.text)'
          :'export default ()=>null'};
      }
      const {descriptor}=parse(readFileSync(path,"utf8"),{filename:path});
      return {contents:compileScript(descriptor,{id:"preview",inlineTemplate:true}).content,loader:"ts"};
    });
    b.onResolve({filter:/\/(?:turnRoster|markup|threadPlacement|rowTip|api\/client)$/},args=>({path:args.path,namespace:"ports"}));
    b.onLoad({filter:/.*/,namespace:"ports"},()=>({contents:
      'export const useTurnRoster=()=>undefined, Markup=()=>null, glyph=()=>null, resolveFileUrl=x=>x, threadPlacement=()=>({dispatchCards:new Map()});'}));
  }}],
});
const mod={exports:{}};
new Function("module","exports","require",res.outputFiles[0].text)(mod,mod.exports,require);
const {Group,Tail,provideActiveReadOwner}=mod.exports;
async function render(turn,barrier){
  const item={id:1,session_id:4,thread_id:null,sender_id:8,turn_id:turn,sender_type:"agent",
    msg_type:"tool_call",content:{call_key:"r",tool:"fs_read",args:{path:"test.ts"}}};
  const result={...item,id:2,msg_type:"tool_result",content:{...item.content,ok:true,output:"内容"}};
  const model={sessionId:4,runId:turn??0,turns:[],embedded:true,running:true,childThreadReader:true,
    childTrace:{session_id:4,id:turn??0,identity:m=>m.sender_id===8?"8":undefined,requested:()=>false},
    messages:[item,result],live:"",thinking:"核对下一段"};
  if(barrier)model.messages.push({...item,id:3,msg_type:"text",content:{text:"中间说明"}});
  return renderToString(createSSRApp({setup(){
    provideActiveReadOwner(()=>model);
    return ()=>[h(Group,{model,groups:[{first:item,reply:result,key:"r"}]}),h(Tail,{model})];
  }}));
}

test("普通与无轮次工作流在思考第一帧就共用一个工具预览，正文隔断后恢复独立思考",async()=>{
  for(const turn of [12,null]){
    const html=await render(turn,false);
    assert.match(html,/data-process-renderer="vue"/);
    assert.match(html,/正在思考/);
    assert.equal(html.match(/核对下一段/g)?.length,1);
    assert.doesNotMatch(html,/<aside/);
    assert.match(await render(turn,true),/<aside[^>]*>核对下一段<\/aside>/);
  }
});
