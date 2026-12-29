#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn profile_change_cannot_cross_an_entity_life_or_global_feed() {
        let one=EntityKey::Session(1);
        let two=EntityKey::Session(2);
        let book=SessionBook::with_test_entities([one,two]);
        let hub=Hub::with_sessions(book.clone());
        let old=book.get(one).unwrap();
        let c=Connection::open_in_memory().unwrap();
        c.execute_batch("CREATE TABLE t(id INTEGER PRIMARY KEY); INSERT INTO t VALUES(1);").unwrap();
        let mut delta=crate::session_life::SessionDelta::new(true);
        delta.delete(&c,EntityKey::Session,"DELETE FROM t WHERE id=?", [1]).unwrap();
        book.prepare(delta).unwrap().committed();
        let mut delta=crate::session_life::SessionDelta::new(true);
        delta.born(one);
        book.prepare(delta).unwrap().committed();
        let (_,mut current)=hub.subscribe("s1".into(),Some(one)).unwrap();
        let (_,mut neighbor)=hub.subscribe("s2".into(),Some(two)).unwrap();
        let (_,mut global)=hub.subscribe("global".into(),None).unwrap();
        hub.publish_profile_change(1,old,json!({"profile_id":99}));
        hub.publish_profile_change(1,book.get(two).unwrap(),json!({"profile_id":98}));
        assert!(current.try_recv().is_err());
        hub.publish_profile_change(1,book.get(one).unwrap(),json!({"profile_id":7}));
        let frame=current.try_recv().unwrap();
        let data:V=serde_json::from_str(&frame.raw).unwrap();
        assert_eq!(data["event"],"config.changed");
        assert_eq!(data["payload"],json!({"profile_id":7,"session_id":1}));
        assert!(neighbor.try_recv().is_err());
        assert!(global.try_recv().is_err());
    }

    #[test]
    fn goal_receipt_drops_retired_or_wrong_owner_without_global_fanout() {
        let key=EntityKey::Session(8);
        let neighbor=EntityKey::Session(9);
        let book=SessionBook::with_test_entities([key,neighbor]);
        let hub=Hub::with_sessions(book.clone());
        let old=book.get(key).unwrap();
        let c=Connection::open_in_memory().unwrap();
        c.execute_batch("CREATE TABLE t(id INTEGER PRIMARY KEY); INSERT INTO t VALUES(8);").unwrap();
        let mut delta=crate::session_life::SessionDelta::new(true);
        delta.delete(&c,EntityKey::Session,"DELETE FROM t WHERE id=?", [8]).unwrap();
        book.prepare(delta).unwrap().committed();
        let mut delta=crate::session_life::SessionDelta::new(true);
        delta.born(key);
        book.prepare(delta).unwrap().committed();
        let (_,mut current)=hub.subscribe("s8".into(),Some(key)).unwrap();
        let (_,mut other)=hub.subscribe("s9".into(),Some(neighbor)).unwrap();
        let (_,mut global)=hub.subscribe("global".into(),None).unwrap();
        hub.publish_goal_change(8,old,json!({"text":"stale"}));
        hub.publish_goal_change(8,book.get(neighbor).unwrap(),json!({"text":"wrong"}));
        assert!(current.try_recv().is_err());
        hub.publish_goal_change(8,book.get(key).unwrap(),json!({"text":"right","status":"active","turns_used":0}));
        let data:V=serde_json::from_str(&current.try_recv().unwrap().raw).unwrap();
        assert_eq!(data["event"],"goal.updated");
        assert_eq!(data["payload"],json!({"text":"right","status":"active","turns_used":0,"session_id":8}));
        assert!(current.try_recv().is_err());
        assert!(other.try_recv().is_err());
        assert!(global.try_recv().is_err());
    }

    #[test]
    fn managed_cursor_survives_the_only_evictable_channel() {
        let hub = Hub::with_sessions(SessionBook::with_test_entities((1..=65).map(EntityKey::Session)));
        let subscribe = |sid| hub.subscribe(format!("s{sid}"), Some(EntityKey::Session(sid))).unwrap();
        let (old, old_rx) = subscribe(1);
        for _ in 0..7 {
            hub.publish(1, "goal.updated", json!({}));
        }
        drop(old_rx);
        // These 64 subscriptions leave s1 as the sole evictable channel.
        let occupied: Vec<_> = (2..=65).map(subscribe).collect();
        assert_eq!(occupied.len(), 64);
        assert!(!hub.0.lock().unwrap().contains_key("s1"));
        let (scope, _) = subscribe(1);
        assert!(hub.sync(&old, 6).is_none());
        for (last, reset) in [(0, false), (6, true), (7, false), (8, true)] {
            let (frames, current, ack) = hub.sync(&scope, last).unwrap();
            assert!(frames.is_empty());
            assert_eq!(current, 7);
            assert_eq!(ack["payload"]["reset_required"], reset);
        }
        hub.publish(1, "token.delta", json!({"delta":"temporary"}));
        hub.publish(1, "goal.updated", json!({}));
        let (frames, current, ack) = hub.sync(&scope, 6).unwrap();
        assert_eq!(current, 8);
        assert_eq!(frames.len(), 1);
        assert_eq!(frames[0].seq, 8);
        assert_eq!(ack["payload"]["reset_required"], true);
        let (frames, _, ack) = hub.sync(&scope, 7).unwrap();
        assert_eq!(frames[0].seq, 8);
        assert_eq!(ack["payload"]["reset_required"], false);
        hub.publish(65, "goal.updated", json!({}));
        assert_eq!(hub.sync(&occupied[63].0, 0).unwrap().1, 1);
    }

    #[test]
    fn negotiated_cursor_rejects_equal_numbers_across_rings_without_changing_old_wire() {
        let old = Hub::default();
        let (scope, _rx) = old.subscribe("s2".into(), Some(EntityKey::Session(2))).unwrap();
        old.publish(2, "goal.updated", json!({}));
        let (_, _, first) = old.sync_cursor(&scope, Some(0), Some(&V::Null)).unwrap();
        let token = &first["payload"]["cursor_generation"];
        assert_eq!(token.as_str().unwrap().len(), 32);
        assert_eq!(first["payload"]["reset_required"], true);
        let (same, _, ack) = old.sync_cursor(&scope, Some(0), Some(token)).unwrap();
        assert_eq!(same.len(), 1);
        assert_eq!(ack["payload"]["reset_required"], false);
        let fresh = Hub::default();
        let (other, _rr) = fresh.subscribe("s2".into(), Some(EntityKey::Session(2))).unwrap();
        fresh.publish(2, "goal.updated", json!({}));
        fresh.publish(2, "goal.updated", json!({}));
        let (frames, current, ack) = fresh.sync_cursor(&other, Some(1), Some(token)).unwrap();
        assert!(frames.is_empty());
        assert_eq!(current, 2);
        assert_eq!(ack["payload"]["count"], 0);
        assert_eq!(ack["payload"]["reset_required"], true);
        let now = &ack["payload"]["cursor_generation"];
        assert_ne!(now, token);
        let (frames, _, legacy) = fresh.sync(&other, 1).unwrap();
        assert_eq!(frames.len(), 1);
        assert_eq!(legacy["payload"]["reset_required"], false);
        assert!(legacy["payload"].get("cursor_generation").is_none());
        for (last, seen) in [(None, now), (Some(3), now), (Some(1), &V::Null)] {
            let (frames, _, reply) = fresh.sync_cursor(&other, last, Some(seen)).unwrap();
            assert!(frames.is_empty());
            assert_eq!(reply["payload"]["reset_required"], true);
        }
    }

    #[test]
    fn slow_consumers_recover_after_reconnect() {
        let hub = Hub::default();
        let (scope, _rx) = hub.subscribe("s2".into(), Some(EntityKey::Session(2))).unwrap();
        hub.publish(2, "token.delta", json!({"delta":"临时"}));
        for i in 0..502 {
            hub.publish(2, "goal.updated", json!({"text":i}))
        }
        let (a, n, last) = hub.sync(&scope, 1).unwrap();
        assert_eq!(a.len(), 500);
        assert_eq!(n, 502);
        assert_eq!(last["payload"]["reset_required"], true);
        let (a, _, last) = hub.sync(&scope, 500).unwrap();
        assert_eq!(a.len(), 2);
        assert_eq!(last["payload"]["reset_required"], false);
        let (other, _rx) = hub.subscribe("s1".into(), Some(EntityKey::Session(1))).unwrap();
        assert_eq!(hub.sync(&other, 0).unwrap().0.len(), 0);
        assert_eq!(hub.sync(&scope, 503).unwrap().2["payload"]["reset_required"], true);
    }

    #[test]
    fn snapshots_skip_empty_channels_and_limit_slow_readers() {
        let hub = Hub::default();
        hub.notify("r4", "test", &V::Null);
        assert!(hub.0.lock().unwrap().is_empty());
        let (_, mut reader) = hub.subscribe("r4".into(), Some(EntityKey::Room(4))).unwrap();
        for i in 0..12 {
            hub.notify("r4", "sample", &json!({"rev":i}))
        }
        assert!(matches!(
            reader.try_recv(),
            Err(broadcast::error::TryRecvError::Lagged(4))
        ));
        let latest: V = serde_json::from_str(&reader.try_recv().unwrap().raw).unwrap();
        assert_eq!(latest["payload"]["rev"], 4);
    }

    #[test]
    fn absent_and_recreated_epoch_does_not_receive_old_sync_input_or_approval() {
        let hub = Hub::default();
        let (old, _old_rx) = hub.subscribe("s7".into(), Some(EntityKey::Session(7))).unwrap();
        let (next_door, _next_rx) = hub.subscribe("s8".into(), Some(EntityKey::Session(8))).unwrap();
        hub.forget(&std::collections::BTreeSet::from([7]));
        assert!(hub.sync(&old, 0).is_none());
        assert!(!hub.0.lock().unwrap().contains_key("s7"));
        let (new, mut rx) = hub.subscribe("s7".into(), Some(EntityKey::Session(7))).unwrap();
        hub.publish_terminal(&old, 7, json!({"value":"not for the new channel"}));
        assert_eq!(hub.approve_bound(&old, 7, json!({}), |_| ()), None);
        assert!(matches!(rx.try_recv(), Err(broadcast::error::TryRecvError::Empty)));
        assert_eq!(hub.sync(&new, 0).unwrap().1, 0);
        hub.publish_terminal(&new, 7, json!({"value":"synthetic"}));
        assert_eq!(rx.try_recv().unwrap().seq, 1);
        assert_eq!(hub.sync(&next_door, 0).unwrap().1, 0);
        assert_eq!(retired_frame(false), SendResult::Skip);
        assert_eq!(retired_frame(true), SendResult::Close);
    }

    #[test]
    fn untracked_life_poll_delegates_once_with_the_original_context() {
        let mut cx = Context::from_waker(std::task::Waker::noop());
        let mut calls = 0;
        let outcome = poll_with_life(None, &mut cx, |_| {
            calls += 1;
            Poll::Ready(17)
        });
        assert!(matches!(outcome, LifePoll::Transport(Poll::Ready(17))));
        assert_eq!(calls, 1);
        assert!(matches!(transport_life(None, None), Ok(None)));
    }

    #[test]
    fn cancellation_is_scoped_to_the_turn() {
        let jobs = Jobs::default();
        let mut rx = jobs.begin(23, 7);
        assert!(!jobs.stop(12, 7));
        assert!(jobs.stop(23, 7));
        assert_eq!(rx.try_recv(), Ok(()));
        assert!(!jobs.stop(23, 7));
    }
    #[test]
    fn exact_stop_never_retargets_or_chooses_an_ambiguous_turn() {
        let jobs = Jobs::default();
        let _original = jobs.begin(23, 7);
        assert!(jobs.ticket(Some(12), 7).is_none());
        let stale = jobs.ticket(None, 7).unwrap();
        assert!(jobs.matches_exact(&stale, 23, 7));
        let _conflicting = jobs.begin(12, 7);
        assert!(jobs.ticket(None, 7).is_none());
        assert!(!jobs.matches_exact(&stale, 23, 7));
        jobs.finish(12, 7);
        jobs.finish(23, 7);
        let mut newer = jobs.begin(23, 7);
        assert!(!jobs.matches_exact(&stale, 23, 7));
        assert!(!jobs.stop_exact(stale));
        assert_eq!(newer.try_recv(), Err(tokio::sync::oneshot::error::TryRecvError::Empty));
        assert!(jobs.stop_exact(jobs.ticket(Some(23), 7).unwrap()));
        assert_eq!(newer.try_recv(), Ok(()));
    }

    #[test]
    fn global_ping_frame_detected_without_matching_session_commands() {
        assert!(is_ping_event(r#"{"event":"ping","payload":{}}"#));
        assert!(is_ping_event(r#"{ "payload": {}, "event": "ping" }"#));
        assert!(!is_ping_event(r#"{"event":"sync.request","payload":{"last_seq":0}}"#));
        assert!(!is_ping_event(r#"{"event":"approval.response","payload":{"approved":true}}"#));
        assert!(!is_ping_event("not-json"));
    }

    #[test]
    fn evict_idle_channels_removes_only_unsubscribed_stale_channels() {
        let hub = Hub::default();
        let (_scope, _rx) = hub.subscribe("s1".into(), None).unwrap();
        hub.publish(1, "message.created", json!({"id": 1}));
        hub.publish(2, "message.created", json!({"id": 2}));
        {
            let mut map = hub.0.lock().unwrap();
            let old = Instant::now() - Duration::from_secs(600);
            map.get_mut("s1").unwrap().used = old;
            map.get_mut("s2").unwrap().used = old;
        }
        let evicted = hub.evict_idle_channels(Duration::from_secs(300));
        assert!(evicted >= 1);
        let map = hub.0.lock().unwrap();
        assert!(map.contains_key("s1"), "有活跃订阅者的通道不应被回收");
        assert!(!map.contains_key("s2"), "无订阅者且超时空闲的冷通道应被回收");
    }
}
