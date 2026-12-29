<script setup lang="ts">
import {computed,ref,shallowRef,onMounted,onBeforeUnmount,type Directive} from "vue";
import {NDropdown,NTooltip} from "naive-ui";
import {GLYPHS} from "../../../../client/src/components/iconkit/glyphs";
import Glyph from "../../design/atoms/Glyph.vue";
import {views} from "../../core/collaboration";
import type {RoomsVM} from "../../native-desk/rooms";
import {useTeamSession,type TeamTab} from "./teamSession";
import type {TeamRoom} from "./team";
import TeamAvatar from "./TeamAvatar.vue";
import {examples} from "./collabPresets";
import {confirmDialog} from "../../design/confirmStore";
import TeamMessages from "./TeamMessages.vue";
import TeamPanel from "./TeamPanel.vue";
import TeamDecision from "./TeamDecision.vue";
import TeamComposer from "./TeamComposer.vue";
import RoomPanelFrame from "./RoomPanelFrame.vue";
import CollabRightWorkbench from "./CollabRightWorkbench.vue";
import ContentWidthResizer from "../session/ContentWidthResizer.vue";

const p=defineProps<{vm:RoomsVM;room:TeamRoom;narrow:boolean;open:boolean;dialog:boolean}>();
const emit=defineEmits<{toggle:[];close:[]}>();
const ctx=useTeamSession(p.vm,()=>p.room,()=>{if(!p.open)emit("toggle");},()=>{if(p.dialog)emit("close");});
const {vm}=p;
async function chooseExample(value:string){
  const room=p.room.id;
  if(vm.draft.value.trim()&&!await confirmDialog({message:"用这个示例替换当前输入的任务？"}))return;
  if(room!==p.room.id||p.room.archived||vm.entry.value!==room)return;
  vm.draft.value=value;
  ctx.focus();
}
const {s,page,failure,reading,canReadMore,older,earlierFailure}=vm;
const tabs=[["team","团队"],["activity","进展"],["workspace","工作区"],["history","记录"]] as const;
const options=computed(()=>[
  {key:"export",label:"导出已加载的关键消息",disabled:!ctx.rounds.length},
  {key:"all",label:"导出已加载的消息与交流",disabled:!ctx.rounds.length},
  {key:"settings",label:"协作设置"},
]);
function action(key:string){
  if(key==="settings"){s.openSettings("collaboration");return;}
  if(key==="export"||key==="all"){void ctx.exportText(key==="all");return;}
  ctx.go(key as TeamTab);
}
const visible=shallowRef(new Set<number>()),sizes=new Map<number,number>();
const nodes=new Set<HTMLElement>();
const rail=ref(348);
let observer:IntersectionObserver|undefined;
const vWindow:Directive<HTMLElement,number>={
  mounted(el){nodes.add(el);observer?.observe(el);},
  unmounted(el){nodes.delete(el);observer?.unobserve(el);},
};
onMounted(()=>{
  observer=new IntersectionObserver(entries=>{
    const next=new Set(visible.value);
    for(const entry of entries){
      const id=Number((entry.target as HTMLElement).dataset.slot);
      if(entry.isIntersecting)next.add(id);
      else{if(entry.boundingClientRect.height>0)sizes.set(id,entry.boundingClientRect.height);next.delete(id);}
    }
    if(next.size!==visible.value.size||[...next].some(id=>!visible.value.has(id)))visible.value=next;
  },{root:ctx.flow,rootMargin:"900px 0px"});
  for(const el of nodes)observer.observe(el);
});
onBeforeUnmount(()=>observer?.disconnect());
function render(id:number){return ctx.rounds.length<=36||ctx.latest?.id===id||visible.value.has(id);}
</script>
<template>
  <header class="co-head co2-head">
    <div class="co2-row co2-grow"><b class="co-clip">{{room.title||'新协作'}}</b>
      <NDropdown trigger="click" :options="options" @select="action">
        <button class="btn btn-ghost btn-sm btn-icon-only" aria-label="协作工具与历史"><Glyph :path="GLYPHS.more"/></button>
      </NDropdown>
    </div>
    <div class="co2-row co-head-actions">
      <NDropdown trigger="click" :options="views.map(([key,label])=>({key,label:(key===ctx.view?'✓  ':'')+label}))" @select="v=>ctx.view=v">
        <button type="button" class="btn btn-ghost btn-sm" aria-label="消息展示方式"><Glyph :path="GLYPHS.eye" :size="15"/>{{views.find(([k])=>k===ctx.view)?.[1]}}<Glyph path="m6 9 6 6 6-6" :size="13"/></button>
      </NDropdown>
      <button class="btn btn-ghost btn-sm" aria-label="查看团队" @click="ctx.go('team')"><span class="co2-stack"><TeamAvatar v-for="m in room.members.slice(0,4)" :key="m.member_id" :avatar="m.avatar" :size="23"/></span><span>{{room.members.length}} 人</span></button>
      <NTooltip><template #trigger><button class="btn btn-ghost btn-sm btn-icon-only" aria-label="切换协作工作台" :aria-expanded="open" @click="emit('toggle')"><Glyph path="M5 3h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2ZM15 3v18" :size="16"/></button></template>{{open?'关闭':'打开'}}工作台</NTooltip>
    </div>
  </header>
  <div class="co-shell-body co2-body">
    <div class="co-shell-main is-room co2-chat">
      <div v-if="failure||ctx.warning" class="co-shell-problem" role="alert">
        {{failure||ctx.warning}}<button class="btn btn-outline btn-sm" :disabled="reading" @click="ctx.warning='';vm.read()">刷新</button>
      </div>
      <ContentWidthResizer :scope="s" flow=".co-flow"/>
      <div :ref="el=>ctx.flow=el as HTMLElement" tabindex="0" class="co-flow" role="region" aria-label="协作对话" @scroll.passive="ctx.scroll">
        <div :ref="el=>ctx.container=el as HTMLElement" class="co-width co2-log">
          <button v-if="canReadMore" class="btn btn-ghost btn-sm" :disabled="older" @click="ctx.earlier">{{older?'正在读取…':'加载更早的对话'}}</button>
          <small v-if="earlierFailure">{{earlierFailure}}</small>
          <div v-if="page&&!ctx.rounds.length" class="co2-empty">
            <h2>{{room.archived?'这间协作已归档':'和团队开始协作'}}</h2>
            <span v-if="!room.archived">直接发给{{ctx.recipientText}}，或输入 @ 点名成员。</span>
            <div class="co2-empty-team">
              <button v-for="m in room.members" :key="m.member_id" type="button" class="btn btn-outline btn-md" @click="ctx.go('team',m.member_id)">
                <TeamAvatar :avatar="m.avatar" :size="32"/>
                <span><b>{{m.display_name}}</b> · {{m.role_name||'成员'}}<small>{{m.name||m.model}}</small></span>
                <small>{{m.model&&m.binding_revision?'已配置':'待配置'}}</small>
              </button>
            </div>
            <div v-if="!room.archived" class="co2-examples">
              <button v-for="[label,text] in examples" :key="label" class="btn btn-outline btn-sm" @click="chooseExample(text)">{{label}}</button>
            </div>
          </div>
          <div v-for="row in ctx.rounds" :key="row.id" v-memo="[row,render(row.id)]" v-window="row.id" :data-slot="row.id" :style="render(row.id)?undefined:{height:(sizes.get(row.id)??330)+'px'}">
            <TeamMessages v-if="render(row.id)" :ctx="ctx" :row="row"/>
          </div>
        </div>
      </div>
      <div class="co2-latest"><NTooltip v-if="!ctx.atEnd"><template #trigger><button class="btn btn-secondary btn-md btn-icon-only" aria-label="回到最新" @click="ctx.bottom"><Glyph path="M12 4v16m-6-6 6 6 6-6" :size="16"/></button></template>回到最新</NTooltip></div>
      <TeamDecision :ctx="ctx"/>
      <TeamComposer v-if="!room.archived" :ctx="ctx"/>
      <div v-else class="co2-row" style="justify-content:center;padding:10px 16px 14px;gap:10px">
        <small class="co2-hint" style="margin:0">协作已归档，恢复后可继续。</small>
        <button type="button" class="btn btn-secondary btn-sm" @click="vm.patch(room,{archived:false})">恢复协作</button>
      </div>
    </div>
    <div v-if="dialog&&!narrow" class="co-rail-placeholder" inert :style="{width:`min(${rail}px, calc(100% - 420px))`}"/>
    <RoomPanelFrame v-if="open" :dialog="dialog" :en="s.language==='en'" @close="emit('close')">
      <CollabRightWorkbench :vm="vm" :scope="s" :room="room" :page="page" :en="s.language==='en'" :in-dialog="dialog" :show-context="true" team-tools="overview"
        :can-edit="false" :can-export="!!ctx.rounds.length" :can-load-earlier="canReadMore" :earlier-busy="older"
        :on-jump-round="ctx.jump" :on-earlier="()=>vm.earlier(room)" @rail-resized="v=>rail=v" @export="ctx.exportText(false)"
       >
        <template #teamNav>
          <div class="co2-nav" role="group" aria-label="协作面板">
            <button v-for="[key,label] in tabs" :key="key" class="btn btn-sm" :class="ctx.tab===key?'btn-secondary':'btn-ghost'" :aria-label="label" :aria-pressed="ctx.tab===key" @click="ctx.go(key)">
              {{label}}
            </button>
          </div>
        </template>
        <template #teamPanel><TeamPanel :key="room.generation+':'+ctx.tab" :ctx="ctx"/></template>
      </CollabRightWorkbench>
    </RoomPanelFrame>
  </div>
</template>
