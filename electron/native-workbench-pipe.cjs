"use strict";
// 仅 Electron 主进程持有。旧目录管道、HTTP 启动域和 renderer 都不在此通道。
const net=require("node:net");
const {createHmac,timingSafeEqual}=require("node:crypto");
const hex64=/^[0-9a-f]{64}$/;

const existingOps=new Set(["offer","confirm","status","rework_offer","rework_drop","rework_commit","rework_receipt"]);
const stopOps=new Set(["stop_native_list","stop_native_choose","stop_offer","stop_commit","stop_receipt"]);
function connectWorkbench({port,proof}={}, {allowStop=false}={}){
  if(!Number.isInteger(port)||port<1||port>65535||typeof proof!=="string"||!hex64.test(proof))
    return Promise.reject(Error("桌面工作台握手不可用"));
  const key=Buffer.from(proof,"hex");
  return new Promise((resolve,reject)=>{
    const socket=net.createConnection({port,host:"127.0.0.1"});
    let input=Buffer.alloc(0),phase=0,connected=false,expected,outstanding,counter=0,dead=false;
    const gone=new Set(),late=new Set();
    const close=()=>{
      if(dead)return;
      dead=true;connected=false;key.fill(0);clearTimeout(timer);
      if(outstanding){clearTimeout(outstanding.timer);outstanding.reject(Error("桌面工作台已断开"));outstanding=null;}
      socket.destroy();reject(Error("桌面工作台握手不可用"));
      for(const listener of gone){try{listener();}catch{/* 断连不能保留有效视图 */}}
      gone.clear();
    };
    const timer=setTimeout(close,2500);
    const write=(value)=>{
      const body=JSON.stringify(value)+"\n";
      if(Buffer.byteLength(body)>4096||!socket.write(body)){close();return false;}
      return true;
    };
    const mac=(domain,challenge)=>createHmac("sha256",key).update(domain)
      .update(Buffer.from(challenge,"hex")).digest();
    function receive(raw){
      const msg=JSON.parse(raw);
      if(phase===0){
        if(!hex64.test(msg.challenge)||Object.keys(msg).length!==1)throw Error("bad handshake");
        phase=1;expected=mac("chatcoder-workbench-v1-rust:",msg.challenge);
        return write({proof:mac("chatcoder-workbench-v1-host:",msg.challenge).toString("hex")});
      }
      if(phase===1){
        if(!hex64.test(msg.accepted)||Object.keys(msg).length!==1||
           !timingSafeEqual(expected,Buffer.from(msg.accepted,"hex")))throw Error("bad peer");
        phase=2;key.fill(0);clearTimeout(timer);connected=true;
        resolve(Object.freeze({
          connected:()=>connected,
          close,onClosed:(fn)=>{if(dead){fn();return;}gone.add(fn);},
          revoke:(generation)=>connected&&write({revoke:{generation}}),
          call:(op,data)=>{
            if(!connected||outstanding||(!existingOps.has(op)&&!(allowStop===true&&stopOps.has(op))))
              return Promise.reject(Error("桌面工作台不可用或正在确认"));
            return new Promise((resolve,reject)=>{
              const request=++counter;
              const timeout=()=>{
                if((op!=="rework_commit"&&op!=="stop_commit")||late.size>=1){close();return;}
                // 可继续读取已接受状态，但绝不自动重发这个写入。
                late.add(request);outstanding=null;reject(Error("结果未核对"));
              };
              outstanding={request,resolve,reject,timer:setTimeout(timeout,2500)};
              if(!write({[op]:{...data,request}}))close();
            });
          }
        }));
        return;
      }
      if(typeof msg.ok==="boolean"&&late.delete(msg.request))return;
      if(!outstanding||msg.request!==outstanding.request||typeof msg.ok!=="boolean")
        throw Error("unexpected workbench receipt");
      const read=outstanding;outstanding=null;clearTimeout(read.timer);
      if(msg.ok)read.resolve(msg.data);
      else read.reject(Error("工作台内容已变化或不可用"));
    }
    socket.on("data",buf=>{
      try{
        input=Buffer.concat([input,buf]);
        for(;;){
          const nl=input.indexOf(10);
          if(nl<0)break;
          if(nl>=4096)throw Error("long frame");
          const raw=input.subarray(0,nl).toString("utf8");
          input=input.subarray(nl+1);
          receive(raw);
        }
        if(input.length>=4096)throw Error("long frame");
      }catch{close();}
    });
    socket.on("error",close);socket.on("close",close);socket.on("end",close);
  });
}
module.exports={connectWorkbench};
