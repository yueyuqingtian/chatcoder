//! User-chosen entry to the existing native local-text sender. Never consumes an observation receipt.
use crate::{App, input::Input, prefix::list, session_life::{EntityKey, Phase, SessionBook, SessionLife}, store::*};
use std::sync::Arc;

const PROJECT:&str="workbench_project_id";
const GENERATION:&str="workbench_generation";

pub(super) fn requested(i:&Input)->bool { i.query.contains_key(PROJECT)||i.query.contains_key(GENERATION) }

fn invalidated()->Fault { fail(409,"协作房间已变化，请重新核对普通工作台") }

fn project(i:&Input)->Result<i64> {
    i.bounds(PROJECT,1,crate::sessions::MAX_UI_ID)?.ok_or_else(||fail(422,"缺少普通工作台项目"))
}

fn exclusively_scoped(i:&Input)->bool {
    !["restore_project_id","generation_receipt","open_project_id","open_generation","open_epoch"].iter().any(|s|i.query.contains_key(*s))
}

pub(crate) struct Binding { room:i64, project:i64, book:SessionBook, life:Arc<SessionLife> }

impl Binding {
    fn generation(&self)->Option<&str> { self.life.observation_generation() }

    pub(crate) fn verify(&self,c:&Connection)->Result<()> {
        self.still_live()?;
        let value=super::room(c,self.room)?;
        if value["project"].as_i64()!=Some(self.project)||value["archived"]!=false||
            !c.query_row("SELECT EXISTS(SELECT 1 FROM projects WHERE id=? AND archived=0)",[self.project],|r|r.get::<_,bool>(0))? {
            return Err(fail(404,"当前项目的协作房间已不可用"));
        }
        let members=list(&value["members"]);
        if value["contract_version"]==2||members.len()!=1||members[0]["agent"]!="chatcoder"||
            ["account_id","credential_id","resume_context"].iter().any(|k|!members[0][*k].is_null()) {
            return Err(fail(409,"此入口仅支持已配置的单一 ChatCoder 本机纯文本成员"));
        }
        self.still_live()
    }

    fn still_live(&self)->Result<()> {
        if self.life.phase()!=Phase::Live||
          !self.book.get(EntityKey::Room(self.room)).is_some_and(|l|Arc::ptr_eq(&l,&self.life)){
            return Err(invalidated());
        }
        Ok(())
    }
}

fn capture(app:&App,room:i64,project:i64)->Result<Binding>{
    if !app.isolated||!app.db.writable()||!app.engine.wire.active()||app.supervisor.is_closing(){
        return Err(fail(403,"当前桌面运行环境没有可核对的本机普通工作台"));
    }
    let book=app.db.session_book();
    let life=book.get(EntityKey::Room(room)).ok_or_else(||fail(404,"找不到普通工作台的房间实体"))?;
    let b=Binding{room,project,book,life};
    b.still_live()?;
    Ok(b)
}

pub(super) async fn route(app:&App,i:Input)->Result {
    if !exclusively_scoped(&i){ return Err(fail(422,"普通入口与观察回执不能混用")); }
    if i.route==super::HISTORY_ROUTE&&i.method=="GET"&&!i.query.contains_key(GENERATION) {
        let id=i.id("room_id")?;let project=project(&i)?;
        let _gate=app.rooms.guard(id).await;
        let bound=capture(app,id,project)?;
        if app.rooms.get(id).is_some()||!app.rooms.list(id).is_empty(){
            return Err(fail(409,"该房间仍有执行或队列，当前入口只读"));
        }
        let generation=bound.generation().ok_or_else(invalidated)?.to_owned();
        let epoch=app.db.write_epoch();
        let wire=app.engine.wire.clone();
        let bound=app.db.run(false,move |c|{
            bound.verify(c)?;
            crate::room_runtime::probe_workbench(c,&wire,id)?;
            Ok(bound)
        }).await?;
        bound.still_live()?;
        if epoch!=app.db.write_epoch()||app.supervisor.is_closing(){return Err(invalidated());}
        // Not account data, approval, worker attachment, or a new authorization token.
        return Ok(json!({"room_workbench":{"room_id":id,"project_id":project,"generation":generation,"archived":false,"lane":"local_text"}}));
    }
    if i.route=="/api/collaboration/rooms/{room_id}/send"&&i.method=="POST" {
        let _=project(&i)?;
        if !i.query.contains_key(GENERATION){return Err(fail(422,"缺少本次普通协作房间代次"));}
        return crate::room_runtime::handle(app,i).await;
    }
    Err(fail(422,"该普通工作台入口仅支持核对和手动纯文本发送"))
}

// Called under the stock room gate; the writer repeats identity and scope validation before any write.
pub(crate) fn for_send(app:&App,i:&Input,room:i64)->Result<Option<Binding>> {
    if !requested(i){return Ok(None);}
    let strict=i.body.as_object().is_some_and(|b|b.len()==3&&b.contains_key("prompt")&&
        b.get("mode").is_some_and(|v|v=="parallel")&&b.get("targets").is_some_and(|v|v==&json!(["chatcoder"])));
    if !exclusively_scoped(i)||i.route!="/api/collaboration/rooms/{room_id}/send"||i.method!="POST"||!strict {
        return Err(fail(422,"此入口只接受手动指定 ChatCoder 的纯文本消息"));
    }
    let bound=capture(app,room,project(i)?)?;
    let generation=bound.generation().ok_or_else(invalidated)?;
    if i.query.get(GENERATION).map(String::as_str)!=Some(generation){return Err(invalidated());}
    // No queue/item/approve path for this newly bound entry.
    if app.rooms.get(room).is_some()||!app.rooms.list(room).is_empty(){
        return Err(fail(409,"该房间仍有执行或队列，请等候后重新发送"));
    }
    Ok(Some(bound))
}
