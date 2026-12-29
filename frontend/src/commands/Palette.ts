// plan-20261217-kernel：仅保留旧宿主的两个 VNode 适配口；新桌面与旧入口共用同一份 Vue 模板。
import { h } from "vue";
import CommandPalette from "./CommandPalette.vue";
import FilePeek from "./FilePeek.vue";

export type Tab = "all" | "action" | "task" | "file";
export type Result = { icon: "chat"|"new"|"project"|"settings"|"sidebar"|"terminal"|"slash"|"file"|"all"; label: string; hint?: string; dir?: string };
export type Palette = {
  en: boolean; listId: string; query: string; placeholder: string;
  tab: Tab; tabs: Record<Tab,string>; selected: number; count: number;
  groups: { title: string; items: Result[] }[];
  empty: string; busy: boolean; failed: boolean;
  bind(input: HTMLInputElement | null): void;
  bindList(node: HTMLDivElement | null): void;
  change(query: string): void;
  switchTo(key: Tab): void;
  hover(index: number): void;
  choose(index:number,event?:MouseEvent|KeyboardEvent):void;
  key(event: KeyboardEvent): void;
};

export type Preview={en:boolean;failed:boolean;file?:{content?:string;truncated?:boolean}};
export function commandPalette(v:Palette){return h(CommandPalette,{v});}
export function filePeek(v:Preview){return h(FilePeek,{v});}
