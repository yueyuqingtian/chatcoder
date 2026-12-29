import { h } from "vue";
import { createViews } from "./viewSlots";
import { NaiveHost } from "../components/ui/NaiveHost";
import { WorkbenchTheme } from "../../../frontend/src/theme";
import { commandPalette, filePeek, type Palette } from "../../../frontend/src/commands/Palette";

const views = createViews("workbench.command-center", { palette:commandPalette, preview:filePeek });
if (import.meta.hot) import.meta.hot.dispose(views.dispose);

export function CommandPalette({ view }: {view: Palette}) {
  const draw = views.useView("palette");
  return <NaiveHost className="wb-command-port" node={h(WorkbenchTheme,null,{default:() => draw(view)})}/>;
}

export function CommandPreview(props: Parameters<typeof filePeek>[0]) {
  const draw = views.useView("preview");
  return <NaiveHost className="wb-command-peek" node={h(WorkbenchTheme,null,{default:() => draw(props)})}/>;
}
