/** Vue 分隔条：键盘调宽、鼠标/笔/触控共享一条拖动轨迹，Esc 或指针取消回原宽。 */
import { defineComponent, h, onBeforeUnmount, watch, type PropType } from "vue";

interface Drag {
  move(event: PointerEvent): void;
  finish(save: boolean): void;
  onEnd(release: () => void): void;
}

export interface DividerModel {
  side: "left" | "right";
  width: number;
  minimum: number;
  maximum?: number;
  disabled: boolean;
  english: boolean;
  link(el: HTMLDivElement | null): void;
  adjust(event: KeyboardEvent): void;
  hover(y: number): void;
  start(event: PointerEvent): Drag | null;
}

export const PanelDivider = defineComponent({
  name: "PanelDivider",
  props: { model: { type: Object as PropType<DividerModel>, required: true } },
  setup(props) {
    let active: Drag | null = null;
    let teardown: (() => void) | null = null;
    watch(() => props.model.disabled, value => { if (value) active?.finish(false); });
    onBeforeUnmount(() => {
      teardown?.();
      props.model.link(null);
    });
    function down(event: PointerEvent) {
      if (active || !event.isPrimary || event.button !== 0) return;
      const handle = event.currentTarget;
      if (!(handle instanceof HTMLDivElement)) return;
      const drag = props.model.start(event);
      if (!drag) return;
      active = drag;
      const id = event.pointerId;
      // 旧内嵌浏览器不支持捕获时，由主文档与宿主遮罩继续接收指针。
      try { handle.setPointerCapture(id); } catch { /* 捕获并非可用性前提 */ }
      const move = (e: PointerEvent) => { if (e.pointerId === id) drag.move(e); };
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
        document.removeEventListener("pointermove", move);
        document.removeEventListener("pointerup", up);
        document.removeEventListener("pointercancel", cancel);
        handle.removeEventListener("lostpointercapture", cancel);
        window.removeEventListener("keydown", escape, true);
        if (handle.hasPointerCapture?.(id)) handle.releasePointerCapture(id);
      };
      teardown = release;
      drag.onEnd(release);
      document.addEventListener("pointermove", move);
      document.addEventListener("pointerup", up);
      document.addEventListener("pointercancel", cancel);
      handle.addEventListener("lostpointercapture", cancel);
      window.addEventListener("keydown", escape, true);
    }
    return () => {
      const m = props.model;
      const enabled = !m.disabled && m.maximum !== undefined;
      const label = m.side === "left"
        ? m.english ? "Navigation width" : "导航栏宽度"
        : m.english ? "Tools width" : "工具面板宽度";
      return h("div", {
        class: ["resize-handle", "resize-handle-" + m.side, m.disabled && "is-disabled"],
        style: { touchAction: m.disabled ? "auto" : "none" },
        "data-divider": "vue",
        onVnodeMounted: node => m.link(node.el as HTMLDivElement),
        role: "separator", "aria-orientation": "vertical", tabindex: enabled ? 0 : undefined,
        "aria-hidden": m.disabled || undefined,
        "aria-label": enabled ? label : undefined,
        "aria-valuemin": enabled ? m.minimum : undefined,
        "aria-valuemax": enabled ? m.maximum : undefined,
        "aria-valuenow": enabled ? m.width : undefined,
        "aria-valuetext": enabled ? m.width + (m.english ? " pixels" : " 像素") : undefined,
        onKeydown: enabled ? m.adjust : undefined,
        onPointerdown: !m.disabled ? down : undefined,
        onPointermove: (e: PointerEvent) => { if (!active && e.pointerType !== "touch") m.hover(e.clientY); },
      });
    };
  },
});
