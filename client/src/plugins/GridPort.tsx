/** 静态纯文本表格的受控入口。公式/富单元格保留原完整组件；数据交接不经过 HTML。 */
import {lazy,memo,useMemo,useRef,useState,useSyncExternalStore,type ReactNode} from "react";
import {h} from "vue";
import {installGroup} from "../../../frontend/src/core/plugins";
import {plainGrid,projectTable,type Grid} from "../../../frontend/src/core/table";
import {TableView,TableActions} from "../../../frontend/src/plugins/table";
import {IconTable} from "../components/icons";
import {Dialog} from "../components/ui/Dialog";
import {NaiveHost} from "../components/ui/NaiveHost";
import {downloadCsv} from "../components/ui/tableFile";
import {glyph} from "./rowGlyph";


const entries=installGroup("workbench.table",{view:TableView,actions:TableActions});
if(import.meta.hot)import.meta.hot.dispose(entries.dispose);
const icons={copy:glyph("copy",14,"copy"),download:glyph("download",14,"download"),
  ok:glyph("check",14,"check"),expand:glyph("fullscreen",14,"maximize")};
const saved=new Map<string,Grid>();
let length=0;
function prepare(source:string,cache:boolean,parse:(source:string)=>Grid|null){
  const cached=cache?saved.get(source):undefined;
  if(cached)return cached;
  try{
    const table=parse(source);
    if(table&&cache){
      saved.set(source,table);
      length+=source.length;
      while(saved.size>12||length>240000){
        const first=saved.keys().next().value!;
        length-=first.length;
        saved.delete(first);
      }
    }
    return table;
  }catch{return null;}
}

function GridCard({data}:{data:Grid}){
  const [open,setOpen]=useState(false);
  const button=useRef<HTMLButtonElement|null>(null);
  useSyncExternalStore(entries.subscribe,entries.version);
  const View=entries.get("view")??TableView;
  const Actions=entries.get("actions")??TableActions;
  const expand=(trigger:HTMLButtonElement)=>{button.current=trigger;setOpen(true);};
  function actions(docked:boolean){
    return <NaiveHost style={{display:"contents"}} node={h(Actions,{
      data,icons,download:downloadCsv,expand:docked?expand:undefined,
    })}/>;
  }
  return <div className="md-body" data-text-renderer="vue-table">
    <div className="md-table-block">
      <div className="md-table-card">
        <div className="md-table-head">
          <span className="md-table-meta">
            <IconTable size={13}/><span>表格</span>
            <span className="md-table-dim">· {data.body.length} 行 × {data.head.length} 列</span>
          </span>
          {actions(true)}
        </div>
        <NaiveHost style={{display:"contents"}} node={h(View,{data})}/>
      </div>
      <Dialog open={open} title="表格预览" onClose={()=>setOpen(false)} returnFocusRef={button}
        actions={actions(false)} width={1080} subtitle="在更大的可滚动视图中查看表格。"
        className="md-table-dialog" bodyClassName="md-table-dialog-body">
        <div className="md-body md-table-modal">
          <NaiveHost className="md-table-card" node={h(View,{data,large:true})}/>
        </div>
      </Dialog>
    </div>
  </div>;
}

type Props={source:string;cache?:boolean;fallback:ReactNode};
// 快速路径未能证明语义一致时，才请求完整 GFM；未解析文本绝不作为 HTML。
const CheckedGrid=lazy(async()=>{
  const {parseSource}=await import("./articlePlans");
  const parse=(source:string)=>projectTable(parseSource(source));
  return {default:function ParsedGrid({source,cache=true,fallback}:Props){
    const model=useMemo(()=>prepare(source,cache,parse),[source,cache]);
    return model?<GridCard data={model}/>:fallback;
  }};
});
export default memo(function GridCandidate({source,cache=true,fallback}:Props){
  const model=useMemo(()=>prepare(source,cache,plainGrid),[source,cache]);
  return model?<GridCard data={model}/>:<CheckedGrid source={source} cache={cache} fallback={fallback}/>;
});
