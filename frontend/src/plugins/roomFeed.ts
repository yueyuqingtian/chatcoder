import { frames } from "../core-plugins/scheduler";
import { getCapabilitiesPort } from "../ports/hostPort";
import type { Round, Room, QueuedRound } from "../../../client/src/components/collaboration/model";
import { queueSnapshot } from "../../../client/src/components/collaboration/queueReceipt";

type Sink={
  snapshots(rows:Round[]):void;
  queue(items:QueuedRound[]):void;
  room(value:Room):void;
  error(message:string):void;
  refresh():void;
};

// plan-ui07-1 每次切换房间都撤销旧连接和待交付帧，结束、审批、停止必须立即可见。
export function roomFeed(id:number,project:number,sink:Sink){
  const batch=new Map<number,Round>();
  const key=Symbol("collaboration.snapshot");
  let socket:WebSocket|undefined;
  let cancel:(()=>void)|null=null;
  let disposed=false,attempt=0,timer=0,opened=false;
  const flush=()=>{
    cancel=null;
    if(!disposed && batch.size)sink.snapshots(Array.from(batch.values()));
    batch.clear();
  };
  function receive(raw:unknown){
    if(typeof raw!=="string")return;
    let frame:{event:string;payload?:unknown};
    try{frame=JSON.parse(raw);}catch{return;}
    if(!frame?.payload || typeof frame.payload!=="object")return;
    const data=frame.payload as Record<string,unknown>;
    if(data.room_id!=null && data.room_id!==id)return;
    switch(frame.event){
      case "round.snapshot":{
        const row=frame.payload as Round;
        if(!Number.isSafeInteger(row.id)||!Array.isArray(row.jobs)||typeof row.running!=="boolean")return;
        const before=batch.get(row.id);
        if(before && (!before.running || (before.rev??0)>(row.rev??0)))return;
        batch.set(row.id,row);
        const urgent=!row.running || row.stopping || !!row.pending || !!row.pending_list?.length;
        if(urgent){cancel?.();flush();}
        else if(!cancel){cancel=frames.enqueue(key,1,flush);if(!cancel)flush();}
        break;
      }
      case "room.updated":{
        const room=frame.payload as Room;
        if(room.id===id && room.project===project && Array.isArray(room.members))sink.room(room);
        break;
      }
      case "room.queue":{
        const items=data.items as QueuedRound[]|undefined;
        const directed=Array.isArray(items)&&items.every(item=>item&&typeof item.id==="string"&&typeof item.prompt==="string"&&
          Array.isArray(item.targets)&&item.targets.length>0&&item.targets.every(id=>typeof id==="string"&&/^[a-f0-9]{32}$/.test(id))&&
          ["parallel","relay","discuss","orchestrated"].includes(item.mode));
        if(items&&(directed||queueSnapshot(items)))sink.queue(items);
        break;
      }
      case "room.queue_error":
        sink.error(String(data.message||data.error||"排队消息自动发送失败，请检查后重试。"));
        sink.refresh();break;
      case "sync.response":if(data.reset_required)sink.refresh();break;
    }
  }
  function retry(){
    if(!disposed)timer=window.setTimeout(connect,Math.min(15000,500*2**Math.min(attempt++,5)));
  }
  async function connect(){
    if(disposed||typeof WebSocket==="undefined")return;
    try{
      const load=getCapabilitiesPort().backendPortLoader;
      const path="/ws/collaboration/"+id;
      let url:string;
      if(load){
        const port=await load();
        if(disposed||!Number.isInteger(port)||port<=0||port>65535)return;
        url="ws://127.0.0.1:"+port+path;
      }else if(location.protocol==="http:"||location.protocol==="https:"){
        url=(location.protocol==="https:"?"wss://":"ws://")+location.host+path;
      }else return;
      const ws=socket=new WebSocket(url);
      ws.onopen=()=>{
        if(disposed||ws!==socket)return;
        if(opened||attempt)sink.refresh();
        opened=true;attempt=0;
      };
      ws.onmessage=event=>{if(!disposed&&ws===socket)receive(event.data);};
      ws.onclose=()=>{if(!disposed&&ws===socket)retry();};
    }catch{retry();}
  }
  void connect();
  return ()=>{
    disposed=true;cancel?.();batch.clear();window.clearTimeout(timer);
    socket?.close();socket=undefined;
  };
}
