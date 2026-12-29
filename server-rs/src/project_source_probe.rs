//! Private inherited Windows pipe: advisory project observation and independently
//! opted-in normal desktop shutdown. No HTTP/WS, public capability or execution.
use crate::{App, room_relay_owner::{PinnedProjectRoot, WriterIdentity}, store::*};
use ring::{digest::{Digest,SHA256,digest},rand::{SecureRandom,SystemRandom}};
use std::{
    io::{self,BufRead,Read,Write},os::windows::io::AsRawHandle,
    sync::mpsc,time::Duration,
};
use tokio::sync::oneshot;
use zeroize::Zeroizing;
use windows_sys::Win32::Storage::FileSystem::{GetFileType,FILE_TYPE_PIPE};

const FRAME_LIMIT:u64=8192;
// There is no production constructor for either half of the new typed
// operation. No bool, env, READY bit, or renderer value can enable it.
const SESSION_SUMMARY_OP: &str = "project_root_session_summary";
type SummaryAccess = (ArmedProjectObserver, BoundProject);
const SHUTDOWN_PROOF_ENV:&str="CHATCODER_DESKTOP_SHUTDOWN_PROOF";
const SEALED_WAIT:Duration=Duration::from_secs(8);
pub(super) struct HostShutdown {
    pub(super) sealed:mpsc::Sender<()>,
    pub(super) written:oneshot::Receiver<bool>,
}
type ShutdownRequest=oneshot::Receiver<HostShutdown>;

pub(super) struct Prepared {
    pub(super) start:mpsc::Sender<()>,
    pub(super) project_probe:bool,
    pub(super) shutdown:Option<ShutdownRequest>,
}

fn lower_hex(value:&str,size:usize)->bool {
    value.len()==size && value.bytes().all(|x|matches!(x,b'0'..=b'9'|b'a'..=b'f'))
}

#[allow(deprecated)]
fn same_digest(a:&Digest,b:&Digest)->bool {
    ring::constant_time::verify_slices_are_equal(a.as_ref(),b.as_ref()).is_ok()
}

/// Consume only the new host credential before any child can inherit it.
/// The verifier is not sent to any renderer, handler, log, or child.
pub(super) fn take_shutdown_verifier()->Option<Digest> {
    let raw=std::env::var_os(SHUTDOWN_PROOF_ENV)?;
    // SAFETY: This module is Windows-only, where Rust documents environment
    // removal as safe with other threads. Only our process's new key changes.
    unsafe {std::env::remove_var(SHUTDOWN_PROOF_ENV);}
    let raw=Zeroizing::new(raw.into_string().ok()?);
    if !lower_hex(&raw,64){return None;}
    let check=digest(&SHA256,raw.as_bytes());
    if std::env::var("CHATCODER_DESKTOP_TOKEN").ok().is_some_and(|http|
        same_digest(&digest(&SHA256,http.as_bytes()),&check))
    {return None;}
    Some(check)
}

// serde_json already proved valid syntax and an object root. Its Value map
// folds duplicate keys, so independently count separators at exactly depth 1.
// Distinct decoded and raw member counts must both be four.
fn four_raw_members(line:&[u8])->bool {
    let (mut depth,mut separators)=(0_usize,0);
    let (mut string,mut escape)=(false,false);
    for &byte in line {
        if string {
            if escape {escape=false;}
            else if byte==b'\\' {escape=true;}
            else if byte==b'"' {string=false;}
        }else{
            match byte {
                b'"'=>string=true,
                b'{'|b'['=>depth+=1,
                b'}'|b']'=>depth-=1,
                b',' if depth==1=>separators+=1,
                _=>{}
            }
        }
    }
    separators==3
}

fn shutdown_request(line:&[u8],check:&Digest)->Option<String> {
    let mut body:V=serde_json::from_slice(line).ok()?;
    let fields=body.as_object_mut()?;
    if fields.len()!=4 || !four_raw_members(line) ||
        fields.get("op")?.as_str()!=Some("host_shutdown") || fields.get("version")?.as_u64()!=Some(1)
    {return None;}
    let V::String(request_id)=fields.remove("request_id")? else {return None;};
    let V::String(proof)=fields.remove("proof")? else {return None;};
    let proof=Zeroizing::new(proof);
    if !lower_hex(&request_id,32) || !lower_hex(&proof,64) ||
        !same_digest(&digest(&SHA256,proof.as_bytes()),check)
    {return None;}
    Some(request_id)
}

// EOF/broken reader drops the sender; only a verified message returns from
// this future. The original console-signal path keeps waiting independently.
pub(super) async fn wait_shutdown(request:Option<ShutdownRequest>)->HostShutdown {
    if let Some(request)=request && let Ok(sealed)=request.await {return sealed;}
    std::future::pending().await
}

fn frame(reader: &mut impl BufRead) -> Option<Vec<u8>> {
    let mut buf=Vec::new();
    reader.take(FRAME_LIMIT+1).read_until(b'\n',&mut buf).ok()?;
    if buf.pop()!=Some(b'\n') {return None;}
    Some(buf)
}
fn request(line:&[u8])->Option<(String,String)> {
    let body:V=serde_json::from_slice(line).ok()?;
    if body.as_object()?.len()!=3 || body["op"]!="project_root_probe" {return None;}
    let id=body["request_id"].as_str()?;
    let root=body["root"].as_str()?;
    if id.len()!=32 || !id.bytes().all(|x|matches!(x,b'0'..=b'9'|b'a'..=b'f'))
        || root.is_empty() || root.len()>4096 || root.chars().any(char::is_control) {return None;}
    Some((id.to_owned(),root.to_owned()))
}
fn reply(request_id:&str,status:&str)->V {
    json!({"event":"project_root_probe","request_id":request_id,"status":status})
}
fn send(value:&V)->io::Result<()> {
    let mut out=io::stdout().lock();
    writeln!(out,"{value}")?;
    out.flush()
}
#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct ProjectSessionSummaryRequest {
    op: String,
    version: u8,
    request_id: String,
    root: String,
    expected_project_id: i64,
    expected_root_fingerprint: String,
}

fn session_summary_request(line: &[u8]) -> Option<ProjectSessionSummaryRequest> {
    if line.len() as u64 > FRAME_LIMIT {
        return None;
    }
    let input: ProjectSessionSummaryRequest = serde_json::from_slice(line).ok()?;
    let path = input.root.as_bytes();
    if input.op != SESSION_SUMMARY_OP || input.version != 1 || !lower_hex(&input.request_id, 32)
        || !(1..=crate::sessions::MAX_UI_ID).contains(&input.expected_project_id)
        || !lower_hex(&input.expected_root_fingerprint, 64)
        || !(4..=4096).contains(&path.len()) || !path[0].is_ascii_alphabetic()
        || &path[1..3] != b":\\" || input.root.chars().any(char::is_control)
    {
        return None;
    }
    Some(input)
}

fn summary_reply(id: &str, status: &str) -> V {
    json!({"event":SESSION_SUMMARY_OP,"version":1,"request_id":id,"status":status})
}

fn deliver_project_session_summary(input: ProjectSessionSummaryRequest, salt: &[u8;32],
    runtime: &tokio::runtime::Handle, db: &Db, access: &SummaryAccess,
    supervisor: &crate::supervisor::Supervisor) -> bool {
    let id = input.request_id;
    let expected_root_fingerprint = input.expected_root_fingerprint;
    let (observer, ticket) = access;
    if !ticket.matches(input.expected_project_id, &expected_root_fingerprint) {
        return !supervisor.is_closing() && send(&summary_reply(&id,"not_matched")).is_ok();
    }
    let Some(pin) = PinnedProjectRoot::open(&input.root) else {
        return !supervisor.is_closing() && send(&summary_reply(&id,"not_matched")).is_ok();
    };
    // A fresh read must match the same user-confirmed physical root, not a
    // later registration or replacement found at a familiar path.
    match pin.confirm(salt) {
        Some(observed) if observed == expected_root_fingerprint => (),
        Some(_) => return !supervisor.is_closing() && send(&summary_reply(&id,"not_matched")).is_ok(),
        None => return !supervisor.is_closing() && send(&summary_reply(&id,"unavailable")).is_ok(),
    }
    let canonical = pin.path().to_owned();
    // The typed ticket and both counts are checked in the exact writer's
    // fixed Immediate read-only projection, not a stale reader snapshot.
    let found = runtime.block_on(db.bound_project_summary(observer,ticket,canonical));
    if supervisor.is_closing() {return false;}
    let answer = match (found,pin.confirm(salt)) {
        (_,Some(ref root_fingerprint)) if root_fingerprint != &expected_root_fingerprint =>
            summary_reply(&id,"not_matched"),
        (Ok(ProjectSessionSummary::Matched {project_id,active,archived}),Some(root_fingerprint)) => json!({
            "event":SESSION_SUMMARY_OP,"version":1,"request_id":id,"status":"matched",
            "project_id":project_id,"root_fingerprint":root_fingerprint,
            "active_main_sessions":active,"archived_main_sessions":archived
        }),
        (Ok(ProjectSessionSummary::NotMatched),Some(_)) => summary_reply(&id,"not_matched"),
        (Ok(ProjectSessionSummary::OverBudget),Some(_)) => summary_reply(&id,"over_budget"),
        _ => summary_reply(&id,"unavailable"),
    };
    let wrote = !supervisor.is_closing() && send(&answer).is_ok();
    drop(pin);
    wrote
}

/// Caller releases this cell only after writing the ready marker. This native
/// OS thread never joins the async runtime's blocking pool during shutdown.
pub(super) fn prepare(app:&App,witness:Option<WriterIdentity>,desktop:bool,
    shutdown_verifier:Option<Digest>)->Option<Prepared> {
    if !app.isolated || !app.db.session_book().tracked(){return None;}
    let db_identity=witness?;
    let requested_probe=std::env::var_os("CHATCODER_DESKTOP_PROJECT_PROBE").as_deref()==Some(std::ffi::OsStr::new("1"));
    if !requested_probe && !(desktop && shutdown_verifier.is_some()){return None;}
    // SAFETY: only query the in-process inherited standard handles. A console,
    // file, absent handle or unverified app profile never enables a pipe operation.
    if unsafe {GetFileType(io::stdin().as_raw_handle())}!=FILE_TYPE_PIPE {return None;}
    let mut salt=[0u8;32];
    let probe=(requested_probe && SystemRandom::new().fill(&mut salt).is_ok())
        .then(||(salt,tokio::runtime::Handle::current(),app.db.clone()));
    let project_probe=probe.is_some();
    let (mut shutdown,shutdown_rx)=if desktop &&
        unsafe {GetFileType(io::stdout().as_raw_handle())}==FILE_TYPE_PIPE {
        if let Some(check)=shutdown_verifier {
            let (tx,rx)=oneshot::channel::<HostShutdown>();
            (Some((check,tx)),Some(rx))
        }else{(None,None)}
    }else{(None,None)};
    if !project_probe && shutdown_rx.is_none(){return None;}
    let supervisor=app.supervisor.clone();
    let (after_ready,ready)=mpsc::channel();
    std::thread::Builder::new().name("cc-desktop-host-pipe".into()).spawn(move ||{
        if ready.recv().is_err(){return;}
        let mut input=io::stdin().lock();
        // Formal user action, exact child arming, and bound issuance are not
        // connected. The original advice and shutdown worker remain unchanged.
        let summary_access: Option<SummaryAccess> = None;
        while let Some(line)=frame(&mut input) {
            if supervisor.is_closing(){break;}
            let line=Zeroizing::new(line);
            if let Some((check,_))=&shutdown && let Some(request_id)=shutdown_request(&line,check) {
                drop(line);
                let Some((_,signal))=shutdown.take() else {break;};
                let (sealed,confirmed)=mpsc::channel();
                // Keep all receipt I/O on this detached thread. A dropped
                // receiver or timeout cannot manufacture a seal receipt.
                let (written,receipt)=oneshot::channel();
                if signal.send(HostShutdown {sealed,written:receipt}).is_ok() &&
                    confirmed.recv_timeout(SEALED_WAIT).is_ok()
                {
                    let sent=send(&json!({"event":"host_shutdown","version":1,"request_id":request_id,"status":"sealed"}));
                    let _=written.send(sent.is_ok());
                }
                break;
            }
            let Some((salt,runtime,db))=probe.as_ref() else {break;};
            if let Some(access) = summary_access.as_ref()
                && let Some(input) = session_summary_request(&line)
            {
                if !deliver_project_session_summary(input,salt,runtime,db,access,&supervisor) {break;}
                continue;
            }
            let Some((id,root))=request(&line) else {break;};
            let answer=match PinnedProjectRoot::open(&root) {
                None=>reply(&id,"not_matched"),
                Some(pin)=>{
                    let canonical=pin.path().to_owned();
                    let found=runtime.block_on(db.run(false,move|c|{
                        if !db_identity.matches_read_connection(c) {
                            return Err(fail(403,"当前只读连接未验证"));
                        }
                        project(c,&canonical)
                    }));
                    if supervisor.is_closing(){break;}
                    let answer=match (found,pin.confirm(salt)) {
                        (Ok(Some(project_id)),Some(root_fingerprint))=>json!({
                            "event":"project_root_probe","request_id":id,"status":"matched",
                            "project_id":project_id,"root_fingerprint":root_fingerprint
                        }),
                        (Ok(None),Some(_))=>reply(&id,"not_matched"),
                        _=>reply(&id,"unavailable")
                    };
                    // Keep root + ancestor handles through the matched receipt.
                    // No handle, path, or permission survives this single observation.
                    let wrote=send(&answer);
                    drop(pin);
                    if wrote.is_err(){break;}
                    continue;
                }
            };
            if send(&answer).is_err(){break;}
        }
    }).ok()?;
    Some(Prepared {start:after_ready,project_probe,shutdown:shutdown_rx})
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn host_shutdown_requires_exact_shape_and_independent_proof() {
        let id="0123456789abcdef0123456789abcdef";
        let proof="a".repeat(64);
        let verifier=digest(&SHA256,proof.as_bytes());
        let good=json!({"op":"host_shutdown","version":1,"request_id":id,"proof":proof}).to_string();
        assert_eq!(shutdown_request(good.as_bytes(),&verifier).as_deref(),Some(id));
        assert!(request(good.as_bytes()).is_none());
        let wrong=[
            good.replace(&proof,&"b".repeat(64)),
            good.replace(&proof,&"A".repeat(64)),
            good.replace(id,"bad"),
            good.replace("host_shutdown","project_root_probe"),
            good.replace("\"version\":1","\"version\":2"),
            format!("{{\"unexpected\":0,{}",&good[1..]),
            format!("{{\"version\":1,{}",&good[1..]),
            format!(r#"{{"versio\u006e":1,{}"#,&good[1..]),
            format!(r#"{{"version":{{"nested":[0,1,"comma,quote\""]}},{}"#,&good[1..]),
            format!("{{\"proof\":\"{}\",{}",proof,&good[1..]),
        ];
        for line in wrong {assert!(shutdown_request(line.as_bytes(),&verifier).is_none());}
    }

    #[tokio::test]
    async fn dropped_pipe_sender_is_not_a_shutdown() {
        let (request,reply)=oneshot::channel::<HostShutdown>();
        drop(request);
        assert!(tokio::time::timeout(Duration::from_millis(1),wait_shutdown(Some(reply))).await.is_err());
    }

    #[test]
    fn project_session_summary_is_disabled_and_requires_exact_v1_shape() {
        let id = "0123456789abcdef0123456789abcdef";
        let fingerprint = "a".repeat(64);
        let good = json!({"op":SESSION_SUMMARY_OP,"version":1,"request_id":id,"root":r"C:\example",
            "expected_project_id":7,"expected_root_fingerprint":fingerprint}).to_string();
        assert!(request(good.as_bytes()).is_none());
        assert!(session_summary_request(good.as_bytes()).is_some());
        for bad in [
            good.replace("\"version\":1","\"version\":2"),
            good.replace("\"version\":1","\"version\":\"1\""),
            format!("{{\"version\":1,{}",&good[1..]),
            format!("{{\"session_id\":2,{}",&good[1..]),
            good.replace(id,"missing"),
            good.replace("C:","remote"),
            good.replace("\"expected_project_id\":7","\"expected_project_id\":0"),
            good.replace("\"expected_project_id\":7","\"expected_project_id\":9007199254740992"),
            good.replace(&fingerprint,&"A".repeat(64)),
        ] {
            assert!(session_summary_request(bad.as_bytes()).is_none());
        }
        assert_eq!(summary_reply(id,"over_budget"),json!({
            "event":SESSION_SUMMARY_OP,"version":1,"request_id":id,"status":"over_budget"
        }));
    }

    #[test]
    fn private_frames_never_choose_an_operation_or_echo_a_root() {
        let id="0123456789abcdef0123456789abcdef";
        let raw=json!({"op":"project_root_probe","request_id":id,"root":"C:\\example"}).to_string();
        assert_eq!(request(raw.as_bytes()).unwrap(),(id.into(),"C:\\example".into()));
        assert!(request(raw.replace("project_root_probe","file_read").as_bytes()).is_none());
        assert!(request(format!("{{\"session_id\":1,{}",&raw[1..]).as_bytes()).is_none());
        assert!(frame(&mut &vec![b'x';8194][..]).is_none());
        assert!(frame(&mut &b"partial"[..]).is_none());
        assert_eq!(reply(id,"not_matched"),json!({"event":"project_root_probe","request_id":id,"status":"not_matched"}));
    }
}
