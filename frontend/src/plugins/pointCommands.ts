import { defineComponent, h, type PropType } from "vue";
import { NButton } from "naive-ui";
import { WorkbenchTheme } from "../theme";
import "./pointCommands.css";

/** 仅向本地插槽暴露菜单文案与语义。文件名、浏览器状态、IPC 继续由原面板持有。 */
export type PointCommand = Readonly<{ label: string; danger?: boolean }>;

export const PointCommands = defineComponent({
  name: "WorkbenchPointCommands",
  props: {
    rows: { type: Array as PropType<readonly PointCommand[]>, required: true },
  },
  setup(props) {
    return () => h(WorkbenchTheme, null, {
      default: () => props.rows.map(({ label, danger }, index) => h(NButton, {
        key: label, role: "menuitem", size: "small", attrType: "button", quaternary: true,
        type: danger ? "error" : "default", "data-point-command": index,
      }, { default: () => label })),
    });
  },
});
