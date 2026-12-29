<script setup lang="ts">
import {computed,nextTick,onBeforeUnmount,onMounted,ref,shallowRef} from "vue";
import {NModal} from "naive-ui";
import {names,type AccountProvider,type Source} from "../../../../client/src/components/collaboration/model";
import {GLYPHS} from "../../../../client/src/components/iconkit/glyphs";
import {accountApi,type Account} from "../../adapters/collabAccounts";
import {readableError} from "../../core/errorMessage";
import type {QuotaList,QuotaCard} from "../../room-roles/Quotas";
import Glyph from "../../design/atoms/Glyph.vue";
import CollabAvatar from "./CollabAvatar.vue";
import AccountDirectory from "./AccountDirectory.vue";
import {AccountLogin} from "../../native-desk/accountLogin";
import {age,buckets,creditText,quotaFeedback,quotaStale,updatedAt} from "./quotaPresentation";
import "./quotaCards.css";

const p=defineProps<{isolated:boolean;codexAccounts:boolean;antigravityAccounts?:boolean;symbol:QuotaList["symbol"];sources?:Source[]}>();
const providers:AccountProvider[]=["codex","antigravity"];
type Operation="rename"|"activate"|"remove"|"refresh";
const accounts=shallowRef<Account[]>([]),loginProvider=ref<AccountProvider>("codex");
const error=ref(""),notice=ref(""),loading=ref(false),login=ref(false),listReady=ref(false);
const editing=ref<number>(),draft=ref(""),now=ref(Date.now());
const busy=ref(new Map<number,Operation>()),groups=ref(new Set<AccountProvider>());
// plan-core4-1228：备注、移除和切换失败必须重做原操作，不能把重试指向读取额度。
const actionErrors=ref(new Map<number,{op:Operation;text:string}>());
const failures=ref(new Map<number,string>()),warnings=ref(new Map<AccountProvider,string>());
const versions=new Map<number,number>();
const next=(id:number)=>{const v=(versions.get(id)??0)+1;versions.set(id,v);return v;};
let disposed=false,ticker=0,loadId=0,renameTimer=0;
const canAdd=(v:AccountProvider)=>!p.isolated||(v==="codex"?p.codexAccounts:p.antigravityAccounts===true);
const canRefresh=(row:Account)=>row.quota_supported!==false&&(row.refreshable??(!p.isolated||row.desktop_managed===true));
const canSwitch=(row:Account)=>!row.local_cli&&(row.switchable??(!p.isolated||row.desktop_managed===true));
const valid=(list:Account[])=>Array.isArray(list)&&list.every(a=>Number.isSafeInteger(a?.id)&&a.id>0&&providers.includes(a.provider))&&new Set(list.map(a=>a.id)).size===list.length;
const confirmation=shallowRef<{item:Account;op:"remove"|"activate"}>();
function confirm(){
  const current=confirmation.value;confirmation.value=undefined;
  if(current)void change(current.item,current.op,true);
}
function clearRenameError(){
  const id=editing.value;
  if(id!=null&&actionErrors.value.get(id)?.op==="rename")actionErrors.value.delete(id);
}
function cancel(){window.clearTimeout(renameTimer);clearRenameError();editing.value=undefined;draft.value="";}
function edit(value:string){
  clearRenameError();draft.value=value;
  window.clearTimeout(renameTimer);
  renameTimer=window.setTimeout(()=>{const row=accounts.value.find(r=>r.id===editing.value);if(row&&value.trim())void change(row,"rename");},300);
}
async function read(silent=false){
  const id=++loadId;
  const prior=new Map(versions);
  loading.value=true;error.value="";
  try{
    const list=await accountApi.list(false);
    if(disposed||id!==loadId)return;
    if(!valid(list))throw Error("账号列表回执不完整");
    const pending=(key:number)=>busy.value.has(key)||versions.get(key)!==prior.get(key);
    accounts.value=[...list.filter(a=>!pending(a.id)),...accounts.value.filter(a=>pending(a.id))];
    listReady.value=true;
    now.value=Date.now();
    if(silent)for(const kind of providers){
      if(list.some(a=>a.provider===kind&&canRefresh(a)&&(!updatedAt(a)||now.value-updatedAt(a)>=60000||a.quota_stale)))void refresh(kind,true);
    }
  }catch(err){if(!disposed&&id===loadId)error.value=readableError(err,"未能读取协作账号，当前保留上次记录。");}
  finally{if(id===loadId)loading.value=false;}
}
function replace(row:Account){
  const at=accounts.value.findIndex(a=>a.id===row.id);
  const list=[...accounts.value];
  if(at===-1)list.push(row);else list[at]=row;
  accounts.value=list;
}
// plan-core4-1228：分组回执只能更新本组自发起时起未被编辑的账号，保留其他来源和单卡的更新。
async function refresh(kind:AccountProvider,silent=false){
  if(disposed||groups.value.has(kind))return;
  const before=new Map(versions);
  const targets=accounts.value.filter(a=>a.provider===kind&&canRefresh(a)&&!busy.value.has(a.id)&&
    (!silent||!updatedAt(a)||Date.now()-updatedAt(a)>=60000||a.quota_stale));
  groups.value.add(kind);warnings.value.delete(kind);
  for(const row of targets)busy.value.set(row.id,"refresh");
  try{
    const result=p.isolated?await accountApi.refreshProvider(kind,silent):await accountApi.list(true);
    if(disposed)return;
    const list=Array.isArray(result)?result.filter(row=>row.provider===kind):result.accounts;
    if(!valid(list)||list.some(row=>row.provider!==kind))throw Error("未能核对额度来源");
    const failed=Array.isArray(result)?[]:result.failed;
    const seen=new Set(targets.map(a=>a.id));
    const warningsHere=failed.filter(e=>!e.id||!list.some(r=>r.id===e.id)).map(e=>e.error);
    const fresh=Array.isArray(result)?[]:result.refreshed;
    for(const row of list){
      if(before.get(row.id)!==versions.get(row.id)||(!seen.has(row.id)&&!fresh.includes(row.id)))continue;
      const fail=failed.find(e=>e.id===row.id);
      if(fail)failures.value.set(row.id,fail.error);
      else if(!Array.isArray(result)&&!fresh.includes(row.id)&&row.freshness!=="fresh")failures.value.set(row.id,"未收到新额度，请重试。");
      else failures.value.delete(row.id);
      replace(row);next(row.id);
    }
    if(warningsHere.length)warnings.value.set(kind,warningsHere.join(" · "));
    else if(!silent&&!list.length)warnings.value.set(kind,"未找到可刷新的账号，请确认已登录。");
    now.value=Date.now();
  }catch(e){if(!disposed)warnings.value.set(kind,readableError(e,"本组刷新未完成，仍显示上一次记录。"));}
  finally{
    groups.value.delete(kind);
    for(const a of targets)if(busy.value.get(a.id)==="refresh")busy.value.delete(a.id);
  }
}
async function change(item:Account,op:Operation,confirmed=false){
  const id=item.id;
  if(disposed||busy.value.has(id)||!accounts.value.includes(item))return;
  if(op==="refresh"&&!canRefresh(item))return;
  if(op==="remove"||op==="activate"){
    if(item.is_active||!canSwitch(item))return;
    if(!confirmed){confirmation.value={item,op};return;}
  }
  const label=draft.value.trim();
  if(op==="rename"&&(editing.value!==id||!label))return;
  if(op==="rename"&&label===item.label){if(confirmed)cancel();return;}
  const version=next(id);
  busy.value.set(id,op);notice.value="";
  if(op==="refresh")failures.value.delete(id);
  else actionErrors.value.delete(id);
  try{
    if(op==="remove"){
      if(await accountApi.remove(id)!==true)throw Error("移除账号未确认");
      failures.value.delete(id);
      accounts.value=accounts.value.filter(a=>a.id!==id);
    }else{
      const value=await (op==="rename"?accountApi.rename(id,label):accountApi.update(id,op));
      if(disposed||version!==versions.get(id))return;
      if(value.id!==id||value.provider!==item.provider)throw Error("账号信息已变化，请重新打开账号列表。");
      if(op==="rename"&&value.label!==label)throw Error("返回的备注与输入不一致，请再次点击“完成”。");
      if(op==="activate"&&!value.is_active)throw Error("未能确认当前使用的账号。");
      if(op==="refresh"&&(value.quota_stale||value.status==="unknown"||!updatedAt(value)))throw Error(value.error||"未收到新额度。");
      if(op==="activate")for(const row of accounts.value.filter(a=>a.provider===item.provider&&a.is_active&&a.id!==id)){
        next(row.id);replace({...row,is_active:false});
      }
      if(op==="activate"||op==="refresh")failures.value.delete(id);
      replace(value);
      if(op==="rename"&&confirmed&&draft.value.trim()===label)cancel();
    }
    now.value=Date.now();
    notice.value={rename:"备注已保存。",activate:"已切换账号。",remove:"已移除账号。",refresh:"额度已更新。"}[op];
  }catch(e){
    if(disposed||version!==versions.get(id))return;
    if(op==="refresh")failures.value.set(id,readableError(e,"额度未更新，请重试。"));
    else if(op!=="rename"||editing.value===id&&draft.value.trim()===label){
      const action={rename:"备注未保存",activate:"切换账号失败",remove:"移除账号失败"}[op];
      actionErrors.value.set(id,{op,text:action+"，"+readableError(e,"请稍后重试。")});
    }
  }
  finally{
    busy.value.delete(id);
    if(op==="rename"&&editing.value===id&&draft.value.trim()!==label)edit(draft.value);
  }
}
onMounted(()=>{
  void read(true);
  ticker=window.setInterval(()=>{now.value=Date.now();},60000);
});
onBeforeUnmount(()=>{window.clearInterval(ticker);window.clearTimeout(renameTimer);disposed=true;});
function card(row:Account):QuotaCard{
  const id=row.id,op=busy.value.get(id),switchable=canSwitch(row),refreshable=canRefresh(row);
  const feedback=quotaFeedback(row,refreshable,failures.value.get(id));
  const showTime=!!updatedAt(row);
  return {
    id,label:row.label||row.email||names[row.provider],active:row.is_active&&!row.local_cli,plan:row.plan_type||"",
    caption:row.email&&row.email!==row.label?row.email:"",...feedback,actionError:actionErrors.value.get(id)?.text,
    updated:showTime?age(row,now.value):"",localCli:row.local_cli,refreshable,snapshotOnly:!switchable&&!refreshable,
    stale:!refreshable?"":(feedback.error||quotaStale(row,now.value))&&row.buckets?.length?"上次快照":"",
    credits:creditText(row),ordinary:row.ordinary_allowed==null?"":row.ordinary_allowed?"常规用量可用":"常规用量受限",
    refreshing:op==="refresh",busy:!!op,editing:editing.value===id,quotaSupported:row.quota_supported!==false,
    buckets:()=>buckets(row,now.value),rename:()=>{if(!op){actionErrors.value.delete(id);editing.value=id;draft.value=row.label;}},
    save:()=>void change(row,"rename",true),refresh:()=>void change(row,"refresh"),
    remove:row.is_active||!switchable?undefined:()=>void change(row,"remove"),
    activate:row.is_active||!switchable?undefined:()=>void change(row,"activate"),
  };
}
const sections=computed(()=>providers.map(kind=>{
  const src=p.sources?.find(s=>s.agent===kind) as Source&{version?:string}|undefined;
  const rows=accounts.value.filter(a=>a.provider===kind).map(card);
  const view:QuotaList={symbol:p.symbol,name:names[kind],busy:false,draft:draft.value,edit,cancel,rows};
  return {id:kind,view,enabled:canAdd(kind),refreshable:rows.some(a=>a.refreshable)||kind==="antigravity"&&src?.installed,
    state:src?.version||((src?.models?.length??0)>0?"已接入":src?.installed?"已检测到":"未就绪")};
}));
const trigger=shallowRef<HTMLElement>();
function openLogin(v:AccountProvider,e:MouseEvent){
  if(!canAdd(v))return;
  loginProvider.value=v;trigger.value=e.currentTarget as HTMLElement;login.value=true;
}
async function finish(reload:boolean){
  login.value=false;
  if(reload)await read(true);
  await nextTick();
  if(!disposed&&trigger.value?.isConnected&&document.activeElement===document.body)trigger.value.focus({preventScroll:true});
}
</script>
<template>
  <div class="co-acct-wrap wb-acct-v2" aria-label="协作账号">
    <div class="co-acct-head">
      <small id="desk-accounts-note">桌面托管账号可切换。本机 agy 跟随终端登录，只能刷新额度。</small>
      <small v-if="notice" role="status">{{notice}}</small>
    </div>
    <div v-if="error" role="alert">{{error}} <button class="btn btn-outline btn-sm" :disabled="loading" @click="read()">重新读取</button></div>
    <section v-for="sec in sections" :key="sec.id" class="co-quota-section" :aria-label="sec.view.name+' 账号与额度'">
      <header>
        <div class="co2-row"><CollabAvatar :agent="sec.id" :size="24"/><h2>{{sec.view.name}}</h2><small>{{sec.state}}</small></div>
        <div class="co2-row">
          <button v-if="sec.enabled" class="btn btn-ghost btn-sm" @click="openLogin(sec.id,$event)"><Glyph :path="GLYPHS.plus" :size="14"/>登录新账号</button>
          <button class="btn btn-outline btn-sm" :disabled="groups.has(sec.id)||!sec.refreshable||loading" :aria-busy="groups.has(sec.id)" @click="refresh(sec.id)">
            <Glyph :path="GLYPHS.reload" :class="{'co-spin':groups.has(sec.id)}" :size="14"/>刷新本组额度
          </button>
        </div>
      </header>
      <div v-if="warnings.get(sec.id)" role="alert">{{warnings.get(sec.id)}}</div>
      <AccountDirectory v-if="sec.view.rows.length" :view="sec.view"/>
      <p v-else class="co-acct-empty" role="status">{{loading?'正在读取账号与额度…':listReady?'暂无已登记的 '+sec.view.name+' 账号。':'暂时无法读取账号信息。'}}</p>
    </section>
    <AccountLogin v-if="canAdd(loginProvider)&&login" :provider="loginProvider" :isolated="isolated" @finish="finish"/>
    <NModal :show="!!confirmation" preset="dialog" :type="confirmation?.op==='remove'?'error':'warning'" :title="confirmation?.op==='remove'?'移除账号？':'切换账号？'"
      negative-text="取消" :positive-text="confirmation?.op==='remove'?'确认移除':'确认切换'"
      @positive-click="confirm" @update:show="v=>{if(!v)confirmation=undefined}">
      <template v-if="confirmation?.op==='remove'">从本机移除「{{confirmation.item.label}}」后，独立登录资料也会被删除。</template>
      <template v-else>改用「{{confirmation?.item.label}}」进行后续协作？</template>
    </NModal>
  </div>
</template>
