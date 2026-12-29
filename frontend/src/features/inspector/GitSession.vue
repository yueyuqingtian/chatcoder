<script setup lang="ts">
import {NButton,NCheckbox,NInput,NModal,NSpin} from "naive-ui";
import {toolProps} from "../../native-inspector/link";
import {PatchReader} from "../../native-inspector/patch";
import {useGitInspector} from "../../native-inspector/gitController";
import GitWorkbench from "./GitWorkbench.vue";
const props=defineProps(toolProps);
const {port,modal,input,checked,confirm,patch,target,patchLoading,mode,sendPatch}=useGitInspector(props,props.owner.projectId!);
function key(e:KeyboardEvent){if(e.key==="Enter"&&!e.isComposing&&e.keyCode!==229){e.preventDefault();confirm();}}
</script>
<template>
  <GitWorkbench :port="port"/>
  <NModal v-if="modal" :show="true" preset="card" :title="modal.title" class="ni-git-form"
    :mask-closable="false" :style="{width:'min(430px,92vw)'}" @update:show="v=>{if(!v)modal=undefined}">
    <p>{{modal.body}}</p>
    <NInput v-if="modal.field" v-model:value="input" autofocus :placeholder="modal.field" :input-props="{'aria-label':modal.field}" @keydown="key"/>
    <NCheckbox v-if="modal.check" v-model:checked="checked" :label="modal.check"/>
    <template #footer>
      <NButton @click="modal=undefined">取消</NButton>
      <NButton type="primary" :disabled="!!modal.strict&&!input.trim()" @click="confirm">{{modal.label}}</NButton>
    </template>
  </NModal>
  <Teleport v-if="target" :to="target">
    <NSpin v-if="patchLoading" size="small"/>
    <div v-else-if="port.patchError" class="gp-diff-note" role="alert">{{port.patchError}}
      <button class="btn btn-xs btn-secondary" type="button" @click="port.retryPatch()">重试</button>
    </div>
    <PatchReader v-else-if="patch" :data="patch" :wrap="port.wrap" :mode="mode" :locked="!!port.busy" :send="sendPatch"/>
  </Teleport>
</template>
