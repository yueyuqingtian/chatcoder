<script setup lang="ts">
import {computed,onBeforeUnmount,ref} from "vue";
import {NButton,NModal} from "naive-ui";
import type {ProviderOut} from "../../../../client/src/api/client";
import {routes} from "../../native-desk/providerSignIn";
import ProviderAccountCard from "./ProviderAccountCard.vue";

const p=defineProps<{provider:ProviderOut;complete:(message:string)=>void;disabled:boolean;isolated:boolean}>();
const signed=computed(()=>p.provider.auth_status==="logged_in");
const confirmExit=ref(false);
const {id,api_format:format}=p.provider,api=routes[format];
const status=ref(""),origin=ref(""),busy=ref(false),pending=ref(false),failed=ref(false);
let url="",sequence=0,timer=0,deadline=0,unmounted=false;
function current(n:number){return n===sequence&&!unmounted&&p.provider.id===id&&p.provider.api_format===format;}
function reset(){
  clearTimeout(timer);pending.value=busy.value=failed.value=false;
  url=origin.value=status.value="";
}
onBeforeUnmount(()=>{unmounted=true;sequence++;reset();});
function fail(message:string){
  reset();failed.value=true;status.value=message;
}
async function syncModels(n:number,afterLogin:boolean){
  if(!current(n)||p.isolated||!api)return;
  reset();busy.value=true;status.value=afterLogin?"登录成功，正在同步模型…":"正在同步模型…";
  try{
    const reply=await api.sync(id);
    if(!current(n))return;
    const count=reply.synced??reply.total;
    if(reply.ok===false||count==null||!Number.isSafeInteger(count)||count<0)throw Error();
    reset();p.complete("模型清单已同步，共 "+count+" 项。");
  }catch{
    if(!current(n))return;
    if(afterLogin){reset();p.complete("登录成功，未能同步模型。请重试同步。");}
    else fail("未能同步模型。请核对登录状态后重试。");
  }
}
function next(n:number){
  if(!current(n))return;
  if(Date.now()>=deadline){fail("登录等待已超时，请刷新后核对状态。");return;}
  timer=window.setTimeout(()=>void check(n),1400);
}
async function check(n:number){
  if(!current(n))return;
  try{
    const result=await api.status(id);
    if(!current(n))return;
    if(["success","logged_in"].includes(result.status||"")){void syncModels(n,true);return;}
    if(result.status==="cancelled"){reset();status.value="登录已取消。";return;}
    if(result.status==="failed"||result.ok===false){fail("授权未成功，请重试。");return;}
    next(n);
  }catch{if(current(n)){status.value="暂未取得登录结果，正在重试。";next(n);}}
}
async function start(){
  if(p.isolated||!api||busy.value||pending.value||p.disabled)return;
  const n=++sequence;reset();busy.value=true;status.value="正在准备登录…";
  try{
    const result=await api.start(id);
    if(!current(n))return;
    if(result.status==="logged_in"||result.status==="success"){void syncModels(n,true);return;}
    if(result.status==="failed"||result.ok===false)throw Error();
    const dest=new URL(result.authorize_url||result.auth_url||"");
    if(dest.protocol!=="https:"||dest.username||dest.password)throw Error();
    origin.value=dest.host;url=dest.href;
    deadline=Date.now()+Math.max(30,Math.min(900,result.expires_in||300))*1000;
    busy.value=false;pending.value=true;
    status.value="请在浏览器中完成授权。";
    next(n);
  }catch(err){if(current(n))fail(err instanceof Error&&err.message.trim()?err.message.trim():"没有取得有效的登录地址。请检查供应商配置。");}
}
async function open(){
  if(p.isolated||!url||busy.value||!pending.value||Date.now()>=deadline)return;
  const n=sequence;
  try{
    const bridge=(window as Window&{chatcoderAPI?:{openExternal?:(url:string)=>Promise<unknown>}}).chatcoderAPI;
    if(bridge?.openExternal)await bridge.openExternal(url);
    else window.open(url,"_blank","noopener,noreferrer");
  }catch{if(current(n))status.value="未能打开登录页，请重试。";}
}
async function stop(leave=false){
  if(p.isolated||!api||busy.value||p.disabled)return;
  confirmExit.value=false;
  const n=++sequence;reset();busy.value=true;
  try{
    const reply=leave?await api.leave(id):await api.cancel(id);
    if(!current(n))return;
    if(!reply?.ok)throw Error();
    reset();
    if(leave)p.complete("已退出登录。");else status.value="登录已取消。";
  }catch{if(current(n))fail("操作结果未确认。请刷新后核对登录状态。");}
}
const locked=computed(()=>p.isolated||p.disabled||busy.value);
function sync(){if(!locked.value&&!pending.value)void syncModels(++sequence,false);}
</script>
<template>
  <div v-if="api" class="prov-signin" :data-provider-format="format">
    <ProviderAccountCard
      :avatar="(p.provider.name || format || 'O').slice(0, 1).toUpperCase()"
      tone="neutral"
      :title="p.provider.name || format"
      :state-text="pending ? '等待授权…' : signed ? '已连接' : '未登录'"
      :state-tone="signed ? 'on' : pending ? 'warn' : 'off'"
      :subtitle="isolated ? '本机暂不支持第三方登录和同步，可查看已登记的模型。' : (status && !failed ? status : origin || '完成账号授权后可自动同步可用模型目录。')"
    >
      <template #actions>
        <template v-if="pending">
          <NButton size="small" type="primary" :disabled="locked" @click="open">打开登录页</NButton>
          <NButton size="small" quaternary :disabled="locked" @click="stop()">取消登录</NButton>
        </template>
        <template v-else>
          <NButton size="small" :type="signed ? 'default' : 'primary'" :disabled="locked" @click="start">
            {{signed?format==="workbuddy"?"添加账号":"重新登录":format==="kiro"?"导入登录":"登录并同步"}}
          </NButton>
          <NButton v-if="signed" size="small" :disabled="locked" @click="sync">同步模型</NButton>
          <NButton v-if="signed" size="small" quaternary :disabled="locked" @click="confirmExit=true">{{format==="workbuddy"?"退出全部":"退出"}}</NButton>
        </template>
      </template>
    </ProviderAccountCard>
    <p v-if="failed && status" class="prov-signin-err" role="alert">{{status}}</p>
    <NModal v-model:show="confirmExit" preset="dialog" type="warning" title="退出供应商登录？"
      positive-text="退出" negative-text="取消" @positive-click="stop(true)">
      {{format==="workbuddy"?"将退出此供应商的所有账号。":"下次使用此供应商时需要重新登录。"}}
    </NModal>
  </div>
</template>
<style scoped>
.prov-signin { display: grid; gap: 8px; min-width: 0; line-height: 1.55; }
.prov-signin-err { margin: 0; font-size: 12px; color: var(--error); line-height: 1.5; }
</style>
