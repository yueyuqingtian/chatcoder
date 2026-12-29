/** Existing restoration routes, with V61's after-base ownership check and independent fresh GET. */
import { get, patch } from "../../../client/src/api/client.transport";
import type { ArchiveHost, RestoreReadback } from "./archive";

export const archiveRestoreTransport:Pick<ArchiveHost,"restore"|"readRestore">={
  restore(item, access) {
    return item.project
      ? patch<unknown>("/projects/"+item.id,{archived:false},access.current)
      : patch<unknown>("/sessions/"+item.id,{status:"active"},access.current);
  },
  async readRestore(access):Promise<RestoreReadback> {
    const freshness={verifyCurrent:access.current};
    // One bounded verification round. It never relies on the filtered archives,
    // an ordinary cached list, or the sidebar reload for evidence.
    const [projects,sessions]=await Promise.allSettled([
      get<unknown>("/projects?include_archived=true",access.signal,freshness),
      get<unknown>("/sessions?include_archived=true",access.signal,freshness),
    ]);
    return {projects:projects.status==="fulfilled"?projects.value:undefined,
      sessions:sessions.status==="fulfilled"?sessions.value:undefined};
  },
};
