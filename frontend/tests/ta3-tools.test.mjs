import assert from "node:assert/strict";
import { test } from "node:test";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

// plan-ui02-1 在真实发送器的 API 边界截取请求，不访问个人模型凭据。
const { build } = createRequire(new URL("../../client/package.json",import.meta.url))("esbuild");
const result = await build({
  stdin: {
    contents: 'export * from "./conversationSend"; export {api} from "../../../client/src/api/client"; export {messageTime} from "../native-stream/rowModel";',
    resolveDir: fileURLToPath(new URL("../src/native/", import.meta.url)),
  },
  bundle:true, write:false, platform:"node", format:"esm", target:"es2022",
  plugins:[{ name:"isolated", setup(ctx) {
    ctx.onResolve({filter:/api\/client$/},()=>({path:"client",namespace:"fixture"}));
    ctx.onLoad({filter:/.*/,namespace:"fixture"},()=>({contents:"export const api={}; export class ApiError extends Error {}"}));
  }}],
});
const { api, createConversationSender, messageTime } =
  await import("data:text/javascript;base64,"+Buffer.from(result.outputFiles[0].contents).toString("base64"));

function fixture(mode, tools = true) {
  const model = {id:5, api_format:"ta3", is_active:true, provider_active:true, desktop_compatible:true,
    desktop_agent_tools:tools, desktop_send_contract:"ta3_manual_text_v1", provider_authorized:true,
    provider_revision:"a".repeat(64)};
  const session = {id:7, project_id:3, model_id:5, permission_mode:mode, status:"active"};
  const scope = {route:"chat", profile:{isolated:true,keyStorage:true,checkModels:true}, language:"zh",
    sessionId:7,projectId:3,modelId:5,sessions:[session],models:[model],projects:[{id:3}],notify(){}};
  const calls = [];
  api.createTurn = async body => {
    calls.push(body);
    return {session_id:7,id:1,status:"running"};
  };
  const empty = ()=>({text:"",attachments:[],refs:[]});
  const draft={value:{...empty(),text:"扫描当前项目"}};
  const send = createConversationSender({
    scope, draft, drafts:new Map(),getKey:()=>"session:1",consumedDraft:empty,state:{messages:[],turns:[]}, busy:{}, stopping:{}, uploading:{}, waiting:{},
    decisionPending:{}, suggestion:{}, suggestionError:{}, localManaged:()=>false,
    getGeneration:()=>1, consumedDraft:empty, currentOptions:()=>({mode}),
    localFilesConsume(){}, bumpSuggestionEpoch(){}, refresh(){}, error(e){throw e;},
  });
  return {send,calls,draft,scope};
}

test("Ta+3 的智能体和只读请求携带工具意图，对话模式与旧服务保留纯文本",async()=>{
  for(const [mode,enabled,intent] of [["agent",true,"manual_tools_v1"],["readonly",true,"manual_tools_v1"],
    ["chat",true,"manual_text_v1"],["agent",false,"manual_text_v1"]]) {
    const {send,calls}=fixture(mode,enabled);
    assert.equal(await send(),true);
    assert.equal(calls.length,1);
    const [body]=calls;
    assert.equal(body.ta3_send_intent,intent);
    assert.equal(body.mode,mode);
    assert.equal(body.project_id,3);
    assert.equal(body.model_id,5);
    assert.equal(body.provider_revision,"a".repeat(64));
    assert.match(body.client_request_id,/^[0-9a-f-]{36}$/);
  }
});
test("Ta+3 拒绝分叉、跨项目及失效授权，保留输入草稿",async()=>{
  for(const change of [s=>s.sessions[0].fork_parent_id=4,s=>s.projectId=2,s=>s.models[0].provider_authorized=false]){
    const {send,calls,scope,draft}=fixture("agent");
    change(scope);
    assert.equal(await send(undefined,true),false);
    assert.equal(calls.length,0);
    assert.equal(draft.value.text,"扫描当前项目");
  }
});
test("消息时间将数据库 UTC 与带时区的记录显示为相同时刻",()=>{
  const label=created_at=>messageTime({created_at},false)?.short;
  assert.equal(label("2026-12-19 11:28:00"),label("2026-12-19T19:28:00+08:00"));
  assert.equal(label("2026-12-19T11:28:00.123456"),label("2026-12-19T11:28:00Z"));
  assert.equal(label("invalid"),undefined);
});
