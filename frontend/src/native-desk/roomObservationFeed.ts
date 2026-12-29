import {getCapabilitiesPort} from "../ports/hostPort";
import {observationQuery,roomObservation,type RoomObservation} from "./roomEntryRestore";

type Sink={ready():void;changed():void;failed():void};

// 仅接受服务端给此实体代次的 ready。101、open、错误和其它房间消息都不能晋升。
export function watchRoomObservation(proof:RoomObservation,sink:Sink){
  let ws:WebSocket|undefined,closed=false,ready=false;
  let timer=window.setTimeout(fail,6500);
  function stop(){
    if(closed)return;
    closed=true;window.clearTimeout(timer);
    if(ws){ws.onmessage=ws.onclose=ws.onerror=null;ws.close();ws=undefined;}
  }
  function fail(){
    if(closed)return;
    stop();sink.failed();
  }
  async function connect(){
    try{
      const load=getCapabilitiesPort().backendPortLoader;
      const path="/ws/collaboration/"+proof.room+"?"+observationQuery(proof,true);
      let url:string;
      if(load){
        const port=await load();
        if(closed)return;
        if(!Number.isInteger(port)||port<=0||port>65535){fail();return;}
        url="ws://127.0.0.1:"+port+path;
      }else if(location.protocol==="http:"||location.protocol==="https:"){
        url=(location.protocol==="https:"?"wss://":"ws://")+location.host+path;
      }else{fail();return;}
      const connected=ws=new WebSocket(url);
      connected.onmessage=event=>{
        if(closed||ws!==connected||typeof event.data!=="string")return;
        let data:unknown;try{data=JSON.parse(event.data);}catch{return;}
        if(!data||typeof data!=="object"||!("event" in data)||!("payload" in data))return;
        const wire=roomObservation({room_observation:data.payload},proof.room,proof.project);
        if(!wire||wire.generation!==proof.generation||wire.epoch!==proof.epoch)return;
        if(!ready&&data.event==="room.observation.ready"){
          ready=true;window.clearTimeout(timer);sink.ready();
        }else if(ready&&data.event==="room.observation.changed")sink.changed();
      };
      connected.onclose=connected.onerror=fail;
    }catch{fail();}
  }
  void connect();
  return stop;
}
