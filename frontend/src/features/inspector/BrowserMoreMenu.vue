<script setup lang="ts">
import {computed,nextTick,ref,watch} from "vue";
import {NButton,NTooltip} from "naive-ui";
import FloatingPanel from "../../design/FloatingPanel.vue";
import Glyph from "../../design/atoms/Glyph.vue";
const p=defineProps<{bookmarkBar:boolean;onBooks:()=>void;onHistory:()=>void;canVault?:boolean;onVault?:()=>void;toggleBar:()=>void;
  canFind:boolean;onFind:()=>void;canDownload:boolean;onDownloads:()=>void;
  canZoom:boolean;zoom:number;changeZoom:(n:number)=>void;canExternal:boolean;openExternal:()=>void}>();
const shown=ref(false),anchor=ref<HTMLElement>(),list=ref<HTMLElement>();
function eligible(){return [...list.value?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')??[]];}
function close(focus=false){shown.value=false;if(focus)void nextTick(()=>anchor.value?.querySelector('button')?.focus({preventScroll:true}));}
watch(shown,async v=>{if(!v)return;await nextTick();eligible()[0]?.focus({preventScroll:true});});
function navigate(e:KeyboardEvent){if(e.isComposing||e.keyCode===229)return;
  if(e.key==="Tab"){close();return;}const row=eligible(),i=row.indexOf(document.activeElement as HTMLButtonElement);
  const j=e.key==="Home"?0:e.key==="End"?row.length-1:e.key==="ArrowDown"?(i+1)%row.length:e.key==="ArrowUp"?(i-1+row.length)%row.length:-1;
  if(j>=0){e.preventDefault();e.stopPropagation();row[j]?.focus();}}
const groups=computed(()=>[
  [{label:"管理书签",icon:"star",run:p.onBooks},{label:"浏览历史",icon:"scheduled",run:p.onHistory},
   {label:"密码库",icon:"policy",disabled:!p.canVault,note:!p.canVault?"当前宿主未提供密码库":undefined,run:p.canVault?p.onVault:undefined},
   {label:"下载管理",icon:"archive",disabled:!p.canDownload,run:p.onDownloads}],
  [{label:p.bookmarkBar?"隐藏书签栏":"显示书签栏",icon:"rules",pressed:p.bookmarkBar,run:p.toggleBar},{label:"页内查找",icon:"search",disabled:!p.canFind,run:p.onFind}]
]);
function act(fn:(()=>void)|undefined){if(!fn)return;close(true);fn();}
</script>
<template><div ref="anchor" class="bp-more-anchor" @keydown.down="e=>{if(!shown){e.preventDefault();shown=true}}">
  <NButton size="small" quaternary aria-label="更多" aria-haspopup="menu" :aria-expanded="shown" @click="shown=!shown">
    <Glyph :size="14" path="M4 12h.1m7.8 0h.1m7.8 0h.1"/></NButton>
  <!-- plan-1223-subagent-pop-1：迁移至 FloatingPanel，支持视口自动翻转/限高与统一 Esc 层栈 -->
  <FloatingPanel :open="shown" :anchor="anchor" side="bottom" align="end" :gap="4" :max-height="480"
    unstyled role="menu" aria-label="更多" @close="close($event)" @keydown="navigate">
  <div ref="list" class="bp-menu ni-browser-more" role="menu" aria-label="更多">
    <template v-for="(rows,index) of groups" :key="index"><div v-if="index" class="pop-sep" role="separator"/>
      <template v-for="row in rows" :key="row.label">
        <NTooltip v-if="'note' in row && row.note" placement="left">
          <template #trigger>
            <button class="pop-item" type="button" role="menuitem" :class="{'is-selected':'pressed' in row&&row.pressed}" :disabled="'disabled' in row&&row.disabled" @click="act(row.run)">
              <span class="pop-item-icon"><Glyph :name="row.icon" :size="15"/></span><span class="pop-item-title">{{row.label}}</span><span v-if="'pressed' in row&&row.pressed" class="pop-item-end"><Glyph name="check" :size="14"/></span>
            </button>
          </template>
          {{ row.note }}
        </NTooltip>
        <button v-else class="pop-item" type="button" role="menuitem" :class="{'is-selected':'pressed' in row&&row.pressed}" :disabled="'disabled' in row&&row.disabled" @click="act(row.run)">
          <span class="pop-item-icon"><Glyph :name="row.icon" :size="15"/></span><span class="pop-item-title">{{row.label}}</span><span v-if="'pressed' in row&&row.pressed" class="pop-item-end"><Glyph name="check" :size="14"/></span>
        </button>
      </template>
    </template>
    <div class="bp-menu-zoom" role="group" aria-label="网页缩放"><span class="bp-menu-zoom-label">页面缩放</span><div class="bp-zoom-pill">
      <button type="button" class="btn btn-xs btn-ghost bp-zoom-btn" aria-label="缩小" :disabled="!canZoom||zoom<=25" @click="changeZoom(Math.max(25,zoom-10))">−</button>
      <button type="button" class="btn btn-xs btn-ghost bp-zoom-val" aria-label="重置缩放" :disabled="!canZoom||zoom===100" @click="changeZoom(100)">{{zoom}}%</button>
      <button type="button" class="btn btn-xs btn-ghost bp-zoom-btn" aria-label="放大" :disabled="!canZoom||zoom>=300" @click="changeZoom(Math.min(300,zoom+10))">+</button>
    </div></div>
    <div class="pop-sep" role="separator"/>
    <button type="button" role="menuitem" class="pop-item" :disabled="!canExternal" @click="act(openExternal)"><span class="pop-item-icon"><Glyph name="desktop" :size="15"/></span><span class="pop-item-title">在系统浏览器中打开</span></button>
  </div>
  </FloatingPanel>
</div></template>
<style scoped>
.bp-more-anchor{position:relative}
.ni-browser-more{position:relative;min-width:200px;padding:var(--pop-pad,6px);border:1px solid var(--border);border-radius:var(--r-pop);background:var(--color-popover,var(--bg-elevated));color:var(--text-1);box-shadow:var(--shadow-pop,var(--shadow-md));overflow:auto;max-height:inherit}
</style>
