//! 仅在随机私有临时目录运行 git merge-file -p。不调用仓库 hook、提交、覆盖或写索引。
use crate::{git, store::*};
use ring::rand::{SecureRandom, SystemRandom};
use std::{
    fs::{self, OpenOptions},
    io::Write,
    path::PathBuf,
};
fn busy() -> Fault {
    fail(503, "临时文本合并不可用，请手动选择")
}
struct Scratch(PathBuf);
const LABELS: [&str; 3] = ["ours", "base", "theirs"];
impl Scratch {
    fn begin(inputs: [String; 3]) -> Result<Self> {
        let mut random = [0; 16];
        SystemRandom::new().fill(&mut random).map_err(|_| busy())?;
        let dir = std::env::temp_dir().join(format!(
            "chatcoder-diff3-{:032x}",
            u128::from_be_bytes(random)
        ));
        let maker = fs::DirBuilder::new();
        #[cfg(unix)]
        let maker = {
            use std::os::unix::fs::DirBuilderExt;
            let mut maker = maker;
            maker.mode(0o700);
            maker
        };
        maker.create(&dir).map_err(|_| busy())?;
        let value = Self(dir);
        for (label, text) in LABELS.into_iter().zip(inputs) {
            let mut f = OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(value.0.join(label))
                .map_err(|_| busy())?;
            f.write_all(text.as_bytes()).map_err(|_| busy())?;
        }
        Ok(value)
    }
}
impl Drop for Scratch {
    fn drop(&mut self) {
        for name in LABELS {
            let _ = fs::remove_file(self.0.join(name));
        }
        let _ = fs::remove_dir(&self.0);
    }
}
pub async fn merge(inputs: [String; 3]) -> Result<(String, bool)> {
    let dir = tokio::task::spawn_blocking(move || Scratch::begin(inputs))
        .await
        .map_err(|_| busy())??;
    let (status, bytes) = git::merge_text(&dir.0).await?;
    let txt = String::from_utf8(bytes).map_err(|_| busy())?;
    Ok((txt, status != 0))
}
