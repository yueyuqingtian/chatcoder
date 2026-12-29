<script setup lang="ts">
import {computed,nextTick,onBeforeUnmount,ref,shallowRef,watch} from "vue";
import {NButton,NInput,NModal} from "naive-ui";
import FloatingPanel from "../design/FloatingPanel.vue";
import {ApiError,api,type GitBranchesOut,type GitCardRepoOut,type GitLogEntry} from "../../../client/src/api/client";
import {layoutGraph} from "../../../client/src/components/chat/toolcard/gitGraph";
import {GLYPHS} from "../../../client/src/components/iconkit/glyphs";
import Glyph from "../design/atoms/Glyph.vue";
import {writeClipboardText} from "../core/clipboard";

const p=defineProps<{anchor:HTMLButtonElement|null;show:boolean;repos:GitCardRepoOut[];currentRepo:string;
  files?:number;project:number;sid:number;eligible:()=>boolean;canWrite:boolean}>();
const emit=defineEmits<{close:[];refresh:[];manage:[];notice:[message:string];selectRepo:[repo:string]}>();
const rel=ref(p.currentRepo),query=ref(""),active=ref(0),menu=ref<HTMLElement>(),listEl=ref<HTMLElement>();
// plan-1223-subagent-pop-1：贴整张工具卡左缘弹出，由 FloatingPanel 实测尺寸、翻转与动态钳位，不再硬写宽高与 flip=false。
const cardEdge=computed<HTMLElement|null>(()=>(p.anchor?.closest(".tcard-shell") as HTMLElement|null)??p.anchor);
const ignoreAnchors=()=>[p.anchor];
const repo=computed(()=>p.repos.find(r=>r.rel===rel.value));
const uncommitted=computed(()=>Number.isFinite(p.files)?Number(p.files):Number(repo.value?.files??0));
const branches=shallowRef<GitBranchesOut>(),message=ref(""),loading=ref(false),busy=ref(false),busyBranch=ref("");
const REMOTE_LIMIT=20,REMOTE_SEARCH_LIMIT=50;
const split=computed(()=>{
  const q=query.value.trim().toLowerCase(),local=branches.value?.local??[],names=new Set(local.map(r=>r.name));
  const hit=(n:string)=>!q||n.toLowerCase().includes(q);
  const locals=local.filter(r=>hit(r.name)).map(r=>({name:r.name,current:r.current,remote:false}));
  const remotes=(branches.value?.remote??[])
    .filter(r=>!r.name.endsWith("/HEAD")&&hit(r.name)&&!names.has(r.name.split("/").slice(1).join("/")))
    .slice(0,q?REMOTE_SEARCH_LIMIT:REMOTE_LIMIT)
    .map(r=>({name:r.name,current:false,remote:true}));
  return {locals,remotes,flat:[...locals,...remotes]};
});
type Owner={id:number;sid:number;rel:string;oid:string|null};
type Attempt={owner:Owner;target:string};
const dialog=ref<"new"|"dirty"|"graph"|null>(null),name=ref(""),detail=ref("");
const dirty=shallowRef<{owner:Owner;branch:string;files:string[]}>(),pending=shallowRef<Attempt>();
const commits=shallowRef<GitLogEntry[]>([]),graphLoading=ref(false),more=ref(true),graph=computed(()=>layoutGraph(commits.value));
const lane=(i:number)=>8+12*i, pageSize=40;
let listRead:AbortController|undefined,graphRead:AbortController|undefined,alive=true;
const owner=():Owner|undefined=>alive&&p.eligible()&&repo.value
  ?{id:p.project,sid:p.sid,rel:repo.value.rel,oid:repo.value.oid}:undefined;
const scope=(c:Owner)=>({repo:c.rel,sessionId:c.sid});
function same(c:Owner){const v=owner();return !!v&&v.id===c.id&&v.sid===c.sid&&v.rel===c.rel;}
function close(restore=false){
  emit("close");if(restore)void nextTick(()=>p.anchor?.focus({preventScroll:true}));
}
function key(e:KeyboardEvent){
  if(!p.show||e.defaultPrevented||e.isComposing||e.keyCode===229)return;
  if(!menu.value?.contains(e.target as Node))return;
  const flat=split.value.flat;
  if(e.key==="ArrowDown"||e.key==="ArrowUp"){
    if(!flat.length)return;
    e.preventDefault();
    active.value=e.key==="ArrowDown"?(active.value+1)%flat.length:(active.value-1+flat.length)%flat.length;
    void nextTick(()=>listEl.value?.querySelector<HTMLElement>(`[data-idx="${active.value}"]`)?.scrollIntoView({block:"nearest"}));
  }else if(e.key==="Enter"&&(e.target as HTMLElement)?.tagName==="INPUT"){
    const it=flat[active.value];
    if(it&&!it.current&&!busy.value&&!pending.value&&p.canWrite){e.preventDefault();void write("checkout",it.name);}
  }
}
async function list(){
  const c=owner();if(!c||!p.show)return;
  listRead?.abort();const read=listRead=new AbortController();
  branches.value=undefined;loading.value=true;message.value="";
  try{
    const v=await api.gitBranches(c.id,{...scope(c),signal:read.signal,freshness:"refresh"});
    if(!read.signal.aborted&&same(c)&&p.show){
      if(!Array.isArray(v.local)||!Array.isArray(v.remote))throw Error();
      branches.value=v;
      active.value=Math.max(0,split.value.flat.findIndex(b=>!b.current));
    }
  }catch(err){if(!read.signal.aborted&&same(c)&&p.show)message.value=err instanceof ApiError?err.message:"无法读取分支，请重试。";}
  finally{if(!read.signal.aborted)loading.value=false;}
}
watch(query,()=>{active.value=Math.max(0,split.value.flat.findIndex(b=>!b.current));});
watch(menu,element=>{
  if(element&&p.show)element.querySelector<HTMLInputElement>("input")?.focus({preventScroll:true});
},{flush:"post"});
watch(()=>p.show,(shown)=>{
  if(!shown){listRead?.abort();return;}
  if(!pending.value)rel.value=p.currentRepo;
  query.value="";void list();
});
watch(()=>[p.project,p.sid],()=>{close();dialog.value=null;pending.value=undefined;});
watch(repo,r=>{if(!r){close();dialog.value=null;}});
onBeforeUnmount(()=>{alive=false;listRead?.abort();graphRead?.abort();});
function pickRepo(v:string){
  if(!p.repos.some(row=>row.rel===v))return;
  rel.value=v;query.value="";message.value="";emit("selectRepo",v);void list();
}
function showDialog(kind:"new"|"graph"){
  if(!owner()||kind==="new"&&(!p.canWrite||pending.value))return;
  detail.value=name.value="";dialog.value=kind;close();
  if(kind==="graph"){commits.value=[];more.value=true;void loadGraph();}
}
function dismiss(){
  if(!busy.value){
    graphRead?.abort();graphLoading.value=false;dialog.value=null;detail.value="";
    void nextTick(()=>p.anchor?.focus({preventScroll:true}));
  }
}
function modalEscape(e:KeyboardEvent){
  if(!dialog.value||e.key!=="Escape"||e.isComposing||e.keyCode===229)return;
  e.preventDefault();e.stopPropagation();dismiss();
}
watch(dialog,(value,_,cleanup)=>{
  if(!value)return;
  window.addEventListener("keydown",modalEscape,true);
  cleanup(()=>window.removeEventListener("keydown",modalEscape,true));
});
function say(text:string){message.value=detail.value=text;}
async function readBack(a:Attempt){
  const v=await api.gitStatus(a.owner.id,{...scope(a.owner),freshness:"refresh"});
  return same(a.owner)&&v.branch===a.target&&!v.detached;
}
async function verify(){
  const a=pending.value;if(!a||!same(a.owner)||busy.value)return;
  busy.value=true;
  try{
    if(!await readBack(a)){say("未核对到目标分支，请进 Git 面板检查当前仓库；不会重发。");return;}
    pending.value=undefined;emit("notice","已核对当前分支 "+a.target);emit("refresh");
    busy.value=false;dismiss();close(true);
  }catch(e){if(same(a.owner))say(e instanceof Error&&e.message.trim()?`暂时无法读取当前分支：${e.message.trim()}`:"暂时无法读取当前分支，请稍后复核。");}
  finally{busy.value=false;}
}
const valid=computed(()=>{
  const v=name.value.trim();
  return /^[A-Za-z0-9._/-]{1,200}$/.test(v)&&!v.startsWith("-")&&!v.endsWith(".")&&!v.includes("..")
    &&!v.split("/").some(part=>!part||part.startsWith(".")||part.endsWith(".lock"));
});
async function write(type:"create"|"checkout",target:string,stash=false){
  const c=stash?dirty.value?.owner:owner();
  if(!c||!same(c)||c.oid!==repo.value?.oid||!p.canWrite||busy.value||pending.value)return;
  const local=branches.value?.local.find(r=>r.name===target&&!r.current),remote=branches.value?.remote.find(r=>r.name===target&&!r.name.endsWith("/HEAD"));
  if(type==="create"?!valid.value:!local&&!remote)return;
  const expect=type==="checkout"&&!local&&remote?remote.name.split("/").slice(1).join("/"):target;
  const attempt={owner:c,target:expect};
  busy.value=true;busyBranch.value=target;say("");
  let writeStarted=false,ack=false;
  try{
    if(stash){
      const state=await api.gitStatus(c.id,{...scope(c),freshness:"refresh"});
      const files=new Set([...state.staged,...state.unstaged,...state.untracked].map(row=>row.path));
      if(!same(c)||state.oid!==c.oid||state.conflicts.length||!dirty.value||
        [...files].some(path=>!dirty.value?.files.includes(path))){
        say("工作区范围已变化，请在 Git 面板重新核对。没有提交贮藏或切换。");return;
      }
    }
    if(!same(c)||c.oid!==repo.value?.oid||!p.canWrite)return;
    writeStarted=true;
    const out=await api.gitBranch(c.id,type,target,stash?{onDirty:"stash"}:{},scope(c));
    if(!same(c))return;
    if(out.ok&&out.switched===false&&out.reason==="dirty"){
      if(stash){emit("refresh");say("未切换。请在 Git 面板核对贮藏和未提交改动。");return;}
      dirty.value={owner:c,branch:target,files:Array.isArray(out.files)?[...new Set(out.files.filter(v=>typeof v==="string"))]:[]};
      dialog.value="dirty";close();return;
    }
    ack=out.ok===true&&out.switched===true&&(type!=="create"||out.created===true);
    if(!ack||!await readBack(attempt)){
      if(same(c)){pending.value=attempt;say("未能确认目标分支。可核对当前状态，不会重发。");}return;
    }
    emit("notice",out.conflict?"已切到 "+expect+"，恢复贮藏时出现冲突，请到 Git 面板处理。":
      out.stashed?"已切到 "+expect+"。"+(out.output||"请在 Git 面板核对贮藏。"):"已切换到 "+expect);
    emit("refresh");busy.value=false;dismiss();close(true);
  }catch(err){
    if(!same(c))return;
    if(!writeStarted){say(err instanceof Error&&err.message.trim()?`无法读取工作区（${err.message.trim()}），本次没有提交贮藏或切换。`:"无法读取工作区，本次没有提交贮藏或切换。");return;}
    if(!ack&&!stash&&err instanceof ApiError&&err.status>=400&&err.status<500&&err.status!==408)say(err.message);
    else{pending.value=attempt;say("分支结果未确认。请先核对，不会重发。");}
  }finally{busy.value=false;busyBranch.value="";}
}
async function loadGraph(){
  const c=owner();if(!c||dialog.value!=="graph"||graphLoading.value||!more.value)return;
  graphRead?.abort();const read=graphRead=new AbortController();
  graphLoading.value=true;detail.value="";
  try{
    const rows=await api.gitLog(c.id,pageSize,commits.value.length,{...scope(c),signal:read.signal,freshness:"refresh"});
    if(read.signal.aborted||!same(c)||dialog.value!=="graph")return;
    if(!Array.isArray(rows)||rows.some(r=>!Array.isArray(r.parents)||!Array.isArray(r.refs)))throw Error();
    const existing=new Set(commits.value.map(r=>r.sha));
    if(rows.some(row=>existing.has(row.sha))){more.value=false;detail.value="提交历史已变化，请关闭图谱后重新打开。";return;}
    commits.value=[...commits.value,...rows];more.value=rows.length===pageSize;
  }catch(e){if(!read.signal.aborted&&same(c))detail.value=e instanceof Error&&e.message.trim()?`无法读取提交历史：${e.message.trim()}`:"无法读取提交历史，请重试。";}
  finally{if(!read.signal.aborted)graphLoading.value=false;}
}
async function copy(row:GitLogEntry){
  const ok=await writeClipboardText(row.sha);
  emit("notice",ok?"已复制提交号 "+row.short:"无法复制提交号。");
}
</script>

<template>
  <!-- plan-1223-subagent-pop-1：移除 NPopover raw 内嵌 .ui-pop（会塌缩为 0x0 致 translateX(-100%) 失效），统一走 FloatingPanel -->
  <FloatingPanel :open="show" :anchor="cardEdge" :edge="cardEdge" side="left" align="start" :gap="10"
    :max-height="520" unstyled :constrain-height="true" :ignore="ignoreAnchors"
    initial-focus="input" aria-label="切换分支" @close="close($event)" @keydown="key">
    <div ref="menu" class="tcard-branch-pop cc-br-pop" role="dialog" aria-label="切换分支">
      <div class="tcard-br">
        <div v-if="repos.length>1" class="tcard-br-repos" role="tablist" aria-label="选择仓库">
          <button v-for="r in repos" :key="r.rel||'root'" type="button" role="tab"
            :aria-selected="r.rel===rel" :disabled="busy||!!pending"
            class="tcard-br-repo" :class="{'is-on':r.rel===rel}" @click="pickRepo(r.rel)">
            {{r.name}}
          </button>
        </div>

        <div class="tcard-br-search">
          <NInput v-model:value="query" size="small" clearable placeholder="搜索分支"
            :input-props="{'aria-label':'搜索分支'}">
            <template #prefix>
              <Glyph :path="GLYPHS.search" :size="14"/>
            </template>
          </NInput>
        </div>

        <div ref="listEl" class="tcard-br-list" role="listbox" aria-label="分支">
          <div v-if="message" class="tcard-br-note is-error" role="alert">{{message}}</div>
          <div v-if="loading" class="tcard-br-note" role="status">正在读取分支…</div>
          <template v-else-if="branches">
            <div v-if="!split.flat.length" class="tcard-br-note">
              {{query.trim()?"没有匹配「"+query.trim()+"」的分支":"暂无分支"}}
            </div>
            <template v-else>
              <div class="tcard-br-cap">分支</div>
              <button v-for="(b,i) in split.locals" :key="'l:'+b.name" type="button" role="option"
                :aria-selected="b.current" :data-idx="i"
                class="tcard-br-item" :class="{'is-current':b.current,'is-active':i===active}"
                :disabled="b.current||busy||!!pending||!canWrite"
                @mousemove="active=i" @click="write('checkout',b.name)">
                <span class="tcard-br-ic"><Glyph :path="GLYPHS.branches" :size="15"/></span>
                <span class="tcard-br-main">
                  <span class="tcard-br-name">{{b.name}}</span>
                  <span v-if="b.current" class="tcard-br-sub">
                    {{uncommitted>0?"未提交的更改："+uncommitted+" 个文件":"没有未提交的更改"}}
                  </span>
                </span>
                <span v-if="b.current" class="tcard-br-check"><Glyph :path="GLYPHS.check" :size="14"/></span>
                <span v-else-if="busyBranch===b.name" class="tcard-br-busy">切换中…</span>
              </button>
              <template v-if="split.remotes.length">
                <div class="tcard-br-cap">远程分支</div>
                <button v-for="(b,i) in split.remotes" :key="'r:'+b.name" type="button" role="option"
                  :aria-selected="false" :data-idx="split.locals.length+i"
                  class="tcard-br-item" :class="{'is-active':split.locals.length+i===active}"
                  :disabled="busy||!!pending||!canWrite"
                  @mousemove="active=split.locals.length+i" @click="write('checkout',b.name)">
                  <span class="tcard-br-ic"><Glyph :path="GLYPHS.branches" :size="15"/></span>
                  <span class="tcard-br-main">
                    <span class="tcard-br-name">{{b.name}}</span>
                  </span>
                  <span v-if="busyBranch===b.name" class="tcard-br-busy">切换中…</span>
                </button>
              </template>
            </template>
          </template>
          <div v-else class="tcard-br-note">
            <NButton size="tiny" secondary @click="list">重新读取分支</NButton>
          </div>
          <div v-if="!canWrite" class="tcard-br-note" role="status">当前工作区仅可查看分支。</div>
        </div>

        <div class="tcard-br-foot">
          <button v-if="pending" type="button" class="tcard-br-act" :disabled="busy" @click="verify">
            <span class="tcard-br-ic"><Glyph :path="GLYPHS.check" :size="15"/></span>
            <span>核对结果</span>
          </button>
          <button v-else type="button" class="tcard-br-act" :disabled="!canWrite||busy" @click="showDialog('new')">
            <span class="tcard-br-ic"><Glyph :path="GLYPHS.plus" :size="15"/></span>
            <span>创建并检出新分支…</span>
          </button>
          <button type="button" class="tcard-br-act" @click="showDialog('graph')">
            <span class="tcard-br-ic"><Glyph :path="GLYPHS.nodeIndex" :size="15"/></span>
            <span>Git 图谱</span>
          </button>
        </div>
      </div>
    </div>
  </FloatingPanel>
  <NModal :show="!!dialog" preset="card" :title="dialog==='graph'?'Git 图谱':dialog==='new'?'新建分支':'切换分支前核对改动'"
    :closable="!busy" :mask-closable="!busy" :close-on-esc="!busy" :style="{width:dialog==='graph'?'min(780px,94vw)':'min(480px,94vw)'}"
    @update:show="v=>{if(!v)dismiss()}">
    <div class="cc-branch-dialog">
      <small v-if="repo">{{repo.name}} · {{repo.branch||repo.oid?.slice(0,8)||'HEAD'}}</small>
      <p v-if="detail" role="alert">{{detail}}</p>
      <template v-if="dialog==='new'">
        <label>名称<NInput v-model:value="name" placeholder="如 feat/new-ui" :disabled="busy||!!pending"
          :input-props="{'aria-label':'新分支名称'}" @keydown.enter.exact.stop.prevent="write('create',name.trim())"/></label>
        <p v-if="name&&!valid" role="alert">分支名称格式不正确。</p>
        <p>以当前提交为起点创建分支，并切换工作区。</p>
      </template>
      <template v-else-if="dialog==='dirty'&&dirty">
        <p>仍有未提交改动。可尝试贮藏后切到「{{dirty.branch}}」，切换后可能需要处理冲突。</p>
        <ul class="cc-branch-file-list"><li v-for="file in dirty.files" :key="file">{{file}}</li></ul>
        <small>新版不会在此直接放弃文件。如需放弃，请到 Git 面板明确选择文件。</small>
      </template>
      <template v-else-if="dialog==='graph'">
        <div class="cc-branch-graph" tabindex="0" aria-label="带泳道的提交记录">
          <button v-for="(r,i) in graph.rows" :key="r.sha" type="button" class="cc-graph-row"
            :title="commits[i].subject+' · '+commits[i].author+' · '+commits[i].date"
            :aria-label="'复制提交号 '+commits[i].short+'：'+commits[i].subject" @click="copy(commits[i])">
            <svg :width="lane(graph.maxLanes)" height="28" aria-hidden="true" focusable="false">
              <template v-for="(track,j) in r.top" :key="'t'+j">
                <path v-if="track" :d="'M'+lane(j)+' 0 Q'+lane(j)+' 7 '+lane(r.merges.includes(j)?r.lane:j)+' 14'"/>
              </template>
              <template v-for="(track,j) in r.bottom" :key="'b'+j">
                <path v-if="track" :d="'M'+lane(r.links.includes(j)?r.lane:j)+' 14 Q'+lane(j)+' 21 '+lane(j)+' 28'"/>
              </template>
              <circle :cx="lane(r.lane)" cy="14" r="3.5"/>
            </svg>
            <span class="cc-graph-main"><small v-for="tag in commits[i].refs.slice(0,3)" :key="tag.kind+tag.name">{{tag.name}}</small>
              <span>{{commits[i].subject}}</span></span>
            <code>{{commits[i].short}}</code>
          </button>
        </div>
        <p v-if="graphLoading" role="status">正在读取提交…</p>
        <p v-else-if="!commits.length&&!detail">没有提交记录。</p>
      </template>
    </div>
    <template #footer>
      <div class="cc-branch-actions cc-branch-dialog-actions">
        <NButton size="small" :disabled="busy" @click="dismiss()">{{dialog==='graph'?'关闭':'取消'}}</NButton>
        <NButton v-if="dialog==='graph'&&more" size="small" :loading="graphLoading" @click="loadGraph">加载更多</NButton>
        <template v-else-if="dialog!=='graph'">
          <NButton v-if="pending" size="small" :loading="busy" @click="verify">核对结果</NButton>
          <NButton v-else-if="dialog==='new'" size="small" type="primary" :loading="busy" :disabled="!valid" @click="write('create',name.trim())">创建并切换</NButton>
          <template v-else-if="dirty">
            <NButton size="small" :disabled="busy" @click="dismiss();emit('manage')">在 Git 面板处理</NButton>
            <NButton size="small" type="primary" :loading="busy" :disabled="!canWrite" @click="write('checkout',dirty.branch,true)">贮藏后切换</NButton>
          </template>
        </template>
      </div>
    </template>
  </NModal>
</template>
<style scoped>
.cc-br-pop{display:flex;flex-direction:column;background:var(--bg-elevated);border:1px solid var(--border);border-radius:var(--r-pop);box-shadow:var(--shadow-pop,var(--shadow-md));overflow:hidden;width:min(304px,calc(100vw - 24px));max-height:inherit}
.cc-br-pop .tcard-br{display:flex;flex-direction:column;min-height:0;max-height:inherit}
.cc-br-pop .tcard-br-list{min-height:0;overflow:auto;overscroll-behavior:contain}
.cc-br-pop .tcard-br-search :deep(.n-input){--n-border:1px solid transparent;--n-border-hover:1px solid transparent;--n-border-focus:1px solid transparent;--n-box-shadow-focus:none;--n-color:transparent;--n-color-focus:transparent}
.cc-br-pop .tcard-br-search :deep(.n-input__prefix){color:var(--text-3);margin-right:6px}
.cc-branch-actions{display:flex;align-items:center;flex-wrap:wrap;gap:var(--sp-2,8px)}
.cc-branch-dialog{display:grid;gap:var(--sp-2,8px);min-width:0;overflow-wrap:anywhere}
.cc-branch-dialog-actions{justify-content:flex-end}
.cc-branch-file-list{max-height:26vh;overflow:auto}
.cc-branch-graph{max-height:min(52vh,520px);overflow:auto}
.cc-graph-row{display:flex;align-items:center;gap:var(--sp-2,8px);min-height:28px;width:100%;text-align:start;background:none;border:0;color:inherit}
.cc-graph-row:hover{background:var(--bg-hover)}
.cc-graph-row svg{color:var(--world-ring,var(--text-2));flex:none}
.cc-graph-row svg path{fill:none;stroke:currentColor;stroke-width:1.5}
.cc-graph-row svg circle{fill:currentColor}
.cc-graph-main{display:flex;align-items:center;gap:var(--sp-1,4px);min-width:0;flex:1}
.cc-graph-main>span,.cc-graph-main>small{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.cc-graph-main>small{background:var(--bg-hover);padding-inline:3px;border-radius:var(--r-sm)}
.cc-graph-row code{color:var(--text-2)}
</style>
