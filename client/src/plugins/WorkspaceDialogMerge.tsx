import { h } from "vue";
import { workspaceNode } from "./WorkspaceDialogProject";
import { ChangesList, commands, controls, type Changes, type MergeCommands, type EditorControls } from "../../../frontend/src/workspace-dialogs/Merge";

export function MergeActions(p:MergeCommands){
  return workspaceNode(()=>commands(p),"wb-merge-actions");
}
export function MergeChanges(p:Changes){
  return workspaceNode(()=>h(ChangesList,{view:p}),"wb-merge-changes");
}
export function MergeControls(p:EditorControls){
  return workspaceNode(()=>controls(p),"wb-merge-controls");
}
