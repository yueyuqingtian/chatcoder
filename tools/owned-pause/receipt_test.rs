#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn isolated_receipt() {
        let data: Value = serde_json::from_str(include_str!("receipt.json")).unwrap();
        let sent = &data["sent"];
        let reply = &data["reply"];
        assert_eq!(
            status_sample(sent, reply),
            Some(json!({"line":4,"sequence":data["value"]}))
        );
        for path in [
            "/id",
            "/scope/session",
            "/scope/project",
            "/scope/actor",
            "/scope/profile",
            "/scope/generation",
            "/handle",
            "/sample/id",
            "/sample/viewEpoch",
            "/sample/pause",
            "/report/connected",
            "/report/paused",
            "/ok",
            "/sample/line",
            "/sample/sequence",
        ] {
            let mut bad = reply.clone();
            *bad.pointer_mut(path).unwrap() = Value::Null;
            assert!(status_sample(sent, &bad).is_none(), "{path}");
        }
        let mut bad = reply.clone();
        bad["sample"]["expression"] = json!("sequence");
        assert!(status_sample(sent, &bad).is_none());
        let mut bad = sent.clone();
        bad["op"] = json!("close");
        assert!(status_sample(&bad, reply).is_none());
    }
}
