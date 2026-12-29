<script setup lang="ts">
import {computed} from "vue";
import {NButton,NSelect} from "naive-ui";
import type {WorkflowProgramView} from "../../native-inspector/workflows";
import WorkflowHeader from "./WorkflowHeader.vue";
import WorkflowActions from "./WorkflowActions.vue";
import WorkflowDecision from "./WorkflowDecision.vue";
import WorkflowSteps from "./WorkflowSteps.vue";
const props=defineProps<{v:WorkflowProgramView}>();
const compactReviewActions=computed(()=>{
  const {draft,flows,actions,gate,pending,header,nodeNotice,notice}=props.v;
  const flow=flows[0];
  // 仅复用已展示的单步只读说明作为布局条件，不改变权限、折叠或审批。
  return !!(draft&&actions&&flows.length===1&&flow?.draft?.inlineReadonlyReview&&
    !flow.dependency&&!gate&&!pending&&!header.saved&&!nodeNotice&&!notice&&
    !draft.unsupported&&!draft.parallel&&!draft.templateError&&!draft.issues.length);
});
</script>
<template><div class="wf-detail ni-flow-content" :class="{'compact-review-actions':compactReviewActions}">
  <WorkflowHeader :v="v.header"/>
  <div v-if="v.pending" class="wf-running-note" data-template-readback="pending"><p role="status">{{v.pending.busy?"正在提交或核对模板「"+v.pending.name+"」…":"模板「"+v.pending.name+"」可能已保存，尚未核对。为避免重复，不会再次提交。"}}</p>
    <NButton v-if="v.pending.busy" quaternary size="small" disabled>仅核对模板</NButton>
    <NButton v-else-if="v.recheck" quaternary size="small" :disabled="v.disabled" @click="v.recheck">仅核对模板</NButton><p v-else>没有可核对的模板标识，请到设置中的模板目录手动确认。</p>
  </div>
  <WorkflowActions v-if="v.actions" :view="v.actions"/>
  <p v-if="v.gate&&'unrecognized' in v.gate">{{v.gate.unrecognized}}</p><WorkflowDecision v-else-if="v.gate" :key="v.gate.token" :view="v.gate"/>
  <template v-if="v.draft"><p v-if="v.draft.unsupported" class="ni-flow-notice" role="status">当前桌面端仅支持共享工作区内的纯文本流程与人工确认节点；包含独立工作树、命令执行或写范围的流程将由服务端拒绝启动。</p>
    <p v-if="v.draft.parallel">预计最多 {{v.draft.parallel}} 个子工作流并行</p><div v-if="v.draft.templateError" class="ni-flow-error" role="alert">{{v.draft.templateError}}<NButton size="small" quaternary @click="v.draft.reload">重新加载模板</NButton></div>
    <ul v-if="v.draft.issues.length" class="ni-flow-error" role="alert" aria-label="模板未通过校验"><li v-for="(q,i) of v.draft.issues" :key="i">{{q.message}}<div v-if="q.suggestion">{{q.suggestion}}</div></li></ul></template>
  <p v-if="v.nodeNotice" class="wf-running-note" role="status">{{v.nodeNotice}}</p><p v-if="v.notice" role="status">{{v.notice}}</p>
  <section v-for="f of v.flows" :key="f.id" class="wf-flow"><div class="wf-flow-head"><span class="wf-flow-name">{{f.title}}</span><span v-if="f.dependency" class="wf-flow-dep">{{f.dependency}}</span>
      <span v-if="f.draft?.inlineReadonlyReview" class="wf-flow-dep" data-review-scope="readonly">{{f.draft.scopeSummary}}</span></div>
    <div v-if="f.draft&&!f.draft.inlineReadonlyReview" class="ni-flow-plan"><span>{{f.draft.roles}}</span><span>{{f.draft.scopeSummary}}</span><span v-if="f.draft.isolation==='worktree'">独立工作树</span>
      <small v-if="f.draft.key==='integration'">集成验收由计划生成，不能替换。</small>
      <NSelect v-else-if="f.draft.key&&f.draft.options.length" size="small" filterable :value="null" placeholder="替换模板" :aria-label="'替换「'+f.draft.title+'」的模板'" :options="f.draft.options" :disabled="v.disabled" @update:value="f.draft.select"/>
    </div><WorkflowSteps :items="f.rows"/>
  </section></div></template>

<style scoped>
.compact-review-actions > :deep(.wf-actions){margin-block:0}
</style>
