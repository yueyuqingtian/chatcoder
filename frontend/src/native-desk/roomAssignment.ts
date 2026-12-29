import {defineComponent,h,shallowRef,ref,computed,onMounted,onBeforeUnmount,type PropType} from "vue";
import {confirmDialog} from "../design/confirmStore";
import {NButton,NModal,NInputNumber} from "naive-ui";
import {collaborationHttp as http} from "../../../client/src/api/client";
import {names,type Room,type RolesConfig,type CollabRole,type Agent} from "../../../client/src/components/collaboration/model";
import {assignmentChange,assignmentStamp,readAssignment} from "../../../client/src/components/collaboration/roleAssignmentPatch";
import {roomEditor} from "../../../client/src/components/collaboration/roomEditReceipt";
import {AssignmentGrid,type Assignment} from "../room-roles/Assignment";
import {RoleDialog,type RoleSelection} from "../room-roles/RoleDialog";
import type {Logos} from "../room-roles/shared";
import {base,roleHost,roleSymbols} from "./roleHost";

const icons:Logos={
  symbol:(name,size)=>({name,size,d:roleSymbols[name],stroke:1.75}),
  avatar:(_spot,id,size)=>h("span",{class:"desk-agent-dot","aria-hidden":"true",style:{fontSize:size+"px"}},id.slice(0,1).toUpperCase()),
};

export default defineComponent({
  name:"RoomAssignment",
  props:{room:{type:Object as PropType<Room>,required:true},close:{type:Function as PropType<(done?:boolean)=>void>,required:true}},
  setup(p){
    const id=p.room.id,initial=assignmentStamp(p.room),seed=readAssignment(p.room);
    const draft=ref<RolesConfig>(seed),rows=shallowRef<CollabRole[]>([]),dialog=shallowRef<RoleSelection>();
    const loading=ref(true),problem=ref(""),busy=ref(false),error=ref(""),notice=ref("");
    const changed=computed(()=>JSON.stringify(draft.value)!==JSON.stringify(seed));
    const current=computed(()=>p.room.id===id&&!p.room.archived&&!p.room.running&&initial===assignmentStamp(p.room));
    let disposed=false;
    const host=roleHost(()=>rows.value,next=>rows.value=next,()=>void load());
    async function load(){
      loading.value=true;error.value="";
      try{const data=await http.get<CollabRole[]>(base);if(!disposed)rows.value=data;}
      catch(err){error.value=err instanceof Error&&err.message.trim()?`未能读取角色：${err.message.trim()}`:"未能读取角色，请重试。";}
      finally{loading.value=false;}
    }
    onMounted(load);
    onBeforeUnmount(()=>{disposed=true;});
    function owner(key:string,value:string){
      if(!current.value||busy.value)return;
      const cfg=draft.value,owners={...cfg.role_owners},member=p.room.members.find(m=>m.agent===value)?.agent;
      if(!member&&(key==="planner"||value))return;
      if(member)owners[key]=member;else delete owners[key];
      draft.value={...cfg,role_owners:owners,planner_agent:key==="planner"?member:cfg.planner_agent};
    }
    function recommend(){
      const members=p.room.members.map(m=>m.agent),first=members[0];
      if(!first)return;
      const lead=members.includes("antigravity")?"antigravity":first;
      const map:Partial<Record<string,Agent>>={planner:lead,frontend:members.includes("codex")?"codex":members[1]||lead,
        backend:lead,reviewer:members[2]||members.find(agent=>agent!==lead)||lead};
      for(const role of rows.value){
        if(role.is_builtin&&map[role.key])owner(role.key,map[role.key]!);
      }
    }
    const view=computed<Assignment>(()=>({
      people:p.room.members.map(m=>({id:m.agent,name:names[m.agent]})),
      planner:draft.value.planner_agent||"",autoReview:draft.value.auto_review??true,
      review:value=>draft.value={...draft.value,auto_review:value},lead:value=>owner("planner",value),
      rows:rows.value.map(r=>({
        role:{key:r.key,name:r.name,color:r.color,tone:r.color,description:r.description,
          responsibilities:r.responsibilities,canPlan:r.can_plan,builtIn:r.is_builtin},
        owner:draft.value.role_owners?.[r.key]||"",set:value=>owner(r.key,value),
      })),recommend,create:()=>{dialog.value=host.edit();},
    }));
    async function save(){
      if(!current.value||busy.value||!changed.value||error.value||loading.value)return;
      busy.value=true;problem.value="";
      try{
        const rooms=await http.get<Room[]>("/collaboration/rooms");
        const fresh=rooms.find(r=>r.id===id);
        if(disposed)return;
        if(!current.value||!fresh||fresh.archived||fresh.running||assignmentStamp(fresh)!==initial){
          problem.value="会话或成员有变动。请关闭面板，刷新后重新核对。";return;
        }
        const payload=assignmentChange(initial,fresh,draft.value);
        const edit=roomEditor(()=>p.room,(room,change)=>http.patch<Room>("/collaboration/rooms/"+room,change));
        await edit(id,payload);
        if(!disposed)p.close(true);
      }catch{problem.value="分工未确认。请刷新协作后核对，暂不重复保存。";}
      finally{busy.value=false;}
    }
    async function cancel(){
      if(!busy.value&&!dialog.value&&(!changed.value||(await confirmDialog({message:"放弃未保存的分工修改？"}))))p.close();
    }
    return ()=>[
      h(NModal,{show:true,preset:"card",title:"角色分工",class:"desk-assign",style:{width:"min(840px,96vw)"},
        closable:!busy.value,maskClosable:false,closeOnEsc:!busy.value&&!dialog.value,onUpdateShow:(v:boolean)=>{if(!v)cancel();}},{
        default:()=>[
          error.value?h("div",{role:"alert"},[error.value,h(NButton,{onClick:load},{default:()=>"重试"})]):
            loading.value?h("p",{role:"status"},"正在读取角色…"):h("div",{inert:busy.value||!current.value},[
              h(AssignmentGrid,{view:view.value,icons}),
              h("label",{class:"desk-assignment-limit"},["最多返工轮次",h(NInputNumber,{min:0,max:3,precision:0,size:"small",
                value:draft.value.max_rework_rounds??1,disabled:draft.value.auto_review===false,
                onUpdateValue:(v:number|null)=>{if(v!=null)draft.value={...draft.value,max_rework_rounds:v};}})]),
            ]),
          notice.value&&h("p",{role:"status"},notice.value),
        ],
        footer:()=>[
          (!current.value||problem.value)&&h("p",{role:"alert"},problem.value||"会话已变化，刷新后再编辑。"),
          h("div",{class:"desk-tools"},[
            h(NButton,{size:"small",disabled:busy.value,onClick:cancel},{default:()=>"取消"}),
            h(NButton,{size:"small",type:"primary",disabled:!current.value||!!problem.value||loading.value||!!error.value||!changed.value,
              loading:busy.value,onClick:save},{default:()=>"保存分工"}),
          ]),
        ],
      }),
      dialog.value&&h(RoleDialog,{selection:dialog.value,close:msg=>{dialog.value=undefined;notice.value=msg||"";}}),
    ];
  },
});
