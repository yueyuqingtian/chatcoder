import type { InjectionKey, Ref } from "vue";

/** 只影响当前工作台实例；不阻塞其它窗口与非只读浮层。 */
export const menuVisible:InjectionKey<Readonly<Ref<boolean>>>=Symbol("right-panel-menu");
