// 此设置插件独立按需加载；宿主适配器只转接能力，界面由对应的 Vue 单文件组件负责。
import { h } from "vue";
import { api } from "../../../client/src/api/client";
import { settingModels } from "../../../client/src/plugins/settings/modelOptions";
import { TeamSettings } from "../plugins/team";
import type { TeamHost } from "../core/team";
import { deskPage } from "./contract";

export const NativeTeam=deskPage("NativeTeam",s=>{
  const host:TeamHost={
    list:api.listSubagents,detail:api.getSubagent,create:api.createSubagent,
    update:api.updateSubagent,remove:api.deleteSubagent,config:api.getGlobalSettings,
    save:api.setGlobalSettings,...settingModels,manage:()=>s.openSettings("models"),
  };
  return ()=>h(TeamSettings,{host});
});
