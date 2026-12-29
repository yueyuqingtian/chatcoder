import { h, nextTick, type Ref } from "vue";
import { NButton } from "naive-ui";
import "./scope-rail.css";

/** 键盘预览不等于切换。窄窗按钮换行后，上下键找最近一列，Enter 或空格才执行。 */
export function walkChoices(e: KeyboardEvent) {
  if (e.isComposing || e.keyCode === 229 || e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return;
  if (!["Home","End","ArrowLeft","ArrowRight","ArrowUp","ArrowDown"].includes(e.key)) return;
  const target=e.target as HTMLElement;
  const group=target.parentElement;
  if (!group?.matches('[role="group"]') || (group!==e.currentTarget && group.parentElement!==e.currentTarget)) return;
  const options=Array.from(group.querySelectorAll<HTMLButtonElement>(":scope > button[aria-pressed]:enabled"))
    .filter(btn=>btn.getClientRects().length>0);
  const pos=options.indexOf(target as HTMLButtonElement);
  if (pos<0 || options.length<2) return;
  const sign=e.key==="ArrowLeft" || e.key==="ArrowUp" ? -1 : 1;
  let next=e.key==="Home" ? 0 : e.key==="End" ? options.length-1 : (pos+sign+options.length)%options.length;
  if (e.key==="ArrowUp" || e.key==="ArrowDown") {
    const bounds=options.map(b=>b.getBoundingClientRect());
    const first=bounds[pos];
    const rows=bounds.map((r,i)=>({i,dy:sign*(r.top-first.top),dx:Math.abs(r.left+r.width/2-first.left-first.width/2)}));
    const others=rows.filter(r=>Math.abs(r.dy)>first.height/2);
    if (others.length) {
      const forward=others.filter(r=>r.dy>0);
      const line=(forward.length ? forward : others).sort((a,b)=>a.dy-b.dy || a.dx-b.dx);
      next=line[0].i;
    }
  }
  e.preventDefault();
  e.stopPropagation();
  options[next].focus();
}

/** 开关直接筛选当前清单，不切页、不写设置。数字只统计已经读取的记录。 */
export function scopeRail<T extends string>(
  label: string, choices: readonly [T, string, number][], current: T, choose: (key: T) => void,
) {
  return h("div", { class: "scope-rail", role: "group", onKeydown: walkChoices, "aria-label": label }, choices.map(([key, text, count]) =>
    h(NButton, {
      key, size: "small", quaternary: true, "aria-pressed": current === key,
      onClick: () => { if (current !== key) choose(key); },
    }, { default: () => [text, h("span", { class: "scope-count" }, count)] })));
}

/** 只在显式跳转/翻页后还焦；异步刷新、输入和筛选都不改变焦点。 */
export function focusIn(root: Ref<HTMLElement | undefined>, selector: string) {
  void nextTick(() => {
    const node = root.value?.querySelector<HTMLElement>(selector);
    if (!node?.isConnected || node.matches(":disabled")) return;
    node.focus({ preventScroll: true });
    node.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "instant" });
  });
}
