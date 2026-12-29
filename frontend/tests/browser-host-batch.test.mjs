// plan-core4-1228：运行与应用相同的批量调度函数。端口替身只记录实际请求，逐个模拟页面切换和错误回执。
import { test } from "node:test";
import assert from "node:assert/strict";
import {createRequire} from "node:module";
import {fileURLToPath} from "node:url";
const {buildSync}=createRequire(import.meta.resolve("vite"))("esbuild");
const file=fileURLToPath(new URL("../src/native/browserHostBatch.ts",import.meta.url));
const source=buildSync({entryPoints:[file],write:false,bundle:true,format:"esm",platform:"node"}).outputFiles[0].contents;
const {hostBatch}=await import("data:text/javascript;base64,"+Buffer.from(source).toString("base64"));

const click={action:"click",ref:"ref_1"};
const press={action:"press",keys:"Enter"};
function fixture(opts={}){
  const calls=[],observations=[],reads=[];
  let switched=false;
  const port={
    tab:"sample",nav:4,
    verify(){if(switched)throw Error("用户已接管");},
    url(){return "https://example.invalid/form";},
    async observe(shot,diff){observations.push({shot,diff});return {snapshot:{text:"当前页"}};},
    async input(op,args){calls.push({op,args});return opts.input?.(op,args)??{settle:{}};},
    async kit(op,args){reads.push({op,args});return opts.kit?.(op,args)??{ref:"ref_2",met:true};},
    async sleep(ms){await opts.sleep?.(ms);},
  };
  return {calls,observations,reads,port,stop:()=>{switched=true;}};
}
test("全批预检会在第一步输入前拒绝后续无效步骤",async()=>{
  for(const bad of [{action:"click",tab:"other"},{action:"wait",ms:-1},{action:"wait",ms:15001},
    {action:"click",point:{x:1,y:2}},{action:"wait_click"},{action:"scroll",amount:"unknown"},
    {...press,repeat:999},{...click,force:true},{action:"fill",fields:[{selector:"#q"}]}]){
    const f=fixture();
    await assert.rejects(hostBatch({steps:[click,bad]},f.port),/第 2 步/);
    assert.equal(f.calls.length,0);
  }
  await assert.rejects(hostBatch({steps:Array(21).fill(click)},fixture().port),/20/);
});
test("五步批处理固定标签及导航代次，候选只按等待返回的引用点击一次",async()=>{
  const f=fixture();
  const r=await hostBatch({steps:[
    {action:"type",selector:"#q",text:"查询"},click,{action:"wait_click",selector:".list .item"},
    {action:"assert_url",url:f.port.url()},{action:"assert_text",text:"已完成"},
  ]},f.port);
  assert.equal(r.completed_steps,5);
  assert.equal(r.success,true);
  assert.deepEqual(f.reads.map(t=>t.op),["wait_and_click","check"]);
  assert.deepEqual(f.calls.map(t=>t.op),["text","mouse","mouse"]);
  assert.deepEqual(f.calls.at(-1).args.target,{ref:"ref_2"});
  assert(f.calls.every(t=>t.args.expected_tab==="sample"&&t.args.expected_nav_seq===4&&t.args.deadline>0));
  assert.deepEqual(f.observations,[{shot:false,diff:true}]);
});
test("等待、解析表单和短暂休眠期间被接管不再派发输入，也不读新页面",async()=>{
  for(const first of [{action:"wait_click",text:"确认"},{action:"fill",selector:"#search",value:"关键词"},{action:"wait",ms:200}]){
    const f=fixture({kit:()=>{f.stop();return {ref:"ref_42",met:true};},sleep:()=>f.stop()});
    const r=await hostBatch({steps:[first,press]},f.port);
    assert.equal(r.completed_steps,0);
    assert.match(r.stopped_reason,/接管/);
    assert.equal(f.calls.length,0);
    assert.equal(f.observations.length,0);
    assert(!f.reads.some(t=>t.op==="fill"));
  }
});
test("一项失败立即停在准确位置，保留现场，勿在未确认的派发后重试",async()=>{
  for(const report of [{dispatched:false},{ok:false},{error:"未完成"},{value_mismatch:true},{settle:{new_dialog:"请确认"}},
      {settle:{net_errors:["失败"]}},{settle:{notices:[{level:"error"}]}},{events:[{kind:"dialog"}]}]){
    const f=fixture({input:()=>report});
    const r=await hostBatch({steps:[{action:"assert_url",url:f.port.url()},click,press]},f.port);
    assert.equal(r.success,false);
    assert.equal(r.completed_steps,1);
    assert.equal(r.attempted_steps,2);
    assert.equal(r.logs.length,1);
    assert.equal(f.calls.length,1);
    assert.deepEqual(f.observations,[{shot:true,diff:true}]);
  }
});
test("断言和表单回读都需要真实肯定回执，空回执中止",async()=>{
  for(const first of [{action:"wait_text",text:"就绪"},{action:"wait_selector",selector:"#ready"},
    {action:"assert_text",text:"已完成"},{action:"fill",selector:"#field",value:"A"}]){
    const f=fixture({kit:op=>op==="fill"?{value_mismatch:true}:{ref:"ref_2",met:false}});
    const r=await hostBatch({steps:[first,press]},f.port);
    assert.equal(r.completed_steps,0);
    assert.equal(f.calls.length,0);
  }
});
