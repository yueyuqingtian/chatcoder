/** 原生 Vue 首页。既有输入框、项目选择、用量热图与可交互邮票保留各自工作流。 */
import { h, defineComponent, ref, useId, shallowRef, onMounted, onBeforeUnmount, type PropType } from "vue";
import { NButton, NTooltip } from "naive-ui";
import type { Bridge, Frame } from "../core/host";
import { glyph, imprint } from "../design/glyph";
import { welcomeText } from "../design/homeCopy";
import { followHistory, type TaskLink } from "../core/homeHistory";
import { rowTip } from "./rowTip";
import "../design-support/home-task.css";

const guideKey = "chatcoder.welcome.dismissed.v1";
const props = {
  frame: { type: Object as PropType<Frame>, required: true as const },
  bridge: { type: Object as PropType<Bridge>, required: true as const },
};

function focusInput() {
  window.dispatchEvent(new CustomEvent("chatcoder:focus-composer"));
}
function openCommands() {
  window.dispatchEvent(new KeyboardEvent("keydown", { key: "k", ctrlKey: true, cancelable: true }));
}

// 方向键仅在本组按钮之间移动，不代替 Enter/空格执行，也不截取编辑器输入。
function moveInGroup(e: KeyboardEvent) {
  if (e.isComposing || e.keyCode === 229 || e.ctrlKey || e.altKey || e.metaKey || e.shiftKey) return;
  if (!["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End"].includes(e.key)) return;
  const host = e.currentTarget as HTMLElement;
  const nodes = Array.from(host.querySelectorAll<HTMLButtonElement>("button:enabled"));
  const active = nodes.indexOf(e.target as HTMLButtonElement);
  if (active < 0) return;
  const next = e.key === "Home" ? 0 : e.key === "End" ? nodes.length-1 :
    (active + (e.key === "ArrowLeft" || e.key === "ArrowUp" ? -1 : 1) + nodes.length) % nodes.length;
  e.preventDefault();
  e.stopPropagation();
  nodes[next].focus();
}

const GettingStarted = defineComponent({
  props: { frame: props.frame },
  setup(input) {
    // plan-20261216-qa-onboarding：已完成首任务时默认精简；主动展开不受历史记录影响。
    const intent = ref<boolean | null>(null);
    const guideId = "print-guide-" + useId();
    try { if (localStorage.getItem(guideKey) === "1") intent.value = false; } catch { /* 隐私模式 */ }
    function setGuide(open: boolean) {
      intent.value = open;
      try {
        if (open) localStorage.removeItem(guideKey);
        else localStorage.setItem(guideKey, "1");
      } catch { /* 保留本页选择 */ }
    }
    return () => {
      const f = input.frame;
      const words = welcomeText();
      const showGuide = intent.value ?? (!f.hasModel || !f.hasProject || !f.hasHistory);
      // 折叠和展开共用同一个按钮节点，Enter / 空格切换后焦点仍在原处。
      const trigger = h(NTooltip, { key: "guide-toggle", delay: 250 }, {
        trigger: () => h(NButton, {
          size: showGuide ? "tiny" : "small", quaternary: true, onClick: () => setGuide(!showGuide),
          "aria-expanded": showGuide, "aria-controls": showGuide ? guideId : undefined,
        }, { default: () => showGuide ? words.hide : [glyph("draft", 16), words.show] }),
        default: () => showGuide ? words.later : words.guide,
      });
      if (!showGuide) return h("nav", { class: "wb-actions", "aria-label": words.shortcuts, onKeydown: moveInGroup }, [
        h(NButton, { key: "find", size: "small", quaternary: true, onClick: openCommands }, {
          default: () => [glyph("search", 16), words.search, h("kbd", "Ctrl K")],
        }),
        h(NButton, { key: "add", size: "small", quaternary: true, onClick: f.selectProject }, () => [glyph("project", 16), words.add]),
        h(NButton, { key: "models", size: "small", quaternary: true, onClick: f.configureModel }, () => [glyph("models", 16), words.models]),
        h("div", { key: "guide-caption", class: "wb-resume" }, [trigger]),
      ]);
      const steps = [
        { label: words.connect, icon: "models", hint: f.hasModel ? words.connected : words.provider, ready: f.hasModel, action: f.configureModel },
        { label: words.add, icon: "project", hint: f.hasProject ? words.added : words.open, ready: f.hasProject, action: f.selectProject },
        { label: words.task, icon: "draft", hint: f.hasModel && f.hasProject ? words.goal : words.draft, ready: false, action: focusInput },
      ];
      const active = steps.findIndex(s => !s.ready);
      return h("nav", { class: "wb-start", "aria-label": words.guide }, [
        h("div", { key: "guide-caption", class: "wb-caption" }, [
          h("span", { key: "status" }, [words.start, h("small", { "aria-live": "polite" }, words.step(active + 1))]),
          trigger,
        ]),
        h("div", { key: "steps", class: "wb-steps", id: guideId, onKeydown: moveInGroup }, steps.map(({ label, ready, action, icon, hint }, i) =>
          h(NButton, {
            key: label, size: "small", type: "default",
            quaternary: true, onClick: action, "data-ready": ready, "aria-current": i === active ? "step" : undefined,
            "aria-label": label + (ready ? words.done : ""), "aria-describedby": guideId + "-step-" + i,
          }, { default: () => [
            glyph(ready ? "check" : icon, 20),
            h("span", { class: "print-step-copy" }, [h("strong", label),
              h("span", { id: guideId + "-step-" + i }, hint)]),
            i === active && glyph("arrow", 16),
          ] }))),
      ]);
    };
  },
});

function taskTime(stamp:number){
  const d=new Date(stamp);
  if(!stamp || !Number.isFinite(d.getTime()))return "";
  const two=(n:number)=>String(n).padStart(2,"0");
  const month=two(d.getMonth()+1)+"/"+two(d.getDate());
  return (d.getFullYear()===new Date().getFullYear()?"":d.getFullYear()+"/")+month+" "+two(d.getHours())+":"+two(d.getMinutes());
}

const RecentTasks=defineComponent({
  name:"HomeRecentTasks",
  props:{bridge:props.bridge},
  setup(input){
    const links=shallowRef<readonly TaskLink[]>([]);
    const tip=rowTip(()=>false);
    let off:(()=>void)|undefined;
    onMounted(()=>{off=followHistory(input.bridge,rows=>{tip.exit();links.value=rows;});});
    onBeforeUnmount(()=>off?.());
    return ()=>{
      if(!links.value.length)return null;
      const words=welcomeText();
      return h("section",{class:"es-recent","aria-label":words.recent,onKeydown:moveInGroup},[
        h("h2",words.recent),
        ...links.value.map(task=>{
          const title=task.title||words.unnamed;
          const time=taskTime(task.stamp);
          return h(NButton,{key:task.id,size:"small",quaternary:true,class:"es-recent-task",
            "aria-label":words.resume+" · "+title+(time?" · "+time:""),
            ...tip.help(title+(time?" · "+time:"")),onClick:()=>{tip.exit();task.open();}},
            {default:()=>[
              glyph("chat",16),h("span",{class:"es-recent-name"},title),
              time&&h("time",{class:"es-recent-time",datetime:new Date(task.stamp).toISOString()},time),glyph("arrow",15),
            ]});
        }),
        tip.overlay(),
      ]);
    };
  },
});

export const Home = defineComponent({
  name: "WorkbenchHome",
  props: {...props,classic:Boolean},
  setup(input) {
    return () => {
      const { frame, bridge: b } = input;
      return h("div", { class: "workspace workspace-empty wb-home", "data-plugin": "home" }, [
        h("div", { ref: b.ref("texture"), class: "wb-pass" }),
        h("div", { class: "ws-body ws-empty" }, [
          h("div", { class: "empty-state es-home" }, [
            h("div", { class: "es-hero" }, [
              h("div", { class: "es-hero-inner" }, [
                h("div", { class: "es-welcome" }, [
                  h("div", { class: "es-headline" }, [
                    h("div", { class: "wb-eyebrow" }, [
                      imprint(), "ChatCoder",
                    ]),
                    h("h1", { class: "es-title" }, welcomeText().title),
                    h("div", { class: "es-sub es-sub-ws" }, [
                      h("span", welcomeText().project), h("div", { ref: b.ref("workspace"), class: "wb-pass" }),
                    ]),
                  ]),
                  h("div", { ref: b.ref("badge"), class: "wb-pass" }),
                ]),
                !input.classic && h(GettingStarted, { frame }),
              ]),
            ]),
            h("div", { ref: b.ref("composer"), class: "es-composer" }),
            h("div", {class:"es-home-after"}, [
              h("div", {class:"es-home-history"}, [
                h(RecentTasks, {bridge:b}),
                h("div", {ref:b.ref("usage"),class:"wb-pass"}),
              ]),
            ]),
          ]),
        ]),
      ]);
    };
  },
});
