import { useCallback } from "react";
import { h } from "vue";
import { WorkbenchTheme } from "../../../../frontend/src/theme";
import { terminal } from "../../../../frontend/src/panels/Native";
import { NaiveHost } from "../../components/ui/NaiveHost";
import { useTerminalHost,type TerminalPanelProps } from "../../components/panel/TerminalPanel";

export function TerminalPanel(props:TerminalPanelProps){
  const {containerRef,ready,spawnError,retry}=useTerminalHost(props);
  const attach=useCallback((element:unknown)=>{
    containerRef.current=element instanceof HTMLDivElement?element:null;
  },[containerRef]);
  // 宿主仍负责 xterm、尺寸监听和实例生命周期，Vue 不接触终端流。
  return <NaiveHost className="wb-native" node={h(WorkbenchTheme,null,{
    default:()=>terminal({ready,error:spawnError,retry,attach}),
  })}/>;
}
