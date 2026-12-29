/** 本地已编译的设置项。只适配所属项目、保存队列和服务调用。 */
import { useMemo } from "react";
import { h } from "vue";
import { api } from "../../api/client";
import { useChatStore } from "../../store/chat";
import { notify } from "../../store/toast";
import { NaiveHost } from "../../components/ui/NaiveHost";
import { WorkbenchTheme } from "../../../../frontend/src/theme";
import { RuleEditor } from "../../../../frontend/src/plugins/rules";
import { writeQueue, type RuleHost } from "../../../../frontend/src/core/rules";
import { ruleSave } from "../../../../frontend/src/features/settings/ruleReceipt";

const host: RuleHost = {
  read: api.getAiRules, scan: api.scanAiRules, ...writeQueue(ruleSave()),
  hasProject: owner => useChatStore.getState().projects.some(p => !p.archived && p.id===owner.id && p.path===owner.path),
  reportUnsaved: () => notify.error("规则未保存，请回到设置检查。"),
};

export default function Rules() {
  const all = useChatStore(s => s.projects);
  const currentId = useChatStore(s => s.currentProjectId);
  const projects = useMemo(() => all.filter(p => !p.archived && !!p.path?.trim())
    .map(({ id, name, path }) => ({id, name, path})), [all]);
  return <NaiveHost node={h(WorkbenchTheme, null, { default: () => h(RuleEditor, { host, projects, currentId }) })} />;
}
