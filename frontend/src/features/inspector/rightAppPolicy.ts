/** 仅显示宿主清单内的应用；网页/用户输入的 URL 不能成为宿主启动目标。 */
export type RightApp={appId:string;name:string;version:string;external:boolean;valid:boolean};
type Status={id:string;name:string;version:string;valid:boolean;state:string;url:string;port:number|null};
type Relay={isListed:()=>boolean;allowed:()=>boolean;status:()=>Promise<Status|undefined>;confirm:(name:string)=>Promise<boolean>;
  start:()=>Promise<boolean>;open:(url:string,name:string,version:string)=>Promise<unknown>};
export function localAppUrl(status:Status){
  if(!status.valid||status.state!=="running")return;
  try{const u=new URL(status.url);if(u.protocol!=="http:"||!["localhost","127.0.0.1","[::1]"].includes(u.hostname)||u.username||u.password||
    !Number.isInteger(status.port)||status.port==null||status.port<1||status.port>65535||Number(u.port||80)!==status.port)return;
    return u.href;
  }catch{return;}
}
export async function activateRightApp(expected:RightApp,port:Relay):Promise<"requested"|"cancelled"|"unavailable"|"window_failed">{
  const live=()=>expected.external&&expected.valid&&port.isListed()&&port.allowed();
  const verify=(v:Status|undefined)=>v?.valid&&v.id===expected.appId&&v.version===expected.version?v:undefined;
  if(!live())return "unavailable";
  let item=verify(await port.status());if(!item||!live())return "unavailable";
  const startable=(state:string)=>["stopped","exited","failed"].includes(state);
  if(item.state!=="running"){
    if(!startable(item.state))return "unavailable";
    if(!(await port.confirm(item.name||item.id))||!live())return "cancelled";
    item=verify(await port.status());if(!item||!live())return "unavailable";
    if(item.state!=="running"){if(!startable(item.state)||!(await port.start())||!live())return "unavailable";item=verify(await port.status());}
  }
  const url=item&&localAppUrl(item);if(!item||!url||!live())return "unavailable";
  const requested=await port.open(url,item.name||item.id,item.version);return requested===false?"window_failed":"requested";
}
