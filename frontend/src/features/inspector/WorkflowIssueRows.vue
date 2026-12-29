<script setup lang="ts">
import WorkflowIssuesList from "./WorkflowIssuesList.vue";
import FoldSection from "./FoldSection.vue";
import {computed,ref,watch} from "vue";import type {Issue,IssueData} from "../../core/workflowControls";import WorkflowReadPages from "./WorkflowReadPages.vue";
const props=defineProps<{view:IssueData}>(),priority:Record<string,number>={blocker:0,major:1,minor:2};
const rank=(x:Issue)=>priority[x.severity??"minor"]??3,items=computed(()=>[...props.view.items].sort((a,b)=>rank(a)-rank(b)));
const expanded=ref(false),page=ref(0),size=20,rows=computed(()=>expanded.value?items.value.slice(page.value*size,(page.value+1)*size):items.value.slice(0,props.view.limit));
watch(()=>items.value.length,n=>{if(page.value*size>=n)page.value=0;});
</script>
<template><div v-if="items.length" class="wf-issues-wrap" data-wf-issues="vue"><WorkflowIssuesList :rows="rows.slice(0,view.limit)"/>
  <FoldSection :show="expanded">
    <WorkflowIssuesList v-if="rows.length>view.limit" :rows="rows.slice(view.limit)"/>
    <WorkflowReadPages :length="items.length" :size="size" :page="page" @move="v=>page=v"/>
  </FoldSection>
  <button v-if="items.length>view.limit" type="button" class="wf-issues-more" :aria-expanded="expanded" @click="expanded=!expanded;page=0">{{expanded?"收起":(items.length<=size?"展开全部 ":"查看全部 ")+items.length+" 条"}}</button>
</div></template>
