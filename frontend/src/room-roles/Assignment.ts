import {defineComponent,h,type PropType} from "vue";
import "../design-support/room-assign.css";
import {NButton,NSelect,NSwitch} from "naive-ui";
import {useRoleDirectory} from "./roleDirectory";
import {glyph,rowTip} from "../plugins/rowTip";
import {roleLabel,type Logos,type Role} from "./shared";

export type Assignment={
  people:{id:string;name:string}[];planner:string;autoReview:boolean;
  rows:{role:Role;owner:string;set(id:string):void}[];
  recommend():void;create():void;lead(id:string):void;review(value:boolean):void;
};

/** 每个角色只保留一个 Tab 入口；方向键浏览人选，不改分工。 */
function moveOwner(e:KeyboardEvent) {
  if(e.isComposing||e.keyCode===229||e.altKey||e.ctrlKey||e.metaKey||e.shiftKey)return;
  if(!["ArrowLeft","ArrowRight","Home","End"].includes(e.key))return;
  const buttons=Array.from((e.currentTarget as HTMLElement).querySelectorAll<HTMLButtonElement>("button"));
  const current=buttons.indexOf(e.target as HTMLButtonElement);
  if(current<0)return;
  const next=e.key==="Home"?0:e.key==="End"?buttons.length-1:
    (current+buttons.length+(e.key==="ArrowRight"?1:-1))%buttons.length;
  e.stopPropagation();
  e.preventDefault();
  buttons[next].focus();
}

// 在人选间移动后 Tab 必须离开该行；重新进入时仍从已选项开始。
function followOwner(e:FocusEvent) {
  const group=e.currentTarget as HTMLElement;
  if(e.type==="focusout"&&e.relatedTarget instanceof Node&&group.contains(e.relatedTarget))return;
  const buttons=group.querySelectorAll<HTMLButtonElement>("button");
  const active=e.type==="focusin"?e.target:group.querySelector("button[aria-pressed=true]")??buttons[0];
  buttons.forEach(button=>{button.tabIndex=button===active?0:-1;});
}

export const AssignmentGrid=defineComponent({
  name:"AssignmentGrid",
  props:{view:{type:Object as PropType<Assignment>,required:true},
    icons:{type:Object as PropType<Logos>,required:true}},
  setup(props){
    const {help,overlay}=rowTip(()=>false);
    const directory=useRoleDirectory(()=>props.view.rows);
    return ()=>{
      const {view:v,icons}=props;
      const known=new Set(v.people.map(person=>person.id));
      const assigned=v.rows.reduce((n,r)=>n+Number(known.has(r.owner)),0);
      const tools=(label:string,key:"plus"|"highlight",click:()=>void)=>
        h(NButton,{size:"tiny",quaternary:key==="highlight",onClick:click},
          {icon:()=>glyph(icons.symbol(key,12)),default:()=>label});
      return h("div",{class:"wb-room-assignment","data-room-view":"roles"},[
        h("div",{class:"co-assign-head"},[
          h("div",{class:"co-assign-head-meta"},[
            h("strong",["分配角色",h("span",{class:"wb-assign-total"},"已指定 "+assigned+" / "+v.rows.length)]),
            h("small","可兼任。方向键选人，空格确认。"),
          ]),
          h("div",{class:"co-acct-toolbar-ops"},[
            v.people.length>=2&&tools("推荐分工","highlight",v.recommend),
            tools("新增自定义角色","plus",v.create),
          ]),
        ]),
        h("div",{class:"co-assign-controls"},[
          h("div",{class:"co-assign-planner"},[
            h("span","规划负责人"),
            h(NSelect,{size:"small","aria-label":"规划负责人",value:v.planner,
              options:v.people.map(p=>({label:p.name,value:p.id})),onUpdateValue:v.lead}),
          ]),
          h("div",{class:"co-row wb-room-review"},[
            h("span",{tabindex:0,...help("若审查指出阻断问题，系统会派发给对应负责人返工并复审。")},"审查自动返工"),
            h(NSwitch,{size:"small","aria-label":"审查自动返工",value:v.autoReview,onUpdateValue:v.review}),
          ]),
        ]),
        directory.controls(),
        h("div",{class:"co-assign-rows"},directory.visible.value.map(({role,owner,set})=>
          h("div",{class:"co-assign-row",key:role.key},[
            h("div",{class:"co-assign-role-info"},[
              roleLabel(role),
              h("small",{...help(role.responsibilities||role.description||role.name)},role.description||role.responsibilities),
            ]),
            h("div",{class:"co-assign-owners",role:"group","aria-label":role.name+" 负责人",onKeydown:moveOwner,
              onFocusin:followOwner,onFocusout:followOwner},
              (role.key==="planner"?v.people:[{id:"",name:"不指定"},...v.people]).map((person,i)=>{
                const selected=person.id===owner;
                const entry=known.has(owner)?selected:i===0;
                return h("button",{
                  type:"button",key:person.id,tabindex:entry?0:-1,class:["btn btn-xs",selected?"btn-subtle":"btn-ghost"],
                  "aria-label":person.name,"aria-pressed":selected,onClick:()=>set(selected&&role.key!=="planner"?"":person.id),
                },[person.id&&icons.avatar("owner:"+role.key,person.id,14),h("span",person.name)]);
              })),
          ]))),
        overlay(),
      ]);
    };
  },
});
