//! 私有账本：只拷贝升级进入，无 Store 默认 migration、无公共命令。
use super::{Reserved, Scope};
use crate::store::{Connection, OptionalExtension, Result, fail, params};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) struct Stamp(i64, i64, i64);
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Phase { Reserved, Attached, Finished }
impl Phase {
    fn sql(self) -> &'static str {
        match self { Self::Reserved=>"reserved", Self::Attached=>"attached", Self::Finished=>"finished" }
    }
}

const SCHEMA: &str = "
CREATE TABLE main.cc_oj_v1_state (
  singleton INTEGER PRIMARY KEY CHECK(singleton=1),
  version INTEGER NOT NULL CHECK(version=1),
  serial INTEGER NOT NULL CHECK(serial>=0),
  owner INTEGER NOT NULL CHECK(owner>=0 AND owner<=serial)
) STRICT;
INSERT INTO main.cc_oj_v1_state VALUES(1,1,0,0);
CREATE TABLE main.cc_oj_v1_entity (
  domain TEXT NOT NULL CHECK(domain IN ('project','session','turn')),
  eid INTEGER NOT NULL, stamp INTEGER NOT NULL UNIQUE CHECK(stamp>0),
  PRIMARY KEY(domain,eid)
) STRICT;
CREATE TABLE main.cc_oj_v1_attempt (
  attempt INTEGER PRIMARY KEY CHECK(attempt>0),
  project INTEGER NOT NULL, session INTEGER NOT NULL, turn INTEGER NOT NULL,
  pm INTEGER NOT NULL, sm INTEGER NOT NULL, tm INTEGER NOT NULL, owner INTEGER NOT NULL,
  phase TEXT NOT NULL CHECK(phase IN ('reserved','attached','finished','superseded'))
) STRICT;
CREATE TABLE main.cc_oj_v1_head (
  session INTEGER NOT NULL, turn INTEGER NOT NULL, attempt INTEGER NOT NULL UNIQUE,
  PRIMARY KEY(session,turn),
  FOREIGN KEY(attempt) REFERENCES cc_oj_v1_attempt(attempt)
) STRICT;
";
const ORDINARY: &str = "main.turns t JOIN main.sessions s ON s.id=t.session_id
  JOIN main.projects p ON p.id=s.project_id
  JOIN main.cc_oj_v1_entity pt ON pt.domain='project' AND pt.eid=p.id
  JOIN main.cc_oj_v1_entity st ON st.domain='session' AND st.eid=s.id
  JOIN main.cc_oj_v1_entity tt ON tt.domain='turn' AND tt.eid=t.id
  WHERE p.id=?1 AND s.id=?2 AND t.id=?3
    AND NOT p.archived AND NOT p.is_worktree AND p.parent_project_id IS NULL
    AND s.status='active' AND s.side_parent_id IS NULL AND s.side_kind IS NULL
    AND s.fork_info IS NULL AND s.fork_parent_id IS NULL AND s.fork_snapshot IS NULL
    AND s.fork_request_id IS NULL AND coalesce(s.worktree_path,'')=''
    AND coalesce(s.workspace_root,'')='' AND t.status='running' AND NOT t.inherited";
fn denied() -> crate::store::Fault { fail(409, "普通任务准入已失效或者不在范围内") }

pub(super) fn install(c: &Connection) -> Result<()> {
    if c.is_autocommit() { return Err(denied()); }
    // 未设计/验收历史数据回填；即便未来配了宿主也不碰已有实体的库。
    let populated: bool = c.query_row(
        "SELECT EXISTS(SELECT 1 FROM main.projects) OR EXISTS(SELECT 1 FROM main.sessions)
                OR EXISTS(SELECT 1 FROM main.turns)", [], |r| r.get(0))?;
    if populated { return Err(denied()); }
    c.execute_batch(SCHEMA)?;
    // 值只由固定业务表/列清单生成；无用户输入。相同值的无效 UPDATE 不消耗代次。
    for (table, domain, fields) in [
        ("projects","project","id,archived,is_worktree,parent_project_id"),
        ("sessions","session","id,project_id,status,side_parent_id,side_kind,fork_parent_id,fork_info,fork_snapshot,fork_request_id,worktree_path,workspace_root"),
        ("turns","turn","id,session_id,status,inherited"),
    ] {
        let changed=fields.split(',').map(|f|format!("old.{f} IS NOT new.{f}")).collect::<Vec<_>>().join(" OR ");
        let next = "UPDATE cc_oj_v1_state SET serial=serial+1 WHERE singleton=1 AND serial<9223372036854775807;
          SELECT CASE WHEN changes()<>1 THEN RAISE(ABORT, 'ordinary admission serial unavailable') END;";
        let stamp = format!("{next}
          INSERT INTO cc_oj_v1_entity(domain,eid,stamp) SELECT '{domain}',new.id,serial
          FROM cc_oj_v1_state WHERE singleton=1
          ON CONFLICT(domain,eid) DO UPDATE SET stamp=excluded.stamp;");
        c.execute_batch(&format!("
          CREATE TRIGGER main.cc_oj_v1_{domain}_insert AFTER INSERT ON {table} BEGIN
            {stamp}
          END;
          CREATE TRIGGER main.cc_oj_v1_{domain}_delete AFTER DELETE ON {table} BEGIN
            DELETE FROM cc_oj_v1_entity WHERE domain='{domain}' AND eid=old.id;
          END;
          CREATE TRIGGER main.cc_oj_v1_{domain}_update AFTER UPDATE OF {fields} ON {table}
            WHEN {changed} BEGIN
            DELETE FROM cc_oj_v1_entity WHERE domain='{domain}' AND eid=old.id;
            {stamp}
          END;"))?;
    }
    Ok(())
}

fn next(c: &Connection) -> Result<i64> {
    if c.is_autocommit() { return Err(denied()); }
    Ok(c.query_row("UPDATE main.cc_oj_v1_state SET serial=serial+1
        WHERE singleton=1 AND version=1 AND serial<9223372036854775807 RETURNING serial",
        [], |r|r.get(0)).optional()?.ok_or_else(denied)?)
}

fn owner(c: &Connection) -> Result<i64> {
    Ok(c.query_row("SELECT owner FROM main.cc_oj_v1_state WHERE singleton=1 AND version=1",
        [], |r|r.get(0)).optional()?.ok_or_else(denied)?)
}

pub(super) fn claim(c: &Connection, expected: i64) -> Result<i64> {
    if owner(c)?!=expected { return Err(denied()); }
    let n=next(c)?;
    if c.execute("UPDATE main.cc_oj_v1_state SET owner=? WHERE singleton=1 AND owner=?",
        params![n,expected])?!=1 { return Err(denied()); }
    Ok(n)
}

fn stamp(c: &Connection, s: Scope) -> Result<Option<Stamp>> {
    if ![s.project,s.session,s.turn].into_iter().all(|n|(1..=crate::sessions::MAX_UI_ID).contains(&n)) {
        return Ok(None);
    }
    Ok(c.query_row(&format!("SELECT pt.stamp,st.stamp,tt.stamp FROM {ORDINARY}"),
        params![s.project,s.session,s.turn],|r|Ok(Stamp(r.get(0)?,r.get(1)?,r.get(2)?))).optional()?)
}

pub(super) fn reserve(c: &Connection, expected: i64, s: Scope) -> Result<(Stamp,i64)> {
    if expected<=0 || owner(c)?!=expected { return Err(denied()); }
    let m=stamp(c,s)?.ok_or_else(denied)?;
    let live:bool=c.query_row("SELECT EXISTS(SELECT 1 FROM main.cc_oj_v1_attempt a
           JOIN main.cc_oj_v1_head h ON h.session=a.session AND h.turn=a.turn AND h.attempt=a.attempt
           WHERE a.project=?1 AND a.session=?2 AND a.turn=?3 AND a.pm=?4 AND a.sm=?5 AND a.tm=?6
             AND a.owner=?7 AND a.phase IN ('reserved','attached'))",
        params![s.project,s.session,s.turn,m.0,m.1,m.2,expected],|r|r.get(0))?;
    if live { return Err(denied()); }
    // 只终结旧账本身份，不删除运行时任务；不以逻辑编号执行任何停止。
    c.execute("UPDATE main.cc_oj_v1_attempt SET phase='superseded'
        WHERE phase IN ('reserved','attached') AND attempt=(
          SELECT attempt FROM main.cc_oj_v1_head WHERE session=? AND turn=?)",params![s.session,s.turn])?;
    let n=next(c)?;
    c.execute("INSERT INTO main.cc_oj_v1_attempt VALUES(?,?,?,?,?,?,?,?,'reserved')",
        params![n,s.project,s.session,s.turn,m.0,m.1,m.2,expected])?;
    c.execute("INSERT INTO main.cc_oj_v1_head VALUES(?,?,?)
      ON CONFLICT(session,turn) DO UPDATE SET attempt=excluded.attempt",params![s.session,s.turn,n])?;
    Ok((m,n))
}

pub(super) fn current(c: &Connection, r: &Reserved) -> Result<Option<Phase>> {
    let s=r.scope; let m=r.stamp;
    if owner(c)?!=r.owner.generation || stamp(c,s)?!=Some(m) { return Ok(None); }
    let state=c.query_row("SELECT a.phase FROM main.cc_oj_v1_attempt a
      JOIN main.cc_oj_v1_head h ON h.session=a.session AND h.turn=a.turn AND h.attempt=a.attempt
      WHERE a.attempt=? AND a.project=? AND a.session=? AND a.turn=? AND
        a.pm=? AND a.sm=? AND a.tm=? AND a.owner=?",
        params![r.attempt,s.project,s.session,s.turn,m.0,m.1,m.2,r.owner.generation], |r|r.get::<_,String>(0)).optional()?;
    state.as_deref().map(|x| match x {
        "reserved"=>Ok(Phase::Reserved), "attached"=>Ok(Phase::Attached), "finished"=>Ok(Phase::Finished),
        _=>Err(denied()),
    }).transpose()
}

pub(super) fn replace_phase(c: &Connection, r: &Reserved, from: Phase, to: Phase) -> Result<()> {
    if c.is_autocommit() || !matches!((from,to),(Phase::Reserved,Phase::Attached)|(Phase::Attached,Phase::Finished))
        || current(c,r)?!=Some(from) { return Err(denied()); }
    if c.execute("UPDATE main.cc_oj_v1_attempt SET phase=? WHERE attempt=? AND phase=?",
        params![to.sql(),r.attempt,from.sql()])?==1 { Ok(()) } else { Err(denied()) }
}
