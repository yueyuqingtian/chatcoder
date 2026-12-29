<script setup lang="ts">
import {computed,nextTick,onMounted,ref,watch} from "vue";
import {NButton,NInput} from "naive-ui";
import type {NativeScope} from "../../native/scope";
import ChildInspector from "./ChildInspector.vue";
import {useChildScroll} from "./childScroll";
import Glyph from "../../design/atoms/Glyph.vue";
import {composerIcons as icons} from "../session/composerIcons";
import {SessionHeading,type Heading} from "../../plugins/titleBar";
import "../session/composer-parity.css";
import ChildHistoryFlow from "./ChildHistoryFlow.vue";
import {historyPort} from "./legacyHistory";
const {scope}=defineProps<{scope:NativeScope}>();
const p=historyPort(scope),{owner,title,lines,status,cursor,paging,failedPage}=p;
const {viewport,content,userIntent,onScroll}=useChildScroll(scope,owner,status);
function bindViewport(v:unknown){viewport.value=v instanceof HTMLElement?v:undefined;}
function bindContent(v:unknown){content.value=v instanceof HTMLElement?v:undefined;}
const back=ref<HTMLButtonElement>(),en=()=>scope.language==="en";
function leave(){
 const id=owner.value?.child;p.clear();
 void nextTick(()=>document.querySelector<HTMLElement>('.desk-sidebar [data-session-id="'+id+'"] .desk-open')?.focus({preventScroll:true}));
}
function key(e:KeyboardEvent){if(e.isComposing)return;if(e.key==="Escape"){e.preventDefault();e.stopPropagation();leave();}
 else if(e.ctrlKey||e.metaKey){if(!["c","a","f"].includes(e.key.toLowerCase())){e.preventDefault();e.stopPropagation();}}}
watch(()=>[scope.route,scope.sessionId,scope.projectId,scope.full,scope.commands,scope.projects,scope.sessions],()=>{
 const o=owner.value;if(o&&(!p.live(o)||scope.full||scope.commands))p.clear();
},{flush:"sync"});
watch(()=>owner.value?.child,()=>void nextTick(()=>back.value?.focus({preventScroll:true})),{immediate:true});
onMounted(()=>back.value?.focus({preventScroll:true}));
const {details,maximized,tab}=p;
function closeDetails(){p.closeDetails();void nextTick(()=>document.querySelector<HTMLButtonElement>(".wc-slot-panel button")?.focus({preventScroll:true}));}
const project=computed(()=>scope.projects.find(x=>x.id===owner.value?.project));
const heading=computed<Heading>(()=>({
 title:title.value||(en()?"Historical session":"历史子会话"),
 project:project.value?{label:project.value.path.replace(/\\/g,"/").split("/").filter(Boolean).at(-1)||project.value.name,path:project.value.path}:undefined,
 worktree:{label:"",hint:""},rename:{label:"",initial:null,end:()=>{}}
}));
</script>
<template>
  <section v-if="owner" class="left-history" :data-session-id="owner.child" :aria-label="en()?'Historical conversation':'历史子会话'" @keydown="key">
    <header class="titlebar native-title">
      <div class="titlebar-workspace" data-session="current">
        <div class="wb-pass wb-title-mount"><SessionHeading :model="heading"/></div>
        <button ref="back" type="button" class="btn btn-ghost btn-sm titlebar-btn lh-back" :aria-label="en()?'Return to workspace':'返回工作区'" :title="en()?'Return to workspace · Esc':'返回工作区 · Esc'" @click="leave"><Glyph path="m14 5-7 7 7 7" :size="14"/></button>
      </div>
      <div class="titlebar-mid"/>
    </header>
    <div class="child-workbench"><main v-show="!maximized" class="app-main" :aria-label="en()?'Workspace':'工作区'">
      <div class="native-chat chat-panel lh-chat">
        <div class="ntr"><div :ref="bindViewport" class="message-flow ntr-flow lh-scroll" tabindex="0" @scroll.passive="onScroll" @wheel.passive="userIntent" @touchstart.passive="userIntent" @pointerdown="userIntent" @keydown="userIntent" role="region" :aria-label="en()?'Conversation':'对话记录'">
         <div class="ntr-page" :ref="bindContent">
          <div v-if="status==='loading'" role="status">{{en()?'Loading…':'读取中…'}}</div>
          <div v-else-if="status==='error'" role="alert">{{en()?'History unavailable':'无法读取该历史会话'}}</div>
          <template v-else>
            <NButton v-if="cursor" size="small" quaternary :loading="paging" @click="p.more">{{en()?'Earlier messages':'更早的消息'}}</NButton>
            <p v-if="failedPage" role="status">{{en()?'Could not load earlier messages':'更早消息未能加载'}}</p>
            <p v-if="!lines.length">{{en()?'No messages':'没有可显示的消息'}}</p>
            <ChildHistoryFlow :child="owner.child" :lines="lines" :en="en()"/>
          </template>
         </div>
        </div></div>
        <!-- 只透传子域显示数据。不实例化可发送的编辑器，禁用项无父工作台处理器。 -->
        <div class="writing-surface child-composer" :data-session-id="owner.child">
          <section class="native-composer composer-main" :aria-label="en()?'Read-only composer':'只读输入区'">
            <div class="input-stack"><NInput type="textarea" readonly :bordered="false" :rows="2" :resizable="false" value="" :placeholder="en()?'This conversation is read only':'此历史子会话只读'" :input-props="{'aria-label':en()?'Read only':'历史子会话只读',class:'composer-input'}"/></div>
            <div class="composer-toolbar cc-toolbar native-compose-tools" data-mode="readonly">
              <span class="cc-plus-slot"><button disabled class="cc-plus" :aria-label="en()?'Add':'添加'"><Glyph path="M12 5v14M5 12h14" :size="14"/></button></span>
              <span class="cc-attach-slot"><button disabled class="cc-attach-btn" :aria-label="en()?'Attach':'附件'"><Glyph :path="icons.paperClip" :size="14"/></button></span>
              <button disabled class="cc-chip cc-mode-chip"><Glyph :path="icons.agent" :size="14"/>{{en()?'Agent':'智能体'}}</button>
              <button disabled class="cc-chip cc-approval-chip"><Glyph :path="icons.readonly" :size="14"/>{{en()?'Read only':'只读'}}</button>
              <span class="cc-toolbar-spacer"/><span class="cc-send-slot"><button disabled class="cc-send" :aria-label="en()?'Send unavailable':'不能发送'"><Glyph path="M12 19V5m-6 6 6-6 6 6" :size="16"/></button></span>
            </div>
          </section>
          <div class="cc-under"><div class="cc-under-left"><span class="cc-ws is-locked"><Glyph :path="icons.folder" :size="14"/><span class="cc-ws-name">{{project?.name}}</span></span></div></div>
        </div>
      </div>
    </main><ChildInspector v-if="details&&status==='ready'" :owner="owner" :en="en()" :wide="maximized" v-model:section="tab" @invalid="o=>{if(o===owner)p.invalidate(owner)}" @close="closeDetails"/></div>
  </section>
</template>
<style scoped>
.left-history{display:flex;flex:1;flex-direction:column;min-height:0;min-width:0;height:100%;color:var(--text-1);background:var(--graphite-center-bg,var(--bg-panel))}
.child-workbench{display:flex;position:relative;container-type:inline-size;flex:1;min-height:0;min-width:0}.child-workbench>.app-main{flex:1;min-width:0}.lh-scroll{overflow-y:auto;overflow-anchor:none}.child-composer :disabled{cursor:default}
.child-composer .cc-chip{display:inline-flex;align-items:center;gap:4px;border:none;background:transparent;color:var(--text-2)}
.left-history>.titlebar{background:var(--graphite-center-canvas,var(--bg-panel))}.lh-back:focus-visible{outline:2px solid var(--world-ring);outline-offset:-2px}
</style>
