/** 标题栏仅投射展示字段与局部动作；会话归属、授权与写操作都留给宿主。 */
import { h } from "vue";
import { NaiveHost } from "../components/ui/NaiveHost";
import { WorkbenchTheme } from "../../../frontend/src/theme";
import { SessionHeading, titleCommands, type Commands, type Heading } from "../../../frontend/src/plugins/titleBar";
import { createViews } from "./viewSlots";

const entries = createViews("workbench.title-bar", { identity: SessionHeading, commands: titleCommands });
if (import.meta.hot) import.meta.hot.dispose(entries.dispose);

export function NativeTitle(model: Heading) {
  const Identity = entries.useView("identity");
  return <NaiveHost className="wb-pass wb-title-mount" data-title-renderer="vue"
    node={h(WorkbenchTheme, null, { default: () => h(Identity, { model }) })}/>;
}

export function NativeCommands(model: Commands) {
  const draw = entries.useView("commands");
  return <NaiveHost className="wb-pass" node={h(WorkbenchTheme, null, { default: () => draw(model) })}/>;
}
