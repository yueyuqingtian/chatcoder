/** plan-20261229-at-mentions：单一只读候选端口，避免输入组件自行拼接请求或取得完整传输能力。 */
import { api } from "../../../client/src/api/client";
export const mentionPort={
  sessions:api.sessionMentionCandidates,
  paths:(project:number,session:number|null,query:string,limit:number,signal:AbortSignal)=>
    api.projectFileSearch(project,query,limit,false,{sessionId:session,mode:"mention",signal}),
};
