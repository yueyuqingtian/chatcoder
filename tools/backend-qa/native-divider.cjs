"use strict";
// 仅供 native-window.cjs 对本次自建的离线隐窗注入固定 Input 手势，不开放任何调试端口。
const assert=require("node:assert/strict");
const {setTimeout:pause}=require("node:timers/promises");
const {app,BrowserWindow}=require("electron");
const fs=require("node:fs"),os=require("node:os"),path=require("node:path");

function assertOwn(win){
  assert(!app.isPackaged&&!win.isVisible());
  const all=BrowserWindow.getAllWindows();
  assert(all.length===1&&all[0]===win);
  assert.equal(win.webContents.getURL(),"chatcoder-ui://workspace/index.html");
  assert.equal(win.webContents.getType(),"window");
  assert(!app.commandLine.hasSwitch("remote-debugging-port")&&!app.commandLine.hasSwitch("remote-debugging-pipe"));
  const temp=fs.realpathSync(os.tmpdir());
  assert(/^native-window-[a-zA-Z0-9]{6}$/.test(path.basename(temp))&&fs.realpathSync(process.cwd())===temp);
  assert.equal(fs.realpathSync(app.getPath("userData")),path.join(temp,"cc-userData"));
}
const measure='('+function(){
  const pane=side=>document.querySelector(".app-pane-"+side);
  const grip=side=>document.querySelector(".resize-handle-"+side);
  const note=document.querySelector(".native-chat .native-composer textarea");
  note.focus();note.value="核对草稿选择";note.dispatchEvent(new Event("input",{bubbles:true}));
  const runs=[];
  let live=null;
  const tick=t=>{
    if(!live)return;
    live.frames.push(t);live.values.push(live.element.style.width);
    live.raf=requestAnimationFrame(tick);
  };
  window.addEventListener("pointermove",e=>{if(live&&e.isTrusted)live.moves++;},true);
  window.addEventListener("chatcoder:panel-drag-start",()=>{
    live={moves:0,values:[],frames:[],element:pane(window.side),raf:requestAnimationFrame(tick)};
  });
  window.addEventListener("chatcoder:panel-drag-end",()=>{
    if(!live)return;
    const {moves,frames,values,raf}=live;
    cancelAnimationFrame(raf);runs.push({moves,frames,values});live=null;
  });
  window.probePoint=(side,cancel)=>{
    window.side=side;
    if(cancel){note.focus();note.setSelectionRange(0,1);}else grip(side).focus();
    const el=grip(side),box=el.getBoundingClientRect(),x=Math.floor(box.x+box.width/2),y=Math.floor(box.y+box.height/2);
    return {x,y,hit:el.contains(document.elementFromPoint(x,y)),width:pane(side).getBoundingClientRect().width};
  };
  window.probeWidth=()=>Math.round(pane(window.side).getBoundingClientRect().width);
  window.probeEnd=()=>{
    const el=document.activeElement;
    return {...runs.at(-1),end:window.probeWidth(),focus:el===grip(window.side),editor:el===note,
      selection:[note.selectionStart,note.selectionEnd],text:note.value,
      clean:!document.querySelector(".panel-drag-shield,body.panel-dragging")};
  };
  return {width:window.innerWidth,height:window.innerHeight};
}.toString()+')()';

async function drag(win){
  assertOwn(win);
  const wc=win.webContents;
  const ui=code=>wc.executeJavaScript(code);
  const controller=wc.debugger;
  assert(!controller.isAttached());
  await ui("document.querySelector('.wc-slot-panel button').click()");
  await pause(730);
  const area=await ui(measure);
  const runs=[];
  controller.attach("1.3");
  try{
    for(const cancel of [false,true])for(const side of ["left","right"]){
      assertOwn(win);
      const direction=side==="left"?1:-1;
      const at=await ui("window.probePoint("+JSON.stringify(side)+","+cancel+")");
      assert(at.hit&&at.x>0&&at.y>0&&at.x<area.width&&at.y<area.height,side+" 未命中分隔条");
      const mouse=(type,x)=>controller.sendCommand("Input.dispatchMouseEvent",{
        type,x,y:at.y,button:"left",buttons:type==="mouseReleased"?0:1,clickCount:type==="mouseMoved"?0:1,
      });
      console.log("divider begin",side,cancel,at);
      const bounded=(p,where)=>Promise.race([p,pause(3400).then(()=>{throw Error(side+" "+where+" timed out");})]);
      await bounded(mouse("mousePressed",at.x),"press");
      assert(await ui("document.body.classList.contains('panel-dragging')"),"未进入拖动");
      const total=cancel?20:96;
      const step=cancel?-2:1;
      const events=[];
      for(let n=1;n<=total;n++){
        await pause(16);
        events.push(mouse("mouseMoved",at.x+direction*n*step));
      }
      await bounded(Promise.all(events),"moves");
      console.log("divider moved",side,cancel);
      await pause(45);
      const dragged=await ui("window.probeWidth()");
      assert.equal(dragged,Math.round(at.width)+total*step,side+" 终点");
      if(cancel){
        for(const type of ["keyDown","keyUp"])await controller.sendCommand("Input.dispatchKeyEvent",{
          type,key:"Escape",code:"Escape",windowsVirtualKeyCode:27,nativeVirtualKeyCode:27});
      }
      await bounded(mouse("mouseReleased",at.x+direction*total*step),"release");
      await pause(340);
      const result=await ui("window.probeEnd()");
      const times=result.frames.slice(1).map((n,i)=>n-result.frames[i]).sort((x,y)=>x-y);
      const positions=new Set(result.values).size;
      const sample={side,cancel,steps:total,from:at.width,dragged,end:result.end,moves:result.moves,positions,
        frames:times.length,p95:+times[Math.ceil(.95*times.length)-1].toFixed(2),
        max:+times.at(-1).toFixed(2),over50:times.filter(t=>t>50.001).length,raw:times};
      runs.push(sample);
      console.log("divider result",JSON.stringify({...sample,raw:undefined,clean:result.clean,text:result.text,
        focus:result.focus,editor:result.editor,selection:result.selection}));
      assert(result.clean&&result.text==="核对草稿选择"&&result.moves>=total-2&&positions>=6);
      assert.equal(result.end,cancel?Math.round(at.width):dragged);
      if(cancel){assert(result.editor);assert.deepEqual(result.selection,[0,1]);}
      else assert(result.focus);
    }
  }finally{if(controller.isAttached())controller.detach();}
  return {input:"Electron hidden fixed in-process gestures",area,runs};
}
module.exports={drag};
