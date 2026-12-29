/** V101 协作历史顺序校验：仅在当前项目与当前房间已结束卡片与 tools/text/thinking 完全对账时消费 timeline。 */
import type { Job, Round } from "../../../client/src/components/collaboration/model";

export type RoomTimelineOwner = Readonly<{
  room: number;
  project: number;
  workspaceProjectId: number | null;
}>;

export type VerifiedTimelineStep =
  | { kind: "text"; text: string }
  | { kind: "thinking"; text: string }
  | { kind: "tool"; index: number; key: string; name: string; state: string };

const MAX_TIMELINE_STEPS = 512;
const MAX_TOOLS = 128;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isPositiveSafeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function ownerMatches(row: unknown, owner: RoomTimelineOwner): boolean {
  if (!isRecord(row)) return false;
  return (!Object.hasOwn(row, "room_id") || row.room_id === owner.room) &&
    (!Object.hasOwn(row, "project_id") || row.project_id === owner.project);
}

export function isFinishedRoomCard(round: unknown, job: unknown): boolean {
  if (!isRecord(round) || !isRecord(job)) return false;
  if (round.running !== false || round.stopping === true || round.pending != null ||
      (Array.isArray(round.pending_list) && round.pending_list.length > 0)) {
    return false;
  }
  return job.state === "done";
}

export function visibleLegacyThinking(round: unknown, job: unknown): string {
  if (!isFinishedRoomCard(round, job) || !isRecord(job)) return "";
  return typeof job.thinking === "string" && job.thinking.trim().length > 0 ? job.thinking : "";
}

function matchesJoined(parts: readonly string[], expected: string): boolean {
  if (!expected.trim()) return parts.length === 0;
  if (parts.length === 0) return false;
  return parts.join("\n\n") === expected || parts.join("\n") === expected || parts.join("") === expected;
}

export function verifiedJobTimeline(
  round: Round | unknown,
  job: Job | unknown,
  owner: RoomTimelineOwner,
): VerifiedTimelineStep[] | null {
  if (!isPositiveSafeInt(owner.room) || !isPositiveSafeInt(owner.project) ||
      !isPositiveSafeInt(owner.workspaceProjectId) || owner.workspaceProjectId !== owner.project) {
    return null;
  }
  if (!ownerMatches(round, owner) || !ownerMatches(job, owner) || !isFinishedRoomCard(round, job)) {
    return null;
  }
  if (!isRecord(job) || typeof job.text !== "string" || (job.thinking != null && typeof job.thinking !== "string")) {
    return null;
  }
  const rawTimeline = job.timeline;
  const rawTools = job.tools;
  if (!Array.isArray(rawTimeline) || rawTimeline.length === 0 || rawTimeline.length > MAX_TIMELINE_STEPS) {
    return null;
  }
  if (!Array.isArray(rawTools) || rawTools.length > MAX_TOOLS) {
    return null;
  }

  const declaredToolKeys = new Set<string>();
  for (const rawTool of rawTools) {
    if (!isRecord(rawTool) || typeof rawTool.key !== "string" || !rawTool.key ||
        typeof rawTool.name !== "string" || !rawTool.name || declaredToolKeys.has(rawTool.key)) {
      return null;
    }
    declaredToolKeys.add(rawTool.key);
  }

  const steps: VerifiedTimelineStep[] = [];
  const textParts: string[] = [];
  const thinkParts: string[] = [];
  const seenIndices = new Set<number>();
  const seenKeys = new Set<string>();

  for (const item of rawTimeline) {
    if (!isRecord(item)) return null;
    if (item.kind === "text") {
      if (typeof item.text !== "string") return null;
      if (item.text.trim().length > 0) {
        textParts.push(item.text);
        steps.push({ kind: "text", text: item.text });
      }
      continue;
    }
    if (item.kind === "thinking") {
      if (typeof item.text !== "string") return null;
      if (item.text.trim().length > 0) {
        thinkParts.push(item.text);
        steps.push({ kind: "thinking", text: item.text });
      }
      continue;
    }
    if (item.kind === "tool") {
      const idx = item.index;
      const key = item.key;
      if (typeof idx !== "number" || !Number.isSafeInteger(idx) || idx < 0 || idx >= rawTools.length ||
          typeof key !== "string" || !key || seenIndices.has(idx) || seenKeys.has(key)) {
        return null;
      }
      const tool = rawTools[idx] as Record<string, unknown>;
      if (tool.key !== key) return null;
      seenIndices.add(idx);
      seenKeys.add(key);
      // 仅引用已验证的工具名与状态，不读取或透传参数与输出。
      steps.push({
        kind: "tool",
        index: idx,
        key,
        name: tool.name as string,
        state: typeof tool.state === "string" ? tool.state : "",
      });
      continue;
    }
    return null;
  }

  if (seenIndices.size !== rawTools.length) return null;
  if (!matchesJoined(textParts, job.text)) return null;
  const expectedThinking = typeof job.thinking === "string" ? job.thinking : "";
  if (!matchesJoined(thinkParts, expectedThinking)) return null;
  return steps.length > 0 ? steps : null;
}

/** 旧房间没有分段顺序。只接纳该房间GET回执中已经结束的成员，绝不以旧格式兜底损坏的新时间线。 */
export function legacyJobTools(round:Round,job:Job,owner:RoomTimelineOwner):boolean {
  if(!isPositiveSafeInt(owner.room)||!isPositiveSafeInt(owner.project)||owner.workspaceProjectId!==owner.project||
    !ownerMatches(round,owner)||!ownerMatches(job,owner)||!isPositiveSafeInt(round?.id)||
    !Array.isArray(round?.jobs)||!round.jobs.includes(job)||job?.state!=="done"||round.stopping||
    (job.timeline!=null&&(!Array.isArray(job.timeline)||job.timeline.length!==0)))return false;
  if(!Array.isArray(job.tools)||!job.tools.length||job.tools.length>MAX_TOOLS)return false;
  const keys=new Set<string>();
  for(const t of job.tools){
    if(!isRecord(t)||typeof t.key!=="string"||!t.key||keys.has(t.key)||
      typeof t.name!=="string"||!t.name||!["done","failed","stopped"].includes(t.state)||
      typeof t.args!=="string"||typeof t.output!=="string")return false;
    keys.add(t.key);
  }
  return true;
}
