<script setup lang="ts">
import type {Issue} from "../../core/workflowControls";
defineProps<{rows:Issue[]}>();
const severity:Record<string,string>={blocker:"阻断",major:"重要",minor:"次要"};
</script>
<template><ul class="wf-issues" aria-label="评估问题"><li v-for="(it,i) in rows" :key="i" class="wf-issue">
  <span class="wf-issue-sev" :data-sev="it.severity??'minor'">{{severity[it.severity??"minor"]??"问题"}}</span><span class="wf-issue-body"><span class="wf-issue-text">{{it.problem??""}}</span>
    <span v-if="it.file" class="wf-issue-loc">{{it.file}}{{it.line?":"+it.line:""}}</span><span v-if="it.fix_hint" class="wf-issue-fix">建议：{{it.fix_hint}}</span></span></li></ul></template>
