import { h } from "vue";
import TerminalSurface from "../features/inspector/TerminalSurface.vue";
import MicroEmpty from "../features/inspector/MicroEmpty.vue";
import MicroWindowButton from "../features/inspector/MicroWindowButton.vue";

// 兼容旧 client React 壳的 VNode 工厂接口，实际界面全部由纯 Vue SFC 渲染。
export function terminal(view: { ready: boolean; error: string | null; attach(el: unknown): void; retry(): void }) {
  return h(TerminalSurface, view);
}

export function microEmpty(ready: boolean, external: boolean) {
  return h(MicroEmpty, { ready, external });
}

export function microWindow(open: () => void) {
  return h(MicroWindowButton, { open });
}
