import { createViews } from "./viewSlots";
import { h } from "vue";
import { NaiveHost } from "../components/ui/NaiveHost";
import { WorkbenchTheme } from "../../../frontend/src/theme";
import { failure,proposal,type Failure,type Proposal } from "../../../frontend/src/message-cards/Notices";

const views = createViews("workbench.message-notices", { failure, proposal });
if (import.meta.hot) import.meta.hot.dispose(views.dispose);

export const legacyCards=()=>typeof location==="undefined" || new URLSearchParams(location.search).get("legacy")==="1";

export function ErrorView({className,view}:{className:string;view:Failure}){
  const Draw = views.useView("failure");
  return <NaiveHost className={className+" wb-notice"} data-card-renderer="vue"
    node={h(WorkbenchTheme,null,{default:()=>Draw(view)})}/>;
}
export function SuggestionView({view}:{view:Proposal}){
  const Draw = views.useView("proposal");
  return <NaiveHost className="sg-card wb-notice" role="region" aria-label="后续任务建议" data-card-renderer="vue"
    node={h(WorkbenchTheme,null,{default:()=>Draw(view)})}/>;
}
