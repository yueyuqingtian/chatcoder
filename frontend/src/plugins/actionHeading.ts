import {defineComponent,h,type PropType,type VNode} from "vue";
import {glyph,type Glyph,rowTip} from "./rowTip";

export type ActionLine={
  verb:string;icon:Glyph;chevron:Glyph;warning:Glyph;
  expandable:boolean;expanded:boolean;running:boolean;write:boolean;
  toggle():void;
  path?:string;name?:string;dir?:string;openFile?(event:MouseEvent):void;file?():VNode;
  noun?:string;summary?:string;meta?:string;
  stat?:{additions:number;deletions:number}|null;note?:string;failed?:boolean;
  kind:"explore"|"changes"|"item";
  tick?:number;
};

function stat({additions,deletions}:NonNullable<ActionLine["stat"]>){
  const value=(cls:string,key:string)=>h("span",{class:"tc-stat-roll tc-roll-up",key},[
    h("span",{class:cls},key),
  ]);
  return h("span",{class:"tc-change-stat"},[value("tc-add","+"+additions),value("tc-del","-"+deletions)]);
}

/** 同一条记录只有显式文件按钮可打开文件；路径和摘要始终是文本节点。 */
export const ActionHeading=defineComponent({
  props:{model:{type:Object as PropType<ActionLine>,required:true}},
  setup(props){
    const tip=rowTip(()=>false);
    return ()=>{
      const s=props.model;
      const link=!!s.path&&!!s.openFile;
      const simple=s.expandable&&!link;
      const shine={"text-shine":s.running};
      const file=s.path&&s.file?[s.file(),h("span",{class:["tc-filename",shine]},s.name)]:[];
      const summary=s.kind==="explore"?"tc-explore-summary":"tc-query";
      const toggle=()=>{if(s.expandable){tip.exit();s.toggle();}};
      const icon=h("span",{class:["tc-chevron",{open:s.expanded}],"aria-hidden":true},[glyph(s.chevron)]);
      return [
        h("div",{
          class:["tc-row",{"has-output":s.expandable,expanded:s.expanded,"tc-write":s.write,"tc-explore-row":s.kind==="explore"}],
          "data-renderer":"vue-action",
          "data-tool-state":s.running?"running":s.note?"noted":s.failed?"fail":"done",
          role:simple?"button":undefined,tabindex:simple?0:undefined,
          "aria-expanded":simple?s.expanded:undefined,
          onClick:toggle,
          onKeydown:(e:KeyboardEvent)=>{
            if(!simple||e.target!==e.currentTarget||e.isComposing||e.keyCode===229||e.altKey||e.ctrlKey||e.metaKey)return;
            if(e.key===" "||e.key==="Enter"){e.preventDefault();if(!e.repeat)toggle();}
          },
        },[
          h("span",{class:"tc-icon"},[glyph(s.icon)]),
          s.kind==="explore"&&s.running?
            h("span",{class:"tc-verb-roll",key:s.tick},[h("span",{class:"tc-verb text-shine"},s.verb)]):
            h("span",{class:["tc-verb",shine]},s.verb),
          s.path&&(link?
            h("button",{
              type:"button",class:"btn btn-ghost btn-xs tc-filelink",
              "aria-label":(s.write?"查看变更 ":"查看文件 ")+s.path,
              ...tip.help(s.path+(s.write?"（点击查看变更）":"（点击查看文件或目录）")),
              onClick:(e:MouseEvent)=>{e.stopPropagation();tip.exit();s.openFile?.(e);},
            },file):h("span",{class:"tc-filelink"},file)),
          s.path&&s.dir&&h("span",{class:"tc-dir",...tip.help(s.path)},s.dir),
          s.noun&&h("span",{class:["tc-tool-name",shine]},s.noun),
          s.summary&&s.kind==="explore"&&h("span",{class:"tc-sep","aria-hidden":true},"·"),
          s.summary&&h("span",{class:[summary,shine],...tip.help(s.summary)},s.summary),
          s.meta&&h("span",{class:"tc-meta"},s.meta),
          s.stat&&stat(s.stat),
          s.note?h("span",{class:"tc-state-tag"},s.note):
            s.failed&&h("span",{class:"tc-status fail"},[glyph(s.warning),"失败"]),
          s.expandable&&(link?h("button",{
            type:"button",class:"btn btn-ghost btn-xs btn-icon-only",
            "aria-label":(s.expanded?"收起":"展开")+s.verb+"详情","aria-expanded":s.expanded,
            onClick:(e:Event)=>{e.stopPropagation();toggle();},
          },[icon]):icon),
        ]),tip.overlay(),
      ];
    };
  },
});
