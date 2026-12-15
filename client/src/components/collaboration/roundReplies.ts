import { jobKeyOf, type Job, type Round } from "./model";

export type CompactJobState = "queued" | "unstarted" | "skipped";
export type CompactJob = { key: string; job: Job; state: CompactJobState };
export type RoundReply = { kind: "job"; job: Job; index: number } | { kind: "compact"; jobs: CompactJob[] };

const SKIPPED_BY_DEPENDENCY = "前置依赖步骤未完成，已跳过本步骤";

function hasExecutionEvidence(job: Job): boolean {
  return Boolean(job.started || job.text.trim() || job.thinking?.trim() || job.tools.length ||
    job.timeline?.length || job.plan?.length || job.messages?.length || job.subagents?.length ||
    job.files?.length || job.file_changes?.length || job.native_turn_id || job.compacted ||
    job.quota_exceeded || job.resume_rejected || job.input || job.output ||
    job.reasoning_output || job.total_input || job.total_output);
}

/** plan-20261214-collab-polish：只折叠未执行的角色，保留真实产物、耗时和故障证据。 */
export function groupRoundReplies(row: Round): RoundReply[] {
  const skipped = new Set(row.plan?.steps.filter((step) => step.status === "skipped").flatMap((step) =>
    [step.id, step.job_id]));
  const replies: RoundReply[] = [];

  row.jobs.forEach((job, index) => {
    const key = jobKeyOf(job, index);
    let state: CompactJobState | undefined;
    if (row.mode === "orchestrated" && !hasExecutionEvidence(job)) {
      // 依赖未完成是编排的预期结果；其他错误不能被「未执行」收起来。
      if (job.state === "stopped" && job.error === SKIPPED_BY_DEPENDENCY) state = "skipped";
      else if (!job.error && job.state === "stopped") {
        state = skipped.has(key) || (job.step_id != null && skipped.has(job.step_id)) ? "skipped" : "unstarted";
      } else if (!job.error && job.state === "queued") {
        state = row.running && !row.stopping ? "queued" : "unstarted";
      }
    }
    if (!state) {
      replies.push({ kind: "job", job, index });
      return;
    }
    const tail = replies.at(-1);
    const entry = { key, job, state };
    if (tail?.kind === "compact") tail.jobs.push(entry);
    else replies.push({ kind: "compact", jobs: [entry] });
  });
  return replies;
}

export const compactGroupKey = (roundId: number, jobs: CompactJob[]) =>
  "collab:compact-jobs:" + roundId + ":" + jobs[0]?.key;
