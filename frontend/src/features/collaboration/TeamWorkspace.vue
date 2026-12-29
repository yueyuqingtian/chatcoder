<script setup lang="ts">
import {computed,defineAsyncComponent,ref,onBeforeUnmount} from "vue";
import type {NativeReference,NativeScope} from "../../native/scope";
import type {Destination,Launch} from "../../native-inspector/link";
import {changedFiles} from "./collabProcessAdapter";
import type {TeamSession} from "./teamSession";
const Files=defineAsyncComponent(()=>import("../inspector/FilesPanel.vue"));
const Git=defineAsyncComponent(()=>import("../inspector/GitInspector.vue"));
const p=defineProps<{ctx:TeamSession}>();
const {vm}=p.ctx;
const {id,project,generation}=p.ctx.room;
const path=vm.s.projects.find(row=>row.id===project&&!row.archived)?.path;
const owner={sessionId:null,projectId:project};
const request=ref<Destination>();
const valid=ref(true);
onBeforeUnmount(()=>{valid.value=false;});
const target=computed(()=>{
  const active=vm.active.value;
  if(!valid.value||!path||vm.s.route!=="collaboration"||vm.restoredHistory.value||!active||active.id!==id||
    active.project!==project||!("generation" in active)||active.generation!==generation||p.ctx.room.generation!==generation)return;
  return vm.s.projects.find(row=>row.id===project&&!row.archived&&row.path===path);
});
const files=computed(()=>changedFiles(p.ctx.latest,p.ctx.eventRows));
function attach(item:NativeReference){
  if(!target.value||p.ctx.room.archived)return false;
  if(item.kind!=="file"){vm.s.notify("请选中具体文件后引用。");return false;}
  if(vm.stagedPaths.value.includes(item.value)){vm.s.notify("此文件已经在引用中。");return true;}
  if(vm.stagedPaths.value.length+vm.stagedSessions.value.length>=8){vm.s.notify("引用已达到 8 项，请先移除一项。");return false;}
  vm.stagedPaths.value.push(item.value);
  vm.s.notify("已添加到本轮资料，发送前请确认接收人。");
  p.ctx.requestFocus();return true;
}
// plan-core4-1228：显式传入房间项目，读写前沿用原控制器的实时归属复查。主项目、主会话和输入框均不变。
const local:NativeScope=Object.create(vm.s,{
  projectId:{get:()=>target.value?.id??null},sessionId:{value:null},sessions:{value:[]},
  addReference:{get:()=>target.value&&!p.ctx.room.archived?attach:undefined},onSession:{value:undefined},
});
const launch:Launch=(key,reason)=>{
  if(!target.value)return;
  if(key==="files")request.value={kind:key,sequence:(request.value?.sequence??0)+1,path:reason?.path};
  if(key==="files"||key==="git")p.ctx.workspaceTab=key;
  else vm.s.notify("该工具仅可在主工作区打开。");
};
</script>
<template>
  <section class="co2-space">
    <div class="co2-rail-top">
      <div class="co2-segments" role="group" aria-label="工作区内容">
        <button v-for="[key,label] in [['files','文件'],['git','Git']] as const" :key="key" class="btn btn-ghost btn-sm"
          :aria-pressed="ctx.workspaceTab===key" @click="ctx.workspaceTab=key">{{label}}<span v-if="key==='files'&&files.size">{{files.size}}</span></button>
      </div>
      <div class="co2-row"><small class="co2-grow co-clip">{{target?.name}}</small><small>本轮改动 {{files.size}} 个文件</small></div>
    </div>
    <p v-if="!target" class="co-wb-empty">关联项目已归档、移除或路径已变更，请重新打开房间核对。</p>
    <div v-else-if="ctx.workspaceTab==='files'" class="co-wb-files">
      <Files :key="generation+':'+project" :scope="local" kind="files" :owner="owner" visible :request="request" :launch="launch"/>
    </div>
    <div v-else class="co-wb-git"><Git :key="generation+':'+project" :scope="local" kind="git" :owner="owner" visible :launch="launch"/></div>
  </section>
</template>
