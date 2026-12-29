// 此设置插件独立按需加载；宿主适配器只转接能力，界面由对应的 Vue 单文件组件负责。
import { h } from "vue";
import { api } from "../../../client/src/api/client";
import { settingModels } from "../../../client/src/plugins/settings/modelOptions";
import { collabSettingsWriter } from "../../../client/src/components/settings/collabSettingsWriter";
import { explanationConfirmed } from "../core/settingsModels";
import { Policy, type ExplainHost, type Explain } from "../plugins/policy";
import type { PolicyHost } from "../core/policy";
import { deskPage } from "./contract";

const policy:PolicyHost={
  rules:api.listExecPolicyRules,tools:api.listExecPolicyTools,remove:api.deleteExecPolicyRule,
  add:row=>api.createExecPolicyRule({...row,tool_name:row.tool_name??undefined,justification:row.justification??undefined}),
  update:api.updateExecPolicyRule,profiles:api.listPermissionProfiles,
  upsert:api.upsertPermissionProfile,drop:api.deletePermissionProfile,
};
const explanationWriter=collabSettingsWriter<Explain>(async fields=>{
  const saved=await api.setGlobalSettings(fields);
  if(!explanationConfirmed(fields,saved))throw new Error("审批解释模型未确认。");
});
export const NativePolicy=deskPage("NativePolicy",s=>{
  const explain:ExplainHost={
    ...settingModels,manage:()=>s.openSettings("models"),
    async load(signal){
      const cfg=await api.getGlobalSettings(signal);
      const id=cfg.approval_explain_model_id;
      return {approval_explain_model_id:typeof id==="number"&&id>0?id:null,
        approval_explain_reasoning_effort:cfg.approval_explain_reasoning_effort||null};
    },
    writer:explanationWriter,failed:()=>s.notify("审批解释偏好保存未确认。"),
  };
  return ()=>h(Policy,{host:policy,explain});
});
