import { type GitScope } from "./client.timelineTypes";

function gitQs(projectId: number, scope: GitScope = {}): string {
  const q = new URLSearchParams({ project_id: String(projectId) });
  if (scope.repo) q.set("repo", scope.repo);
  if (scope.sessionId != null) q.set("session_id", String(scope.sessionId));
  return q.toString();
}

function gitBody(projectId: number, scope: GitScope = {}): Record<string, unknown> {
  return { project_id: projectId, repo: scope.repo || null, session_id: scope.sessionId ?? null };
}

export { gitBody, gitQs };
