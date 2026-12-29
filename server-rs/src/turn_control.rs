//! Registered turn commands. Only the host owns scheduling, persistence, and signal delivery.
use crate::{
    generation::{OfferTurn, PendingOffer},
    input::{Input, invalid},
    live_inputs::{LiveTarget, idle},
    sessions::MAX_UI_ID,
    store::{Result, V, fail, json},
};
use std::{future::Future, pin::Pin};

pub(crate) const CREATE: &str = "/api/turns";
pub(crate) const CANCEL: &str = "/api/turns/{turn_id}/cancel";
pub(crate) const INPUTS: &str = "/api/turns/{turn_id}/inputs";
pub(crate) const RESUME: &str = "/api/turns/{turn_id}/resume";
pub(crate) const ACCEPT_SUGGESTION: &str = "/api/suggestions/{suggestion_id}/accept";
pub(crate) const CONFIRM_PLAN: &str = "/api/turns/{turn_id}/plan/confirm";

pub(crate) type Action<'a, T> = Pin<Box<dyn Future<Output = Result<T>> + Send + 'a>>;

/// Semantic host operations, not a general-purpose database or execution interface.
pub(crate) trait Host: Send + Sync {
    fn start_new(&self, input: Input) -> Action<'_, V>;
    fn lookup_active_input(&self, turn: i64) -> Action<'_, Option<LiveTarget>>;
    fn admit_input(
        &self,
        target: LiveTarget,
        content: String,
        request: Option<String>,
        refs: V,
    ) -> Action<'_, V>;
    fn resume_interrupted(&self, input: Input) -> Action<'_, V>;
    fn load_pending_offer(&self, key: i64) -> Action<'_, PendingOffer>;
    fn first_active_offer_turn(&self, offer: &PendingOffer) -> Option<OfferTurn>;
    fn append_offer(&self, offer: PendingOffer, target: OfferTurn) -> Action<'_, i64>;
    fn start_offer(&self, offer: PendingOffer) -> Action<'_, i64>;
    fn approve_pending_plan(&self, turn: i64) -> Action<'_, Option<String>>;
    fn decline_pending_plan(&self, turn: i64) -> Action<'_, ()>;
    fn stop_pet(&self, session: i64, turn: i64) -> Action<'_, bool>;
    fn stop_turn(&self, turn: i64, source: String) -> Action<'_, bool>;
}

pub(crate) type Handler = fn(Box<dyn Host>, Input) -> Action<'static, V>;
pub(crate) const ENTRIES: &[(&str, &str, Handler)] = &[
    ("POST", CREATE, create),
    ("POST", CANCEL, cancel),
    ("POST", INPUTS, append_input),
    ("POST", RESUME, resume),
    ("POST", ACCEPT_SUGGESTION, accept_suggestion),
    ("POST", CONFIRM_PLAN, decide_plan),
];

fn detached(work: impl Future<Output = Result> + Send + 'static) -> Action<'static, V> {
    // Once handed off, a dropped HTTP waiter cannot interrupt commit → local job/WS handoff.
    Box::pin(async move {
        tokio::spawn(work)
            .await
            .map_err(|_| fail(500, "轮次请求意外中断"))?
    })
}

fn create(host: Box<dyn Host>, input: Input) -> Action<'static, V> {
    detached(async move { host.start_new(input).await })
}

fn cancel(host: Box<dyn Host>, input: Input) -> Action<'static, V> {
    detached(async move {
        let tid = input.id("turn_id")?;
        let source = input
            .query
            .get("source")
            .map(String::as_str)
            .unwrap_or("unknown")
            .chars()
            .take(80)
            .collect::<String>();
        if source == "pet" {
            // Stop only the exact turn shown in the pet snapshot, never a newer one.
            let sid = input
                .bounds("session_id", 1, MAX_UI_ID)?
                .ok_or_else(|| invalid("query", "session_id", "missing", V::Null))?;
            if !(1..=MAX_UI_ID).contains(&tid) {
                return Err(fail(422, "桌宠轮次编号无效"));
            }
            if !host.stop_pet(sid, tid).await? {
                return Err(fail(409, "该轮次已结束，未发送停止信号"));
            }
            // This is delivery of the stop signal, not a persisted terminal state.
            return Ok(json!({"ok":true,"session_id":sid,"turn_id":tid}));
        }
        Ok(json!({"ok":host.stop_turn(tid, source).await?}))
    })
}

fn append_input(host: Box<dyn Host>, input: Input) -> Action<'static, V> {
    detached(async move {
        let tid = input.id("turn_id")?;
        let body = input.required("content")?.to_owned();
        let request = input
            .text("request_id")?
            .filter(|s| !s.is_empty())
            .map(str::to_owned);
        if request.as_ref().is_some_and(|s| s.len() > 256) {
            return Err(fail(422, "输入编号过长"));
        }
        // Preserve the existing inactive receipt even if the unsent payload has refs or blanks.
        let Some(target) = host.lookup_active_input(tid).await? else {
            return Ok(idle());
        };
        if ["attachments"]
            .iter()
            .any(|k| !input.body[*k].is_null() && !input.body[*k].as_array().is_some_and(Vec::is_empty))
        {
            return Err(fail(409, "补充消息暂不支持附件，请使用排队发送"));
        }
        if body.trim().is_empty() {
            return Err(fail(400, "文本不能为空"));
        }
        host.admit_input(target, body, request, input.body["refs"].clone()).await
    })
}

fn resume(host: Box<dyn Host>, input: Input) -> Action<'static, V> {
    // The host owns permit, validation order, and transactional resume/send checks.
    detached(async move { host.resume_interrupted(input).await })
}

fn accept_suggestion(host: Box<dyn Host>, input: Input) -> Action<'static, V> {
    detached(async move {
        let key = input.id("suggestion_id")?;
        let offer = host.load_pending_offer(key).await?;
        let sid = offer.session();
        let title = offer.title().to_owned();
        let tid = if let Some(target) = host.first_active_offer_turn(&offer) {
            // A stale active target is a conflict, never permission to start a second turn.
            host.append_offer(offer, target).await?
        } else {
            host.start_offer(offer).await?
        };
        Ok(json!({"session_id":sid,"turn_id":tid,"title":title}))
    })
}

fn decide_plan(host: Box<dyn Host>, input: Input) -> Action<'static, V> {
    detached(async move {
        let tid = input.id("turn_id")?;
        let accepted = input
            .boolean("accepted")?
            .ok_or_else(|| invalid("body", "accepted", "missing", input.body.clone()))?;
        // plan-r0108-13：回传服务端真实的权限模式切换结果（plan -> agent），取消时保持 null。
        let (mode, perm_mode) = if accepted {
            ("confirmed", host.approve_pending_plan(tid).await?)
        } else {
            host.decline_pending_plan(tid).await?;
            ("cancelled", None)
        };
        Ok(json!({"ok":true,"mode":mode,"permission_mode":perm_mode}))
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;

    struct StubPlanHost {
        switched: Option<String>,
    }

    impl Host for StubPlanHost {
        fn start_new(&self, _: Input) -> Action<'_, V> { unreachable!() }
        fn lookup_active_input(&self, _: i64) -> Action<'_, Option<LiveTarget>> { unreachable!() }
        fn admit_input(&self, _: LiveTarget, _: String, _: Option<String>, _: V) -> Action<'_, V> { unreachable!() }
        fn resume_interrupted(&self, _: Input) -> Action<'_, V> { unreachable!() }
        fn load_pending_offer(&self, _: i64) -> Action<'_, PendingOffer> { unreachable!() }
        fn first_active_offer_turn(&self, _: &PendingOffer) -> Option<OfferTurn> { unreachable!() }
        fn append_offer(&self, _: PendingOffer, _: OfferTurn) -> Action<'_, i64> { unreachable!() }
        fn start_offer(&self, _: PendingOffer) -> Action<'_, i64> { unreachable!() }
        fn approve_pending_plan(&self, _: i64) -> Action<'_, Option<String>> {
            let out = self.switched.clone();
            Box::pin(async move { Ok(out) })
        }
        fn decline_pending_plan(&self, _: i64) -> Action<'_, ()> {
            Box::pin(async move { Ok(()) })
        }
        fn stop_pet(&self, _: i64, _: i64) -> Action<'_, bool> { unreachable!() }
        fn stop_turn(&self, _: i64, _: String) -> Action<'_, bool> { unreachable!() }
    }

    fn plan_input(accepted: bool) -> Input {
        let mut ids = HashMap::new();
        ids.insert("turn_id".into(), "42".into());
        Input {
            route: CONFIRM_PLAN,
            method: "POST".into(),
            ids,
            query: HashMap::new(),
            body: json!({"accepted": accepted}),
        }
    }

    #[tokio::test]
    async fn decide_plan_returns_permission_mode_only_when_switched() {
        let confirmed = decide_plan(Box::new(StubPlanHost { switched: Some("agent".into()) }), plan_input(true))
            .await
            .unwrap();
        assert_eq!(confirmed, json!({"ok": true, "mode": "confirmed", "permission_mode": "agent"}));

        let unchanged = decide_plan(Box::new(StubPlanHost { switched: None }), plan_input(true))
            .await
            .unwrap();
        assert_eq!(unchanged, json!({"ok": true, "mode": "confirmed", "permission_mode": null}));

        let declined = decide_plan(Box::new(StubPlanHost { switched: Some("agent".into()) }), plan_input(false))
            .await
            .unwrap();
        assert_eq!(declined, json!({"ok": true, "mode": "cancelled", "permission_mode": null}));
    }
}
