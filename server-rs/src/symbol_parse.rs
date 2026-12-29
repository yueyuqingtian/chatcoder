//! 原生语法树只解析文本。既不导入项目模块，也不启动解释器或语言服务。
use regex::Regex;
use std::{collections::HashSet, sync::LazyLock};
use tree_sitter::{Node, Parser};

#[derive(Debug)]
pub struct Symbol {
    pub name: String,
    pub kind: String,
    pub qualified: String,
    pub start: i64,
    pub end: i64,
    pub signature: String,
    pub doc: String,
    pub parent: Option<i64>,
}
static RULES: LazyLock<Vec<(String, Regex)>> = LazyLock::new(|| {
    let v: Vec<(String, String)> =
        serde_json::from_str(include_str!("../assets/symbol-patterns.json")).unwrap();
    v.into_iter()
        .map(|(kind, pat)| (kind, Regex::new(&pat).expect("invalid symbol regex")))
        .collect()
});

pub fn parse(code: &str, python: bool) -> Vec<Symbol> {
    if python { parsed(code) } else { generic(code) }
}
fn generic(code: &str) -> Vec<Symbol> {
    let lines: Vec<_> = code.lines().collect();
    let mut out = vec![];
    for (idx, line) in lines.iter().enumerate() {
        let mut seen = HashSet::new();
        let skip = |s: &str| s.len() - s.trim_start().len();
        for (kind, re) in RULES.iter() {
            let Some(capture) = re.captures(line) else {
                continue;
            };
            let name = capture.get(1).unwrap().as_str();
            if matches!(
                name,
                "if" | "for" | "while" | "switch" | "catch" | "return" | "then" | "constructor"
            ) || !seen.insert(name)
            {
                continue;
            }
            let mut end = idx + 1;
            let indent = skip(line);
            for (n, raw) in lines.iter().enumerate().skip(idx + 1).take(80) {
                if n > idx + 1 && !raw.trim().is_empty() && skip(raw) <= indent {
                    break;
                }
                end = n + 1;
            }
            out.push(Symbol {
                name: name.into(),
                kind: kind.clone(),
                qualified: name.into(),
                start: (idx + 1) as i64,
                end: end as i64,
                signature: line.trim().chars().take(160).collect(),
                doc: String::new(),
                parent: None,
            });
        }
    }
    out.sort_by(|l, r| (l.start, &l.name).cmp(&(r.start, &r.name)));
    out
}
fn text<'a>(n: Node<'_>, source: &'a str) -> &'a str {
    n.utf8_text(source.as_bytes()).unwrap_or("")
}
fn sig(node: Node<'_>, name: &str, source: &str) -> String {
    if node.kind() == "class_definition" {
        return format!("class {name}");
    }
    let mut args: Vec<String> = vec![];
    let mut kw_only = false;
    if let Some(list) = node.child_by_field_name("parameters") {
        for param in list.named_children(&mut list.walk()) {
            let n = if param.kind() == "typed_parameter" {
                param.named_child(0).unwrap_or(param)
            } else {
                param
            };
            if n.kind() == "keyword_separator" {
                kw_only = true;
                continue;
            }
            if n.kind() == "dictionary_splat_pattern" {
                args.push(text(n, source).into());
                continue;
            }
            if kw_only {
                continue;
            }
            if n.kind() == "list_splat_pattern" {
                kw_only = true;
                args.push(text(n, source).into());
                continue;
            }
            let id = n.child_by_field_name("name").unwrap_or(n);
            if id.kind() == "identifier" {
                args.push(text(id, source).into());
            }
        }
    }
    let prefix = if text(node, source).starts_with("async") {
        "async def"
    } else {
        "def"
    };
    let suffix = if args.len() > 6 { "…" } else { "" };
    args.truncate(6);
    format!("{prefix} {name}({}{suffix})", args.join(", "))
}
fn doc(node: Node<'_>, source: &str) -> Option<String> {
    let body = node.child_by_field_name("body")?;
    let first = body
        .named_children(&mut body.walk())
        .find(|ch| ch.kind() != "comment")?;
    if first.kind() != "expression_statement" {
        return None;
    }
    let s = first.named_child(0)?;
    if s.kind() != "string" {
        return None;
    }
    let n = s
        .named_children(&mut s.walk())
        .find(|ch| ch.kind() == "string_content")?;
    Some(
        text(n, source)
            .trim()
            .lines()
            .next()?
            .chars()
            .take(120)
            .collect(),
    )
}
fn parsed(source: &str) -> Vec<Symbol> {
    let mut parser = Parser::new();
    parser
        .set_language(&tree_sitter_python::LANGUAGE.into())
        .expect("python grammar version");
    let Some(tree) = parser.parse(source, None) else {
        return vec![];
    };
    let root = tree.root_node();
    if root.has_error() {
        return vec![];
    }
    let mut out: Vec<Symbol> = vec![];
    let mut todo = vec![(root, None::<usize>)];
    while let Some((node, parent)) = todo.pop() {
        let mut owner = parent;
        if matches!(node.kind(), "function_definition" | "class_definition")
            && let Some(id) = node.child_by_field_name("name")
        {
            let name = text(id, source);
            let qualified = if let Some(p) = parent {
                format!("{}.{name}", out[p].qualified)
            } else {
                name.to_string()
            };
            let kind = if node.kind() == "class_definition" {
                "class"
            } else if parent.is_some_and(|p| out[p].kind == "class") {
                "method"
            } else {
                "function"
            };
            owner = Some(out.len());
            let mut last = node;
            while let Some(n) = last
                .named_children(&mut last.walk())
                .filter(|x| x.kind() != "comment")
                .last()
            {
                if !matches!(
                    n.kind(),
                    "block"
                        | "if_statement"
                        | "try_statement"
                        | "with_statement"
                        | "for_statement"
                        | "while_statement"
                ) {
                    last = n;
                    break;
                }
                last = n
            }
            out.push(Symbol {
                name: name.into(),
                kind: kind.into(),
                qualified,
                start: (node.start_position().row + 1) as i64,
                end: (last.end_position().row + 1) as i64,
                signature: sig(node, name, source),
                doc: doc(node, source).unwrap_or_default(),
                parent: parent.map(|p| p as i64),
            })
        }
        if node.named_child_count() > 0 {
            let mut cursor = node.walk();
            let start = todo.len();
            todo.extend(node.named_children(&mut cursor).map(|ch| (ch, owner)));
            todo[start..].reverse()
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn declarations() {
        let text = "class Box:\n  @decorator\n  async def put(self, name: str, *args, attr=False, **kw):\n    \"\"\"first line\n    more\"\"\"\n    return name\n";
        let out = parse(text, true);
        assert_eq!(out.len(), 2);
        assert_eq!(out[1].signature, "async def put(self, name, *args, **kw)");
        assert_eq!(out[1].doc, "first line");
        assert_eq!(out[1].parent, Some(0));
        assert_eq!(out[1].kind, "method");
        assert_eq!(out[1].qualified, "Box.put");
        assert_eq!(out[1].end, 6);
        assert!(parse("def broken(", true).is_empty());
    }
    #[test]
    fn generic_languages() {
        let out = parse(
            "export const inc = (a: number) => a+1\npub async fn lookup() {}\nclass Note {}",
            false,
        );
        assert_eq!(
            out.iter().map(|s| s.name.as_str()).collect::<Vec<_>>(),
            ["inc", "lookup", "Note"]
        );
    }
}
