/** plan-20261216：会话布局由 Vue 持有。只接收偏好、工具形态和三个受控内容位置；
 * 逐字正文、消息集合、草稿、发送命令都不穿过布局组件。 */
import { defineComponent, h, onBeforeUnmount, onMounted, shallowRef, type PropType } from "vue";
import { observeColumn, UNMEASURED, type ContentColumnHandle } from "../core/columnLayout";
import { CLEARANCE_NONE, clearanceForForm } from "../core/contentColumnGeometry";
import { minimalMotion } from "../core/motion";

type Form = Parameters<typeof clearanceForForm>[0];

export interface SessionTargets {
  flow: HTMLDivElement;
  composer: HTMLDivElement;
  overlay: HTMLDivElement;
  fit(): ContentColumnHandle;
  subscribe(listener: () => void): () => void;
  change(form: Form, animate?: boolean): void;
}

export interface SessionSource {
  host: HTMLDivElement;
  width(): number;
  watchWidth(listener: (width: number) => void): () => void;
  attach(targets: SessionTargets): void;
}

export const SessionFrame = defineComponent({
  name: "SessionFrame",
  props: { source: { type: Object as PropType<SessionSource>, required: true } },
  setup({ source }) {
    const flow = shallowRef<HTMLDivElement>();
    const composer = shallowRef<HTMLDivElement>();
    const overlay = shallowRef<HTMLDivElement>();
    const listeners = new Set<() => void>();
    let fit = UNMEASURED;
    const host = source.host;
    let timer: number | undefined;
    let column: ReturnType<typeof observeColumn> | undefined;
    let unwatch: (() => void) | undefined;
    function stopShifting() {
      if (timer != null) window.clearTimeout(timer);
      timer = undefined;
      host.classList.remove("is-tcard-shifting");
    }
    function change(form: Form, animate = false) {
      if (!column) return;
      if (host.dataset.toolsForm !== form) host.dataset.toolsForm = form;
      if (animate && !minimalMotion()) {
        if (timer != null) window.clearTimeout(timer);
        host.classList.add("is-tcard-shifting");
        // 仅用户切换开合时给出过渡；拖拽、缩放和程序切换时按当前宿主宽度同步就位。
        timer = window.setTimeout(stopShifting, 420);
      } else if (timer != null) stopShifting();
      column.reserve(clearanceForForm(form));
    }
    onMounted(() => {
      if (!flow.value || !composer.value || !overlay.value) return;
      column = observeColumn(host, source.width(), CLEARANCE_NONE, next => {
        fit = next;
        for (const listener of listeners) listener();
      });
      unwatch = source.watchWidth(next => column?.prefer(next));
      source.attach({
        flow: flow.value, composer: composer.value, overlay: overlay.value,
        fit: () => fit, subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
        change,
      });
    });
    onBeforeUnmount(() => {
      unwatch?.();
      column?.dispose();
      column = undefined;
      listeners.clear();
      stopShifting();
      delete host.dataset.toolsForm;
    });
    return () => [
      h("div", { class: "chat-panel-flow", ref: flow }),
      h("div", { class: "chat-panel-composer", ref: composer }),
      h("div", { class: "chat-panel-overlay", ref: overlay, style: { display: "contents" } }),
    ];
  },
});
