import type {ToolCardSection} from "../../../client/src/store/toolCard.vanilla";
import {CLEARANCE_EXPANDED,MIN_CAPSULE_HOST_W,contentColumnGeometry} from "../core/contentColumnGeometry";

export type CardPanel={key:ToolCardSection; label:string; meta?:string; tone?:"run"|"done"};
export function cardGeometry(hostW:number,preferredW:number){
  const {width,left,shortfall}=contentColumnGeometry({hostW,preferredW,clearance:CLEARANCE_EXPANDED});
  return {
    expandedShortfall:shortfall,
    capsuleShortfall:hostW?Math.max(0,MIN_CAPSULE_HOST_W-hostW):Infinity,
    shift:Math.max(0,(hostW-width)/2-left),
  };
}
