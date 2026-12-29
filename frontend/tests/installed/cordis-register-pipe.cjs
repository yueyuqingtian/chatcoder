// 只处理当前测试用例的本机元数据。所有调用通过标准输入/输出交给隔离 Python，不调用网络或进程。
const assert=require("node:assert/strict");
const {createInterface}=require("node:readline");
const {instance,seed,want}=require("./cordis-registration.cjs");
const input=createInterface({input:process.stdin, terminal:false});
const events=input[Symbol.asyncIterator]();
async function ask(action){
  process.stdout.write(JSON.stringify({action})+"\n");
  const reply=await events.next();
  assert.equal(reply.done,false);
  return JSON.parse(reply.value);
}
async function main(){
  let id;
  const engine=instance(async(method,route,data)=>{
    if(method==="GET"&&route==="/mcp-servers?source=plugin&summary=true")return ask("summary");
    if(method==="GET"&&route==="/mcp-servers?source=plugin&id="+id)return ask("one");
    if(method==="POST"&&route==="/mcp-servers"){
      assert.deepEqual(data,seed);
      const row=await ask("create");
      assert.equal(row.is_active,false);
      id=row.id;
      return row;
    }
    if(method==="PATCH"&&route==="/mcp-servers/"+id){
      assert.deepEqual(data,{command:want.command});
      return ask("repair");
    }
    throw new Error("仅允许离线登记，不支持刷新或执行");
  });
  await Promise.all(Array.from({length:16},()=>engine.sync()));
  assert.ok(Number.isSafeInteger(id)&&id>0);
  await engine.sync();
  assert.equal(await ask("stage-previous"),true);
  await engine.sync();
  assert.equal(engine.trace.bridges,1);
  assert.deepEqual(engine.trace.unexpected,[]);
  assert.deepEqual(engine.trace.errors,[]);
  assert.equal(engine.trace.requests.length,11);
  assert.ok(!engine.trace.requests.some(s=>s.includes("refresh-tools")));
  process.stdout.write(JSON.stringify({done:true,requests:engine.trace.requests.length,bridges:1})+"\n");
}
main().catch(err=>{console.error(err);process.exitCode=1;}).finally(()=>input.close());
