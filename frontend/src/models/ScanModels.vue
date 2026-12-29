<script setup lang="ts">
import {computed,onMounted,ref,shallowRef} from "vue";
import {NButton,NCheckbox,NInput,NPagination} from "naive-ui";
import {contextValue,pageSize,type Located} from "./contract";
import {useSave,type ModelEditorProps} from "./Editors";
import ModelDialog from "./ModelDialog.vue";

interface ScanRow extends Located {input:string}
const props=defineProps<ModelEditorProps>();
const {supplier,close}=props;
const items=shallowRef<ScanRow[]>([]),loading=ref(true),failed=ref(false),page=ref(1);
const {busy,error,submit}=useSave(close);
const enabled=computed(()=>items.value.reduce((n,m)=>n+Number(m.is_active),0));
async function scan(){
  loading.value=true;
  failed.value=false;
  try{
    const result=await props.actions.scan();
    items.value=result.map(m=>({...m,input:String(m.context_window||200000)}));
  }catch{failed.value=true;}
  finally{loading.value=false;}
}
onMounted(()=>void scan());
function patch(index:number,values:Partial<ScanRow>){
  const copy=items.value.slice();
  copy[index]={...copy[index],...values};
  items.value=copy;
}
function save(){
  if(!items.value.length)return;
  let invalid=0;
  const payload=items.value.filter(m=>m.is_active||m.existing).map(m=>{
    const context_window=contextValue(m.input);
    if(!context_window)invalid++;
    return {name:m.name,is_active:m.is_active,is_multimodal:m.is_multimodal,...(context_window?{context_window}:{})};
  });
  void submit(()=>props.actions.saveScan(payload,invalid));
}
const start=computed(()=>(page.value-1)*pageSize);
</script>
<template>
  <ModelDialog :title="'扫描模型 · '+supplier.name" :close="close" :save="save" :label="'保存（启用 '+enabled+' 个）'" :busy="busy"
    :disabled="loading||failed||!items.length" :error="error">
    <p v-if="loading" role="status">正在向供应商请求模型列表…</p>
    <div v-else-if="failed" role="alert">模型扫描失败。<NButton size="small" @click="scan">重试</NButton></div>
    <p v-else-if="!items.length">供应商未返回任何模型</p>
    <template v-else>
      <small>发现 {{items.length}} 个模型。勾选后启用，未选中的已有模型会停用。</small>
      <NPagination v-if="items.length>pageSize" v-model:page="page" :item-count="items.length" :page-size="pageSize" :page-slot="5" size="small"/>
      <div v-for="(m,i) in items.slice(start,start+pageSize)" :key="start+i" class="wb-scan-row">
        <NCheckbox :checked="m.is_active" :aria-label="'启用 '+m.name" @update:checked="v=>patch(start+i,{is_active:v})">{{m.name}}</NCheckbox>
        <div class="wb-setting-actions">
          <span>上下文</span>
          <NInput :value="m.input" clearable placeholder="保留原值" :status="contextValue(m.input)?undefined:'error'"
            :input-props="{'aria-label':'上下文 '+m.name,'aria-invalid':!contextValue(m.input)}" @update:value="v=>patch(start+i,{input:v})"/>
          <NCheckbox :checked="m.is_multimodal" :aria-label="'多模态 '+m.name" @update:checked="v=>patch(start+i,{is_multimodal:v})">多模态</NCheckbox>
        </div>
        <small v-if="!contextValue(m.input)" role="alert">非正整数将保留原值</small>
      </div>
    </template>
  </ModelDialog>
</template>
