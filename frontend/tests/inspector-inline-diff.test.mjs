import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
const file=name=>readFileSync(new URL("../src/features/inspector/"+name,import.meta.url),"utf8");

test("历史与贮藏复用所选文件行，逆序切换不清理新节点",()=>{
  assert.doesNotMatch(file("GitHistory.vue"),/GitDiffMount/);
  assert.match(file("GitStatFile.vue"),/<li>[\s\S]*NCollapseTransition[\s\S]*GitDiffMount[\s\S]*<\/li>/);
  assert.match(file("GitStashes.vue"),/GitStatFile[^>]+stash/);
  const controller=file("../../native-inspector/gitController.ts");
  assert.match(controller,/function stashes\(\)\{\s*clearPatch\(\)/);
  assert.match(controller,/gitStashDiff\(id,entry\.index,entry\.sha,path/);
  assert.match(file("GitDiffMount.vue"),/onBeforeUnmount\([\s\S]*unmountDiff\(host\.value\)/);
  assert.match(controller,/if\(target\.value===el\)target\.value=undefined/);
});
test("吸顶头贴住滚动区，窄栏支持键盘和点击外部关闭",()=>{
  const css=file("GitParity.css");
  assert.match(css,/\.gp-history \{ padding:0 10px 8px; margin-top:8px/);
  assert.match(css,/\.gp-cv-nav \{[^}]*background:var\(--bg-panel\)/);
  assert.match(file("FilesResource.vue"),/\.ni-scroll:has\(> \.ni-delimited\).*padding-top:0/);
  assert.match(file("GitPatchReader.vue"),/pointerdown[\s\S]*keydown[\s\S]*removeEventListener/);
  for(const name of ["SavedHistoryDiffView.vue","WorkflowStepTrack.vue"])assert.doesNotMatch(file(name),/\s:?title=/);
});
test("工作流行内展开，按会话重建摘要，审阅时暂停文件树",()=>{
  assert.match(file("WorkflowFileReview.vue"),/<li v-for="path[^]*NCollapseTransition[^]*wf-workspace-diff[^]*<\/li>/);
  assert.match(file("WorkflowDetail.vue"),/<NPopover/);
  assert.match(file("WorkflowActions.vue"),/danger:true/);
  assert.match(file("WorkspaceFilesHost.vue"),/history-paused="!!showing \|\| !!reviewing"/);
  assert.match(file("SummaryPanel.vue"),/<TaskSummaryView :key="viewId"/);
  assert.match(file("../../native-inspector/summary.ts"),/viewId=computed\([^\n]*p\.owner\.sessionId/);
});
