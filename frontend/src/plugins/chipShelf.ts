import { defineComponent,h,watch,type PropType,type VNode } from "vue";
import { NButton } from "naive-ui";
import { WorkbenchTheme } from "../theme";
import { rowTip } from "./rowTip";

type Kind="file"|"dir"|"skill"|"mcp"|"plugin"|"session"|"microapp"|"ui-selection";
export type ReferenceChip={kind:Kind;label:string;value:string;project_label?:string};
export type FileChip={id:string;name:string;tip:string;image?:string};
export type ChipView=
  | {kind:"uploads";rows:FileChip[];opening:boolean;show(index:number):void;remove?:(i:number)=>void}
  | {kind:"errors";rows:string[];remove(i:number):void}
  | {kind:"refs";rows:ReferenceChip[];remove(i:number):void};
export type Artwork={file(name:string):VNode;close():VNode;reference(kind:Kind):VNode};
const labels:Record<Kind,string>={file:"文件",dir:"文件夹",skill:"技能",mcp:"连接器",plugin:"插件",
  session:"会话",microapp:"微应用","ui-selection":"交互方案"};

/** 移除后将键盘焦点交给相邻操作，最后一项交回同一输入框。不跨窗口、草稿和对话框。 */
function removeAt(e:MouseEvent,action:(i:number)=>void,index:number){
  const button=e.currentTarget as HTMLElement;
  const shelf=button.closest<HTMLElement>("[data-chip-shelf]");
  const group=shelf?.closest<HTMLElement>(".composer-wrap,.composer-shell,.es-composer,.composer,.co-composer");
  const recover=e.detail===0&&button===document.activeElement;
  action(index);
  if(!recover)return;
  requestAnimationFrame(()=>{
    if(document.activeElement!==document.body)return;
    const rows=shelf?.isConnected?shelf.querySelectorAll<HTMLElement>("[data-chip-remove]"):undefined;
    const target=rows?.[index]??rows?.[index-1]??group?.querySelector<HTMLElement>("textarea.composer-input");
    if(target?.isConnected)target.focus({preventScroll:true});
  });
}

export const ChipShelf=defineComponent({
  name:"ChipShelf",
  props:{
    view:{type:Object as PropType<ChipView>,required:true},
    art:{type:Object as PropType<Artwork>,required:true},
  },
  setup(props){
    const {help,exit,overlay}=rowTip(()=>false);
    watch(()=>props.view.rows,exit);
    function remove(action:(i:number)=>void,index:number){
      return {"data-chip-remove":"",onClick:(e:MouseEvent)=>{exit();removeAt(e,action,index);}};
    }
    return ()=>{
      const {view,art}=props;
      if(view.kind==="errors"){
        return h(WorkbenchTheme,null,{default:()=>view.rows.map((text,index)=>
          h("div",{key:index+":"+text},[
            h("span",text),
            h(NButton,{size:"tiny",quaternary:true,attrType:"button","aria-label":"移除失败项 "+text,
              ...remove(view.remove,index)},{default:()=>"移除失败项"}),
          ]))});
      }
      if(view.kind==="uploads"){
        return [...view.rows.map((item,index)=>h("div",{
          key:index+":"+item.id,class:["composer-attach-chip",{image:!!item.image}],
        },[
          h("button",{type:"button",class:"btn-ghost attach-chip-name","aria-description":item.tip,
            ...help(item.tip),onClick:()=>{exit();view.show(index);}},[
            item.image?h("img",{src:item.image,alt:"",class:"attach-chip-thumb"}):art.file(item.name),
            h("span",item.name),
          ]),
          view.remove&&h("button",{type:"button",class:"remove","aria-label":"移除附件 "+item.name,
            ...help("移除附件"),...remove(view.remove,index)},[art.close()]),
        ])),view.opening&&h("span",{class:"composer-attach-uploading",role:"status"},"附件上传中…"),overlay()];
      }
      return [...view.rows.map((item,index)=>{
        const type=Object.hasOwn(labels,item.kind)?item.kind:"skill";
        const info=type==="session"?item.label+" · "+(item.project_label||"会话")+" · #"+item.value:item.value;
        const dismiss="移除"+labels[type]+"引用";
        return h("span",{key:index+":"+type+":"+item.value,class:"composer-ref-chip composer-ref-"+type,
          ...help(info)},[
          h("span",{class:"composer-ref-icon"},[art.reference(type)]),
          h("span",{class:"composer-ref-name"},item.label),
          h("button",{class:"composer-ref-remove",type:"button","aria-label":dismiss,"aria-description":info,
            ...help(dismiss+" · "+info),...remove(view.remove,index)},[art.close()]),
        ]);
      }),overlay()];
    };
  },
});
