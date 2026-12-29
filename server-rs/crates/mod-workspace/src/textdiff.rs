//! 与历史客户端相同的行粒度：优先最长连续相等块，再优先两侧较早位置。
//! 统计、行号与首尾窗口共用一次匹配。工作量超限给出可识别的提示，不静默伪造统计。
use serde_json::{Value as V, json};
pub type DiffResult<T = V> = std::result::Result<T, (u16, String)>;
fn fail(n: u16, msg: impl AsRef<str>) -> (u16, String) { (n, msg.as_ref().to_owned()) }
use std::collections::HashMap;

type Span = (usize, usize, usize, usize);
const CONTEXT: usize = 3;
const MAX_RENDER: usize = 4000;
const MAX_SEPARATORS: usize = 500_000;

fn split(s: &str) -> DiffResult<Vec<&str>> {
    split_with(s, false)
}
fn split_with(s: &str, keep: bool) -> DiffResult<Vec<&str>> {
    let mut lines = Vec::new();
    let mut offset = 0;
    // 与 str.splitlines 一致：CRLF 视为一个换行；末尾换行不另建空行。
    for (i, c) in s.char_indices() {
        if i < offset
            || !matches!(
                c,
                '\n' | '\r' | '\x0b' | '\x0c' | '\x1c'
                    ..='\x1e' | '\u{85}' | '\u{2028}' | '\u{2029}'
            )
        {
            continue;
        }
        let end =
            i + c.len_utf8() + usize::from(c == '\r' && s.as_bytes().get(i + 1) == Some(&b'\n'));
        lines.push(&s[offset..if keep { end } else { i }]);
        offset = end;
        if lines.len() > MAX_SEPARATORS {
            return Err(fail(413, "变更行数超过上限"));
        }
    }
    if offset < s.len() {
        lines.push(&s[offset..])
    }
    Ok(lines)
}

fn changed(a: &[&str], b: &[&str]) -> DiffResult<Vec<Span>> {
    match_spans(a, b, false)
}
fn match_spans(a: &[&str], b: &[&str], autojunk: bool) -> DiffResult<Vec<Span>> {
    if a == b {
        return Ok(vec![]);
    }
    let mut positions: HashMap<&str, Vec<usize>> = HashMap::new();
    for (j, &s) in b.iter().enumerate() {
        positions.entry(s).or_default().push(j)
    }
    if (autojunk || a.len() + b.len() > 6000) && b.len() >= 200 {
        positions.retain(|_, v| v.len() <= b.len() / 100 + 1);
    }
    let mut budget = 48_000_000usize;
    let mut pending = vec![(0, a.len(), 0, b.len())];
    let mut blocks = vec![];
    let mut run = vec![(0usize, 0usize); b.len() + 1];
    let mut epoch = 0usize;
    while let Some((l, r, u, v)) = pending.pop() {
        if l == r || u == v {
            continue;
        }
        let (mut x, mut y, mut n) = (l, u, 0);
        epoch += 1;
        for (i, &line) in a.iter().enumerate().take(r).skip(l) {
            epoch += 1;
            budget = budget
                .checked_sub(1)
                .ok_or_else(|| fail(413, "文件变更过于复杂"))?;
            let Some(ids) = positions.get(line) else {
                continue;
            };
            let start = ids.partition_point(|&j| j < u);
            let end = ids.partition_point(|&j| j < v);
            budget = budget
                .checked_sub(end - start)
                .ok_or_else(|| fail(413, "文件变更过于复杂"))?;
            // 倒序避免覆盖上一行；同一 i 的等长块选择最靠左的 j。
            for &j in ids[start..end].iter().rev() {
                let k = if run[j].0 + 1 == epoch {
                    run[j].1 + 1
                } else {
                    1
                };
                run[j + 1] = (epoch, k);
                if k > n || (k == n && i + 1 - k == x && j + 1 - k < y) {
                    (x, y, n) = (i + 1 - k, j + 1 - k, k)
                }
            }
        }
        while x > l && y > u && a[x - 1] == b[y - 1] {
            x -= 1;
            y -= 1;
            n += 1
        }
        while x + n < r && y + n < v && a[x + n] == b[y + n] {
            n += 1
        }
        if n == 0 {
            continue;
        }
        blocks.push((x, y, n));
        pending.push((l, x, u, y));
        pending.push((x + n, r, y + n, v));
    }
    blocks.sort_unstable();
    let mut spans = vec![];
    let (mut i, mut j) = (0, 0);
    blocks.push((a.len(), b.len(), 0));
    for (x, y, n) in blocks {
        if i < x || j < y {
            spans.push((i, x, j, y))
        }
        (i, j) = (x + n, y + n);
    }
    Ok(spans)
}

fn stats(changes: &[Span]) -> (usize, usize) {
    changes
        .iter()
        .fold((0, 0), |(a, d), &(i, x, j, y)| (a + y - j, d + x - i))
}
pub fn counts(before: Option<&str>, after: Option<&str>) -> DiffResult<(usize, usize)> {
    let (left, right) = (before.unwrap_or(""), after.unwrap_or(""));
    if left == right {
        // match_spans returns an empty diff for equal lines. Each separator
        // consumes at least one byte. Above that bound, validate once instead
        // of suppressing the established "too many lines" error.
        if left.len() > MAX_SEPARATORS {
            split(left)?;
        }
        return Ok((0, 0));
    }
    let (a, b) = (split(left)?, split(right)?);
    Ok(stats(&changed(&a, &b)?))
}
fn render(a: &[&str], b: &[&str], changes: &[Span]) -> Vec<V> {
    let mut lines = vec![];
    for (ix, &(l, r, u, v)) in changes.iter().enumerate() {
        let start = l
            .saturating_sub(CONTEXT)
            .max(if ix == 0 { 0 } else { changes[ix - 1].1 });
        let end = (r + CONTEXT).min(changes.get(ix + 1).map_or(a.len(), |span| span.0));
        for (tag, contents, from, to) in [
            ("ctx", a, start, l),
            ("del", a, l, r),
            ("add", b, u, v),
            ("ctx", a, r, end),
        ] {
            for (k, &s) in contents.iter().enumerate().take(to).skip(from) {
                lines.push(
                    json!({"type":tag,"text":s,"old_no":(tag!="add").then_some(k+1),
                    "new_no":(tag!="del").then_some(k+1)}),
                );
                if lines.len() > MAX_RENDER {
                    return lines;
                }
            }
        }
    }
    lines
}
fn capped(s: Option<&str>) -> Option<String> {
    s.map(|s| {
        if let Some((cut, _)) = s.char_indices().nth(200_000) {
            format!("{}\n…(内容过长，已截断)", &s[..cut])
        } else {
            s.to_string()
        }
    })
}
pub fn payload(
    path: &str,
    before: Option<&str>,
    after: Option<&str>,
    action: &str,
    single: bool,
    full: bool,
    reason: Option<&str>,
) -> DiffResult {
    let (a, b) = (split(before.unwrap_or(""))?, split(after.unwrap_or(""))?);
    let changes = changed(&a, &b)?;
    let (add, del) = stats(&changes);
    let mut lines = render(&a, &b, &changes);
    let mut truncated = add + del > 2000 || lines.len() > MAX_RENDER;
    lines.truncate(MAX_RENDER);
    let fit = full
        && [before, after]
            .into_iter()
            .flatten()
            .all(|s| s.chars().take(200001).count() <= 200000);
    let (mut left, mut right) = (before.map(str::to_owned), after.map(str::to_owned));
    if fit {
        truncated = false
    } else {
        if let (Some(&(i, _, j, _)), Some(&(_, x, _, y))) = (changes.first(), changes.last()) {
            let (l, r, u, v) = (
                i.saturating_sub(50),
                (x + 50).min(a.len()),
                j.saturating_sub(50),
                (y + 50).min(b.len()),
            );
            if l > 0 || u > 0 || r < a.len() || v < b.len() {
                left = Some(a[l..r].join("\n"));
                right = Some(b[u..v].join("\n"));
            }
        }
        if full {
            left = capped(left.as_deref());
            right = capped(right.as_deref());
            truncated = true;
        }
    }
    Ok(
        json!({"path":path,"before":left,"after":right,"action":action,"single_edit":single,
        "lines":lines,"reason":reason,"truncated":truncated,"additions":add,"deletions":del}),
    )
}

// 工作流漂移使用 Python difflib 的带行尾统一格式；区别于变更卡的无行尾投影。
pub fn unified(path: &str, before: &str, after: &str) -> DiffResult<String> {
    fn range(i: usize, j: usize) -> String {
        match j - i {
            0 => format!("{i},0"),
            1 => (i + 1).to_string(),
            n => format!("{},{}", i + 1, n),
        }
    }
    let a = split_with(before, true)?;
    let b = split_with(after, true)?;
    let changes = match_spans(&a, &b, true)?;
    if changes.is_empty() {
        return Ok(String::new());
    }
    let mut lines = vec![format!("--- 暂停时 {path}\n"), format!("+++ 当前 {path}\n")];
    let mut start = 0;
    while start < changes.len() {
        let mut end = start + 1;
        while end < changes.len() && changes[end].0 - changes[end - 1].1 <= 2 * CONTEXT {
            end += 1
        }
        let left = changes[start].0.saturating_sub(CONTEXT);
        let first = changes[start].2.saturating_sub(CONTEXT);
        let right = (changes[end - 1].1 + CONTEXT).min(a.len());
        let last = (changes[end - 1].3 + CONTEXT).min(b.len());
        lines.push(format!(
            "@@ -{} +{} @@\n",
            range(left, right),
            range(first, last)
        ));
        let mut cursor = left;
        for &(i, x, j, y) in &changes[start..end] {
            lines.extend(a[cursor..i].iter().map(|s| format!(" {s}")));
            lines.extend(a[i..x].iter().map(|s| format!("-{s}")));
            lines.extend(b[j..y].iter().map(|s| format!("+{s}")));
            cursor = x;
        }
        lines.extend(a[cursor..right].iter().map(|s| format!(" {s}")));
        start = end;
    }
    if lines.len() > 400 {
        let skipped = lines.len() - 400;
        lines.truncate(400);
        lines.push(format!("… 其余 {skipped} 行已省略\n"));
    }
    Ok(lines.concat())
}
#[test]
fn unified_output() {
    assert_eq!(
        unified("doc", "", "a\n").unwrap(),
        "--- 暂停时 doc\n+++ 当前 doc\n@@ -0,0 +1 @@\n+a\n"
    );
    assert_eq!(
        unified("a", "x\r\nz", "x\r\ny").unwrap(),
        "--- 暂停时 a\n+++ 当前 a\n@@ -1,2 +1,2 @@\n x\r\n-z+y"
    );
    assert_eq!(unified("a", "one\n", "one\n").unwrap(), "");
    assert!(
        unified("a", &"one\n".repeat(512), "")
            .unwrap()
            .ends_with("… 其余 115 行已省略\n")
    );
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn normalization() {
        assert_eq!(
            split("abc\r\n\r\u{2028}末\n").unwrap(),
            vec!["abc", "", "", "末"]
        );
        assert_eq!(counts(Some("1\n2\n1"), Some("2\n1\n2")).unwrap(), (1, 1));
        assert_eq!(counts(Some(""), None).unwrap(), (0, 0));
    }
    #[test]
    fn context_and_bounds() {
        let many = (0..4010)
            .map(|k| k.to_string())
            .collect::<Vec<_>>()
            .join("\n");
        let v = payload("one", None, Some(&many), "added", false, false, None).unwrap();
        assert_eq!(v["lines"].as_array().unwrap().len(), 4000);
        assert_eq!(v["additions"], 4010);
        assert_eq!(v["truncated"], true);
        let x = "a\n".repeat(4000);
        let y = format!("{x}b");
        assert_eq!(counts(Some(&x), Some(&y)).unwrap(), (1, 0));
    }
}

#[cfg(test)]
mod equal_tests {
    use super::*;
    #[test]
    fn unchanged_still_obeys_separator_limit() {
        let cap = "\n".repeat(MAX_SEPARATORS);
        for tail in ["", "末行", "\r", "\r\n", "\u{2028}"] {
            let text = format!("{cap}{tail}");
            let out = counts(Some(&text), Some(&text));
            if matches!(tail, "" | "末行") {
                assert_eq!(out.unwrap(), (0, 0));
            } else {
                assert_eq!(out.unwrap_err().0, 413);
            }
        }
        let pair = "\r\n".repeat(MAX_SEPARATORS / 2 + 1);
        assert_eq!(counts(Some(&pair), Some(&pair)).unwrap(), (0, 0));
    }
    #[test]
    fn exact_and_normalised_counts_keep_original_semantics() {
        let shared = "甲🔍\0β".repeat(100000);
        for (a, b) in [
            (Some(shared.as_str()), Some(shared.as_str())),
            (None, Some("")),
            (None, None),
            (Some("a\r\nb"), Some("a\u{2028}b\n")),
            (Some("a\nb"), Some("a\nc")),
        ] {
            let left = split(a.unwrap_or("")).unwrap();
            let right = split(b.unwrap_or("")).unwrap();
            assert_eq!(
                counts(a, b).unwrap(),
                stats(&changed(&left, &right).unwrap())
            );
        }
    }
}
