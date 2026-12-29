import { h } from "vue";
import { WorkbenchTheme } from "../../../frontend/src/theme";
import { actionMenu, AdjustmentFields, DecisionCard, IssueRows } from "../../../frontend/src/panels/WorkflowControls";
import type { ActionMenu, Adjustment, Decision, IssueData } from "../../../frontend/src/core/workflowControls";
import { NaiveHost } from "../components/ui/NaiveHost";
import { VerifyWorkspace } from "../../../frontend/src/panels/WorkflowWorkspace";
import type { WorkspaceCheck } from "../../../frontend/src/core/workflowControls";
import { createViews } from "./viewSlots";

const views = createViews("workbench.workflow-controls", {
  actions: actionMenu, adjust: AdjustmentFields, decision: DecisionCard, issues: IssueRows, workspace: VerifyWorkspace,
});
if (import.meta.hot) import.meta.hot.dispose(views.dispose);

function render(draw: () => import("vue").VNodeChild) {
  return <NaiveHost className="wf-control-host" node={h(WorkbenchTheme, null, { default: draw })}/>;
}
export function WorkflowChoices(data: ActionMenu) {
  const actions = views.useView("actions");
  return render(() => actions(data));
}
export function AdjustFields(view: Adjustment) {
  const Adjust = views.useView("adjust");
  return render(() => h(Adjust, { view }));
}
export function DecisionBody(view: Decision) {
  const Gate = views.useView("decision");
  return render(() => h(Gate, { view, key: view.token }));
}
export function IssuesBody(view: IssueData) {
  const Rows = views.useView("issues");
  return render(() => h(Rows, { view }));
}

export function WorkspaceBody(view: WorkspaceCheck) {
  const Review = views.useView("workspace");
  return render(() => h(Review, { view }));
}
