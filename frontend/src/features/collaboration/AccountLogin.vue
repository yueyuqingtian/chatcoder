<script setup lang="ts">
import {computed,onBeforeUnmount,ref,shallowRef} from "vue";
import {NButton,NCheckbox,NCollapseTransition,NInput,NModal,NRadioButton,NRadioGroup} from "naive-ui";
import {names,type AccountProvider} from "../../../../client/src/components/collaboration/model";
import {accountApi,type Login} from "../../adapters/collabAccounts";

const {provider,isolated}=defineProps<{provider:AccountProvider;isolated:boolean}>();
const emit=defineEmits<{finish:[reload:boolean]}>();
const methods={codex:[["chatgpt","浏览器"],["device","设备码"],["api_key","API Key"]],
  antigravity:[["browser","浏览器"],["no_browser","手动授权"]]};
const method=ref(methods[provider][0][0]),label=ref(""),activate=ref(false);
const key=ref(""),code=ref(""),notice=ref(""),busy=ref(false);
const state=shallowRef<Login>();
let timer=0,disposed=false,revision=0,deadline=0;
const url=computed(()=>{
  try{
    const current=state.value;
    if(!current)return "";
    const u=new URL(current.verification_url||current.auth_url);
    return u.protocol==="https:"&&!u.username&&!u.password?u.href:"";
  }catch{return "";}
});
function dispose(){
  revision++;disposed=true;clearTimeout(timer);key.value=code.value="";
}
async function close(){
  if(disposed)return;
  const id=state.value?.login_id;
  const reload=busy.value;
  dispose();
  const cancelled=id?await accountApi.cancel(id).catch(()=>false):true;
  emit("finish",reload||!cancelled);
}
onBeforeUnmount(()=>{
  if(!disposed&&state.value?.login_id)void accountApi.cancel(state.value.login_id).catch(()=>undefined);
  dispose();
});
async function open(){
  const id=state.value?.login_id;
  if(!id)return;
  const ok=await accountApi.open(id,provider).catch(()=>false);
  if(!ok&&!disposed&&id===state.value?.login_id)notice.value="授权页未能打开，请确认登录请求仍有效。";
}
function schedule(id:string,delay=1500){
  clearTimeout(timer);
  if(Date.now()>deadline){
    notice.value="授权等待已超时，请关闭后重新读取账号列表。";
    return;
  }
  timer=window.setTimeout(()=>void request("poll",id),delay);
}
async function request(action:"start"|"poll"|"complete",id=""){
  if(disposed||busy.value)return;
  const seq=++revision;
  clearTimeout(timer);notice.value="";
  busy.value=action!=="poll";
  if(action==="start")deadline=Date.now()+330000;
  try{
    const next=await (action==="start"?accountApi.start({provider,method:method.value,label:label.value.trim(),
      activate:activate.value,...(method.value==="api_key"?{api_key:key.value.trim()}:{})}):
      action==="complete"?accountApi.complete(id,code.value.trim()):accountApi.poll(id));
    // plan-20261217-kernel：开始授权返回前可能离开设置页，迟到的登录不能接管新弹窗。
    if(disposed||seq!==revision){
      if(disposed&&action==="start"&&next?.status==="pending"&&next.provider===provider&&next.login_id)
        void accountApi.cancel(next.login_id).catch(()=>undefined);
      return;
    }
    if(next.provider!==provider||id&&id!==next.login_id||next.status==="pending"&&!next.login_id)throw Error();
    if(next.status==="completed"){
      const a=next.account;
      if(!a||a.provider!==provider||!a.id||isolated&&!a.desktop_managed||activate.value&&!a.is_active)throw Error();
      dispose();emit("finish",true);return;
    }
    if(next.status==="pending"){
      state.value=next;schedule(next.login_id);
    }else{
      state.value=undefined;
      notice.value=next.status==="cancelled"?"授权已取消。":"授权未完成，请重新登录。";
    }
  }catch(err){
    if(disposed||seq!==revision)return;
    const detail=err instanceof Error&&err.message.trim()?err.message.trim():"";
    if(action==="complete"&&isolated&&provider==="antigravity"){
      state.value=undefined;
      notice.value=detail||"未确认授权，请检查账号列表。重试时需重新开始登录。";
      return;
    }
    notice.value=detail||(action==="start"?"登录未确认，请检查授权方式。":
      action==="poll"?"暂时无法确认登录状态，稍后重试。":"授权码未确认，请检查后重试。");
    if(id)schedule(id,5000);
  }finally{
    if(seq===revision){
      busy.value=false;
      if(action==="start")key.value="";
      if(action==="complete")code.value="";
    }
  }
}
</script>
<template>
  <NModal show preset="card" :style="{width:'min(510px,94vw)'}" :title="'添加 '+names[provider]+' 账号'"
    @update:show="v=>{if(!v)void close()}">
    <div class="desk-form">
      <template v-if="state">
        <p role="status">{{state.needs_code?(isolated?"浏览器授权后可粘贴完整回调地址或授权码。本机收到回调会自动完成。":"授权完成后，将返回的授权码粘贴到下方。"):method==="api_key"?"正在确认账号配置…":"在浏览器中完成授权后，这里会自动更新。"}}</p>
        <NButton v-if="url&&isolated" @click="open">打开授权页</NButton>
        <a v-else-if="url" :href="url" target="_blank" rel="noreferrer noopener">打开授权页</a>
        <code v-if="state.user_code">{{state.user_code}}</code>
        <NInput v-if="state.needs_code" v-model:value="code" :disabled="busy" type="password" placeholder="授权码"
          :input-props="{'aria-label':'授权码',autocomplete:'off'}"/>
      </template>
      <template v-else>
        <NRadioGroup v-model:value="method" aria-label="授权方式" :disabled="busy" @update:value="key=''">
          <NRadioButton v-for="[v,text] in methods[provider]" :key="v" :value="v" :label="text"/>
        </NRadioGroup>
        <NCollapseTransition :show="method==='api_key'">
          <NInput v-model:value="key" type="password" :input-props="{'aria-label':'API Key',autocomplete:'off'}"
            :disabled="busy" placeholder="API Key"/>
        </NCollapseTransition>
        <NInput v-model:value="label" :maxlength="120" :disabled="busy" :input-props="{'aria-label':'账号备注'}" placeholder="备注（可选）"/>
        <NCheckbox v-model:checked="activate" :disabled="busy">添加后切换到此账号</NCheckbox>
        <small v-if="isolated&&provider==='antigravity'">仅在当前工作区保存短期授权，供账号和额度管理使用。与模型供应商分开登录。</small>
        <small v-else-if="isolated">仅用于当前工作区的 Codex 协作。{{method==='api_key'?'保存不代表密钥可用，不会自动发起模型请求。':'不改变其他程序的登录状态。'}}</small>
      </template>
      <p v-if="notice" role="alert">{{notice}}</p>
      <div class="desk-tools">
        <NButton @click="close">取消</NButton>
        <NButton v-if="!state" type="primary" :loading="busy" :disabled="method==='api_key'&&!key.trim()" @click="request('start')">开始登录</NButton>
        <NButton v-else-if="state.needs_code" type="primary" :loading="busy" :disabled="!code.trim()" @click="request('complete',state.login_id)">确认授权</NButton>
      </div>
    </div>
  </NModal>
</template>
<style scoped>
.desk-form {line-height:1.55;overflow-wrap:anywhere;max-height:70vh;overflow:auto}
.desk-tools {display:flex;align-items:center;gap:4px;flex-wrap:wrap}
</style>
