/** 成员操作严格核对回执；跨人工窗口不能并发重放。 */
import assert from "node:assert/strict";
import type { Room } from "../src/components/collaboration/model";
import { assignmentChange, assignmentStamp, readAssignment } from "../src/components/collaboration/roleAssignmentPatch";
import { acceptsRoomEdit, dropRoomHistory, roomEditor } from "../src/components/collaboration/roomEditReceipt";

const a = { agent: "codex" as const, model: "north", name: "北", effort: "medium" };
const b = { agent: "antigravity" as const, model: "south", name: "南", effort: "low" };
const c = { agent: "chatcoder" as const, model: "east", name: "东", effort: "high" };
const room: Room = { id: 42, title: "笔记", project: 7, updated: 81, members: [a, b],
  contexts: { codex: "note", antigravity: "writer" }, running: false, archived: false, waiting: false };
const change = { remove: [a.agent] };
assert.deepEqual(dropRoomHistory([null, 7, 8, 7, 10], 3, 8), { history: [null, 7, 10], index: 1 });
assert.deepEqual(dropRoomHistory([null, 7, null], 2, 7), { history: [null], index: 0 });
assert.deepEqual(dropRoomHistory([7], 0, 7), { history: [null], index: 0 });
const written = { ...room, members: [b], contexts: { antigravity: "writer" }, updated: 82 };
for (const invalid of [{...written, id: 44}, {...written, project: 10}, {...written, updated: 80},
  {...written, members: []}, {...written, members: [b,c]}, {...written, members: [b,b]}, room]) {
  assert.equal(acceptsRoomEdit(room.id, room, room, change, invalid), false);
}
assert.ok(acceptsRoomEdit(room.id, room, room, change, written));
assert.equal(acceptsRoomEdit(room.id, room, {...room, updated: 85}, change, written), false);
assert.equal(acceptsRoomEdit(room.id, room, room, {order: [b.agent, a.agent]}, room), false);
assert.ok(acceptsRoomEdit(room.id, room, room, {order: [b.agent, a.agent]}, {...room, members: [b, a]}));
assert.ok(acceptsRoomEdit(room.id, room, room, {add: [c]}, {...room, members: [a,b,c]}));
assert.equal(acceptsRoomEdit(room.id, room, room, {add: [c]}, room), false);
assert.equal(acceptsRoomEdit(room.id, room, room, {update: [{...a, effort: "high"}]}, room), false);
assert.equal(acceptsRoomEdit(room.id, room, room, {reset_contexts: ["*"]}, room), false);
assert.equal(acceptsRoomEdit(room.id, room, room, {reset_contexts: [a.agent]}, {...room, contexts: undefined}), false);
assert.ok(acceptsRoomEdit(room.id, room, room, {reset_contexts: [a.agent]}, {...room, contexts: written.contexts}));
assert.ok(acceptsRoomEdit(room.id, room, room, {reset_contexts: ["*"]}, {...room, contexts: {}}));

const roles = { planner_agent: a.agent, role_owners: { planner:a.agent, reviewer:b.agent },
  auto_review: true, max_rework_rounds: 1 };
const edited = { ...room, roles_config: roles, members: [{...a,roles:["planner"]}, {...b,roles:["reviewer"]}] };
assert.ok(acceptsRoomEdit(room.id, room, room, { title:" 笔记 " }, room));
assert.equal(acceptsRoomEdit(room.id, room, room, { title:"新名称" }, room), false);
assert.ok(acceptsRoomEdit(room.id, room, room, { roles_config:roles }, edited));
assert.equal(acceptsRoomEdit(room.id, room, room, { roles_config:roles }, room), false);
assert.equal(acceptsRoomEdit(room.id, room, room, { roles_config:{...roles,auto_review:false} }, edited), false);
assert.equal(acceptsRoomEdit(room.id, room, room, { roles_config:{...roles,max_rework_rounds:2} }, edited), false);
const cleared = { ...roles, role_owners:{planner:a.agent} };
assert.equal(acceptsRoomEdit(room.id, edited, edited, { roles_config:cleared }, edited), false);
assert.equal(acceptsRoomEdit(room.id, edited, edited, { roles_config:cleared },
  {...edited,roles_config:cleared}), false);
assert.ok(acceptsRoomEdit(room.id, edited, edited, { roles_config:cleared },
  {...edited,roles_config:cleared,members:[{...a,roles:["planner"]},{...b,roles:[]}]}));
assert.ok(acceptsRoomEdit(room.id, room, room, { roles_config: {role_owners:{}} },
  {...room,roles_config:cleared}));

// 仅清除旧分工发显式替换；重命名和其他窗口的无关状态不阻塞保存。
const opened = assignmentStamp(edited);
assert.deepEqual(readAssignment({...edited, roles_config:undefined}), roles);
assert.deepEqual(assignmentChange(opened, {...edited, updated:93, title:"改名"}, cleared),
  { roles_config:cleared, replace_role_owners:true });
assert.deepEqual(assignmentChange(opened, edited, {...roles,auto_review:false,max_rework_rounds:0}),
  { roles_config:{...roles,auto_review:false,max_rework_rounds:0} });
assert.deepEqual(assignmentChange(opened, edited, {...roles,planner_agent:b.agent}).roles_config?.role_owners,
  {planner:b.agent,reviewer:b.agent});
assert.throws(() => assignmentChange(opened, undefined, cleared), /已变更/);
assert.throws(() => assignmentChange(opened, {...edited,members:[a,c]}, cleared), /已变更/);
assert.throws(() => assignmentChange(opened, {...edited,roles_config:{...roles,auto_review:false}}, cleared), /已变更/);
assert.throws(() => assignmentChange(opened, edited, {...roles,planner_agent:c.agent}), /不在/);
assert.throws(() => assignmentChange(opened, edited, {...roles,role_owners:{art:c.agent}}), /不在/);
for (const max_rework_rounds of [-1,0.1,4,NaN]) {
  assert.throws(() => assignmentChange(opened, edited, {...roles,max_rework_rounds}), /次数/);
}
const separate = { ...room, roles_config: { planner_agent:a.agent, role_owners:{editor:b.agent} } };
assert.deepEqual(assignmentChange(assignmentStamp(separate), separate, { role_owners:{} }), {
  replace_role_owners:true,
  roles_config:{planner_agent:a.agent,auto_review:true,max_rework_rounds:1,role_owners:{}},
});

let finish!: (value: Room) => void;
let sends = 0;
const edit = roomEditor(id => ({...room, id}), async id => {
  sends++;
  if (id === 42) return new Promise<Room>(resolve => { finish = resolve; });
  return {...written, id};
});
const first = edit(42, change);
await assert.rejects(edit(42, change), /正在保存/);
await assert.rejects(edit(42, {order:[a.agent,b.agent]}), /正在保存/);
assert.equal(sends, 1);
assert.equal((await edit(43,change)).id, 43);
finish(room);
await assert.rejects(first, /成员调整未确认/);
const retry = edit(42, change);
finish(written);
assert.equal(await retry, written);
assert.equal(sends, 3);
