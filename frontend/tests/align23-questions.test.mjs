import {test} from "node:test";
import assert from "node:assert/strict";
import {loadPureTS} from "./load-pure-ts.mjs";
const {emptyFiles,attachToQuestion,answerFiles,answerNames}=await loadPureTS("native-stream/questionAttachments.ts");
const file=name=>({name,size:3});
const meta=f=>({file_id:"id-"+f.name,filename:f.name,size:f.size,url:"无权回传的路径"});
test("上传中的选项不能提前发送，切换题目不改变文件归属",async()=>{
  const state=emptyFiles();
  let finish,step=0;
  const pending=attachToQuestion(state,step,[file("one")],f=>new Promise(resolve=>{finish=()=>resolve(meta(f));}),()=>true);
  step=1;
  assert.throws(()=>answerFiles(state));
  finish();await pending;
  await attachToQuestion(state,step,[file("two")],async f=>meta(f),()=>true);
  assert.deepEqual(answerFiles(state),{"0":[{file_id:"id-one",filename:"one"}],"1":[{file_id:"id-two",filename:"two"}]});
  assert.deepEqual(answerNames(answerFiles(state),1),["two"]);
});
test("同题部分上传失败保留已有回执，已失效提问不接收迟到附件",async()=>{
  const state=emptyFiles();
  await attachToQuestion(state,1,[file("first"),file("bad")],async f=>{
    if(f.name==="bad")throw Error("上传失败");return meta(f);
  },()=>true);
  assert.equal(state.groups[1][0].filename,"first");
  assert.throws(()=>answerFiles(state));
  await attachToQuestion(state,1,[file("again")],async f=>meta(f),()=>true);
  assert.deepEqual(answerNames(answerFiles(state),1),["first","again"]);
  let current=true;
  await attachToQuestion(state,0,[file("late")],async f=>{current=false;return meta(f);},()=>current);
  assert.deepEqual(answerNames(answerFiles(state),0),[]);
});
