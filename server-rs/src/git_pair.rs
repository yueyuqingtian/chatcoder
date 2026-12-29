//! plan-20261216-native-qa：只读预览的元数据与对象读取仍是前后依赖；只重叠进程启动。
//! 不能先拿一把锁再等另一把；一次保留两份配额，繁忙时沿用逐条串行的读法。
use super::{CAP, Fault, LIMIT, Path, Payload, Result, bounded, capture_reserved, fail, run};
use tokio::sync::oneshot;

const OBJECTS: &[&str] = &["cat-file", "--batch"];

fn checked(pair: Result<(i32, Vec<u8>)>) -> Result<Vec<u8>> {
    let (status, data) = pair?;
    if status == 0 {
        Ok(data)
    } else {
        Err(fail(400, "Git 查询失败"))
    }
}

pub(crate) async fn metadata_then_objects<T>(
    root: &Path,
    args: &[&str],
    max: u64,
    prepare: impl FnOnce(Result<String>) -> Result<(T, Vec<u8>)>,
) -> Result<(T, Result<Vec<u8>>)> {
    let Ok(permits) = LIMIT.try_acquire_many(2) else {
        let (item, request) = prepare(run(root, args).await)?;
        let out = if request.is_empty() {
            Ok(vec![])
        } else {
            bounded(root, OBJECTS, Some(&request), max).await
        };
        return Ok((item, out));
    };
    let (tx, rx) = oneshot::channel();
    let inspect = async {
        let bytes = checked(
            capture_reserved(root, args, Payload::Plain(None), CAP, false, None, &permits).await,
        );
        let text = bytes.map(|v| String::from_utf8_lossy(&v).into_owned());
        let (item, request) = prepare(text)?;
        let empty = request.is_empty();
        // 即使另一侧在启动时失败也优先返回当前元数据错误。
        let _ = tx.send(request);
        Ok::<_, Fault>((item, empty))
    };
    let fetch = async {
        let out = capture_reserved(
            root,
            OBJECTS,
            Payload::Delayed(rx),
            max,
            false,
            None,
            &permits,
        )
        .await;
        Ok::<_, Fault>(checked(out))
    };
    let ((item, empty), out) = tokio::try_join!(biased;inspect,fetch)?;
    Ok((item, if empty { Ok(vec![]) } else { out }))
}
