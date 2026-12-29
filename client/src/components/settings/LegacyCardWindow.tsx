import { useLayoutEffect,useRef,useState,type ReactNode } from "react";
import { cardSlice,initialGrid,observeCardGrid } from "../../../../frontend/src/market/cardLayout";

/** 回退壳保留原操作组件；窗口位置、键盘步长和越界处理与默认壳相同。 */
export function LegacyCardWindow({count,pending,draw}:{count:number;pending:boolean;draw:(index:number)=>ReactNode}){
  const grid=useRef<HTMLDivElement>(null),countRef=useRef(count);
  const observer=useRef<ReturnType<typeof observeCardGrid>>();
  const [dims,resize]=useState(initialGrid);
  const [next,focus]=useState<number>();
  useLayoutEffect(()=>{
    const root=grid.current;
    if(!root)return;
    observer.current=observeCardGrid(root,()=>countRef.current,resize,focus);
    return ()=>{observer.current?.dispose();observer.current=undefined;};
  },[]);
  useLayoutEffect(()=>{countRef.current=count;observer.current?.changed();},[count]);
  useLayoutEffect(()=>{
    if(next==null)return;
    grid.current?.querySelector<HTMLElement>('[data-at="'+next+'"]')?.focus();
    focus(undefined);
  },[next]);
  const {start,end,before,after}=cardSlice(count,dims);
  return (
    <div ref={grid} className={"mkt-grid mkt-mini-window"+(pending?" is-loading":"")} role="list"
      aria-busy={pending} aria-label="微应用" style={{paddingTop:before,paddingBottom:after}}>
      {Array.from({length:end-start},(_,i)=>draw(start+i))}
    </div>
  );
}
