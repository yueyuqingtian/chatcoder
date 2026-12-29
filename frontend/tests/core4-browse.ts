// plan-core4-1228：按同一输入、下拉、选择、预览和结果断言比较路由往返次数。
import {handleBrowserRequest,onBrowserWelcome} from "../src/native/browserHost";
import {registerFrame,markFrameReady,noteNavigationStart,noteLoadingStop} from "../../client/src/browserAgent/frames";
import {browserState,sessionKey} from "../../client/src/store/browser.vanilla";
declare const __BASE__:boolean,__VERSION__:number,__KIT__:string;
const w=window as any;
const sid=sessionKey(9),store=browserState.getState();
store.ensureSession(sid);
const tab=store.newTab(sid,w.fixture.origin,{owner:"ai",activate:true});
const guest=document.createElement("webview") as any;
guest.partition="persist:native-browser";
guest.setAttribute("style","display:flex;width:100vw;height:100vh");
const record=registerFrame(sid,tab,guest);
guest.addEventListener("did-start-navigation",(e:any)=>{if(e.isMainFrame)noteNavigationStart(sid,tab);});
guest.addEventListener("did-stop-loading",()=>noteLoadingStop(sid,tab));
guest.addEventListener("dom-ready",()=>markFrameReady(sid,tab,guest));
onBrowserWelcome({kit_version:__VERSION__,kit_source:__KIT__});
let calls=0;
const steps:number[]=[];
const check=(value:unknown,message:string)=>{if(!value)throw Error(message);};
async function ask(op:string,args:Record<string,unknown>){
  const start=performance.now();
  let reply:any;
  await handleBrowserRequest({session_id:9,request_id:String(++calls),op,args:{...args,prefer_tab:tab}},9,(_,data)=>reply=data);
  steps.push(Math.round(performance.now()-start));
  if(!reply?.ok)throw Error(reply?.error||"无宿主回执");
  return reply.result;
}
async function oldStep(selector:string){
  const target=(await ask("kit",{fn:"resolve",args:{selector}})).value;
  await ask("mouse",{action:"click",ref:target.ref,x:target.x,y:target.y,settle_ms:40});
}
async function measure(){
  const initial=await ask("observeAll",{snapshot:{max_chars:12000}});
  const start=performance.now();
  calls=0;steps.length=0;
  let response:any;
  if(__BASE__){
    await ask("kit",{fn:"focus",args:{selector:"#project",clear:true}});
    await ask("text",{text:"蓝图",clear:true,settle_ms:40});
    await oldStep("#expand");
    await ask("kit",{fn:"wait",args:{selector:"#option",timeout_ms:2500}});
    await oldStep("#option");
    await oldStep("#apply");
    const status=await ask("kit",{fn:"wait",args:{text:"报表就绪",timeout_ms:1500}});
    check(status.value?.met,"原有流程未达到目标");
    response=await ask("observeAll",{snapshot:{max_chars:12000}});
  }else{
    response=await ask("batch",{expected_tab:tab,expected_nav_seq:record.navSeq,steps:[
      {action:"type",text:"蓝图",selector:"#project",clear:true},
      {action:"click",selector:"#expand"},
      {action:"wait_click",selector:"#option",timeout_ms:2500},
      {action:"click",selector:"#apply"},
      {action:"assert_text",text:"报表就绪"},
    ],then:"snapshot_diff"});
    check(response.completed_steps===5&&!response.stopped_reason,"批处理失败 "+JSON.stringify(response).slice(0,700));
  }
  const elapsed=Math.round(performance.now()-start);
  const result={ok:true,calls,elapsed,request_ms:[...steps],before_chars:initial.snapshot.text.length,
    after_chars:response.snapshot?.text?.length,clicks:await guest.executeJavaScript("window.hit.slice()")};
  check(result.clicks.join(",")==="expand,option,apply","出现重复点击或漏点");
  if(!__BASE__){
    check(result.calls===1,"批处理没有合并为一次请求");
    check(result.after_chars<result.before_chars*.5,"本次增量并未缩减");
    const old=await ask("kit",{fn:"resolve",args:{selector:"#option"}});
    await guest.executeJavaScript("const tmpButton=document.querySelector('#option');tmpButton.replaceWith(tmpButton.cloneNode(true));true");
    const gone=await ask("batch",{steps:[{action:"wait_click",ref:old.value.ref},{action:"click",selector:"#apply"}]});
    check(gone.completed_steps===0&&gone.stopped_reason.includes("失效"),"旧引用命中了替换后的同名控件");
    const stopped=await ask("batch",{steps:[{action:"assert_url",url:"https://wrong.invalid/"},{action:"click",selector:"#apply"}]});
    check(stopped.completed_steps===0&&!!stopped.stopped_reason,"错误地址未截停");
    const rejected=await ask("batch",{steps:[{action:"click",selector:"#disabled"},{action:"click",selector:"#apply"}]});
    check(rejected.completed_steps===0&&!!rejected.stopped_reason,"禁用控件未截停");
    check((await guest.executeJavaScript("window.hit.length"))===3,"失败后仍有点击");
    // plan-core4-1228：受控表单可能在 input 事件中撤销值。读回不符后禁止补写、回车或执行下一步。
    await guest.executeJavaScript("window.qa={inputs:0,submitted:0};const wrapper=document.createElement('aside');wrapper.innerHTML='<input id=reject><input id=guarded type=checkbox><select multiple id=multiple><option selected>a</option><option>b</option></select>';document.querySelector('h2').after(wrapper);document.querySelector('#reject').oninput=e=>{qa.inputs++;e.target.value=''};document.querySelector('#reject').onkeydown=e=>{if(e.key==='Enter')qa.submitted++};document.querySelector('#guarded').onclick=e=>e.preventDefault();true");
    const failInput=await ask("batch",{steps:[{action:"type",selector:"#reject",text:"不可提交",submit:true},{action:"click",selector:"#apply"}]});
    const metrics=await guest.executeJavaScript("window.qa");
    check(failInput.completed_steps===0&&failInput.success===false&&metrics.inputs===1&&metrics.submitted===0,
      "输入被撤销后发生重复或提交 "+JSON.stringify(metrics));
    for(const [selector,value] of [["#reject","错误值"],["#guarded",true],["#multiple",["b","missing"]]]){
      const failed=await ask("batch",{steps:[{action:"fill",fields:[{selector,value}]},{action:"click",selector:"#apply"}]});
      check(failed.completed_steps===0&&!!failed.stopped_reason,"读取不符仍继续填表 "+selector);
    }
    check(await guest.executeJavaScript("document.querySelector('#multiple').value==='a'&&window.hit.length===3"),"失败操作改变了其他字段");
    const stale=await ask("batch",{steps:[{action:"wait_click",selector:"#does-not-exist",timeout_ms:110},{action:"click",selector:"#apply"}]});
    check(stale.completed_steps===0&&!!stale.stopped_reason,"超时后仍执行后续动作");
    await guest.executeJavaScript("document.querySelector('aside').remove()");
    const activity=browserState.getState().getSessionState(sid).agent;
    check(activity.phase==="stopped"&&activity.label.includes("0/2")&&!activity.cursor,"有失败步骤却展示为完成");
    Object.assign(result,{guardChecks:10,controlledInput:metrics,stopLabel:activity.label});
  }
  w.resultQA=result;
}
guest.addEventListener("dom-ready",()=>setTimeout(()=>measure().catch(e=>{w.resultQA={ok:false,calls,error:e.message,stack:e.stack};}),240),{once:true});
guest.src=w.fixture.origin;
document.body.appendChild(guest);
