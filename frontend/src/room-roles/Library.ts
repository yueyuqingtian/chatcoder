import {defineComponent,h,type PropType} from "vue";
import {NButton,NInput,NSwitch} from "naive-ui";
import {useRoleDirectory} from "./roleDirectory";
import {glyph,rowTip} from "../plugins/rowTip";
import {action,badge,roleLabel,type Logos,type Role} from "./shared";

type Symbol=Logos["symbol"];
export type Catalog={
  items:{role:Role;edit():void;remove?:()=>void;disabled:boolean}[];
  pending:boolean;symbol:Symbol;
};
export type RoleForm={
  fields:{label:string;value:string;hint:string;limit:number;rows?:number;set(value:string):void}[];
  colors:{value:string;label:string}[];color:string;pick(value:string):void;
  plan:boolean;allow(next:boolean):void;error:string;saving:boolean;review?:boolean;
};

export function createAction(symbol:Symbol,click:()=>void,disabled=false){
  return h(NButton,{type:"primary",size:"small",disabled,onClick:click},
    {icon:()=>glyph(symbol("plus",14)),default:()=>"新增自定义角色"});
}

export const RoleCatalog=defineComponent({
  name:"RoleCatalog",
  props:{view:{type:Object as PropType<Catalog>,required:true}},
  setup(props){
    const {help,overlay}=rowTip(()=>false);
    const directory=useRoleDirectory(()=>props.view.items);
    return ()=>{
      const v=props.view;
      if(!v.items.length)return h("div",{class:"co-acct-empty",role:"status"},
        v.pending?"正在加载角色列表…":"当前没有可显示的角色。");
      return h("div",{class:"co-roles-grid wb-room-catalog","data-room-view":"catalog"},[
        directory.controls(),
        ...directory.visible.value.map(({role:r,edit,remove,disabled})=>h("div",{key:r.key,class:"co-role-card"},[
          h("div",{class:"co-role-card-main"},[
            h("div",{class:"co-role-card-head"},[
              roleLabel(r,"sm"),r.canPlan&&badge("可规划","info"),r.builtIn&&badge("内置","neutral"),
            ]),
            r.description&&h("div",{class:"co-role-card-desc"},r.description),
            r.responsibilities&&h("div",{class:"co-role-card-resp"},"职责："+r.responsibilities),
          ]),
          h("div",{class:"co-role-card-ops"},[
            h("span",help("编辑角色与提示词"),[action(v.symbol("edit",13),"编辑角色 "+r.name,edit,disabled)]),
            !r.builtIn&&remove&&h("span",help("删除自定义角色"),
              [action(v.symbol("delete",13),"删除角色 "+r.name,remove,disabled,true)]),
          ]),
        ])),overlay(),
      ]);
    };
  },
});

export function roleForm(v:RoleForm){
  return h("div",{class:"co-login-form wb-role-form","data-room-view":"editor"},[
    ...v.fields.map((f,i)=>h("div",{key:f.label,class:"ui-field"},[
      h("span",{class:"ui-field-label"},f.label+(i===0?" *":"")),
      h(NInput,{
        value:f.value,onUpdateValue:f.set,placeholder:f.hint,maxlength:f.limit,
        type:f.rows?"textarea":"text",rows:f.rows,autofocus:i===0,disabled:v.saving,readonly:v.review,
        inputProps:{"aria-label":f.label,"aria-required":i===0},
      }),
    ])),
    h("div",{class:"ui-field"},[
      h("span",{class:"ui-field-label"},"徽标颜色"),
      h("div",{class:"co-role-colors",role:"group","aria-label":"徽标颜色"},v.colors.map(c=>
        h("button",{key:c.value,type:"button",class:["co-role-color-btn",{"is-selected":v.color===c.value}],
          "aria-pressed":v.color===c.value,disabled:v.saving||v.review,onClick:()=>v.pick(c.value)},
          [h("span",{class:"co-role-dot","data-color":c.value,"aria-hidden":"true"}),h("span",c.label)]))),
    ]),
    h("div",{class:"co-row co-between"},[
      h("span",{class:"ui-field-label"},"允许该角色担任协作规划负责人"),
      h(NSwitch,{"aria-label":"允许该角色担任协作规划负责人",size:"small",value:v.plan,
        disabled:v.saving||v.review,onUpdateValue:v.allow}),
    ]),
    v.error&&h("div",{class:"co-acct-err",role:"alert"},v.error),
  ]);
}
