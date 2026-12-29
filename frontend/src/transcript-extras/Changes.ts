import {computed,defineComponent,h,ref,watch,type PropType,type VNode} from "vue";
import {NButton,NDropdown,NInput,NPagination,type DropdownOption} from "naive-ui";
import {glyph,rowTip,type Glyph} from "../plugins/rowTip";
import "./changes.css";

type File={path:string;action:string;additions?:number|null;deletions?:number|null};
export type FileActions={
  path:string;name:string;dir:string;
  icon:VNode;chevron:Glyph;
  menu():{key:string;label:string;divider?:boolean;symbol:Glyph;icon?:VNode;select():void}[];
  open(mode:"diff"|"content"):void;
  show():void;
};
// plan-flow22-1 复用同一份文件列表。隔离工作台只能展示本次会话能核实的操作。
type ScopedRow=Pick<FileActions,"path"|"name"|"dir"|"icon">&{
  badge:string;
  activate?:(event:MouseEvent)=>void;
  actions:VNode[];
};
export type FileView={
  files:readonly File[];row(file:File):FileActions|ScopedRow;
  showAll:boolean;limit:number;more():void;
};

/** 只拆分显示字样：可读尾字与扩展名，DOM 全名、搜索、键盘提示及操作仍用原始值。 */
function fileName(label:string){
  if(label.length<=25)return label;
  const runes=Array.from(label);
  if(runes.length<=25)return label;
  const index=runes.length-12;
  return [
    h("span",{class:"wb-file-name-head"},runes.slice(0,index).join("")),
    h("span",{class:"wb-file-name-tail"},runes.slice(index).join("")),
  ];
}

/** 长清单只挂载当前页；文件操作不接收组件传入的绝对路径或命令。 */
export const ChangedFiles=defineComponent({
  name:"ChangedFiles",
  props:{view:{type:Object as PropType<FileView>,required:true}},
  setup(props){
    const query=ref("");
    const page=ref(1);
    const menu=ref<string>();
    const root=ref<HTMLElement>();
    const size=20;
    const {help,overlay,exit}=rowTip(()=>menu.value!==undefined);
    const source=computed(()=>props.view.files);
    const rows=computed(()=>{
      const text=query.value.trim().toLowerCase().replaceAll("\\","/");
      if(!text||!props.view.showAll)return source.value;
      return source.value.filter(f=>f.path.replaceAll("\\","/").toLowerCase().includes(text));
    });
    function move(n:number){
      exit();
      menu.value=undefined;
      page.value=n;
      if(root.value)root.value.scrollTop=0;
    }
    watch(()=>props.view.showAll,()=>{query.value="";move(1);});
    watch(()=>rows.value.length,n=>move(Math.min(page.value,Math.max(1,Math.ceil(n/size)))));
    const click=(e:MouseEvent)=>e.stopPropagation();

    function openMenu(row:FileActions){
      const shown=menu.value===row.path;
      const entries=shown?row.menu():[];
      const options:DropdownOption[]=[];
      for(const entry of entries){
        options.push({label:entry.label,key:entry.key,icon:()=>entry.icon ?? glyph(entry.symbol)});
        if(entry.divider)options.push({type:"divider",key:"divider"});
      }
      return h(NDropdown,{
        placement:"bottom-end",trigger:"click",show:shown,options,
        onUpdateShow:(v:boolean)=>{
          if(v)menu.value=row.path;
          else if(menu.value===row.path)menu.value=undefined;
        },
        onSelect:(key:string|number)=>{
          const selected=entries.find(e=>e.key===key);
          menu.value=undefined;
          selected?.select();
        },
      },{default:()=>h("button",{
        type:"button",class:"tcc-split-caret","aria-expanded":shown,"aria-haspopup":"menu",
        "aria-label":"选择打开方式："+row.name,
      },[glyph(row.chevron)])});
    }
    function line(file:File){
      const row=props.view.row(file);
      const deleted=file.action==="deleted";
      const scoped="actions" in row;
      const open=scoped?row.activate:()=>row.open(deleted?"diff":"content");
      return h("div",{
        class:["tcc-row",{"is-deleted":deleted,"is-readonly":!open}],key:file.path,onClick:open,
        "data-change":scoped?file.action:undefined,
      },[
        row.icon,
        h("button",{
          type:"button",class:["tcc-path",scoped&&"btn btn-ghost btn-xs"],disabled:!open,
          "aria-label":open?"查看文件："+row.name:row.name,
          ...help(row.path),onClick:(e:MouseEvent)=>{click(e);open?.(e);},
        },[
          h("span",{class:"tcc-name wb-file-name"},fileName(row.name)),
          row.dir&&h("span",{class:"tcc-dir wb-file-parent",dir:"auto"},row.dir),
        ]),
        scoped?h("span",{class:"tcc-tag"},row.badge):deleted&&h("span",{class:"tcc-tag"},"已删除"),
        typeof file.additions==="number"&&typeof file.deletions==="number"&&
          h("span",{class:"tcc-stat"},[
            h("span",{class:"tcc-add"},"+"+file.additions),
            file.deletions>0?h("span",{class:"tcc-del"},"-"+file.deletions):null,
          ]),
        h("div",{class:"tcc-row-ops",onClick:click},scoped?row.actions:[
          h(NButton,{size:"tiny",onClick:()=>row.open("diff")},{default:()=>"审查"}),
          !deleted&&h("span",{class:"tcc-split"},[
            h(NButton,{size:"tiny",onClick:row.show},{default:()=>"打开"}),
            openMenu(row),
          ]),
        ]),
      ]);
    }
    return ()=>{
      const v=props.view;
      const filtered=rows.value;
      const start=v.showAll?(page.value-1)*size:0;
      const visible=filtered.slice(start,start+(v.showAll?size:v.limit));
      const total=source.value.length;
      return h("div",{class:"tcc-list wb-change-list","data-extra":"files"},[
        total>size&&v.showAll&&h("div",{class:"wb-change-filter"},[
          h(NInput,{class:"wb-file-filter",value:query.value,placeholder:"按文件名或目录筛选",clearable:true,size:"small",
            inputProps:{"aria-label":"筛选本轮变更"},
            onUpdateValue:(value:string)=>{query.value=value;move(1);}}),
          h("span",{role:"status"},filtered.length+" 项"),
        ]),
        h("div",{ref:root,class:"wb-changed-rows"},visible.length?visible.map(line):[
          h("span",{class:"wb-change-none",role:"status"},"没有匹配的文件"),
        ]),
        total>v.limit&&h("div",{class:"tcc-more"},[
          h(NButton,{size:"tiny",quaternary:true,onClick:v.more,"aria-expanded":v.showAll},
            {default:()=>v.showAll?"收起":"展开其余 "+(total-v.limit)+" 个文件"}),
          v.showAll&&filtered.length>size&&h(NPagination,{
            size:"small",page:page.value,pageSize:size,itemCount:filtered.length,
            pageSlot:5,onUpdatePage:move,
          }),
        ]),
        overlay(),
      ]);
    };
  },
});
