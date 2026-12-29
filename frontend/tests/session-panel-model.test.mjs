/** 只用本地生成的任务与步骤重放，不拉历史。以旧枚举口径核对回退、最少可见与优先级。 */
import assert from "node:assert/strict";
import {createRequire} from "node:module";
import {test} from "node:test";
import {fileURLToPath} from "node:url";
const require=createRequire(new URL("../../client/package.json",import.meta.url));
const {buildSync}=require("esbuild");
const {outputFiles}=buildSync({stdin:{
  contents:'export * from "./toolcard/processFold"; export * from "./progressDerive";',
  resolveDir:fileURLToPath(new URL("../../client/src/components/chat/",import.meta.url)),
},bundle:true,write:false,platform:"node",format:"esm",target:"es2022"});
const {foldProcessRows,deriveProgress}=await import("data:text/javascript;base64,"+Buffer.from(outputFiles[0].contents).toString("base64"));

function reference(n,head,tail,max) {
  let best=null,bestScore=Infinity;
  if (n<=max||max<=5) return [0,0];
  const span=n+1;
  for(let h=0;h<=head;h++)for(let t=0;t<=tail;t++) {
    if(h===1||t===1||n-h-t<5)continue;
    const folds=Number(h>0)+Number(t>0);
    const score=n-h-t+folds<=max ? t*span+h :
      ((n+1-h-t)*4+folds)*span*span + (n-h)*span + t;
    if(score<bestScore){best=[h,t];bestScore=score;}
  }
  return best;
}
function scenario(h,m,t) {
  return Array.from({length:h+m+t},(_,i)=>({
    key:String(i),title:"步骤 "+i,status:i<h?"done":(i<h+m?"running":"pending"),
  }));
}
function pair(list) {
  return ["done","todo"].map(f=>list.find(e=>e.kind==="fold"&&e.fold===f)?.rows.length??0);
}

test("有界直接选取的折叠组合与旧穷举匹配，包括达不到上限和混合中段",()=>{
  let count=0;
  for(let h=0;h<=18;h++)for(let t=0;t<=18;t++)for(const mid of [0,1,3,5,8,12]) {
    const rows=scenario(h,mid,t);
    for(const max of [4,5,6,7,8,9,10,14,30]){
      const result=foldProcessRows(rows,max);
      assert.deepEqual(pair(result),reference(rows.length,h,t,max),JSON.stringify({h,t,mid,max}));
      assert.deepEqual(result.flatMap(e=>e.kind==="fold"?e.rows:[e.row]),rows);
      count++;
    }
  }
  assert.equal(count,19494);
});

test("落库任务分组不为每轮重读此前所有任务；跳过回滚、隐藏、非步骤；保留输入顺序",()=>{
  let reads=0;
  const rows=Array.from({length:1000},(_,i)=>({
    id:i+1,title:String(i),status:"done",kind:i===2||i===0?"step":"request",parent_task_id:null,
    get turn_id(){reads++;return i+1;},
  }));
  rows.push({id:2000,turn_id:4,title:"hidden",kind:"step",is_hidden:true});
  rows.push({id:2001,turn_id:2001,title:"removed",kind:"step"});
  rows.push({id:2002,turn_id:3,title:"secondary",kind:"old",parent_task_id:3});
  const result=deriveProgress({
    todos:null,todosTurnId:null,todosCarried:false,tasks:rows,
    turns:[{id:2001,status:"rolled_back"},{id:3,status:"completed"}],
    runningTurnId:null,isRunning:false,owners:[],
  });
  assert.deepEqual(result.rows.map(row=>row.title),["2","secondary"]);
  console.log("task id reads",reads);
  assert(reads<=2000);
});

test("长清单两端连续段保留中段运行步骤",()=>{
  // 测试默认不在回退版本上分配不受限的中间数组；大样本仅在明确指定时执行。
  const edge=process.env.CHATCODER_LARGE_FOLD==="1"?50000:500;
  const rows=scenario(edge,1,edge);
  const result=foldProcessRows(rows);
  assert.equal(result.length,7);
  assert.deepEqual(pair(result),[edge,edge-4]);
  assert.equal(result[1].row.title,"步骤 "+edge);
  assert.deepEqual(result.at(-1).range,[edge+5,2*edge]);
});
