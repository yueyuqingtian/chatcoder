<script setup lang="ts">
import {NButton} from "naive-ui";
import {computed,nextTick,ref,watch} from "vue";
import FloatingPanel from "../../design/FloatingPanel.vue";
import SummaryIcon from "./SummaryIcon.vue";
import Glyph from "../../design/atoms/Glyph.vue";
import PanelIcon from "../../panels/PanelIcon.vue";
import type {Entry} from "../../panels/Hub";
import type {NativeScope} from "../../native/scope";
import type {Launch} from "../../native-inspector/link";
import {useInspectorApps} from "./useInspectorApps";

const p=defineProps<{scope:NativeScope;show:boolean;tools:Entry[];
  recent:{key:string;label:string}[];launch:Launch;open:(id:string)=>void}>();
const emit=defineEmits<{show:[value:boolean]}>();
const anchor=ref<HTMLElement>(),panel=ref<HTMLElement>();
const en=computed(()=>p.scope.language==="en");
const {apps,loading,failed,partial,load,pick,allowed}=useInspectorApps();
const cap=32, page=ref(0);
const pages=computed(()=>Math.max(1,Math.ceil(apps.value.length/cap)));
const group=computed(()=>apps.value.slice(page.value*cap,(page.value+1)*cap));
function items(){return [...(panel.value?.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]:not(:disabled)')??[])];}
function dismiss(refocus:boolean){
  emit("show",false);
  if(refocus)void nextTick(()=>anchor.value?.querySelector("button")?.focus({preventScroll:true}));
}
watch(()=>p.show,async yes=>{
  if(!yes)return;
  page.value=0;void load();
  // 浮层已迁移至 FloatingPanel（Teleport 至 body）。等插入后把键盘焦点交给首项。
  await nextTick();
  requestAnimationFrame(()=>{if(p.show)items()[0]?.focus({preventScroll:true});});
});
function onKey(e:KeyboardEvent){
  if(e.isComposing||e.keyCode===229)return;
  if(e.key==="Tab"){dismiss(true);return;}
  const rows=items(),i=rows.indexOf(document.activeElement as HTMLButtonElement);
  const n=e.key==="Home"?0:e.key==="End"?rows.length-1:e.key==="ArrowDown"?(i+1)%rows.length:
    e.key==="ArrowUp"?(i-1+rows.length)%rows.length:-1;
  if(n>=0){e.preventDefault();rows[n]?.focus();}
}
function run(fn:()=>void){dismiss(false);fn();}
function create(){
  if(!p.scope.addQuote?.("帮我创建一个微应用：",true))p.scope.notify(en.value?"Open a conversation first.":"请先打开会话。");
}
function jump(next:number){page.value=next;void nextTick(()=>panel.value?.querySelector<HTMLElement>("[data-app]")?.focus());}
</script>
<template>
  <span ref="anchor" class="rp-anchor" @keydown.down.prevent="emit('show',true)">
        <NButton size="small" quaternary class="rp-hbtn" :class="{'is-open':show}" aria-haspopup="menu"
          :aria-expanded="show" :aria-label="scope.t('rp.new_tab')" @click="emit('show',!show)"><Glyph :size="14" path="M12 5v14M5 12h14"/></NButton>
      <!-- plan-1223-subagent-pop-1：迁移至 FloatingPanel，规避右栏裁剪并启用视口自动翻转与统一层栈 -->
      <FloatingPanel :open="show" :anchor="anchor" side="bottom" align="end" :gap="4" unstyled
        role="menu" :aria-label="scope.t('rp.new_tab')" @close="dismiss($event)" @keydown="onKey">
      <div ref="panel" role="menu" :aria-label="scope.t('rp.new_tab')" class="rp-menu rp-menu-add ni-add-menu">
        <button v-for="tool in tools" :key="tool.id" :data-panel-key="tool.id" type="button" role="menuitem" class="pop-item" @click="run(tool.onPick)">
          <span class="pop-item-icon"><PanelIcon :id="tool.id" :size="16"/></span>
          <span class="pop-item-main"><span class="pop-item-title">{{tool.title}}</span><span class="pop-item-desc">{{tool.desc}}</span></span>
        </button>
        <div class="pop-sep" role="separator"/><div class="pop-label">{{en?'Apps':'微应用'}}</div>
        <div v-if="loading&&!apps.length" class="rp-apps-status" role="status">{{en?'Reading installed apps…':'正在读取已装微应用'}}</div>
        <div v-else-if="failed" class="rp-apps-empty">{{en?'App list unavailable':'清单没取到'}}
          <button role="menuitem" class="btn btn-ghost btn-xs" @click="load(true)">{{en?'Retry':'重试'}}</button></div>
        <div v-else-if="!apps.length" class="rp-apps-empty"><span>{{en?'No apps installed':'还没有微应用'}}</span>
          <span class="rp-apps-empty-actions"><button role="menuitem" class="btn btn-subtle btn-xs" @click="run(create)"><SummaryIcon :size="12" kit="plus"/>{{en?'Create with AI':'让 AI 创建'}}</button>
          <button role="menuitem" class="btn btn-ghost btn-xs" @click="run(()=>scope.navigate('market'))"><SummaryIcon :size="12" kit="appstoreAdd" css-name="puzzle"/>{{en?'Browse extensions':'去拓展里安装'}}</button></span></div>
        <div v-if="partial" class="rp-apps-status" role="status">部分微应用清单未能读取。</div>
        <button v-for="app in group" :key="(app.external?'ext:':'in:')+app.appId" :disabled="!allowed(app)" data-app role="menuitem" class="pop-item"
          @click="run(()=>void pick(app,scope,launch))"><span class="pop-item-icon"><PanelIcon id="microapp" :size="16"/></span>
          <span class="pop-item-main"><span class="pop-item-title">{{app.name||app.appId}}</span><span class="pop-item-desc">v{{app.version}}</span></span></button>
        <div v-if="pages>1" class="ni-menu-pages"><button role="menuitem" :disabled="!page" @click="jump(page-1)">‹</button>
          <span>{{page+1}} / {{pages}}</span><button role="menuitem" :disabled="page+1>=pages" @click="jump(page+1)">›</button></div>
        <template v-if="recent.length"><div class="pop-sep" role="separator"/><div class="pop-label">{{scope.t('rp.recent_closed')}}</div>
          <button v-for="row in recent" :key="row.key" role="menuitem" class="pop-item" :aria-label="scope.t('rp.restore_closed')+' · '+row.label" @click="run(()=>open(row.key))"><span class="pop-item-icon"><Glyph :name="row.key" :size="14" path="M3 12a9 9 0 1 0 2.5-6.2L3 8m0-5v5h5"/></span><span class="pop-item-title">{{row.label}}</span></button></template>
      </div>
      </FloatingPanel>
  </span>
</template>
<style scoped>
.ni-add-menu{position:relative;min-width:200px;width:max-content;max-width:min(320px,calc(100vw - 16px));max-height:inherit;padding:var(--pop-pad,6px);border:1px solid var(--border);border-radius:var(--r-pop);background:var(--color-popover,var(--bg-elevated));box-shadow:var(--shadow-pop,var(--shadow-md));overflow:auto;overscroll-behavior:contain;color:var(--text-1,inherit)}
.ni-add-menu button.pop-item{display:flex;align-items:center;gap:10px;width:100%;text-align:start}
.ni-add-menu .pop-item-main{display:flex;flex-direction:column;min-width:0}
.ni-add-menu .pop-item-desc{white-space:nowrap}
.ni-add-menu button:focus-visible{outline:2px solid currentColor;outline-offset:-2px}
.ni-menu-pages{display:flex;align-items:center;justify-content:space-between;gap:6px}
/* 旧安装使用 1.6 倍行高。仅作用于右栏菜单，保留用户字体缩放和全局菜单。 */
.ni-add-menu,.ni-add-menu .pop-item-title,.ni-add-menu .pop-item-desc,.ni-add-menu .pop-label{line-height:1.6}
:root[data-theme="dark"][data-world="graphite"] .rp-menu.ni-add-menu{--bg-pop:var(--night-float,#2f2f2f);background-color:var(--night-float,#2f2f2f)}
</style>
