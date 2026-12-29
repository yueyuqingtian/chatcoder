import {defineComponent,h,nextTick,onBeforeUnmount,onMounted,onUpdated,ref,shallowRef,watch,type VNodeChild,type PropType} from "vue";
import {csvGrid,markdownGrid,rowMetrics,type Grid} from "../core/table";
import {glyph,rowTip,type Glyph} from "./rowTip";
import {writeClipboardText} from "../core/clipboard";
import "./table.css";

export type TableIcons=Record<"copy"|"ok"|"download"|"expand",Glyph>;
const data={type:Object as PropType<Grid>,required:true} as const;
export const TableActions=defineComponent({
  props:{
    data,icons:{type:Object as PropType<TableIcons>,required:true},
    markdown:Function as PropType<()=>Grid>,
    expand:Function as PropType<(button:HTMLButtonElement)=>void>,
    download:{type:Function as PropType<(csv:string)=>void>,required:true},
  },
  setup(props){
    const tip=rowTip(()=>false);
    const notice=ref("");
    let owner=0,timer:number|undefined;
    function clear(){
      owner++;
      window.clearTimeout(timer);
      notice.value="";
    }
    watch(()=>props.data,clear);
    onBeforeUnmount(clear);
    async function copy(){
      clear();
      const mine=owner;
      const ok=await writeClipboardText(markdownGrid(props.markdown?.()??props.data));
      if(mine===owner)notice.value=ok?"已复制":"复制失败，请检查剪贴板权限";
      if(mine===owner)timer=window.setTimeout(clear,1800);
    }
    function button(label:string,icon:Glyph,run:(node:HTMLButtonElement)=>void,done=false){
      return h("button",{type:"button",class:["btn btn-ghost btn-xs btn-icon-only md-table-tool",{"is-done":done}],
        "aria-label":label,...tip.help(done?"已复制":label),
        onClick:(event:MouseEvent)=>{tip.exit();run(event.currentTarget as HTMLButtonElement);},
      },[glyph(icon)]);
    }
    return ()=>{
      const done=notice.value==="已复制";
      return h("div",{class:"md-table-tools",role:"group","aria-label":"表格操作"},[
        h("span",{class:["wb-table-result",{"is-visible":notice.value&&!done}],role:"status"},notice.value),
        button("复制为 Markdown",done?props.icons.ok:props.icons.copy,copy,done),
        button("下载 CSV",props.icons.download,()=>props.download(csvGrid(props.data))),
        props.expand?button("展开查看表格",props.icons.expand,props.expand):null,tip.overlay(),
      ]);
    };
  },
});

const normal=(n:number)=>({start:0,end:n,before:0,after:0});
export const TableView=defineComponent({
  props:{data,large:Boolean,cell:Function as PropType<(row:number,col:number)=>VNodeChild[]>},
  setup(props){
    const root=ref<HTMLDivElement>();
    const count=()=>props.data.body.length;
    const windowed=()=>count()>80;
    let rows=rowMetrics(count());
    let width=0,closed=false,revision=0;
    let observer:ResizeObserver|undefined;
    const observed=new Set<Element>();
    const range=shallowRef(windowed()?rows.windowOf(0,720):normal(count()));
    function update(y?:number){
      if(!windowed())return;
      const box=root.value;
      const next=rows.windowOf(y??box?.scrollTop??0,box?.clientHeight||720);
      const old=range.value;
      if(old.start!==next.start||old.end!==next.end||old.before!==next.before||old.after!==next.after)range.value=next;
    }
    // 仅观察可见行。元素换代后丢弃旧回调，防止异步量高写入新表。
    function observe(){
      if(!observer||!root.value||!windowed())return;
      const active=new Set(root.value.querySelectorAll("tr[data-row]"));
      for(const el of observed)if(!active.has(el)){observer.unobserve(el);observed.delete(el);}
      for(const el of active)if(!observed.has(el)){observer.observe(el);observed.add(el);}
    }
    function reset(){
      revision++;
      observer?.disconnect();
      observed.clear();
      rows=rowMetrics(count());
      const box=root.value;
      if(box){box.scrollTop=0;box.scrollLeft=0;}
      range.value=windowed()?rows.windowOf(0,box?.clientHeight||720):normal(count());
      if(windowed()&&box)observer?.observe(box);
    }
    function measure(entries:ResizeObserverEntry[]){
      const box=root.value;
      if(!box||closed)return;
      const nextWidth=box.clientWidth;
      const prior=box.scrollTop,anchor=rows.locate(prior);
      const atEnd=prior>0&&prior+box.clientHeight>=box.scrollHeight-2;
      const inset=prior-rows.offset(anchor);
      if(nextWidth!==width&&nextWidth>0){
        width=nextWidth;
        rows=rowMetrics(count());
        for(const el of observed)rows.measure(Number(el.getAttribute("data-row")),el.getBoundingClientRect().height);
      }else{
        for(const entry of entries)if(observed.has(entry.target)){
          const el=entry.target;
          rows.measure(Number(el.getAttribute("data-row")),entry.borderBoxSize?.[0]?.blockSize||el.getBoundingClientRect().height);
        }
      }
      const keep=rows.offset(anchor)+inset;
      const stamp=revision;
      update(keep);
      // 更新占位以后再恢复同一可见行；用户主动滚动或内容已换则放弃补偿。
      if(atEnd||Math.abs(keep-prior)>=.5)void nextTick(()=>{
        if(closed||stamp!==revision||!box.isConnected||(!atEnd&&Math.abs(box.scrollTop-prior)>1))return;
        box.scrollTop=atEnd?box.scrollHeight:keep;
        update();
      });
    }
    onMounted(()=>{
      observer=new ResizeObserver(measure);
      if(windowed()&&root.value){observer.observe(root.value);observe();update();}
    });
    onUpdated(observe);
    watch(()=>props.data,reset);
    onBeforeUnmount(()=>{closed=true;observer?.disconnect();observed.clear();});
    function spacer(height:number,side:string){
      return height>0?h("tr",{key:side,"aria-hidden":"true"},[h("td",{
        colspan:props.data.head.length,style:{height:height+"px",padding:0,border:"none"},
      })]):null;
    }
    return ()=>{
      const {start,end,before,after}=range.value;
      const record=props.data;
      const long=windowed();
      const cell=(v:string,j:number,header:boolean,row=0)=>h(header?"th":"td",{
        class:header?"md-th":"md-td",key:j,scope:header?"col":undefined,
        style:{textAlign:record.align[j]??"left"},
      },props.cell?.(row,j)??v);
      const body=record.body.slice(start,end).map((row,offset)=>{
        const index=start+offset;
        return h("tr",{key:index,"data-row":index,"aria-rowindex":index+2},row.map((s,j)=>cell(s,j,false,index+1)));
      });
      return h("div",{
        ref:root,class:["md-table-scroll","wb-table",{"is-windowed":long,"is-wide":props.large}],
        role:"region",tabindex:0,"aria-label":props.large?"表格预览内容":"表格内容",
        "data-grid-mode":long?"window":"full",
        onScroll:()=>update(),
      },[h("table",{
        class:"md-table","aria-rowcount":record.body.length+1,
        style:long?{minWidth:Math.max(320,record.head.length*140)+"px"}:undefined,
      },[
        h("thead",[h("tr",{"aria-rowindex":1},record.head.map((s,i)=>cell(s,i,true)))]),
        h("tbody",[spacer(before,"top"),...body,spacer(after,"bottom")]),
      ])]);
    };
  },
});
