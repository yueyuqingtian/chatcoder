import type {DeskConnector} from "../core/deskConnector";
export type Phase = "loading" | "loaded" | "failed" | "disabled";
export type Entry = {
  id: string;
  name: string;
  version: string | null;
  status: Phase;
  description: string;
  warningCount: number;
  hasClient?: boolean;
  clientPlatform?: string | null;
};
export const statusLabel: Record<Phase, string> = {
  loading: "加载中", loaded: "已启用", failed: "加载失败", disabled: "已停用",
};
export type DeskView = {
  stage: "desktop" | "loading" | "ready" | "error";
  connector?: DeskConnector;
  matches: Entry[];
  enabled: number;
  total: number;
  query: string;
  busy: boolean;
  canInstall: boolean;
  canReload: boolean;
  notice: { error: boolean; text: string } | null;
  notifications: { plugin: string; message: string }[];
  reload(): void;
  retry(): void;
  install(): void;
  details(id: string): void;
  canSwitch(id: string): boolean;
  change(id: string, next: boolean): void;
};


export type SectionLink = { id:string;label:string;open():void };
export {default as CordisInventory} from "./CordisShelf.vue";
