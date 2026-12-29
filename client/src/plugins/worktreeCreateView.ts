/** 编译期固定入口；与独立模块分开，以便首次门面加载失败后用户重试。 */
import { WorktreeCreateDialog } from "../components/worktree/WorktreeCreateDialog";
export function view() { return WorktreeCreateDialog; }
