import { test } from "node:test";
import assert from "node:assert/strict";
import { loadPureTS } from "./load-pure-ts.mjs";
const { readOnlyReviewBadge, reviewObservation, workbenchGate } = await loadPureTS("core/workflowReview.ts");
const {
  TERMINAL_MAX_LAST_SEQ,
  TERMINAL_PRECONDITION_V1,
  reconcileTerminalGateText,
  sameTerminalGateTarget,
  singleNodeGateOutcome,
  terminalGateAbortBody,
  terminalGateAbortSuccessText,
  verifiedTerminalGateAbortReceipt,
  verifiedTerminalGateOffer,
} = await loadPureTS("core/workflowTerminalGate.ts");

const observation = (decision) => ({
  kind: "review",
  review_observation: {
    disposition: "observation_only",
    decision,
    summary: "summary",
    issues: [{ severity: "major", file: "src/main", line: 2, problem: "check", fix_hint: "" }],
  },
});
const snap = (...nodes) => ({ flows: [{ run: { package_key: "f" }, nodes }] });

test("native outcomes guide reading, not Gate decisions; actual Gate remains reachable", () => {
  const plain = { ...observation("escalate"), status: "waiting_human" };
  const gate = { kind: "gate", status: "waiting_human", id: 2 };
  assert.equal(reviewObservation(plain).issues[0].line, 2);
  assert.match(readOnlyReviewBadge(plain).label, /仅记录/);
  assert.equal(workbenchGate(snap(plain)), null);
  assert.deepEqual(workbenchGate(snap(plain, gate)), { flowKey: "f", node: gate });
});

test("missing/malformed observation fails closed without hiding real old Gate", () => {
  const legacy = { kind: "review", status: "waiting_human", verdict: "escalate" };
  assert.match(readOnlyReviewBadge(legacy).label, /仅记录/);
  assert.equal(workbenchGate(snap({ ...legacy, status: "done" })), null);
  assert.equal(workbenchGate(snap(legacy)).node, legacy);
  assert.equal(reviewObservation(observation("force_approve")), null);
  assert.equal(workbenchGate(snap({ ...observation("force_approve"), status: "waiting_human" })), null);
  assert.equal(reviewObservation({ ...observation("pass"), kind: "execute" }), null);
});

test("V89 failed workflow abort requires exact server offer matching owner/last_seq/node and stays read-only otherwise", async () => {
  const { readFileSync } = await import("node:fs");
  const owner = { windowOk: true, sessionId: 9, projectId: 3 };
  const gateNode = {
    id: 22,
    key: "approve_step",
    kind: "gate",
    status: "waiting_human",
    title: "人工确认",
    attempt_no: 1,
    rework_round: 0,
    conflict: { kind: "gate" },
  };
  const failedSnap = (actions, runPatch = {}) => ({
    run: { id: 41, session_id: 9, status: "failed", last_seq: 18, plan_rev: 2, title: "p", ...runPatch },
    flows: [{ run: { id: 7, package_key: "main", status: "waiting_human" }, nodes: [gateNode] }],
    terminal_gate_actions: actions,
  });
  const goodOffer = {
    program_id: 41,
    session_id: 9,
    last_seq: 18,
    nodes: [{ flow_key: "main", node_key: "approve_step", node_id: 22, actions: ["abort"] }],
  };
  const legacyOffer = verifiedTerminalGateOffer(failedSnap(goodOffer), { flowKey: "main", node: gateNode }, owner);
  assert.ok(legacyOffer);
  assert.deepEqual(terminalGateAbortBody(legacyOffer), { decision: "abort" });

  for (const bad of [
    undefined,
    null,
    { ...goodOffer, program_id: 42 },
    { ...goodOffer, session_id: 10 },
    { ...goodOffer, last_seq: 17 },
    { ...goodOffer, abort_precondition: "unknown_v2" },
    { ...goodOffer, abort_precondition: null },
    { ...goodOffer, nodes: [{ flow_key: "main", node_key: "approve_step", node_id: 23, actions: ["abort"] }] },
    { ...goodOffer, nodes: [{ flow_key: "main", node_key: "approve_step", node_id: 22, actions: ["approve"] }] },
    { ...goodOffer, nodes: [{ flow_key: "main", node_key: "approve_step", node_id: 22, actions: ["abort", "approve"] }] },
  ]) {
    assert.equal(verifiedTerminalGateOffer(failedSnap(bad), { flowKey: "main", node: gateNode }, owner), null);
  }
  assert.equal(verifiedTerminalGateOffer(failedSnap(goodOffer), { flowKey: "main", node: gateNode }, { windowOk: false, sessionId: 9 }), null);

  // V96 precondition negotiation & receipt checks
  const v96Offer = verifiedTerminalGateOffer(
    failedSnap({ ...goodOffer, abort_precondition: TERMINAL_PRECONDITION_V1 }),
    { flowKey: "main", node: gateNode },
    owner,
  );
  assert.ok(v96Offer);
  assert.deepEqual(terminalGateAbortBody(v96Offer), {
    decision: "abort",
    terminal_gate_if_match: { program_id: 41, session_id: 9, last_seq: 18, plan_rev: 2, node_id: 22 },
  });
  assert.equal(
    verifiedTerminalGateOffer(
      failedSnap({ ...goodOffer, abort_precondition: TERMINAL_PRECONDITION_V1 }, { plan_rev: 0 }),
      { flowKey: "main", node: gateNode },
      owner,
    ),
    null,
  );
  assert.equal(
    verifiedTerminalGateOffer(
      failedSnap({ ...goodOffer, last_seq: TERMINAL_MAX_LAST_SEQ + 1, abort_precondition: TERMINAL_PRECONDITION_V1 }, { last_seq: TERMINAL_MAX_LAST_SEQ + 1 }),
      { flowKey: "main", node: gateNode },
      owner,
    ),
    null,
  );

  const expected = { runId: 41, sessionId: 9, lastSeq: 18, planRev: 2, flowKey: "main", nodeId: 22, nodeKey: "approve_step", projectId: 3 };
  const abortedNode = { ...gateNode, status: "failed", reason: "你中止了这一步", error: { message: "用户中止" } };
  const abortedSnap = {
    run: { id: 41, session_id: 9, status: "failed", last_seq: 20, plan_rev: 2, title: "p" },
    flows: [{ run: { id: 7, package_key: "main", status: "failed" }, nodes: [abortedNode] }],
  };
  assert.ok(verifiedTerminalGateAbortReceipt(abortedSnap, expected));
  assert.match(terminalGateAbortSuccessText("人工确认", "你中止了这一步"), /节点已中止/);
  assert.equal(verifiedTerminalGateAbortReceipt({ ...abortedSnap, run: { ...abortedSnap.run, last_seq: 18 } }, expected), null);
  assert.equal(verifiedTerminalGateAbortReceipt({ ...abortedSnap, run: { ...abortedSnap.run, session_id: 10 } }, expected), null);
  assert.equal(verifiedTerminalGateAbortReceipt(failedSnap(goodOffer), expected), null);
  assert.equal(
    verifiedTerminalGateAbortReceipt({
      ...abortedSnap,
      flows: [{ run: { id: 7, package_key: "main", status: "failed" }, nodes: [{ ...abortedNode, reason: "其他失败" , error: null }] }],
    }, expected),
    null,
  );
  assert.match(reconcileTerminalGateText(abortedSnap, { ...expected, fallbackTitle: "人工确认" }, "本次提交结果未确认，"), /未确认/);

  const reviewNode = { ...gateNode, kind: "review", conflict: { kind: "review" } };
  assert.equal(verifiedTerminalGateOffer({
    ...failedSnap(goodOffer),
    flows: [{ run: { id: 7, package_key: "main", status: "waiting_human" }, nodes: [reviewNode] }],
  }, { flowKey: "main", node: reviewNode }, owner), null);

  const flow = readFileSync(new URL("../src/native-inspector/flowVisual.ts", import.meta.url), "utf8");
  const wf = readFileSync(new URL("../src/native-inspector/workflows.ts", import.meta.url), "utf8");
  const apiWf = readFileSync(new URL("../../client/src/api/client.workflows.ts", import.meta.url), "utf8");
  const failedBlock = flow.slice(flow.indexOf('if(snap.run.status==="failed")'), flow.indexOf("if(isolated){"));
  assert.match(failedBlock, /if\(terminalAbort&&humanGate\)/);
  assert.match(failedBlock, /action\("中止等待节点","abort","danger-ghost"\)/);
  assert.doesNotMatch(failedBlock, /"approve"|"rework"|"include"/);
  const isolatedBlock = flow.slice(flow.indexOf("if(isolated){"), flow.indexOf("switch(raw.kind"));
  assert.match(isolatedBlock, /humanGate&&allowsDecision[\s\S]*action\("继续","approve"\)[\s\S]*action\("中止子工作流","abort"/);
  assert.doesNotMatch(isolatedBlock, /"rework"|"include"/);
  assert.match(wf, /verifiedTerminalGateOffer/);
  assert.match(wf, /readTerminalGateProgram/);
  assert.match(wf, /decideGateManual/);
  assert.match(wf, /verifiedTerminalGateAbortReceipt/);
  assert.match(wf, /reconcileTerminalGateText/);
  assert.match(apiWf, /include_terminal_gate_actions=1/);
  assert.match(apiWf, /decideWorkflowGateManual/);
  assert.equal(typeof sameTerminalGateTarget, "function");
  assert.equal(typeof singleNodeGateOutcome, "function");
});
