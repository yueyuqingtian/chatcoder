import type { PetPref } from "../../../client/src/pet/petApi";

/** 主进程是唯一真相。慢写期间合并连续拖动，同一时刻最多 1 个 IPC 和 1 份待写差量。
 * 主进程广播先于 invoke 返回也不能覆盖之后输入的内容。*/
export class PreferenceQueue<T extends object=PetPref>{
  #base:T|null=null;
  #current?:Partial<T>;
  #next?:Partial<T>;
  #task?:Promise<void>;
  #version=0;
  #broadcast=0;
  constructor(private publish:(value:T|null,error?:unknown)=>void){}
  get revision(){return this.#version;}
  sync(value:T){
    this.#version++;
    this.#broadcast++;
    this.#base=value;
    this.#emit();
  }
  #emit(error?:unknown){
    this.publish(this.#base?{...this.#base,...this.#current,...this.#next}:null,error);
  }
  async enqueue(input:Partial<T>,persist:(value:Partial<T>)=>Promise<T>){
    this.#version++;
    this.#next={...this.#next,...input};
    this.#emit();
    if(!this.#task)this.#task=this.#drain(persist);
    await this.#task;
  }
  async #drain(persist:(value:Partial<T>)=>Promise<T>){
    await Promise.resolve();
    try{
      while(this.#next){
        const patch=this.#current=this.#next;
        this.#next=undefined;
        const started=this.#broadcast;
        let failure:unknown;
        try{
          const value=await persist(patch);
          if(this.#broadcast===started)this.#base=value;
          this.#version++;
        }catch(error){
          failure=error;
        }
        this.#current=undefined;
        this.#emit(failure);
      }
    }finally{this.#task=undefined;}
  }
}

/** 图库 UI 只显示原生清单已使用的 HTTPS 静态来源，不渲染本地路径或任意 URL。 */
export function petMedia(src:string){
  try{
    const url=new URL(src);
    if(url.origin!=="https://assets.petdex.dev"||url.username||url.password)return "";
    return url.pathname.startsWith("/pets/") ? url.href : "";
  }catch{return "";}
}
export function petSize(bytes:number){
  if(!bytes||!Number.isFinite(bytes)||bytes<0)return "";
  return bytes<1048576?Math.round(bytes/1024)+" KB":(bytes/1048576).toFixed(1)+" MB";
}
export function sheetCrop(width:number,height:number){
  // 官方 8×9 与 8×11 两种整图，以实际网格高度选首帧。
  return width===1536&&height===2288?"inset(0 87.5% 90.90909% 0)":"inset(0 87.5% 88.88889% 0)";
}
