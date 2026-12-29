//! Model the three shutdown windows using only a fresh file and an in-memory database.
use super::*;
use std::time::Duration;

struct Fixture {
    db: Connection,
    file: PathBuf,
    root: PathBuf,
    refs: String,
}
impl Fixture {
    fn new() -> Self {
        let dir = env::temp_dir().join(format!(
            "chatcoder-gc-test-{}",
            super::super::random().unwrap()
        ));
        fs::create_dir(&dir).unwrap();
        let root = dir.join(".chatcoder").join("checkpoints");
        fs::create_dir_all(&root).unwrap();
        let file = root.join("20010101_000000_000_document.txt");
        let fresh = fs::File::create_new(&file).unwrap();
        fresh
            .set_modified(SystemTime::UNIX_EPOCH + Duration::from_secs(1_000_000_000))
            .unwrap();
        drop(fresh);
        let refs = json!([{"ckpt":file,"path":"document.txt"}]).to_string();
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch("CREATE TABLE projects(id INTEGER,path TEXT,archived INTEGER,pinned INTEGER,updated_at INTEGER);
            CREATE TABLE sessions(id INTEGER,project_id INTEGER,status TEXT);
            CREATE TABLE turns(session_id INTEGER,status TEXT);
            CREATE TABLE agents(session_id INTEGER,status TEXT);
            CREATE TABLE workflow_runs(session_id INTEGER,status TEXT);
            CREATE TABLE tasks(session_id INTEGER,status TEXT);
            CREATE TABLE turn_snapshots(id INTEGER PRIMARY KEY,file_list TEXT);").unwrap();
        db.execute(
            "INSERT INTO projects VALUES(1,?1,0,0,1)",
            [dir.to_string_lossy()],
        )
        .unwrap();
        db.execute("INSERT INTO turn_snapshots VALUES(1,?1)", [&refs])
            .unwrap();
        Self {
            db,
            file,
            root,
            refs,
        }
    }
    fn plan(&self) -> Plan {
        let metadata = self.file.metadata().unwrap();
        let inv = Inventory {
            workspace: projects(&self.db).unwrap().pop().unwrap(),
            dir: self.root.clone(),
            files: vec![FileInfo {
                path: self.file.clone(),
                key: key(&self.file),
                size: metadata.len(),
                modified: metadata.modified().unwrap(),
            }],
        };
        process(snapshot(&self.db).unwrap(), HashSet::new(), vec![inv]).unwrap()
    }
    fn apply(&mut self, commit: bool) -> Proof {
        let Plan {
            files,
            workspaces,
            raw,
            patches,
            ..
        } = self.plan();
        assert_eq!(files.len(), 1);
        let tx = self.db.transaction().unwrap();
        let proof = Proof { workspaces, raw }.update(&tx, patches).unwrap();
        if commit {
            tx.commit().unwrap()
        } else {
            tx.rollback().unwrap()
        }
        proof
    }
}
impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.file);
        let _ = fs::remove_dir(&self.root);
        let _ = fs::remove_dir(self.root.parent().unwrap());
        let _ = fs::remove_dir(self.root.parent().unwrap().parent().unwrap());
    }
}

#[test]
fn originals_survive_planning_and_rollback() {
    let mut fixture = Fixture::new();
    drop(fixture.plan());
    assert!(fixture.file.is_file());
    drop(fixture.apply(false));
    assert_eq!(snapshot(&fixture.db).unwrap()[0].1, fixture.refs);
    assert!(fixture.file.is_file());
}
#[test]
fn after_commit_an_interruption_leaves_a_collectable_orphan() {
    let mut fixture = Fixture::new();
    drop(fixture.apply(true));
    assert!(fixture.file.is_file());
    let next = fixture.plan();
    assert_eq!(next.report["results"][0]["orphans"], 1);
    assert!(next.patches.is_empty());
}
#[test]
fn rebind_or_running_work_blocks_retirement() {
    let mut fixture = Fixture::new();
    let proof = fixture.apply(true);
    proof.recheck(&fixture.db).unwrap();
    fixture
        .db
        .execute("INSERT INTO sessions VALUES(1,1,'running')", [])
        .unwrap();
    assert!(proof.recheck(&fixture.db).is_err());
    fixture
        .db
        .execute("UPDATE sessions SET status='idle'", [])
        .unwrap();
    fixture
        .db
        .execute(
            "UPDATE turn_snapshots SET file_list=?1 WHERE id=1",
            [&fixture.refs],
        )
        .unwrap();
    assert!(proof.recheck(&fixture.db).is_err());
    assert!(fixture.file.is_file());
}
#[test]
fn plain_relative_snapshot_paths_do_not_break_inventory_verification() {
    let raw = vec![(1i64, json!(["src/app.ts", "docs/readme.md"]).to_string())];
    let refs = references(&raw, false).unwrap();
    assert!(refs.keys.is_empty());
    let unsafe_rel = vec![(2i64, json!(["../escape.ts"]).to_string())];
    assert!(references(&unsafe_rel, false).is_err());
    let unsafe_abs = vec![(3i64, json!([{"ckpt":"../escape.bak"}]).to_string())];
    assert!(references(&unsafe_abs, false).is_err());
    let abs_ckpt = vec![(4i64, json!(["C:/Windows/win.ini"]).to_string())];
    assert_eq!(references(&abs_ckpt, false).unwrap().keys.len(), 1);
}
