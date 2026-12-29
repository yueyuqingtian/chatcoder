<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, shallowRef, watch } from "vue";
import { useFrame } from "../native/frame";
import { useRuntime } from "./runtime";
import type { ViewId } from "../plugins/workbench";
import { getUpdatesPort, invalidateWorkflowView } from "../ports/hostPort";
import type { RoomsVM } from "../native-desk/rooms";
import type { SetupDraft } from "../features/collaboration/team";
import SurfaceBoundary from "../features/shell/SurfaceBoundary.vue";
import LoadError from "./LoadError.vue";
import LegacyHistory from "../features/sidebar/LegacyHistory.vue";
import {historyPort} from "../features/sidebar/legacyHistory";
import {aiBrowserSignal} from "../native/browserHost";
import VoiceModelDialog from "../features/session/VoiceModelDialog.vue";

const readingHistory=ref(false);
const {s,host,c,drawer,hidden,layout,divider,controls,actions,lastPanel,shown,lw,rw}=useFrame(()=>!readingHistory.value);
const {render}=useRuntime();
const leftHistory=historyPort(s);
// 历史视图复用真正的面板按钮槽。系统关闭/最小化/最大化的布局和处理器保持原样。
const effectiveWindows=computed(()=>{
 const base=controls.value.windows;
 if(!leftHistory.owner.value)return base;
 const available=leftHistory.status.value==="ready",en=s.language==="en";
 const toggle=available?leftHistory.toggleDetails:undefined;
 // pending 仅禁用动作，不能回收面板预留宽再动画展开，否则边缘短暂属于系统按钮。
 return {...base,available:true,busy:false,shown:leftHistory.details.value&&available,full:leftHistory.maximized.value,
  panel:{label:en?"Session details":"会话详情",invoke:toggle,nativeActivate:toggle},
  fullscreen:{label:leftHistory.maximized.value?(en?"Restore panel":"还原面板"):(en?"Expand panel":"展开面板"),
   invoke:leftHistory.details.value&&available?()=>{leftHistory.maximized.value=!leftHistory.maximized.value;}:undefined}};
});
const effectiveNav=computed(()=>{
 const original=controls.value.nav;
 return {...original,
  back:leftHistory.canMove(-1)?{...original.back,invoke:()=>leftHistory.move(-1)}:original.back,
  forward:leftHistory.canMove(1)?{...original.forward,invoke:()=>leftHistory.move(1)}:original.forward};
});
// 历史子会话不是当前工作台：进入前同步撤销父会话的原生授权，退出不重新授权。
watch(()=>leftHistory.owner.value,(next,previous)=>{
  readingHistory.value=!!next;
  if(next&&next!==previous){
    // 保留父会话的草稿与队列，只暂停尚未投递的项目；不取消已经发出的操作。
    c.queue.pauseForReset(s.sessionId);
    invalidateWorkflowView();
  }
},{flush:"sync"});
// plan-ui08-1 按路由懒激活协作宿主，避免首帧与非协作路由静态引入协作模块。
const collabVm = shallowRef<RoomsVM | undefined>(undefined);
let collabHandle: { vm: RoomsVM; dispose(): void } | undefined;
let setupDraft: SetupDraft | undefined;
let collabLoading = false;
let unmounted = false;
watch(
  () => s.route,
  async (route) => {
    // plan-co25-1 只在同窗直接往返设置时传递表单，离开协作仍释放整个宿主和订阅。
    const back = setupDraft;
    setupDraft = route === "settings" ? collabHandle?.vm.directory.setup.capture?.() : undefined;
    if (route === "collaboration") {
      if (collabHandle || collabLoading) return;
      collabLoading = true;
      try {
        const mod = await import("../native-desk/rooms");
        if (unmounted || s.route!=="collaboration") return;
        const created = mod.createRoomsHost(s, back);
        collabHandle = created;
        collabVm.value = created.vm;
      } catch {
        // 交由协作 SurfaceBoundary / 兜底提示处理
      } finally {
        collabLoading = false;
      }
    } else if (collabHandle) {
      collabHandle.dispose();
      collabHandle = undefined;
      collabVm.value = undefined;
    }
  },
  { immediate: true },
);
onBeforeUnmount(() => {
  unmounted = true;
  if (collabHandle) {
    collabHandle.dispose();
    collabHandle = undefined;
    collabVm.value = undefined;
  }
});
const hasUpdates=getUpdatesPort().hasWhatsNew;
const view=(id:ViewId)=>render.view(id)??LoadError;

type ToastTone = "info" | "success" | "warning" | "error";
type ToastItem = { id: number; text: string; tone: ToastTone; paused?: boolean; timer?: number };
const toasts = ref<ToastItem[]>([]);
let toastSeq = 0;
function inferTone(msg: string): ToastTone {
  if (/失败|错误|异常|拒绝|无法|超时|无效|不存在|失效|未通过|error|fail/i.test(msg)) return "error";
  if (/注意|警告|提示|未连接|已跳过|未取得|未确认|不可用|过期|未就绪|未找到|重新授权|warn/i.test(msg)) return "warning";
  if (/已保存|已完成|已复制|成功|已创建|已删除|已恢复|已导出|已退出|已同步|已更新|done|saved|copied/i.test(msg)) return "success";
  return "info";
}
function dismissToast(id: number) {
  const hit = toasts.value.find(t => t.id === id);
  if (hit?.timer) window.clearTimeout(hit.timer);
  toasts.value = toasts.value.filter(t => t.id !== id);
  if (!toasts.value.length && host.toast.value) host.toast.value = "";
}
function armToast(item: ToastItem) {
  if (item.timer) window.clearTimeout(item.timer);
  item.timer = window.setTimeout(() => dismissToast(item.id), item.tone === "error" ? 6000 : 3800);
}
function pauseToast(item: ToastItem, paused: boolean) {
  item.paused = paused;
  if (paused) { if (item.timer) window.clearTimeout(item.timer); item.timer = undefined; }
  else armToast(item);
}
watch(() => host.toast.value, (msg) => {
  const text = (msg || "").trim();
  if (!text) return;
  const dup = toasts.value.find(t => t.text === text);
  if (dup) { armToast(dup); return; }
  const item: ToastItem = { id: ++toastSeq, text, tone: inferTone(text) };
  armToast(item);
  toasts.value = [...toasts.value.slice(-3), item];
  host.toast.value = "";
});
function onToastEsc(e: KeyboardEvent) {
  if (e.key === "Escape" && toasts.value.length) dismissToast(toasts.value[toasts.value.length - 1].id);
}
onMounted(() => window.addEventListener("keydown", onToastEsc));
onBeforeUnmount(() => {
  window.removeEventListener("keydown", onToastEsc);
  for (const t of toasts.value) if (t.timer) window.clearTimeout(t.timer);
});
function dismiss(){
  if(drawer.value)drawer.value=false;
  else s.openPanel("");
}
// plan-ui9fix23 & plan-r0108-13：面板展开/折叠周期同步接入 motion.begin("pane") 运动冻结，
// 防止 260ms 动画期内 45+ 个 ResizeObserver（终端 fit/pty.resize、标签条、浏览器、消息卡）逐帧雪崩卡顿。
import { motion as paneMotion } from "../core-plugins/motion";
let paneTimer: number | undefined;
let releasePaneMotion: (() => void) | undefined;
function parseDurMs(raw: string): number {
  const s = raw.trim();
  if (!s) return 260;
  if (s.endsWith("ms")) return Math.max(0, parseFloat(s) || 0);
  if (s.endsWith("s")) return Math.max(0, (parseFloat(s) || 0) * 1000);
  return Math.max(0, parseFloat(s) || 260);
}
function endPanelAnimating() {
  if (paneTimer !== undefined) {
    window.clearTimeout(paneTimer);
    paneTimer = undefined;
  }
  if (typeof document !== "undefined") document.body.classList.remove("panel-animating");
  const release = releasePaneMotion;
  releasePaneMotion = undefined;
  release?.();
}
function markPanelAnimating() {
  if (typeof document === "undefined" || typeof window === "undefined") return;
  const reduced = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
  const motionOff = document.documentElement.dataset.motion === "off";
  if (reduced || motionOff) return;
  const ms = parseDurMs(getComputedStyle(document.documentElement).getPropertyValue("--dur-pane"));
  if (ms <= 0) return;
  document.body.classList.add("panel-animating");
  if (!releasePaneMotion) releasePaneMotion = paneMotion.begin("pane");
  if (paneTimer !== undefined) window.clearTimeout(paneTimer);
  paneTimer = window.setTimeout(endPanelAnimating, ms + 24);
}
watch([shown, hidden, () => s.full], () => markPanelAnimating(), { flush: "post" });
onBeforeUnmount(endPanelAnimating);
</script>

<template>
  <div class="app-shell wb-shell" :class="{'rp-shown':shown,'rp-full':s.full,'sidebar-collapsed':hidden||drawer}"
    data-native-shell="vue" :data-child-workbench="readingHistory || undefined" :data-route="s.route" :data-size="layout.density"
    :data-wc="s.route==='chat'||s.route==='home'?'panel':'win'">
    <div v-if="drawer||layout.toolDrawer" class="wb-scrim" aria-hidden="true" @click="dismiss"/>
    <div ref="left" data-region="left" class="app-pane app-pane-left collapsible" :class="{collapsed:hidden,'wb-drawer':drawer}"
      :style="{'--left-w':layout.left+'px',width:lw,flexBasis:lw}" :inert="hidden" :tabindex="drawer?-1:undefined">
      <SurfaceBoundary :area="s.route==='settings'?'catalog':s.route==='collaboration'?'collaboration-sidebar':'sidebar'" :en="s.language==='en'">
        <component :is="view('collaborationSidebar')" v-if="s.route==='collaboration' && collabVm" :vm="collabVm"/>
        <div v-else-if="s.route==='collaboration'" role="status" class="co-shell-note">正在加载协作会话…</div>
        <component v-else :is="view(s.route==='settings'?'catalog':'sidebar')" :scope="s"/>
      </SurfaceBoundary>
    </div>
    <div class="wb-pass wb-leftGrip"><component :is="view('divider')" :model="divider('left')"/></div>
    <div class="app-right">
      <div v-if="leftHistory.owner.value" class="app-center" :data-workbench-session="leftHistory.owner.value.child" data-session-access="read-only"><LegacyHistory :scope="s"/></div>
      <div v-show="!leftHistory.owner.value" class="app-center" :class="{'wb-tool-covered':layout.toolDrawer}" :inert="drawer||s.full||layout.toolDrawer||readingHistory">
        <component v-if="s.route!=='collaboration' || !collabVm?.active.value || collabVm.creating.value" :is="view('heading')" :scope="s"/>
        <main ref="main" class="app-main" :class="{'right-panel-collapsed':!shown}" tabindex="-1"
          :aria-label="s.language==='en'?'Workspace':'工作区'">
          <SurfaceBoundary v-if="s.route==='settings'" area="settings" :en="s.language==='en'">
            <component :is="view('settings')" :scope="s"/>
          </SurfaceBoundary>
          <component :is="view('home')" v-else-if="s.route==='home'" :scope="s">
            <component :is="view('composer')" :host="host"/>
          </component>
          <div v-else-if="s.route==='chat'" :key="s.sessionId??'new'" class="native-chat chat-panel">
            <component :is="view('contentWidth')" :scope="s" flow=".ntr-flow"/>
            <component :is="view('transcript')" :model="c.model.value" :scope="s"/>
            <component :is="view('composer')" :host="host"/>
          </div>
          <SurfaceBoundary v-else-if="s.route==='collaboration'" area="collaboration" :en="s.language==='en'">
            <component :is="view('collaborationWorkspace')" v-if="collabVm" :vm="collabVm"/>
            <div v-else role="status" class="co-shell-note">正在加载协作工作台…</div>
          </SurfaceBoundary>
          <component :is="view('page')" v-else :scope="s"/>
        </main>
      </div>
      <div v-show="!readingHistory" class="wb-pass wb-rightGrip" :inert="readingHistory"><component :is="view('divider')" :model="divider('right')"/></div>
      <div v-show="!readingHistory" ref="right" data-region="right" class="app-pane app-pane-right"
        :class="{collapsed:!shown,fullscreen:s.full,'wb-inspector-drawer':layout.toolDrawer}"
        :tabindex="layout.toolDrawer||s.full?-1:undefined" :inert="!shown||drawer||!!leftHistory.owner.value" :style="{'--right-target-w':layout.right+'px',width:rw,flexBasis:rw}">
        <SurfaceBoundary v-if="lastPanel || aiBrowserSignal > 0" area="inspector" :en="s.language==='en'">
          <component :is="view('inspector')" :scope="s"/>
        </SurfaceBoundary>
      </div>
    </div>
    <component :is="view('navigation')" :model="effectiveNav"/>
    <component :is="view('windows')" v-bind="effectiveWindows"/>
    <SurfaceBoundary area="commands" :en="s.language==='en'" overlay>
      <component :is="view('commands')" :scope="s" :actions="actions"/>
    </SurfaceBoundary>
    <SurfaceBoundary v-if="s.route==='chat' && s.full && s.sessionId!=null" area="miniChat" :en="s.language==='en'" overlay>
      <component :is="view('miniChat')" :key="s.sessionId" :host="host" :inert="drawer"/>
    </SurfaceBoundary>
    <SurfaceBoundary v-if="hasUpdates" area="updates" :en="s.language==='en'" overlay>
      <component :is="view('whatsNew')"/>
    </SurfaceBoundary>
    <component v-if="!readingHistory" :is="view('undo')" :host="host"/>
    <component v-if="!readingHistory" :is="view('goal')" :scope="s"/>
    <component :is="view('projectDialog')" :scope="s"/>
    <component :is="view('confirmDialog')"/>
    <component :is="view('imageLightbox')"/>
    <VoiceModelDialog @notify="s.notify"/>
    <TransitionGroup name="cc-toast" tag="div" class="cc-toast-stack" aria-live="polite">
      <div v-for="t in toasts" :key="t.id" class="native-toast cc-toast-card" :data-tone="t.tone"
        :role="t.tone==='error'||t.tone==='warning'?'alert':'status'"
        @mouseenter="pauseToast(t, true)" @mouseleave="pauseToast(t, false)">
        <span class="cc-toast-badge" aria-hidden="true">
          <svg v-if="t.tone==='success'" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>
          <svg v-else-if="t.tone==='warning'" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg>
          <svg v-else-if="t.tone==='error'" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><line x1="15" y1="9" x2="9" y2="15"/><line x1="9" y1="9" x2="15" y2="15"/></svg>
          <svg v-else width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><line x1="12" y1="11" x2="12" y2="16"/><line x1="12" y1="8" x2="12.01" y2="8"/></svg>
        </span>
        <span class="cc-toast-text">{{ t.text }}</span>
        <button type="button" class="cc-toast-close" :aria-label="s.language==='en'?'Dismiss':'关闭提示'" @click="dismissToast(t.id)">
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
        </button>
      </div>
    </TransitionGroup>
  </div>
</template>

<style scoped>
/* 系统控件的命中边界必须与可见图标一致。只有历史子会话的槽位宽度即时切换；
 * 不修改原关闭控件、位置、z-index 或正常工作台动效。 */
.wb-shell[data-child-workbench] :deep(.wb-win-cluster .wc-slot){transition:none}

/* plan-wbagy23：重设计顶部全局悬浮提示卡片（标题栏下方居中、图标圆徽、语义柔边、清晰留白与 SVG 关闭按钮，无左侧彩条）。 */
.cc-toast-stack {
  position: fixed;
  top: calc(var(--titlebar-h, 40px) + 12px);
  left: 50%;
  transform: translateX(-50%);
  z-index: 9500;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 8px;
  pointer-events: none;
  width: min(460px, calc(100vw - 24px));
}
.cc-toast-stack .cc-toast-card.native-toast {
  --toast-accent: var(--accent, #3b82f6);
  position: relative;
  inset: auto;
  bottom: auto;
  transform: none;
  z-index: auto;
  pointer-events: auto;
  display: flex;
  align-items: flex-start;
  gap: 10px;
  min-width: min(260px, calc(100vw - 24px));
  max-width: 100%;
  padding: 10px 10px 10px 12px;
  border-radius: var(--r-pop, 14px);
  background: var(--bg-elevated, var(--bg-panel));
  border: 1px solid color-mix(in srgb, var(--toast-accent) 22%, var(--border));
  box-shadow: var(--shadow-pop, 0 12px 32px rgba(0, 0, 0, 0.14), 0 2px 8px rgba(0, 0, 0, 0.06));
  color: var(--text-1);
  font-size: 13px;
  font-weight: 500;
  line-height: 1.5;
  box-sizing: border-box;
}
.cc-toast-card[data-tone="success"] { --toast-accent: var(--success, #16a34a); }
.cc-toast-card[data-tone="warning"] { --toast-accent: var(--warning, #d97706); }
.cc-toast-card[data-tone="error"] { --toast-accent: var(--error, #dc2626); }
.cc-toast-badge {
  width: 22px;
  height: 22px;
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border-radius: 999px;
  background: color-mix(in srgb, var(--toast-accent) 13%, transparent);
  color: var(--toast-accent);
  margin-top: -1px;
}
.cc-toast-text {
  flex: 1 1 auto;
  min-width: 0;
  overflow-wrap: anywhere;
  color: var(--text-1);
}
.cc-toast-close {
  flex: none;
  width: 24px;
  height: 24px;
  margin: -2px -2px -2px 2px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border: none;
  background: transparent;
  color: var(--text-3);
  padding: 0;
  border-radius: var(--r-md, 8px);
  cursor: pointer;
  transition: background var(--dur-1, 120ms) ease, color var(--dur-1, 120ms) ease;
}
.cc-toast-close:hover { background: var(--bg-hover); color: var(--text-1); }
.cc-toast-close:focus-visible { outline: 2px solid var(--accent); outline-offset: -1px; }
.cc-toast-enter-active, .cc-toast-leave-active, .cc-toast-move {
  transition: opacity var(--dur-2, 180ms) ease, transform var(--dur-2, 180ms) cubic-bezier(0.22, 1, 0.36, 1);
}
.cc-toast-enter-from, .cc-toast-leave-to { opacity: 0; transform: translateY(-10px) scale(0.97); }
@media (prefers-reduced-motion: reduce) {
  .cc-toast-enter-active, .cc-toast-leave-active, .cc-toast-move { transition: opacity 120ms ease; }
  .cc-toast-enter-from, .cc-toast-leave-to { transform: none; }
}
</style>
