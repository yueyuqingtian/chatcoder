"use strict";
// Standalone, synthetic-only transport proof. No credentials, external providers or user paths.
const assert=require("node:assert/strict");
const fs=require("node:fs");
const path=require("node:path");
const http=require("node:http");
const {events}=require("./native-text-paths.cjs");

module.exports=function documents(){
  const calls=[];
  let fault;
  function configure(env){ env.CHATCODER_LOCAL_TEXT_UPLOAD_ROOT=env.UPLOADS_DIR; }
  async function serve(req,res) {
    try {
      assert.equal(req.url,"/v1/chat/completions");
      assert(!req.headers["x-chatcoder-desktop"]&&!req.headers.authorization);
      const parts=[];
      for await(const chunk of req)parts.push(chunk);
      const body=JSON.parse(Buffer.concat(parts));
      calls.push(body);
      assert(!body.tools);
      res.writeHead(200,{"Content-Type":"application/json"});
      res.end(JSON.stringify({choices:[{message:{content:"本地测试回复"},finish_reason:"stop"}]}));
    }catch(e){fault=e;res.destroy();}
  }
  async function run(ctx) {
    const {api,checks,auth,request,env,project,stop,launch,base,privateValues,refuse}=ctx;
    const publicOnly=object=>assert(!privateValues(JSON.stringify(object)),"private location or ticket exposed");
    const p=await api("POST","projects",{name:"文档合成",path:project});
    const model=async(name,size)=> (await api("POST","models",{name,context_window:size,base_url:base})).id;
    const mid=await model("doc",220000),other=await model("alternative",220000),small=await model("tiny",4096);
    const session=async title=>(await api("POST","sessions",{title,project_id:p.id,model_id:mid})).id;
    const sid=await session("甲"),peer=await session("乙");
    const route=s=>"turns/sessions/"+s;
    const query="?turn_session_id="+sid+"&turn_model_id="+mid;
    let files=0,uploadDenied=0,denials=0;
    const upload=(name,data,status=200,suffix=query,authorized=true)=>new Promise((resolve,reject)=>{
      const b="form-boundary-native-doc-01";
      const raw=Buffer.concat([
        Buffer.from("--"+b+'\r\nContent-Disposition: form-data; name="file"; filename="'+name+'"\r\n'+
          "Content-Type: application/octet-stream\r\n\r\n"),Buffer.from(data),Buffer.from("\r\n--"+b+"--\r\n")
      ]);
      const req=http.request({host:"127.0.0.1",port:ctx.listenPort(),method:"POST",
        path:"/api/upload"+suffix,agent:false,
        headers:{...(authorized?auth():{}),"content-type":"multipart/form-data; boundary="+b,"content-length":raw.length}},
        res=>{
          const chunks=[];
          res.on("error",reject).on("data",c=>chunks.push(c)).on("end",()=>{
            try{
              const out=JSON.parse(Buffer.concat(chunks));
              publicOnly(out);
              files++;
              assert.equal(res.statusCode,status,"upload "+name);
              if(status===200) {
                assert.deepEqual(Object.keys(out).sort(),["file_id","filename","mime_type","path","size","type","url"]);
                assert(/^[a-f0-9]{16}$/.test(out.file_id));
                assert.equal(out.path,out.file_id+"/"+name);
                assert.equal(out.size,Buffer.byteLength(data));
              }else uploadDenied++;
              resolve(out);
            }catch(e){reject(e)}
          });
        });
      req.setTimeout(7000,()=>req.destroy(Error("upload timeout")));
      req.on("error",reject);
      req.end(raw);
    });
    assert((await api("GET","health")).desktop_capabilities.text_uploads);
    for(const [name,data,status] of [
      ["bad.png","reject",422],["bad.txt","",422],["nul.csv","reserved",400],["zero.csv","a\x00b",422],
      ["not-utf8.md",Buffer.from([255,254]),422],["oversized.txt","x".repeat(65537),413],
    ])await upload(name,data,status);
    await upload("noauth.txt","x",403,query,false);
    await upload("nosession.txt","x",422,"?turn_model_id="+mid);
    await upload("foreign.txt","x",409,"?turn_session_id=987654321");
    await upload("extra.txt","x",422,query+"&path=unknown");
    assert.deepEqual(fs.readdirSync(env.UPLOADS_DIR),[]);
    const one="本机合成，仅供当前测试 🌲",two="row,num\n1,3";
    const normal=await upload("ordinary.txt","not-authorized-for-model",200,"");
    const a=await upload("文档 甲.md",one,200,"?turn_session_id="+sid);
    const b=await upload("表.csv",two);
    const big=await upload("limit.tsv","A".repeat(65536));
    const big2=await upload("limit2.txt","B".repeat(65536));
    const fifth=await upload("fifth.markdown","fifth");
    const tiny=await upload("small.txt","z".repeat(4096),200,"?turn_session_id="+sid+"&turn_model_id="+small);
    const refs=[{kind:"ui-selection",label:"选择",value:"v-1"}];
    const body={content:"按所选文字概括",session_id:sid,mode:"agent",model_id:mid,refs,attachments:[a,b]};
    const reject=async (patch,status)=>{
      const changed={...body,...patch};
      const where=route(changed.session_id);
      const before=await api("GET",where+"/messages/page");
      const turns=await api("GET",where);
      const n=calls.length;
      await request("POST","/api/turns",changed,status);
      assert.deepEqual(await api("GET",where+"/messages/page"),before);
      assert.deepEqual(await api("GET",where),turns);
      assert.equal(calls.length,n);
      denials++;
    };
    await reject({attachments:[normal]},422);
    for(const forged of [{path:"../not-a-file.md"},{url:"/api/other"},{filename:"other"},
      {size:0},{file_id:"0".repeat(16)},{extra:"x"}])await reject({attachments:[{...a,...forged}]},422);
    await reject({session_id:peer},422);
    await reject({model_id:other},422);
    await reject({mode:"plan"},409);
    await reject({attachments:[a,a]},422);
    await reject({attachments:[a,b,big,big2,fifth]},413);
    await reject({attachments:[a,big,big2]},413);
    await reject({model_id:small,attachments:[tiny]},413);
    await reject({refs:[{kind:"session",value:String(sid),label:"甲"}]},409);
    assert.equal(calls.length,0);
    // 改动测试上传副本，不得把后改的磁盘数据当作选中上传原文。
    const x=path.join(env.UPLOADS_DIR,a.file_id,a.filename);
    assert.equal(path.dirname(path.dirname(fs.realpathSync.native(x))),env.UPLOADS_DIR);
    assert(fs.lstatSync(x).isFile()&&fs.statSync(x).nlink===1);
    fs.writeFileSync(x,"later-disk-content-must-never-be-read");
    let turn;
    await events(ctx.listenPort(),sid,auth,async({seen,tape})=>{
      turn=await api("POST","turns",body);
      await seen("session.completed");
      const incoming=tape.find(e=>e.event==="message.created").payload.msg;
      assert.equal(incoming.id,turn.user_message_id);
      assert.deepEqual(incoming.content,{text:body.content,model_id:mid,attachments:[a,b],refs});
      assert(!JSON.stringify(tape).includes(one));
      publicOnly(tape);
    });
    if(fault)throw fault;
    assert.equal(calls.length,1);
    assert.equal(calls[0].messages.length,2);
    const [reference,prompt]=calls[0].messages;
    assert.deepEqual(JSON.parse(reference.content).references,refs);
    assert(prompt.content.startsWith(body.content));
    assert.deepEqual(JSON.parse(prompt.content.split("\n").at(-1)),[
      {filename:a.filename,text:one},{filename:b.filename,text:two}]);
    const saved=await api("GET",route(sid)+"/messages");
    assert.equal(saved[0].id,turn.user_message_id);
    assert.deepEqual(saved[0].content.attachments,[a,b]);
    const outline=await api("GET",route(sid)+"/outline");
    assert.equal(outline.items[0].attachments[0].file_id,a.file_id);
    assert.equal(outline.items[0].attachments[0].filename,a.filename);
    assert.deepEqual((await api("GET",route(sid)+"/messages/page")).items,saved);
    assert.deepEqual((await api("GET",route(peer)+"/messages/page")).items,[]);
    publicOnly([outline,turn,saved,calls]);
    assert(!JSON.stringify(saved).includes(one));
    assert.equal(saved[1].content.text,"本地测试回复");
    await reject({},422);
    await events(ctx.listenPort(),sid,auth,async({seen})=>{
      await api("POST","turns",{session_id:sid,content:"后续问题",model_id:mid});
      await seen("session.completed");
    });
    assert.equal(calls.length,2);
    assert(!JSON.stringify(calls[1]).includes(one));
    let expired=false;
    if(process.argv.includes("--ttl")){
      const expire=await upload("expiry.txt","expiry-only");
      const start=performance.now();
      await require("node:timers/promises").setTimeout(180500);
      assert(performance.now()-start>=180000);
      await reject({attachments:[expire]},422);
      expired=true;
    }
    const full=await api("GET",route(sid)+"/messages");
    await stop();
    await launch("--writable");
    assert.deepEqual((await api("GET",route(sid)+"/messages/page")).items,full);
    await reject({attachments:[fifth]},422);
    await stop();
    delete env.CHATCODER_LOCAL_TEXT_UPLOAD_ROOT;
    await launch("--writable");
    assert.equal((await api("GET","health")).desktop_capabilities.text_uploads,false);
    await upload("disabled.txt","no",409);
    await reject({},409);
    assert.equal(calls.length,2);
    publicOnly([calls,full]);
    await stop();
    env.CHATCODER_LOCAL_TEXT_UPLOAD_ROOT=env.UPLOADS_DIR;
    refuse("--writable",{CHATCODER_LOCAL_CHAT_URL:"https://example.invalid/v1/chat/completions"},"仅接受显式本机");
    for(const mode of ["absent","mismatch","wrong-root"]){
      if(mode==="wrong-root")env.CHATCODER_LOCAL_TEXT_UPLOAD_ROOT=project;
      await launch("--writable",mode==="wrong-root"?"ok":mode);
      assert.equal((await api("GET","health")).desktop_capabilities.text_uploads,false);
      await upload("blocked.txt","no",409);
      await reject({},409);
      await stop();
    }
    assert.equal(calls.length,2);
    if(fault)throw fault;
    checks.documents={multipartRequests:files,uploadDenied,denials,modelCalls:calls.length,
      expired,noAbsoluteOrSecrets:true,logs:true,summary:true,hostDenials:4,
      noDiskReread:true,noReplay:true,refs:true,ws:true,persisted:true,invalidAfterReopen:true};
  }
  return {configure,serve,run};
};
