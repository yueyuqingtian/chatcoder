/** 未进入重命名的常规主/子/置顶行。归档恢复保留同一行高和聚焦方式。 */
import { defineComponent,h,type PropType } from "vue";
import { glyph,rowTip,type Glyph } from "./rowTip";
import "../design-support/project-ledger.css";

export type SessionAction="pin"|"open"|"menu"|"archive"|"children";
export type SessionModel={
  title:string;tip:string;current:boolean;busy:boolean;wait?:string;pinned:boolean;
  menuOpen:boolean;armed:boolean;time:string;count:number;expanded:boolean;running:boolean;
  workflow?:string;workflowLabel?:string;restore:boolean;
  pinLabel:string;archiveLabel:string;archiveTip:string;moreLabel:string;
};
export type SessionControls={
  project?:Glyph;color?:string;pin:Glyph;more:Glyph;workflow:Glyph;restore:Glyph;
  downStroke:number;archiveStroke:number;
};

const stroke={viewBox:"0 0 24 24",fill:"none",stroke:"currentColor","stroke-linecap":"round",
  "stroke-linejoin":"round","aria-hidden":"true"};
function waiting(bindings:Record<string,unknown>){
  return h("span",{class:"st-icon st-waiting",style:{width:"15px",height:"15px"},role:"img",
    "aria-label":"等待处理",...bindings},[h("svg",{...stroke,width:15,height:15,"stroke-width":2},[
    h("circle",{cx:12,cy:12,r:8}),
    h("path",{d:"M9.67 9.6a2.4 2.4 0 0 1 4.66.8c0 1.65-2.33 2.4-2.33 2.4 M12 16v.01"}),
  ])]);
}
function archive(width:number){
  return h("svg",{...stroke,width:14,height:14,class:"ic ic-archive"},[
    h("g",{transform:"translate(12 12) scale(1.19) translate(-12 -12)","stroke-width":width/1.19},[
      h("rect",{x:3,y:4,width:18,height:4,rx:1.5}),
      h("path",{d:"M5 8v10a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8M10 12h4"}),
    ]),
  ]);
}

export const SessionLine=defineComponent({
  name:"SessionLine",
  props:{
    model:{type:Object as PropType<SessionModel>,required:true},
    controls:{type:Object as PropType<SessionControls>,required:true},
    act:{type:Function as PropType<(action:SessionAction,button:HTMLElement)=>void>,required:true},
  },
  setup(props){
    const {help,exit,overlay}=rowTip(()=>props.model.menuOpen);
    const run=(action:SessionAction)=>(e:Event)=>{
      e.stopPropagation();
      exit();
      if(action==="archive"&&props.model.busy)return;
      props.act(action,e.currentTarget as HTMLElement);
    };
    return ()=>{
      const {model:m,controls:c}=props;
      const subLabel=m.count+" 个历史子会话";
      const subAction=m.expanded?"收起":"展开";
      const badge=()=>c.project&&h("span",{
        class:["proj-ic",{"sb-slot-proj":!m.restore}],
        style:{"--proj-c":c.color,width:"14px",height:"14px"},"aria-hidden":"true",
      },[glyph(c.project)]);
      return [
        h("span",{class:["sb-session-slot",{"has-proj":c.project&&!m.restore}]},
          m.restore?[badge()]:m.wait?[waiting(help(m.wait))]:
            m.busy?[h("span",{class:"sb-session-pulse on","aria-hidden":"true"})]:[
              badge(),h("button",{type:"button",class:["sb-slot-pin",{"is-pinned":m.pinned,"is-armed":m.armed}],
                "aria-label":m.pinLabel,"aria-pressed":m.pinned,...help(m.pinLabel),onClick:run("pin")},[glyph(c.pin)]),
            ]),
        h("span",{class:"sb-session-title",role:"button",tabindex:0,"aria-current":m.current?"page":undefined,
          "aria-label":m.restore?m.archiveLabel+" "+m.title:undefined,...help(m.tip),
          onKeydown:(e:KeyboardEvent)=>{
            if(e.isComposing||e.keyCode===229||e.altKey||e.metaKey||e.ctrlKey)return;
            if(e.key===" "||e.key==="Enter"){e.preventDefault();if(!e.repeat)run("open")(e);}
          },
        },[h("span",{class:"sb-title-inner"},m.title)]),
        m.count>0&&h("button",{type:"button",class:["sb-sub-toggle",{"is-running":m.running}],
          "aria-expanded":m.expanded,"aria-label":subLabel+"，"+subAction,
          ...help(subLabel+" · "+subAction),onClick:run("children"),
        },[h("svg",{...stroke,class:"ic ic-chevron-down",width:13,height:13,"stroke-width":c.downStroke},
          [h("polyline",{class:"ic-down",points:"6 9 12 15 18 9"})])]),
        m.workflow&&h("span",{class:"sb-session-wf is-"+m.workflow,"aria-label":m.workflowLabel},[glyph(c.workflow)]),
        h("span",{class:"sb-session-trail"},[
          h("span",{class:"sb-session-time"},m.time.replace(/^(\d{1,2})月(\d{1,2})日$/,"$1/$2")),
          h("button",{type:"button",class:["sb-session-actions sb-session-archive",{disabled:m.busy,"is-armed":m.armed}],
            "aria-label":m.archiveLabel,"aria-disabled":m.busy,...help(m.archiveTip),onClick:run("archive"),
          },[m.restore?glyph(c.restore):archive(c.archiveStroke)]),
          !m.restore&&h("button",{type:"button",class:["sb-session-actions sb-session-more",{"is-open":m.menuOpen}],
            "aria-label":m.moreLabel,"aria-haspopup":"menu","aria-expanded":m.menuOpen,onClick:run("menu"),
          },[glyph(c.more)]),
        ]),
        overlay(),
      ];
    };
  },
});
