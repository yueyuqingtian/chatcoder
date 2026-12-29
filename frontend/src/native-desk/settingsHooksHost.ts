// 此设置插件独立按需加载；宿主适配器只转接能力，界面由对应的 Vue 单文件组件负责。
import { h } from "vue";
import { api } from "../../../client/src/api/client";
import { HookSettings } from "../plugins/hooks";
import type { HookHost } from "../core/hooks";
import { deskPage } from "./contract";

const hooks:HookHost={
  list:signal=>api.listHooks(signal),create:data=>api.createHook(data),
  update:(id,data)=>api.updateHook(id,data),remove:id=>api.deleteHook(id),
};
export const NativeHooks=deskPage("NativeHooks",()=>()=>h(HookSettings,{host:hooks}));
