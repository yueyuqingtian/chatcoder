import { workspaceNode } from "./WorkspaceDialogProject";
import { createFields, type CreateView } from "../../../frontend/src/workspace-dialogs/Tree";

export function TreeFields(p:CreateView){
  return workspaceNode(()=>createFields(p),"wb-tree-body");
}
