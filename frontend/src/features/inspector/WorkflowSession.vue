<script setup lang="ts">
import {computed} from "vue";
import WorkflowProgram from "./WorkflowProgram.vue";
import WorkflowDialog from "./WorkflowDialog.vue";
import WorkflowPresetPicker from "./WorkflowPresetPicker.vue";
import {NButton,NSpin} from "naive-ui";
import {toolProps} from "../../native-inspector/link";
import {useWorkflowSession} from "../../native-inspector/workflows";
import DadaEmpty from "../../design/DadaEmpty.vue";
import {RunList} from "../../panels/Workflow";
const props=defineProps(toolProps);
const {s,view,templates,starting,container,blocked,lists,refresh,back,presets,program,dialog}=useWorkflowSession(props,props.owner.sessionId!);
// 模板和闸门附属于当前运行记录；宿主读取或用户切换时不复用上一记录。
const currentProgram=computed(()=>view.value?program(view.value):null),currentDialog=computed(dialog),catalog=computed(presets);
</script>
<template>
  <section :ref="el=>container=el as HTMLElement|null??undefined" class="ni-workflow wb-flow-workspace">
    <DadaEmpty v-if="!s.focusId&&!templates&&!s.error&&s.pool&&!lists.counts.all" heading="还没有工作流" body="复杂任务时请在对话输入框中直接发送需求，嗒嗒会自动规划工作流：先给出计划，你确认后再按步骤执行。"/>
    <template v-else>

      <div v-if="s.error" role="alert" class="ni-flow-error">{{s.error}} <NButton size="small" quaternary :disabled="blocked" @click="refresh">重试</NButton> <NButton size="small" quaternary @click="s.clearError">关闭提示</NButton></div>
      <template v-if="s.focusId"><WorkflowProgram v-if="currentProgram" :v="currentProgram"/><template v-else><NButton size="small" quaternary @click="back">返回列表</NButton><NSpin v-if="!s.error" size="small"/></template></template>
      <template v-else-if="templates"><NButton size="small" quaternary :disabled="!!starting" @click="back">返回列表</NButton><WorkflowPresetPicker :view="catalog"/></template>
      <template v-else>
        <RunList :view="lists"/>
      </template>
      <WorkflowDialog v-if="currentDialog" :v="currentDialog"/>
    </template>
  </section>
</template>
