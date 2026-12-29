/// Loaded through the host from the pending suggestion, never from request fields.
pub(crate) struct PendingOffer(crate::live_inputs::Suggestion);
impl PendingOffer {
    pub(crate) fn session(&self) -> i64 {
        self.0.sid
    }

    pub(crate) fn title(&self) -> &str {
        &self.0.title
    }
}

/// Existing active turn as observed for this offer's persisted session. Both IDs stay private.
pub(crate) struct OfferTurn {
    sid: i64,
    tid: i64,
}

// This adapter is trusted in-process host code; no App, Db, Jobs, or Engine reaches the
// registered command handlers. The established generation runtime stays behind start_new.
struct TurnControlHost {
    app: App,
}
pub(crate) fn turn_control_host(app: &App) -> Box<dyn crate::turn_control::Host> {
    Box::new(TurnControlHost { app: app.clone() })
}
impl crate::turn_control::Host for TurnControlHost {
    fn start_new(&self, mut input: Input) -> crate::turn_control::Action<'_, V> {
        input.route = crate::turn_control::CREATE;
        Box::pin(launch(&self.app, input, None))
    }

    fn lookup_active_input(
        &self, tid: i64,
    ) -> crate::turn_control::Action<'_, Option<crate::live_inputs::LiveTarget>> {
        Box::pin(crate::live_inputs::lookup_active(&self.app, tid))
    }

    fn admit_input(
        &self, target: crate::live_inputs::LiveTarget, body: String, request: Option<String>, refs: V,
    ) -> crate::turn_control::Action<'_, V> {
        Box::pin(crate::live_inputs::admit(&self.app, target, body, request, refs))
    }

    fn resume_interrupted(&self, mut input: Input) -> crate::turn_control::Action<'_, V> {
        input.route = crate::turn_control::RESUME;
        Box::pin(launch(&self.app, input, None))
    }

    fn load_pending_offer(&self, key: i64) -> crate::turn_control::Action<'_, PendingOffer> {
        Box::pin(async move {
            self.app
                .db
                .run(false, move |c| crate::live_inputs::Suggestion::load(c, key))
                .await
                .map(PendingOffer)
        })
    }

    fn first_active_offer_turn(&self, offer: &PendingOffer) -> Option<OfferTurn> {
        let sid = offer.0.sid;
        self.app.jobs.session(sid).first().copied().map(|tid| OfferTurn { sid, tid })
    }

    fn append_offer(
        &self, offer: PendingOffer, target: OfferTurn,
    ) -> crate::turn_control::Action<'_, i64> {
        Box::pin(async move {
            let OfferTurn { sid, tid } = target;
            if sid != offer.0.sid {
                return Err(fail(409, "建议所属会话错误"));
            }
            // in_turn only acknowledges a transactional append to this exact active turn.
            crate::live_inputs::in_turn(&self.app, tid, offer.0).await?;
            Ok(tid)
        })
    }

    fn start_offer(&self, offer: PendingOffer) -> crate::turn_control::Action<'_, i64> {
        Box::pin(async move {
            let offer = offer.0;
            // Keep suggestion semantics: this is not CREATE, whose binding/supersede rules differ.
            let input = Input {
                route: crate::turn_control::ACCEPT_SUGGESTION,
                method: "POST".into(),
                ids: Default::default(),
                query: Default::default(),
                body: json!({"session_id":offer.sid,"content":offer.text.as_str()}),
            };
            let turn = launch(&self.app, input, Some(offer)).await?;
            Ok(crate::prefix::id(&turn["id"]))
        })
    }

    fn approve_pending_plan(&self, tid: i64) -> crate::turn_control::Action<'_, Option<String>> {
        Box::pin(plan::approve_pending(&self.app, tid))
    }

    fn decline_pending_plan(&self, tid: i64) -> crate::turn_control::Action<'_, ()> {
        Box::pin(plan::decline_pending(&self.app, tid))
    }

    fn stop_pet(&self, sid: i64, tid: i64) -> crate::turn_control::Action<'_, bool> {
        Box::pin(async move {
            let jobs = self.app.jobs.clone();
            let (ticket, _) = jobs.capture_stop(Some(sid), tid);
            let signal = jobs.clone();
            // Even an absent or ambiguous ingress ticket still goes through
            // the writer lane first, preserving read-only/closing precedence.
            // If commit succeeds, only this original sender can be signalled.
            self.app.db.run_then(
                true,
                move |c| reserve_pet_stop_exact(c, &jobs, sid, tid, ticket),
                move |ticket| signal.stop_exact(ticket),
            ).await
        })
    }

    fn stop_turn(&self, tid: i64, source: String) -> crate::turn_control::Action<'_, bool> {
        Box::pin(cancel_exact(&self.app, None, tid, source))
    }
}

fn reserve_pet_stop_exact(
    c: &Connection,
    jobs: &crate::ws::Jobs,
    sid: i64,
    tid: i64,
    ticket: Option<crate::ws::StopTicket>,
) -> Result<crate::ws::StopTicket> {
    if c.is_autocommit() {
        return Err(fail(500, "停止请求须在事务内确认"));
    }
    let missing = || fail(409, "该轮次已停止或不属于当前会话");
    let ticket = ticket.filter(|t| jobs.matches_exact(t, sid, tid)).ok_or_else(missing)?;
    // Keep the pet's distinct unique-running and duplicate-audit checks and
    // unversioned source receipt. This is not the ordinary exact resume fence.
    crate::sessions::reserve_pet_stop(c, sid, tid)?;
    if !jobs.matches_exact(&ticket, sid, tid) {
        // An observed handover before commit rolls back the audit as well.
        return Err(missing());
    }
    Ok(ticket)
}

fn reserve_exact_cancel_scoped(
    c: &Connection,
    jobs: &crate::ws::Jobs,
    expected_sid: Option<i64>,
    tid: i64,
    source: &str,
    ticket: Option<crate::ws::StopTicket>,
    initially_unregistered: bool,
    socket: Option<&crate::ws::SocketAuthority>,
) -> Result<Option<crate::ws::StopTicket>> {
    if c.is_autocommit() {
        return Err(fail(500, "停止请求须在事务内确认"));
    }
    if socket.is_some_and(|scope| !scope.is_live()) {
        return Ok(None);
    }
    // HTTP must resolve the real session in the writer, including for missing
    // or inactive turns. An absent row must never create an orphan audit record.
    let row = c.query_row(
        "SELECT session_id,status='running' AND NOT inherited FROM turns
         WHERE id=?1 AND (?2 IS NULL OR session_id=?2)",
        params![tid, expected_sid],
        |r| Ok((r.get::<_, i64>(0)?, r.get::<_, bool>(1)?)),
    ).optional()?;
    let Some((sid, eligible)) = row else {
        return if expected_sid.is_some() { Ok(None) } else { Err(fail(404, "turn 不存在")) };
    };
    if !eligible {
        return Ok(None);
    }
    let Some(ticket) = ticket else {
        // Preserve only the old HTTP pre-attachment audit fence. An absent
        // registration is not a sender lease and cannot carry the exact contract.
        if expected_sid.is_none() && initially_unregistered && !jobs.has_registration(tid) {
            let source: String = source.chars().take(80).collect();
            c.execute(
                "INSERT INTO audit_logs(session_id,turn_id,action,detail)
                 SELECT ?1,?2,'turn.cancel',?3 WHERE NOT EXISTS(
                   SELECT 1 FROM audit_logs WHERE session_id=?1 AND turn_id=?2 AND action='turn.cancel'
                 )",
                params![sid, tid, json!({"source":source})],
            )?;
        }
        return Ok(None);
    };
    if !jobs.matches_exact(&ticket, sid, tid) {
        return Ok(None);
    }
    if !crate::live_inputs::has_exact_cancel(c, sid, tid)? {
        // Recheck immediately before recording. No runtime lock is held across
        // database work; any later delivery still compares the original ticket.
        if !jobs.matches_exact(&ticket, sid, tid)
            || socket.is_some_and(|scope| !scope.is_live())
        {
            return Ok(None);
        }
        let source: String = source.chars().take(80).collect();
        c.execute(
            "INSERT INTO audit_logs(session_id,turn_id,action,detail) VALUES(?,?,'turn.cancel',?)",
            params![sid, tid, json!({"source":source,"contract":crate::live_inputs::EXACT_CANCEL_CONTRACT})],
        )?;
    }
    Ok(Some(ticket))
}

#[cfg(test)]
fn reserve_exact_cancel(
    c: &Connection, jobs: &crate::ws::Jobs, expected_sid: Option<i64>,
    tid: i64, source: &str, ticket: Option<crate::ws::StopTicket>, initially_unregistered: bool,
) -> Result<Option<crate::ws::StopTicket>> {
    reserve_exact_cancel_scoped(c, jobs, expected_sid, tid, source, ticket, initially_unregistered, None)
}

/// A true result confirms delivery of the local signal only, not a terminal
/// write or remote cancellation. Only the captured sender is eligible.
pub(super) async fn cancel_exact(
    app: &App,
    expected_sid: Option<i64>,
    tid: i64,
    source: String,
) -> Result<bool> {
    cancel_exact_inner(app, expected_sid, tid, source, None).await
}

pub(crate) async fn cancel_exact_ws(
    app: &App, scope: crate::ws::SocketAuthority, sid: i64, tid: i64,
) -> Result<bool> {
    cancel_exact_inner(app, Some(sid), tid, "ws".into(), Some(scope)).await
}

async fn cancel_exact_inner(
    app: &App, expected_sid: Option<i64>, tid: i64, source: String,
    socket: Option<crate::ws::SocketAuthority>,
) -> Result<bool> {
    if socket.as_ref().is_some_and(|scope| !scope.is_live()) {
        return Ok(false);
    }
    let jobs = app.jobs.clone();
    let (ticket, initially_unregistered) = jobs.capture_stop(expected_sid, tid);
    if expected_sid.is_some() && ticket.is_none() {
        return Ok(false);
    }
    let deliver = jobs.clone();
    let writer_socket = socket.clone();
    app.db.run_then(
        true,
        move |c| reserve_exact_cancel_scoped(
            c, &jobs, expected_sid, tid, &source, ticket, initially_unregistered,
            writer_socket.as_ref(),
        ),
        move |ticket| ticket.is_some_and(|ticket| match socket {
            // Only the original live socket entity can use the exact Jobs
            // ticket. A post-commit retirement wins local delivery at its gate.
            Some(scope) => scope.with_live(|| deliver.stop_exact(ticket)).unwrap_or(false),
            None => deliver.stop_exact(ticket),
        }),
    ).await
}

