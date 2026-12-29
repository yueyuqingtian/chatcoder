//! Existing Rust writer and WebSocket lanes share process-local entity lifetimes.
use crate::store::{Connection, Result, fail};
use std::{
    collections::{BTreeMap, BTreeSet},
    sync::{Arc, Mutex, MutexGuard, OnceLock, atomic::{AtomicI64, AtomicU8, AtomicU64, Ordering}},
};
use tokio::sync::watch;

#[derive(Clone, Copy, Debug, Eq, Ord, PartialEq, PartialOrd)]
pub(crate) enum EntityKey {
    Session(i64),
    Room(i64),
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[repr(u8)]
pub(crate) enum Phase {
    Live,
    Quiesce,
    Retired,
}

pub(crate) struct SessionLife {
    phase: AtomicU8,
    replay_high_water: AtomicU64,
    gate: Mutex<()>,
    changed: OnceLock<watch::Sender<Phase>>,
    observation_generation: OnceLock<Option<String>>,
}

fn lock<T>(gate: &Mutex<T>) -> MutexGuard<'_, T> {
    // The only fact protected by the Life mutex is its own atomic phase.
    // A consumer unwinding must not stop the writer from retiring it.
    gate.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
}

impl SessionLife {
    fn new() -> Self {
        Self {
            phase: AtomicU8::new(Phase::Live as u8),
            replay_high_water: AtomicU64::new(0),
            gate: Mutex::new(()),
            changed: OnceLock::new(),
            observation_generation: OnceLock::new(),
        }
    }

    // 只用于对照实体代次，不是认证令牌；原有资格仍由 Desktop Guard 判定。
    pub(crate) fn observation_generation(&self) -> Option<&str> {
        use ring::rand::SecureRandom;
        self.observation_generation.get_or_init(|| {
            let mut bytes = [0u8; 16];
            ring::rand::SystemRandom::new().fill(&mut bytes).ok()?;
            Some(bytes.iter().map(|b| format!("{b:02x}")).collect())
        }).as_deref()
    }

    pub(crate) fn phase(&self) -> Phase {
        match self.phase.load(Ordering::Acquire) {
            0 => Phase::Live,
            1 => Phase::Quiesce,
            _ => Phase::Retired,
        }
    }

    // The single Hub owns ordering through its channel mutex. Never take
    // the lifecycle gate or consult Book from the sequence update path.
    pub(crate) fn replay_high_water(&self) -> u64 {
        self.replay_high_water.load(Ordering::Relaxed)
    }

    pub(crate) fn remember_replay_seq(&self, seq: u64) {
        self.replay_high_water.store(seq, Ordering::Relaxed);
    }

    pub(crate) fn subscribe(&self) -> watch::Receiver<Phase> {
        let _gate = lock(&self.gate);
        self.changed.get_or_init(|| watch::channel(self.phase()).0).subscribe()
    }

    // One synchronous admission/effect (including a single transport poll).
    // No await, writer acquisition, or recursive Life lock in this closure.
    pub(crate) fn with_live<T>(&self, f: impl FnOnce() -> T) -> Option<T> {
        let _gate = lock(&self.gate);
        (self.phase() == Phase::Live).then(f)
    }

    fn move_to(&self, state: Phase) {
        {
            let _gate = lock(&self.gate);
            if self.phase() == Phase::Retired {
                return;
            }
            self.phase.store(state as u8, Ordering::Release);
        }
        // Only the leased writer changes phases. Drop the gate before touching
        // watch's borrow lock; a receiver may be inspecting an old watch value.
        if let Some(changed) = self.changed.get() {
            changed.send_replace(state);
        }
    }
}

type OnRetire = Box<dyn Fn(&[EntityKey]) + Send + Sync>;

#[derive(Default)]
struct Live {
    entries: Mutex<BTreeMap<EntityKey, Arc<SessionLife>>>,
    session_floor: AtomicI64,
    on_retire: OnceLock<OnRetire>,
}

#[derive(Clone, Default)]
pub(crate) struct SessionBook(Option<Arc<Live>>);

impl SessionBook {
    #[cfg(test)]
    pub(crate) fn with_test_entities(keys: impl IntoIterator<Item = EntityKey>) -> Self {
        let book = Self(Some(Arc::new(Live::default())));
        let mut delta = SessionDelta::new(true);
        for key in keys {
            delta.born(key);
        }
        book.prepare(delta).unwrap().committed();
        book
    }

    pub(crate) fn load(c: &Connection) -> std::result::Result<Self, Box<dyn std::error::Error>> {
        // Only the currently supported desktop catalogs have a positive proof
        // of the application-owned rowid layouts and no unknown SQL triggers.
        // Unverified legacy catalogs continue in the old protocol mode.
        if !crate::schema_copy::recognized_desktop_catalog(c)? {
            return Ok(Self::default());
        }
        let live = Live::default();
        {
            let mut entries = lock(&live.entries);
            for (room, sql) in [
                (false, "SELECT id FROM main.sessions"),
                (true, "SELECT id FROM main.collaboration_rooms"),
            ] {
                let mut stmt = c.prepare(sql)?;
                let mut rows = stmt.query([])?;
                while let Some(row) = rows.next()? {
                    let id: i64 = row.get(0)?;
                    let key = if room { EntityKey::Room(id) } else {
                        live.session_floor.fetch_max(id, Ordering::Relaxed);
                        EntityKey::Session(id)
                    };
                    entries.insert(key, Arc::new(SessionLife::new()));
                }
            }
        }
        Ok(Self(Some(Arc::new(live))))
    }

    pub(crate) fn tracked(&self) -> bool {
        self.0.is_some()
    }

    // Hub installs a weak cache-eviction callback at App assembly. The Book
    // never retains the Hub itself nor calls this while holding a Life lock.
    pub(crate) fn on_retire(&self, hook: impl Fn(&[EntityKey]) + Send + Sync + 'static) {
        if let Some(live) = &self.0 {
            let _ = live.on_retire.set(Box::new(hook));
        }
    }

    pub(crate) fn get(&self, key: EntityKey) -> Option<Arc<SessionLife>> {
        self.0.as_ref().and_then(|live| lock(&live.entries).get(&key).cloned())
    }

    // On the one managed writer, in the prospective CREATE's transaction.
    // Missing and negative historical ids cannot lower this process's floor.
    pub(crate) fn insert_session(
        &self,
        c: &Connection,
        columns: &str,
        values: &str,
        args: &[&dyn rusqlite::ToSql],
    ) -> Result<i64> {
        let Some(live) = &self.0 else {
            c.execute(&format!("INSERT INTO sessions({columns}) VALUES({values})"), args)?;
            return Ok(c.last_insert_rowid());
        };
        let max: Option<i64> = c.query_row("SELECT max(id) FROM main.sessions", [], |r| r.get(0))?;
        let id = max.unwrap_or(0).max(live.session_floor.load(Ordering::Relaxed))
            .checked_add(1)
            .filter(|n| *n <= crate::sessions::MAX_UI_ID)
            .ok_or_else(|| fail(409, "会话编号已达上限，未创建会话"))?;
        let mut bound = Vec::with_capacity(args.len() + 1);
        bound.push(&id as &dyn rusqlite::ToSql);
        bound.extend_from_slice(args);
        if c.execute(
            &format!("INSERT INTO main.sessions(id,{columns}) VALUES(?,{values})"),
            bound.as_slice()
        )? != 1 {
            return Err(fail(409, "会话未创建"));
        }
        Ok(id)
    }

    pub(crate) fn prepare(&self, delta: SessionDelta) -> Result<SessionFence> {
        let mut fence = SessionFence { book: self.clone(), births: delta.births, gone: delta.gone,
            quiesced: Vec::new(), committed: false };
        let Some(live) = &self.0 else { return Ok(fence); };
        if fence.births.is_empty() && fence.gone.is_empty() {
            return Ok(fence);
        }
        {
            let entries = lock(&live.entries);
            if fence.births.iter().any(|key| entries.contains_key(key) || fence.gone.contains(key)) {
                return Err(fail(409, "编号归属已改变，未提交"));
            }
            fence.quiesced = fence.gone.iter().filter_map(|k| entries.get(k).cloned()).collect();
        }
        // No Book/Hub/Queue lock while taking a life gate or waiting on SQL.
        for life in &fence.quiesced {
            life.move_to(Phase::Quiesce);
        }
        Ok(fence)
    }
}

pub(crate) struct SessionDelta {
    tracked: bool,
    births: BTreeSet<EntityKey>,
    gone: BTreeSet<EntityKey>,
}
impl SessionDelta {
    pub(crate) fn new(tracked: bool) -> Self {
        Self { tracked, births: BTreeSet::new(), gone: BTreeSet::new() }
    }

    pub(crate) fn is_empty(&self) -> bool {
        self.gone.is_empty() && self.births.is_empty()
    }

    pub(crate) fn born(&mut self, key: EntityKey) {
        if self.tracked {
            self.births.insert(key);
        }
    }

    // The original filtered DELETE (application-owned constant/predicate)
    // reports actual affected root IDs, not request ids or predicted matches.
    pub(crate) fn delete(
        &mut self,
        c: &Connection,
        key: fn(i64) -> EntityKey,
        sql: &str,
        args: impl rusqlite::Params,
    ) -> Result<usize> {
        if !self.tracked {
            return Ok(c.execute(sql, args)?);
        }
        let mut stmt = c.prepare(&format!("{sql} RETURNING id"))?;
        let mut rows = stmt.query(args)?;
        let mut count = 0;
        while let Some(row) = rows.next()? {
            self.gone.insert(key(row.get(0)?));
            count += 1;
        }
        Ok(count)
    }
}

pub(crate) struct SessionFence {
    book: SessionBook,
    births: BTreeSet<EntityKey>,
    gone: BTreeSet<EntityKey>,
    quiesced: Vec<Arc<SessionLife>>,
    committed: bool,
}

impl SessionFence {
    pub(crate) fn committed(mut self) {
        self.committed = true;
        if let Some(live) = &self.book.0
            && !(self.births.is_empty() && self.gone.is_empty())
        {
            let mut entries = lock(&live.entries);
            for key in &self.gone {
                entries.remove(key);
                if let EntityKey::Session(id) = *key {
                    live.session_floor.fetch_max(id, Ordering::Relaxed);
                }
            }
            for key in std::mem::take(&mut self.births) {
                if let EntityKey::Session(id) = key {
                    live.session_floor.fetch_max(id, Ordering::Relaxed);
                }
                entries.insert(key, Arc::new(SessionLife::new()));
            }
        }
        for life in &self.quiesced {
            life.move_to(Phase::Retired);
        }
        if !self.gone.is_empty()
            && let Some(evict) = self.book.0.as_ref().and_then(|l| l.on_retire.get())
        {
            evict(&self.gone.iter().copied().collect::<Vec<_>>());
        }
    }
}

impl Drop for SessionFence {
    fn drop(&mut self) {
        if !self.committed {
            for life in &self.quiesced {
                life.move_to(Phase::Live);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn book() -> SessionBook {
        SessionBook(Some(Arc::new(Live::default())))
    }

    fn born(book: &SessionBook, key: EntityKey) {
        let mut delta = SessionDelta::new(true);
        delta.born(key);
        book.prepare(delta).unwrap().committed();
    }

    #[test]
    fn rollback_restores_same_life_commit_retires_only_the_gone_entity() {
        let book = book();
        let session = EntityKey::Session(7);
        let room = EntityKey::Room(7);
        born(&book, session);
        born(&book, room);
        let old = book.get(session).unwrap();
        let room_life = book.get(room).unwrap();
        let mut receiver = old.subscribe();
        let record = Arc::new(Mutex::new(Vec::new()));
        let deleted = record.clone();
        book.on_retire(move |keys| lock(&deleted).extend_from_slice(keys));
        let remove_session = || {
            let mut delta = SessionDelta::new(true);
            delta.gone.insert(session);
            book.prepare(delta).unwrap()
        };
        let attempt = remove_session();
        assert_eq!(old.phase(), Phase::Quiesce);
        assert_eq!(*receiver.borrow_and_update(), Phase::Quiesce);
        assert!(old.with_live(|| 1).is_none());
        assert_eq!(room_life.with_live(|| 1), Some(1));
        drop(attempt);
        assert!(Arc::ptr_eq(&book.get(session).unwrap(), &old));
        assert_eq!(*receiver.borrow_and_update(), Phase::Live);
        assert!(lock(&record).is_empty());

        remove_session().committed();
        assert!(book.get(session).is_none());
        assert_eq!(old.phase(), Phase::Retired);
        assert_eq!(*receiver.borrow_and_update(), Phase::Retired);
        assert_eq!(&*lock(&record), &[session]);
        assert_eq!(room_life.phase(), Phase::Live);
    }

    #[test]
    fn deleted_maximum_is_not_reallocated_and_returning_is_actual() {
        let mut c = Connection::open_in_memory().unwrap();
        c.execute_batch("CREATE TABLE sessions(id INTEGER PRIMARY KEY,title TEXT);
                         INSERT INTO sessions VALUES(11,'old')").unwrap();
        let book = book();
        born(&book, EntityKey::Session(11));

        let tx = c.transaction().unwrap();
        let mut delta = SessionDelta::new(true);
        assert_eq!(delta.delete(&tx, EntityKey::Session, "DELETE FROM sessions WHERE id IN (11,12)", []).unwrap(), 1);
        let fence = book.prepare(delta).unwrap();
        tx.commit().unwrap();
        fence.committed();

        let tx = c.transaction().unwrap();
        let mut delta = SessionDelta::new(true);
        let id = book.insert_session(&tx, "title", "?", crate::store::params!["new"]).unwrap();
        assert_eq!(id, 12);
        delta.born(EntityKey::Session(id));
        let fence = book.prepare(delta).unwrap();
        tx.commit().unwrap();
        fence.committed();
        assert!(book.get(EntityKey::Session(11)).is_none());
        assert_eq!(book.get(EntityKey::Session(id)).unwrap().phase(), Phase::Live);
    }
}
