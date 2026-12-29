import { api,ApiError } from "../../../client/src/api/client";
import { draftPersistence,type DraftHost,type Issue } from "./flowPlan";

function record(value:unknown):value is Record<string,unknown>{
  return value!==null&&typeof value==="object"&&!Array.isArray(value);
}

function preWriteIssues(error:unknown):Issue[]|undefined{
  if(!(error instanceof ApiError)||error.status!==422||!record(error.detail))return;
  const detail=error.detail;
  const plan=detail.errors;
  // The direct FastAPI detail shape also exists in the legacy adapter/fixtures.
  if((error.code==="http_422"||error.code===undefined)&&Array.isArray(plan)&&plan.length&&
      plan.every(item=>record(item)&&typeof item.path==="string"&&typeof item.message==="string")){
    return plan.map(({code,path,message,suggestion})=>({
      code:typeof code==="string"?code:"invalid",path,message,
      suggestion:typeof suggestion==="string"?suggestion:undefined,
    }));
  }
  // Both gateways report body schema failures before handing the PATCH to a writer.
  const body=detail.detail;
  if(error.code==="validation_error"&&Array.isArray(body)&&body.length&&body.every(item=>record(item)&&Array.isArray(item.loc)&&
      item.loc[0]==="body"&&typeof item.msg==="string")){
    return body.map(({loc,msg})=>({code:"invalid",path:loc.slice(1).join("."),message:msg}));
  }
}

export function flowDraftHost(begin:DraftHost["begin"]):DraftHost{
  return {
    begin,
    async roles(){
      const profiles=await api.listSubagents();
      return profiles.map(({name,display_name,execution_mode,builtin,is_active})=>
        ({name,display_name,execution_mode,builtin,is_active}));
    },
    ...draftPersistence({
      async write(key,value,current){
        try {
          return await api.patchWorkflowTemplateDraft(key,value,current)?"sent":"not_sent";
        }catch(error){
          const issues=preWriteIssues(error);
          if(issues)return issues;
          throw error;
        }
      },
      read:(current,signal)=>api.verifyWorkflowTemplateDraft(current,signal),
    }),
  };
}
