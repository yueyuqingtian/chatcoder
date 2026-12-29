<script setup lang="ts">
import {nextTick,ref,watch} from "vue";
import {NButton,NInput,NTag,type InputInst} from "naive-ui";
import {combine,parseIntervals,validInterval} from "../../core/general";
const props=defineProps<{items:string[];seconds?:boolean;reset?:string[];label:string;change:(values:string[])=>void}>();
const input=ref<InputInst>();
const draft=ref("");
const editing=ref<number|null>(null);
const error=ref("");
function clear(){draft.value="";editing.value=null;error.value="";}
function commit(){
  if(!draft.value.trim())return;
  try{
    let values:string[];
    if(props.seconds){
      const add=parseIntervals(draft.value);
      const i=editing.value;
      if(!add.length||i!==null&&add.length!==1)throw Error("请输入一个重试间隔。");
      values=props.items.slice();
      if(i===null)values.push(...add);else values[i]=add[0];
      if(!validInterval(values))throw Error("最多 20 个间隔，每个为 0–3600 的整数秒数。");
    }else{
      values=combine(props.items,draft.value,editing.value);
    }
    props.change(values);
    clear();
    void nextTick(()=>input.value?.focus());
  }catch(e){
    error.value=e instanceof Error?e.message:"请检查输入。";
  }
}
watch(()=>props.label,clear);

function edit(i:number,item:string){
  editing.value=i;draft.value=item;error.value="";input.value?.focus();input.value?.select();
}
function key(e:KeyboardEvent){
  if(e.isComposing||e.keyCode===229)return;
  if(e.key==="Enter"){e.preventDefault();commit();}
  else if(e.key==="Escape"&&(editing.value!==null||draft.value)){
    e.stopPropagation();e.preventDefault();clear();
  }
}
function restore(){if(props.reset){clear();props.change(props.reset.slice());}}
</script>
<template>
  <div class="gen-tags" :data-kind="seconds?'retry':'keywords'">
    <div class="gen-chips" role="list" :aria-label="label">
      <NTag v-for="(item,i) in items" :key="i" role="listitem" size="small" closable
        :type="editing===i?'primary':'default'" @close="clear();change(items.filter((_,k)=>k!==i))">
        <NButton text class="gen-edit" @click="edit(i,item)">{{seconds?item+" 秒":item}}</NButton>
      </NTag>
      <small v-if="!items.length">{{seconds?"自动重试已关闭":"尚无关键词"}}</small>
    </div>
    <div class="gen-actions">
      <NInput ref="input" v-model:value="draft" size="small" :input-props="{'aria-label':label,autocomplete:'off'}"
        @update:value="error=''" @keydown="key" :placeholder="seconds?'输入秒数，回车添加':'使用逗号分隔多个词'"/>
      <NButton size="small" :disabled="!draft.trim()" @click="commit">{{editing===null?"添加":"确认修改"}}</NButton>
      <NButton v-if="editing!==null" size="small" quaternary @click="clear">取消</NButton>
      <NButton v-if="reset&&JSON.stringify(reset)!==JSON.stringify(items)" size="small" quaternary @click="restore">恢复默认</NButton>
    </div>
    <small v-if="error" role="alert">{{error}}</small>
  </div>
</template>
