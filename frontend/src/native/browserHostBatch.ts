// plan-core4-1228：整批绑定同一会话、访客和导航，等待只查条件。旧页离开或任一步不确定时不重放。
type Data=Record<string,any>;
type Bound={
  tab:string;nav:number;
  verify():void;
  url():string;
  input(op:string,args:Data):Promise<Data>;
  kit(op:string,args:Data,timeout?:number):Promise<any>;
  observe(shot:boolean,diff:boolean):Promise<Data>;
  sleep(ms:number):Promise<void>;
};
const kinds=new Set(["type","fill","press","click","hover","scroll","wait","wait_text","wait_selector","wait_click","assert_text","assert_url"]);
const text=(s:unknown)=>typeof s==="string"?s.trim():"";
const duration=(v:unknown,initial=6000)=>Math.max(1,Math.min(15000,Math.trunc(Number(v)||initial)));
function target(s:Data){
  const query=text(s.text_query)||(!["type","fill","press"].includes(s.action)?text(s.text):"");
  return {ref:text(s.ref)||undefined,selector:text(s.selector)||undefined,text:query||undefined};
}
function validate(s:Data,i:number){
  const bad=(why:string)=>{throw Error("第 "+(i+1)+" 步"+why);};
  if(!s||typeof s!=="object"||!kinds.has(s.action))bad("操作不受支持");
  if(["tab","tab_id","allow_cross_session","action_id","prefer_tab","new_tab","script","on_dialog","force"].some(k=>k in s))bad("不能改变批次范围或绕过确认");
  // plan-core4-1228：整批输入之前拒绝无效的后续时长、滚动和点击参数，避免无故留下半次写入。
  if(s.action==="wait"&&"ms" in s&&(!Number.isFinite(s.ms)||s.ms<0||s.ms>15000))bad("等待时长无效");
  if("timeout_ms" in s&&(!Number.isFinite(s.timeout_ms)||s.timeout_ms<=0))bad("超时参数无效");
  if("click_count" in s&&(!Number.isInteger(s.click_count)||s.click_count<1||s.click_count>3))bad("点击次数无效");
  if("button" in s&&!["left","middle","right"].includes(s.button))bad("鼠标按键无效");
  if("repeat" in s&&(!Number.isInteger(s.repeat)||s.repeat<1||s.repeat>50))bad("按键重复次数无效");
  if(s.action==="scroll"&&s.direction!=null&&!["left","right","up","down"].includes(s.direction))bad("滚动方向无效");
  if(s.action==="scroll"&&s.amount!=null&&(!Number.isFinite(s.amount)||Math.abs(s.amount)>50000))bad("滚动距离无效");
  if(s.action==="assert_url"&&!text(s.url))bad("缺少预期网址");
  if(["wait_text","assert_text"].includes(s.action)&&!text(s.text))bad("缺少预期文字");
  if(s.action==="wait_selector"&&!text(s.selector))bad("缺少选择器");
  if(s.action==="press"&&!text(s.keys)&&!(Array.isArray(s.keys)&&s.keys.length&&s.keys.every((k:unknown)=>text(k))))bad("按键无效");
  if(s.action==="type"&&typeof s.text!=="string")bad("缺少输入文字");
  if(["click","wait_click","hover"].includes(s.action)&&!Object.values(target(s)).some(Boolean)&&!s.point&&!s.frame)bad("缺少可核对的目标");
  if(s.action==="wait"&&!Object.values(target(s)).some(Boolean)&&!Number.isFinite(s.ms))bad("缺少等待条件或时长");
  if(s.action==="fill"){
    const fields=Array.isArray(s.fields)?s.fields:[s];
    if(!fields.length||fields.length>25||fields.some((f:Data)=>!f||(!text(f.ref)&&!text(f.selector)&&!text(f.text))||!("value" in f)))bad("表单字段无效");
  }
  if(s.point&&(!Number.isFinite(s.point.x)||!Number.isFinite(s.point.y)||i>0))bad("坐标仅可用于首步，请改用引用或选择器");
}
function ensureSettle(result:Data){
  if(result.success===false||result.ok===false||result.dispatched===false||result.error)throw Error("宿主未完成本次操作");
  if(result.value_mismatch)throw Error("输入值核对失败，请重新观察");
  const st=result.settle??{};
  if(st.new_dialog||result.events?.some((e:Data)=>e.type==="dialog"||e.kind==="dialog"))throw Error("出现新对话框，请核对后继续");
  if(st.net_errors?.length||st.notices?.some((n:Data)=>n.level==="error"))throw Error("页面报告错误，请核对操作结果");
}
export async function hostBatch(a:Data,port:Bound){
  const steps=a.steps??a.actions;
  if(!Array.isArray(steps)||!steps.length||steps.length>20)throw Error("浏览器批处理需提供 1 至 20 步");
  steps.forEach(validate);
  const logs:Data[]=[];
  const deadline=Date.now()+Math.min(60000,Math.max(1000,Number(a.timeout_ms)||45000));
  const verify=()=>{port.verify();if(Date.now()>=deadline)throw Error("批处理已超时，余下动作已取消");};
  let stopped="",attempted=0;
  for(const [i,s] of steps.entries()){
    const op=s.action,started=performance.now();
    const wait=Math.min(duration(s.timeout_ms),Math.max(1,deadline-Date.now()));
    const mid=i+1<steps.length;
    const opts={expected_tab:port.tab,expected_nav_seq:port.nav,settle_ms:mid?95:250,batch_mid:mid,
      on_dialog:"dismiss",label:"批处理 "+(i+1)+" / "+steps.length,deadline};
    try{
      verify();attempted=i+1;
      let result:Data={};
      if(op==="assert_url"){
        if(port.url()!==s.url)throw Error("当前网址与预期不符");
      }else if(op==="wait"&&Number.isFinite(s.ms)){
        if(Date.now()+s.ms>=deadline)throw Error("等待时间超出剩余预算");
        for(let remaining=s.ms;remaining>0;remaining-=100){
          await port.sleep(Math.min(100,remaining));verify();
        }
      }else if(["wait","wait_text","wait_selector","assert_text"].includes(op)){
        const query=op==="wait_selector"?{selector:s.selector}:op==="wait"?target(s):{text:s.text};
        const state=await port.kit(op==="assert_text"?"check":"wait",{...query,gone:s.gone===true,timeout_ms:wait},wait+1200);
        if(!state?.met)throw Error(op==="assert_text"?"页面文字与预期不符":"等待页面条件超时");
      }else if(["click","hover","wait_click"].includes(op)){
        let query:Data=target(s);
        if(op==="wait_click"){
          const hit=await port.kit("wait_and_click",{...query,timeout_ms:wait},wait+1200);
          if(!hit?.met||!hit.ref)throw Error("等待可点击目标超时");
          query={ref:hit.ref};
        }
        verify();
        result=await port.input("mouse",{...opts,action:op==="hover"?"move":"click",target:s.point??query,
          count:s.click_count??1,button:s.button??"left",modifiers:s.modifiers,frame:s.frame});
      }else if(op==="type"){
        result=await port.input("text",{...opts,target:target(s),text:s.text,clear:s.clear??s.clear_before??true,
          submit:!!(s.submit||s.press_enter),blur:!!s.blur,key_events:s.key_events===true,frame:s.frame});
      }else if(op==="fill"){
        const fields=Array.isArray(s.fields)?s.fields:[s];
        for(const field of fields){
          verify();
          const match=await port.kit("resolve",{ref:field.ref,selector:field.selector,text:field.text});
          if(!match?.ref||match.disabled||match.offscreen||match.covered_by||match.matches>1)throw Error("表单目标不可用或不唯一");
          verify();
          const updated=await port.kit("fill",{ref:match.ref,value:field.value,blur:field.blur??s.blur??false});
          if(!updated||updated.value_mismatch||updated.ok===false)throw Error("表单值核对失败");
        }
      }else if(op==="press"){
        result=await port.input("keys",{...opts,target:target(s),keys:Array.isArray(s.keys)?s.keys:s.keys.split(/\s+/).filter(Boolean),repeat:s.repeat});
      }else if(op==="scroll"){
        const query=target(s);
        if(s.to||Object.values(query).some(Boolean)&&!s.direction){
          await port.kit("scrollTo",{...query,to:s.to});
        }else{
          const pos=await port.kit("scrollPos",{});
          const raw=Number(s.amount??.8),px=Math.abs(raw)<=10?raw*560:raw;
          if(!Number.isFinite(px)||Math.abs(px)>50000)throw Error("滚动范围无效");
          verify();
          result=await port.input("mouse",{...opts,action:"wheel",x:pos.cx,y:pos.cy,
            dx:s.direction==="left"?-px:s.direction==="right"?px:0,
            dy:s.direction==="up"?-px:!s.direction||s.direction==="down"?px:0});
        }
      }
      ensureSettle(result);
      verify();
      logs.push({action:op,index:i+1,elapsed_ms:Math.round(performance.now()-started)});
    }catch(err){stopped=String(err instanceof Error?err.message:err).slice(0,500);break;}
  }
  let observation:Data={};
  try{
    port.verify();
    observation=await port.observe(!!stopped||!!a.screenshot||a.then==="screenshot",a.then!=="snapshot");
  }catch(e){observation={observation_error:e instanceof Error?e.message:"读取现场失败"};}
  return {...observation,completed_steps:logs.length,total_steps:steps.length,attempted_steps:attempted,
    stopped_reason:stopped,logs,success:!stopped&&logs.length===steps.length};
}
