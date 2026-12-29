<script setup lang="ts">
// plan-align23-1 启用动作与当前核对的记录绑定。离开、刷新或配置变化后必须重新确认。
import {onBeforeUnmount,ref,shallowRef,watch} from "vue";
import {NButton,NModal} from "naive-ui";
import type {DiagnosticsHost,MigrationItem} from "../../core/diagnostics";
import {readableError} from "../../core/errorMessage";
const props=defineProps<{items:MigrationItem[];host:DiagnosticsHost;disabled:boolean}>();
const emit=defineEmits<{refresh:[]}>();
const selected=shallowRef<MigrationItem>();
const notes=ref<string[]>([]);
const state=ref<"reading"|"saving"|"">("");
const failure=ref("");
let generation=0;
function clear(){
  generation++;
  selected.value=undefined;
  notes.value=[];
  failure.value="";
  state.value="";
}
watch(()=>[props.items,props.disabled],clear);
onBeforeUnmount(clear);
async function review(item:MigrationItem){
  if(props.disabled||state.value||!item.review||!props.host.previewMigration)return;
  clear();
  const id=generation;
  selected.value=item;
  state.value="reading";
  try{
    const data=await props.host.previewMigration(item);
    if(id===generation)notes.value=data;
  }catch(err){
    if(id===generation)failure.value=readableError(err,"无法核对当前配置，请关闭后重新运行诊断。");
  }finally{if(id===generation)state.value="";}
}
async function confirm(){
  const item=selected.value,id=generation;
  if(!item||!props.items.includes(item)||props.disabled||state.value||failure.value||!notes.value.length||!props.host.confirmMigration)return;
  state.value="saving";
  try{
    await props.host.confirmMigration(item);
    if(id===generation){clear();emit("refresh");}
  }catch(err){
    if(id===generation)failure.value=readableError(err,"未能确认启用结果。请重新运行诊断核对状态，避免重复提交。");
  }finally{if(id===generation)state.value="";}
}
</script>
<template>
  <section class="dg-group" aria-label="迁移后待恢复">
    <header><h3>迁移后待恢复（{{ items.length }}）</h3></header>
    <p>迁入时已暂停这些项目。核对后可逐项恢复，不需要的项目可继续停用。</p>
    <div v-for="item in items" :key="item.kind+item.id" class="dg-row">
      <div><strong>{{ item.group }} #{{ item.id }}</strong><p>{{ item.label || "未命名" }}</p></div>
      <NButton v-if="item.review && host.previewMigration && host.confirmMigration" secondary size="small"
        :disabled="disabled || !!state" @click="void review(item)">核对并恢复</NButton>
      <span v-else>请在原会话核对后继续</span>
    </div>
    <NModal :show="!!selected" preset="dialog" :title="'恢复'+(selected?.group || '')+'？'"
      :mask-closable="state!=='saving'" :close-on-esc="state!=='saving'" :closable="state!=='saving'"
      @update:show="v=>{if(!v && state!=='saving')clear()}">
      <strong>{{ selected?.label }}</strong>
      <p v-if="state==='reading'" role="status">正在核对配置…</p>
      <p v-for="(line,i) in notes" :key="i" class="migration-detail">{{ line }}</p>
      <p v-if="failure" role="alert">{{ failure }}</p>
      <template #action>
        <NButton :disabled="state==='saving'" @click="clear">取消</NButton>
        <NButton type="primary" :loading="state==='saving'" :disabled="!!state || !!failure || !notes.length" @click="void confirm()">确认启用</NButton>
      </template>
    </NModal>
  </section>
</template>
<style scoped>
.migration-detail{white-space:pre-wrap;overflow-wrap:anywhere;line-height:1.6;max-height:32vh;overflow:auto}
</style>
