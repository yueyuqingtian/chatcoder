import "../src/native/styles";
import "../src/native/native.css";
import "../src/features/session/composer-parity.css";
import "../src/native-inspector/inspector.css";
import "../src/native-inspector/files.css";
import {api} from "../../client/src/api/client";
import {h,createApp,shallowReactive} from "vue";
import Side from "../src/features/inspector/SideWorkspace.vue";
import Files from "../src/features/inspector/FilesResource.vue";
import Transcript from "../src/features/session/Transcript.vue";
import {createStreamReducer} from "../src/native-stream/stream";
import {NativeHeading} from "../src/native/heading";
import {useSidebar} from "../src/native-desk/sidebar";
import SidebarRow from "../src/features/sidebar/SidebarRow.vue";
import Decision from "../src/native-stream/NativePendingDecision.vue";
import Browser from "../src/features/inspector/BrowserWorkspace.vue";
import "../src/features/session/ContentWidthResizer.vue";
import Agents from "../src/features/inspector/SubagentPanel.vue";
import {NModal} from "naive-ui";
const errors=[];
const error=e=>{errors.push(String(e));console.error(e?.stack||String(e))};
window.addEventListener("error",e=>error(e.error));
window.addEventListener("unhandledrejection",e=>error(e.reason));
const check=(v,s)=>{if(!v)error(s)};
const tick=(ms=150)=>new Promise(r=>setTimeout(r,ms));
const findAll=s=>document.querySelectorAll(s);
const find=s=>document.querySelector(s);
const click=e=>{if(!e)throw Error("缺少点击目标");e.click()};
async function until(get,label){
  for(let n=0;n<70;n++){const value=get();if(value)return value;await tick(50);}
  throw Error("等待超时 "+label);
}
const session={id:1,project_id:1,status:"active",title:"合成会话",model_id:1,created_at:"2026-12-12T12:00:00"};
let count=1,quote="",upload;
const stage=shallowReactive({agents:false,dialog:"",browse:false,nav:false});
const requests=[];
const scope=shallowReactive({sessionId:1,projectId:1,language:"zh",t:key=>key,profileState:"ready",models:[],sessions:[session],
  profile:{imageUploads:true},stageScreenshot:(id,file,text)=>!!(upload={id,file,text}),
  projects:[{id:1,name:"样例",path:"D:/example",archived:false}],panel:"subagent",route:"chat",addQuote:s=>!!(quote=s),notify:console.log,openPanel(){},reload(){},modelId:1});
Object.assign(api,{listSideSessions:async()=>[],createSideSession:async()=>({...session,id:++count,side_parent_id:1,side_kind:"side"}),
  listBrowserBookmarks:async()=>({items:[]}),listBrowserHistory:async()=>({items:[]}),recordBrowserHistory:async()=>({ok:true}),
  getGlobalSettings:async()=>({}),listSubsessionIndex:async()=>[],listSessions:async()=>[],
  openPathOnHost:async(path,target,owner)=>{requests.push({name:"external",path,target,owner});return {ok:true};},
  listSessionSubagents:async()=>[{agent_id:7,turn_id:1,name:"探索智能体",task_title:"检查文件预览",status:"completed",message_count:6}],
  messagePage:async(_,opts)=>({items:opts?.thread_id===7?[10,12,14].flatMap(i=>tool(i,"fs_read",{path:"src/file"+i+".ts"})).map(m=>({...m,thread_id:7})):[],has_before:false}),listTurns:async()=>[],getPendingApprovals:async()=>[],getLatestSuggestion:async()=>null,
  readProjectFile:async()=>({content:"<p>预览测试</p>",path:"page.html"})});
const questions=[{question:"希望如何展示本次调整？",options:["查看文件变更","查看工作流方案","输入自定义回答"],allow_custom:true}];
const approval={id:"ap_7",sessionId:1,detail:{kind:"question",questions}};
const turn={id:1,session_id:1,status:"completed",started_at:"2026-12-12T12:00:00",completed_at:"2026-12-12T12:00:10",inherited:false,has_write_records:true};
const step={kind:"explore",title:"检查界面",task:"核对宽度、间距与卡片交互",acceptance:["验证预览高度","检查滚动位置"]};
const tool=(id,name,args,extra={})=>[["tool_call",{args}],["tool_result",{ok:true,...extra}]].map(([type,content],n)=>msg(id+n,type,{tool:name,call_key:"key"+id,...content}));
function msg(id,msg_type,content){return {id,session_id:1,turn_id:1,thread_id:null,sender_type:"agent",sender_id:7,msg_type,content,created_at:turn.started_at};}
const model=shallowReactive({sessionId:1,messages:[...tool(1,"ask_user_question",{questions},{output:'用户回答：{"0":"查看工作流方案"}'}),
  ...tool(3,"plan_workflow",{title:"检查工作台",steps:Array(7).fill(step)},{data:{run_id:1}}),
  msg(5,"text",{text:"已整理成工作流。" })],turns:[turn],running:false,live:"",thinking:"",toolEvents:{},toolOutput:{},
  approvals:[approval],onEarlier(){},onAction(name,args){requests.push({name,args})},turnChanges:{lease:()=>({token:"sample"}),read:async()=>({complete:true,files:[{path:"src/layout.css",action:"added"}],records:1})}});
const box="min-width:0;min-height:0;display:flex;flex-direction:column;position:relative;";
const Nav={setup(){
  const local=shallowReactive({...scope,sessions:[
    {...session,title:"待启动工作流",workflow_state:"draft"},
    {...session,id:2,title:"等待人工确认",workflow_state:"attention"},
    {...session,id:3,title:"等待确认的计划",plan_awaiting:true},
    {...session,id:4,title:"执行中",workflow_state:"running",workflow_running:true},
  ]});
  const {entries}=useSidebar(local);
  return ()=>h("div",{class:"sidebar"},[
    h(NativeHeading,{scope:local}),
    ...entries.value.filter(e=>e.kind==="session").map(item=>h(SidebarRow,{key:item.id,item,scope:local,folded:false})),
  ]);
}};
const app=createApp({render:()=>h("div",{style:"display:grid;height:100vh;grid-template-columns:360px minmax(0,1fr) 340px;gap:12px;padding:12px"},[
  h("div",{style:box},[stage.nav?h(Nav):h(stage.agents?Agents:Side,{scope,visible:true,owner:{sessionId:1,projectId:1},kind:stage.agents?"subagent":"side",launch(){}})]),
  h("div",{style:box+"container-type:inline-size;--column-gutter:12px;",class:"native-chat chat-panel"},[h(Transcript,{model:{...model,approvals:[]}}),h("div",{class:"writing-surface"},[model.approvals.length?h(Decision,{model,request:model.approvals[0]}):null])]),
  h("div",{style:box,class:stage.browse?"ni-browser-host":"ni-files"},[stage.browse
    ?h(Browser,{scope,visible:true,kind:"browser",owner:{sessionId:1,projectId:1},launch(){}})
    :h(Files,{path:"page.html",project:1,locate(){}})]),
  h(NModal,{preset:"dialog",show:!!stage.dialog,type:stage.dialog||"info",title:"操作核对",positiveText:stage.dialog==="error"?"删除":"确认",negativeText:"取消"})
])});
app.config.errorHandler=error;
app.mount("#root");
async function test(){
  await tick(450);
  click(find(".wb-side-empty button"));await tick(400);

  check(find(".sd-convo textarea")&&find(".sd-convo .ntr"),"侧边会话组件未加载");
  const sideText=()=>find(".sd-convo textarea");
  sideText().value="独立草稿";
  sideText().dispatchEvent(new Event("input",{bubbles:true}));
  await tick();
  click(find('.sd-head-ops [aria-label="新建侧边会话"]'));await tick(350);
  check(findAll(".sd-tab").length===2&&!sideText().value,"新建串用草稿");
  click(find(".sd-tab"));await tick(250);
  check(sideText()?.value==="独立草稿","切换后草稿丢失");
  const preview=find(".ni-html-frame");
  check(preview?.clientHeight>600&&Math.abs(find(".ni-files").getBoundingClientRect().bottom-preview.getBoundingClientRect().bottom)<28,"预览未撑满");
  await window.fixture.capture("side");
  const flow=find(".native-chat .ntr-flow");
  const startGap=parseFloat(getComputedStyle(find(".native-chat .ntr-turn")).rowGap);
  document.documentElement.style.setProperty("--chat-line-height","2.1");
  await tick();check(parseFloat(getComputedStyle(find(".native-chat .ntr-turn")).rowGap)>startGap,"间距未响应设置");
  document.documentElement.style.removeProperty("--chat-line-height");
  await tick();
  const page=find(".native-chat .ntr-page"),card=find(".ntr-decision");
  check(Math.abs(page.clientWidth-2*parseFloat(getComputedStyle(page).paddingLeft)-card.offsetWidth)<2,"卡片与正文宽度不符");
  const row=find(".native-chat .tc-row");
  click(row);await tick(320);
  check(find(".tc-question-qa")?.clientHeight>0&&find(".tc-qa-val")?.textContent.includes("查看工作流方案"),"提问历史没有按工具展开");
  click(row);await tick(300);
  const head=find(".wf-card-head button");
  click(head);await tick(450);
  check(find(".wf-plan-flow")?.clientHeight>0&&flow.scrollHeight>flow.clientHeight+100,"未展开工作流");
  await window.fixture.capture("workflow");
  check(flow.scrollTop<2,"展开后向下跳动");
  flow.scrollTop=154;await tick();
  flow.dispatchEvent(new WheelEvent("wheel",{deltaY:-60}));
  flow.scrollTop-=60;const top=flow.scrollTop;
  await tick(300);check(top>60&&Math.abs(flow.scrollTop-top)<=1,"上滑后跳动");
  click(head);await tick(320);
  click(find(".tcc-head"));await tick(400);
  check(find(".tcc-row")&&find(".tcc-card").compareDocumentPosition(find(".msg-actions.scope-ai"))&4,"变更卡顺序错误");
  click(find(".question-wizard-opt-btn"));
  await tick();check(find(".question-wizard-opt-btn.selected"),"选项未选中");
  check(requests.at(-1)?.args.answer?.[0]==="查看文件变更","选择结果未提交");
  model.approvals=[{id:"ap_8",sessionId:1,detail:{kind:"tool_call",tool:"shell",args:{command:"npm run build"},risk:"medium"}}];
  await tick();click(find(".approval-footer button"));await tick();
  check(find(".approval-cmd-block")?.innerText.includes("npm run build"),"审批正文未直接展示命令");
  check(requests.at(-1)?.name==="approval-explain"&&requests.at(-1)?.args.approval_id==="ap_8","解释操作未发出");
  model.approvals=[{...model.approvals[0],explanation:{summary:"将执行项目构建任务。"}}];await tick(350);
  check(find(".ntr-decision-explain")?.textContent.includes("执行项目构建"),"解释不可见");
  for(const mode of ["default","warning","error"]){
    stage.dialog=mode;await tick(400);
    const buttons=findAll(".n-dialog__action .n-button"),last=buttons[1];
    const sample=document.createElement("button");
    sample.className="btn "+(mode==="error"?"btn-danger":"btn-primary");
    document.body.append(sample);
    check(last?.offsetHeight===sample.offsetHeight&&getComputedStyle(last).backgroundColor===getComputedStyle(sample).backgroundColor,"弹窗主按钮未统一 "+mode);
    check(buttons[0]?.offsetHeight===sample.offsetHeight&&getComputedStyle(buttons[0]).borderRadius===getComputedStyle(sample).borderRadius,"弹窗取消按钮未统一");
    sample.remove();stage.dialog="";await tick(350);
  }
  stage.agents=true;stage.browse=true;await tick(400);
  await window.fixture.capture("agents");
  click(find(".ni-agent-open"));await tick(400);
  click(find(".ni-agent-detail .tc-process-head"));await tick(350);
  check(findAll(".ni-agent-detail .tc-process-head").length===1&&findAll(".ni-agent-detail .ntr-step").length===3,"子代理工具重复分组或未合并");
  await browserTest();
  model.running=true;model.runId=2;model.thinking="复核工作台间距";
  model.toolEvents={r:{tool:"fs_read",call_key:"r",args:{path:"src/page.ts"},ok:true,text_end:0,thinking_end:0}};
  await tick(300);
  const line=find(".ntr-live-line"),previous=line?.previousElementSibling;
  check(findAll(".native-chat .ntr-live-line").length===1&&previous&&line.getBoundingClientRect().top-previous.getBoundingClientRect().bottom<16,"思考行与状态行间距过大");
  await window.fixture.capture("thinking");
  await historyTest(flow);
  stage.nav=true;await tick(300);
  for(const id of [1,2,3]){
    const item=find('.sidebar [data-session-id="'+id+'"]');
    check(item?.querySelector(".st-waiting")&&!item.querySelector(".sb-session-wf"),"待确认图标重复或缺失 "+id);
  }
  check(find('.sidebar [data-session-id="4"] .sb-session-wf'),"运行中的工作流应该保留状态");
  click(find(".titlebar-folder-combo"));await tick(220);
  click([...findAll(".n-dropdown-option-body")].find(el=>el.textContent.includes("VS Code")));await tick();
  const last=requests.at(-1);
  check(last?.target==="vscode"&&last.path==="D:/example"&&last.owner?.project_id===1&&last.owner.session_id===1,"打开目录未绑定当前项目和会话");
  window.qaState=errors.join(" | ")||"PASS";
}
async function historyTest(flow){
  model.approvals=[];model.toolEvents={};model.thinking="";
  const reducer=createStreamReducer({read:()=>model,write:v=>Object.assign(model,v),refresh(){}});
  const send=(event,payload)=>reducer.receive({event,payload:{session_id:1,turn_id:2,...payload}});
  send("tool.call",{call_key:"asking",tool:"ask_user_question",args_preview:{questions}});
  reducer.flush();await tick();
  const question=find(".ntr-tail .tc-row");
  check(question?.innerText.includes(questions[0].question),"实时提问未读取结构化参数");
  click(question);await tick(350);
  check(find(".ntr-tail .tc-qa-q")?.innerText===questions[0].question,"展开实时提问缺少题目");
  send("tool.result",{call_key:"asking",tool:"ask_user_question",ok:true,output_preview:'{"0":"查看文件变更"}'});
  reducer.flush();await tick();
  check(find(".ntr-tail .tc-qa-val")?.innerText==="查看文件变更","实时回答与工具行未配对");
  reducer.dispose();
  model.running=false;model.runId=null;model.toolEvents={};
  const files=Array.from({length:23},(_,i)=>({path:"src/component-"+i+".vue",action:i?"modified":"added"}));
  model.turnChanges={lease:t=>t.id===1?{token:"many"}:undefined,read:async()=>({files,complete:true,records:files.length})};
  await tick(350);
  check(findAll(".tcc-row").length===5&&find(".tcc-tag")?.innerText==="新增","变更清单的首屏数量或类型有误");
  click(find(".tcc-more button"));await tick(300);
  const filter=find('.tcc-list input[aria-label="筛选本轮变更"]');
  check(findAll(".tcc-row").length===20&&!!filter,"长变更清单未受控分页");
  filter.value="component-21";filter.dispatchEvent(new Event("input",{bubbles:true}));await tick();
  check(findAll(".tcc-row").length===1,"清单筛选未生效");
  click(find(".tcc-row .tcc-path"));
  check(requests.at(-1)?.name==="open"&&requests.at(-1)?.args.href==="src/component-21.vue","文件行未打开正确的项目文件");
  await window.fixture.capture("changes");
  click(find(".tcc-more button"));await tick();
  const turns=Array.from({length:2000},(_,i)=>({...turn,id:2+i,has_write_records:false}));
  model.turns=[turn,...turns];
  model.messages=[...model.messages,...turns.map(t=>({...msg(t.id+10,"text",{text:"第 "+t.id+" 轮记录"}),turn_id:t.id}))];
  await tick(300);
  flow.dispatchEvent(new WheelEvent("wheel",{deltaY:-80}));flow.scrollTop=0;await tick(350);
  click(find(".wf-card-head button"));await tick(420);
  flow.scrollTop=flow.scrollHeight;await tick(350);
  check(!find(".wf-card-head")&&findAll(".native-chat .ntr-window-row").length<60,"长历史没有回收离屏卡片");
  flow.dispatchEvent(new WheelEvent("wheel",{deltaY:-100}));flow.scrollTop=0;await tick(450);
  check(find(".wf-plan-flow")?.clientHeight>0&&find(".tcc-head")?.getAttribute("aria-expanded")==="true","滚回历史后方案或变更折叠");
  check(flow.scrollTop<2,"滚回历史后发生跳动");
}
async function browserTest(){
  const url=find('input[aria-label="网址"]');
  url.value=window.fixture.origin;
  url.dispatchEvent(new Event("input",{bubbles:true}));await tick();
  url.dispatchEvent(new KeyboardEvent("keydown",{key:"Enter",bubbles:true}));
  const guest=await until(()=>find(".ni-web-page"),"网页控件");
  await until(()=>{try{return guest.getURL()===url.value&&!guest.isLoading();}catch{return false;}},"网页加载");
  await tick(300);
  const toggle=()=>click(find('[aria-label="选择网页元素并标注"]'));
  toggle();await tick();
  const layer=()=>find(".browser-annot-overlay");
  const r=layer().getBoundingClientRect();
  const point=async(y,pick=false)=>{
    const x=r.left+70,top=r.top+y,el=document.elementFromPoint(x,top);
    check(el===layer(),"标注层被遮挡 "+el?.className);
    el.dispatchEvent(new PointerEvent(pick?"click":"pointermove",{clientX:x,clientY:top,bubbles:true}));
    await tick(200);
  };
  await point(90);check(!find(".hit"),"应跳过表单");
  await window.fixture.protect(true);await point(40);check(!find(".hit"),"应跳过受保护网页");
  await window.fixture.protect(false);await point(40);
  const hit=find(".hit");
  check(hit?.clientWidth>150&&Math.abs(hit.clientHeight-75)<2&&getComputedStyle(hit).backgroundColor!=="rgba(0, 0, 0, 0)","缺少悬停背景");
  await window.fixture.capture("hover");
  await point(40,true);await tick();
  const add=find(".browser-annot-card .btn-primary");
  check(add.getBoundingClientRect().bottom<=r.bottom,"加入按钮超出视口");
  click(add);await tick();
  check(quote.includes("div#target")&&!layer(),"单选未加入或未退出");
  toggle();await tick();await point(40,true);await tick();
  click(find(".browser-annot-card-actions .btn-ghost"));await tick(320);
  await point(145,true);
  check(findAll(".bp-element-entry").length===2,"连续标注丢失");
  await window.fixture.capture("batch");
  click(find(".bp-element-batch .btn-primary"));await tick();
  check(quote.includes("div#target")&&quote.includes("button#second"),"多选未加入");
  toggle();await tick();await point(40,true);await tick();
  quote="";
  const loaded=new Promise(resolve=>guest.addEventListener("did-stop-loading",resolve,{once:true}));
  guest.reload();await loaded;
  await until(()=>!layer()&&find('[aria-label="选择网页元素并标注"]:enabled'),"刷新后丢弃旧标注");
  check(!quote,"跨页面引用了旧结果");
  toggle();await tick();
  layer().dispatchEvent(new KeyboardEvent("keydown",{key:"Escape",bubbles:true}));await tick();
  check(!layer(),"Esc 未关闭标注");
  click(find('[aria-label="截图标注"]'));await tick();
  click([...findAll(".n-dropdown-option-body")].find(el=>el.textContent.includes("标注当前视口")));
  const canvas=await until(()=>{const el=find(".bp-annotator-stage canvas");return el?.width>300?el:null;},"截图预览");
  await tick(350);
  const button=text=>[...findAll(".bp-annotator-toolbar .btn")].find(el=>el.textContent===text);
  const drag=async(x,y,w=0,h=0)=>{
    const pos=canvas.getBoundingClientRect();
    await window.fixture.drag(pos.x+x,pos.y+y,pos.x+x+w,pos.y+y+h);
    await tick(85);
  };
  check(findAll(".bp-annotator-tools .btn").length===8,"截图工具不完整");
  const original=canvas.toDataURL();
  await drag(8,10,115,45);
  const rectangle=canvas.toDataURL();
  check(rectangle!==original,"画布未形成标注");
  click(button("撤销"));await tick();
  check(canvas.toDataURL()===original,"撤销未复原画布");
  click(button("重做"));await tick();
  check(canvas.toDataURL()===rectangle,"重做未还原矩形");
  for(const [i,name] of ["箭头","椭圆","画笔","马赛克"].entries()){
    click(button(name));await tick(60);await drag(15+i*20,60+i*10,82,30);
  }
  click(button("文字"));await tick(300);
  const label=find('input[aria-label="批注文字"]');
  label.value="核对控件";label.dispatchEvent(new Event("input",{bubbles:true}));await tick(80);
  await drag(120,40);
  click(button("序号"));await tick(350);await drag(90,40);
  click(button("裁剪"));await tick(80);await drag(4,4,260,175);
  await window.fixture.capture("drawing");
  click(find(".shot-actions .btn-primary"));await tick(350);
  check(upload?.id===1&&upload.file.size>0&&upload.text.includes("1. 标注")&&upload.text.includes("核对控件"),"截图和标记没有一起加入草稿");
  const actual=await createImageBitmap(upload.file);
  check(Math.abs(actual.width-260)<2&&Math.abs(actual.height-175)<2,"未按框选区域导出截图");
  actual.close();
}
test().catch(e=>{error(e);window.qaState="FAIL"});
