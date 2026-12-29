<script setup lang="ts">
import { computed,ref } from "vue";
import { NInput,NCheckbox,NButton } from "naive-ui";
import { names,type Pending } from "../../../../client/src/components/collaboration/model";
type Answers=Record<string,string|string[]>;
const {pending,busy,respond}=defineProps<{pending:Pending;busy:boolean;respond:(id:string,approved:boolean,answers:Answers)=>void}>();
const answers=ref<Answers>({});
const detail=computed(()=>pending.detail);
const questions=computed(()=>detail.value.kind==="question"&&Array.isArray(detail.value.questions)?detail.value.questions:[]);
const title=computed(()=>(pending.agent?names[pending.agent]+" · ":"")+(pending.label||(questions.value.length?"请回答":"需要确认")));
const valid=computed(()=>questions.value.every((_,i)=>{
  const v=answers.value[i];return Array.isArray(v)?v.length>0:!!v?.trim();
}));
const subject=computed(()=>detail.value.command??detail.value.args??detail.value);
function values(i:number){
  const v=answers.value[i];return Array.isArray(v)?v:v?[v]:[];
}
function text(i:number){const v=answers.value[i];return typeof v==="string"?v:"";}
function update(i:number,opt:string,on:boolean){
  const others=values(i).filter(value=>value!==opt);
  answers.value[i]=questions.value[i].multiple?(on?[...others,opt]:others):on?opt:"";
}
function decide(approved:boolean){
  if(busy||approved&&!valid.value)return;
  respond(pending.id,approved,approved?{...answers.value}:{});
}
</script>
<template>
  <section class="desk-room-choice" role="group" :aria-label="title">
    <strong>{{title}}</strong>
    <section v-for="(q,i) in questions" :key="i" class="desk-form">
      <span>{{q.question}}</span>
      <NCheckbox v-for="opt in q.options" :key="opt" :checked="values(i).includes(opt)" :disabled="busy"
        @update:checked="on=>update(i,opt,on)">{{opt}}</NCheckbox>
      <NInput v-if="!q.options?.length||q.allow_custom!==false" :value="text(i)" :disabled="busy"
        :placeholder="q.options?.length?'改用文字回答':'填写回答'" :input-props="{'aria-label':q.question||'填写回答'}"
        @update:value="v=>answers[i]=v"/>
    </section>
    <div v-if="!questions.length">
      <template v-for="k in ['risk_note','reason','cwd']" :key="k"><p v-if="typeof detail[k]==='string'">{{detail[k]}}</p></template>
      <pre>{{typeof subject==='string'?subject:JSON.stringify(subject,null,2)}}</pre>
    </div>
    <div class="desk-tools">
      <NButton size="small" :disabled="busy" @click="decide(false)">{{questions.length?'跳过':'拒绝'}}</NButton>
      <NButton size="small" :disabled="busy||!valid" type="primary" @click="decide(true)">{{questions.length?'提交回答':'允许本次'}}</NButton>
    </div>
  </section>
</template>
