//! plan-20261217-kernel：测试专用的协议夹具，无网络依赖，不进入服务端构建。
use serde_json::{Value as V, json};
use std::{
    env, fs,
    io::{self, BufRead},
    path::PathBuf,
    thread,
    time::Duration,
};
fn emit(v: V) {
    println!("{v}");
}
fn main() {
    assert_eq!(
        env::args().skip(1).collect::<Vec<_>>(),
        ["-c", "cli_auth_credentials_store=\"file\"", "app-server"]
    );
    let dir = PathBuf::from(env::var_os("CODEX_HOME").unwrap());
    assert_eq!(dir, env::current_dir().unwrap());
    assert!(
        dir.file_name()
            .unwrap()
            .to_string_lossy()
            .starts_with("cc-codex-")
    );
    assert!(env::var_os("CHATCODER_DESKTOP_TOKEN").is_none());
    let path = dir.join("auth.json");
    let scenario = fs::read_to_string(env::current_exe().unwrap().with_extension("scenario"))
        .unwrap_or_default();
    let mut auth: V = fs::read(&path)
        .ok()
        .map(|data| serde_json::from_slice(&data).unwrap())
        .unwrap_or_default();
    let mut initialized = false;
    let mut resumed = false;
    let thread_id = "qa-test-thread";
    let record = dir.join("sessions/2026/12/17/rollout-synthetic-qa-test-thread.jsonl");
    for line in io::stdin().lock().lines() {
        let r: V = serde_json::from_str(&line.unwrap()).unwrap();
        let id = &r["id"];
        let p = &r["params"];
        let method = r["method"].as_str().unwrap();
        if method == "initialized" {
            initialized = true;
            continue;
        }
        assert!(initialized || method == "initialize");
        let result = match method {
            "initialize" => json!({"userAgent":"synthetic"}),
            "account/login/start" => {
                assert!(auth.is_null());
                if p["type"] == "apiKey" {
                    let key = p["apiKey"].as_str().unwrap();
                    assert!(key.starts_with("synthetic-"));
                    auth = json!({"OPENAI_API_KEY":if scenario=="wrong"{"synthetic-bad"}else{key}});
                    fs::write(&path, auth.to_string()).unwrap();
                    json!({"type":"apiKey"})
                } else {
                    let url = if scenario == "host" {
                        "https://auth.openai.com.example.invalid/login"
                    } else {
                        "https://auth.openai.com/synthetic"
                    };
                    let result = if p["type"] == "chatgptDeviceCode" {
                        json!({"type":p["type"],"loginId":"remote","verificationUrl":url,"userCode":"SYNTHETIC"})
                    } else {
                        json!({"type":p["type"],"loginId":"remote","authUrl":url})
                    };
                    emit(json!({"id":id,"result":result}));
                    emit(
                        json!({"method":"account/login/completed","params":{"loginId":"unrelated","success":true}}),
                    );
                    if scenario == "delay" {
                        thread::sleep(Duration::from_secs(1));
                    }
                    auth = json!({"tokens":{"account_id":"sandbox-user","access_token":"synthetic-hidden-value"}});
                    fs::write(&path, auth.to_string()).unwrap();
                    emit(
                        json!({"method":"account/login/completed","params":{"loginId":"remote","success":scenario!="deny"}}),
                    );
                    continue;
                }
            }
            "account/read" => {
                assert!(!auth.is_null());
                let account = if auth["OPENAI_API_KEY"].is_string() {
                    json!({"type":"apiKey"})
                } else {
                    json!({"type":"chatgpt","email":"qa@example.invalid","planType":"test"})
                };
                json!({"account":account})
            }
            "account/rateLimits/read" => {
                if scenario == "delay" {
                    thread::sleep(Duration::from_millis(750));
                }
                if scenario == "empty" {
                    json!({"rateLimits":{}})
                } else {
                    json!({"rateLimits":{"primary":{"usedPercent":92,"resetsAt":1893456000,"windowDurationMins":300},
                       "secondary":{"usedPercent":20},"credits":{"hasCredits":true,"unused":"synthetic-hidden-value"}}})
                }
            }
            "model/list" => {
                assert!(!auth.is_null());
                if p["cursor"].is_null() {
                    json!({"data":[{"hidden":true,"model":"hidden"}],"nextCursor":"next"})
                } else {
                    assert_eq!(p["cursor"], "next");
                    json!({"data":[{"model":"test-member","displayName":"合成模型","isDefault":true,
                        "supportedReasoningEfforts":[{"reasoningEffort":"medium"}],"defaultReasoningEffort":"medium"}]})
                }
            }
            "thread/start" | "thread/resume" => {
                assert_eq!(p["sandbox"], "read-only");
                assert_eq!(p["model"], "test-member");
                assert_eq!(p["approvalPolicy"], "on-request");
                resumed = method == "thread/resume";
                if resumed {
                    assert_eq!(p["threadId"], thread_id);
                    assert_eq!(PathBuf::from(p["path"].as_str().unwrap()), record);
                    assert_eq!(
                        fs::read_to_string(&record).unwrap(),
                        "synthetic-history-only"
                    );
                } else {
                    assert!(!record.exists());
                    fs::create_dir_all(record.parent().unwrap()).unwrap();
                    fs::write(&record, "synthetic-history-only").unwrap();
                }
                if scenario == "slow-prepare" {
                    thread::sleep(Duration::from_millis(850));
                }
                json!({"model":p["model"],"approvalPolicy":p["approvalPolicy"],
                    "sandbox":{"type":if scenario=="unsafe"{"workspaceWrite"}else{"readOnly"}},
                    "thread":{"id":if scenario=="mismatch"{"other"}else{thread_id},"path":record}})
            }
            "turn/start" => {
                assert_eq!(p["threadId"], thread_id);
                let prompt = p["input"][0]["text"].as_str().unwrap();
                if scenario == "summary" {
                    assert!(
                        !resumed
                            && prompt.contains("任务续接摘要")
                            && prompt.contains("第一条任务")
                    );
                }
                if scenario == "resume" {
                    assert!(resumed && prompt == "按原线程继续");
                }
                let who = if auth["OPENAI_API_KEY"].is_string() {
                    "key"
                } else {
                    "device"
                };
                let text = if resumed { "续接" } else { "新建" };
                let delta = |thread: &str, turn: &str, body: &str| {
                    emit(json!({"method":"item/agentMessage/delta",
                    "params":{"threadId":thread,"turnId":turn,"delta":body}}))
                };
                delta("other", "turn", "错误房间");
                delta(thread_id, "wrong", "错误轮次");
                delta(thread_id, "turn", text);
                emit(json!({"id":id,"result":{"turn":{"id":"turn"}}}));
                if scenario == "stop" {
                    thread::sleep(Duration::from_secs(4));
                }
                delta(thread_id, "turn", who);
                emit(
                    json!({"method":"turn/completed","params":{"threadId":thread_id,
                    "turn":{"id":"turn","status":if scenario=="fail"{"failed"}else{"completed"}}}}),
                );
                continue;
            }
            _ => panic!("未知方法"),
        };
        emit(json!({"id":id,"result":result}));
    }
}
