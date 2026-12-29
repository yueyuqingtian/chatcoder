/** 只读表格：组件只拿到当前文件的两种只读能力，不持有桌面或文件接口。 */
import { computed, defineComponent, h, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch,
  type CSSProperties, type PropType, type VNode } from "vue";
import { NButton, NTooltip } from "naive-ui";
import { glyph } from "../design/glyph";
import { useEnglish } from "../theme";
import { axis, columnName, cover, SheetTiles, type Cell, type Region } from "../core/sheetTiles";
import "./spreadsheet.css";

type Sheet={name:string;rows:number;cols:number};
type Book={sheets:Sheet[];notice:string};
export type SheetReader={
  book(signal:AbortSignal):Promise<Book>;
  tile(name:string,row:number,col:number,signal:AbortSignal):Promise<Region>;
  wheel(value:number,delta:number,mode:number):number;
};

const px=(v:number)=>v+"px";
const step=(value:number,min:number,max:number)=>Math.max(min,Math.min(max,value));
function cellsInWindow(tiles:SheetTiles, window:ReturnType<typeof cover>){
  const merges=new Map<string,number[]>();
  for(const {key} of window)
    for(const m of tiles.loaded.get(key)?.merges??[])merges.set(m.join(":"),m);
  const cell=(row:number,col:number,merged=false)=>{
    const key=row+":"+col;
    const found=tiles.loaded.get(Math.floor(row/200)*200+":"+Math.floor(col/50)*50)?.cells.get(key);
    if(found||!merged)return found;
    // 合并锚点可能在当前块左侧或上方，服务也会在每个相交块中提供它。
    for(const block of window){
      const anchor=tiles.loaded.get(block.key)?.cells.get(key);
      if(anchor)return anchor;
    }
  };
  return {merges:[...merges.values()],cell};
}

export const SheetPreview=defineComponent({
  name:"SheetPreview",
  props:{read:{type:Object as PropType<SheetReader>,required:true}},
  setup(props){
    const english=useEnglish();
    const t=(cn:string,en:string)=>english.value?en:cn;
    const root=ref<HTMLDivElement>();
    const book=shallowRef<Book>();
    const index=ref(0);
    const meta=computed(()=>book.value?.sheets[index.value]);
    let opening:AbortController|undefined;
    const message=ref("");
    const updates=ref(0);
    const measurements=ref(0);
    const zoom=ref(100);
    const scale=computed(()=>zoom.value/100);
    const box=shallowRef({x:0,y:0,width:0,height:0});
    const widths=new Map<string,Map<number,number>>();
    const cache=new SheetTiles((row,col,signal)=>props.read.tile(meta.value!.name,row,col,signal),
      measured=>{if(measured)measurements.value++;updates.value++;});

    const vertical=computed(()=>{
      void measurements.value;
      return axis(meta.value?.rows??0,28,cache.heights);
    });
    const horizontal=computed(()=>{
      void measurements.value;
      const sizes=new Map(cache.widths);
      for(const [key,value] of widths.get(meta.value?.name??"")??[])sizes.set(key,value);
      return axis(meta.value?.cols??0,96,sizes);
    });
    const rows=computed(()=>vertical.value.window(box.value.y/scale.value,box.value.height/scale.value,5));
    const cols=computed(()=>horizontal.value.window(box.value.x/scale.value,box.value.width/scale.value,2));
    const visible=computed(()=>cover(rows.value,cols.value));
    const stamp=computed(()=>visible.value.map(v=>v.key).join("|"));
    watch([stamp,index],()=>{
      cache.update(visible.value);
      updates.value++;
    },{flush:"pre"});

    let raf=0,observer:ResizeObserver|undefined;
    function measure(){
      const el=root.value;
      if(!el)return;
      const x=el.scrollLeft,y=el.scrollTop,width=el.clientWidth,height=el.clientHeight;
      const old=box.value;
      if(x!==old.x||y!==old.y||width!==old.width||height!==old.height)box.value={x,y,width,height};
    }
    function scroll(){
      if(!raf)raf=requestAnimationFrame(()=>{raf=0;measure();});
    }
    async function load(){
      opening?.abort();
      const req=opening=new AbortController();
      message.value="";
      try{
        const next=await props.read.book(req.signal);
        if(!req.signal.aborted)book.value=next;
      }catch(e){if(!req.signal.aborted)message.value=String(e);}
    }
    onMounted(()=>{
      observer=new ResizeObserver(scroll);
      observer.observe(root.value!);
      measure();void load();
    });
    onBeforeUnmount(()=>{
      opening?.abort();cache.clear();observer?.disconnect();cancelAnimationFrame(raf);
    });

    let drag:{col:number;x:number;width:number;pointer:number}|undefined;
    function change(i:number){
      if(i===index.value)return;
      drag=undefined;
      cache.clear();index.value=i;measurements.value++;updates.value++;
      root.value?.scrollTo(0,0);measure();
    }
    function tabKey(e:KeyboardEvent){
      if(e.isComposing||e.keyCode===229||e.defaultPrevented||e.metaKey||e.altKey||e.ctrlKey)return;
      const n=book.value!.sheets.length;
      const i=e.key==="Home"?0:e.key==="End"?n-1:e.key==="ArrowLeft"?(index.value+n-1)%n:
        e.key==="ArrowRight"?(index.value+1)%n:-1;
      if(i<0)return;
      e.preventDefault();e.stopPropagation();change(i);
      (e.currentTarget as HTMLElement).closest('[role="tablist"]')?.querySelectorAll<HTMLElement>('[role="tab"]')[i]?.focus();
    }
    function setZoom(value:number,x=0,y=0){
      const host=root.value;
      const next=step(value,10,400);
      if(!host||zoom.value===next)return;
      const factor=next/zoom.value,i=index.value;
      const left=(host.scrollLeft+x)*factor-x,top=(host.scrollTop+y)*factor-y;
      zoom.value=next;
      box.value={...box.value,x:Math.max(0,left),y:Math.max(0,top)};
      void nextTick(()=>{
        if(host.isConnected&&i===index.value&&zoom.value===next){host.scrollTo(left,top);measure();}
      });
    }
    function wheel(e:WheelEvent){
      if(!e.ctrlKey||e.defaultPrevented)return;
      e.preventDefault();
      const r=root.value!.getBoundingClientRect();
      setZoom(props.read.wheel(zoom.value,e.deltaY,e.deltaMode),e.clientX-r.left,e.clientY-r.top);
    }
    function setWidth(col:number,value:number){
      const key=meta.value!.name;
      const map=widths.get(key)??new Map<number,number>();
      const result=step(value,40,1600);
      if(map.get(col)===result)return;
      map.set(col,result);widths.set(key,map);measurements.value++;
    }
    function fit(col:number){
      const ctx=document.createElement("canvas").getContext("2d");
      if(!ctx)return;
      ctx.font="12px sans-serif";
      let width=64;
      for(const block of cache.loaded.values()){
        for(const item of block.cells.values())if(item.col===col)
          width=Math.max(width,Math.min(1000,ctx.measureText(item.text).width+24));
      }
      setWidth(col,width);
    }

    function resize(index:number,size:number){
      const name=columnName(index);
      return h("div",{class:"resource-column-resize",role:"separator",tabindex:0,
        "aria-label":t("调整 "+name+" 列宽","Resize column "+name),"aria-orientation":"vertical",
        "aria-valuemin":Math.min(40,Math.round(size)),"aria-valuemax":1600,"aria-valuenow":Math.round(size),
        onPointerdown:(e:PointerEvent)=>{
          if(e.button!==0)return;
          e.preventDefault();drag={col:index,width:size,x:e.clientX,pointer:e.pointerId};
          (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
        },
        onLostpointercapture:()=>{drag=undefined;},onDblclick:()=>fit(index),
        onKeydown:(e:KeyboardEvent)=>{
          if(e.isComposing||e.keyCode===229||e.defaultPrevented||e.altKey||e.ctrlKey||e.metaKey)return;
          if(e.key==="ArrowLeft"||e.key==="ArrowRight"){
            e.preventDefault();e.stopPropagation();setWidth(index,size+(e.key==="ArrowRight"?16:-16));
          }
        }});
    }

    function toolbar(){
      const s=meta.value;
      const notice=book.value?.notice;
      const control=(title:string,icon:string,run:()=>void,disabled=false)=>
        h(NButton,{attrType:"button",size:"tiny",quaternary:true,disabled,"aria-label":title,onClick:run},
          {default:()=>glyph("",14,icon)});
      return h("div",{class:"resource-tools resource-format-tools resource-sheet-tools"},[
        h("div",{class:"resource-actions resource-zoom-actions"},[
          control(t("缩小表格","Zoom out"),"M5 12h14",()=>setZoom(zoom.value-10),zoom.value<=10),
          h(NTooltip,{delay:380},{default:()=>t("恢复 100%；Ctrl + 滚轮可连续缩放","Reset to 100%. Ctrl + wheel to zoom."),
            trigger:()=>h(NButton,{attrType:"button",quaternary:true,size:"tiny",onClick:()=>setZoom(100)},
              {default:()=>Math.round(zoom.value)+"%"})}),
          control(t("放大表格","Zoom in"),"M5 12h14 M12 5v14",()=>setZoom(zoom.value+10),zoom.value>=400),
        ]),
        h("div",{class:"resource-format-meta"},[
          h("span",{class:"resource-dimensions"},s?s.rows+t(" 行 · "," rows · ")+s.cols+t(" 列"," columns"):
            message.value?t("读取失败","Unavailable"):book.value?"":t("读取中…","Opening…")),
          notice&&h(NTooltip,{delay:240,style:{maxWidth:"min(320px,80vw)"}},{default:()=>notice,
            trigger:()=>h(NButton,{size:"tiny",quaternary:true,"aria-label":t("表格预览说明","Preview notes"),
              "aria-description":notice},{default:()=>glyph("",14,"M12 11v6M12 7v1M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0")})}),
        ]),
      ]);
    }
    function tabs(){
      return h("div",{class:"resource-sheet-tabs",role:"tablist","aria-label":t("工作表","Sheets")},
        book.value?.sheets.map((s,i)=>h(NButton,{
          key:s.name,size:"small",role:"tab","aria-selected":index.value===i,tabindex:index.value===i?0:-1,
          tertiary:index.value===i,quaternary:index.value!==i,onClick:()=>change(i),onKeydown:tabKey,
        },{default:()=>s.name})));
    }
    function grid(){
      const y=vertical.value,x=horizontal.value,s=scale.value;
      const vr=rows.value,vc=cols.value;
      const {merges,cell}=cellsInWindow(cache,visible.value);
      const children:VNode[]=[];
      const covered=new Map<number,Set<number>>();
      function draw(key:string,c:Cell|undefined,left:number,top:number,w:number,height:number,merged=false){
        // 空格仅由行列网线表示，避免在小比例下挂载成千空节点。
        if(!c&&!merged)return;
        children.push(h("div",{key,class:["resource-cell",merged&&"is-merged"],
          style:{...c?.style,fontSize:px((Number(c?.style?.fontSize)||12)*s),
            left:px((left+48)*s),top:px((top+28)*s),width:px(w*s),height:px(height*s)} as CSSProperties},
        c?.text??""));
      }
      if(vr.length&&vc.length){
        const r0=vr[0].index,r1=vr[vr.length-1].index,c0=vc[0].index,c1=vc[vc.length-1].index;
        for(const [a,b,end,right] of merges){
          if(a>r1||b>c1||end<=r0||right<=c0)continue;
          for(let r=Math.max(a,r0);r<Math.min(end,r1+1);r++){
            const mask=covered.get(r)??new Set<number>();
            for(let col=Math.max(b,c0);col<Math.min(right,c1+1);col++)mask.add(col);
            covered.set(r,mask);
          }
          draw("m"+a+":"+b,cell(a,b,true),x.at(b),y.at(a),x.at(right)-x.at(b),y.at(end)-y.at(a),true);
        }
      }
      const labels:VNode[]=[];
      for(const r of vr){
        const mask=covered.get(r.index);
        for(const c of vc){
          if(!mask?.has(c.index))draw(r.index+":"+c.index,cell(r.index,c.index),c.start,r.start,c.size,r.size);
        }
        const top=px((r.start+28)*s),height=px(r.size*s);
        labels.push(h("div",{key:"l"+r.index,class:"resource-row",style:{top,height,left:px(box.value.x)}},r.index+1));
      }
      for(const c of vc){
        const left=px((c.start+48)*s),width=px(c.size*s);
        labels.push(h("div",{key:"h"+c.index,class:"resource-column",style:{left,width,top:px(box.value.y)}},
          [columnName(c.index),resize(c.index,c.size)]));
      }
      // 只在窗口附近画网格，不创建与整张工作表等高的合成图层。
      const first=vr[0],last=vr.at(-1),left=vc[0],right=vc.at(-1);
      const rules:VNode[]=[];
      if(first&&last&&left&&right){
        for(const r of vr)rules.push(h("i",{key:"r"+r.index,class:"wb-sheet-h","aria-hidden":true,
          style:{top:px((r.start+r.size+28)*s),left:px((left.start+48)*s),width:px((right.start+right.size-left.start)*s)}}));
        for(const c of vc)rules.push(h("i",{key:"c"+c.index,class:"wb-sheet-v","aria-hidden":true,
          style:{left:px((c.start+c.size+48)*s),top:px((first.start+28)*s),height:px((last.start+last.size-first.start)*s)}}));
      }
      return h("div",{style:{position:"relative",width:px((x.total+48)*s),height:px((y.total+28)*s),
        minWidth:"100%",minHeight:"100%"}},[
        ...rules,...children,...labels,
        h("div",{class:"resource-grid-corner",style:{top:px(box.value.y),left:px(box.value.x)}}),
      ]);
    }

    return ()=>{
      void updates.value;
      const empty=!!book.value&&(!meta.value?.rows||!meta.value.cols);
      const error=message.value||cache.failures.values().next().value;
      const loading=!error&&!empty&&(!book.value||visible.value.some(b=>!cache.loaded.has(b.key)));
      const initial=loading&&!cache.loaded.size;
      return h("div",{class:"resource-sheet wb-sheet","data-renderer":"vue","data-retained":cache.loaded.size},[
        toolbar(),
        h("div",{class:"wb-sheet-body"},[
          h("div",{class:"resource-grid",ref:root,tabindex:0,role:"region","aria-label":t("只读工作表","Read-only sheet"),
            "aria-busy":loading,style:{"--sheet-scale":scale.value},onScroll:scroll,onWheel:wheel,
            onPointermove:(e:PointerEvent)=>{
              if(drag&&drag.pointer===e.pointerId)setWidth(drag.col,drag.width+(e.clientX-drag.x)/scale.value);
            },onPointerup:()=>{drag=undefined;},onPointercancel:()=>{drag=undefined;},
          },[!empty&&grid(),empty&&h("div",{class:"resource-state",role:"status"},t("空白工作表","Empty sheet"))]),
          initial&&h("div",{class:"resource-grid-overlay",role:"status"},
            meta.value?t("正在加载工作表…","Loading cells…"):t("正在读取工作簿…","Opening workbook…")),
          error&&h("div",{class:"resource-grid-overlay",role:"alert"},[
            h("strong",t("无法读取工作表","Unable to open sheet")),h("p",error),
            h(NButton,{size:"small",onClick:()=>book.value?cache.retry():void load()},{default:()=>t("重试","Retry")}),
          ]),
        ]),
        tabs(),
      ]);
    };
  },
});
