//! plan-20261216-85：只读源码推导方法归属，不启动 JVM 或附加调试器。
//! 只维护当前位置的父作用域；避免每个类、每个方法反复扫描到文件末尾。
use crate::store::*;
use regex::Regex;
use std::sync::LazyLock;

static PACKAGE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^\s*package\s+([\w.]+)\s*;").unwrap());
static CLASS: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"\b(?:class|interface|enum|record)\s+([A-Za-z_$][\w$]*)").unwrap()
});
static METHOD: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(concat!(
    r"^\s*(?:@[\w.$]+(?:\([^)]*\))?\s+)*",
    r"(?:(?:public|private|protected|static|final|synchronized|native|abstract|default|strictfp|transient|volatile)\s+)*",
    r"(?:<[^>]+>\s*)?",
    r"(?:(?P<ret>[A-Za-z_$][\w$.<>\[\],?\s]*?)\s+)?",
    r"(?P<name>[A-Za-z_$][\w$]*)\s*\("
)).unwrap()
});

#[derive(Default)]
enum Lex {
    #[default]
    Plain,
    Comment,
    TextBlock,
}
impl Lex {
    fn clean(&mut self, mut line: &str) -> String {
        let mut code = String::with_capacity(line.len());
        while !line.is_empty() {
            if !matches!(self, Self::Plain) {
                let end = if matches!(self, Self::Comment) {
                    "*/"
                } else {
                    "\"\"\""
                };
                let Some((_, rest)) = line.split_once(end) else {
                    break;
                };
                *self = Self::Plain;
                line = rest;
                code.push(' ');
            } else if line.starts_with("//") {
                break;
            } else if let Some(rest) = line.strip_prefix("/*") {
                *self = Self::Comment;
                line = rest;
                code.push(' ');
            } else if let Some(rest) = line.strip_prefix("\"\"\"") {
                *self = Self::TextBlock;
                line = rest;
            } else {
                let mut chars = line.chars();
                let c = chars.next().unwrap();
                code.push(c);
                if matches!(c, '"' | '\'') {
                    while let Some(ch) = chars.next() {
                        if ch == '\\' {
                            chars.next();
                        } else if ch == c {
                            break;
                        }
                    }
                    code.push(c);
                }
                line = chars.as_str();
            }
        }
        code
    }
}

fn opens(code: &[String], at: usize, span: usize) -> Option<usize> {
    for (off, line) in code[at..].iter().take(span).enumerate() {
        if line.contains('{') {
            return Some(at + off);
        }
        if line.contains(';') {
            return None;
        }
    }
    None
}
fn keyword(s: &str) -> bool {
    matches!(
        s,
        "if" | "for"
            | "while"
            | "switch"
            | "catch"
            | "return"
            | "new"
            | "synchronized"
            | "throw"
            | "else"
            | "do"
            | "try"
            | "case"
            | "assert"
            | "yield"
            | "super"
            | "this"
    )
}
fn signature<'a>(text: &'a str, owner: &str) -> Option<&'a str> {
    let m = METHOD.captures(text)?;
    let name = m.name("name")?.as_str();
    if keyword(name) {
        return None;
    }
    if let Some(ret) = m.name("ret") {
        (!keyword(ret.as_str().split_whitespace().next()?)).then_some(name)
    } else {
        (name == owner).then_some("<init>")
    }
}

pub(super) fn locate(raw: &str, line: i64) -> Result {
    let mut lex = Lex::default();
    let mut code = Vec::new();
    for ln in raw.lines() {
        if code.len() >= 150_000 || ln.len() > 128 * 1024 {
            return Err(fail(413, "源码行数或单行长度超过本地定位上限"));
        }
        code.push(lex.clean(ln));
    }
    if line < 1 || line > code.len() as i64 {
        return Ok(json!({"ok":false,"error":format!("行号越界（文件共 {} 行）",code.len())}));
    }
    let package = code
        .iter()
        .take(80)
        .find_map(|ln| PACKAGE.captures(ln))
        .map(|m| format!("{}.", &m[1]))
        .unwrap_or_default();
    let target = line as usize - 1;
    let mut owners: Vec<(&str, i64)> = vec![];
    let mut method = None;
    let mut depth = 0i64;
    for (index, ln) in code.iter().take(target + 1).enumerate() {
        while owners.last().is_some_and(|(_, d)| depth < *d) {
            owners.pop();
        }
        if method.is_some_and(|(_, body, start)| index > start && depth < body) {
            method = None;
        }
        if let Some(m) = CLASS.captures(ln)
            && let Some(open) = opens(&code, index, 4)
            && open <= target
        {
            if owners.len() > 128 {
                return Err(fail(413, "源码结构层级过深"));
            }
            // 多行类声明在左花括号处才进入类体。
            if open == index {
                owners.push((m.get(1).unwrap().as_str(), depth + 1));
            }
        } else if ln.contains('{') {
            for from in (index.saturating_sub(3)..index).rev() {
                if let Some(m) = CLASS.captures(&code[from])
                    && opens(&code, from, 4) == Some(index)
                {
                    if owners.len() > 128 {
                        return Err(fail(413, "源码结构层级过深"));
                    }
                    owners.push((m.get(1).unwrap().as_str(), depth + 1));
                    break;
                }
            }
        }
        if let Some(&(owner, body)) = owners.last()
            && depth == body
            && method.is_none()
            && let Some(name) = signature(ln, owner)
            && let Some(open) = opens(&code, index, 6)
        {
            method = Some((name, depth + 1, open));
        }
        depth += ln.matches('{').count() as i64 - ln.matches('}').count() as i64;
    }
    if let Some((name, _, _)) = method {
        let class = package + &owners.iter().map(|&(n, _)| n).collect::<Vec<_>>().join("$");
        Ok(
            json!({"ok":true,"class":class,"method":name,"target":format!("{class}#{name}"),"line":line,"error":null}),
        )
    } else {
        Ok(
            json!({"ok":false,"class":null,"method":null,"target":null,"line":line,
            "error":"断点不在方法体内（如字段初始化、静态块），请改为在方法内下断点，或手动指定 class#method"}),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn classes_methods_and_fields() {
        let java = r#"package qa.core;
public class Outer
{
    private String txt = "}{";
    private Outer(int limit) {
        this.limit = limit;
    }
    public List<String> load(
            int i) throws RuntimeException {
        /* { */
        if (i == 0) throw new RuntimeException();
        return new ArrayList<>();
    }
    static class Nested {
        int twice(int x) {
            return x * 2;
        }
    }
    private static final String TABLE = build();
}"#;
        for (ln, name) in [
            (6, "Outer#<init>"),
            (8, "Outer#load"),
            (11, "Outer#load"),
            (12, "Outer#load"),
            (16, "Outer$Nested#twice"),
        ] {
            assert_eq!(
                locate(java, ln).unwrap()["target"],
                format!("qa.core.{name}")
            );
        }
        for ln in [-5, 0, 4, 19, 21] {
            assert_eq!(locate(java, ln).unwrap()["ok"], false);
        }
    }
}
