//! 同一份 Git 输出内合并 raw 与 numstat。只读、禁重命名时才能一一对应；
//! 旧 Git、不稳定顺序、异常输出均走原两次读取，不猜测行数或文件状态。
use crate::store::*;
use std::collections::HashMap;

#[derive(Default)]
pub(crate) struct Details {
    pub files: Vec<V>,
    pub additions: i64,
    pub deletions: i64,
}

impl Details {
    fn push(&mut self, code: &str, path: &str, counts: (Option<i64>, Option<i64>)) {
        let (add, del) = counts;
        self.additions += add.unwrap_or(0);
        self.deletions += del.unwrap_or(0);
        self.files
            .push(json!({"path":path,"code":code.chars().next(),"additions":add,"deletions":del}));
    }
}

pub(crate) fn split(names: &str, counts: &str) -> Details {
    let mut map = HashMap::new();
    for line in counts.lines() {
        let mut cols = line.splitn(3, '\t');
        if let (Some(a), Some(d), Some(name)) = (cols.next(), cols.next(), cols.next()) {
            map.insert(name, (a.parse().ok(), d.parse().ok()));
        }
    }
    let mut result = Details::default();
    for line in names.lines() {
        if let Some((code, name)) = line.split_once('\t') {
            result.push(code, name, map.get(name).copied().unwrap_or_default())
        }
    }
    result
}

fn count(s: &str) -> Option<Option<i64>> {
    match s {
        "-" => Some(None),
        s if s.bytes().all(|b| b.is_ascii_digit()) => Some(Some(s.parse::<i32>().ok()? as i64)),
        _ => None,
    }
}

pub(crate) fn combined(raw: &str) -> Option<Details> {
    let mut names = Vec::new();
    let mut result = Details::default();
    for line in raw.lines().filter(|line| !line.is_empty()) {
        if line.starts_with(':') {
            if !result.files.is_empty() {
                return None;
            }
            let (head, path) = line.split_once('\t')?;
            let mut fields = head.split_ascii_whitespace();
            let data = fields.nth(4)?;
            if fields.next().is_some()
                || !matches!(data, "M" | "D" | "A" | "T")
                || path.is_empty()
                || path.contains('\t')
                || head.contains('\x1b')
            {
                return None;
            }
            names.push((data, path));
        } else {
            let (code, path) = *names.get(result.files.len())?;
            let mut columns = line.splitn(3, '\t');
            let plus = count(columns.next()?)?;
            let minus = count(columns.next()?)?;
            if columns.next()? != path {
                return None;
            }
            result.push(code, path, (plus, minus));
        }
    }
    (names.len() == result.files.len()).then_some(result)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn preserve_status_and_binary_without_renames() {
        let raw = "\n:000000 100644 0000000 678abcd A\t中文.txt\n:100644 100644 abcdef0 678abc1 M\tbin\n2\t0\t中文.txt\n-\t-\tbin\n";
        let entries = combined(raw).unwrap();
        let old = split("A\t中文.txt\nM\tbin\n", "2\t0\t中文.txt\n-\t-\tbin\n");
        assert_eq!(entries.files, old.files);
        assert_eq!((entries.additions, entries.deletions), (2, 0));
        assert!(combined("").unwrap().files.is_empty());
    }
    #[test]
    fn mismatch_reverts_to_independent_commands() {
        for invalid in [
            ":0 1 a b A\tfile\n1\t1\twrong",
            ":0 1 a b R100\told\tnew\n1\t0\told => new",
            ":0 1 a b M\tbin\n",
            ":0 1 a b M\tbin\n0\tnan\tbin",
            "\x1b[31m:0 1 a b M\tbin\n0\t1\tbin",
            "::0 1 2 a b c AA\tmerge\n1\t1\tmerge",
            "1\t1\tnot-listed",
        ] {
            assert!(combined(invalid).is_none());
        }
    }
}
