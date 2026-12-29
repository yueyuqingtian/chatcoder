import {h} from "vue";
import type {ActionMenu} from "../core/workflowControls";
import Actions from "../features/inspector/WorkflowActions.vue";
export {default as AdjustmentFields} from "../features/inspector/WorkflowAdjust.vue";
export {default as IssueRows} from "../features/inspector/WorkflowIssueRows.vue";
export {default as DecisionCard} from "../features/inspector/WorkflowDecision.vue";
import "./workflowControls.css";
// 插件提供的回调决定哪些动作可用；展示层不发起网络请求。
export const actionMenu=(view:ActionMenu,label="工作流操作")=>h(Actions,{view,label});
