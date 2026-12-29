import { useSyncExternalStore } from "react";
import { h } from "vue";
import { installGroup } from "../../../frontend/src/core/plugins";
import { WorkbenchTabs } from "../../../frontend/src/room-roles/WorkbenchTabs";
import { WorkbenchPager, type PageNav } from "../../../frontend/src/room-roles/WorkbenchPager";
import { WorkbenchFilters, type RoomFilters } from "../../../frontend/src/room-roles/WorkbenchFilters";
import { WorkbenchHistory, type RoomHistory } from "../../../frontend/src/room-roles/WorkbenchHistory";
import { names, relativeTime, statusLabel, type Agent, type Round } from "../components/collaboration/model";
import { historyTarget, roundSummary } from "../components/collaboration/workbenchData";
import type { WorkbenchTab } from "../components/collaboration/RightWorkbench";
import { RoomWithLogos, roomNode } from "./RoomRolesBridge";
import { glyph } from "./rowGlyph";

const views = { tabs: WorkbenchTabs, history: WorkbenchHistory, filters: WorkbenchFilters, pager: WorkbenchPager };
const group = installGroup("workbench.collaboration.panel", views);
if (import.meta.hot) import.meta.hot.dispose(group.dispose);
function usePanel<K extends keyof typeof views>(name: K) {
  useSyncExternalStore(group.subscribe, group.version);
  return group.get(name) ?? views[name];
}

type Item = { id: WorkbenchTab; label: string; glyph: "team" | "terminal" | "fileText" | "branches" | "history" };
type NavProps = {
  tabs: Item[]; current: WorkbenchTab; panel: string; files: number; running: number;
  select(id: WorkbenchTab, reselect: boolean): void;
};
export function RoomNavigation(props: NavProps) {
  const View = usePanel("tabs");
  const rows = props.tabs.map(tab => ({
    id: tab.id, label: tab.label, active: tab.id === props.current, icon: glyph(tab.glyph, 14, tab.glyph),
    count: tab.id === "activity" ? props.running : tab.id === "files" ? props.files : 0,
    pick: (reselect: boolean) => props.select(tab.id, reselect),
  }));
  return roomNode(() => h(View, { nav: { panel: props.panel, rows } }));
}

export function RoomPageButtons({ nav }: { nav: PageNav }) {
  const View = usePanel("pager");
  return roomNode(() => h(View, { nav }));
}

type Kind = "all" | "running" | "write" | "failed";
type FilterProps = {
  members: Agent[]; member: "all" | Agent; kind: Kind;
  pick(agent: "all" | Agent): void; choose(kind: Kind): void;
};
const kinds = [["all", "全部"], ["running", "进行中"], ["write", "写入"], ["failed", "失败"]] as const;
export function RoomActivityFilters(props: FilterProps) {
  const View = usePanel("filters");
  const model: RoomFilters = {
    members: [
      { label: "全部成员", pressed: props.member === "all", choose: () => props.pick("all") },
      ...props.members.map(agent => ({
        agent, label: names[agent], pressed: props.member === agent, choose: () => props.pick(agent),
      })),
    ],
    kinds: kinds.map(([kind, label]) => ({ label, pressed: props.kind === kind, choose: () => props.choose(kind) })),
  };
  return <RoomWithLogos render={logos => h(View, { model, logos })} />;
}

type HistoryProps = {
  page: Round[]; nav?: PageNav; query: string; change(text: string): void;
  download?: () => void; earlier?: () => void; locate(round: Round, key: string): void;
};
const icons = { search: glyph("search", 14, "search"), download: glyph("download", 14, "download") };
export function RoomRecords(props: HistoryProps) {
  const View = usePanel("history");
  const Pager = usePanel("pager");
  const model: RoomHistory = {
    icons, query: props.query, change: props.change, download: props.download, earlier: props.earlier,
    rows: props.page.map(round => ({
      id: round.id, title: round.prompt, date: relativeTime(round.started),
      agents: Array.from(new Set(round.jobs.map(job => job.agent))),
      mode: round.jobs.length <= 1 ? "定向" : round.mode === "parallel" ? "并行" : "接力",
      tools: round.jobs.reduce((n, job) => n + job.tools.length, 0),
      details: round.jobs.map(job => names[job.agent] + "：" + statusLabel[job.state]).join(" · "),
      summary: roundSummary(round), open: () => props.locate(round, historyTarget(round, props.query)),
    })),
  };
  return <RoomWithLogos render={logos => h(View, { model, logos }, {
    pager: () => props.nav ? h(Pager, { nav: props.nav }) : null,
  })} />;
}
