<script setup lang="ts">
import {computed,nextTick,onBeforeUnmount,onMounted,ref,shallowRef,watch} from "vue";
import {NCollapseTransition,NPopover,NTooltip} from "naive-ui";
import {hydrateToolCardPrefs,saveToolCardForm,saveToolCardSection,toolCardState} from "../../../client/src/store/toolCard.vanilla";
import {pickForm,isCardForm} from "../../../client/src/components/chat/toolcard/useToolCardFit";
import {GLYPHS} from "../../../client/src/components/iconkit/glyphs";
import {ToolPreferences} from "../plugins/toolPreferences";
import {prefs} from "../native-inspector/appearanceBoot";
import {minimalMotion} from "../core/motion";
import Glyph from "../design/atoms/Glyph.vue";
import {cardGeometry,type CardPanel} from "./card";

const p=defineProps<{owner:number;panels:CardPanel[];options:CardPanel[];label:string;en?:boolean}>();
const state=shallowRef(toolCardState.getState());
const unsubscribe=toolCardState.subscribe(next=>state.value=next);
const anchor=ref<HTMLElement>(),shell=ref<HTMLElement>();
const width=ref(0),height=ref(0),menu=ref(false);
const entering=ref(true),morph=ref("");
const geometry=computed(()=>cardGeometry(width.value,prefs.value.contentMaxWidth));
const compact=computed(()=>geometry.value.capsuleShortfall>0);
const form=computed(()=>{
  const expanded=state.value.expandedBySession[p.owner]??
    (state.value.defaultForm==="expanded"&&(p.owner>0||!geometry.value.expandedShortfall));
  return pickForm(geometry.value,expanded,p.panels.length>0);
});
const card=computed(()=>isCardForm(form.value));
const sections=computed(()=>state.value.sectionsBySession[p.owner]??state.value.sectionDefaults);
const preferences=computed(()=>({
  en:!!p.en,form:state.value.defaultForm,sync:state.value.sync,
  sections:p.options.map(({key,label})=>({id:key,label,active:state.value.sectionDefaults[key]})),
  switchForm:saveToolCardForm,toggle:saveToolCardSection,retry:hydrateToolCardPrefs,
}));
let host:HTMLElement|undefined,observer:ResizeObserver|undefined,timer=0;
function layout(){
  if(!host)return;
  host.dataset.toolsForm=form.value;
  host.style.setProperty("--center-shift",(form.value==="expanded"?geometry.value.shift:0)+"px");
}
watch([form,geometry],layout,{flush:"sync"});
watch(card,()=>{menu.value=false;});
function toggle(expand:boolean,keyboard=false){
  const el=shell.value;
  const from=el?.getBoundingClientRect();
  menu.value=false;entering.value=false;morph.value="";
  clearTimeout(timer);
  if(!minimalMotion())host?.classList.add("is-tcard-shifting");
  state.value.setExpanded(p.owner,expand);
  void nextTick(()=>{
    if(!el?.isConnected||card.value!==expand)return;
    if(keyboard)el.querySelector<HTMLButtonElement>(expand?".tcard-sec-head":".tcard-capsule")?.focus({preventScroll:true});
    if(from&&!minimalMotion()){
      const to=el.getBoundingClientRect();
      for(const [name,rect] of [["from",from],["to",to]] as const){
        el.style.setProperty("--tc-"+name+"-w",rect.width+"px");
        el.style.setProperty("--tc-"+name+"-h",rect.height+"px");
      }
      morph.value=expand?"expanding":"collapsing";
    }
  });
  timer=window.setTimeout(finish,460);
}
function finish(){
  entering.value=false;morph.value="";host?.classList.remove("is-tcard-shifting");
}
function outside(e:PointerEvent){
  const target=e.target as Element;
  if(shell.value?.contains(target)||target.closest(".tcard-menu,.n-popover"))return;
  if(menu.value){menu.value=false;return;}
  if(form.value==="floating")toggle(false);
}
function escape(e:KeyboardEvent){
  if(e.key!=="Escape"||e.defaultPrevented)return;
  if(menu.value)menu.value=false;
  else if(card.value&&(form.value==="floating"||shell.value?.contains(e.target as Node)))toggle(false,true);
  else return;
  e.preventDefault();e.stopPropagation();
}
onMounted(()=>{
  hydrateToolCardPrefs();
  host=anchor.value?.closest<HTMLElement>(".native-chat,.co-shell-main")??undefined;
  if(!host)return;
  const flow=host.querySelector<HTMLElement>(".ntr-flow,.co-flow");
  observer=new ResizeObserver(()=>{
    width.value=flow?.clientWidth??host?.clientWidth??0;
    height.value=host?.clientHeight??0;
  });
  observer.observe(host);
  if(flow)observer.observe(flow);
  document.addEventListener("pointerdown",outside,true);
  document.addEventListener("keydown",escape,true);
});
onBeforeUnmount(()=>{
  unsubscribe();observer?.disconnect();clearTimeout(timer);finish();
  document.removeEventListener("pointerdown",outside,true);
  document.removeEventListener("keydown",escape,true);
  if(host){delete host.dataset.toolsForm;host.style.removeProperty("--center-shift");}
});
</script>

<template>
  <span ref="anchor" hidden/>
  <div v-if="form!=='hidden'" ref="shell" class="tcard-shell"
    :class="[card?'is-card':'is-capsule',{'is-floating':form==='floating','is-compact':compact&&!card,
      'is-entering':entering,'is-morphing':morph},morph?'is-'+morph:'']"
    :style="{'--tcard-max-h':Math.max(92,Math.min(560,height-32))+'px'}" @animationend.self="finish">
    <NTooltip v-if="!card" placement="bottom">
      <template #trigger>
        <button type="button" class="btn btn-ghost btn-sm tcard-capsule" :class="{'is-compact':compact}"
          :aria-label="label" @click="toggle(true,!$event.detail)">
          <slot name="capsule" :compact="compact"/>
        </button>
      </template>{{label}}
    </NTooltip>
    <div v-else class="tcard-card" role="region" aria-label="会话工具">
      <div class="tcard-card-body">
        <div class="tcard-card-ops">
          <NPopover v-model:show="menu" trigger="click" placement="bottom-end" :show-arrow="false" :style="{padding:0}">
            <template #trigger><button type="button" class="btn btn-ghost btn-icon btn-xs" aria-label="工具卡设置"
              :aria-expanded="menu"><Glyph :path="GLYPHS.more" :size="16"/></button></template>
            <div class="tcard-menu" data-state="open"><ToolPreferences :state="preferences"/></div>
          </NPopover>
          <button type="button" class="btn btn-ghost btn-icon btn-xs" aria-label="收起会话工具"
            @click="toggle(false,!$event.detail)"><Glyph :path="GLYPHS.shrink" :size="15"/></button>
        </div>
        <section v-for="(item,index) in panels" :key="item.key" class="tcard-sec" :class="{'is-first':!index}">
          <button type="button" class="btn btn-ghost btn-sm tcard-sec-head" :aria-expanded="sections[item.key]"
            @click="state.toggleSection(owner,item.key)">
            <span class="tcard-sec-label">{{item.label}}</span>
            <span class="tcard-sec-meta" :data-tone="item.tone">{{item.meta}}</span>
            <Glyph class="tcard-sec-caret" :class="{'is-open':sections[item.key]}" path="M6 9l6 6 6-6" :size="13"/>
          </button>
          <NCollapseTransition :show="sections[item.key]">
            <div class="tcard-sec-body" @click="owner<0&&form==='floating'&&($event.target as Element)?.closest('button')&&toggle(false)">
              <slot :name="item.key"/>
            </div>
          </NCollapseTransition>
        </section>
      </div>
    </div>
  </div>
</template>

<style>
.tcard-shell.is-card { max-inline-size:calc(100% - 28px); }
.tcard-shell .tcard-card-ops { display:flex; align-items:center; gap:6px; }
.tcard-shell .btn.tcard-sec-head {justify-content:flex-start; width:100%}
.tcard-shell .btn.tcard-capsule {height:100%;max-width:100%}
.tcard-shell .tcard-ic svg {flex:none}
/* plan-r0108-13：主对话提问/审批卡已位于 .writing-surface 内部，禁止再叠加第二层 --center-shift 平移导致贴最左边缘异常。 */
:is(.native-chat,.co-shell-main.is-room) :is(.ntr-page,.writing-surface,.cw-track,.co-flow>.co-width,.co-shell-composer,.co-queue-tray),
:is(.native-chat,.co-shell-main.is-room) :not(.writing-surface) > .ntr-decision {
  translate:calc(0px - var(--center-shift,0px)) 0;
}
:is(.native-chat,.co-shell-main.is-room).is-tcard-shifting :is(.ntr-page,.writing-surface,.cw-track,.co-flow>.co-width,.co-shell-composer,.co-queue-tray),
:is(.native-chat,.co-shell-main.is-room).is-tcard-shifting :not(.writing-surface) > .ntr-decision {
  transition:translate var(--dur-4) var(--ease-emphasized-decel);
}
</style>
