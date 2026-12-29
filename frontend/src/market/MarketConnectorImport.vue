<script setup lang="ts">
import {ref,watch,useId} from "vue";
import {NButton,NInput,NModal,type InputInst} from "naive-ui";
import type {ConnectorForm} from "./contract";

const {v}=defineProps<{v:ConnectorForm}>();
const input=ref<InputInst>(),errorId=useId(),confirmScan=ref(false);
watch(()=>[v.loading,v.error],()=>{
  if(v.error&&!v.loading&&!v.pending)input.value?.focus();
},{flush:"post"});
function cancel(){
  if(v.loading)return;
  if(confirmScan.value)confirmScan.value=false;
  else v.cancel();
}
function scan(){
  confirmScan.value=false;
  v.scan();
}
</script>

<template>
  <NModal :show="true" preset="card" class="wb-market-modal wb-connector-modal" title="添加连接器"
    aria-label="添加连接器" :mask-closable="false" :close-on-esc="!v.loading" :closable="!v.loading"
    style="width:min(620px,94vw)" @update:show="open=>{if(!open)cancel()}">
    <div class="market-form">
      <p class="wb-market-sub">粘贴 MCP 配置。导入后默认停用，可在扩展管理中开启。</p>
      <div class="market-form-row">
        <span>MCP JSON 配置</span>
        <NInput ref="input" type="textarea" :rows="7" :value="v.json" :readonly="v.loading||confirmScan"
          placeholder='{ "mcpServers": { … } }' :status="v.error&&!v.pending?'error':undefined"
          :input-props="{'aria-label':'MCP JSON 配置','aria-invalid':!!v.error&&!v.pending,
            'aria-describedby':v.error?errorId:undefined,spellcheck:false,autocomplete:'off'}" @update:value="v.edit"/>
      </div>
      <NButton size="small" :disabled="v.loading||v.pending||confirmScan" @click="confirmScan=true">扫描本机 MCP 配置</NButton>
    </div>
    <template #footer>
      <div class="wb-connector-actions">
        <p v-if="v.error" :id="errorId" class="market-form-error" role="alert">{{ v.error }}</p>
        <p v-if="confirmScan" role="status">将读取本机配置并导入连接器。当前粘贴内容不会提交，继续吗？</p>
        <div class="wb-market-actions">
          <NButton size="small" :disabled="v.loading" @click="cancel">取消</NButton>
          <NButton v-if="confirmScan" size="small" type="primary" :disabled="v.loading||v.pending" @click="scan">继续</NButton>
          <NButton v-else size="small" type="primary" :loading="v.loading" :aria-busy="v.loading"
            :disabled="v.loading||v.pending||!v.json.trim()" @click="v.submit">{{ v.loading?"导入中…":"确认导入" }}</NButton>
        </div>
      </div>
    </template>
  </NModal>
</template>
