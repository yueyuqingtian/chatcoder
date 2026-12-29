<script setup lang="ts">
import {nextTick,onBeforeUnmount,ref} from "vue";
import type {DropdownOption} from "naive-ui";
import {GLYPHS,type GlyphKey} from "../../../../client/src/components/iconkit/glyphs";
import {isTopLayer,pushLayer,removeLayer} from "../../design/floatingPosition";
const props=defineProps<{options:DropdownOption[];label:string}>();
const emit=defineEmits<{select:[key:string];visibility:[value:boolean]}>();
const visible=ref(false),x=ref(0),y=ref(0),menu=ref<HTMLElement>(),anchor=ref<HTMLElement>();
let layerId=0;
const icons:Record<string,GlyphKey>={edit:"edit",rename:"edit",fork:"copy",clone:"copy","copy-path":"copy","room-worktree":"branches",pin:"pushpin",archive:"archive",delete:"delete",
 "open-folder":"folder","session-worktree":"branches",worktree:"branches","manage-worktrees":"branches",restore:"undo","view-history":"history"};
function close(restore=false){
 if(!visible.value)return;window.removeEventListener("pointerdown",outside,true);window.removeEventListener("resize",place);
 window.removeEventListener("scroll",scroll,true);window.removeEventListener("keydown",escCapture,true);
 if(layerId){removeLayer(layerId);layerId=0;}
 visible.value=false;emit("visibility",false);
 if(restore)void nextTick(()=>anchor.value?.isConnected&&anchor.value.focus({preventScroll:true}));
}
function escCapture(e:KeyboardEvent){
 if(e.key!=="Escape"||e.isComposing||e.keyCode===229||e.defaultPrevented||!isTopLayer(layerId))return;
 e.preventDefault();e.stopPropagation();close(true);
}
function place(){
 const el=anchor.value;if(!el?.isConnected){close();return;}
 const r=(el.closest(".sb-project,.sb-session,.co-sb-project-row,.co-sb-room-row")??el).getBoundingClientRect();
 const w=menu.value?.offsetWidth||168,h=menu.value?.offsetHeight||0;
 // 与旧安装一致：贴住行底，剩余高度不够时向上钳位到窗口内8px，不翻到整行上方。
 x.value=Math.max(8,Math.min(window.innerWidth-w-8,r.right-180));
 y.value=Math.max(8,Math.min(window.innerHeight-h-8,r.bottom+2));
}
function scroll(e:Event){if(!(e.target instanceof Node)||!menu.value?.contains(e.target))place();}
function toggle(e:MouseEvent){
 if(visible.value){close();return;}
 const el=e.currentTarget;if(!(el instanceof HTMLElement))return;
 const row=el.closest(".sb-session,.sb-project");const r=(row??el).getBoundingClientRect();anchor.value=el;
 x.value=Math.max(8,Math.min(window.innerWidth-176,r.right-180));y.value=r.bottom+2;
 visible.value=true;emit("visibility",true);
 layerId=pushLayer(()=>close(true));
 window.addEventListener("pointerdown",outside,true);
 window.addEventListener("resize",place);window.addEventListener("scroll",scroll,true);window.addEventListener("keydown",escCapture,true);
 // 老版键鼠打开同样把焦点放进第一项；避免第一次方向键只在内部变成 pending。
 const focus=()=>{if(!visible.value)return;place();menu.value?.querySelector<HTMLElement>('[role="menuitem"]:not(:disabled)')?.focus({preventScroll:true});};
 void nextTick(()=>{focus();if(!menu.value)requestAnimationFrame(focus);});
}
function choose(o:DropdownOption){if(o.disabled||!o.key)return;close(true);emit("select",String(o.key));}
function key(e:KeyboardEvent){
 if(e.key==="Escape"){e.preventDefault();e.stopPropagation();close(true);return;}
 if(e.key==="Tab"){close();return;}
 const list=[...(menu.value?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')??[])];
 if(!list.length||!["ArrowDown","ArrowUp","Home","End"].includes(e.key))return;
 const cur=list.indexOf(document.activeElement as HTMLButtonElement);
 const n=e.key==="Home"?0:e.key==="End"?list.length-1:(cur+(e.key==="ArrowDown"?1:-1)+list.length)%list.length;
 e.preventDefault();e.stopPropagation();list[n].focus();
}
function outside(e:MouseEvent){if(e.target instanceof Node&&!anchor.value?.contains(e.target)&&!menu.value?.contains(e.target))close();}
onBeforeUnmount(()=>close());
</script>
<template>
 <slot name="trigger" :toggle="toggle"/>
 <Teleport to="body">
  <!-- plan-r0108-13：左侧三个点菜单补齐统一 L2 浮层入/退场动效，对齐全站动效令牌与无障碍降级。 -->
  <Transition name="cc-sb-menu">
   <div v-if="visible" ref="menu" class="left-parity-menu" :style="{left:x+'px',top:y+'px'}" role="menu" :aria-label="props.label" @keydown="key" @click.stop>
    <template v-for="o in props.options" :key="o.key">
     <div v-if="o.type==='divider'" role="separator" class="left-menu-rule"/>
     <button v-else role="menuitem" tabindex="-1" type="button" :disabled="!!o.disabled" :class="{danger:o.key==='delete'||o.key==='archive'&&!icons[String(o.key)]}" @click="choose(o)">
      <svg aria-hidden="true" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path :d="GLYPHS[icons[String(o.key)]??'more']"/></svg>
      <span>{{o.label}}</span>
     </button>
    </template>
   </div>
  </Transition>
 </Teleport>
</template>
<style scoped>
.left-parity-menu{position:fixed;z-index:var(--z-popover,1100);max-height:calc(100dvh - 16px);overflow:auto;display:grid;box-sizing:border-box;width:max-content;min-width:168px;max-width:min(260px,calc(100vw - 16px));padding:var(--pop-pad,6px);background:var(--color-popover);border:1px solid var(--border);border-radius:var(--r-pop);box-shadow:var(--shadow-pop);transform-origin:top right}
.cc-sb-menu-enter-active{transition:opacity calc(150ms * var(--motion-scale,1)) cubic-bezier(.16,1,.3,1),transform calc(150ms * var(--motion-scale,1)) cubic-bezier(.16,1,.3,1)}
.cc-sb-menu-leave-active{transition:opacity calc(100ms * var(--motion-scale,1)) var(--ease-emphasized-accel,ease-in),transform calc(100ms * var(--motion-scale,1)) var(--ease-emphasized-accel,ease-in);pointer-events:none}
.cc-sb-menu-enter-from{opacity:0;transform:translateY(calc(-4px * var(--motion-dist,1))) scale(.97)}
.cc-sb-menu-leave-to{opacity:0;transform:scale(.98)}
@media (prefers-reduced-motion:reduce){.cc-sb-menu-enter-active,.cc-sb-menu-leave-active{transition:none}}
button{border:0;display:flex;align-items:center;gap:var(--sp-3,8px);min-height:32px;padding:6px 10px;cursor:pointer;color:var(--text-1);border-radius:var(--r-xs);background:none;font:inherit;font-size:var(--fs-label,13px);line-height:var(--lh-label);text-align:start;white-space:nowrap;transition:background var(--dur-1,80ms) var(--ease-standard,ease)}
button:enabled:is(:hover,:focus-visible){background:var(--bg-hover);outline:none}button:disabled{color:var(--text-3);cursor:not-allowed}
button.danger{color:var(--error)}svg{flex:none}.left-menu-rule{height:1px;background:var(--border);margin:var(--pop-pad,6px) calc(-1 * var(--pop-pad,6px))}
</style>
