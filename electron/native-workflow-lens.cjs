'use strict';
// 这是只撤销的主进程入口。它没有选中会话、签发、恢复或批准动作。
function installWorkflowViewRevocation({ipcMain, captureMain, mainWindow, onRevoked}){
  const event='workflow-view:invalidate';
  const views=new WeakMap(), watched=new Set();
  let disposed=false;
  function watch(win){
    if(disposed||!win||win.isDestroyed())return;
    if(views.has(win))return;
    const wc=win.webContents;
    if(wc.isDestroyed())return;
    const state={generation:0n,retired:false};
    views.set(win,state);
    const rotate=()=>{if(!state.retired){++state.generation;onRevoked?.(win);}};
    state.rotate=rotate;
    const navigating=(e,_url,_oldSame,oldMain)=>{if((e?.isMainFrame??oldMain)===true)rotate();};
    const remove=()=>{
      if(state.retired)return;
      rotate();state.retired=true;
      wc.removeListener('did-start-navigation',navigating);
      wc.removeListener('will-navigate',navigating);
      wc.removeListener('will-redirect',navigating);
      wc.removeListener('render-process-gone',remove);
      wc.removeListener('destroyed',remove);
      win.removeListener('closed',remove);
      watched.delete(remove);
    };
    watched.add(remove);
    wc.on('did-start-navigation',navigating);
    wc.on('will-navigate',navigating);
    wc.on('will-redirect',navigating);
    wc.once('render-process-gone',remove);
    wc.once('destroyed',remove);
    win.once('closed',remove);
  }
  function invalidate(event,...args){
    // frame-only assertion: renderer cannot supply a scope, generation, token or any argument.
    if(disposed||args.length!==0)return;
    const win=mainWindow();
    if(!win||win.isDestroyed()||event.sender!==win.webContents)return;
    const current=captureMain(event);
    if(!current?.())return;
    const state=views.get(win);
    if(state&&!state.retired)state.rotate();
  }
  ipcMain.on(event,invalidate);
  return Object.freeze({
    watch,
    generationForHost(win){
      const state=views.get(win);
      return !disposed&&state&&!state.retired?state.generation:null;
    }, // never exposed to renderer
    dispose(){
      if(disposed)return;
      disposed=true;
      ipcMain.removeListener(event,invalidate);
      for(const remove of watched)remove();
    }
  });
}
module.exports={installWorkflowViewRevocation};
