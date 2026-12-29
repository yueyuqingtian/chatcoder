import { defineComponent, h, nextTick, onBeforeUnmount, ref, type PropType, type VNode, type VNodeChild } from "vue";
import { NButton } from "naive-ui";
import FloatingPanel from "../design/FloatingPanel.vue";
import { passiveTip } from "../design/passiveTip";

export type Status = "pending" | "running" | "done" | "interrupted" | "failed";
export type Icons = Record<"listChecks" | "robot" | "deploymentUnit" | "diff" | "branches" |
  "nodeIndex" | "terminal" | "border", string>;

export const tip = passiveTip("top", 360, "min(344px, 86vw)");
export const hint = (text: string) => h("span", { class:"tcard-row-hint" }, text);
export const slotIcon = (icon:VNode) => h("span", { class:"tcard-ic" }, icon);

const stroke = {
  viewBox:"0 0 24 24", fill:"none", stroke:"currentColor", "stroke-width":2,
  "stroke-linecap":"round", "stroke-linejoin":"round", "aria-hidden":"true", focusable:"false",
};
export function icon(d:string, size = 16, cls = "") {
  return h("svg", { ...stroke, width:size, height:size, class:cls }, h("path", {d}));
}

/** 完成/中断/失败保留独立形状，避免仅靠颜色区分结果。 */
export function step(status:Status) {
  const d = { running:"M12 4a8 8 0 0 1 8 8", done:"M8 12l3 3 5-6",
    failed:"M9 9l6 6M15 9l-6 6", pending:"", interrupted:"M10 9v6M14 9v6" }[status];
  return h("svg", { ...stroke, width:16, height:16, class:"tcard-step is-" + status }, [
    h("circle", {cx:12, cy:12, r:8, "stroke-opacity":status==="running" ? 0.25 : 1}),
    d && h("path", {d, class:status==="running" ? "tcard-step-arc" : undefined}),
  ]);
}

interface Line {
  key:string;
  icon:VNode;
  text:string;
  cls?:string;
  trailing?:VNodeChild;
  tip?:string;
  strong?:boolean;
  action?:()=>void;
  statusLabel?:string;
}
export function row(line:Line, inPopover=false) {
  const clickable = !!line.action;
  const cls = inPopover ? ["tcard-fold-item", clickable && "is-btn"] : ["tcard-row", clickable && "tcard-row-btn"];
  const content = () => h(clickable ? "button" : "div", {
    key:line.key, class:[...cls, line.cls], type:clickable ? "button" : undefined,
    onClick:line.action, "aria-description":line.statusLabel ?? line.tip,
  }, [
    slotIcon(line.icon),
    h("span", { class:[inPopover ? "tcard-fold-text" : "tcard-row-text",
      line.strong && "tcard-row-strong"] }, line.text),
    line.trailing,
  ]);
  return inPopover ? content() : tip(line.tip || line.text, content, line.key);
}

interface Fold {
  label:string;
  en:boolean;
  count:number;
  hint?:string;
  item:(index:number)=>VNode;
}
const pageSize = 12;
const stop = (event:Event) => event.stopPropagation();
/**
 * plan-20261216：折叠段在关闭状态不创建正文 VNode；浮层只生成本页。
 * 键序和原始步骤顺序一致。点击固定、悬停离开、Esc 返回与组件卸载各自释放计时器。
 */
const FoldView = defineComponent({
  name:"SessionPanelFold",
  props:{ model:{type:Object as PropType<Fold>, required:true} },
  setup(props) {
    const active = ref(false);
    const pinned = ref(false);
    const page = ref(0);
    const trigger = ref<HTMLButtonElement>();
    const list = ref<HTMLElement>();
    const cardEdge = () => (trigger.value?.closest(".tcard-shell") as HTMLElement | null) ?? trigger.value ?? null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const cancel = () => { clearTimeout(timer); timer=undefined; };
    onBeforeUnmount(cancel);
    const close = (focus=false) => {
      cancel();
      pinned.value = active.value = false;
      if (focus) trigger.value?.focus({preventScroll:true});
    };
    const enter = () => {
      cancel();
      if (!active.value) timer=setTimeout(() => { active.value = true; },220);
    };
    const leave = () => {
      cancel();
      if (!pinned.value) timer=setTimeout(close,180);
    };
    const focusContent = () => void nextTick(() => {
      const root = list.value;
      if (!active.value || !root) return;
      root.scrollTop = 0;
      (root.querySelector<HTMLButtonElement>("button:not(:disabled)") ?? root).focus({preventScroll:true});
    });
    const toggle = (e:MouseEvent) => {
      stop(e);
      if (pinned.value) return close(true);
      cancel();
      pinned.value = active.value = true;
      if (e.detail===0) focusContent();
    };
    const escape = (e:KeyboardEvent) => {
      if (e.key!=="Escape" || e.isComposing || e.keyCode===229 || e.defaultPrevented || !active.value) return;
      e.preventDefault();
      stop(e);
      close(true);
    };
    const navigate = (i:number) => {
      page.value = i;
      pinned.value = true;
      focusContent();
    };
    return () => {
      const model = props.model;
      const pages = Math.ceil(model.count / pageSize);
      const current = Math.max(0, Math.min(page.value, pages-1));
      const first = current*pageSize;
      const last = Math.min(first+pageSize, model.count);
      const previous = model.en ? "Previous" : "上一页";
      const next = model.en ? "Next" : "下一页";
      return h("span", { class: "tcard-fold-anchor" }, [
        h("button", {
          ref:trigger, type:"button", class:"tcard-row tcard-row-btn tcard-row-fold",
          "aria-haspopup":"dialog", "aria-expanded":active.value, "aria-label":model.label,
          onClick:toggle, onMouseenter:enter, onMouseleave:leave, onKeydown:escape,
        }, [slotIcon(icon("M15 18 9 12 15 6",14)), h("span",{class:"tcard-row-text"},model.label)]),
        // plan-1223-subagent-pop-1：以整张 .tcard-shell 左缘为基准自适应弹出，不再贴着窄行按钮定位。
        h(FloatingPanel, {
          open: active.value,
          anchor: trigger.value ?? null,
          edge: cardEdge(),
          side: "left",
          align: "start",
          gap: 10,
          unstyled: true,
          constrainHeight: true,
          ariaLabel: model.label,
          ignore: () => [trigger.value],
          onClose: (byEsc: boolean) => close(byEsc),
          onMouseenter: cancel,
          onMouseleave: leave,
        }, {
          default: () => h("div", {
            role:"dialog", class:"tcard-fold-pop", "aria-label":model.label,
            onPointerdown:stop,
            onClick:(e:MouseEvent) => {
              stop(e);
              if ((e.target as Element).closest(".tcard-fold-item.is-btn, .tcard-owner")) close();
            },
          }, [
            h("div",{class:"tcard-fold-head"},model.label + (model.hint ? " · "+model.hint : "")),
            h("div", {ref:list, class:"tcard-fold-list", tabindex:-1, key:first},
              Array.from({length:last-first},(_,i)=>model.item(first+i))),
            pages>1 && h("div", {class:"tcard-page",style:{
              display:"flex",alignItems:"center",justifyContent:"space-between",marginTop:"6px",
            }}, [
              h(NButton,{size:"small",quaternary:true,disabled:current===0,onClick:()=>navigate(current-1)},
                {default:()=>previous}),
              h("span",{"aria-live":"polite"},(current+1)+" / "+pages),
              h(NButton,{size:"small",quaternary:true,disabled:current+1>=pages,onClick:()=>navigate(current+1)},
                {default:()=>next}),
            ]),
          ]),
        }),
      ]);
    };
  },
});

export const fold = (key:string, model:Fold) => h(FoldView, {key,model});
