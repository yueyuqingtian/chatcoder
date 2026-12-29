import {useState} from "react";
import {Dialog} from "../ui/Dialog";

type Affected={path:string;deleted?:boolean;allow_empty?:boolean};

/** 危险操作保留在可信宿主。只接收需核对的路径，不向弹窗传入文本、预览标识或写入凭据。 */
export function BatchReview({items,busy,destination,cancel,confirm}:{
  items:Affected[];busy:boolean;destination:string;cancel():void;confirm():void;
}){
  const [page,setPage]=useState(0);
  const [accepted,setAccepted]=useState(false);
  const deletions=items.filter(f=>f.deleted);
  const cleared=items.filter(f=>f.allow_empty);
  const writes=items.filter(f=>!f.deleted&&!f.allow_empty);
  const sorted=[...deletions,...cleared,...writes];
  const count=deletions.length+cleared.length;
  const size=20;
  const last=Math.ceil(items.length/size)-1;
  return <Dialog open title="提交合并" width={540} onClose={busy?()=>{}:cancel}
    footer={<>
      <button type="button" className="btn btn-secondary btn-sm" onClick={cancel} disabled={busy}>取消</button>
      <button type="button" className={"btn btn-sm "+(count?"btn-danger":"btn-primary")}
        onClick={confirm} disabled={busy||!!count&&!accepted}>{busy?"合并中…":"提交"}</button>
    </>}>
    <p>将写入{destination}并创建一次提交。共 {items.length} 项，含 {deletions.length} 个删除项、{cleared.length} 个手工清空项。</p>
    <div role="region" aria-label="提交前核对路径" tabIndex={0} key={page}
      style={{maxHeight:"min(30vh,18em)",overflow:"auto",marginBlock:"var(--sp-2)"}}>
      {sorted.slice(page*size,(page+1)*size).map(f=>
        <div key={f.path} style={{display:"flex",gap:"var(--sp-2)",paddingBlock:"var(--sp-1)"}}>
          <strong style={{flexShrink:0}}>{f.deleted?"删除":f.allow_empty?"清空":"写入"}</strong>
          <bdi style={{whiteSpace:"pre-wrap",overflowWrap:"anywhere"}}>{f.path}</bdi>
        </div>
      )}
    </div>
    {last>0&&<nav aria-label="核对路径翻页" style={{display:"flex",alignItems:"center",gap:"var(--sp-2)"}}>
      <button className="btn btn-ghost btn-sm" disabled={page===0} onClick={()=>setPage(p=>p-1)}>上一页</button>
      <span role="status">{page+1} / {last+1}</span>
      <button className="btn btn-ghost btn-sm" disabled={page===last} onClick={()=>setPage(p=>p+1)}>下一页</button>
    </nav>}
    {count>0&&<label style={{display:"flex",alignItems:"baseline",gap:"var(--sp-2)",marginTop:"var(--sp-2)"}}>
      <input type="checkbox" disabled={busy} checked={accepted}
        onChange={event=>setAccepted(event.currentTarget.checked)}/>
      我已核对并同意以上删除或清空操作
    </label>}
  </Dialog>;
}
