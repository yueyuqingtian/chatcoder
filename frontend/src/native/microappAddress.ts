// 微应用与主工作台分仓。UID 归属仍由主窗口管理；此处仅展示已被主进程绑定的 app:// 页面。
export function address(q:URLSearchParams){
  const app=q.get("appId"),version=q.get("version"),entry=q.get("entry")||"app/index.html";
  if(!app||!version||![app,version].every(x=>/^[a-zA-Z0-9_-][a-zA-Z0-9_.+-]{0,179}$/.test(x)))return;
  const file=entry.split(/[?#]/,1)[0];
  if(file.split("/").some(part=>!part||part==="."||part===".."||/[:\\%]/.test(part)))return;
  const base="app://microapp/"+app+"/"+version+"/"+entry;
  const uid=q.get("uid");
  return uid?base+(base.includes("?")?"&":"?")+"uid="+encodeURIComponent(uid):base;
}
