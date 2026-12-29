//! Bounded comparison of committed objects only. Legacy worktree overlays and merge writes are separate.
pub(crate) const ROUTE: &str = "/api/projects/worktrees/{worktree_project_id}/merge/file-readonly";
pub(crate) const BODY_LIMIT: usize = 4096;

use crate::{merge_frame, store::*};

#[derive(Clone, Copy)]
enum Direction {
    ToMain,
    FromMain,
}
impl Direction {
    fn label(self) -> &'static str {
        match self {
            Self::ToMain => "to_main",
            Self::FromMain => "from_main",
        }
    }
    fn sides<T>(self, main: T, worktree: T) -> (T, T) {
        match self {
            Self::ToMain => (main, worktree),
            Self::FromMain => (worktree, main),
        }
    }
}

struct Request {
    path: String,
    direction: Direction,
    repo: String,
}
impl Request {
    fn decode(data: &[u8]) -> Result<Self> {
        if data.len() > BODY_LIMIT {
            return Err(fail(413, "文件对照请求过大"));
        }
        let q = Self::object(data)?;
        if q.path.len() > 1024 || q.repo.len() > 512 || q.path.split('/').count() > 12
            || q.repo.split('/').count() > 12
        {
            return Err(fail(413, "对照路径超过限制"));
        }
        merge_frame::path_ok(&q.path)?;
        if q.repo != "." {
            merge_frame::path_ok(&q.repo)?;
        }
        Ok(q)
    }

    // Only a flat object of three strings is accepted. Let the existing JSON parser
    // decode each string, retaining duplicate field detection without a new dependency.
    fn object(mut data: &[u8]) -> Result<Self> {
        fn malformed() -> Fault { fail(422, "需要指定相对文件、对照方向与仓库") }
        fn ws(data: &mut &[u8]) {
            *data = &data[data.iter().position(|b| !matches!(b, b' ' | b'\t' | b'\r' | b'\n')).unwrap_or(data.len())..];
        }
        fn token(data: &mut &[u8], sep: u8) -> Result<()> {
            ws(data);
            if data.first() != Some(&sep) { return Err(malformed()); }
            *data = &data[1..];
            Ok(())
        }
        fn string(data: &mut &[u8]) -> Result<String> {
            ws(data);
            if data.first() != Some(&b'"') { return Err(malformed()); }
            let mut decoder = serde_json::Deserializer::from_slice(data).into_iter::<String>();
            let value = decoder.next().ok_or_else(malformed)?.map_err(|_| malformed())?;
            *data = &data[decoder.byte_offset()..];
            Ok(value)
        }
        token(&mut data, b'{')?;
        let (mut path, mut direction, mut repo) = (None, None, None);
        for field in 0..3 {
            if field != 0 { token(&mut data, b',')?; }
            let key = string(&mut data)?;
            token(&mut data, b':')?;
            let value = string(&mut data)?;
            match key.as_str() {
                "path" if path.is_none() => path = Some(value),
                "repo" if repo.is_none() => repo = Some(value),
                "direction" if direction.is_none() => direction = Some(match value.as_str() {
                    "to_main" => Direction::ToMain,
                    "from_main" => Direction::FromMain,
                    _ => return Err(malformed()),
                }),
                _ => return Err(malformed()),
            }
        }
        token(&mut data, b'}')?;
        ws(&mut data);
        if !data.is_empty() { return Err(malformed()); }
        Ok(Self { path:path.ok_or_else(malformed)?, direction:direction.ok_or_else(malformed)?,
            repo:repo.ok_or_else(malformed)? })
    }
}

pub(crate) async fn handle(app: &crate::App, id: Option<&str>, data: &[u8]) -> Result {
    let id = id.and_then(|s| s.parse::<i64>().ok()).filter(|n| *n > 0)
        .ok_or_else(|| fail(422, "无效工作树标识"))?;
    let q = Request::decode(data)?;
    #[cfg(windows)]
    return win::compare(app, id, q).await;
    #[cfg(not(windows))]
    {
        let _ = (app, id, q);
        Err(fail(503, "此宿主未提供可信的提交对象对照"))
    }
}

#[cfg(windows)]
mod win {
    use super::*;
    use crate::{desktop_git, files, git, room_relay_owner::PinnedProjectRoot};
    use ring::digest::{Context, SHA1_FOR_LEGACY_USE_ONLY, SHA256};
    use std::{
        collections::BTreeMap,
        fs::{self, File, OpenOptions},
        io::{self, Read},
        os::windows::{fs::{MetadataExt, OpenOptionsExt}, io::AsRawHandle},
        path::{Component, Path, PathBuf, Prefix},
        time::Duration,
    };
    use tokio::sync::Semaphore;
    use windows_sys::Win32::Storage::FileSystem::{
        BY_HANDLE_FILE_INFORMATION, FILE_ATTRIBUTE_REPARSE_POINT, FILE_FLAG_OPEN_REPARSE_POINT,
        FILE_FLAG_BACKUP_SEMANTICS, FILE_READ_ATTRIBUTES, FILE_SHARE_READ, FILE_SHARE_WRITE, GetFileInformationByHandle,
    };

    const BLOB_LIMIT: u64 = 256 * 1024;
    const METADATA_LIMIT: u64 = 64 * 1024;
    const TREE_ITEMS: usize = 32_768;
    static REQUESTS: Semaphore = Semaphore::const_new(2);
    static DISK: Semaphore = Semaphore::const_new(2);

    fn denied() -> Fault { fail(403, "不能核对本机已登记工作树的仓库归属") }
    fn changed() -> Fault { fail(409, "无法确认已提交的工作树版本，请刷新后重试") }
    fn large() -> Fault { fail(413, "文件或仓库元数据超过本次对照上限") }

    #[derive(Clone, PartialEq, Eq)]
    struct Roots {
        main: String,
        worktree: String,
        parent: i64,
    }
    async fn registered(db: &Db, id: i64) -> Result<Roots> {
        db.run(false, move |c| {
            c.query_row(
                "SELECT p.path,w.path,p.id FROM projects w JOIN projects p ON p.id=w.parent_project_id
                 WHERE w.id=? AND w.is_worktree=1 AND w.archived=0 AND p.is_worktree=0 AND p.archived=0",
                [id],
                |r| Ok(Roots { main: r.get(0)?, worktree: r.get(1)?, parent: r.get(2)? }),
            ).optional()?.ok_or_else(|| fail(404, "找不到活动工作树或所属项目"))
        }).await
    }

    fn normal_path(path: &Path) -> bool {
        let mut components = path.components();
        matches!(components.next(), Some(Component::Prefix(p)) if matches!(p.kind(), Prefix::Disk(_)))
            && matches!(components.next(), Some(Component::RootDir))
            && components.all(|p| matches!(p, Component::Normal(s) if s.to_str().is_some_and(normal_name)))
    }
    fn normal_name(s: &str) -> bool {
        let device = s.split('.').next().unwrap_or_default().trim_end_matches(' ').to_ascii_uppercase();
        !s.is_empty() && !s.ends_with(['.', ' '])
            && !s.contains([':', '/', '\\', '"', '<', '>', '|', '?', '*'])
            && !s.chars().any(char::is_control)
            && !matches!(device.as_str(), "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$" | "CLOCK$")
            && !device.strip_prefix("COM").or_else(|| device.strip_prefix("LPT"))
                .is_some_and(|n| matches!(n, "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³"))
    }
    fn pin(path: &Path) -> Result<PinnedProjectRoot> {
        if !normal_path(path) { return Err(denied()); }
        PinnedProjectRoot::open(&files::plain(path)).ok_or_else(denied)
    }
    fn pin_file(path: &Path) -> Result<File> {
        let file = OpenOptions::new().read(true).share_mode(FILE_SHARE_READ)
            .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT).open(path).map_err(|_| denied())?;
        let meta = file.metadata().map_err(|_| denied())?;
        let mut id = BY_HANDLE_FILE_INFORMATION::default();
        // SAFETY: this exact owned file handle and initialized result stay live for the call.
        if unsafe { GetFileInformationByHandle(file.as_raw_handle(), &mut id) } == 0
            || !meta.is_file() || (meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT) != 0
            || id.nNumberOfLinks != 1
        { return Err(denied()); }
        Ok(file)
    }
    fn pin_present_child(path: &Path, files: &mut Vec<File>) -> Result<()> {
        match fs::symlink_metadata(path) {
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(()),
            Ok(meta) if meta.is_dir() && meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT == 0 => {},
            _ => return Err(denied()),
        }
        // The already pinned parent is fixed. Keep the existing child from being
        // replaced, without reopening all of the common Git directory's ancestors.
        let file = OpenOptions::new().access_mode(FILE_READ_ATTRIBUTES)
            .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE)
            .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
            .open(path).map_err(|_| denied())?;
        let meta = file.metadata().map_err(|_| denied())?;
        if !meta.is_dir() || meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return Err(denied());
        }
        files.push(file);
        Ok(())
    }

    fn read_small(path: &Path, max: u64) -> Result<(File, String)> {
        let mut file = pin_file(path)?;
        if file.metadata().map_err(|_| denied())?.len() > max { return Err(large()); }
        let mut data = Vec::new();
        (&mut file).take(max + 1).read_to_end(&mut data).map_err(|_| denied())?;
        if data.len() as u64 > max { return Err(large()); }
        Ok((file, String::from_utf8(data).map_err(|_| denied())?))
    }
    fn absent(path: &Path) -> Result<()> {
        if fs::symlink_metadata(path).is_err_and(|e| e.kind() == io::ErrorKind::NotFound) {
            Ok(())
        } else {
            Err(denied())
        }
    }
    fn optional_pin(path: &Path, files: &mut Vec<File>) -> Result<()> {
        match fs::symlink_metadata(path) {
            Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(()),
            Ok(_) => { files.push(pin_file(path)?); Ok(()) }
            Err(_) => Err(denied()),
        }
    }

    // Normalize the small pointer payload without opening its stated target. Only the result
    // congruent with an already chosen side/common directory is ever opened.
    fn pointer(text: &str, prefix: &str, containing: &Path) -> Result<PathBuf> {
        let text = text.strip_prefix(prefix).ok_or_else(denied)?;
        let text = text.strip_suffix("\r\n").or_else(|| text.strip_suffix('\n')).unwrap_or(text);
        if text.is_empty() || text.trim() != text || text.chars().any(char::is_control) {
            return Err(denied());
        }
        let raw = Path::new(text);
        let mut out = if raw.is_absolute() {
            let mut s = raw.components();
            match (s.next(), s.next()) {
                (Some(Component::Prefix(p)), Some(Component::RootDir))
                    if matches!(p.kind(), Prefix::Disk(_)) => {},
                _ => return Err(denied()),
            }
            PathBuf::new()
        } else {
            containing.to_owned()
        };
        for part in raw.components() {
            match part {
                Component::Prefix(p) if raw.is_absolute() => out.push(p.as_os_str()),
                Component::RootDir if raw.is_absolute() => out.push("\\"),
                Component::Normal(p) if p.to_str().is_some_and(normal_name) => out.push(p),
                Component::ParentDir if out.file_name().is_some() => { out.pop(); }
                Component::CurDir => {},
                _ => return Err(denied()),
            }
        }
        if !normal_path(&out) { return Err(denied()); }
        Ok(out)
    }

    // Read only conventional Git-generated configuration. Reject ambiguous syntax (including
    // continuations and quoted values) instead of trying to implement Git's entire config grammar.
    fn config_ok(input: &str) -> bool {
        if input.contains(['\\', '\0']) { return false; }
        let mut section = "";
        let mut formats = 0;
        let mut bares = 0;
        for line in input.lines() {
            let s = line.trim_matches([' ', '\t']);
            if s.is_empty() || s.starts_with(['#', ';']) { continue; }
            if s.chars().any(|c| c.is_control() && c != '\t') { return false; }
            if let Some(header) = s.strip_prefix('[').and_then(|v| v.strip_suffix(']')) {
                if matches!(header, "core" | "extensions" | "user") {
                    section = header;
                } else if let Some((name, quoted)) = header.split_once(" \"") {
                    let Some(sub) = quoted.strip_suffix('"') else { return false; };
                    if !matches!(name, "remote" | "branch") || sub.is_empty() || sub.contains('"') {
                        return false;
                    }
                    section = name;
                } else {
                    return false;
                }
                continue;
            }
            let Some((key, value)) = s.split_once('=') else { return false; };
            let (key, value) = (key.trim_matches([' ', '\t']), value.trim_matches([' ', '\t']));
            if value.is_empty() || value.contains(['"', '#', ';']) { return false; }
            let allowed = match (section, key) {
                ("core", "repositoryformatversion") => {
                    formats += 1;
                    matches!(value, "0" | "1")
                }
                ("core", "bare") => { bares += 1; value == "false" }
                ("core", "filemode" | "logallrefupdates" | "ignorecase" | "symlinks" | "precomposeunicode"
                    | "protectntfs" | "protecthfs") => matches!(value, "true" | "false"),
                ("core", "autocrlf") => matches!(value, "true" | "false" | "input"),
                ("core", "eol") => matches!(value, "lf" | "crlf" | "native"),
                ("extensions", "objectformat") => matches!(value, "sha1" | "sha256"),
                ("remote", "url" | "fetch" | "pushurl" | "push" | "tagopt")
                | ("branch", "remote" | "merge" | "rebase" | "pushremote")
                | ("user", "name" | "email") => true,
                _ => false,
            };
            if !allowed { return false; }
        }
        formats == 1 && bares == 1
    }

    fn oid(s: &str) -> bool {
        merge_frame::hash(s).is_ok() && s.bytes().all(|b| !b.is_ascii_uppercase())
    }
    fn head_ref(text: &str) -> bool {
        let s = text.strip_suffix("\r\n").or_else(|| text.strip_suffix('\n')).unwrap_or(text);
        oid(s) || s.strip_prefix("ref: refs/heads/").is_some_and(|name| {
            name.len() <= 512 && name.split('/').count() <= 12
                && name.split('/').all(|n| normal_name(n) && !n.starts_with('.')
                    && !n.ends_with(".lock") && !n.contains("..") && !n.contains('@'))
        })
    }

    type Topology = BTreeMap<PathBuf, (u32, u64, u64)>;
    fn walk(base: &Path, root: &Path, required: bool, out: &mut Topology) -> Result<()> {
        let mut folders = vec![(root.to_owned(), 0)];
        while let Some((dir, depth)) = folders.pop() {
            if depth > 16 { return Err(large()); }
            let meta = match fs::symlink_metadata(&dir) {
                Ok(meta) => meta,
                Err(e) if !required && depth == 0 && e.kind() == io::ErrorKind::NotFound => return Ok(()),
                Err(_) => return Err(denied()),
            };
            if !meta.is_dir() || meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
                return Err(denied());
            }
            out.insert(dir.strip_prefix(base).map_err(|_| denied())?.to_owned(),
                (meta.file_attributes(), meta.file_size(), meta.last_write_time()));
            for entry in fs::read_dir(&dir).map_err(|_| denied())? {
                if out.len() >= TREE_ITEMS { return Err(large()); }
                let entry = entry.map_err(|_| denied())?;
                let name = entry.file_name();
                let n = name.to_str().filter(|s| normal_name(s)).ok_or_else(denied)?;
                let path = entry.path();
                let meta = fs::symlink_metadata(&path).map_err(|_| denied())?;
                let attr = meta.file_attributes();
                if attr & FILE_ATTRIBUTE_REPARSE_POINT != 0
                    || !(meta.is_dir() || meta.is_file())
                    || n.ends_with(".lock") || n.ends_with(".promisor")
                { return Err(denied()); }
                out.insert(path.strip_prefix(base).map_err(|_| denied())?.to_owned(),
                    (attr, meta.file_size(), meta.last_write_time()));
                if meta.is_dir() { folders.push((path, depth + 1)); }
            }
        }
        Ok(())
    }

    struct Proof {
        main: PathBuf,
        worktree: PathBuf,
        common: PathBuf,
        private: PathBuf,
        dirs: Vec<PinnedProjectRoot>,
        _files: Vec<File>,
        tree: Topology,
    }
    impl Proof {
        fn open(roots: Roots, repo: String) -> Result<Self> {
            let parent = PathBuf::from(roots.main);
            let tree = PathBuf::from(roots.worktree);
            let mut dirs = vec![pin(&parent)?, pin(&tree)?];
            let (main, worktree) = if repo == "." { (parent, tree) }
                else { let p = Path::new(&repo); (parent.join(p), tree.join(p)) };
            if main == worktree { return Err(denied()); }
            dirs.push(pin(&main)?);
            dirs.push(pin(&worktree)?);
            let common = main.join(".git");
            dirs.push(pin(&common)?);
            let link = worktree.join(".git");
            let (link_file, link_text) = read_small(&link, 4096)?;
            let private = pointer(&link_text, "gitdir: ", &worktree)?;
            let slots = common.join("worktrees");
            if private.parent() != Some(slots.as_path()) || private.file_name().is_none() {
                return Err(denied());
            }
            dirs.push(pin(&private)?);
            let (common_file, common_text) = read_small(&private.join("commondir"), 4096)?;
            let (reverse_file, reverse_text) = read_small(&private.join("gitdir"), 4096)?;
            if pointer(&common_text, "", &private)? != common || pointer(&reverse_text, "", &private)? != link {
                return Err(denied());
            }
            let (cfg, text) = read_small(&common.join("config"), METADATA_LIMIT)?;
            if !config_ok(&text) { return Err(denied()); }
            let mut open = vec![link_file, common_file, reverse_file, cfg];
            for gitdir in [&common, &private] {
                let (file, text) = read_small(&gitdir.join("HEAD"), 1024)?;
                if !head_ref(&text) { return Err(denied()); }
                open.push(file);
                optional_pin(&gitdir.join("packed-refs"), &mut open)?;
            }
            let objects = common.join("objects");
            dirs.push(pin(&objects)?);
            dirs.push(pin(&common.join("refs"))?);
            for path in [objects.join("info"), objects.join("pack"), common.join("info"),
                common.join("refs/heads"), private.join("refs"), private.join("info")] {
                pin_present_child(&path, &mut open)?;
            }
            // A SHA-1/SHA-256 loose object bucket is one of 256 possible two-hex names.
            for (index, child) in fs::read_dir(&objects).map_err(|_| denied())?.enumerate() {
                if index >= 1024 { return Err(large()); }
                let child = child.map_err(|_| denied())?;
                let name = child.file_name();
                if name.to_str().is_some_and(|s| s.len() == 2
                    && s.bytes().all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase()))
                {
                    pin_present_child(&child.path(), &mut open)?;
                }
            }
            let inventory = Self::topology(&common, &private)?;
            Ok(Self { main, worktree, common, private, dirs, _files: open, tree: inventory })
        }
        fn topology(common: &Path, private: &Path) -> Result<Topology> {
            let mut out = BTreeMap::new();
            walk(common, &common.join("objects"), true, &mut out)?;
            walk(common, &common.join("refs"), true, &mut out)?;
            walk(common, &common.join("info"), false, &mut out)?;
            walk(common, &private.join("refs"), false, &mut out)?;
            walk(common, &private.join("info"), false, &mut out)?;
            for root in [common, private] {
                let packed = root.join("packed-refs");
                match fs::symlink_metadata(&packed) {
                    Ok(meta) => {
                        if !meta.is_file() || meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
                            return Err(denied());
                        }
                        out.insert(packed.strip_prefix(common).map_err(|_| denied())?.to_owned(),
                            (meta.file_attributes(), meta.file_size(), meta.last_write_time()));
                    }
                    Err(e) if e.kind() == io::ErrorKind::NotFound => {},
                    Err(_) => return Err(denied()),
                }
            }
            // Reject escape hatches before any repository program sees the metadata.
            for name in ["commondir", "config.worktree", "shallow", "info/grafts",
                "objects/info/alternates", "objects/info/http-alternates"] {
                absent(&common.join(name))?;
            }
            for name in ["config", "config.worktree", "shallow", "objects", "info/grafts"] {
                absent(&private.join(name))?;
            }
            Ok(out)
        }
        fn confirm(&self) -> Result<()> {
            for locked in &self.dirs {
                locked.confirm(&[0; 32]).ok_or_else(changed)?;
            }
            if Self::topology(&self.common, &self.private)? != self.tree {
                return Err(changed());
            }
            Ok(())
        }
    }

    async fn call(dir: &Path, metadata: &Path, args: &[&str], cap: u64) -> Result<Vec<u8>> {
        let root = format!("--git-dir={}", files::plain(metadata));
        let mut argv = vec![root.as_str()];
        argv.extend_from_slice(args);
        match git::worktree_indexed(dir, &argv, None, None, cap).await? {
            (0, bytes) => Ok(bytes),
            _ => Err(changed()),
        }
    }
    fn one_line(data: &[u8]) -> Result<&str> {
        let s = std::str::from_utf8(data).map_err(|_| changed())?;
        let s = s.strip_suffix("\r\n").or_else(|| s.strip_suffix('\n')).unwrap_or(s);
        if s.is_empty() || s.chars().any(char::is_control) { return Err(changed()); }
        Ok(s)
    }
    fn object_id(data: &[u8]) -> Result<String> {
        let value = one_line(data)?;
        if !oid(value) { return Err(changed()); }
        Ok(value.to_owned())
    }
    async fn head(dir: &Path, meta: &Path, common: &Path) -> Result<String> {
        let got = call(dir, meta, &["rev-parse", "--path-format=absolute", "--git-common-dir"], 4096).await?;
        if Path::new(one_line(&got)?) != common { return Err(denied()); }
        object_id(&call(dir, meta, &["rev-parse", "--verify", "HEAD^{commit}"], 128).await?)
    }

    fn entry(data: &[u8], name: &str, leaf: bool) -> Result<Option<String>> {
        if data.is_empty() { return Ok(None); }
        let data = data.strip_suffix(&[0]).ok_or_else(changed)?;
        let row = std::str::from_utf8(data).map_err(|_| changed())?;
        let (header, path) = row.split_once('\t').ok_or_else(changed)?;
        if path != name { return Err(changed()); }
        let fields: Vec<_> = header.split(' ').collect();
        let [mode, kind, hash] = fields.as_slice() else { return Err(changed()); };
        let allowed = if leaf { matches!((*mode, *kind), ("100644" | "100755", "blob")) }
            else { (*mode, *kind) == ("040000", "tree") };
        if !allowed { return Err(fail(409, "仅可对照已提交的常规文件")); }
        if !oid(hash) { return Err(changed()); }
        Ok(Some((*hash).to_owned()))
    }
    fn blob_matches(oid: &str, value: &[u8]) -> bool {
        let mut hash = Context::new(if oid.len() == 40 { &SHA1_FOR_LEGACY_USE_ONLY } else { &SHA256 });
        hash.update(format!("blob {}\0", value.len()).as_bytes());
        hash.update(value);
        hash.finish().as_ref().iter().map(|b| format!("{b:02x}")).collect::<String>() == oid
    }
    async fn file(proof: &Proof, commit: &str, path: &str) -> Result<Option<Vec<u8>>> {
        let mut tree = commit.to_owned();
        let mut parts = path.split('/').peekable();
        while let Some(name) = parts.next() {
            let leaf = parts.peek().is_none();
            let data = call(&proof.main, &proof.common, &["ls-tree", "-z", &tree, "--", name], 4096).await?;
            let Some(oid) = entry(&data, name, leaf)? else { return Ok(None); };
            tree = oid;
        }
        let raw = call(&proof.main, &proof.common, &["cat-file", "blob", &tree], BLOB_LIMIT).await?;
        if !blob_matches(&tree, &raw) { return Err(changed()); }
        Ok(Some(raw))
    }

    async fn disk<T: Send + 'static>(work: impl FnOnce() -> Result<T> + Send + 'static) -> Result<T> {
        let permit = DISK.try_acquire().map_err(|_| fail(503, "仓库核对繁忙，请稍后重试"))?;
        // A timed-out HTTP waiter cannot free the still-running blocking probe's permit.
        tokio::task::spawn_blocking(move || { let _permit = permit; work() }).await.map_err(|_| changed())?
    }

    async fn compare_snapshot(app: &crate::App, id: i64, q: Request) -> Result {
        let roots = registered(&app.db, id).await?;
        let (chosen, repo) = (roots.clone(), q.repo.clone());
        let proof = disk(move || Proof::open(chosen, repo)).await?;
        let (main, worktree) = tokio::try_join!(
            head(&proof.main, &proof.common, &proof.common),
            head(&proof.worktree, &proof.private, &proof.common),
        )?;
        let base = object_id(&call(&proof.main, &proof.common, &["merge-base", "--all", &main, &worktree], 4096).await?)?;
        let (a,b,c) = tokio::try_join!(
            file(&proof, &base, &q.path),
            file(&proof, &main, &q.path),
            file(&proof, &worktree, &q.path),
        )?;
        let latest = tokio::try_join!(
            head(&proof.main, &proof.common, &proof.common),
            head(&proof.worktree, &proof.private, &proof.common),
        )?;
        if latest != (main, worktree) { return Err(changed()); }
        let proof = disk(move || { proof.confirm()?; Ok(proof) }).await?;
        if registered(&app.db, id).await? != roots { return Err(changed()); }
        if app.supervisor.is_closing() { return Err(fail(503, "工作台正在关闭")); }
        if let Some(ctx) = crate::supervisor::active() { ctx.check()?; }
        let (ours, theirs) = q.direction.sides(b,c);
        let binary = [&a,&ours,&theirs].into_iter().filter_map(|s| s.as_deref())
            .any(|raw| raw.contains(&0) || std::str::from_utf8(raw).is_err());
        let text = |s: Option<Vec<u8>>| {
            if binary { None } else { s.and_then(|raw| String::from_utf8(raw).ok()) }
        };
        let out = json!({"ok":true,"version":1,"basis":"committed_heads","worktree_id":id,
            "direction":q.direction.label(),"repo":q.repo,"path":q.path,
            "base":text(a),"ours":text(ours),"theirs":text(theirs),"binary":binary});
        drop(proof);
        Ok(out)
    }
    pub(super) async fn compare(app: &crate::App, id: i64, q: Request) -> Result {
        // No discovery from PATH and no late fallback to the compatibility process.
        if app.supervisor.is_closing() { return Err(fail(503, "工作台正在关闭")); }
        if !app.isolated {
            return Err(fail(503, "此宿主未提供可信的 Git 对照"));
        }
        desktop_git::current().ok_or_else(|| fail(503, "此宿主未提供可信的 Git 对照"))??;
        let permit = REQUESTS.try_acquire().map_err(|_| fail(503, "提交对照繁忙，请稍后重试"))?;
        let result = tokio::time::timeout(Duration::from_secs(12), compare_snapshot(app, id, q))
            .await.map_err(|_| fail(504, "提交对照超时"))?;
        drop(permit);
        result
    }

    #[cfg(test)]
    mod tests {
        use super::*;
        #[test]
        fn git_metadata_paths_reject_windows_device_aliases() {
            for name in ["NUL.txt", "cOm1", "lpt¹.any", "AUX  .doc", "CONOUT$", "ordinary."] {
                assert!(!normal_name(name));
            }
            assert!(normal_name("source-name"));
            assert!(!head_ref("ref: refs/heads/feature/CON.txt\n"));
        }

        #[test]
        fn ordinary_and_extra_configuration_are_distinct() {
            let normal = "[core]\n bare = false\n repositoryformatversion=0\n filemode=false\n[remote \"origin\"]\n url=https://example.invalid/repo\n fetch=+refs/heads/*:refs/remotes/origin/*\n";
            assert!(config_ok(normal));
            for extra in ["[include]\npath=/outside\n", "[extensions]\nworktreeconfig=true\n",
                "[remote \"origin\"]\npromisor=true\n", "[core]\nworktree=/outside\n",
                "[filter \"external\"]\nprocess=helper\n", "[core]\nfilemode=false\\\n"] {
                assert!(!config_ok(&format!("{normal}{extra}")));
            }
        }
        #[test]
        fn object_entries_are_exact_and_only_regular_leaves() {
            let hash = "a".repeat(40);
            let text = format!("100644 blob {hash}\t[notes].txt\0");
            assert_eq!(entry(text.as_bytes(), "[notes].txt", true).unwrap(), Some(hash.clone()));
            assert!(entry(text.as_bytes(), "other.txt", true).is_err());
            assert!(entry(text.as_bytes(), "[notes].txt", false).is_err());
            assert_eq!(entry(b"", "absent", true).unwrap(), None);
            for (mode, label) in [("120000","blob"),("160000","commit"),("040000","tree")] {
                let text = format!("{mode} {label} {hash}\tfile\0");
                assert!(entry(text.as_bytes(), "file", true).is_err());
            }
            assert!(!blob_matches(&hash,b"sample"));
            assert!(blob_matches("e69de29bb2d1d6434b8b29ae775ad8c2e48c5391",b""));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn request_is_exact_and_direction_names_target_first() {
        let to = Request::decode(br#"{"path":"src/file","direction":"to_main","repo":"."}"#).unwrap();
        assert_eq!(to.direction.sides("main","tree"), ("main","tree"));
        let from = Request::decode(br#"{"path":"doc.txt","direction":"from_main","repo":"nested/repo"}"#).unwrap();
        assert_eq!(from.direction.sides("main","tree"), ("tree","main"));
        for raw in [
            r#"{"path":"file","direction":"to_main","repo":".","token":"no"}"#,
            r#"{"path":"file","direction":"to_main","repo":".","path":"other"}"#,
            r#"{"path":"../file","direction":"to_main","repo":"."}"#,
            r#"{"path":"file","direction":"to_main","repo":""}"#,
            r#"{"path":"file","direction":"to_main","repo":"../other"}"#,
            r#"{"path":"file","direction":"to_source","repo":"."}"#,
        ] { assert!(Request::decode(raw.as_bytes()).is_err()); }
    }
}
