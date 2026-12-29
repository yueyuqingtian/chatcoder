//! plan-mid1-1 用同一份会话归属和真实子进程回执服务工具、综合卡片。不能按全局序号查停其他会话的进程。
use crate::{
    App, agent_tools::ToolContext, agent_tools_fs::{ToolOutcome,pick_str,resolve_path},
    session_life::{EntityKey,Phase,SessionLife},store::*,
};
use std::{collections::HashMap,path::{Path,PathBuf},process::Stdio,sync::{Arc,LazyLock,Mutex},time::Duration};
use tokio::{io::{AsyncRead,AsyncReadExt},process::Command,sync::{oneshot,watch}};

type Exit=Option<(bool,Option<i32>)>;
type Receipt=watch::Receiver<Exit>;
struct Job {
    sid:i64,
    life:Arc<SessionLife>,
    root:PathBuf,
    info:V,
    stop:Option<oneshot::Sender<()>>,
    done:Receipt,
}
static JOBS:LazyLock<Mutex<HashMap<String,Job>>>=LazyLock::new(Default::default);

impl Job {
    fn owns(&self,sid:i64,life:&Arc<SessionLife>,root:&Path)->bool{
        self.sid==sid && Arc::ptr_eq(&self.life,life) && self.root==root
    }
}
fn missing()->Fault{fail(404,"未找到当前会话的后台任务")}
pub(crate) fn list(sid:i64,life:&Arc<SessionLife>,root:&Path,active:bool,filter:&str)->Vec<V>{
    let jobs=JOBS.lock().unwrap();
    let now=chrono::Utc::now().timestamp();
    let mut out=jobs.iter().filter(|(id,job)|job.owns(sid,life,root)&&(!active||job.done.borrow().is_none())&&
        (filter.is_empty()||filter==id.as_str())).map(|(_,job)|{
        let mut row=job.info.clone();
        row["elapsed"]=json!((now-row["started_at"].as_i64().unwrap_or(now)).max(0));
        row
    }).collect::<Vec<_>>();
    out.sort_by_key(|v|v["started_at"].as_i64());
    out
}
pub(crate) fn request_stop(sid:i64,life:&Arc<SessionLife>,root:&Path,id:&str)->Result<Receipt>{
    let mut jobs=JOBS.lock().unwrap();
    let job=jobs.get_mut(id).filter(|j|j.owns(sid,life,root)&&j.done.borrow().is_none()).ok_or_else(missing)?;
    job.stop.take().ok_or_else(||fail(409,"正在停止后台任务"))?.send(()).map_err(|_|missing())?;
    Ok(job.done.clone())
}
pub(crate) async fn receipt(mut done:Receipt)->Result{
    let (stopped,code)=tokio::time::timeout(Duration::from_secs(8),done.wait_for(|v|v.is_some())).await
        .map_err(|_|fail(503,"未收到后台任务退出确认，请刷新"))?.map_err(|_|missing())?.ok_or_else(missing)?;
    Ok(json!({"ok":true,"stopped":stopped,"returncode":code}))
}

pub(super) async fn control(app:&App,sid:i64,root:&Path,args:&V,kill:bool)->ToolOutcome{
    let Some(life)=app.db.session_book().get(EntityKey::Session(sid)) else{return ToolOutcome::err("当前会话不可用")};
    let id=pick_str(args,&["shell_id"]).unwrap_or("");
    if !kill {
        let Some(rows)=life.with_live(||list(sid,&life,root,false,id)) else{return ToolOutcome::err("当前会话已失效")};
        return ToolOutcome::ok(json!(rows).to_string(),json!({"jobs":rows}));
    }
    let Some(Ok(done))=life.with_live(||request_stop(sid,&life,root,id)) else{return ToolOutcome::err("当前会话没有该运行中任务")};
    match receipt(done).await{
        Ok(v) if v["stopped"]==true=>ToolOutcome::ok("后台任务已停止",json!({"shell_id":id,"killed":true})),
        _=>ToolOutcome::err("后台任务未确认停止"),
    }
}

async fn pump(mut reader:impl AsyncRead+Unpin,id:String){
    let mut buf=[0u8;4096];
    let mut tail=Vec::new();
    while let Ok(n)=reader.read(&mut buf).await{
        if n==0{break;}
        tail.extend_from_slice(&buf[..n]);
        let valid=match std::str::from_utf8(&tail){
            Err(e) if e.error_len().is_none()=>e.valid_up_to(),
            _=>tail.len()
        };
        let mut jobs=JOBS.lock().unwrap();
        if let Some(job)=jobs.get_mut(&id){
            let mut output=job.info["output"].as_str().unwrap_or("").to_owned();
            output.push_str(&String::from_utf8_lossy(&tail[..valid]));
            let mut start=output.len().saturating_sub(32*1024);
            while !output.is_char_boundary(start){start+=1;}
            job.info["output"]=json!(&output[start..]);
        }
        tail.drain(..valid);
    }
}

pub(crate) async fn start(app:&App,ctx:&ToolContext,args:&V)->ToolOutcome{
    let (sid,tid)=(ctx.sid,ctx.tid);
    let Some(command)=pick_str(args,&["command","cmd"]).filter(|c|!c.trim().is_empty()) else{return ToolOutcome::err("后台命令不能为空")};
    let Some(life)=app.db.session_book().get(EntityKey::Session(sid)) else{return ToolOutcome::err("会话已失效")};
    let cwd=match pick_str(args,&["cwd","workdir"]){
        Some(raw)=>match resolve_path(&ctx.workspace,raw){
            Ok(p) if !p.outside_workspace&&p.path.is_dir()=>p.path,
            _=>return ToolOutcome::err("后台命令工作目录必须在当前工作区内"),
        },
        None=>ctx.workspace.clone(),
    };
    let Ok(key)=crate::room_live::key() else{return ToolOutcome::err("无法登记后台任务")};
    let id=format!("bg_{key}");
    let mut cmd=if cfg!(windows){
        let Some(root)=std::env::var_os("SystemRoot") else{return ToolOutcome::err("无法定位系统命令解释器")};
        let mut c=Command::new(PathBuf::from(root).join(r"System32\WindowsPowerShell\v1.0\powershell.exe"));
        c.args(["-NoProfile","-NonInteractive","-Command",command]);
        #[cfg(windows)]
        c.creation_flags(0x0800_0000);
        c
    }else{
        let mut c=Command::new("sh");c.args(["-c",command]);c
    };
    cmd.current_dir(&cwd).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped()).kill_on_drop(true);
    let (tx,rx)=oneshot::channel();
    let (closed,done)=watch::channel(None);
    let mut phase=life.subscribe();
    let Some(started)=life.with_live(||{
        let mut jobs=JOBS.lock().unwrap();
        jobs.retain(|_,j|j.life.phase()!=Phase::Retired);
        if jobs.values().filter(|j|j.sid==sid&&j.done.borrow().is_none()).count()>=32{return Err("当前会话后台任务过多");}
        if jobs.len()>=256{jobs.retain(|_,j|j.done.borrow().is_none());}
        if jobs.len()>=256{return Err("后台任务过多");}
        let info=json!({"kind":"terminal","session_id":sid,"turn_id":tid,"command":command,"cwd":cwd,
            "shell_id":id,"pid":null,"started_at":chrono::Utc::now().timestamp(),"done":false,"output":""});
        jobs.insert(id.clone(),Job{sid,life:life.clone(),root:ctx.workspace.clone(),info,stop:Some(tx),done});
        // plan-mid1-1 先占用会话额度，启动系统进程期间不阻塞其他会话的输出与停止操作。
        drop(jobs);
        match cmd.spawn(){
            Ok(child)=>{
                if let Some(j)=JOBS.lock().unwrap().get_mut(&id){j.info["pid"]=json!(child.id());}
                Ok(child)
            },
            Err(_)=>{
                JOBS.lock().unwrap().remove(&id);
                Err("后台命令启动失败")
            }
        }
    }) else{return ToolOutcome::err("会话已失效")};
    let mut child=match started{Ok(c)=>c,Err(e)=>return ToolOutcome::err(e)};
    let pid=child.id();
    let key=id.clone();
    let hub=app.hub.clone();
    hub.publish(sid,"bg.started",json!({"session_id":sid,"shell_id":id,"turn_id":tid}));
    tokio::spawn(async move{
        let stdout=tokio::spawn(pump(child.stdout.take().unwrap(),key.clone()));
        let stderr=tokio::spawn(pump(child.stderr.take().unwrap(),key.clone()));
        let stop=tokio::select!{
            _=child.wait()=>false,
            _=rx=>true,
            _=phase.wait_for(|v|*v==Phase::Retired)=>true,
        };
        let mut requested=false;
        if stop&&matches!(child.try_wait(),Ok(None)){
            #[cfg(windows)]
            if let (Some(pid),Some(root))=(pid,std::env::var_os("SystemRoot")){
                let mut kill=Command::new(PathBuf::from(root).join(r"System32\taskkill.exe"));
                kill.args(["/PID",&pid.to_string(),"/T","/F"]).creation_flags(0x0800_0000);
                kill.kill_on_drop(true);
                requested=matches!(tokio::time::timeout(Duration::from_secs(4),kill.status()).await,Ok(Ok(s)) if s.success());
            }
            if !requested{requested=child.start_kill().is_ok();}
        }
        let status=child.wait().await;
        let _=tokio::time::timeout(Duration::from_millis(400),async{
            while !stdout.is_finished()||!stderr.is_finished(){tokio::time::sleep(Duration::from_millis(10)).await;}
        }).await;
        stdout.abort();stderr.abort();
        let code=status.as_ref().ok().and_then(|s|s.code());
        if let Some(j)=JOBS.lock().unwrap().get_mut(&key){
            j.info["done"]=json!(true);j.info["exit_code"]=json!(code);
            if status.is_err(){j.info["error"]=json!("无法确认后台任务退出状态");}
        }
        closed.send_replace(Some((requested&&status.is_ok(),code)));
        if life.phase()==Phase::Live{hub.publish(sid,"bg.exited",json!({"session_id":sid,"shell_id":key,"turn_id":tid}));}
    });
    ToolOutcome::ok(format!("后台任务已启动，编号 {id}"),json!({"shell_id":id,"pid":pid,"background":true}))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::session_life::SessionBook;

    #[tokio::test]
    async fn stop_is_bound_to_session_incarnation_workspace_and_real_exit(){
        let key=EntityKey::Session(501);
        let book=SessionBook::with_test_entities([key]);
        let life=book.get(key).unwrap();
        let other=SessionBook::with_test_entities([key]).get(key).unwrap();
        let root=Path::new("fixture");
        let (tx,rx)=oneshot::channel();
        let (closed,done)=watch::channel(None);
        let id="bg_owner_fixture";
        JOBS.lock().unwrap().insert(id.into(),Job{
            sid:501,life:life.clone(),root:root.into(),info:json!({"shell_id":id}),stop:Some(tx),done
        });
        assert!(list(502,&life,root,true,id).is_empty());
        assert!(request_stop(501,&other,root,id).is_err());
        assert!(request_stop(501,&life,Path::new("elsewhere"),id).is_err());
        let pending=request_stop(501,&life,root,id).unwrap();
        rx.await.unwrap();
        assert!(request_stop(501,&life,root,id).is_err());
        assert!(pending.borrow().is_none());
        closed.send_replace(Some((false,Some(0))));
        let answer=receipt(pending).await.unwrap();
        assert_eq!(answer["stopped"],false);
        assert!(list(501,&life,root,true,id).is_empty());
        JOBS.lock().unwrap().remove(id);
    }
}
