import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import assert from "node:assert/strict";

const require = createRequire(new URL("../../client/package.json", import.meta.url));
const { transformSync } = require("esbuild");
async function load(name) {
  const raw = readFileSync(new URL("../src/core/" + name + ".ts", import.meta.url), "utf8");
  const js = transformSync(raw, { loader: "ts", format: "esm", target: "es2022" }).code;
  return import("data:text/javascript;base64," + Buffer.from(js).toString("base64"));
}
const {readVisible,preselected,searchable,projectSize,sameTarget}=await load("worktrees");

test("只展开当前 12 个主项目、并发上限 3、错归属严禁误显为空",async()=>{
  const projects=Array.from({length:501},(_,i)=>({id:i+1,name:"测试",path:"D:/sample/"+i}));
  const found=searchable([...projects,{archived:true},{is_worktree:true}],"SAMPLE");
  assert.equal(found.length,501);
  const visits=new Map();
  let active=0,peak=0;
  await readVisible(found.slice(0,projectSize),new AbortController().signal,async id=>{
    peak=Math.max(peak,++active);
    await new Promise(r=>setTimeout(r,2));
    active--;
    if(id===5)throw Error();
    return id===9?[]:[{parent_project_id:id===6?7:id}];
  },(id,rows)=>visits.set(id,rows));
  assert.equal(peak,3);
  assert.equal(visits.size,12);
  assert.equal(visits.get(5),null);
  assert.equal(visits.get(6),null);
  assert.deepEqual(visits.get(9),[]);
});

test("取消一页后旧状态不可见，不启动余下工作", async()=>{
  const ctl=new AbortController();
  const hits=[],results=[];
  const ready=readVisible(Array.from({length:12},(_,id)=>({id})),ctl.signal,
      async id=>{hits.push(id);await Promise.resolve();return [];},id=>results.push(id));
  ctl.abort();
  await ready;
  assert.deepEqual(hits,[0,1,2]);
  assert.deepEqual(results,[]);
});

test("优先有提交的子仓库；删除前重读，路径或状态变化则拒绝",()=>{
  const root={path:"根",has_commits:true,is_root:true},child={path:"子",has_commits:true,is_root:false};
  assert.deepEqual([...preselected([root,child])],["子"]);
  assert.deepEqual([...preselected([root,{...child,has_commits:false}])],["根"]);
  const a={id:8,parent_project_id:2,name:"同名",path:"d:/test/a",dirty:true};
  assert.ok(sameTarget(a,{...a}));
  assert.ok(!sameTarget(a,{...a,path:"d:/test/b"}));
  assert.ok(!sameTarget(a,{...a,dirty:false}));
});

const {checkedMemoryPreference,confirmRows,level,memoryGroupStart,memoryPreference,options,ordered,removeChecked,textSize}=await load("memory");
test("记忆分组不污染原始顺序，未知作用域保守归到会话；长度按码点计",()=>{
  const input=["session","project","global","toString","project"].map((scope,id)=>({scope,id}));
  const sorted=ordered(input);
  assert.deepEqual(sorted.map(i=>i.id),[2,1,4,0,3]);
  assert.deepEqual(sorted.map((_,i)=>memoryGroupStart(sorted,i)),["global","project",undefined,"session",undefined]);
  const nextPage=sorted.slice(2);
  assert.deepEqual(nextPage.map((_,i)=>memoryGroupStart(nextPage,i)),["project","session",undefined]);
  assert.equal(level(input[3]),"session");
  assert.deepEqual(options("all",false,"  测试  "),{q:"测试",scope:undefined,includeCandidate:false});
  assert.equal(textSize("  🐘".repeat(1)+"x".repeat(499)),500);
});
test("记忆支持状态不从布尔偏好猜测，仅老端真实布尔偏好可写，写回必须匹配",()=>{
  const marker={version:1,automatic_generation:"not_available"};
  for(const enabled of [true,false]){
    assert.deepEqual(memoryPreference({memory_enabled:enabled,memory_runtime:marker}),{kind:"unsupported",enabled});
    assert.deepEqual(memoryPreference({memory_enabled:enabled}),{kind:"legacy",enabled});
    assert.doesNotThrow(()=>checkedMemoryPreference({memory_enabled:enabled},enabled));
    assert.throws(()=>checkedMemoryPreference({memory_enabled:!enabled},enabled));
  }
  assert.equal(memoryPreference({memory_runtime:marker,memory_enabled:"true"}).kind,"unsupported");
  assert.deepEqual(memoryPreference({memory_enabled:true,memory_runtime:{...marker,version:"1"}}),{kind:"unverified",enabled:true});
  assert.deepEqual(memoryPreference({memory_enabled:true,memory_runtime:null}),{kind:"unverified",enabled:true});
  assert.deepEqual(memoryPreference({memory_enabled:"false"}),{kind:"unverified"});
  assert.deepEqual(memoryPreference({}),{kind:"unverified"});
  assert.throws(()=>checkedMemoryPreference({ok:true},false));
  assert.throws(()=>checkedMemoryPreference({memory_enabled:"false"},false));
});
test("记忆变更前复核归属与内容；部分删除失败不再自动提交",async()=>{
  const input=[1,2,3].map(id=>({id,scope:"session",text:"示例"+id,session_id:id}));
  assert.ok(confirmRows(input,input));
  assert.ok(!confirmRows(input,input.slice(1)));
  assert.ok(!confirmRows(input,input.map(row=>({...row,session_id:8}))));
  assert.ok(!confirmRows(input,input.map(row=>({...row,text:"覆盖"}))));
  assert.ok(!confirmRows([input[0],input[0]],input));
  const seen=[];
  assert.equal(await removeChecked(input,async id=>{seen.push(id);if(id===2)throw Error();}),1);
  assert.deepEqual(seen,[1,2]);
});

const {projectActivity,projectLookup}=await load("sessionIndex");
test("侧栏排序单遍读取，忙碌项目稳定置顶、空项目保序、归档不参与",()=>{
  const sessions=[
    {project_id:2,stamp:300},{project_id:1,stamp:100},{project_id:3,stamp:200},
    {project_id:5,stamp:900,busy:true},{project_id:6,stamp:1000,status:"archived",busy:true},
    {project_id:3,stamp:10,busy:true},{project_id:4,stamp:0},{project_id:null,busy:true},
  ];
  let reads=0;
  const activity=projectActivity(sessions,row=>{reads++;return !!row.busy;},row=>row.stamp);
  const items=[6,4,1,2,3,5].map(id=>({id}));
  for(let i=0;i<80;i++)assert.deepEqual(items.slice().sort(activity.compare).map(item=>item.id),[3,5,2,1,6,4]);
  assert.equal(activity.count,3);
  assert.equal(reads,7);
  const project=projectLookup([...items,{id:1,other:true}]);
  assert.equal(project(1),items[2]);
  assert.equal(project(null),undefined);
});

const flow=await load("flowSettings");
test("工作流只接收 15 个归属字段，保留 false、0 及自定义档位",()=>{
  const v=flow.flowSettings({workflow_token_budget_per_run:0,workflow_enabled:false,
    workflow_max_concurrent_global:5,workflow_hot_files:"A",secret:"不回写"});
  assert.equal(Object.keys(v).length,15);
  assert.equal(v.workflow_enabled,false);
  assert.equal(v.workflow_token_budget_per_run,0);
  assert.equal(v.workflow_max_concurrent_global,5);
  assert.ok(!Object.hasOwn(v,"secret"));
  assert.deepEqual(flow.limitChoices([1,2,4,0],5,true).map(i=>i.label),["5（自定义）","1","2","4","不限"]);
  assert.deepEqual(flow.limitChoices([0,1,2,3],0).map(i=>i.label),["0","1","2","3"]);
});
test("无效预算不能静默变成不限；模板步骤统计容忍历史字段缺失",()=>{
  for(const raw of ["","   ","-1","1e5","1.1","2 0",String(2**53)])assert.equal(flow.budget(raw),undefined);
  assert.equal(flow.budget("0"),0);
  assert.equal(flow.budget("015"),15);
  assert.equal(flow.steps({flows:[{nodes:[1,2]},null,{nodes:[1]},{}]}),3);
  assert.equal(flow.steps({flows:{nodes:[]}}),0);
});

const draft=await load("flowPlan");

test("编辑模板保留未知字段、不改原件；清理依赖与返工引用",()=>{
  const old={opaque:7,flows:[{key:"A",isolation:"worktree",nodes:[{key:"step-1",title:"实现",kind:"execute",extension:{x:1}}]}]};
  const copy=draft.draftOf(old);
  const nodes=copy.flows[0].nodes;
  assert.equal(draft.addStep(nodes,0,"execute"),1);
  assert.equal(nodes[1].title,"实现 2");
  draft.addStep(nodes,0,"review");
  assert.equal(nodes[1].rework_to,"step-1");
  nodes[0].acceptance=["  第一项 ","","第二项"];
  const saved=draft.clean(copy);
  assert.equal(saved.opaque,7);
  assert.equal(saved.flows[0].isolation,"worktree");
  assert.equal(saved.flows[0].nodes[0].extension.x,1);
  assert.deepEqual(saved.flows[0].nodes[0].acceptance,["第一项","第二项"]);
  assert.equal(old.flows[0].nodes.length,1);
  assert.equal(draft.dropStep(nodes,0),true);
  assert.equal(nodes[0].rework_to,null);
  assert.deepEqual(nodes[1].inputs,[]);
  assert.equal(draft.dropStep(nodes,1),true);
  assert.equal(draft.dropStep(nodes,0),false);
  assert.equal(draft.addFlow(copy.flows),1);
  copy.flows[1].depends_on=["A"];
  assert.equal(draft.dropFlow(copy.flows,0),true);
  assert.deepEqual(copy.flows[0].depends_on,[]);
  assert.equal(draft.dropFlow(copy.flows,0),false);
});
test("工作流步骤定位、未知历史角色与格式保护",()=>{
  assert.deepEqual(draft.locate("plan.flows[2].nodes[1].acceptance[0]"),{f:2,n:1,field:"acceptance"});
  assert.equal(draft.locate("plan.title"),undefined);
  assert.equal(draft.draftOf({flows:[{key:"A",nodes:[{}]}]}),null);
  const role={name:"r",display_name:"自定义",is_active:true,builtin:false,execution_mode:"readonly"};
  const options=draft.roleChoices([role],"execute","r");
  assert.equal(options.find(v=>v.value==="r").disabled,true);
  assert.equal(draft.roleChoices([role],"review",null).at(-1).label,"自定义");
  assert.equal(draft.addStep([],0,"explore"),0);
});

const hooks=await load("hooks");
test("钩子保存仅写改动；空串必须能清除旧匹配；历史缺失类型不误判",()=>{
  const item={id:4,event:"post_tool_use",enabled:false,matcher:"test",command:"",prompt:"示例",hook_type:"prompt"};
  const original=hooks.editRecord(item);
  assert.equal(hooks.prepareRecord({...original,prompt:" "}),undefined);
  assert.equal(hooks.prepareRecord({...original,event:"not-recognized"}),undefined);
  const next=hooks.prepareRecord({...original,matcher:" "});
  assert.deepEqual(hooks.delta(original,next),{matcher:""});
  assert.equal(hooks.editRecord({...item,hook_type:undefined,command:"（历史示例）"}).hook_type,"command");
  assert.equal(hooks.prepareRecord({...original,command:"（不再使用）"}).command,"");
});

const pets=await load("pets");
test("宠物偏好串行、合并拖动且不被旧响应覆盖，失败保留广播",async()=>{
  const writes=[],failures=[];
  let live,finish,second;
  const q=new pets.PreferenceQueue((value,error)=>{live=value;if(error)failures.push(error.message);});
  q.sync({scale:1,visible:true});
  const send=body=>new Promise((resolve,reject)=>{
    writes.push(body);
    if(writes.length===1)finish=resolve;
    else second=reject;
  });
  const first=q.enqueue({scale:1.1},send);
  await Promise.resolve();
  const rest=Array.from({length:100},(_,i)=>q.enqueue({scale:1.2+i/1000},send));
  assert.equal(writes.length,1);
  q.sync({scale:1.1,visible:false});
  finish({scale:1.1,visible:true});
  await Promise.resolve();
  assert.equal(live.visible,false);
  assert.equal(live.scale,1.2+99/1000);
  assert.equal(writes.length,2);
  second(new Error("合成失败"));
  await Promise.all([first,...rest]);
  assert.deepEqual(live,{scale:1.1,visible:false});
  assert.deepEqual(failures,["合成失败"]);
});
test("桌宠缩略图只认可图库 HTTPS 来源，标准与 v2 图集仅显示第一帧",()=>{
  assert.equal(pets.petMedia("https://assets.petdex.dev/pets/pet/preview.webp"),"https://assets.petdex.dev/pets/pet/preview.webp");
  assert.equal(pets.petMedia("https://example.com/a.webp"),"");
  assert.equal(pets.petMedia("file:///test.png"),"");
  assert.match(pets.sheetCrop(1536,2288),/90\.909/);
  assert.match(pets.sheetCrop(1536,1872),/88\.888/);
  assert.equal(pets.petSize(2048),"2 KB");
});

const team=await load("team");
test("成员各自排队带 revision；冲突保留较新草稿且切换不会无条件重试",async()=>{
  const writes=[];
  const state={id:1,revision:8,display_name:"原名",name:"初始"};
  let release,called=false;
  const book=new team.MemberBook({
    detail:async()=>({...state,revision:10}),
    update:async(id,data)=>{
      writes.push([id,data]);
      if(!called){
        called=true;
        await new Promise(resolve=>release=resolve);
        throw Error("冲突");
      }
      return {...state,...data,revision:data.revision+1,display_name:data.name||state.display_name};
    },
  },()=>{});
  book.record(state);
  book.patch(1,{name:"旧修改"});
  await Promise.resolve();
  book.patch(1,{name:"新修改"},true);
  release();
  assert.equal(await book.flush(1),false);
  assert.equal(book.get(1).member.display_name,"新修改");
  assert.ok(book.get(1).issue);
  assert.equal(await book.flush(1),false);
  assert.equal(writes.length,1);
  await book.merge(1,new AbortController().signal);
  assert.equal(await book.flush(1,true),true);
  assert.deepEqual(writes,[[1,{name:"旧修改",revision:8}],[1,{name:"新修改",revision:10}]]);
  assert.equal(book.get(1).member.revision,11);
});
test("主代理继承、模型不支持思考档位及团队并发边界",()=>{
  const member={reasoning_effort:"high"};
  const models=[{id:5,reasoning_efforts:["low"]},{id:6,reasoning_efforts:["high"]}];
  assert.equal(team.modelPatch(member,models,5).reasoning_effort,null);
  assert.equal(team.modelPatch(member,models,6).reasoning_effort,"high");
  assert.equal(team.modelPatch(member,models,null).reasoning_effort,null);
  assert.deepEqual([-4,0,8.6,30,42,NaN].map(team.limitCount),[1,1,9,30,30,4]);
});

const collaboration=await load("collaboration");
test("协作默认值保留显式 false 与 0；不把非零超时自动选成不限",()=>{
  const prefs=collaboration.pickConfig({collab_handoff_include_tools:false,collab_member_timeout_sec:0});
  assert.equal(prefs.collab_handoff_include_tools,false);
  assert.equal(prefs.collab_member_timeout_sec,0);
  assert.equal(prefs.collab_default_mode,"relay");
  assert.deepEqual(Object.keys(prefs).sort(),Object.keys(collaboration.DEFAULTS).sort());
  assert.equal(prefs.collab_exchange_limit,20);
  assert.equal(prefs.collab_default_strategy,"auto");
  const custom=collaboration.pickConfig({collab_default_mode:"relay",collab_handoff_rounds:180,collab_handoff_max_chars:250000,collab_exchange_limit:75,collab_allow_member_chat:false});
  assert.deepEqual([custom.collab_default_strategy,custom.collab_handoff_rounds,custom.collab_handoff_max_chars,custom.collab_exchange_limit,custom.collab_allow_member_chat],["relay",180,250000,75,false]);
  assert.equal(collaboration.nearestIndex(collaboration.TIMEOUT_STEPS,20),0);
  assert.equal(collaboration.nearestIndex(collaboration.TIMEOUT_STEPS,0),4);
  assert.equal(collaboration.timeoutLabel(900),"15 分钟");
});

test("长任务可输入完整整数或规范千分位，非法输入不会被夹到边界",()=>{
  for(const [text,value] of [["０",0],["７５",75],["180",180],["250,000",250000],["10，000，000",10000000]]){
    assert.equal(collaboration.parseLimit(text,0,10000000),value);
  }
  for(const text of ["","-1","0","3.14","1e3","2,0000","10001","9".repeat(40)])assert.equal(collaboration.parseLimit(text,1,10000),undefined);
});
const desktop=await load("desktop");
test("桌面设置与浏览器相互独立；配置只序列化允许的路线字段",()=>{
  const settings=desktop.desktopSettings({desktop_enabled:false,browser_enabled:true,desktop_coord_mode:"alternate"});
  assert.equal(settings.desktop_enabled,false);
  assert.equal(settings.browser_enabled,true);
  assert.equal(settings.desktop_coord_mode,"auto");
  assert.deepEqual(["-5","0","5000","","123.89"].map(desktop.maxSide),[0,0,4096,0,123]);
  const recipe=desktop.recipeInput({id:4,steps:[{}],app_name:"实例",scope:"browser",intent:"",principle:"示例"});
  assert.equal("id" in recipe,false);
  assert.equal("steps" in recipe,false);
  assert.equal(recipe.scope,"browser");
  assert.deepEqual(desktop.missing(recipe),["intent"]);
});

const policy=await load("policy");
test("规则替换带整行乐观锁快照，不传顶层会话范围或嵌入的未知字段",async()=>{
  const row={id:7,session_id:88,tool_name:null,decision:"ask",command_pattern:"合成",justification:null};
  const seen=[];
  const saved=await policy.replaceRule(async (id,body)=>{
    seen.push([id,body]);return {...row,decision:"deny"};
  },{...row,other:"不传"},{...row,decision:"deny",session_id:null});
  assert.equal(saved.session_id,88);
  assert.deepEqual(seen,[[7,{expected:row,command_pattern:"合成",tool_name:null,justification:null,decision:"deny"}]]);
  assert.throws(()=>policy.snapshot({...row,session_id:undefined}));
  await assert.rejects(()=>policy.replaceRule(async()=>({...row,session_id:null}),row,row));
});
test("权限批次遇冲突即停；旧服务器不降级为删除重建；模式不丢失未加载工具",async()=>{
  const sent=[];
  const result=await policy.limitedBatch([1,2,3],async id=>{
    sent.push(id);if(id===2)throw {status:409};
  });
  assert.deepEqual(sent,[1,2]);
  assert.equal(result.completed,1);
  assert.match(result.error,/刷新/);
  assert.match(policy.policyFailure({status:405}),/不会删除/);
  const profile={name:"sample",display_name:"角色",kind:"readonly",description:"",tools:["existing","hidden"],hint:""};
  assert.deepEqual(policy.profileBody(profile),profile);
  assert.deepEqual(policy.toolChoices([{name:"existing"},{name:"new"}],profile.tools,"","core",true),[{name:"existing"}]);
});

const registry=await load("inventory");
test("安装清单剔除大字段与环境，连接仅展示来源，非法图标不渲染",()=>{
  const sample={id:1,display_name:"测试",name:"demo",description:"",source:"custom",is_active:true,
    transport:"http",env:{example:1},content:"",tools:[{}],meta:{market_icon_url:"file:///ignored.webp"}};
  const [safe]=registry.inventory([sample]);
  assert.equal("env" in safe,false);
  assert.equal("tools" in safe,false);
  assert.equal("content" in safe,false);
  assert.equal(safe.meta,null);
  assert.equal(registry.connectionLabel({...sample,url:"https://example.org/custom?a=1#test"}),"https://example.org");
  assert.equal(registry.connectionLabel({...sample,url:"",command:"demo --args"}),"http");
});
test("跨来源分页跳过整组；仅创建当页需要的行",()=>{
  const entries=Array.from({length:100},(_,id)=>({id}));
  const groups=[["a",entries.slice(0,21)],["b",entries.slice(21,35)],["c",entries.slice(35)]];
  assert.deepEqual(registry.groupPage(groups,2).flatMap(([,a])=>a),entries.slice(24,48));
  assert.equal(registry.groupPage(groups,5)[0][1].length,4);
});
