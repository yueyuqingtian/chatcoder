//! plan-core4-1228：额度刷新、登录和协作任务不能争用同一批许可。同账号共用进行中的结果，失败也限频。
use super::*;
use crate::collab::account_snapshot;
use std::sync::LazyLock;
use tokio::{sync::OnceCell,task::JoinSet};

const CAP:usize=4;
const DEBOUNCE:Duration=Duration::from_secs(3);
static QUOTA_SEMAPHORE:Semaphore=Semaphore::const_new(CAP);
type Key=(usize,String,i64);
type Outcome=std::result::Result<i64,(u16,String)>;
type Cell=Arc<OnceCell<(Instant,Outcome)>>;
static CELLS:LazyLock<Mutex<HashMap<Key,Cell>>>=LazyLock::new(||Mutex::new(HashMap::new()));

fn describe(e:&Fault)->String{
    let raw=e.1["message"].as_str().unwrap_or("额度读取失败，请重试");
    account_snapshot::quota_error(raw)
}

async fn limited<F>(key:Key,work:F)->Result<i64>
where F:std::future::Future<Output=Result<i64>>{
    let cell={
        let mut cells=CELLS.lock().map_err(|_|fail(503,"额度队列暂不可用"))?;
        cells.retain(|_,v|v.get().is_some_and(|(at,_)|at.elapsed()<DEBOUNCE)||Arc::strong_count(v)>1);
        cells.entry(key).or_default().clone()
    };
    let result=cell.get_or_init(||async move{
        let result=match QUOTA_SEMAPHORE.acquire().await {
            Ok(_permit)=>match tokio::time::timeout(Duration::from_secs(65),work).await{
                Ok(Ok(id))=>Ok(id),
                Ok(Err(e))=>Err((e.0.as_u16(),describe(&e))),
                Err(_)=>Err((504,"额度刷新超时，已保留上次快照".into())),
            },
            Err(_)=>Err((503,"额度队列已关闭".into())),
        };
        (Instant::now(),result)
    }).await;
    result.1.clone().map_err(|(code,msg)|fail(code,msg))
}

pub(super) async fn one(app:&App,id:i64,provider:&str)->Result{
    let key=(Arc::as_ptr(&app.accounts.0) as usize,provider.to_owned(),id);
    let actual=limited(key,async {
        let item=if provider=="codex"{
            inspect(&app.db,id,false).await?
        }else if provider=="antigravity" && id==0{
            app.antigravity.discover_cli(&app.db).await?
        }else if provider=="antigravity" {
            let input=Input{method:"POST".into(),route:"/api/collaboration/accounts/{account_id}/refresh",
                ids:HashMap::from([("account_id".to_owned(),id.to_string())]),query:HashMap::new(),body:V::Null};
            app.antigravity.collaboration(&app.db,&input).await?.ok_or_else(changed)?
        }else{return Err(fail(422,"不支持该额度来源"));};
        let target=item["id"].as_i64().filter(|&v|v>0).ok_or_else(changed)?;
        if (id!=0&&id!=target)||item["provider"]!=provider{return Err(changed());}
        Ok(target)
    }).await?;
    // 只缓存刷新完成编号。重读公开投影，删除、重命名或激活后不能返回旧账号对象。
    let value=app.db.run(false,move|c|account_snapshot::one(c,actual)).await?;
    if value["provider"]!=provider||value["refreshable"]!=true{return Err(changed());}
    Ok(value)
}

fn targets(rows:&V,provider:Option<&str>,stale_only:bool,cli:bool)->Vec<(i64,String)>{
    let mut work=vec![];
    let mut local=false;
    for item in crate::prefix::list(rows) {
        let Some(name)=item["provider"].as_str()else{continue;};
        if provider.is_some_and(|value|value!=name)||item["refreshable"]!=true{continue;}
        local|=item["local_cli"]==true;
        if stale_only&&item["freshness"]=="fresh"{continue;}
        if let Some(id)=item["id"].as_i64(){work.push((id,name.to_owned()));}
    }
    if !local&&cli&&provider!=Some("codex")&&!stale_only{work.push((0,"antigravity".into()));}
    work
}

async fn bounded<F,Fut>(work:Vec<(i64,String)>,run:F)->(Vec<i64>,Vec<V>)
where F:Fn(i64,String)->Fut,Fut:std::future::Future<Output=Result>+Send+'static {
    let mut active=JoinSet::new();
    let mut pending=work.into_iter();
    let mut refreshed=Vec::new();
    let mut failed=Vec::new();
    let mut ids=HashMap::new();
    loop{
        while active.len()<CAP{
            let Some((id,provider))=pending.next()else{break;};
            let task=active.spawn(run(id,provider.clone()));
            ids.insert(task.id(),(id,provider));
        }
        let Some(done)=active.join_next_with_id().await else{break;};
        let (task,result)=match done{
            Ok(value)=>value,
            Err(err)=>(err.id(),Err(fail(503,"额度任务意外中断"))),
        };
        let Some((id,provider))=ids.remove(&task)else{continue;};
        match result{
            Ok(value)=>refreshed.push(value["id"].as_i64().unwrap_or(id)),
            Err(err)=>failed.push(json!({"id":id,"provider":provider,"error":describe(&err)})),
        }
    }
    refreshed.sort_unstable();
    failed.sort_by_key(|v|v["id"].as_i64());
    (refreshed,failed)
}

pub(super) async fn all(app:&App,input:Input)->Result{
    let provider=input.query.get("provider").cloned();
    let details=input.flag("details")?;
    let stale_only=input.flag("stale_only")?;
    let filter=provider.clone();
    let rows=app.db.run(false,move|c|account_snapshot::list_snapshot(c,filter.as_deref())).await?;
    let cli=!stale_only && provider.as_deref()!=Some("codex") && crate::agy_cli::available();
    let work=targets(&rows,provider.as_deref(),stale_only,cli);
    let (refreshed,failed)=bounded(work,|id,kind|{
        let app=app.clone();
        async move{one(&app,id,&kind).await}
    }).await;
    let accounts=app.db.run(false,move|c|account_snapshot::list_snapshot(c,provider.as_deref())).await?;
    if details{Ok(json!({"accounts":accounts,"refreshed":refreshed,"failed":failed}))}else{Ok(accounts)}
}

#[cfg(test)]
mod tests{
    use super::*;
    use std::sync::atomic::{AtomicUsize,Ordering::SeqCst};
    #[tokio::test]
    async fn quota_private_errors_never_reach_single_or_group_results(){
        let text=r#"额度刷新失败 HTTP 401：{"sensitive":"mock-private-90317","access_token":"mock-private-18451"}"#;
        let single=describe(&fail(401,text));
        assert!(!single.contains("mock-private-"));
        assert!(single.contains("401"));
        let (_,bad)=bounded(vec![(41,"codex".to_owned()),(42,"antigravity".to_owned())],
            move |_,_|async move{Err(fail(401,text))}).await;
        assert_eq!(bad.len(),2);
        assert!(bad.iter().all(|v|v["error"].as_str().is_some_and(|s|!s.contains("mock-private-")&&s.contains("401"))));
    }
    #[test]
    fn automatic_only_refreshes_stale_capable_accounts_and_limits_provider(){
        let rows=json!([
            {"provider":"codex","id":1,"refreshable":true,"freshness":"fresh"},
            {"provider":"codex","id":2,"refreshable":true,"freshness":"aging"},
            {"provider":"antigravity","id":3,"local_cli":true,"refreshable":true,"freshness":"stale"},
            {"provider":"codex","id":4,"refreshable":false,"freshness":"stale"}]);
        assert_eq!(targets(&rows,Some("codex"),true,true),vec![(2,"codex".into())]);
        assert_eq!(targets(&rows,Some("antigravity"),false,true),vec![(3,"antigravity".into())]);
        assert!(targets(&json!([]),None,true,true).is_empty());
        assert_eq!(targets(&json!([]),None,false,true),vec![(0,"antigravity".into())]);
    }
    #[tokio::test]
    async fn concurrency_is_bounded_and_separate_duplicate_failures_coalesce(){
        let calls=Arc::new(AtomicUsize::new(0));
        let active=Arc::new(AtomicUsize::new(0));
        let peak=Arc::new(AtomicUsize::new(0));
        let requests=(1..=10).chain([2,4]).map(|i|(i,"codex".into())).collect();
        let (ok,bad)=bounded(requests,|id,provider|{
            let (calls,active,peak)=(calls.clone(),active.clone(),peak.clone());
            async move{
                let id=limited((77,provider,id),async move{
                    calls.fetch_add(1,SeqCst);
                    peak.fetch_max(active.fetch_add(1,SeqCst)+1,SeqCst);
                    tokio::time::sleep(Duration::from_millis(16)).await;
                    active.fetch_sub(1,SeqCst);
                    if id==2{return Err(fail(502,"模拟失败"));}
                    Ok(id)
                }).await?;
                Ok(json!({"id":id}))
            }
        }).await;
        assert_eq!(calls.load(SeqCst),10);
        assert_eq!(peak.load(SeqCst),4);
        assert_eq!(ok.len(),10);
        assert_eq!(bad.len(),2);
        assert!(bad.iter().all(|v|v["id"]==2&&v["error"].as_str().is_some_and(|s|!s.is_empty())));
        assert!(!std::ptr::eq(&QUOTA_SEMAPHORE,&SLOTS));
        assert_eq!(QUOTA_SEMAPHORE.available_permits(),4);
    }
}
