<script setup lang="ts">
import {computed,onBeforeUnmount,onMounted,ref,shallowRef} from "vue";
import {NButton,NInput,NModal,NRadio,NRadioGroup,NSelect} from "naive-ui";
import {accountApi,type Account} from "../../adapters/collabAccounts";
import {preview,switchAndResume,type Strategy} from "../../adapters/codexRooms";
const {room,round,account}=defineProps<{room:number;round:number;account:number}>();
const emit=defineEmits<{close:[refresh:boolean]}>();
const list=shallowRef<Account[]>([]),selected=ref<number|null>(null);
const loading=ref(true),sending=ref(false),available=ref(false),notice=ref(""),uncertain=ref(false);
const strategy=ref<Strategy>("new_session_summary");
const drafts=ref({new_session_summary:"",resume_original:""});
const options=computed(()=>list.value.map(a=>({label:a.label+" · #"+a.id,value:a.id})));
const disabled=computed(()=>sending.value||loading.value||uncertain.value||!selected.value||!drafts.value[strategy.value].trim());
let disposed=false;
onBeforeUnmount(()=>{disposed=true;});
onMounted(async()=>{
  try{
    const [accounts,info]=await Promise.all([accountApi.list(),preview(room,round)]);
    if(disposed)return;
    if(info.round_id!==round||!info.summary||!Array.isArray(accounts))throw Error();
    list.value=accounts.filter(a=>a.provider==="codex"&&a.desktop_managed&&a.id!==account);
    drafts.value={new_session_summary:info.summary,resume_original:info.resume_prompt};
    available.value=info.has_original_context&&!!info.context_id;
    if(!list.value.length)notice.value="请先在协作设置的账号额度中添加另一个 Codex 账号。";
  }catch{if(!disposed)notice.value="未能核对账号和最近轮次，请刷新协作后重试。";}
  finally{loading.value=false;}
});
async function submit(){
  const target=selected.value;
  if(!target||disabled.value||!list.value.some(a=>a.id===target))return;
  sending.value=true;
  try{
    await switchAndResume(room,round,target,strategy.value,drafts.value[strategy.value].trim());
    if(!disposed)emit("close",true);
  }catch{
    // plan-20261217-kernel：回执可能晚于提交，禁止用户在同一确认框内重复发起收费任务。
    uncertain.value=true;
    notice.value="切换结果未确认。请关闭并核对账号和最新轮次，再决定是否继续。";
  }finally{sending.value=false;}
}
function close(){if(!sending.value)emit("close",uncertain.value);}
</script>
<template>
  <NModal show preset="card" title="切换 Codex 账号并续接" :style="{width:'min(560px,94vw)'}"
    :closable="!sending" :mask-closable="!sending" :close-on-esc="!sending" @update:show="v=>{if(!v)close()}">
    <div class="desk-form">
      <p v-if="loading" role="status">正在核对账号和最近的任务…</p>
      <p v-if="notice" role="alert">{{notice}}</p>
      <template v-if="list.length">
        <label>切换到</label>
        <NSelect v-model:value="selected" aria-label="续接账号" placeholder="选择另一个账号" :options="options" :disabled="sending||uncertain"/>
        <NRadioGroup v-model:value="strategy" aria-label="续接方式" :disabled="sending||uncertain">
          <NRadio value="new_session_summary">用摘要新建线程</NRadio>
          <NRadio value="resume_original" :disabled="!available">恢复原线程</NRadio>
        </NRadioGroup>
        <p>将切换本工作区的协作账号，{{strategy==='resume_original'?'用新账号继续原线程并发送下方内容。原线程历史会一同使用。':'向新账号发送下方摘要。'}}请核对内容与可能产生的费用。</p>
        <NInput v-model:value="drafts[strategy]" type="textarea" :input-props="{'aria-label':'续接内容'}" :maxlength="40000"
          :autosize="{minRows:4,maxRows:10}" :disabled="sending||uncertain"/>
      </template>
      <footer class="desk-tools">
        <NButton :disabled="sending" @click="close">{{uncertain?'关闭并刷新':'取消'}}</NButton>
        <NButton type="primary" :disabled="disabled" :loading="sending" @click="submit">切换并发送</NButton>
      </footer>
    </div>
  </NModal>
</template>
<style scoped>
.desk-form {max-height:68vh;overflow:auto;line-height:1.55;overflow-wrap:anywhere}
.desk-tools,.n-radio-group {display:flex;flex-wrap:wrap;gap:4px}
</style>
