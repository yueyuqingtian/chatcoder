<script setup lang="ts">
import {computed,reactive} from "vue";
import {NInput,NSwitch} from "naive-ui";
import {contextValue,type Item} from "./contract";
import ReasoningEfforts from "./ReasoningEfforts.vue";
import {useSave,type ModelEditorProps} from "./Editors";
import ModelDialog from "./ModelDialog.vue";

const props=defineProps<ModelEditorProps&{item?:Item}>();
const {item,supplier,close}=props;
const form=reactive({
  name:item?.name??"",context:String(item?.context||200000),active:item?.active??true,
  multimodal:item?.multimodal??false,depth:item?item.efforts.slice():["low","medium","high"],
});
const {busy,error,submit}=useSave(close);
const needCheck=computed(()=>!item&&props.actions.pendingCreation);
function save(){
  if(needCheck.value){void submit(()=>props.actions.verifyCreation());return;}
  const ctx=contextValue(form.context);
  if(!ctx||!form.name.trim())return;
  void submit(()=>props.actions.edit(item?.id??null,{
    name:form.name.trim(),context_window:ctx,is_active:form.active,
    is_multimodal:form.multimodal,reasoning_efforts:form.depth.slice(),
  }));
}
const valid=computed(()=>!!contextValue(form.context));
</script>
<template>
  <ModelDialog :title="needCheck?'核对新增模型':item?'编辑模型':'添加模型'" :close="close" :save="save" :label="needCheck?'核对结果':item?'保存':'创建'" :busy="busy" :disabled="!needCheck&&(!valid||!form.name.trim())" :error="error">
    <p v-if="needCheck" role="status">上次新增尚待读回核验。下方按钮只读取目录，不会再次提交。</p>
    <template v-else>
    <small>所属供应商 {{supplier.name}} · 继承连接与认证</small>
    <div class="wb-model-field">
      <strong>模型名称 / ID</strong>
      <NInput v-model:value="form.name" clearable :input-props="{'aria-label':'模型名称 / ID'}"
        :placeholder="supplier.commandCode?'如 zai-org/GLM-5.1 或 deepseek/deepseek-v4-pro':'如 glm-5.2'"/>
    </div>
    <div class="wb-model-field">
      <strong>上下文窗口 (tokens)</strong>
      <NInput v-model:value="form.context" clearable placeholder="如 200000" :input-props="{'aria-label':'上下文窗口','aria-invalid':!valid}" :status="valid?undefined:'error'"/>
      <small v-if="!valid" role="alert">上下文窗口需为大于 0 的整数</small>
    </div>
    <div class="wb-model-field"><strong>思考深度档位</strong><ReasoningEfforts v-model="form.depth" :options="actions.efforts"/></div>
    <div class="wb-model-line">多模态（支持图片输入）<NSwitch v-model:value="form.multimodal" aria-label="多模态"/></div>
    <div class="wb-model-line">启用状态<NSwitch v-model:value="form.active" aria-label="启用状态"/></div>
    </template>
  </ModelDialog>
</template>
