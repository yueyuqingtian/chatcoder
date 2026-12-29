/** 每个项目、工作树各有一个独立的标题插件；历史子会话与菜单状态仍归工作台所有。 */
import { defineComponent,h,type PropType } from "vue";
import { glyph,rowTip,type Glyph } from "./rowTip";
import "../design-support/project-ledger.css";

export type ProjectBarData={
  name:string;path:string;branch?:string;worktree:boolean;current:boolean;
  menuOpen:boolean;count:number;open:boolean;taskLabel:string;moreLabel:string;
  color:string;icons:{project:Glyph;worktree:Glyph;add:Glyph;more:Glyph};
};
export type ProjectBarEvents={
  toggle():void;task():void;copy():void;menu(button:HTMLElement):void;
};

export const ProjectBar=defineComponent({
  name:"ProjectBar",
  props:{
    model:{type:Object as PropType<ProjectBarData>,required:true},
    events:{type:Object as PropType<ProjectBarEvents>,required:true},
  },
  setup(props){
    const {help,exit,overlay}=rowTip(()=>props.model.menuOpen);
    function action(icon:Glyph,label:string,run:(target:HTMLElement)=>void,menu=false){
      return h("button",{
        type:"button",class:"sb-project-actions","aria-label":label,
        "aria-haspopup":menu?"menu":undefined,"aria-expanded":menu?props.model.menuOpen:undefined,
        ...help(label),
        onClick:(e:MouseEvent)=>{e.stopPropagation();exit();run(e.currentTarget as HTMLElement);},
      },[glyph(icon)]);
    }
    return ()=>{
      const {model:m,events}=props;
      return [
        h("span",{class:"sb-project-slot"},[m.worktree?glyph(m.icons.project):
          h("span",{class:"proj-ic",style:{"--proj-c":m.color,width:"15px",height:"15px"},"aria-hidden":"true"},[glyph(m.icons.project)])]),
        h("span",{class:"sb-project-main","data-current":m.current},[
          h("span",{class:"sb-project-name",role:"button",tabindex:0,"aria-expanded":m.open,"aria-current":m.current?"location":undefined,
            ...help([m.name,m.branch,m.path].filter(Boolean).join(" · ")),
            onKeydown:(e:KeyboardEvent)=>{
              if(e.isComposing||e.keyCode===229||e.altKey||e.metaKey||e.ctrlKey)return;
              if(e.key===" "||e.key==="Enter"){e.preventDefault();if(e.repeat)return;exit();events.toggle();}
            },
          },[h("span",{class:"sb-title-inner"},m.name)]),
          m.branch&&h("span",{class:"sb-worktree-tag",...help("分支 "+m.branch)},m.branch),
        ]),
        h("span",{class:"sb-project-count","aria-label":m.count+" 个任务"},[
          m.count>0&&String(m.count),
          h("svg",{class:["project-fold",{"is-open":m.open}],width:12,height:12,viewBox:"0 0 16 16","aria-hidden":"true"},[
            h("path",{d:"M6 3.5L10.5 8L6 12.5",stroke:"currentColor",fill:"none","stroke-linecap":"round","stroke-width":1.5}),
          ]),
        ]),
        h("span",{class:"sb-project-tools"},[
          !m.worktree&&action(m.icons.worktree,"新建工作树",events.copy),
          action(m.icons.add,m.taskLabel,events.task),
          action(m.icons.more,m.moreLabel,events.menu,true),
        ]),
        overlay(),
      ];
    };
  },
});
