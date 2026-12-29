import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch } from "vue";
import {slashExtensionCatalog,type ExtChoice} from "./slashExtensionCatalog";
import {slashMicroCatalog,type MicroChoice} from "./slashMicroCatalog";
import {openMicroCategory} from "../../market/initialCategory";
import { api } from "../../../../client/src/api/client";
import type { NativeHost } from "../../native/host";

const commands = [
  { kind:"action", action:"clear", label:"/clear", zh:"清空当前会话视图", en:"Clear this conversation view" },
  { kind:"mode", mode:"plan", label:"/plan", zh:"切换为规划模式", en:"Switch to plan mode" },
  { kind:"mode", mode:"workflow", label:"/workflow", zh:"切换为工作流模式", en:"Switch to workflow mode" },
  { kind:"mode", mode:"agent", label:"/full", zh:"切换为智能体模式，保留当前审批设置", en:"Switch to agent mode; keep approvals" },
  { kind:"mode", mode:"readonly", label:"/read", zh:"切换为只读模式", en:"Switch to read-only mode" },
] as const;
// 保留新版已存在的精确快捷别名；不挤占旧版首次打开时的五项。
const extra = [
  { kind:"mode", mode:"agent", label:"/agent", zh:"智能体模式", en:"Agent mode" },
  { kind:"action", action:"compact", label:"/compact", zh:"压缩上下文提示", en:"Compact context" },
  { kind:"action", action:"init", label:"/init", zh:"生成项目规则草稿", en:"Draft project rules" },
] as const;
// plan-r0108-2：在 / 菜单显式露出电脑操控与内置浏览器快捷能力入口，支持中英文关键词检索。
const capabilities = [
  { kind:"capability", id:"desktop", label:"/desktop", zh:"电脑操控 · 观察屏幕、元素定位、批量操控与语音实时纠偏", en:"Computer use · screen observe, click & batch control" },
  { kind:"capability", id:"browser", label:"/browser", zh:"内置浏览器 · 操作你已打开/已登录标签，折叠右栏同样可用", en:"Built-in browser · control open & logged-in tabs" },
] as const;
const order = ["agent", "plan", "readonly"] as const;

type SkillItem = { id: number; name: string; display_name?: string | null; description?: string | null; is_active?: boolean };
export type PaletteEntry =
  | ExtChoice | MicroChoice | typeof commands[number] | typeof extra[number] | typeof capabilities[number]
  | { kind: "skill"; id: number; name: string; label: string; zh: string; en: string };
type TriggerKind = "slash" | "skill";
type Trigger = { kind: TriggerKind; text: string; start: number; end: number; keyword: string; field: HTMLTextAreaElement };

export function useComposerPalette(host: NativeHost) {
  const { scope, conversation: c } = host;
  const current = shallowRef<Trigger>();
  const index = ref(0);
  const skills = shallowRef<SkillItem[]>([]);
  const en = computed(() => scope.language === "en");

  // plan-20261219-full-parity：补齐旧版 `$` 技能触发列表（失败静默不影响输入；仅读取已启用技能）。
  let skillAbort: AbortController | undefined;
  onMounted(() => {
    skillAbort = new AbortController();
    api.listSkillMenu(skillAbort.signal)
      .then(items => {
        if (!skillAbort?.signal.aborted && Array.isArray(items)) {
          skills.value = items.filter(s => s && s.is_active !== false && typeof s.name === "string" && s.name.trim());
        }
      })
      .catch(() => { /* 可选技能菜单加载失败不阻塞主输入 */ });
  });
  onBeforeUnmount(() => { skillAbort?.abort(); skillAbort = undefined; });

  const slashBlocked = () => c.local.managed || c.state.running || c.busy.value || c.stopping.value
    || c.decisionPending.value || c.options.opened.value
    || !["home", "chat"].includes(scope.route);
  const skillBlocked = () => c.local.managed || !["home", "chat"].includes(scope.route);

  const kind = computed<TriggerKind | null>(() => current.value?.kind ?? null);
  const slashActive=computed(()=>kind.value==="slash"&&!slashBlocked());
  const micro=slashMicroCatalog(slashActive),ext=slashExtensionCatalog(slashActive);
  const microEmpty=computed(()=>kind.value==="slash"&&!current.value?.keyword&&micro.state.value==="ready"&&!micro.items.value.length);
  const choices = computed<PaletteEntry[]>(() => {
    const t = current.value;
    if (!t) return [];
    if (t.kind === "slash") {
      if (slashBlocked()) return [];
      const regular = [...commands, ...extra.filter(x => !!t.keyword && x.label.slice(1).startsWith(t.keyword))].filter(x => x.label.slice(1).includes(t.keyword));
      const capItems = capabilities.filter(x => !t.keyword || (x.label + " " + x.id + " " + x.zh + " " + x.en).toLowerCase().includes(t.keyword));
      const matches = skills.value.filter(s=>!t.keyword || (s.name+" "+(s.display_name||"")).toLowerCase().includes(t.keyword)).slice(0,20);
      const activeExt=[...ext.mcp.value,...ext.plugin.value].filter(i=>!t.keyword||(i.label+" "+i.id+" "+i.zh+" "+i.en).toLowerCase().includes(t.keyword));
      return [...regular, ...capItems, ...matches.map(s=>({kind:"skill" as const,id:s.id,name:s.name,label:"$"+s.name,zh:s.display_name||s.description||"",en:s.display_name||s.description||""})), ...activeExt.filter(x=>x.kind==="mcp").slice(0,32), ...activeExt.filter(x=>x.kind==="plugin").slice(0,32), ...micro.items.value.filter(m=>!t.keyword||(m.label+" "+m.id).toLowerCase().includes(t.keyword)).slice(0,32)];
    }
    if (skillBlocked()) return [];
    const kw = t.keyword;
    return skills.value
      .filter(s => !kw || s.name.toLowerCase().includes(kw) || (s.display_name ?? "").toLowerCase().includes(kw) || (s.description ?? "").toLowerCase().includes(kw))
      .slice(0, 20)
      .map(s => {
        const desc = s.display_name || s.description || "";
        return { kind: "skill" as const, id: s.id, name: s.name, label: `$${s.name}`, zh: desc, en: desc };
      });
  });
  const confirm = shallowRef<{entry:PaletteEntry; trigger:Trigger}>();
  const visible = computed(() => !!current.value && (current.value.kind==="slash" || choices.value.length>0));
  const id = "native-composer-slash";
  let dismissed: Trigger | undefined;

  function close() { confirm.value=undefined; current.value = undefined; index.value = 0; }
  watch(() => [scope.route, scope.projectId, scope.sessionId], () => { dismissed = undefined; close(); }, { flush: "sync" });

  function track(e: KeyboardEvent | MouseEvent | InputEvent) {
    if ("isComposing" in e && (e.isComposing || ("keyCode" in e && e.keyCode === 229))) return;
    if (!(e.target instanceof HTMLTextAreaElement)) { close(); return; }
    const field = e.target;
    if (confirm.value && field.value !== confirm.value.trigger.text) confirm.value=undefined;
    if (field.selectionStart !== field.selectionEnd) { close(); return; }
    const text = field.value;
    const end = field.selectionStart;
    const before = text.slice(0, end);

    const skillMatch = !skillBlocked() ? /(?:^|\s)(\$[a-z0-9_.-]*)$/i.exec(before) : null;
    if (skillMatch) {
      const start = end - skillMatch[1].length;
      const last = end + (text.slice(end).match(/^[a-z0-9_.-]*/i)?.[0].length ?? 0);
      const keyword = skillMatch[1].slice(1).toLowerCase();
      if (dismissed?.kind === "skill" && dismissed.text === text && dismissed.start === start && dismissed.end === last) return;
      if (current.value?.kind === "skill" && current.value.text === text && current.value.start === start && current.value.end === last && current.value.keyword === keyword) return;
      current.value = { kind: "skill", text, start, end: last, keyword, field };
      index.value = 0;
      return;
    }

    if (slashBlocked()) { close(); return; }
    const match = /(?:^|\s)(\/[\p{L}\p{N}_.-]*)$/u.exec(before);
    if (!match) { dismissed = undefined; close(); return; }
    const start = end - match[1].length;
    const last = end + (text.slice(end).match(/^[\p{L}\p{N}_.-]*/u)?.[0].length ?? 0);
    const keyword = match[1].slice(1).toLowerCase();
    if (dismissed?.kind === "slash" && dismissed.text === text && dismissed.start === start && dismissed.end === last) return;
    if (current.value?.kind === "slash" && current.value.text === text && current.value.start === start && current.value.end === last &&
      current.value.keyword === keyword) return;
    current.value = { kind: "slash", text, start, end: last, keyword, field };
    index.value = 0;
  }

  async function pick(entry: PaletteEntry, approved=false) {
    const trigger = current.value;
    if (!trigger || !choices.value.includes(entry)) return;
    if (c.draft.value.text!==trigger.text || !trigger.field.isConnected) return;
    // /full 在旧实现是 default→agent 的别名，不是 approval_mode=full。离开受限模式必须明确确认。
    if (entry.kind==="mode" && (entry.mode==="agent" || entry.mode==="workflow") &&
        ["readonly","plan"].includes(c.options.current.value.mode) && !approved) {
      confirm.value={entry,trigger};return;
    }
    if(entry.kind==="mcp"||entry.kind==="plugin"){
      const allowed=entry.kind==="mcp"?ext.mcp.value:ext.plugin.value;
      if(slashBlocked()||!allowed.includes(entry)||scope.addReference?.({kind:entry.kind,value:entry.id,label:entry.label})!==true)return;
      dismissed=trigger;close();c.setDraft({text:trigger.text.slice(0,trigger.start)+trigger.text.slice(trigger.end)});
      await nextTick();if(trigger.field.isConnected){trigger.field.focus({preventScroll:true});trigger.field.setSelectionRange(trigger.start,trigger.start);}return;
    }
    if(entry.kind==="microapp"){
      if(slashBlocked()||!micro.items.value.includes(entry)||scope.addReference?.({kind:"microapp",value:entry.id,label:entry.label,version:entry.version})!==true)return;
      dismissed=trigger;close();c.setDraft({text:trigger.text.slice(0,trigger.start)+trigger.text.slice(trigger.end)});
      await nextTick();if(trigger.field.isConnected){trigger.field.focus({preventScroll:true});trigger.field.setSelectionRange(trigger.start,trigger.start);}return;
    }
    dismissed = trigger;
    close();
    if (entry.kind === "skill") {
      if (skillBlocked() || c.draft.value.text !== trigger.text) return;
      // 保留为明文 `$name ` 令牌，避免绕过 references.ts 对非白名单引用类型的校验，也兼容纯文本后端。
      const token = `$${entry.name} `;
      const nextText = trigger.text.slice(0, trigger.start) + token + trigger.text.slice(trigger.end).replace(/^ /, "");
      const caret = trigger.start + token.length;
      c.setDraft({ text: nextText });
      await nextTick();
      if (trigger.field.isConnected && (document.activeElement === trigger.field || document.activeElement === document.body)) {
        trigger.field.focus({ preventScroll: true });
        trigger.field.setSelectionRange(caret, caret);
      }
      return;
    }
    if (entry.kind === "capability") {
      const prefix = entry.id === "desktop"
        ? (en.value ? "Use computer control (desktop_observe / desktop_click / desktop_batch) to: " : "请使用电脑操控能力帮我操作电脑：")
        : (en.value ? "Use the built-in browser (check my open tabs with browser_tabs first) to: " : "请使用内置浏览器（先用 browser_tabs 查看我已打开的标签）帮我：");
      const nextText = trigger.text.slice(0, trigger.start) + prefix + trigger.text.slice(trigger.end).replace(/^ /, "");
      const caret = trigger.start + prefix.length;
      c.setDraft({ text: nextText });
      await nextTick();
      if (trigger.field.isConnected) {
        trigger.field.focus({ preventScroll: true });
        trigger.field.setSelectionRange(caret, caret);
      }
      return;
    }
    if (entry.kind === "action") {
      if (entry.action==="clear" && !c.clearLocalView()) return;
      c.setDraft({ text: entry.action==="clear" ? "" : trigger.text.slice(0, trigger.start) + trigger.text.slice(trigger.end) });
      if (entry.action === "clear") {
        // 仅清当前视图；不跳首页或删除持久消息。
      } else if (entry.action === "compact") {
        scope.notify(en.value ? "Context auto-compacts as token usage approaches the window limit." : "上下文接近窗口上限时会自动压缩；也可查看历史压缩卡片恢复。");
      } else if (entry.action === "init") {
        c.setDraft({ text: en.value ? "Analyze this repository structure, build/test commands, and key conventions, then create a concise AGENTS.md in the project root." : "请分析当前仓库结构、构建/测试命令与核心代码规范，并在项目根目录生成简洁的 AGENTS.md。" });
      }
      await nextTick();
      if (trigger.field.isConnected) trigger.field.focus({ preventScroll: true });
      return;
    }
    if(entry.kind!=="mode"||slashBlocked())return;
    const session = scope.sessionId, project = scope.projectId, route = scope.route;
    if (!await c.options.setOrdinaryMode(entry.mode) || session !== scope.sessionId || project !== scope.projectId
      || route !== scope.route || c.draft.value.text !== trigger.text) return;
    c.setDraft({ text: trigger.text.slice(0, trigger.start) + trigger.text.slice(trigger.end) });
    await nextTick();
    if (trigger.field.isConnected && (document.activeElement === trigger.field || document.activeElement === document.body)) {
      trigger.field.focus({ preventScroll: true });
      trigger.field.setSelectionRange(trigger.start, trigger.start);
    }
  }

  function key(e: KeyboardEvent) {
    if (e.defaultPrevented || e.isComposing || ("keyCode" in e && e.keyCode === 229) || e.ctrlKey || e.metaKey || e.altKey) return false;
    if (confirm.value) {
      if(e.key==="Escape"){e.preventDefault();dismissed=current.value;close();return true;}
      if(e.key==="Enter"){e.preventDefault();return true;} // 正文中的 Enter 不能充当第二次确认。
    }
    if (visible.value) {
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        if(!choices.value.length)return true;
        index.value = (index.value + choices.value.length + (e.key === "ArrowDown" ? 1 : -1)) % choices.value.length;
        return true;
      }
      if (e.key === "Escape") { e.preventDefault(); dismissed = current.value; close(); return true; }
      if (!e.shiftKey && (e.key === "Enter" || e.key === "Tab")) {
        e.preventDefault();
        if (!e.repeat && choices.value[index.value]) void pick(choices.value[index.value]);
        return true;
      }
      return false;
    }
    if (e.key === "Tab" && e.shiftKey && !slashBlocked()) {
      e.preventDefault();
      const mode = c.options.current.value.mode;
      const i = order.findIndex(item => item === mode);
      if (!e.repeat && !c.options.saving.value && i >= 0) void c.options.setOrdinaryMode(order[(i + 1) % order.length]);
      return true;
    }
    return false;
  }

  function microAction(what:"create"|"install"){
    const t=current.value;if(!t||t.kind!=="slash"||!microEmpty.value||slashBlocked()||!t.field.isConnected||t.field.value!==t.text||c.draft.value.text!==t.text)return;
    dismissed=t;close();
    if(what==="install"){openMicroCategory(scope);return;}
    const ask=en.value?"Help me create a micro app: ":"帮我创建一个微应用：";
    t.field.setRangeText(ask,t.start,t.end,"end");t.field.focus({preventScroll:true});c.setDraft({text:t.field.value});
  }
  function approve(){const item=confirm.value;if(item && item.trigger===current.value)void pick(item.entry,true);}
  function cancel(){const t=current.value;dismissed=t;close();if(t?.field.isConnected)t.field.focus({preventScroll:true});}
  function manageExtensions(){const t=current.value;if(!t||t.kind!=="slash"||slashBlocked()||ext.disabled.value<1||c.draft.value.text!==t.text)return;dismissed=t;close();scope.navigate("market");}
  return { confirm,approve,cancel,extFailed:ext.failed,extDisabled:ext.disabled,manageExtensions,microEmpty,microAction,microStatus:micro.state,choices, kind, index, visible, en, id, track, key, pick, close };
}
