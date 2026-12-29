<script setup lang="ts">
import { computed,onBeforeUnmount,onMounted,useTemplateRef,watch } from "vue";
import { motion } from "../../core-plugins/motion";
import type { DividerModel } from "../../plugins/panelDivider";
type Drag=NonNullable<ReturnType<DividerModel["start"]>>;
const props=defineProps<{model:DividerModel}>();
const handle=useTemplateRef<HTMLDivElement>("handle");
const enabled=computed(()=>!props.model.disabled && props.model.maximum!==undefined);
const label=computed(()=>props.model.side==="left"?(props.model.english?"Navigation width":"导航栏宽度"):
  (props.model.english?"Tools width":"工具面板宽度"));

function setY(clientY:number){
  const el=handle.value;
  if(!el||!Number.isFinite(clientY))return;
  const rect=el.getBoundingClientRect();
  const offset=Math.max(0,Math.min(rect.height,clientY-rect.top));
  el.style.setProperty("--handle-y",Math.round(offset)+"px");
}

onMounted(()=>props.model.link(handle.value));
watch(()=>props.model,m=>{if(handle.value)m.link(handle.value);});
    let active: Drag | null = null;
    let teardown: (() => void) | null = null;
    watch(() => props.model.disabled, value => { if (value) active?.finish(false); });
    onBeforeUnmount(() => {
      active?.finish(false);
      teardown?.();
      props.model.link(null);
    });
    function down(event: PointerEvent) {
      if (active || !event.isPrimary || event.button !== 0) return;
      const el = event.currentTarget;
      if (!(el instanceof HTMLDivElement)) return;
      setY(event.clientY);
      const drag = props.model.start(event);
      if (!drag) return;
      active = drag;
      const releaseMotion = motion.beginDrag("divider-" + props.model.side);
      const id = event.pointerId;
      // 旧内嵌浏览器不支持捕获时，由主文档与宿主遮罩继续接收指针。
      try { el.setPointerCapture(id); } catch { /* 捕获并非可用性前提 */ }
      const move = (e: PointerEvent) => { if (e.pointerId === id) { setY(e.clientY); drag.move(e); } };
      const up = (e: PointerEvent) => { if (e.pointerId === id) drag.finish(true); };
      const cancel = (e: PointerEvent) => { if (e.pointerId === id) drag.finish(false); };
      const escape = (e: KeyboardEvent) => {
        if (e.key !== "Escape" || e.isComposing || e.keyCode === 229) return;
        e.preventDefault();
        e.stopImmediatePropagation();
        drag.finish(false);
      };
      const release = () => {
        if (active !== drag) return;
        active = null;
        teardown = null;
        releaseMotion();
        document.removeEventListener("pointermove", move);
        document.removeEventListener("pointerup", up);
        document.removeEventListener("pointercancel", cancel);
        el.removeEventListener("lostpointercapture", cancel);
        window.removeEventListener("keydown", escape, true);
        if (el.hasPointerCapture?.(id)) el.releasePointerCapture(id);
      };
      teardown = release;
      drag.onEnd(release);
      document.addEventListener("pointermove", move);
      document.addEventListener("pointerup", up);
      document.addEventListener("pointercancel", cancel);
      el.addEventListener("lostpointercapture", cancel);
      window.addEventListener("keydown", escape, true);
    }

function move(event:PointerEvent){
  if(!active&&event.pointerType!=="touch"){
    setY(event.clientY);
    props.model.hover(event.clientY);
  }
}
</script>

<template>
  <div ref="handle" class="resize-handle" :class="['resize-handle-'+model.side,{'is-disabled':model.disabled}]"
    data-divider="vue" role="separator" aria-orientation="vertical" :tabindex="enabled?0:undefined"
    :aria-hidden="model.disabled||undefined" :aria-label="enabled?label:undefined"
    :aria-valuemin="enabled?model.minimum:undefined" :aria-valuemax="enabled?model.maximum:undefined"
    :aria-valuenow="enabled?model.width:undefined"
    :aria-valuetext="enabled?model.width+(model.english?' pixels':' 像素'):undefined"
    @keydown="enabled&&model.adjust($event)" @pointerdown="!model.disabled&&down($event)"
    @pointerenter="move" @pointermove="move"/>
</template>

<style scoped>
.resize-handle:not(.is-disabled) {touch-action:none}
</style>
