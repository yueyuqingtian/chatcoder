import { h, nextTick, type VNode } from "vue";
import { NButton, NSwitch } from "naive-ui";
import { glyph } from "../design/glyph";
import { tip } from "./Folders";

type Pair={key:string;label:string};
export type Actions={
  busy:boolean; disabled:boolean; label:string; cancel():void; submit():void;
};
export function actions(v:Actions){
  return [
    h(NButton,{quaternary:true,onClick:v.cancel},{default:()=>"取消"}),
    h(NButton,{type:"primary",loading:v.busy,disabled:v.busy||v.disabled,onClick:v.submit},{default:()=>v.label}),
  ];
}

export function section(label:string,content:VNode,aside?:string){
  return h("section",{class:"ui-dsec pd-sec"},[
    h("div",{class:"ui-dsec-head"},[
      h("div",{class:"ui-dsec-title"},label),aside&&h("div",{class:"ui-dsec-aside"},aside),
    ]),content,
  ]);
}

export type Source={
  path:string; label:string; edit:boolean; over:boolean; invalid:boolean;
  picking:boolean; resolving:boolean; disabled:boolean; browse():void; clear():void;
};
export function source(v:Source,icon:VNode){
  if(!v.path){
    const text=v.over?"松开，添加这个文件夹":v.resolving?"正在定位文件夹…":
      v.picking?"请在弹出的窗口中选择文件夹…":"点击添加可读写文件夹，或把文件夹拖进来";
    return h("button",{type:"button",class:["pd-drop",v.over&&"is-over",v.invalid&&"is-invalid"],
      disabled:v.disabled,onClick:v.browse},[
      h("span",{class:"pd-drop-main"},[
        h("span",{class:"pd-drop-ic"},[glyph("project",16)]),h("span",{class:"pd-drop-title"},text),
      ]),
      h("span",{class:"pd-drop-sub"},"会话、文件与索引都以它为根目录"),
    ]);
  }
  return h("div",{class:"ui-inset pd-folder-card"},[
    h("div",{class:"pd-folder"},[
      icon,h("span",{class:"pd-folder-main"},[
        h("span",{class:"pd-folder-name"},v.label),
        tip(v.path,()=>h("span",{class:"pd-folder-path",tabindex:0},v.path)),
      ]),
      !v.edit&&h("span",{class:"pd-folder-ops"},[
        h(NButton,{size:"small",disabled:v.disabled,quaternary:true,onClick:v.browse},
          {default:()=>[glyph("",14,"M4 10a8 8 0 1 1 1 7M4 4v6h6"),"更换"]}),
        tip("移除文件夹",()=>h(NButton,{size:"small",disabled:v.disabled,quaternary:true,circle:true,
          "aria-label":"移除文件夹",onClick:v.clear},{default:()=>glyph("",14,"m6 6 12 12M6 18 18 6")})),
      ]),
    ]),
    v.edit&&h("div",{class:"pd-folder-note"},"项目创建后不可更换源文件夹"),
    !v.edit&&v.over&&h("div",{class:"pd-folder-over"},"松开即可换成这个文件夹"),
  ]);
}

export type Fields={
  name:string; icon:string; color:string; iconLabel:string; colorLabel:string; index:boolean;
  locked:boolean; busy:boolean; changeName(value:string):void;
  input(node:HTMLInputElement|null):void; submit():void;
  pickIcon(value:string):void; pickColor(value:string):void; toggle(value:boolean):void;
};
export type Palette={
  icons:Pair[]; colors:Pair[]; symbol(key:string,size:number):VNode; swatch(value:string):string;
};

function move(e:KeyboardEvent,index:number,options:Pair[],select:(value:string)=>void){
  if(e.isComposing||e.altKey||e.ctrlKey||e.metaKey)return;
  const target=e.currentTarget as HTMLElement;
  const root=target.closest('[role="radiogroup"]');
  if(!root)return;
  const cells=Array.from(root.querySelectorAll<HTMLElement>('[role="radio"]'));
  const columns=cells.filter(node=>node.offsetTop===cells[0].offsetTop).length||1;
  const next=index+1,prev=index-1,n=options.length;
  const table:Record<string,number>={
    Home:0,End:n-1,ArrowLeft:prev,ArrowRight:next,ArrowUp:index-(columns===n?1:columns),
    ArrowDown:index+(columns===n?1:columns),
  };
  if(!Object.hasOwn(table,e.key))return;
  e.preventDefault();e.stopPropagation();
  const to=(table[e.key]+n)%n;
  select(options[to].key);
  nextTick(()=>cells[to]?.focus());
}

export function fields(v:Fields,p:Palette){
  const color=p.swatch(v.color);
  const symbol=(key:string,preview:boolean)=>h("span",{
    class:["proj-ic",preview&&"is-tile",key!==v.icon&&"is-mono"],"aria-hidden":true,
    style:{width:preview?"28px":"18px",height:preview?"28px":"18px","--proj-c":key===v.icon?color:undefined},
  },[p.symbol(key,preview?16:18)]);
  function radios(icons:boolean){
    const choices=icons?p.icons:p.colors;
    const label=icons?"项目图标":"图标颜色";
    const selected=icons?v.icon:v.color;
    const pick=icons?v.pickIcon:v.pickColor;
    return section(label,h("div",{class:icons?"pd-icons":"pd-colors",role:"radiogroup",
      "aria-label":label,style:icons?{"--pick-c":color}:undefined},choices.map(({key,label},i)=>{
        const yes=selected===key;
        return tip(label,()=>h("button",{type:"button",role:"radio","aria-checked":yes,"aria-label":label,
          disabled:v.busy,tabindex:yes?0:-1,class:[icons?"pd-icon-cell":"pd-color",yes&&"is-active"],
          style:icons?undefined:{"--swatch":p.swatch(key)},onClick:()=>pick(key),
          onKeydown:(e:KeyboardEvent)=>move(e,i,choices,pick)},icons?[symbol(key,false)]:[]));
      })),icons?v.iconLabel:v.colorLabel);
  }
  return [
    section("项目名称",h("div",{class:"pd-name"},[
      tip(v.iconLabel+" · "+v.colorLabel,()=>h("span",{class:"pd-name-preview"},[symbol(v.icon,true)])),
      h("input",{ref:(node:unknown)=>v.input(node instanceof HTMLInputElement?node:null),
        class:"pd-name-input","aria-label":"项目名称",value:v.name,maxlength:80,disabled:v.busy,placeholder:"输入名称…",
        onInput:(e:Event)=>v.changeName((e.target as HTMLInputElement).value),
        onKeydown:(e:KeyboardEvent)=>{
          if(e.key==="Enter"&&!e.isComposing&&e.keyCode!==229){e.preventDefault();v.submit();}
        },
      }),
    ])),
    radios(true),radios(false),h("div",{class:"pd-divider"}),
    h("div",{class:"pd-index"},[
      h("div",{class:"pd-index-text"},[
        h("div",{class:"pd-index-title"},"项目索引"),
        h("div",{class:"pd-index-desc"},"在本机建立代码索引，帮助智能体找到相关代码。索引不会上传。"),
      ]),
      h(NSwitch,{"aria-label":"建立项目索引",value:v.index,disabled:v.locked||v.busy,onUpdateValue:v.toggle}),
    ]),
  ];
}
