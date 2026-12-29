import { useMemo, useSyncExternalStore } from "react";
import { h } from "vue";
import { api } from "../../api/client";
import { useChatStore } from "../../store/chat";
import { NaiveHost } from "../../components/ui/NaiveHost";
import { IconCalendar } from "../../components/icons";
import { PageShell } from "../../components/ui";
import { WorkbenchTheme } from "../../../../frontend/src/theme";
import { Schedule } from "../../../../frontend/src/plugins/schedule";
import type { ScheduleHost } from "../../../../frontend/src/core/schedule";
import { wakePreference } from "../wakePreference";

const host: ScheduleHost = Object.freeze({
  list: api.listScheduledTasks, preview: api.previewScheduledTask,
  run: api.runScheduledTask, remove: api.deleteScheduledTask,
  update: api.updateScheduledTask, create: api.createScheduledTask, validate: api.validateCron,
});

function Body({gallery=false}: {gallery?: boolean}) {
  const rows = useChatStore(s=>s.sessions);
  const currentId = useChatStore(s=>s.currentSessionId);
  const sessions = useMemo(()=>rows.map(({id,title})=>({id,title})),[rows]);
  const keepAwake = useSyncExternalStore(wakePreference.subscribe, wakePreference.get);
  return <NaiveHost node={h(WorkbenchTheme,null,{default:()=>h(Schedule,{
    host,sessions,currentId,gallery,keepAwake,setAwake:wakePreference.set,
  })})} />;
}

export function AutomationPage(){
  return <PageShell width="wide" icon={<IconCalendar size={22}/>} title="自动化"
    subtitle="安排定时任务，或从模板开始。"><Body gallery /></PageShell>;
}

export default function SettingsSchedules(){
  return <Body />;
}
