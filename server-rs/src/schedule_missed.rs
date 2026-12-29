//! S15 typed plan from a single stored slot. Pure: no clocks, DB, executor, or authority issuer here.
use crate::{session_life::{Phase,SessionLife},store::{V,json}};
use chrono::{DateTime,Datelike,NaiveDateTime,SecondsFormat,TimeDelta,Timelike,Utc};
use std::sync::Arc;

#[path = "schedule_authorization.rs"]
mod authorization;

const GRACE_SECONDS:i64=300; // Legacy default, not a promise about an old profile's overrides.

fn timestamp(text:&str)->Option<DateTime<Utc>> {
    if text.len()>48 {return None;}
    if let Ok(value)=DateTime::parse_from_rfc3339(text) {
        // The original Python ISO decoder rejects leap seconds and year zero.
        if !(1..=9999).contains(&value.year()) || value.nanosecond()>=1_000_000_000 {return None;}
        let utc=value.with_timezone(&Utc);
        // Keep the projected canonical UTC timestamp in the same portable
        // four-digit year range, even when an offset crosses its boundary.
        return (1..=9999).contains(&utc.year()).then_some(utc);
    }
    // Legacy storage also used ISO without an offset. The Python implementation
    // assumes UTC for these, despite an old comment naming the local timezone.
    for fmt in ["%Y-%m-%dT%H:%M:%S%.f","%Y-%m-%d %H:%M:%S%.f"] {
        if let Ok(value)=NaiveDateTime::parse_from_str(text,fmt)
            && (1..=9999).contains(&value.year()) && value.nanosecond()<1_000_000_000
        {
            return Some(value.and_utc());
        }
    }
    None
}
#[derive(Clone,Copy,Debug,PartialEq,Eq)]
enum Case { Future, Normal, Skip, CatchUp }
#[derive(Clone,Copy,Debug,PartialEq,Eq)]
struct Slot { due:DateTime<Utc>, case:Case }
#[derive(Clone,Copy,Debug,PartialEq,Eq)]
enum Timing { Disabled, Invalid, Slot(Slot) }

impl Timing {
    fn from_row(row:&V,now:DateTime<Utc>)->Self {
        match row["enabled"].as_i64() {
            Some(0)=>return Self::Disabled,
            Some(1)=>{},
            _=>return Self::Invalid,
        }
        let policy=&row["missed_policy"];
        let run_once=match (policy.is_null(),policy.as_str()) {
            (true,_)|(_,Some(""|"skip"))=>false,
            (_,Some("run_once"))=>true,
            _=>return Self::Invalid,
        };
        let Some(due)=row["next_run_at"].as_str().and_then(timestamp) else {return Self::Invalid;};
        let late=now.signed_duration_since(due);
        let case=if late<TimeDelta::zero() {Case::Future}
            else if late<=TimeDelta::seconds(GRACE_SECONDS) {Case::Normal}
            else if run_once {Case::CatchUp} else {Case::Skip};
        Self::Slot(Slot {due,case})
    }

    fn missed(self)->&'static str {
        match self {
            Self::Disabled=>"disabled",
            Self::Invalid=>"invalid",
            Self::Slot(slot)=>match slot.case {
                Case::Future=>"not_due",
                Case::Normal=>"scheduled_slot",
                Case::Skip=>"missed_skip",
                Case::CatchUp=>"missed_once",
            }
        }
    }

    fn slot(self)->Option<Slot> {
        if let Self::Slot(slot)=self {Some(slot)} else {None}
    }
}

// These private values must come from a verified host issuer, the exact managed
// session life, and a writer-owned task incarnation/epoch that EVERY edit revokes.
// No constructor or store adapter exists. Requests, enabled bits, copied audit
// rows, and matching SQLite IDs cannot construct a Current or a Grant.
#[derive(Clone)]
struct Current {
    task:i64,
    project:i64,
    session:i64,
    managed_life:Arc<SessionLife>,
    task_revision:Arc<()>,
    active_main_scope:bool,
}
impl Current {
    fn matches(&self,granted:&Self)->bool {
        self.active_main_scope && granted.active_main_scope
            && [self.task,self.project,self.session].into_iter()
                .all(|id| (1..=crate::sessions::MAX_UI_ID).contains(&id))
            && self.task==granted.task && self.project==granted.project && self.session==granted.session
            && Arc::ptr_eq(&self.managed_life,&granted.managed_life) && self.managed_life.phase()==Phase::Live
            && Arc::ptr_eq(&self.task_revision,&granted.task_revision)
    }
}
struct Grant { current:Current, exact:Slot }

// Existing/uncertain evidence can only deny. Missing storage is NOT evidence
// that no claim or send happened. Even KnownEmpty below still needs an atomic
// exact claim before *any* future dispatch; this planner cannot create one.
#[derive(Clone,Copy)]
#[allow(dead_code,reason="V47 has no durable-evidence reader or grant issuer")]
enum ClaimHistory { Unavailable, KnownEmpty, KnownClaim, Uncertain }
#[derive(Clone,Copy,Debug,PartialEq,Eq)]
enum Gate {
    NotRunnable, NoCurrentGrant, WrongScopeOrSlot, MissingVerifiedHistory, NoReplay, NeedsDurableClaim,
}
fn admission(timing:Timing,current:Option<&Current>,authorized:Option<&Grant>,history:ClaimHistory)->Gate {
    let Some(slot)=timing.slot().filter(|s|matches!(s.case,Case::Normal|Case::CatchUp))
        else {return Gate::NotRunnable;};
    if matches!(history,ClaimHistory::KnownClaim|ClaimHistory::Uncertain) {return Gate::NoReplay;}
    let (Some(current),Some(grant))=(current,authorized) else {return Gate::NoCurrentGrant;};
    if grant.exact!=slot || !current.matches(&grant.current) {return Gate::WrongScopeOrSlot;}
    match history {
        ClaimHistory::KnownEmpty=>Gate::NeedsDurableClaim,
        _=>Gate::MissingVerifiedHistory,
    }
}

pub(super) struct PreviewPlan { timing:Timing, admission:Gate }
pub(super) fn preview(row:&V,now:DateTime<Utc>)->PreviewPlan {
    let timing=Timing::from_row(row,now);
    PreviewPlan {timing,admission:admission(timing,None,None,ClaimHistory::Unavailable)}
}
impl PreviewPlan {
    pub(super) fn missed(&self)->V {
        json!({"advisory":true,"status":self.timing.missed(),"grace_seconds":GRACE_SECONDS})
    }
    pub(super) fn reconciliation(&self)->V {
        let slot=self.timing.slot();
        let scenario=match slot.map(|slot|slot.case) {
            Some(Case::Normal)=>"normal_slot",
            Some(Case::Skip)=>"skip_slot",
            Some(Case::CatchUp)=>"one_catch_up",
            _=>"none",
        };
        // Match the actual closed-world preview outcome. This readback method
        // is not a general serialization of hypothetical authority or receipts.
        match self.admission {
            Gate::NotRunnable|Gate::NoCurrentGrant=>json!({
                "version":1,"advisory":true,
                "due_utc":slot.map(|slot|slot.due.to_rfc3339_opts(SecondsFormat::AutoSi,true)),
                "scenario":scenario,"authorization":"unavailable",
                "claim_evidence":"unavailable","action":"observe_only"
            }),
            _=>V::Null,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn status(row:&V,now:DateTime<Utc>)->&'static str {Timing::from_row(row,now).missed()}
    #[test]
    fn fixed_now_checks_instant_and_exact_grace_without_replaying_intervals() {
        let now=timestamp("2026-12-18T05:00:00.000001Z").unwrap();
        let row=|is_enabled,due:&str,policy:&str|json!({"enabled":is_enabled,"next_run_at":due,"missed_policy":policy});
        for (due,policy,expected) in [
            ("2026-12-18T05:00:00.000002Z","skip","not_due"),
            ("2026-12-18T13:00:00.000001+08:00","skip","scheduled_slot"),
            ("2026-12-18T04:55:00.000001+00:00","run_once","scheduled_slot"),
            ("2026-12-18T04:55:00","run_once","missed_once"),
            ("2026-12-18 04:55:00","","missed_skip"),
            ("2025-01-01T00:00:00Z","run_once","missed_once"),
        ] { assert_eq!(status(&row(1,due,policy),now),expected); }
    }

    #[test]
    fn disabled_and_old_empty_policy_differ_from_unknown_or_bad_due() {
        let now=timestamp("2026-12-18T05:00:00Z").unwrap();
        assert_eq!(status(&json!({"enabled":0,"next_run_at":"broken"}),now),"disabled");
        assert_eq!(status(&json!({"enabled":2,"next_run_at":"2026-12-17T05:00:00Z"}),now),"invalid");
        assert_eq!(status(&json!({"enabled":1,"next_run_at":"2026-12-17T05:00:00Z","missed_policy":null}),now),"missed_skip");
        assert_eq!(status(&json!({"enabled":1,"next_run_at":"2026-12-17T05:00:00Z","missed_policy":"maybe"}),now),"invalid");
        assert_eq!(status(&json!({"enabled":1,"next_run_at":"2026-12-17T05:00:60Z"}),now),"invalid");
        assert_eq!(status(&json!({"enabled":1,"next_run_at":null}),now),"invalid");
        assert!(timestamp("9999-12-31T23:45:00-01:00").is_none());
        assert!(timestamp("0001-01-01T00:00:00+01:00").is_none());
    }

    #[test]
    fn same_slot_needs_exact_proof_and_fresh_admission_history() {
        use crate::session_life::{EntityKey,SessionBook};
        let sid=EntityKey::Session(2);
        let one=SessionBook::with_test_entities([sid]);
        let other=SessionBook::with_test_entities([sid]);
        let scope=Current {task:1,project:3,session:2,managed_life:one.get(sid).unwrap(),
                           task_revision:Arc::new(()),active_main_scope:true};
        let at=timestamp("2026-12-18T05:00:00Z").unwrap();
        let slot=Slot {due:at,case:Case::Normal};
        let read=Timing::Slot(slot);
        let signed=Grant {current:scope.clone(),exact:slot};
        let plan=|current:&Current,history|admission(read,Some(current),Some(&signed),history);
        assert_eq!(admission(read,Some(&scope),None,ClaimHistory::KnownEmpty),Gate::NoCurrentGrant);
        assert_eq!(plan(&scope,ClaimHistory::Unavailable),Gate::MissingVerifiedHistory);
        assert_eq!(plan(&scope,ClaimHistory::KnownClaim),Gate::NoReplay);
        assert_eq!(plan(&scope,ClaimHistory::Uncertain),Gate::NoReplay);
        assert_eq!(plan(&scope,ClaimHistory::KnownEmpty),Gate::NeedsDurableClaim);
        for wrong in [
            Current {task_revision:Arc::new(()),..scope.clone()}, // same configured values after any edit
            Current {managed_life:other.get(sid).unwrap(),..scope.clone()}, // reused number
            Current {active_main_scope:false,..scope.clone()}, // archived, side/room, or untrusted role
            Current {project:99,..scope.clone()},
            Current {session:12,..scope.clone()},
        ] { assert_eq!(plan(&wrong,ClaimHistory::KnownEmpty),Gate::WrongScopeOrSlot); }
        let next=Timing::Slot(Slot {due:at+TimeDelta::seconds(1),case:Case::Normal});
        assert_eq!(admission(next,Some(&scope),Some(&signed),ClaimHistory::KnownEmpty),Gate::WrongScopeOrSlot);
        assert_eq!(admission(Timing::Slot(Slot{due:at,case:Case::Skip}),Some(&scope),Some(&signed),ClaimHistory::KnownEmpty),Gate::NotRunnable);
    }

    #[test]
    fn legacy_row_is_only_one_observation_and_never_a_permit() {
        let at=timestamp("2026-12-18T05:00:00Z").unwrap();
        let row=json!({"enabled":1,"next_run_at":"2025-12-17T20:00:00-08:00",
                       "missed_policy":"run_once","last_status":"triggered","authorized":true,"claim_id":8});
        let plan=preview(&row,at);
        assert_eq!(plan.missed()["status"],"missed_once");
        assert_eq!(plan.reconciliation(),json!({
            "version":1,"advisory":true,"due_utc":"2025-12-18T04:00:00Z","scenario":"one_catch_up",
            "authorization":"unavailable","claim_evidence":"unavailable","action":"observe_only"
        }));
    }
}
