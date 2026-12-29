<script setup lang="ts">
import {computed,ref} from "vue";
import {NButton,NInput,NCollapseTransition} from "naive-ui";
import {contextValue,type Batch,type Item} from "./contract";
import SettingChoice from "../design/atoms/SettingChoice.vue";
import ReasoningEfforts from "./ReasoningEfforts.vue";
import {useSave,type ModelEditorProps} from "./Editors";
import ModelDialog from "./ModelDialog.vue";

type State="keep"|"on"|"off";
const props=defineProps<ModelEditorProps&{items:Item[]}>();
const {items,supplier,close}=props;
const active=ref<State>("keep"),multimodal=ref<State>("keep"),context=ref("");
const mode=ref<"keep"|"set"|"clear">("keep"),depth=ref(["low","medium","high"]);
const {busy,error,submit}=useSave(close);
const count=computed(()=>Number(active.value!=="keep")+Number(multimodal.value!=="keep")+
  Number(mode.value!=="keep")+Number(!!context.value.trim()));
const invalid=computed(()=>!!context.value.trim()&&!contextValue(context.value));
function save(){
  if(!count.value||invalid.value||!items.length)return;
  const batch:Batch={model_ids:items.map(m=>m.id)};
  if(active.value!=="keep")batch.is_active=active.value==="on";
  if(multimodal.value!=="keep")batch.is_multimodal=multimodal.value==="on";
  if(context.value.trim())batch.context_window=contextValue(context.value);
  if(mode.value!=="keep")batch.reasoning_efforts=mode.value==="set"?depth.value.slice():[];
  void submit(()=>props.actions.apply(batch));
}
</script>
<template>
  <ModelDialog :title="'批量配置模型（'+items.length+' 个）'" :close="close" :save="save" label="应用配置" :busy="busy" :disabled="!count||invalid||!items.length"
    :note="count?'应用 '+count+' 项配置到 '+items.length+' 个模型':'请至少修改一项配置'" :error="error">
    <small>所属供应商 {{supplier.name}} · 只修改指定字段</small>
    <div class="wb-setting-actions">
      <span v-for="m in items.slice(0,6)" :key="m.id" class="wb-model-token">{{m.name}}</span>
      <small v-if="items.length>6">还有 {{items.length-6}} 个</small>
    </div>
    <div class="wb-model-field">
      <strong>启用状态</strong>
      <SettingChoice label="批量设置启用状态" :value="active" :items="[['keep','保持不变'],['on','全部启用'],['off','全部停用']] as const" @change="v=>active=v"/>
    </div>
    <div class="wb-model-field">
      <strong>多模态</strong>
      <SettingChoice label="批量设置多模态" :value="multimodal" :items="[['keep','保持不变'],['on','全部开启'],['off','全部关闭']] as const" @change="v=>multimodal=v"/>
    </div>
    <div class="wb-model-field">
      <strong>上下文窗口 (tokens)</strong>
      <NInput v-model:value="context" clearable placeholder="留空保持原值" :input-props="{'aria-label':'批量设置上下文窗口','aria-invalid':invalid}" :status="invalid?'error':undefined"/>
      <small v-if="invalid" role="alert">请输入大于 0 的整数</small>
      <div class="wb-setting-actions">
        <NButton v-for="p in actions.presets" :key="p.value" size="small" :type="String(p.value)===context.trim()?'primary':'default'" @click="context=String(p.value)">{{p.label}}</NButton>
      </div>
    </div>
    <div class="wb-model-field">
      <strong>思考深度档位</strong>
      <SettingChoice label="批量设置思考深度" :value="mode" :items="[['keep','保持不变'],['set','统一设为'],['clear','全部清空']] as const" @change="v=>mode=v"/>
      <NCollapseTransition :show="mode==='set'"><ReasoningEfforts v-model="depth" :options="actions.efforts"/></NCollapseTransition>
    </div>
  </ModelDialog>
</template>
