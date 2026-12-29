import {h} from "vue";
import {glyph,type Glyph} from "../plugins/rowTip";
import "./rail.css";

export type Tick={key:string;ordinal:number;active:boolean;loaded:boolean;loading:boolean;
  actionLabel?:string;peek?():void;focus():void;open():void};
export type RailView={rows:Tick[];hover:number|null;leave():void};

/** 仅传当前分区的刻度，未悬停时不会投影任何正文或附件。 */
export function rail(v:RailView){
  const anchor=v.rows.find(row=>row.active)??v.rows[0];
  function move(e:KeyboardEvent,index:number){
    if(e.isComposing||e.metaKey||e.altKey||e.ctrlKey||e.shiftKey||e.keyCode===229)return;
    const end=v.rows.length-1;
    const next=e.key==="Home"?0:e.key==="End"?end:e.key==="ArrowUp"?Math.max(0,index-1):
      e.key==="ArrowDown"?Math.min(end,index+1):null;
    if(next==null)return;
    e.preventDefault();
    e.stopPropagation();
    const container=(e.currentTarget as HTMLElement).closest(".jump-dots-track");
    container?.querySelectorAll<HTMLButtonElement>(".jump-tick-btn")[next]?.focus({preventScroll:true});
  }
  return v.rows.map((row,index)=>{
    const distance=v.hover==null?null:Math.abs(v.hover-row.ordinal);
    const lit=distance===0||distance===null&&row.active;
    const width=distance===0?18:distance===1?13:distance===2?10:8;
    const opacity=lit?1:distance===1?0.72:distance===2?0.5:row.loaded?0.34:0.2;
    return h("div",{key:row.key,class:"jump-dot-wrap"},[
      h("button",{
        type:"button",class:"jump-tick-btn","data-extra":"tick",
        "aria-label":row.actionLabel||"跳转到第 "+row.ordinal+" 条",onMouseenter:row.peek,"aria-current":row.active?"location":undefined,
        "aria-busy":row.loading||undefined,tabindex:row===anchor?0:-1,
        onClick:row.open,onKeydown:(e:KeyboardEvent)=>move(e,index),
        onFocus:(e:FocusEvent)=>{if((e.currentTarget as HTMLElement).matches(":focus-visible"))row.focus();},
        onBlur:v.leave,
      },[
        h("span",{class:["jump-tick-bar",{"is-loading":row.loading}],style:{
          width:width+"px",opacity,height:lit?"2px":"1.5px",
          backgroundColor:row.loading?"var(--accent)":lit?"var(--text-1)":"var(--text-3)",
        }}),
      ]),
    ]);
  });
}

export type Preview={
  ordinal:number;badge:string;badgeClass:string;time:string;text:string;
  images:{url:string;label:string}[];imageCount:number;names:string;
  files:{label:string;size:string}[];fileCount:number;attachment:Glyph;
  refs:{label:string;icon:Glyph}[];refCount:number;
};

export function outlinePreview(p:Preview){
  return [
    h("div",{class:"jump-dot-card-head","data-extra":"preview"},[
      h("div",{class:"jump-dot-card-meta"},[
        h("span",{class:"jump-dot-card-index"},"#"+p.ordinal),
        p.badge&&h("span",{class:["jump-dot-card-badge",p.badgeClass]},p.badge),
      ]),
      p.time&&h("span",{class:"jump-dot-card-time"},p.time),
    ]),
    h("div",{class:["jump-dot-card-text",{"is-empty":!p.text}]},p.text||"仅包含附件内容"),
    (p.imageCount||p.fileCount||p.refCount)?h("div",{class:"jump-dot-card-extras"},[
      p.imageCount>0&&h("div",{class:"jump-dot-card-images"},[
        ...p.images.map((img,i)=>h("div",{key:i,class:"jump-dot-card-thumb-wrap"},[
          h("img",{class:"jump-dot-card-thumb",src:img.url,alt:img.label,loading:"lazy",decoding:"async"}),
          i===2&&p.imageCount>3&&h("span",{class:"jump-dot-card-thumb-more"},"+"+(p.imageCount-3)),
        ])),
        h("span",{class:"jump-dot-card-img-names"},p.names),
      ]),
      p.fileCount>0&&h("div",{class:"jump-dot-card-chips"},[
        ...p.files.map((f,i)=>h("span",{key:i,class:"jump-dot-card-chip"},[
          glyph(p.attachment),h("span",{class:"jump-dot-card-chip-name"},f.label),
          f.size&&h("span",{class:"jump-dot-card-chip-size"},f.size),
        ])),
        p.fileCount>2&&h("span",{class:"jump-dot-card-more"},"+"+(p.fileCount-2)+" 个文件"),
      ]),
      p.refCount>0&&h("div",{class:"jump-dot-card-chips"},[
        ...p.refs.map((r,i)=>h("span",{key:i,class:"jump-dot-card-ref"},[
          glyph(r.icon),h("span",{class:"jump-dot-card-chip-name"},r.label),
        ])),
        p.refCount>3&&h("span",{class:"jump-dot-card-more"},"+"+(p.refCount-3)),
      ]),
    ]):null,
  ];
}
