import assert from "node:assert/strict";
import { syntaxCache } from "../../frontend/src/native-stream/syntaxCache";

type Tree={value:string;children?:Tree[]};
const parse=(value:string):Tree=>{
  if(value==="error")throw Error("parser");
  return {value,children:value==="dense"?Array.from({length:5},()=>({value:"child"})):undefined};
};
const a={},b={},c={};
const get=syntaxCache(parse,{records:2,nodes:4,characters:10,single:8});
const one=get("abc",a);
assert.equal(get("abc",a),one);
const other=get("abc",b);
assert.notEqual(one,other);
assert.notEqual(get("live"),get("live"));
assert.throws(()=>get("error",a),/parser/);
assert.equal(get("abc",a),one);
assert.notEqual(get("dense",a),get("dense",a));
assert.notEqual(get("oversized",a),get("oversized",a));
assert.equal(get("abc",a),one);
get("ghi",c);
assert.notEqual(get("abc",a),one);
assert.equal(get("new",a).value,"new");
const over=syntaxCache(parse,{records:10,nodes:10,characters:8,single:8});
const before=over("1234567",a);
over("xyz",b);
assert.notEqual(over("1234567",a),before);
console.log("native syntax: only unchanged archived identities, bounded count/characters/nodes, no live or error entries");
