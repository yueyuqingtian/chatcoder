import { h } from "vue";
import { useThemeStore } from "../../store/theme";
import { GLYPHS } from "../../components/icons";
import { NaiveHost } from "../../components/ui/NaiveHost";
import { WorkbenchTheme } from "../../../../frontend/src/theme";
import { Playground } from "../../../../frontend/src/plugins/playground";

export default function PlaygroundPage(){
  const world=useThemeStore(s=>s.world);
  const theme=useThemeStore(s=>s.theme);
  return <NaiveHost node={h(WorkbenchTheme,null,{default:()=>h(Playground,{world,theme,restart:GLYPHS.undo})})}/>;
}
