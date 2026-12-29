import {computed,onBeforeUnmount,ref} from "vue";
import {attachmentCapability} from "../../native/profile";
import type {RoomsVM} from "../../native-desk/rooms";
import type {Room} from "../../../../client/src/components/collaboration/model";

// plan-ui06-1 协作文本通道不接受普通会话的上传票据，文件只展开为用户可见、可编辑的引用。
export function roomTextImport(vm:RoomsVM,room:()=>Room,quote:(text:string)=>void){
  const chooser=ref<HTMLInputElement>(),over=ref(false),reading=ref(false);
  const enabled=computed(()=>["ordinary","isolated-text"].includes(attachmentCapability(vm.s)));
  const available=computed(()=>enabled.value&&!room().archived&&!vm.busy.value&&!reading.value);
  let disposed=false;
  onBeforeUnmount(()=>{disposed=true;});
  async function add(files:File[]){
    const owner=room(),capability=attachmentCapability(vm.s);
    if(!files.length)return;
    if(!available.value){vm.s.notify("当前暂不能读取文本附件，草稿已保留。");return;}
    if(files.length>4||files.reduce((sum,file)=>sum+file.size,0)>131072){
      vm.s.notify("每次最多选择 4 个文件，合计不超过 128 KiB。");return;
    }
    if(files.some(f=>!/^.+\.(?:txt|md|markdown|csv|tsv)$/i.test(f.name)||f.size<1||f.size>65536)){
      vm.s.notify("协作引用只支持 1 B 至 64 KiB 的 UTF-8 文本文件（TXT、Markdown、CSV、TSV）。");return;
    }
    const before=vm.draft.value;
    reading.value=true;
    try{
      const decoder=new TextDecoder("utf-8",{fatal:true});
      const parts=await Promise.all(files.map(async file=>{
        const body=decoder.decode(await file.arrayBuffer()).replace(/\r\n?/g,"\n");
        if(!body.trim()||body.includes("\0"))throw Error();
        return file.name+"\n"+body;
      }));
      if(disposed||vm.active.value?.id!==owner.id||vm.active.value.project!==owner.project)return;
      if(capability!==attachmentCapability(vm.s)||vm.busy.value||before!==vm.draft.value||room().archived){
        vm.s.notify("草稿或工作区已变化，请重新选择文件。");return;
      }
      const text=parts.join("\n\n");
      if(text.length+text.split("\n").length*2+4+before.length>40000){
        vm.s.notify("文件正文插入后会超过 40,000 字，请改为摘录片段。");return;
      }
      quote(text);
    }catch{if(!disposed)vm.s.notify("未能读取有效的 UTF-8 文本，草稿已保留。");}
    finally{reading.value=false;}
  }
  function browse(){
    if(!available.value)return;
    chooser.value?.click();
  }
  function choose(){
    if(!chooser.value)return;
    const files=Array.from(chooser.value.files??[]);
    chooser.value.value="";
    void add(files);
  }
  function drag(e:DragEvent){
    if(!e.dataTransfer?.types.includes("Files"))return;
    e.preventDefault();e.stopPropagation();
    e.dataTransfer.dropEffect=available.value?"copy":"none";
    over.value=available.value;
  }
  function leave(e:DragEvent){
    if(e.relatedTarget instanceof Node&&(e.currentTarget as HTMLElement).contains(e.relatedTarget))return;
    over.value=false;
  }
  function drop(e:DragEvent){
    over.value=false;
    if(!e.dataTransfer?.types.includes("Files"))return;
    e.preventDefault();e.stopPropagation();
    void add(Array.from(e.dataTransfer.files));
  }
  function paste(e:ClipboardEvent){
    if(!e.clipboardData?.files.length)return;
    e.preventDefault();e.stopPropagation();
    void add(Array.from(e.clipboardData.files));
  }
  return {chooser,over,reading,available,browse,choose,drag,leave,drop,paste};
}
