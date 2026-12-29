// plan-core4-1228：每条回执绑定当前 webview 和导航代次，聚合帧、DOM 与可选截图时不混用替换后的网页。
import {getFrame,type FrameRecord} from "../../../client/src/browserAgent/frames";
import {browserState} from "../../../client/src/store/browser.vanilla";
type Data=Record<string,any>;
type Kit=(op:string,args:Data,timeout?:number)=>Promise<any>;
type Exec=(op:string,args:Data)=>Promise<Data>;
const reason=(e:unknown)=>e instanceof Error?e.message:"请求未完成";
export function browserLease(rec:FrameRecord,sid:string,tab:string,a:Data){
  const wc=rec.wcId,nav=rec.navSeq,dom=rec.domSeq;
  const locate=()=>browserState.getState().getSessionState(sid).tabs.find(t=>t.id===tab);
  const before=locate();
  const inputTime=browserState.getState().getSessionState(sid).userActiveAt;
  const verify=()=>{
    const current=locate();
    if(!current||!before||current.owner!==before.owner||rec.sid!==sid||rec.tabId!==tab||
      rec.wcId!==wc||getFrame(sid,tab)!==rec||rec.navSeq!==nav||rec.domSeq!==dom||!rec.ready||
      (a.expected_tab&&a.expected_tab!==tab)||(a.expected_nav_seq!=null&&Number(a.expected_nav_seq)!==nav))
      throw Error("页面或标签已变化，已停止操作，请重新获取快照");
    if(a.expected_url&&current.url!==a.expected_url)throw Error("目标地址已变化，请重新确认");
    if(browserState.getState().getSessionState(sid).userActiveAt>inputTime)throw Error("用户已接管内置浏览器，后续步骤已停止");
    if(a.deadline&&Date.now()>=a.deadline)throw Error("操作已过期，未继续派发");
  };
  verify();
  return {nav,verify,tab,url:()=>locate()?.url||""};
}
export async function observePage(lease:ReturnType<typeof browserLease>,a:Data,kit:Kit,exec:Exec){
  lease.verify();
  const query={...(a.snapshot??{}),scope:lease.tab,nav_seq:lease.nav};
  const wantFrames = a.include_frames === true;
  const frames=()=>exec("frameSnapshot",{max_items:80,...a.frames}).catch(error=>({items:[],error:reason(error)}));
  const [snapshot,forced,shot]=await Promise.all([
    kit(query.snapshot_diff?"snapshot_diff":"snapshot",query,20000),
    wantFrames?frames():null,
    a.screenshot===true?exec("capture",{max_side:1280,quality:66}).catch(error=>({error:reason(error)})):null,
  ]);
  lease.verify();
  const scanned=forced??(Number(snapshot?.cross_frames)>0?await frames():null);
  lease.verify();
  return {snapshot,frames:scanned,settle:shot?{shot}:undefined};
}
export async function prepareInput(a:Data,op:string,verify:()=>void,kit:Kit,exec:Exec):Promise<Data>{
  verify();
  if(a.frame){
    const guard=a.frame;
    if(!guard.frame_id||!guard.rect||!guard.url)throw Error("跨域目标缺少身份，请重新读取快照");
    const fresh=await exec("frameSnapshot",{max_items:80});
    verify();
    const match=(fresh.items??[]).filter((v:Data)=>v.frame_id===guard.frame_id&&v.name===guard.name&&
      (!guard.frame_url||guard.frame_url===v.frame_url)&&["x","y","w","h"].every(key=>v.rect?.[key]===guard.rect[key]));
    if(match.length!==1||match[0].disabled||!Number.isFinite(match[0].x)||!Number.isFinite(match[0].y))throw Error("跨域控件已变化、重排或禁用，已阻止旧坐标派发");
    const hit=await kit("elementAt",{x:match[0].x,y:match[0].y});
    if(!hit?.frame)throw Error("跨域控件已被遮挡，请重新读取快照");
    verify();
    return {...a,ref:undefined,x:match[0].x,y:match[0].y,rect:match[0].rect,resolved_label:guard.name};
  }
  const target=a.target??(a.selector||a.text_query?{selector:a.selector,text:a.text_query}:op!=="mouse"&&a.ref?{ref:a.ref}:null);
  if(!target||(!target.ref&&!target.selector&&!target.text&&!Number.isFinite(target.x)))return a;
  const hit=await kit("resolve",target,5000);
  verify();
  if(!hit||hit.offscreen||hit.disabled||hit.matches>1)throw Error("目标不可用、已禁用或匹配不唯一，请重新定位");
  if(hit.covered_by&&!(op==="mouse"&&a.force===true&&hit.ref))throw Error("目标被其他元素遮挡，未执行操作");
  if(op==="text"||op==="keys"){
    const focused=await kit("focus",{ref:hit.ref,clear:false,click:false},5000);
    verify();
    if(!focused?.ref)throw Error("未能确认输入目标");
    const aimed=await kit("aim",{ref:focused.ref},3000);
    verify();
    return {...a,...aimed,ref:focused.ref,label:a.label,resolved_label:focused.label};
  }
  return {...a,ref:hit.point?undefined:hit.ref,rect:hit.rect,x:hit.x,y:hit.y,
    resolved_label:hit.label,action:hit.covered_by?"activate":a.action};
}
