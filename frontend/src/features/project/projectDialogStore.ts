/** 全局新建/编辑项目弹窗状态（对齐 client/src/store/projectDialog.ts）。 */
import { reactive } from "vue";

export const projectDialogState = reactive({
  open: false,
  mode: "create" as "create" | "edit",
  projectId: null as number | null,
  onPicked: undefined as ((id:number)=>void) | undefined,
});

// plan-co25-1 从协作选择器添加文件夹时，将项目交回原表单，保留未提交的阵容。
export function openCreateProject(onPicked?: (id:number)=>void) {
  projectDialogState.onPicked = onPicked;
  projectDialogState.mode = "create";
  projectDialogState.projectId = null;
  projectDialogState.open = true;
}

export function openEditProject(projectId: number) {
  projectDialogState.onPicked = undefined;
  projectDialogState.mode = "edit";
  projectDialogState.projectId = projectId;
  projectDialogState.open = true;
}

export function closeProjectDialog() {
  projectDialogState.open = false;
  projectDialogState.onPicked = undefined;
}
