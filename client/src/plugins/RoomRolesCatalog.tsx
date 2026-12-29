import {h} from "vue";
import type {CollabRole,Agent} from "../components/collaboration/model";
import {names} from "../components/collaboration/model";
import {RoomWithLogos,roomNode} from "./RoomRolesBridge";
import {AssignmentGrid,type Assignment} from "../../../frontend/src/room-roles/Assignment";
import {roleForm,type RoleForm} from "../../../frontend/src/room-roles/Library";
import {describeRole} from "./roleProjection";

export function AssignmentPort(v:{
  agents:Agent[];planner:string;roles:CollabRole[];owners:Record<string,Agent|undefined>;
  autoReview:boolean;recommend():void;create():void;lead(id:Agent):void;review(state:boolean):void;
  assign(key:string,owner:Agent|""):void;
}){
  const view:Assignment={
    people:v.agents.map(id=>({id,name:names[id]})),planner:v.planner,
    autoReview:v.autoReview,recommend:v.recommend,create:v.create,review:v.review,
    lead:id=>{const member=v.agents.find(agent=>agent===id);if(member)v.lead(member);},
    rows:v.roles.map(role=>({
      role:describeRole(role),owner:v.agents.find(agent=>agent===v.owners[role.key])??"",
      set:id=>{
        if(!id){v.assign(role.key,"");return;}
        const member=v.agents.find(agent=>agent===id);
        if(member)v.assign(role.key,member);
      },
    })),
  };
  return <RoomWithLogos render={icons=>h(AssignmentGrid,{view,icons})}/>;
}
export function EditorPort(view:RoleForm){
  return roomNode(()=>roleForm(view));
}
