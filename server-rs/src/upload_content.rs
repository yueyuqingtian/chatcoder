//! plan-align23-1 预览与模型提取使用同一套有界解析，拒绝执行宏、公式和外部资源。
use super::*;
use crate::{input::Input, office, sheets, slides};

fn table(path: &Path, bytes: Vec<u8>, args: &V) -> Result<String> {
    let mut input = Input {
        route: "/api/preview/workbook",
        method: "GET".into(),
        ids: Default::default(),
        query: Default::default(),
        body: V::Null,
    };
    let book = sheets::handle(path, &input, bytes.clone())?;
    let list = book["sheets"].as_array().ok_or_else(office::broken)?;
    let sheet = args["sheet"]
        .as_str()
        .or_else(|| list.first()?["name"].as_str())
        .ok_or_else(office::broken)?;
    if !list.iter().any(|s| s["name"] == sheet) {
        return Err(sheets::missing());
    }
    input.route = "/api/preview/region";
    input.query.insert("sheet".into(), sheet.into());
    input.query.insert("sparse".into(), "true".into());
    for (k, default, max) in [
        ("row", 0, 1_048_575),
        ("col", 0, 16_383),
        ("rows", 100, 200),
        ("cols", 40, 50),
    ] {
        let n = args
            .get(k)
            .map_or(Some(default), V::as_u64)
            .filter(|n| *n <= max)
            .ok_or_else(|| fail(422, "表格范围无效"))?;
        input.query.insert(k.into(), n.to_string());
    }
    let data = sheets::handle(path, &input, bytes)?;
    let mut out = format!(
        "工作表目录 {}\n当前工作表 {sheet}，行列编号从 1 开始，范围参数从 0 开始\n",
        book["sheets"]
    );
    for cell in data["cells"].as_array().ok_or_else(office::broken)? {
        let row = cell["row"].as_u64().ok_or_else(office::broken)? + 1;
        let col = cell["col"].as_u64().ok_or_else(office::broken)? + 1;
        out.push_str(&format!(
            "R{row}C{col} {}\n",
            cell["text"].as_str().unwrap_or("")
        ));
        if out.len() > 4 * office::MB {
            return Err(fail(413, "表格内容过大，请缩小范围"));
        }
    }
    Ok(out)
}

pub(super) fn extract(name: &str, bytes: Vec<u8>, args: &V) -> Result<Option<String>> {
    let path = Path::new(name);
    let ext = path
        .extension()
        .and_then(|x| x.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    let mut out = String::new();
    match ext.as_str() {
        "docx" => {
            let mut pack = office::Package::open(bytes)?;
            let data = pack.text("word/document.xml", 12 * office::MB)?;
            let xml = office::xml(&data)?;
            for n in xml.descendants().filter(|n| n.is_element()) {
                match n.tag_name().name() {
                    "t" => out.push_str(n.text().unwrap_or("")),
                    "p" | "br" | "tr" => out.push('\n'),
                    "tab" | "tc" => out.push('\t'),
                    _ => {}
                }
            }
        }
        "pptx" | "ppsx" => {
            let deck = slides::read(path, bytes)?;
            for (n, page) in deck["slides"]
                .as_array()
                .ok_or_else(office::broken)?
                .iter()
                .enumerate()
            {
                out.push_str(&format!("\n第 {} 页\n", n + 1));
                for obj in page["items"].as_array().into_iter().flatten() {
                    if let Some(text) = obj["text"].as_str() {
                        out.push_str(text);
                        out.push('\n');
                    }
                }
            }
        }
        "xls" | "xlsx" => return table(path, bytes, args).map(Some),
        "csv" | "tsv"
            if args.get("sheet").is_some()
                || ["row", "col", "rows", "cols"]
                    .iter()
                    .any(|k| args.get(k).is_some()) =>
        {
            return table(path, bytes, args).map(Some);
        }
        "pdf" => return Ok(None),
        _ => {
            if bytes.contains(&0) {
                return Ok(None);
            }
            let raw = bytes.strip_prefix(&[0xef, 0xbb, 0xbf]).unwrap_or(&bytes);
            if let Ok(text) = std::str::from_utf8(raw) {
                return Ok(Some(text.to_owned()));
            }
            if matches!(
                ext.as_str(),
                "txt"
                    | "md"
                    | "csv"
                    | "tsv"
                    | "log"
                    | "json"
                    | "xml"
                    | "html"
                    | "java"
                    | "py"
                    | "js"
                    | "ts"
                    | "rs"
                    | "c"
                    | "cpp"
                    | "h"
            ) {
                let (text, _, invalid) = encoding_rs::GB18030.decode(raw);
                if !invalid {
                    return Ok(Some(text.into_owned()));
                }
            }
            return Ok(None);
        }
    }
    Ok(Some(out))
}

pub(super) fn pdf_excerpt(v: &V) -> Result<Option<String>> {
    let pages = v["pages"]
        .as_array()
        .filter(|p| p.len() <= 200)
        .ok_or_else(changed)?;
    let total = v["total"]
        .as_u64()
        .filter(|n| *n >= pages.len() as u64)
        .ok_or_else(changed)?;
    let mut text = String::new();
    for (idx, value) in pages.iter().enumerate() {
        let s = value
            .as_str()
            .filter(|s| !s.contains('\0'))
            .ok_or_else(changed)?;
        if !s.trim().is_empty() {
            text.push_str(&format!("第 {} / {total} 页\n{s}\n", idx + 1));
        }
        if text.len() > 160 * 1024 {
            return Err(fail(413, "PDF 摘录过长"));
        }
    }
    if text.is_empty() {
        return Ok(None);
    }
    if v["partial"] == true || total > pages.len() as u64 {
        text.push_str("仅含前段摘录，未覆盖全部内容。");
    }
    Ok(Some(text))
}

pub(super) fn page(text: &str, offset: usize, limit: usize) -> V {
    let total = text.chars().count();
    let page = text.chars().skip(offset).take(limit).collect::<String>();
    let end = offset + page.chars().count();
    json!({"text":page,"offset":offset,"total":total,"next_offset":(end<total).then_some(end)})
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn unicode_pages_and_binary_are_distinct() {
        let a = page("雪人⛄🦀你好", 2, 2);
        assert_eq!(a["text"], "⛄🦀");
        assert_eq!(a["next_offset"], 4);
        assert_eq!(page("雪人⛄🦀你好", 4, 2)["text"], "你好");
        assert!(extract("x.bin", vec![0, 1, 2], &V::Null).unwrap().is_none());
        assert!(extract("x.docx", b"invalid".to_vec(), &V::Null).is_err());
        let p = pdf_excerpt(&json!({"pages":["第一页","","第三页"],"total":5}))
            .unwrap()
            .unwrap();
        assert!(p.contains("第 3 / 5 页") && p.contains("未覆盖全部"));
    }
    #[test]
    fn csv_region_does_not_include_other_rows() {
        let out = extract(
            "report.csv",
            "name,amount\n甲,120\n乙,900".as_bytes().to_vec(),
            &json!({"row":1,"rows":1}),
        )
        .unwrap()
        .unwrap();
        assert!(out.contains("120") && !out.contains("900"), "{out}");
    }
}
