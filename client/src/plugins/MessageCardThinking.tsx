import { createViews } from "./viewSlots";
import { useLayoutEffect,useRef } from "react";
import { h,render } from "vue";
import { isBusy } from "../perf/bus";
import { NaiveHost } from "../components/ui/NaiveHost";
import { Body,Ticker,summary } from "../../../frontend/src/message-cards/Thinking";

const views = createViews("workbench.thinking-content", { Body, Ticker, summary });
if (import.meta.hot) import.meta.hot.dispose(views.dispose);

export const oldThinking=()=>typeof location==="undefined" || new URLSearchParams(location.search).get("legacy")==="1";
export function Preview({text,placeholder}:{text:string;placeholder?:string}){
  // 预览经常位于行内 span，保留行内 DOM，避免嵌入块级 div。
  const Draw = views.useView("Ticker");
  const root=useRef<HTMLSpanElement>(null);
  useLayoutEffect(()=>{const el=root.current!;return ()=>render(null,el);},[]);
  useLayoutEffect(()=>{render(h(Draw,{text,placeholder,busy:isBusy}),root.current!);},[Draw,text,placeholder]);
  return <span ref={root} data-card-renderer="vue" style={{display:"contents"}}/>;
}
export function Expanded({text}:{text:string}){
  const Draw = views.useView("Body");
  return <NaiveHost data-card-renderer="vue" style={{display:"contents"}} node={h(Draw,{text})}/>;
}
export function ThinkingSummary(p:{text:string;active:boolean;open:boolean;usage?:string;toggle():void}){
  const Draw = views.useView("summary");
  return <NaiveHost className={"tc-row has-output thinking-row"+(p.open?" expanded":"")+(p.active?" active":"")}
    role="button" aria-expanded={p.open} tabIndex={0} data-card-renderer="vue" onClick={p.toggle}
    onKeyDown={e=>{
      if(e.nativeEvent.isComposing||e.keyCode===229)return;
      if(e.key==="Enter"||e.key===" "){e.preventDefault();p.toggle();}
    }}
    node={h("span",{style:{display:"contents"}},Draw(p.text,p.open,p.active,p.usage,isBusy))}/>;
}
