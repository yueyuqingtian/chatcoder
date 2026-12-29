<script setup lang="ts">
import {computed,ref,watch} from "vue";import {NButton} from "naive-ui";
import type {Decision} from "../../core/workflowControls";import WorkflowIssueRows from "./WorkflowIssueRows.vue";import WorkflowActions from "./WorkflowActions.vue";import WorkflowReadPages from "./WorkflowReadPages.vue";
const props=defineProps<{view:Decision}>(),page=ref(0),size=8;
watch(()=>props.view.scope?.paths.length??0,n=>{if(page.value*size>=n)page.value=0;});
const panes=computed(()=>{const c=props.view.conflict;return !c?[]:[{title:"读取时",hint:"基线",text:c.base},{title:"当前磁盘",hint:"其它步骤的改动",text:c.current},{title:"本次待写入",hint:"这一步想写入的内容",text:c.pending}];});
</script>
<template><section class="wf-gate" :class="{'is-compact':view.compact}" aria-label="等待你确认" data-workflow-gate="vue">
  <header class="wf-gate-head"><div class="wf-gate-titles"><span class="wf-gate-title">{{view.title}}</span><span class="wf-gate-where">{{view.location}}</span></div><span v-if="view.badge" class="wf-decision-tag">{{view.badge}}</span></header>
  <WorkflowIssueRows v-if="view.issues" :view="{items:view.issues,limit:view.compact?3:6}"/>
  <div v-if="view.conflict" class="wf-conflict" role="group" aria-label="冲突对照"><div v-if="view.conflict.path" class="wf-conflict-path">{{view.conflict.path}}</div>
    <div class="wf-conflict-panes"><figure v-for="pane in panes" :key="pane.title" class="wf-conflict-pane"><figcaption class="wf-conflict-cap"><span class="wf-conflict-title">{{pane.title}}</span><span class="wf-conflict-hint">{{pane.hint}}</span></figcaption><pre class="wf-conflict-body" tabindex="0" :aria-label="pane.title">{{pane.text||"（空）"}}</pre></figure></div></div>
  <div v-if="view.scope" class="wf-scope" role="group" :aria-label="view.scope.title"><div v-if="view.scope.command" class="wf-scope-cmd-row"><span class="wf-gate-field-label">执行的命令</span><code class="wf-scope-cmd">{{view.scope.command}}</code></div>
    <span class="wf-gate-field-label">{{view.scope.title}} · {{view.scope.paths.length}}</span><ul class="wf-scope-list"><li v-for="(path,i) in view.scope.paths.slice(page*size,(page+1)*size)" :key="page*size+i" class="wf-scope-path">{{path}}</li></ul><WorkflowReadPages :length="view.scope.paths.length" :size="size" :page="page" @move="v=>page=v"/></div>
  <p class="wf-gate-hint">{{view.hint}}</p><div class="wf-gate-foot"><WorkflowActions :view="{items:view.actions,small:view.compact,busy:view.busy}" label="决定"/>
    <NButton v-bind="{size:'small','aria-description':'在输入框里补充要求、指出误判，可附图片或文件'}" quaternary :disabled="view.busy" @click="view.quote">补充说明</NButton></div>
</section></template>
