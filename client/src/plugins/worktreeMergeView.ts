/** 与创建面板分开，只有打开合并时才加载比较和冲突视图。 */
import { MergeDialog } from "../components/worktree/MergeDialog";
export function view() { return MergeDialog; }
