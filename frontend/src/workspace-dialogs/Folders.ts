import { defineComponent, h, nextTick, ref, watch, type PropType, type VNode } from "vue";
import { NButton, NInput, NPagination, NTooltip } from "naive-ui";
import { glyph } from "../design/glyph";
import "./workspace.css";

type Folder={name:string;path:string};
type Listing={path:string;parent:string|null;crumbs:Folder[];entries:Folder[];places:Folder[];truncated?:boolean};
export type BrowserProps={
  listing:Listing|null; loading:boolean; error:string|null;
  enter(path:string):void; choose(path:string):void; cancel():void;
  icon(name:string):VNode;
};

export function pager(count:number,size:number,current:number,choose:(page:number)=>void){
  if(count<=size)return null;
  return h(NPagination,{class:"wb-source-pages",size:"small",pageSlot:5,page:current,
    pageSize:size,itemCount:count,onUpdatePage:choose});
}

export function tip(text:string,trigger:()=>VNode){
  return h(NTooltip,{delay:420,style:{maxWidth:"min(84vw,480px)",overflowWrap:"anywhere"}},
    {default:()=>text,trigger});
}

export const FolderList=defineComponent({
  props:{view:{type:Object as PropType<BrowserProps>,required:true}},
  setup(p){
    const list=ref<HTMLElement>(),page=ref(1),query=ref("");
    const count=32;
    function top(){if(list.value)list.value.scrollTop=0;}
    function reset(){query.value="";page.value=1;top();}
    watch(()=>p.view.listing,reset);
    const rows=()=>Array.from(list.value?.querySelectorAll<HTMLElement>("[data-dir-index]")??[]);
    function jump(to:number,index?:number){
      page.value=to;
      top();
      if(index!=null)nextTick(()=>{
        const range=rows();
        range[Math.min(index,range.length-1)]?.focus();
      });
    }
    function navigate(e:KeyboardEvent,index:number,total:number){
      if(e.isComposing||e.keyCode===229||e.altKey||e.metaKey||e.ctrlKey||p.view.loading)return;
      const where:Record<string,number>={
        Home:0,End:total-1,ArrowDown:index+1,ArrowUp:index-1,PageUp:index-count,PageDown:index+count,
      };
      if(!Object.hasOwn(where,e.key))return;
      e.preventDefault();e.stopPropagation();
      const target=Math.max(0,Math.min(total-1,where[e.key]));
      jump(Math.floor(target/count)+1,target%count);
    }
    return ()=>{
      const v=p.view,dir=v.listing,atRoot=!dir?.path;
      const enter=(path:string)=>{if(!v.loading)v.enter(path);};
      const raw=dir?.entries??[];
      const needle=query.value.trim().toLocaleLowerCase();
      const found=needle?raw.filter(row=>row.name.toLocaleLowerCase().includes(needle)):raw;
      const first=(page.value-1)*count;
      return [
        h("nav",{class:"pd-fb-crumbs","aria-label":"当前位置"},[
          h("button",{type:"button",class:["pd-fb-crumb",atRoot&&"is-current"],
            "aria-current":atRoot?"location":undefined,disabled:v.loading,onClick:()=>enter("")},[
            glyph("desktop",13),h("span","此电脑"),
          ]),
          ...dir?.crumbs.map((c,i)=>{
            const current=i===dir.crumbs.length-1;
            return h("span",{key:c.path,class:"pd-fb-crumb-wrap"},[
              glyph("",11,"m9 5 7 7-7 7"),h("button",{type:"button",class:["pd-fb-crumb",current&&"is-current"],
                "aria-current":current?"location":undefined,disabled:v.loading,onClick:()=>enter(c.path)},c.name),
            ]);
          })??[],
        ]),
        raw.length>count&&h("div",{class:"wb-source-search"},[
          h(NInput,{size:"small",value:query.value,placeholder:"筛选当前目录",clearable:true,
            inputProps:{"aria-label":"筛选当前目录"},onUpdateValue:(text:string)=>{query.value=text;jump(1);}}),
          h("span",{role:"status"},found.length+" 个"),
        ]),
        h("div",{class:["pd-fb-list",v.loading&&"is-loading"],ref:list,"aria-busy":v.loading},[
          atRoot&&dir?.places.length?h("div",{class:"pd-fb-places"},dir.places.map(item=>
            h("button",{key:item.path,type:"button",class:"pd-fb-place",disabled:v.loading,
              onClick:()=>enter(item.path)},[v.icon(item.name),h("span",item.name)]))):null,
          !atRoot&&dir&&dir.parent!=null&&h("button",{type:"button",class:"pd-fb-row is-up",
            disabled:v.loading,onClick:()=>enter(dir.parent??"")},[
            glyph("back",14),h("span",{class:"pd-fb-name"},"返回上一级"),
          ]),
          ...found.slice(first,first+count).map((item,i)=>tip(item.path,()=>h("button",{
            type:"button",class:"pd-fb-row","data-dir-index":first+i,"aria-disabled":v.loading,
            onKeydown:(e:KeyboardEvent)=>navigate(e,first+i,found.length),
            onClick:()=>enter(item.path),onDblclick:()=>{if(!atRoot&&!v.error)v.choose(item.path);},
          },[
            atRoot?glyph("",15,"M4 5h16l2 10H2L4 5Zm-2 10v5h20v-5M16 17.5h2"):v.icon(item.name),
            h("span",{class:"pd-fb-name"},item.name),glyph("",13,"m9 5 7 7-7 7"),
          ]))),
          v.loading&&h("div",{class:"pd-fb-empty",role:"status"},"正在读取目录…"),
          !v.loading&&!v.error&&!found.length&&h("div",{class:"pd-fb-empty",role:"status"},
            needle?"没有匹配的文件夹":atRoot?"未找到可用位置":"这里没有子文件夹，可直接选择当前文件夹"),
          v.error&&h("div",{class:"pd-fb-empty is-error",role:"alert"},v.error),
          dir?.truncated&&h("div",{class:"pd-fb-empty"},"文件夹过多，仅显示前 1000 个"),
        ]),
        pager(found.length,count,page.value,n=>jump(n)),
        h("div",{class:"pd-fb-foot"},[
          tip(dir?.path||"先选一个位置",()=>h("span",{class:"pd-fb-cur",tabindex:atRoot?-1:0},
            dir?.path||"先选一个位置")),
          h(NButton,{size:"small",quaternary:true,onClick:v.cancel},{default:()=>"取消"}),
          h(NButton,{size:"small",type:"primary",disabled:atRoot||v.loading||!!v.error,
            onClick:()=>{if(dir?.path&&!v.loading&&!v.error)v.choose(dir.path);}},{default:()=>"选择此文件夹"}),
        ]),
      ];
    };
  },
});
