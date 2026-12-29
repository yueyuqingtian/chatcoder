/** Source-only until final acceptance: the list opt-in indicates unavailable, never grants dispatch. */
import test from "node:test";
import assert from "node:assert/strict";
import { loadPureTS } from "./load-pure-ts.mjs";
const {scheduleDirectory}=await loadPureTS("core/schedule.ts");
const row={id:2,session_id:5,name:"示例",prompt:"fixture",cron:"* * * * *",enabled:true};
test("explicit unavailable applies even to enabled rows and empty lists",()=>{
  assert.equal(scheduleDirectory({items:[row],automatic_dispatch:"unavailable"}).manualOnly,true);
  assert.deepEqual(scheduleDirectory({items:[],automatic_dispatch:"unavailable"}),{items:[],manualOnly:true});
});
test("legacy array, absent or unknown mode never declares the scheduler available",()=>{
  assert.deepEqual(scheduleDirectory([row]),{items:[row],manualOnly:false});
  assert.equal(scheduleDirectory({items:[],automatic_dispatch:"future"}).manualOnly,false);
  assert.equal(scheduleDirectory({items:[row]}).manualOnly,false);
  assert.throws(()=>scheduleDirectory({automatic_dispatch:"unavailable"}));
  assert.throws(()=>scheduleDirectory({items:[null],automatic_dispatch:"unavailable"}));
});
