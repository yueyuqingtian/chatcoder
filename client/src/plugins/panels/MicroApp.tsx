import { h } from "vue";
import { WorkbenchTheme } from "../../../../frontend/src/theme";
import { microEmpty,microWindow } from "../../../../frontend/src/panels/Native";
import { NaiveHost } from "../../components/ui/NaiveHost";
import { MicroAppPanel as Host, type MicroAppProps } from "../../components/panel/MicroAppPanel";

const views={
  empty:(ready:boolean,external:boolean)=><NaiveHost className="wb-native" node={h(WorkbenchTheme,null,{
    default:()=>microEmpty(ready,external),
  })}/>,
  open:(use:()=>void)=><NaiveHost className="microapp-tools" node={h(WorkbenchTheme,null,{default:()=>microWindow(use)})}/>,
};
export function MicroAppPanel(props:MicroAppProps){
  return <Host {...props} views={views}/>;
}
