import { h } from "vue";
import { useMemo } from "react";
import { api } from "../../api/client";
import { NaiveHost } from "../../components/ui/NaiveHost";
import { WorkbenchTheme } from "../../../../frontend/src/theme";
import { HookSettings } from "../../../../frontend/src/plugins/hooks";
import type { HookHost } from "../../../../frontend/src/core/hooks";

const host:HookHost={
  list:signal=>api.listHooks(signal),create:data=>api.createHook(data),
  update:(id,data)=>api.updateHook(id,data),remove:id=>api.deleteHook(id),
};

export default function Hooks(){
  const node=useMemo(()=>h(WorkbenchTheme,null,{default:()=>h(HookSettings,{host})}),[]);
  return <NaiveHost node={node}/>;
}
