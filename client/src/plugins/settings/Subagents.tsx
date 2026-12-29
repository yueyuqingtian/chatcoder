import { useMemo } from "react";
import { h } from "vue";
import { api } from "../../api/client";
import { settingModels } from "./modelOptions";
import { NaiveHost } from "../../components/ui/NaiveHost";
import { WorkbenchTheme } from "../../../../frontend/src/theme";
import { TeamSettings } from "../../../../frontend/src/plugins/team";
import type { TeamHost } from "../../../../frontend/src/core/team";

const host:TeamHost={
  list:api.listSubagents,detail:api.getSubagent,create:api.createSubagent,
  update:api.updateSubagent,remove:api.deleteSubagent,config:api.getGlobalSettings,
  save:api.setGlobalSettings,...settingModels,
};
export default function Subagents(){
  const node=useMemo(()=>h(WorkbenchTheme,null,{default:()=>h(TeamSettings,{host})}),[]);
  return <NaiveHost node={node}/>;
}
