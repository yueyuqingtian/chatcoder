import { useMemo } from "react";
import { h } from "vue";
import { api } from "../../api/client";
import { notify } from "../../store/toast";
import { collabSettingsWriter } from "../../components/settings/collabSettingsWriter";
import { settingModels } from "./modelOptions";
import { explanationConfirmed } from "../../../../frontend/src/core/settingsModels";
import { NaiveHost } from "../../components/ui/NaiveHost";
import { WorkbenchTheme } from "../../../../frontend/src/theme";
import { Policy,type ExplainHost,type Explain } from "../../../../frontend/src/plugins/policy";
import type { PolicyHost } from "../../../../frontend/src/core/policy";

const host:PolicyHost={
  rules:api.listExecPolicyRules,tools:api.listExecPolicyTools,remove:api.deleteExecPolicyRule,
  add:row=>api.createExecPolicyRule({...row,tool_name:row.tool_name??undefined,justification:row.justification??undefined}),
  update:api.updateExecPolicyRule,profiles:api.listPermissionProfiles,
  upsert:api.upsertPermissionProfile,drop:api.deletePermissionProfile,
};
const explain:ExplainHost={
  async load(signal){
    const cfg=await api.getGlobalSettings(signal);
    const id=cfg.approval_explain_model_id;
    return {approval_explain_model_id:typeof id==="number"&&id>0?id:null,
      approval_explain_reasoning_effort:cfg.approval_explain_reasoning_effort||null};
  },
  writer:collabSettingsWriter<Explain>(async fields=>{
    const saved=await api.setGlobalSettings(fields);
    if(!explanationConfirmed(fields,saved))throw new Error("审批解释模型未确认。");
  }),
  ...settingModels,failed:()=>notify.error("审批解释偏好保存未确认。"),
};
export default function PolicyPage(){
  const node=useMemo(()=>h(WorkbenchTheme,null,{default:()=>h(Policy,{host,explain})}),[]);
  return <NaiveHost node={node}/>;
}
