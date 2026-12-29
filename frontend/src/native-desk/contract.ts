import { defineComponent, type PropType, type VNodeChild } from "vue";
import type { NativeScope } from "../native/scope";

export const scopeProp = { scope: { type: Object as PropType<NativeScope>, required: true } } as const;
export function deskPage(name: string, render: (s: NativeScope) => () => VNodeChild) {
  return defineComponent({ name, props: scopeProp, setup(p) { return render(p.scope); } });
}
