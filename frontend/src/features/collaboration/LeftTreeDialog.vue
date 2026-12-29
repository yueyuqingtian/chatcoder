<script setup lang="ts">
import {computed,onBeforeUnmount,onMounted,ref,watch} from "vue";
import {NModal,NButton,NInput,NCheckbox} from "naive-ui";
import {api,type RepoCandidate} from "../../../../client/src/api/client";
import type {RoomsVM} from "../../native-desk/rooms";
import type {Room} from "../../../../client/src/components/collaboration/model";
const p=defineProps<{vm:RoomsVM;pid:number;room?:Room}>();
const emit=defineEmits<{close:[];created:[room:Room,id:number]}>();
const name=ref(""),branch=ref(""),list=ref<RepoCandidate[]>([]),picked=ref<string[]>([]),error=ref(""),loading=ref(true),busy=ref(false),dispatched=ref(false);
let live=true,ticket=0;const stop=new AbortController();
const project=computed(()=>p.vm.s.projects.find(v=>v.id===p.pid&&!v.archived&&!v.is_worktree));
const valid=()=>live&&p.vm.s.route==="collaboration"&&!!project.value&&p.vm.s.profile?.git!==false&&
 (!p.room||p.vm.rooms.value.some(r=>r.id===p.room!.id&&r.project===p.pid&&!r.archived));
const usable=computed(()=>list.value.filter(r=>r.has_commits));
const branchOk=computed(()=>!branch.value.trim()||/^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(branch.value.trim())&&!/(\.\.|\/\/|\.lock(?:\/|$)|[./]$)/.test(branch.value.trim()));
const ready=computed(()=>valid()&&!loading.value&&!busy.value&&!dispatched.value&&branchOk.value&&picked.value.length>0&&picked.value.every(k=>usable.value.some(r=>r.path===k)));
async function load(){
 const visit=++ticket;loading.value=true;error.value="";list.value=[];picked.value=[];
 try{const rows=await api.listRepoCandidates(p.pid,stop.signal,"refresh");
  if(!valid()||visit!==ticket)return;
  if(!Array.isArray(rows)||rows.some(r=>!r||typeof r.path!=="string"||typeof r.has_commits!=="boolean")||new Set(rows.map(r=>r.path)).size!==rows.length)throw Error();
  list.value=rows;picked.value=rows.filter(r=>r.has_commits).map(r=>r.path);
 }catch{if(live&&visit===ticket)error.value="仓库未读入，请重试。";}finally{if(live&&visit===ticket)loading.value=false;}
}
function toggle(path:string,on:boolean){if(!busy.value&&usable.value.some(r=>r.path===path))picked.value=on?[...new Set([...picked.value,path])]:picked.value.filter(k=>k!==path);}
async function create(){
 if(!ready.value)return;busy.value=true;error.value="";dispatched.value=true;
 // 创建已可能落盘，回执不确定时不再次发送。真实父项目、实际新分支和使用范围必须读回。
 try{const previous=new Set(p.vm.s.projects.map(proj=>proj.id));
  const result=await api.createWorktreeForProject(p.pid,{name:name.value.trim()||undefined,branch:branch.value.trim()||undefined,repos:[...picked.value]});
  if(!live)return;
  if(!result?.ok||!Number.isSafeInteger(result.project_id)||result.project_id<=0||previous.has(result.project_id)||!result.path||!result.branch)throw Error();
  await p.vm.s.reload();if(!valid())return;
  const created=p.vm.s.projects.find(t=>t.id===result.project_id&&t.is_worktree&&t.parent_project_id===p.pid&&t.path===result.path&&t.worktree_branch===result.branch&&!t.archived);
  if(!created)throw Error();
  if(p.room)emit("created",p.room,created.id);else {p.vm.editRoom(true,created.id);}
  emit("close");
 }catch{if(live)error.value="创建结果待核对。请查看项目列表；本窗口不会重复提交。";}finally{if(live)busy.value=false;}
}
watch(()=>[p.vm.s.route,p.vm.entry.value,p.vm.s.projectId],()=>{live=false;stop.abort();emit("close");},{flush:"sync"});
onMounted(load);onBeforeUnmount(()=>{live=false;stop.abort();});
</script>
<template>
 <NModal :show="true" preset="dialog" title="创建工作树" :mask-closable="!busy" :close-on-esc="!busy" :closable="!busy" @update:show="v=>!v&&!busy&&emit('close')">
  <div class="left-tree-form">
   <p>基于「{{project?.name||project?.path}}」创建</p>
   <p v-if="room">在独立工作树中沿用成员和模型。原会话与未提交改动不会迁移。</p>
   <label>工作树名称<NInput v-model:value="name" :disabled="busy||dispatched" placeholder="可选"/></label>
   <label>分支名称<NInput v-model:value="branch" :disabled="busy||dispatched" placeholder="自动生成"/></label>
   <p v-if="!branchOk" role="alert">分支名格式不正确。</p>
   <div v-if="loading">正在读取仓库…</div>
   <div v-else-if="usable.length>1" class="left-tree-repos"><NCheckbox v-for="r in list" :key="r.path" :checked="picked.includes(r.path)" :disabled="busy||dispatched||!r.has_commits" @update:checked="on=>toggle(r.path,on)">{{r.name}} · {{r.branch||'当前分支'}}</NCheckbox></div>
   <p v-else-if="usable[0]">{{usable[0].name}} · {{usable[0].branch||'当前分支'}}</p><p v-else-if="!error">没有可用于创建工作树的已提交仓库。</p>
   <p v-if="error" role="alert">{{error}} <NButton v-if="!dispatched" quaternary @click="load">重试</NButton></p>
  </div>
  <template #action><NButton :disabled="busy" @click="emit('close')">取消</NButton><NButton type="primary" :disabled="!ready" :loading="busy" @click="create">创建工作树</NButton></template>
 </NModal>
</template>
<style scoped>.left-tree-form,.left-tree-form label,.left-tree-repos{display:grid;gap:var(--sp-2,8px)}.left-tree-form{gap:var(--sp-4,14px)}p{margin:0;color:var(--text-2)}[role=alert]{color:var(--error)}</style>
