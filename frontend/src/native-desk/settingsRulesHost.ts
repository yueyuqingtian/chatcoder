// 此设置插件独立按需加载；宿主适配器只转接能力，界面由对应的 Vue 单文件组件负责。
import { h } from "vue";
import { api } from "../../../client/src/api/client";
import { RuleEditor } from "../plugins/rules";
import { writeQueue, type RuleHost } from "../core/rules";
import { ruleSave } from "../features/settings/ruleReceipt";
import { deskPage } from "./contract";

const ruleWrites=writeQueue(ruleSave());
export const NativeRules=deskPage("NativeRules",s=>{
  const host:RuleHost={
    read:api.getAiRules,scan:api.scanAiRules,...ruleWrites,
    hasProject:owner=>s.projects.some(p=>!p.archived&&p.id===owner.id&&p.path===owner.path),
    reportUnsaved:()=>s.notify("规则未保存，请回到设置检查。"),
  };
  return ()=>h(RuleEditor,{host,currentId:s.projectId,projects:s.projects.filter(p=>!p.archived&&p.path?.trim())
    .map(({id,name,path})=>({id,name,path}))});
});
