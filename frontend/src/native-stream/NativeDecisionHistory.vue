<script lang="ts">
// plan-flow22-1 虚拟列表重挂载后只恢复用户展开过的同一条历史方案，不恢复操作授权。
const openProposals=new WeakSet<object>();
</script>
<script setup lang="ts">
import {computed,onBeforeUnmount,ref,shallowRef,watch} from "vue";
import {NCollapseTransition} from "naive-ui";
import Glyph from "../design/atoms/Glyph.vue";
import {useWorkflowCardPort} from "./workflowCardPort";
import type {NativeTranscriptModel} from "./types";
import {data,text,tool,type Group} from "./tools";
import {questions} from "./decisionDraft";
import {answerNames} from "./questionAttachments";
const props=defineProps<{group:Group;model:NativeTranscriptModel;live?:boolean;found?:boolean}>();
const en=computed(()=>!!props.model.en);
const kind=computed(()=>["plan_workflow","PlanWorkflow"].includes(tool(props.group))?"workflow":"question");
function record(value:unknown) {
  if(typeof value==="string") {
    if(value.length>262144)return {};
    try{return data(JSON.parse(value));}catch{return {};}
  }
  return data(value);
}
const pair=computed(()=>{
  const {first,reply,key}=props.group,sid=props.model.sessionId;
  if(!first||!reply||sid==null||first.session_id!==sid||reply.session_id!==sid||
     first.turn_id==null||first.turn_id!==reply.turn_id||first.thread_id!==reply.thread_id||
     first.msg_type!=="tool_call"||reply.msg_type!=="tool_result"||!key||
     first.content.call_key!==key||reply.content.call_key!==key||first.content.tool!==reply.content.tool)return null;
  return {first,reply,key,sid};
});
const args=computed(()=>{
  const c=props.group.first?.content;
  return record(c?.args??c?.arguments??c?.args_preview);
});
const items=computed(()=>questions(args.value.questions));
const answers=computed(()=>{
  const c=pair.value?.reply.content;
  if(c?.ok!==true)return {};
  const value=c.output;
  if(typeof value!=="string"||value.length>262144)return record(value);
  // plan-flow22-1 兼容直接返回的回答和旧记录中带固定前缀的回答。
  const body=value.split(/\r?\n\r?\n(?:回答附件|注意)：/u,1)[0].replace(/^用户回答[:：]\s*/u,"");
  return record(body);
});
function selected(i:number):string[] {
  const values=answers.value.answer ? record(answers.value.answer) : answers.value;
  const a=values[String(i)];
  return typeof a==="string"?[a]:Array.isArray(a)?a.filter((s):s is string=>typeof s==="string").slice(0,64):[];
}
const runId=computed(()=>{
  const p=pair.value;
  if(!p||!Number.isSafeInteger(p.first.id)||p.first.id<1||!Number.isSafeInteger(p.reply.id)||p.reply.id<1||p.first.thread_id!=null||p.reply.content.ok!==true)return null;
  const n=data(p.reply.content.data).run_id;
  return typeof n==="number"&&Number.isSafeInteger(n)&&n>0?n:null;
});
const steps=computed(()=>{
  const rows=args.value.steps;
  if(!Array.isArray(rows))return [];
  return rows.slice(0,8).map(row=>{const r=data(row);return {title:text(r.title),kind:text(r.kind),task:text(r.task),
    scope:Array.isArray(r.write_scope)?r.write_scope.filter((x):x is string=>typeof x==="string").slice(0,20):[],
    acceptance:Array.isArray(r.acceptance)?r.acceptance.filter((x):x is string=>typeof x==="string").slice(0,20):[]};});
});
const heading=computed(()=>kind.value==="workflow"?(text(args.value.title)||(en.value?"Workflow proposal":"工作流方案")):(en.value?"Questions":"用户提问"));
const state=computed(()=>{
  const c=pair.value?.reply.content;
  if(c?.ok===true)return en.value?(kind.value==="workflow"?"Draft recorded":"Answered"):(kind.value==="workflow"?"已创建草稿":"已回答");
  if(c?.ok===false)return en.value?"Not completed":"未完成";
  if(props.live||props.model.running&&props.group.first?.turn_id===props.model.runId)return kind.value==="question"?"等待回答…":"正在创建…";
  return en.value?"No matched result":"未收到配对结果";
});
const port=useWorkflowCardPort();
const lease=shallowRef<ReturnType<NonNullable<typeof port>>>(null);
const expanded=computed(()=>!!lease.value?.current());
const InlineContent=()=>lease.value?.render()??null;
function closeInline(){lease.value?.release();lease.value=null;}
watch(expanded,(now,was)=>{if(was&&!now)closeInline();},{flush:"sync"});
onBeforeUnmount(closeInline);
watch([()=>props.group.key,()=>props.model.sessionId],closeInline,{flush:"sync"});
function toggleInline(event:MouseEvent){
  if(expanded.value){closeInline();return;}
  const p=pair.value,n=runId.value;
  if(!p||!n||p.first.turn_id==null||!port)return;
  lease.value=port({session:p.sid,turn:p.first.turn_id,call:p.first.id,reply:p.reply.id,key:p.key,run:n},event);
}
function open(event:MouseEvent) {
  const p=pair.value,run=runId.value;
  if(!event.isTrusted||!p||run===null||props.model.embedded||props.model.sessionId!==p.sid)return;
  void props.model.onAction("open-workflow-run",{sessionId:p.sid,turnId:p.first.turn_id,messageId:p.reply.id,callKey:p.key,runId:run});
}
const showPlan=ref(false);
watch([()=>props.model.sessionId,()=>props.group.key],()=>{
  const first=props.group.first;
  showPlan.value=!!first&&first.id>0&&first.session_id===props.model.sessionId&&openProposals.has(first);
},{immediate:true});
function togglePlan(){
  if(props.found)return;
  showPlan.value=!showPlan.value;
  const first=props.group.first;
  if(!first||first.id<1||first.session_id!==props.model.sessionId)return;
  if(showPlan.value)openProposals.add(first);
  else openProposals.delete(first);
}
const planOpen=computed(()=>showPlan.value||props.found);
const roles:Record<string,string>={explore:"探索",execute:"执行",review:"审查",verify:"验证",plan:"规划",test:"测试",integrate:"集成"};
const answered=computed(()=>items.value.map((q,i)=>({q,i,answer:selected(i).join("、"),
  files:answerNames(answers.value.answer_attachments,i)})));
</script>
<template>
 <div v-if="kind==='question'" class="tc-question-qa" :aria-label="heading">
   <div v-for="{q,i,answer,files} in answered" :key="i" class="tc-question-qa-item">
     <span class="tc-qa-label">问题 {{i+1}}</span><span class="tc-qa-q">{{q.label}}</span>
     <span class="tc-qa-label">回答</span><span class="tc-qa-val" :class="{'is-empty':!answer}">{{answer||state}}</span>
     <template v-if="files.length"><span class="tc-qa-label">附件</span><span class="tc-qa-val">{{files.join("、")}}</span></template>
   </div>
   <p v-if="!items.length">{{live||group.first?.id&&group.first.id<0?'实时预览未包含完整题目，请在提问区查看。':'历史记录未包含结构化题目。'}}</p>
   <p v-if="pair?.reply.content.ok===false" role="note">{{text(pair.reply.content.error)}}</p>
 </div>
 <section v-else class="wf-card decision-history" :aria-label="heading" :data-status="runId?'draft':undefined">
  <header class="wf-card-head">
    <span class="wf-card-ic"><Glyph :size="16" path="M4 3h6v6H4zM14 15h6v6h-6zM7 9v5a4 4 0 0 0 4 4h3"/></span>
    <div class="wf-card-titles"><div class="wf-card-title">{{heading}}</div>
      <div class="wf-card-meta">{{state}}<template v-if="steps.length"> · {{steps.length}} 步</template></div>
    </div>
    <button v-if="steps.length||args.goal" type="button" class="btn btn-xs btn-ghost" :aria-expanded="!!planOpen" :disabled="found" @click="togglePlan">
      {{planOpen?'收起':'查看方案'}}<Glyph :size="13" :path="planOpen?'m6 15 6-6 6 6':'m6 9 6 6 6-6'"/>
    </button>
  </header>
  <NCollapseTransition :show="!!planOpen">
   <div class="wf-plan" :inert="!planOpen">
    <p v-if="args.goal" class="wf-plan-explain">{{text(args.goal)}}</p>
    <ol class="wf-plan-flows">
      <li v-for="(s,i) of steps" :key="i" class="wf-plan-flow">
        <div class="wf-plan-flow-head"><span class="wf-plan-flow-name">{{i+1}}. {{s.title}}</span>
          <span v-if="s.kind" class="wf-card-flow-tag">{{roles[s.kind]||s.kind}}</span></div>
        <p v-if="s.task" class="wf-plan-flow-chain">{{s.task}}</p>
        <div v-if="s.scope.length" class="wf-plan-flow-scope">写入范围　{{s.scope.join(" · ")}}</div>
        <ul v-if="s.acceptance.length" class="criteria" aria-label="验收标准">
          <li v-for="(v,n) in s.acceptance" :key="n">{{v}}</li>
        </ul>
      </li>
    </ol>
   </div>
  </NCollapseTransition>
  <p v-if="!steps.length&&!args.goal" class="wf-card-note">{{live||group.first?.id&&group.first.id<0?'正在等待完整的方案内容。':'本次记录未包含完整的方案内容。'}}</p>
  <p v-if="pair?.reply.content.ok===false" role="note" class="wf-card-note">{{text(pair.reply.content.error)}}</p>
  <template v-if="runId&&!model.embedded">
    <div class="wf-actions">
      <button v-if="port" type="button" class="btn btn-sm btn-secondary" :aria-expanded="expanded" @click="toggleInline">{{expanded?'收起工作流':'查看进展和操作'}}</button>
      <button type="button" class="btn btn-sm btn-ghost" @click="open">在右侧查看详情 <Glyph path="M7 17 17 7M7 7h10v10" :size="14"/></button>
    </div>
    <NCollapseTransition :show="expanded"><div><InlineContent/></div></NCollapseTransition>
  </template>
 </section>
</template>
<style scoped>
.decision-history,.tc-question-qa {min-width:0;overflow-wrap:anywhere;line-height:var(--chat-line-height)}
.tc-question-qa {
  margin-top:6px;padding:10px 14px;border:1px solid var(--border);border-radius:var(--r-md);
  background:var(--bg-elevated);display:flex;flex-direction:column;gap:8px;
}
.tc-question-qa-item {
  display:grid;grid-template-columns:auto minmax(0,1fr);gap:4px 12px;align-items:baseline;
  padding-bottom:8px;border-bottom:1px solid var(--border-subtle,var(--border));
}
.tc-question-qa-item:last-child {padding-bottom:0;border-bottom:none}
.tc-qa-label {font-size:12px;color:var(--text-3);font-weight:500;white-space:nowrap}
.tc-qa-q {color:var(--text-1);font-weight:500}
.tc-qa-val {color:var(--text-2)}
.tc-qa-val.is-empty {color:var(--text-3);font-style:italic}
.decision-history .wf-card-title,.decision-history .wf-plan-flow-name,.decision-history .wf-plan-flow-chain,
.decision-history .wf-plan-flow-scope {white-space:normal;overflow-wrap:anywhere;text-overflow:clip;max-height:none}
.wf-actions {display:flex;align-items:center;flex-wrap:wrap;gap:4px}
.decision-history .wf-plan-flow {grid-template-columns:minmax(0,1fr);gap:4px;border-radius:var(--r-md)}
.wf-plan-flow-chain {margin:0;white-space:pre-wrap}
.criteria {margin:0;padding-inline-start:1.3em;font-size:var(--fs-sm);color:var(--text-2);line-height:1.6}
.tc-qa-val,.tc-qa-q {white-space:pre-wrap;min-width:0}
</style>
