import {defineComponent,h,type PropType} from "vue";
import {glyph,rowTip,type Glyph} from "./rowTip";
import {NInput,NSelect} from "naive-ui";
import {WorkbenchTheme} from "../theme";

type Mode="relay"|"parallel"|"orchestrated";
type Candidate={id:number;title:string;members:string;like:boolean};
type ButtonProps={
  primary?:boolean;outline?:boolean;large?:boolean;disabled?:boolean;icon?:Glyph;loading?:boolean;
  label?:string;expanded?:boolean;iconOnly?:boolean;
};
function button(text:string,click:()=>void,props:ButtonProps={}){
  const icon=props.icon?glyph(props.icon):null;
  const loading=props.loading,spinner=h("span",{class:"btn-spinner","aria-hidden":true});
  return h("button",{type:"button",class:[
    "btn",props.primary?"btn-primary":props.outline?"btn-outline":"btn-ghost",
    props.large?"btn-lg":"btn-sm",{"is-loading":loading,"btn-icon-only":props.iconOnly},
  ],"aria-label":props.label,"aria-busy":loading||undefined,"aria-expanded":props.expanded,
  disabled:props.disabled||loading,onClick:click},[
    loading&&icon?h("span",{class:"btn-busy-slot","aria-hidden":true},[icon,spinner]):loading?spinner:icon,
    props.iconOnly?null:loading&&!icon?h("span",{class:"btn-busy-label"},text):text,
  ]);
}

export type ReviewState={
  accepted:boolean;title:string;
  state:"idle"|"checking"|"error"|"checked";
  candidates:Candidate[];
  check():void;dismiss():void;open(id:number):void;
};

export const LaunchReview=defineComponent({
  props:{model:{type:Object as PropType<ReviewState>,required:true}},
  setup(props){
    return ()=>{
      const m=props.model;
      const checked=m.state==="checked";
      const status=m.state==="checking"?"正在读取项目会话…":
        m.state==="error"?"暂时无法核对，请稍后刷新。未重新提交。":
        !checked?"":!m.candidates.length?"列表暂未显示相应会话，稍后可再次刷新。":
        m.accepted?"已找到创建的会话。":"以下是新出现的会话，请核对后再打开。";
      return h("section",{class:"co-create-review","aria-label":"核对会话","data-room-widget":"receipt"},[
        h("div",{role:"alert"},[
          h("strong",m.accepted?"会话已创建，请核对列表。":"未收到明确的创建结果。"),
          h("p",[(m.title?"「"+m.title+"」":""),m.accepted?"当前表单已保留，请勿重复创建。":"会话可能已经创建。先核对该项目的新会话，避免重复。"]),
        ]),
        h("div",{class:"co-row"},[
          button(m.state==="idle"?"核对会话列表":"刷新会话列表",m.check,{loading:m.state==="checking",outline:true}),
          checked?button(m.accepted?"保留表单，另建会话":"已核对，返回表单",m.dismiss):null,
        ]),
        h("div",{role:"status"},status),
        checked?m.candidates.map(c=>h("div",{class:"co-row",key:c.id},[
          h("span",[h("b",c.title)," · "+c.members,!m.accepted?h("small",c.like?"与本次配置相符":"其他新会话，请核对"):null]),
          button("打开会话",()=>m.open(c.id),{outline:true,label:"打开 "+c.title}),
        ])):null,
      ]);
    };
  },
});

const routes:Array<[Mode,string,string,string]>=[
  ["relay","顺序接力","先执行，再交给下一位复核","M6 12h9m6 0h10m-4-4 4 4-4 4"],
  ["parallel","并行对照","独立作答，比较不同方案","M7 12h4q3 0 3-4t4-4h12M11 12q3 0 3 4t4 4h12"],
  ["orchestrated","规划编排","按角色拆解，分工后汇总","M7 12h8m1-8v16m0-16h14M16 12h14M16 20h14"],
];

function branch(mode:Mode,path:string){
  const points=mode==="relay"?[12]:mode==="parallel"?[4,20]:[4,12,20];
  return h("svg",{width:36,height:24,viewBox:"0 0 36 24",focusable:false,"aria-hidden":true,
    fill:"none",stroke:"currentColor","stroke-width":1.65,"stroke-linecap":"round","stroke-linejoin":"round"},[
      h("path",{d:path,pathLength:1}),h("circle",{cx:4,cy:12,r:2.6}),
      ...points.map(y=>h("circle",{key:y,cx:mode==="relay"?18:32,cy:y,r:mode==="relay"?2.6:2.4})),
    ]);
}

export type SetupState={
  mode:Mode;choose(mode:Mode):void;
  busy:boolean;waiting:boolean;ready:number;total:number;scan():void;
  project?:number;items:Array<{id:number;name:string}>;
  change(id:number):void;create():void;
  title:string;edit(title:string):void;
};
type Icons=Record<"reload"|"folderAdd"|"plus"|"arrowRight"|"team"|"cluster"|"setting",Glyph>;
const icons={type:Object as PropType<Icons>,required:true} as const;
export const LaunchForm=defineComponent({
  props:{model:{type:Object as PropType<SetupState>,required:true},icons},
  setup(props){
    const tips=rowTip(()=>false);
    return ()=>{
      const m=props.model;
      const labels=m.items.map(({id,name})=>({label:name,value:id}));
      return [
        h("div",{class:"co-setup-hero","data-room-widget":"launch"},[
          h("h1","组建协作团队"),
          h("div",{class:"co-readiness",role:"status","aria-live":"polite"},[
            h("span",m.waiting?"正在检测成员…":m.ready+" / "+m.total+" 可用"),
            button("重新检测",m.scan,{icon:props.icons.reload,label:"重新扫描",loading:m.busy}),
          ]),
        ]),
        h(WorkbenchTheme,null,{default:()=>h("div",{class:"co-fields"},[
          h("div",[h("strong","项目目录"),h("div",{class:"co-row"},[
            h(NSelect,{value:m.project??null,options:labels,placeholder:"选择项目",filterable:true,
              inputProps:{"aria-label":"项目"},onUpdateValue:(value:number)=>m.change(value)}),
            h("button",{type:"button",class:"btn btn-ghost btn-sm btn-icon-only","aria-label":"新建项目",
              ...tips.help("新建项目"),onClick:()=>{tips.exit();m.create();}},[glyph(props.icons.folderAdd)]),
          ])]),
          h("div",[h("strong",["会话名称 ",h("small","可选")]),
            h(NInput,{value:m.title,maxlength:120,inputProps:{"aria-label":"会话名称"},
              placeholder:"留空将使用首条任务",onUpdateValue:m.edit})]),
        ])}),
        h("div",{class:"co-route-choice",role:"group","aria-label":"协作方式"},routes.map(([mode,label,detail,path])=>
          h("button",{key:mode,type:"button",class:"btn btn-outline btn-sm btn-block",
            "aria-label":label,"aria-pressed":m.mode===mode,onClick:()=>m.choose(mode)},[
              h("span",{class:"co-route-label"},[branch(mode,path),h("b",label)]),h("small",detail),
            ]))),
        tips.overlay(),
      ];
    };
  },
});
export type TeamTools={
  openMembers:boolean;openRoles:boolean;count:number;waiting:boolean;recommended:boolean;
  members():void;roles():void;
};
export const LaunchTools=defineComponent({
  props:{model:{type:Object as PropType<TeamTools>,required:true},icons},
  setup(props){
    return ()=>{
      const m=props.model;
      return h("div",{class:"co-launch-tools","data-room-widget":"team-controls"},[
        button(m.openMembers&&m.count?"收起成员设置":"成员与模型",m.members,
          {icon:props.icons.team,expanded:m.openMembers||(!m.waiting&&!m.count),disabled:!m.waiting&&!m.count}),
        button(m.openRoles?"收起分工":"角色与分工",m.roles,{icon:props.icons.cluster,expanded:m.openRoles,disabled:!m.count}),
        m.count?h("small",m.recommended?"建议组合，可调整":"已选 "+m.count+" 人"):null,
      ]);
    };
  },
});
export type LaunchActions={
  adding:boolean;mode:Mode;count:number;newProject:boolean;busy:boolean;disabled:boolean;
  open(tab:"models"|"collaboration"):void;create():void;submit():void;
};
export const LaunchFooter=defineComponent({
  props:{model:{type:Object as PropType<LaunchActions>,required:true},icons},
  setup(props){
    return ()=>{
      const m=props.model;
      const label=m.adding?"添加成员":!m.count?"请先选择成员":m.count===1&&m.mode!=="orchestrated"?
        "创建单人会话":m.mode==="orchestrated"?"创建编排会话":m.mode==="parallel"?"创建并行会话":"创建接力会话";
      return h("div",{class:"co-row co-between co-submit","data-room-widget":"submit"},[
        h("div",{class:"co-row"},[
          m.adding?null:h("small","仅创建会话，填写并发送任务后才开始工作。"),
          m.adding||!m.count?[
            button("协作设置",()=>m.open("collaboration"),{icon:props.icons.cluster}),
            button("模型管理",()=>m.open("models"),{icon:props.icons.setting}),
          ]:null,
        ]),
        m.newProject?button("新建项目",m.create,{primary:true,large:true}):
          button(label,m.submit,{loading:m.busy,disabled:m.disabled,primary:true,large:true,
            icon:m.adding?props.icons.plus:props.icons.arrowRight}),
      ]);
    };
  },
});
