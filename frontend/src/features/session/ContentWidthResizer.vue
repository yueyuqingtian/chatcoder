<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, watch } from "vue";
import { motion } from "../../core-plugins/motion";
import { MIN_COL_W, COLUMN_PAD } from "../../core/contentColumnGeometry";
import { prefs, PREF, readPrefs } from "../../native-inspector/appearanceBoot";
import type { NativeScope } from "../../native/scope";

const props = defineProps<{ scope: Pick<NativeScope,"notify"|"language">; flow: string }>();
const track = ref<HTMLElement>();
const dragging = ref(0);
const revealed = ref(0);
const width = ref(0);
const limit = ref(1600);
let observer: ResizeObserver | undefined;
const dispose: Array<() => void> = [];

function commit(value: number) {
  const next = value ? Math.max(MIN_COL_W, Math.min(1600, Math.round(value / 50) * 50)) : 0;
  prefs.value = { ...prefs.value, contentMaxWidth: next };
  document.documentElement.style.setProperty("--content-max-w", next ? next + "px" : "100%");
  try { localStorage.setItem(PREF, JSON.stringify({...readPrefs(), contentMaxWidth: next})); }
  catch { props.scope.notify("当前宽度仅在本次窗口生效"); }
}
function key(event: KeyboardEvent, side: number) {
  if (event.key === "Home") commit(MIN_COL_W);
  else if (event.key === "End") commit(0);
  else if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
    commit(width.value + (event.key === "ArrowLeft" ? -50 : 50) * side);
  } else return;
  event.preventDefault();
  event.stopPropagation();
}

function bind() {
  const root = track.value!;
  const host = root.parentElement!;
  const flow = host.querySelector<HTMLElement>(props.flow);
  if (!flow) {
    // plan-ui02-1 会话插件可能在首帧后异步挂载，只等待首次出现。
    const pending = new MutationObserver(() => {
      if (host.querySelector(props.flow)) { pending.disconnect(); bind(); }
    });
    pending.observe(host,{childList:true,subtree:true});
    dispose.push(()=>pending.disconnect());
    return;
  }
  // plan-ui02-1 滚动条只占正文区域，输入卡和手柄要同步扣除实际占位。
  let frame = 0;
  const gutterWidth=()=>Math.max(0,flow.offsetWidth-flow.clientWidth);
  const measure = () => {
    frame = 0;
    const gutter = gutterWidth();
    if (host.style.getPropertyValue("--column-gutter") !== gutter + "px") {
      host.style.setProperty("--column-gutter", gutter + "px");
    }
    width.value = root.offsetWidth;
    limit.value = Math.min(1600, flow.clientWidth - 2 * COLUMN_PAD);
  }
  measure();
  observer = new ResizeObserver(() => {
    if (!frame) frame = requestAnimationFrame(measure);
  });
  dispose.push(() => cancelAnimationFrame(frame));
  // plan-ui02-1 输入区首帧会自动增高，只观察独立的工作区，避免同帧重复通知。
  observer.observe(host);
  observer.observe(flow);
  // plan-ui04-1 仅在列边缘停留后露出拖柄，铺满时让出两侧面板的分隔条。
  let pendingSide=0,timer=0;
  function reveal(side:number){
    if(dragging.value||pendingSide===side)return;
    pendingSide=side;
    clearTimeout(timer);
    revealed.value=0;
    if(side)timer=window.setTimeout(()=>{revealed.value=side;},500);
  }
  // plan-align23-1 高频指针事件只更新坐标，同一帧复用一次容器测量。
  let hoverFrame=0,clientX=0;
  function readHover(){
    hoverFrame=0;
    if(dragging.value)return;
    const left=host.getBoundingClientRect().left;
    const edge=root.getBoundingClientRect().left-left;
    if(edge<=24&&host.clientWidth-gutterWidth()-width.value-edge<=24){reveal(0);return;}
    const x=clientX-left;
    const right=edge+width.value;
    reveal(x>=edge-12&&x<=edge+32?-1:x>=right-32&&x<=right+12?1:0);
  }
  function hover(e:PointerEvent){
    if(e.buttons||dragging.value)return;
    clientX=e.clientX;
    if(!hoverFrame)hoverFrame=requestAnimationFrame(readHover);
  }
  const leave=()=>{cancelAnimationFrame(hoverFrame);hoverFrame=0;reveal(0);};
  host.addEventListener("pointermove",hover,{passive:true});
  host.addEventListener("pointerleave",leave);
  dispose.push(()=>{cancelAnimationFrame(hoverFrame);clearTimeout(timer);host.removeEventListener("pointermove",hover);host.removeEventListener("pointerleave",leave);});
  dispose.push(watch(()=>prefs.value.contentMaxWidth,measure,{flush:"post"}));
  for (const grip of root.querySelectorAll<HTMLElement>("[data-side]")) {
    const side = grip.dataset.side === "left" ? -1 : 1;
    let initial = 0;
    const preview = (dx: number) => Math.min(limit.value, Math.max(MIN_COL_W, initial + side * dx * 2));
    dispose.push(motion.attachPointerDrag(grip, {
      tag: "content-width",
      onStart() { initial = root.offsetWidth; dragging.value = side; },
      onFrame({dx}) { host.style.setProperty("--content-max-w", preview(dx) + "px"); },
      onEnd({dx}, saved) {
        if (saved && Math.abs(dx) > 1 && limit.value > MIN_COL_W) commit(preview(dx));
        host.style.removeProperty("--content-max-w");
        dragging.value = 0;
        reveal(0);
      },
    }));
  }
}
onMounted(bind);
onBeforeUnmount(() => {
  observer?.disconnect();
  dispose.forEach(stop => stop());
  track.value?.parentElement?.style.removeProperty("--column-gutter");
});
</script>

<template>
  <div ref="track" class="cw-track" :class="{ 'is-dragging': dragging }">
    <div v-for="side in [-1,1]" :key="side" class="cw-handle" :class="{'is-shown':revealed===side,'is-dragging':dragging===side}" :data-side="side === -1 ? 'left' : 'right'"
      role="separator" aria-orientation="vertical" :tabindex="limit > MIN_COL_W ? 0 : -1"
      :aria-hidden="limit <= MIN_COL_W" :aria-valuemin="MIN_COL_W" :aria-valuemax="1600" :aria-valuenow="width"
      :aria-label="scope.language === 'en' ? 'Resize content (arrows, double-click to fit)' : '拖动调整内容宽度，方向键微调，双击铺满'"
      @pointerdown.capture="($event.button !== 0 || !$event.isPrimary) && $event.stopImmediatePropagation()"
      @keydown="key($event,side)" @dblclick="commit(0)">
      <span class="cw-handle-grip" />
    </div>
  </div>
</template>

<style>
.native-chat, .co-shell-main.is-room {
  position: relative;
  --column-outer: min(calc(100% - 32px - var(--column-gutter, 0px)), var(--content-max-w, 860px));
}
.native-chat {
  --column-outer: min(calc(100% - 32px - var(--column-gutter, 0px)),max(560px,var(--content-max-w,860px)));
  --chat-inset: 32px;
}
.native-chat .writing-surface { padding-inline: var(--chat-inset); }
.cw-track {
  position: absolute;
  inset: 0 var(--column-gutter, 0px) 0 0;
  width: var(--column-outer);
  margin-inline: auto;
  pointer-events: none;
  z-index: 3;
}
.cw-track .cw-handle {
  margin:0; left:auto; right:auto;
  position: absolute;
  top: 12px;
  bottom: 12px;
  width: 16px;
  pointer-events: none;
  opacity: 0;
  transition: opacity var(--dur-2);
}
.cw-track .cw-handle[data-side=left] { left:-8px; }
.cw-track .cw-handle[data-side=right] { right:-8px;left:auto; }
.cw-track .cw-handle[aria-hidden=false]:is(.is-shown,.is-dragging,:focus-visible) {
  pointer-events:auto;
  opacity:1;
}
@container (max-width:480px) {
  .native-chat { --chat-inset:16px; }
}
</style>
