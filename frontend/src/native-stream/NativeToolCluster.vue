<script setup lang="ts">
import {computed,ref,watch} from "vue";
import {NCollapseTransition} from "naive-ui";
import {ProcessHeading} from "../plugins/processHeading";
import {actionIcon,chevron,leafOf} from "./processPresentation";
import {clusterToolGroups,type Group} from "./tools";
import type {NativeTranscriptModel} from "./types";
import NativeToolLine from "./NativeToolLine.vue";

const props=defineProps<{
  groups:Group[];
  model:NativeTranscriptModel;
  shots?:ReadonlyMap<string,{src:string;alt:string;width:number;source:string}>;
  live?:boolean;
  inline?:boolean;
  hit?:number;
}>();
const manual=ref(false);
const hit=computed(()=>props.hit!==undefined&&props.groups.some(g=>g.first?.id===props.hit||g.reply?.id===props.hit));
const open=computed(()=>props.inline||hit.value||manual.value);
watch(()=>props.groups[0]?.first?.id??props.groups[0]?.key,()=>{manual.value=false;});
const mounted=ref(false);
watch(open,v=>{if(v)mounted.value=true;},{immediate:true});
const clusters=computed(()=>clusterToolGroups(props.groups));
const cluster= computed(()=>clusters.value[0]);
const leaves=computed(()=>props.groups.map(leafOf));
const running=computed(()=>!!props.live&&props.groups.some(g=>!g.reply&&g.extra?.ok===undefined&&g.extra?.duration_ms===undefined&&g.extra?.returncode===undefined));
const failed=computed(()=>!running.value&&leaves.value.some(l=>l.ok===false));
const uncertain=computed(()=>running.value?0:leaves.value.filter(l=>l.ok==null).length);
const pathName=computed(()=>{
  const path=cluster.value?.path||"";
  return path.replaceAll("\\","/").split("/").filter(Boolean).at(-1)||"";
});
const stats=computed(()=>{
  let additions=0,deletions=0;
  for(const leaf of leaves.value){
    additions+=leaf.changeStat?.additions??0;
    deletions+=leaf.changeStat?.deletions??0;
  }
  return {additions,deletions};
});
const summary=computed(()=>{
  if(cluster.value?.kind==="write"){
    return [pathName.value,props.groups.length>1?"×"+props.groups.length:"",stats.value.additions||stats.value.deletions?`+${stats.value.additions} −${stats.value.deletions}`:""]
      .filter(Boolean).join(" ");
  }
  const names=new Map<string,number>();
  for(const leaf of leaves.value){
    const key=leaf.tool.startsWith("browser_")?"网页":leaf.tool.startsWith("fs_")||leaf.tool.includes("search")?"检索":"调用";
    names.set(key,(names.get(key)??0)+1);
  }
  return [...names].map(([name,count])=>`${count} 次${name}`).join(" · ");
});
const heading=computed(()=>({
  icon:actionIcon(cluster.value?.kind==="write"?"editor_apply_diff":"cluster"),chevron,
  verb:cluster.value?.kind==="write"?(props.model.en?"Edit":"编辑"):(props.model.en?"Explore":"执行"),
  summary:summary.value+(uncertain.value?" · "+uncertain.value+" 项状态未核实":""),preview:undefined,open:open.value,
  toggle(){if(!hit.value)manual.value=!manual.value;},busy:()=>running.value,
}));
</script>

<template>
  <div v-if="groups.length>1" class="tc-node tc-tool-cluster" :data-tool-state="running?'running':failed?'fail':uncertain?'noted':'done' ">
    <ProcessHeading v-if="!inline" :view="heading"/>
    <NCollapseTransition :show="open">
      <div v-if="mounted" class="tc-tool-cluster-detail" :class="{'tc-process-detail':!inline}" :inert="!open">
        <NativeToolLine v-for="group in groups" :key="group.first?.id ?? group.reply?.id ?? group.key"
          :group="group" :shots="shots" :live="live&&!group.reply&&group.extra?.ok===undefined" :model="model" :hit="props.hit"/>
      </div>
    </NCollapseTransition>
  </div>
  <NativeToolLine v-else-if="groups[0]" :group="groups[0]" :shots="shots" :live="live" :model="model" :hit="props.hit"/>
</template>

<style scoped>
.tc-tool-cluster { min-width:0; }
.tc-tool-cluster-detail { display:grid; gap:var(--flow-gap); min-width:0; }
</style>
