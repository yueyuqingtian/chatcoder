<script setup lang="ts">
import {computed} from "vue";
import type {Counts,Stats} from "../../panels/git/contract";
const props=defineProps<{value:Counts|Stats;separator?:boolean}>();
// plan-core4-1228：部分旧服务只有逐文件行数，不能把缺少汇总的文本贮藏标成二进制。
const total=computed(()=>{
  const v=props.value;
  if(v.additions!=null&&v.deletions!=null)return v;
  if(!("files" in v)||!v.files?.length)return null;
  let additions=0,deletions=0;
  for(const item of v.files){
    if(item.additions==null||item.deletions==null)return null;
    additions+=item.additions;
    deletions+=item.deletions;
  }
  return {additions,deletions};
});
</script>
<template>
  <span v-if="total" class="gp-cv-count"><template v-if="separator"> · </template><span class="gp-up">+{{total.additions}}</span> <span class="gp-down">−{{total.deletions}}</span></span>
  <span v-else-if="!('files' in value)" class="gp-cv-count">二进制</span>
</template>
