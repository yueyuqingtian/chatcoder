import { h, type VNodeChild } from "vue";
import { NButton } from "naive-ui";
import { glyph } from "./glyph";
import { minimalMotion } from "../core/motion";
import "./preferenceSections.css";

export type Chapter = readonly [key: string, zh: string, en: string];

/** 目录只在本页内移动焦点；不改路由、不卸载表单，不覆盖现有编辑选区或发保存请求。 */
export function move(event: MouseEvent, key: string) {
  const button = event.currentTarget;
  if (!(button instanceof HTMLElement)) return;
  const root = button.closest(".pref-book");
  if (!root) return;
  const target = key === "top" ? root.querySelector<HTMLElement>(".pref-guide button") :
    Array.from(root.querySelectorAll<HTMLElement>("[data-chapter]")).find(n=>n.dataset.chapter===key);
  if (!target) return;
  target.focus({preventScroll:true});
  const destination = key === "top" ? root.closest(".ui-page-inner") ?? root : target;
  destination.scrollIntoView({block:"start",behavior:minimalMotion() ? "instant" : "smooth"});
}

export function guideBar(sections: readonly Chapter[], en: boolean, receipt?: VNodeChild) {
  return h("div",{class:"pref-guide"},[
    h("nav",{"aria-label":en?"On this page":"本页分组"},sections.map(([key,zh,us])=>
      h(NButton,{key,size:"small",quaternary:true,attrType:"button","data-jump":key,
        onClick:(ev:MouseEvent)=>move(ev,key)},
      {default:()=>[glyph(key,16),h("span",en?us:zh)]}))),
    receipt,
  ]);
}

export function chapter(key: string, title: string, en: boolean, extra?: VNodeChild) {
  return h("div",{class:"pref-head"},[
    h("h3",{"data-chapter":key,tabindex:-1},title),extra,
    h(NButton,{size:"small",quaternary:true,attrType:"button",class:"pref-top",
      "aria-label":en?"Back to top from "+title:"从"+title+"返回页首",
      onClick:(ev:MouseEvent)=>move(ev,"top")},
    {default:()=>glyph("back",16)}),
  ]);
}
