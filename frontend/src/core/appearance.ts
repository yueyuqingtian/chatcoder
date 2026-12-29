/** 主题选择、偏好边界和工具卡写回契约。只暴露本页所需字段。 */
export const worlds = [
  ["graphite", "石墨", "雾灰与墨黑"],
  ["forest", "森林", "林荫与苔绿"],
  ["campfire", "篝火", "暖沙与橙红"],
  ["breeze", "煦风", "薄荷与湖青"],
  ["tide", "潮汐", "浅雾与海蓝"],
  ["sakura", "樱时", "花瓣与玫红"],
] as const;

export type World = typeof worlds[number][0];
export type Mode = "light" | "dark";
export type Form = "capsule" | "expanded";
export type Section = "git" | "plan" | "process" | "subagent" | "workflow" | "bgtask";
export type Range = "globalFontSize" | "themeDepth" | "sidebarDepth" | "chatLineHeight" | "contentMaxWidth" | "sidebarIconSize";
export type Appearance = Record<Range,number> & {
  glassmorphism: boolean;
  glassStrength: number;
  codeWordWrap: boolean;
  uiFontFamily: string;
};

export interface AppearanceState extends Appearance {
  theme: Mode;
  world: World;
  glassNeedRestart: boolean;
  form: Form;
  sections: Record<Section,boolean>;
  sync: "idle" | "waiting" | "failed";
}
export interface AppearanceHost {
  read(): AppearanceState;
  bind(cb: () => void): () => void;
  fonts(): Array<{value: string; label: string; disabled: boolean; desc: string}>;
  prefs(patch: Partial<Appearance>): void;
  mode(mode: Mode): void;
  choose(world: World): void;
  sectionLabel: Record<Section,string>;
  form(value: Form): void;
  toggle(key: Section, value: boolean): void;
  retry(): void;
  mount(targets: HTMLElement[]): void;
  defaults: Record<"globalFontSize" | "themeDepth" | "sidebarDepth",number>;
  fontRange: {min:number;max:number};
}

export function nextWorld(current: World, key: string): World | null {
  const size = worlds.length;
  if (key === "Home") return worlds[0][0];
  if (key === "End") return worlds[size-1][0];
  const step = key === "ArrowLeft" || key === "ArrowUp" ? -1 :
    key === "ArrowRight" || key === "ArrowDown" ? 1 : 0;
  if (!step) return null;
  return worlds[(worlds.findIndex(row => row[0] === current) + step + size) % size][0];
}

/** 工具卡默认值按最后意图合并；未收到首份偏好时不向后端写入猜测的其余栏目。 */
export type Pending = { form?: Form; sections?: Partial<Record<Section,boolean>> };
export function preferenceLane<T>(host: {
  read(): Promise<T>;
  apply(data:T, dirty:Pending): void;
  write(dirty:Pending): Promise<void>;
  status(sync: AppearanceState["sync"]): void;
}) {
  let dirty: Pending | null = null;
  let running = false;
  let ready = false;
  const merge = (a: Pending | null, b: Pending | null): Pending => ({
    ...a, ...b, ...((a?.sections || b?.sections) && {sections:{...a?.sections,...b?.sections}}),
  });
  async function run() {
    if (running || (ready && !dirty)) return;
    running = true;
    host.status("waiting");
    let sent: Pending | null = null;
    try {
      if (!ready) {
        const data = await host.read();
        host.apply(data, dirty ?? {});
        ready = true;
      }
      while (dirty) {
        sent = dirty;
        dirty = null;
        await host.write(sent);
        sent = null;
      }
      host.status("idle");
    } catch {
      if (sent) dirty = merge(sent, dirty);
      host.status("failed");
    } finally {
      running = false;
    }
  }
  function request(data:Pending) {
    dirty = merge(dirty, data);
    void run();
  }
  return { start: run, request };
}