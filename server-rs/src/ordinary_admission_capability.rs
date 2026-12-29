pub(crate) fn descriptor() -> serde_json::Value {
    serde_json::json!({
        "abi": 1, "state":"compiled_disabled", "schema_abi":1,
        "ordinary_jobs_operational":false, "step_covered":false,
        "workflow_pool_covered":false, "whole_session_stop":false
    })
}

