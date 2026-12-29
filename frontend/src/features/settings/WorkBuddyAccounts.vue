<script lang="ts">
type Phase="idle"|"handoff_pending"|"waiting"|"unconfirmed"|"error";
type RememberedAttempt={nonce:string;until:number;phase:"handoff_pending"|"waiting"|"unconfirmed"};
// 仅在进程内存中按供应商暂存非敏感的登录编号，组件短暂卸载或切换标签后可先走只读 reconcile=1 核对收据。
const pendingAttempts=new Map<number,RememberedAttempt>();
const POLL_INTERVAL_MS=2100;
const MAX_POLL_ATTEMPTS=145;
</script>
<script setup lang="ts">
import {computed,ref,onBeforeUnmount,watch} from "vue";
import {NButton,NModal} from "naive-ui";
import {ApiError,workbuddy as api,checkId,type Login,type Account} from "../../adapters/workbuddy";
import {readableError} from "../../core/errorMessage";
import ProviderAccountCard from "./ProviderAccountCard.vue";
import GeneralChoice from "./GeneralChoice.vue";

const p=defineProps<{
  id:number;
  authStatus?:string|null;
  strategy?:string|null;
  disabled:boolean;
  complete:(text:string)=>void;
  syncStatus?:(providerId:number)=>void;
}>();
const emit=defineEmits<{strategy:[value:string]}>();
// plan-auth23-2 暂停使用与本机没有账号分别显示，批量操作不包含不可用账号。
const stateLabel=(row:Account)=>({
  ok:"已登录",cooldown:"暂时冷却",disabled:"已停用",unlinked:"凭据关联异常",
  locked:"无法读取本机凭据",needs_reauth:"需要重新授权",unavailable:"暂不可用"
})[row.state??"ok"];
const available=(row:Account)=>!row.state||row.state==="ok";
const usable=computed(()=>rows.value.filter(available));
const needsLogin=computed(()=>rows.value.some(row=>row.state==="needs_reauth"));
const totalCredits=computed(()=>{
  const vals=usable.value.map(r=>balances.value.get(r.credential_id)).filter((v):v is number=>v!=null&&Number.isFinite(v)&&v>=0);
  if(usable.value.some(r=>balances.value.get(r.credential_id)===-1))return -1;
  return vals.length?vals.reduce((a,b)=>a+b,0):null;
});
async function checkinAll(){
  if(locked.value||!usable.value.length)return;
  const n=begin("正在为全部账号签到…");
  let claimed=0,already=0,failedCount=0,lastErr="";
  try{
    for(const row of usable.value){
      if(!current(n))return;
      try{
        const res=await api.claim(id,row.credential_id);
        const item=res.results[0] as ({status?:string;error?:string;message?:string;credits?:number|null}|undefined);
        if(item?.status==="claimed")claimed++;
        else if(item?.status==="already_claimed")already++;
        else{
          failedCount++;
          if(!lastErr)lastErr=String(item?.error||item?.message||"").trim();
        }
        if(typeof item?.credits==="number"&&Number.isFinite(item.credits))balances.value.set(row.credential_id,item.credits);
        else balances.value.delete(row.credential_id);
      }catch(err){
        failedCount++;
        if(!lastErr)lastErr=readableError(err,"");
      }
    }
    if(current(n)){
      const suffix=failedCount&&lastErr?`（${lastErr}）`:"";
      message.value=`签到完成：成功 ${claimed} 个，已签 ${already} 个${failedCount?`，失败 ${failedCount} 个${suffix}`:""}。`;
      failed.value=failedCount>0&&claimed===0&&already===0;
    }
  }finally{if(current(n))task.value="";}
}
const id=p.id,rows=ref<NonNullable<Login["accounts"]>>([]),nonce=ref(""),task=ref("");
const phase=ref<Phase>("idle");
const confirm=ref<{id:number;label:string;claim:boolean}>(),balances=ref(new Map<number,number>());
const message=ref(""),failed=ref(false),ready=ref(false);
const locked=computed(()=>p.disabled||!!task.value);
let epoch=0,timer=0,until=0,polls=0,disposed=false;
const controller=new AbortController();
function current(n:number){return !disposed&&id===p.id&&epoch===n;}
function begin(name:string){
  clearTimeout(timer);failed.value=false;message.value="";task.value=name;
  return ++epoch;
}
function fail(text:string,nextPhase:Phase="error"){
  task.value="";message.value=text;failed.value=true;phase.value=nextPhase;
}
function remember(value:string,deadline:number,state:"handoff_pending"|"waiting"|"unconfirmed"){
  pendingAttempts.set(id,{nonce:value,until:deadline,phase:state});
}
function clearAttempt(){
  nonce.value="";until=0;polls=0;pendingAttempts.delete(id);
}
onBeforeUnmount(()=>{
  // 不在短暂卸载时无条件发送 cancel：服务端 PollTicket 与 120s 收据需保留供返回后只读 reconcile=1 恢复。
  disposed=true;epoch++;clearTimeout(timer);controller.abort();
});
function accept(v:Login){
  if(!v.accounts||!["idle","logged_in"].includes(v.status)||!!v.accounts.length!==(v.status==="logged_in")||
    v.accounts.some(a=>!Number.isSafeInteger(a.credential_id)||a.credential_id<=0||!a.label)||
    new Set(v.accounts.map(a=>a.credential_id)).size!==v.accounts.length)throw Error("invalid_accounts");
  rows.value=v.accounts;ready.value=true;
  for(const key of balances.value.keys()){
    if(!v.accounts.some(row=>row.credential_id===key&&available(row)))balances.value.delete(key);
  }
}
function confirmCommitted(v:Login,expectedNonce:string){
  if(v.provider!=="workbuddy"||v.provider_id!==id||v.login_id!==expectedNonce||
    v.completion!=="committed"||v.status!=="logged_in")throw Error("unmatched_receipt");
  accept(v);
  const key=v.credential_id;
  if(!key||!rows.value.some(a=>a.credential_id===key))throw Error("missing_credential");
  return key;
}
function syncParentBadge(status:string){
  if(p.authStatus===undefined)return;
  if((p.authStatus==="logged_in")!==(status==="logged_in"))p.syncStatus?.(id);
}
function schedulePoll(n:number){
  if(!current(n)||phase.value!=="waiting"||!nonce.value)return;
  if(polls>=MAX_POLL_ATTEMPTS||Date.now()>=until){
    void reconcileAttempt(n,nonce.value,"等待授权已超时，正在核对本机是否已保存…",false,"timeout");
    return;
  }
  timer=window.setTimeout(()=>void poll(n),POLL_INTERVAL_MS);
}
function holdPending(v:Login,nextPhase:"handoff_pending"|"waiting"|"unconfirmed",notice:string){
  if(!checkId(v.login_id)||!Number.isSafeInteger(v.expires_in)||!v.expires_in||v.expires_in<1||v.expires_in>300){
    throw Error("invalid_pending");
  }
  nonce.value=v.login_id;
  until=Date.now()+v.expires_in*1000;
  polls=0;
  phase.value=nextPhase;
  remember(v.login_id,until,nextPhase);
  task.value="";failed.value=false;message.value=notice;
  return v.login_id;
}
async function finishCommitted(n:number,key:number){
  clearAttempt();
  phase.value="idle";
  p.syncStatus?.(id);
  await sync(key,true,n);
}
async function reconcileAttempt(
  n:number,
  targetNonce:string,
  label:string,
  fromMount:boolean,
  origin:"poll"|"timeout"|"manual"|"cancel"|"error"="manual",
  originStatus?:number,
  resumeExisting=false,
){
  task.value=label;failed.value=false;
  try{
    const result=await api.reconcile(id,targetNonce,controller.signal);
    if(!current(n))return true;
    if(result.status==="pending"&&result.login_id===targetNonce){
      // "Check" only reads the receipt. It must not stop an already-running
      // authorized poll, start a second login, or restart the original budget.
      const remoteSeconds=result.expires_in;
      if(resumeExisting&&until>Date.now()&&polls<MAX_POLL_ATTEMPTS&&
        Number.isSafeInteger(remoteSeconds)&&remoteSeconds!=null&&remoteSeconds>0&&remoteSeconds<=300){
        until=Math.min(until,Date.now()+remoteSeconds*1000);
        phase.value="waiting";task.value="";failed.value=false;
        message.value="授权还未完成，仍在等待同一次浏览器授权。";
        remember(targetNonce,until,"waiting");
        schedulePoll(n);
        return true;
      }
      const remaining=Number.isSafeInteger(result.expires_in)&&result.expires_in?result.expires_in:Math.max(1,Math.ceil((until-Date.now())/1000));
      const expires=Math.min(300,Math.max(1,remaining));
      const keepPaused=origin==="timeout"||phase.value==="unconfirmed"||resumeExisting;
      const priorUntil=until,priorPolls=polls;
      holdPending({...result,expires_in:expires},keepPaused?"unconfirmed":"handoff_pending",
        origin==="timeout"?
          "授权等待已达上限，登录请求仍未完成；可继续点击「核对授权结果」或取消。":
          fromMount?
            "检测到待完成的登录请求。请打开登录页完成授权，或点击「核对授权结果」查看状态。":
            "本机尚未收到授权完成回执；请在浏览器完成授权，再核对或继续等待。");
      if(keepPaused){
        until=priorUntil?Math.min(priorUntil,until):until;
        polls=priorPolls;
        remember(targetNonce,until,"unconfirmed");
      }
      return true;
    }
    const key=confirmCommitted(result,targetNonce);
    await finishCommitted(n,key);
    return true;
  }catch(error){
    if(!current(n))return true;
    const status=error instanceof ApiError?error.status:undefined;
    if(status===409){
      // 服务端 409 表示既无有效 active 尝试，也无 120s 内匹配收据（或账号快照已变化）。
      clearAttempt();
      if(fromMount)return false;
      ready.value=false;
      const detail=readableError(error,"");
      const hint=originStatus===502?
        `未取得可核对的授权回执（上游异常${detail?`：${detail}`:""}，本次登录编号已失效），请点击「重新核对」确认账号列表后再重试。`:
        origin==="timeout"?
          `授权已过期或未在本机提交${detail?`（${detail}）`:""}，请点击「重新核对」确认账号列表。`:
          `本次登录编号已失效或已超出 120 秒核对窗口${detail?`（${detail}）`:""}，请点击「重新核对」确认本机账号列表。`;
      fail(hint,"error");
      return true;
    }
    nonce.value=targetNonce;
    if(!until)until=Date.now()+120_000;
    remember(targetNonce,until,"unconfirmed");
    ready.value=false;
    fail(readableError(error,"授权结果暂未确认（核对服务暂不可用），请稍后点击「核对授权结果」，不要重复授权。"),"unconfirmed");
    return true;
  }
}
async function poll(n:number){
  if(!current(n)||phase.value!=="waiting"||!nonce.value)return;
  if(polls>=MAX_POLL_ATTEMPTS||Date.now()>=until){
    await reconcileAttempt(n,nonce.value,"等待授权已超时，正在核对本机是否已保存…",false,"timeout");
    return;
  }
  const activeNonce=nonce.value;
  polls++;
  try{
    const result=await api.status(id,activeNonce,controller.signal,"poll");
    if(!current(n))return;
    if(result.status==="pending"&&result.login_id===activeNonce){schedulePoll(n);return;}
    if(result.status==="cancelled"){
      clearAttempt();phase.value="idle";task.value="";failed.value=false;message.value="登录已取消。";
      return;
    }
    const key=confirmCommitted(result,activeNonce);
    await finishCommitted(n,key);
  }catch(error){
    if(!current(n)||controller.signal.aborted)return;
    const status=error instanceof ApiError?error.status:undefined;
    if(status===401||status===403||status===429){
      // 明确被拒或限流：停止自动轮询，保留编号供用户手动只读核对或取消。
      phase.value="unconfirmed";
      remember(activeNonce,until||Date.now()+120_000,"unconfirmed");
      fail(status===429?
        "状态检查过于频繁，已暂停自动检查；请稍后点击「核对授权结果」。":
        `授权检查被拒绝（HTTP ${status}），已暂停自动检查；请点击「核对授权结果」或取消。`,"unconfirmed");
      return;
    }
    // 任意 409/502/5xx/断网/异常报文均先走只读 reconcile=1 核对本地是否已真实提交。
    phase.value="unconfirmed";
    remember(activeNonce,until||Date.now()+120_000,"unconfirmed");
    await reconcileAttempt(n,activeNonce,"状态答复中断，正在核对是否已在本机保存…",false,"poll",status);
  }
}
async function handoff(n:number,targetNonce:string){
  task.value="正在打开授权页…";failed.value=false;
  let opened=false;
  try{opened=await api.open(id,targetNonce);}catch{opened=false;}
  if(!current(n))return;
  if(!opened){
    phase.value="handoff_pending";
    remember(targetNonce,until,"handoff_pending");
    fail("未能自动打开授权页，请点击「打开登录页」手动打开；完成授权后再等待或核对结果。","handoff_pending");
    return;
  }
  phase.value="waiting";
  polls=0;
  remember(targetNonce,until,"waiting");
  task.value="";failed.value=false;
  message.value="已打开授权页，请在 copilot.tencent.com 完成授权，返回后将自动保存并同步模型。";
  schedulePoll(n);
}
async function load(start=false){
  if(locked.value)return;
  const n=begin(start?"正在启动登录并打开授权页…":"正在核对账号…");
  if(!start){
    const remembered=pendingAttempts.get(id);
    if(remembered){
      until=remembered.until;
      const handled=await reconcileAttempt(n,remembered.nonce,"正在核对上次授权结果…",true,"manual");
      if(handled||!current(n))return;
    }
  }
  try{
    const v=start?await api.start(id):await api.status(id,"",controller.signal,"poll");
    if(!current(n)){
      if(start&&checkId(v.login_id))void api.cancel(id,v.login_id).catch(()=>{});
      return;
    }
    if(v.status==="pending"){
      if(start){
        const created=holdPending(v,"handoff_pending","授权已就绪，正在打开登录页…");
        await handoff(n,created);
      }else{
        holdPending(v,"handoff_pending","检测到待完成的登录请求。请点击「打开登录页」继续授权，或点击「核对授权结果」。");
      }
      return;
    }
    accept(v);clearAttempt();phase.value="idle";task.value="";
    syncParentBadge(v.status);
    if(!rows.value.length){
      message.value="尚未登录 WorkBuddy。旧版用户可按 Alt 打开「数据迁移」补迁账号，或点击「登录并打开授权页」。";
      return;
    }
    const reauthRows=rows.value.filter(r=>r.state==="needs_reauth");
    if(reauthRows.length){
      message.value=`本机已保存 ${rows.value.length} 个账号，可用 ${usable.value.length} 个；需重新授权：${reauthRows.map(r=>r.label).join("、")}，请点击「重新授权或添加账号」。`;
    }else{
      message.value="本机已保存 "+rows.value.length+" 个账号，可用 "+usable.value.length+" 个。";
    }
    if(!usable.value.length)return;
    try{
      const snapshot=await api.credits(id);
      if(!current(n))return;
      for(const a of snapshot.credentials){
        if(a.credential_id&&a.credits!=null&&Number.isFinite(a.credits))balances.value.set(a.credential_id,a.credits);
      }
    }catch{
      if(current(n))message.value="账号已读取，积分暂未刷新。";
    }
  }catch(error){
    if(!current(n))return;
    const status=error instanceof ApiError?error.status:undefined;
    if(start){
      if(status===409)fail(readableError(error,"当前已有进行中的登录或请求，请点击「重新核对」确认状态。"),"error");
      else if(status===403)fail(readableError(error,"当前工作区不允许登录 WorkBuddy，请检查本机密钥保管库。"),"error");
      else fail(readableError(error,"未能确认登录是否已启动，请先点击「重新核对」确认账号状态。"),"error");
    }else{
      ready.value=false;
      fail(readableError(error,"未能读取本机账号，请重试。"),"error");
    }
  }
}
watch(()=>p.disabled,value=>{if(!value&&!ready.value&&!nonce.value)void load();},{immediate:true});
async function open(){
  if(locked.value||!nonce.value)return;
  const n=begin("正在打开授权页…");
  await handoff(n,nonce.value);
}
async function checkPending(){
  if(locked.value||!nonce.value)return;
  const resume=phase.value==="waiting";
  const n=begin("正在核对授权结果…");
  await reconcileAttempt(n,nonce.value,"正在核对授权结果…",false,"manual",undefined,resume);
}
async function continueWaiting(){
  if(locked.value||!nonce.value||phase.value!=="unconfirmed")return;
  const n=begin("正在核对当前授权…");
  await reconcileAttempt(n,nonce.value,"正在核对当前授权…",false,"manual",undefined,true);
}
async function stop(){
  if(locked.value||!nonce.value)return;
  const targetNonce=nonce.value;
  const n=begin("正在取消…");
  try{
    const v=await api.cancel(id,targetNonce);
    if(!current(n))return;
    if(!v.ok||v.status!=="cancelled")throw Error("invalid_cancel");
    clearAttempt();phase.value="idle";task.value="";message.value="登录已取消。";
  }catch(error){
    if(!current(n))return;
    const status=error instanceof ApiError?error.status:undefined;
    if(status===409){
      await reconcileAttempt(n,targetNonce,"取消未生效，正在核对是否已完成授权…",false,"cancel",status);
      return;
    }
    phase.value="unconfirmed";
    remember(targetNonce,until||Date.now()+120_000,"unconfirmed");
    ready.value=false;
    fail("取消未确认，请先点击「核对授权结果」，避免重复授权。","unconfirmed");
  }
}
function recoveryHint(error:unknown,fallback:string){
  const status=error instanceof ApiError?error.status:0;
  const detail=readableError(error,"");
  if(detail)return detail;
  if(status===401)return "未能续期，请重新登录该账号。";
  if(status===403)return "此账号没有本次操作权限，登录信息已保留。";
  if(status===429)return "请求过于频繁，请稍后重试。";
  if(status===409)return "账号或模型配置已变化，请重新核对。";
  return fallback;
}
async function sync(key:number,after=false,parentEpoch?:number){
  if(p.disabled||(!after&&task.value))return;
  const n=parentEpoch??begin("正在同步模型…");
  if(parentEpoch!=null){task.value="正在同步模型…";failed.value=false;message.value="";}
  try{
    const v=await api.sync(id,key);
    if(!current(n))return;
    if(v.synced!==v.models?.length||!v.synced)throw Error("invalid_sync");
    p.complete("已同步 "+v.synced+" 个模型。");
  }catch(err){if(current(n)){
    const hint=recoveryHint(err,"目录暂不可用，已保留账号和现有模型，请稍后重试。");
    if(after)p.complete("登录已保存。"+hint);
    fail(hint,"error");
  }}finally{if(current(n))task.value="";}
}
async function balance(key:number){
  if(locked.value)return;
  const n=begin("正在查询积分…");
  try{
    const v=await api.credits(id,{credentialId:key,refresh:true});
    if(!current(n))return;
    const item=v.credentials[0];
    if(v.credentials.length!==1||item.credential_id!==key||item.credits==null||!Number.isFinite(item.credits)||!item.logged_in)throw Error();
    balances.value.set(key,item.credits);message.value="积分已更新。";
  }catch(err){if(current(n))fail(recoveryHint(err,"暂未取得积分，已保留登录信息。"),"error");}
  finally{if(current(n))task.value="";}
}
async function apply(){
  const item=confirm.value;
  confirm.value=undefined;
  if(!item||locked.value)return;
  const n=begin(item.claim?"正在签到…":"正在退出…");
  try{
    if(!item.claim){
      const result=await api.logout(id,item.id);
      if(!current(n))return;
      if(!result.ok)throw Error("退出回执无效");
      // plan-wbagy23：退出成功后立即移出当前列表并同步顶部徽标，无需用户再手动点右上角刷新。
      rows.value=rows.value.filter(r=>r.credential_id!==item.id);
      balances.value.delete(item.id);
      ready.value=true;
      clearAttempt();phase.value="idle";
      failed.value=false;
      message.value=rows.value.length
        ?`已退出「${item.label}」，剩余 ${rows.value.length} 个账号。`
        :"已退出所选 WorkBuddy 账号，当前无已登录账号。";
      p.syncStatus?.(id);
      p.complete("已退出所选 WorkBuddy 账号。");return;
    }
    const result=await api.claim(id,item.id);
    if(!current(n))return;
    const row=result.results[0] as ({credential_id?:number;status?:string;credit?:number|null;credits?:number|null;error?:string;message?:string}|undefined);
    if(result.results.length!==1||row?.credential_id!==item.id)throw Error("签到回执与所选账号不一致");
    if(typeof row.credits==="number"&&Number.isFinite(row.credits))balances.value.set(item.id,row.credits);
    else balances.value.delete(item.id);
    if(row.status==="claimed"){
      failed.value=false;
      message.value=Number.isFinite(row.credit)?`签到获得 ${row.credit} 积分。`:(row.message||"签到成功。");
    }else if(row.status==="already_claimed"){
      failed.value=false;
      message.value="当前账号今天已签到。";
    }else{
      fail(row.error||row.message||"签到未成功，请稍后重试。","error");
    }
  }catch(err){if(current(n))fail(readableError(err,"操作结果未确认，请先核对账号状态，避免重复操作。"),"error");}
  finally{if(current(n))task.value="";}
}
</script>
<template>
  <div class="wb-accounts" aria-label="WorkBuddy 账号" data-provider-format="workbuddy" :data-login-phase="phase">
    <ProviderAccountCard
      avatar="W"
      tone="amber"
      :title="rows.length ? `已绑定 ${rows.length} 个账号` : '尚未绑定 WorkBuddy 账号'"
      :state-text="nonce ? '等待授权…' : usable.length ? `${usable.length} 个可用` : rows.length ? '需重新授权' : '未登录'"
      :state-tone="usable.length ? 'on' : (nonce || rows.length) ? 'warn' : 'off'"
      :subtitle="(task || (message && !failed ? message : '')) || '登录资料保存在本机，支持多账号轮转、积分查询与一键签到。'"
    >
      <template #actions>
        <template v-if="nonce">
          <NButton v-if="phase==='unconfirmed'" size="small" type="primary" :disabled="locked" @click="checkPending">核对授权结果</NButton>
          <NButton v-if="phase==='unconfirmed'" size="small" :disabled="locked" @click="continueWaiting">继续等待本次授权</NButton>
          <NButton v-if="phase!=='unconfirmed'" size="small" :type="phase==='handoff_pending'?'primary':'default'" :disabled="locked" @click="open">打开登录页</NButton>
          <NButton v-if="phase!=='unconfirmed'" size="small" :disabled="locked" @click="checkPending">核对授权结果</NButton>
          <NButton size="small" quaternary :disabled="locked" @click="stop">取消登录</NButton>
        </template>
        <template v-else-if="ready">
          <NButton size="small" type="primary" :disabled="locked" @click="load(true)">{{needsLogin?"重新授权或添加":rows.length?"添加账号":"网页登录"}}</NButton>
          <NButton size="small" quaternary :disabled="locked" @click="load()">重新核对</NButton>
        </template>
        <NButton v-else size="small" :disabled="locked" @click="load()">重新核对</NButton>
      </template>
    </ProviderAccountCard>

    <p v-if="failed && message" class="wb-err" role="alert">{{ message }}</p>

    <div class="wb-credits-bar" v-if="rows.length">
      <div class="wb-credits-sum">
        <small>有效账号合计积分</small>
        <strong>{{totalCredits===-1?"不限量":totalCredits!=null?totalCredits:"--"}}</strong>
      </div>
      <GeneralChoice
        label="账号轮转策略"
        :disabled="locked"
        :current="(strategy||'sticky')==='priority'?'priority':'sticky'"
        :values="[['sticky','粘性优先'],['priority','按优先级']] as const"
        @change="v=>emit('strategy',v)"
      />
      <NButton size="small" :disabled="locked||!!nonce||!usable.length" @click="checkinAll">全部签到领积分</NButton>
    </div>

    <div v-if="rows.length" class="wb-acct-grid">
      <article v-for="row in rows" :key="row.credential_id" class="wb-acct-card" :aria-label="row.label">
        <div class="wb-acct-head">
          <strong>{{row.label}}</strong>
          <span v-if="!available(row)" class="wb-acct-badge">{{stateLabel(row)}}</span>
          <span v-if="row.credential_id===usable[usable.length-1]?.credential_id&&rows.length>1" class="wb-acct-badge is-current">当前使用</span>
          <span class="wb-acct-badge" v-if="balances.has(row.credential_id)">{{balances.get(row.credential_id)===-1?"不限量":balances.get(row.credential_id)+" 积分"}}</span>
        </div>
        <div class="wb-acct-ops">
          <NButton size="tiny" quaternary :disabled="locked||!!nonce||!available(row)" @click="sync(row.credential_id)">同步模型</NButton>
          <NButton size="tiny" quaternary :disabled="locked||!!nonce||!available(row)" @click="balance(row.credential_id)">查询积分</NButton>
          <NButton size="tiny" quaternary :disabled="locked||!!nonce||!available(row)" @click="confirm={id:row.credential_id,label:row.label,claim:true}">签到</NButton>
          <NButton size="tiny" type="error" quaternary :disabled="locked||!!nonce" @click="confirm={id:row.credential_id,label:row.label,claim:false}">退出</NButton>
        </div>
      </article>
    </div>
    <NModal :show="!!confirm" preset="dialog" style="width:min(446px,94vw)" :title="confirm?.claim?'确认签到？':'退出所选账号？'"
      :positive-text="confirm?.claim?'签到':'退出'" negative-text="取消" @positive-click="apply" @update:show="v=>{if(!v)confirm=undefined}">
      <p class="notice">{{confirm?.claim?"向 WorkBuddy 提交今天的签到请求":"清除本机登录资料，保留已同步的模型"}} · {{confirm?.label}}</p>
    </NModal>
  </div>
</template>
<style scoped>
.wb-accounts,article,.notice {line-height:1.55;min-width:0;overflow-wrap:anywhere}
.wb-accounts {display:grid;gap:12px}
.wb-err {margin:0;font-size:12px;color:var(--error);line-height:1.5}
.wb-credits-bar {display:flex;align-items:center;gap:10px;flex-wrap:wrap;padding:10px 14px;border-radius:var(--r-md);background:var(--surface,var(--bg-elevated));border:1px solid var(--border)}
.wb-credits-sum {display:flex;align-items:baseline;gap:6px;margin-right:auto}
.wb-credits-sum small {color:var(--text-3);font-size:12px}
.wb-credits-sum strong {font-size:16px;font-variant-numeric:tabular-nums;color:var(--accent)}
.wb-acct-grid {display:grid;grid-template-columns:repeat(auto-fill,minmax(min(100%,260px),1fr));gap:10px}
.wb-acct-card {padding:10px 12px;border-radius:var(--r-md);background:var(--surface,var(--bg-elevated));border:1px solid var(--border);display:grid;gap:8px;min-width:0}
.wb-acct-head {display:flex;align-items:center;gap:6px;flex-wrap:wrap}
.wb-acct-head strong {font-size:13px;font-weight:600;color:var(--text-1)}
.wb-acct-badge {padding:0 7px;border-radius:999px;font-size:11px;line-height:1.65;background:var(--bg-hover);color:var(--text-2);font-variant-numeric:tabular-nums}
.wb-acct-badge.is-current {background:color-mix(in oklab,var(--accent) 16%,transparent);color:var(--accent);font-weight:600}
.wb-acct-ops {display:flex;align-items:center;gap:4px;flex-wrap:wrap}
</style>
