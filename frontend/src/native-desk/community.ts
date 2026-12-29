import {api} from "../../../client/src/api/client";
import {CommunityDesk,type CommunityHost} from "../core/community";
import {getShellPort} from "../ports/hostPort";
let desk:CommunityDesk|undefined;
export function communityDesk(){
  if(desk)return desk;
  const shell=getShellPort();
  const host:CommunityHost={
    async readRepo(){return {community_repo:(await api.getGlobalSettings()).community_repo};},
    async saveRepo(value){return {community_repo:(await api.setGlobalSettings({community_repo:value})).community_repo};},
    async root(){return (await api.listMicroApps()).root;},
    blocks:()=>api.getCommunityBlocklist(),
    unblock:(kind,values)=>api.updateCommunityBlocklist(kind==="users"?{users:values}:{apps:values}),
    reveal:shell.canOpenPath?path=>shell.openPath(path):undefined,
    copy:navigator.clipboard?.writeText?path=>navigator.clipboard.writeText(path):undefined,
    visit:shell.canOpenExternal?path=>shell.openExternal("https://github.com/"+path):undefined,
  };
  return desk=new CommunityDesk(host);
}
