import type {Entry,Manager} from "./manager";

type Batch={name:string;entries:readonly Entry[]};
/** plan-b2w：必需入口原子启动；已审、相互独立的可选能力分批提交，不能回滚相邻入口。
 * 不用于安装外部代码。关联槽（如设置与目录）在同一事务回退，避免只出现半个可用界面。 */
export async function bootProfile(manager:Manager,required:readonly Entry[],optional:readonly Batch[],active:()=>boolean){
  await manager.start(required);
  const failed:string[]=[];
  for(const {name,entries} of optional){
    if(!active())break;
    try{await manager.start(entries);}
    catch{if(active())failed.push(name);}
  }
  return failed;
}
