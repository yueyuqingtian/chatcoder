/** 已完成回复再生成只使用当前会话的原轮来源，不向会话仓库写入。 */
import assert from "node:assert/strict";
import { failedReply, regenerateInput, resolveFailedReply } from "../../frontend/src/core/failedReply";

const first = {
  id: 300, turn_id: 45, session_id: 23, thread_id: null,
  msg_type: "text", sender_type: "user", content: { text: "第一条" },
};
const refs = [{kind:"file",label:"说明",value:"guide.md"}];
const attachments = [{path:"folder/note.txt",url:"/api/uploads/note",filename:"note.txt"}];
const second = {...first, id:301, content:{text:" 保留原文 ",refs,attachments}};
const rows = [first,second];
assert.equal(regenerateInput(rows,23,45,null),undefined);
assert.equal(regenerateInput([first],23,45,null)?.message,300);
assert.equal(regenerateInput(rows,23,45,300)?.text,"第一条");
const actual = regenerateInput(rows,23,45,301);
assert.equal(actual?.text,second.content.text);
assert.deepEqual(actual?.attachments,attachments);
assert.deepEqual(actual?.references?.refs,refs);
assert.deepEqual(regenerateInput([...rows].reverse(),23,45,301),actual);
assert.equal(regenerateInput([second,second],23,45,301),undefined);
assert.equal(regenerateInput(rows,23,46,301),undefined);
assert.equal(regenerateInput(rows,24,45,301),undefined);
assert.equal(regenerateInput(rows,23,45,302),undefined);
for(const id of [0,1e12,-1,1.2,NaN]) assert.equal(regenerateInput([{...first,id}],23,45,id),undefined);
assert.equal(regenerateInput([{...first,thread_id:2}],23,45,300),undefined);
assert.equal(regenerateInput([{...first,sender_type:"agent"}],23,45,300),undefined);
assert.equal(regenerateInput([{...first,msg_type:"tool_result"}],23,45,300),undefined);

for(const options of [
  {text:" "},{text:"",attachments:[]},{text:"",refs},
  {attachments:[{path:"missing-url"}]},{attachments:[attachments[0],null]},
  {refs:[{kind:"unsupported",label:"bad",value:"x"}]},{refs:[refs[0],{}]},
  {fork_history:true},{workflow_wakeup:true},{subagent_wakeup:true},{goal_continuation:true},
]) {
  const item={...first,content:{...first.content,...options}};
  assert.equal(regenerateInput([item],23,45,300),undefined);
  assert.equal(resolveFailedReply([item],23,failedReply([item],23,45,300)),undefined);
}
const attachmentOnly = {...first,content:{text:"",attachments}};
assert.equal(regenerateInput([attachmentOnly],23,45,300)?.text,"");
assert.deepEqual(regenerateInput([attachmentOnly],23,45,300)?.attachments,attachments);
// 纯附件再生成不改变原有失败卡的「有可核验正文才展示重试」规则。
assert.equal(failedReply([attachmentOnly],23,45,300).message,null);
assert.equal(resolveFailedReply(rows,23,failedReply(rows,23,45,301))?.text,second.content.text);
console.log("通过：原轮归属、引用附件、异常来源、跨会话、隐藏唤醒与失败卡边界");
