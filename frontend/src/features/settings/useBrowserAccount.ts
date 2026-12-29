import {computed,ref,watch,onBeforeUnmount,shallowRef} from "vue";
import {ApiError,type ProviderOut} from "../../../../client/src/api/client";
import {post} from "../../../../client/src/api/client.transport";
import {readableError} from "../../core/errorMessage";
import {ta3,type Session as Ta3Session} from "../../adapters/ta3";
import {trae,type Session as TraeSession} from "../../adapters/trae";

// plan-20261217-kernel：授权等待和取消需按供应商重建，复用同一套过期、迟到响应与离开页面的处理。
export function useBrowserAccount(kind:"ta3"|"trae",p:{provider:ProviderOut;disabled:boolean;complete:(text:string)=>void}){
const remote=kind==="ta3"?ta3:trae;
const name=kind==="ta3"?"Ta+3":"TRAE";
type Session=Ta3Session|TraeSession;
const id=p.provider.id,session=shallowRef<Session>(),busy=ref(false),message=ref(""),failed=ref(false);
const nonce=ref(""),confirm=ref(false),usageBusy=ref(false);
const locked=computed(()=>p.disabled||busy.value||usageBusy.value);
const organization=computed(()=>session.value?.account&&"orgId" in session.value.account?session.value.account:undefined);
const regional=computed(()=>session.value?.account&&"region" in session.value.account?session.value.account:undefined);
const controller=new AbortController();
let epoch=0,timer=0,until=0,readBackoffs=0;
function live(n:number){return !controller.signal.aborted&&p.provider.id===id&&n===epoch;}
function begin(text=""){
  clearTimeout(timer);readBackoffs=0;busy.value=true;failed.value=false;message.value=text;
  return ++epoch;
}
function fail(text:string){busy.value=false;failed.value=true;message.value=text;}
onBeforeUnmount(()=>{
  clearTimeout(timer);controller.abort();epoch++;
  if(nonce.value)void remote.cancel(id,nonce.value).catch(()=>{});
});
const alternativeOrg=ref(false);
async function sync(after=false,alternative=false){
  if(locked.value&&!after)return;
  const n=begin("正在同步模型…");
  try{
    const data=alternative&&kind==="ta3"
      ?await post<{synced:number;models:{name:string}[]}>("/providers/"+id+"/ta3/sync?alternative_org=1",{})
      :await remote.sync(id);
    if(!live(n))return;
    if(!Number.isSafeInteger(data.synced)||data.synced<=0||data.synced!==data.models?.length)throw Error();
    alternativeOrg.value=false;
    if(kind==="ta3"){
      const refreshed=await ta3.status(id,"",controller.signal).catch(()=>undefined);
      if(!live(n))return;
      if(refreshed?.status==="logged_in"&&refreshed.account)session.value=refreshed;
    }
    message.value="已同步 "+data.synced+" 个 "+name+" 模型。";
    p.complete("已同步 "+data.synced+" 个 "+name+" 模型。");
  }catch(err){if(live(n)){
    if(kind==="ta3"){
      const status=err instanceof ApiError?err.status:undefined;
      alternativeOrg.value=status===403&&err instanceof ApiError&&!err.message.includes("资料库");
      // plan-errmsg23：透出后端真实原因（如组织不在可用列表、业务错误码或 HTTP 详情），不再统一覆盖为「没有目录权限」。
      const serverMsg=err instanceof ApiError&&err.message.trim()?readableError(err,""):"";
      const hint=serverMsg
        ?(status===403&&alternative&&serverMsg.includes("其他可用组织")?serverMsg+" 原登录信息已保留。":serverMsg)
        :status===403&&alternative?"没有找到其他可访问的组织目录，原登录信息已保留。"
        :status===409?"Ta+3 目录未更新：没有可用模型或与本机独立配置冲突。现有模型没有被清空。"
        :status===401?"Ta+3 未能续期，请重新登录当前账号。"
        :status===403?"Ta+3 拒绝了本次目录请求（HTTP 403），请核对账号与组织权限。登录信息已保留。"
        :status===429?"Ta+3 站点暂时限流，请稍后同步。"
        :status===502||status===503||status===504?`Ta+3 站点暂未返回可用模型目录（HTTP ${status}），请稍后同步。`
        :readableError(err,"未能确认 Ta+3 目录更新；不会自动重发本次同步。");
      const text=after?"登录已保存在本机。"+hint:hint;
      fail(text);
      if(after)p.complete(text);
    }else if(after)p.complete(name+" 登录已保存，"+readableError(err,"未确认目录更新，请重试。"));
    else fail(readableError(err,"同步失败，请检查站点、登录状态和重名模型。"));
  }}finally{if(live(n))busy.value=false;}
}
async function receive(n:number,v:Session,initiated:boolean){
  if(!live(n)){
    if(initiated&&v.status==="pending"&&v.login_id)void remote.cancel(id,v.login_id).catch(()=>{});
    return;
  }
  busy.value=false;
  if(kind==="ta3"&&v.status==="pending"&&!initiated&&!nonce.value){
    session.value=undefined;
    fail("此供应商已有进行中的授权。请回到发起授权的窗口，或结束后重新核对。");
    return;
  }
  if(kind==="ta3"&&v.status==="cancelled"){
    nonce.value="";session.value=undefined;
    fail("本次授权已取消。请重新核对本机登录状态。");
    return;
  }
  if(v.status==="pending"){
    if(!v.login_id||!/^[a-f0-9]{32}$/.test(v.login_id)||!Number.isSafeInteger(v.expires_in)||
      v.expires_in==null||v.expires_in<0||v.expires_in>(kind==="ta3"?90:180)||nonce.value&&nonce.value!==v.login_id)throw Error();
    if(!nonce.value)until=Date.now()+v.expires_in*1000;
    nonce.value=v.login_id;
    if(Date.now()>until+1500){
      if(kind!=="ta3"){await cancel();return;}
      nonce.value="";session.value=undefined;
      fail("授权等待已到期。若浏览器已完成授权，请先重新核对本机状态。");
      return;
    }
    message.value="请打开登录页并在浏览器中授权。返回后自动同步模型。";
    timer=window.setTimeout(()=>void status(n),1200);
    return;
  }
  const authorized=!!nonce.value&&v.status==="logged_in";
  nonce.value="";
  if(!["idle","logged_in","expired"].includes(v.status)||v.status==="logged_in"&&(!v.account?.label||!(kind==="ta3"?"orgId" in v.account&&v.account.orgId:"region" in v.account&&v.account.region)))throw Error();
  session.value=v;
  alternativeOrg.value=false;
  message.value=kind!=="ta3"?"":v.status==="idle"?"尚未登录 Ta+3。旧版用户可按 Alt 打开「数据迁移」补迁账号，或点击「网页登录」。":
    v.status==="expired"?"Ta+3 登录已过期，请点击「重新登录」。":"已核对本机 Ta+3 登录。";
  if(authorized)await sync(true);
}
async function status(n:number){
  try{await receive(n,await remote.status(id,nonce.value,controller.signal),false);}
  catch(err){if(live(n)){
    if(kind==="ta3"){
      const busyReply=err instanceof ApiError&&err.status===409&&err.message.includes("正在处理中");
      const retry=busyReply||!(err instanceof ApiError)||[408,429,503,504].includes(err.status);
      if(retry&&readBackoffs<3&&(!nonce.value||Date.now()<until+1500)){
        readBackoffs++;
        busy.value=!nonce.value;
        message.value=nonce.value?"已保留当前授权，正在重查本机结果…":"正在重查本机登录状态…";
        timer=window.setTimeout(()=>void status(n),1200*readBackoffs);
        return;
      }
      const hadAttempt=!!nonce.value;
      nonce.value="";session.value=undefined;
      // A lost callback response is not a failed or cancelled login. The
      // persisted-state endpoint is read-only and never consumes a callback.
      if(hadAttempt){
        try{
          const stored=await remote.status(id,"",controller.signal);
          if(!live(n))return;
          if(stored.status==="logged_in"){
            await receive(n,stored,false);
            if(live(n))message.value="已核对本机授权可用；本次网页登录回执未单独确认。";
            return;
          }
        }catch{if(!live(n))return;}
      }
      fail(err instanceof ApiError&&[400,401,403,404,409,422].includes(err.status)
        ?err.message
        :hadAttempt?"本次回调结果未核实。请先核对本机登录状态，不必重新授权。":"暂时无法读取本机 Ta+3 登录状态。请点击重新核对。");
      return;
    }
    if(nonce.value)void remote.cancel(id,nonce.value).catch(()=>{});
    nonce.value="";session.value=undefined;fail(readableError(err,"未确认授权结果，请重新核对登录状态。"));
  }}
}
function check(){if(!locked.value)void status(begin("正在核对登录…"));}
watch(()=>p.disabled,v=>{if(!v&&!session.value&&!nonce.value)check();},{immediate:true});
async function start(){
  if(locked.value||nonce.value)return;
  const n=begin("正在准备授权…");
  try{await receive(n,await remote.start(id),true);}
  catch(err){if(live(n))fail(readableError(err,"无法启动授权，请检查站点和本机回调端口。"));}
}
async function open(admin=false){
  if(!admin&&!nonce.value)return;
  const n=epoch;
  try{if(!await remote.open(id,admin?null:nonce.value))throw Error();}
  catch(err){if(live(n))fail(readableError(err,"无法打开浏览器，请检查桌面连接和登录状态。"));}
}
async function cancel(){
  if(!nonce.value||locked.value)return;
  const n=begin(),key=nonce.value;
  try{
    const data=await remote.cancel(id,key);
    if(!live(n))return;
    if(data.ok!==true||data.status!=="cancelled")throw Error();
    nonce.value="";busy.value=false;message.value="登录已取消。";
    if(!session.value)check();
  }catch{if(live(n)){nonce.value="";session.value=undefined;fail("取消结果未确认，请重新核对。");}}
}
async function logout(){
  confirm.value=false;
  if(locked.value)return;
  const n=begin();
  try{
    const r=await remote.logout(id);
    if(!live(n))return;
    if(!r.ok)throw Error();
    if(kind==="trae"&&(!("local_cleared" in r)||r.local_cleared!==true))throw Error();
    session.value={status:"idle"};
    p.complete(kind==="ta3"?"已清除本机 Ta+3 授权。":
      "remote_revoked" in r&&r.remote_revoked===true?"已清除本机授权并确认远端撤销。":"本机授权已清除，远端撤销未确认，请到 TRAE 核对。");
  }catch{if(live(n))fail("退出未确认，请刷新后核对。");}
  finally{if(live(n))busy.value=false;}
}
  return {id,session,alternativeOrg,nonce,confirm,organization,regional,busy,locked,message,failed,usageBusy,check,sync,start,cancel,open,logout};
}
