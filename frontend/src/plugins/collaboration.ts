import type {Component} from "vue";
import type {CollabConfig} from "../core/collaboration";
import type {PreferencesHost} from "./usePreferences";
import type {createDeferredClient} from "../core/deferredClient";
export interface CollabHost extends PreferencesHost<CollabConfig>{
  initialPanel?:"teams"|"sources";
  theme?(): "light"|"dark"|"system";
  setTheme?(mode:"light"|"dark"|"system"):void;
  setReducedMotion?(reduce:boolean):void;
  capabilities?:import("../core/collaboration").CollabCapabilities;
  chooseCli?(tool:"codex"|"antigravity",reset:boolean):Promise<{status:string;path?:string}>;
  appearance?():void;
  startTeam?(id:string):void;
  state():{scanning:boolean;sources?:import("../../../client/src/components/collaboration/model").Source[];items:Array<{id:string;name:string;path:string;status:number;error:string}>};
  subscribe(change:()=>void):()=>void;
  rolePage:ReturnType<typeof createDeferredClient<Component>>;
  scan(force:boolean):void;
  models():void;
  mountAccounts?(el:HTMLElement):()=>void;
}
export {default as Collaboration} from "../features/collaboration/CollaborationSettings.vue";
