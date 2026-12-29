//! 只读工作表：每个请求仅构造当前 200×50 以内的可见区域和交叉合并的锚点，拒绝计算公式。
use crate::{
    files,
    input::Input,
    office::*,
    store::*,
    styles::{self, Style},
};
use std::{
    collections::{BTreeSet, HashMap},
    path::Path,
};
pub type Point = (usize, usize);
pub type Merge = [usize; 4];
pub struct Window<'a> {
    pub sheet: &'a str,
    pub from: Point,
    pub to: Point,
    pub sparse: bool,
}
impl Window<'_> {
    pub fn visible(&self, p: Point) -> bool {
        p.0 >= self.from.0 && p.0 < self.to.0 && p.1 >= self.from.1 && p.1 < self.to.1
    }
    pub fn crosses(&self, m: Merge) -> bool {
        m[0] < self.to.0 && m[2] > self.from.0 && m[1] < self.to.1 && m[3] > self.from.1
    }
    pub fn points(&self, dims: Point, merges: &[Merge]) -> BTreeSet<Point> {
        let mut points = merges.iter().map(|m| (m[0], m[1])).collect::<BTreeSet<_>>();
        for r in self.from.0..self.to.0.min(dims.0) {
            for c in self.from.1..self.to.1.min(dims.1) {
                points.insert((r, c));
            }
        }
        points
    }
}
pub fn metadata(sheets: Vec<V>) -> V {
    json!({"sheets":sheets,"notice":"只读预览；图表、透视表及复杂条件格式可能未显示，公式使用文件保存的结果。"})
}
pub fn missing() -> Fault {
    fail(404, "工作表不存在")
}
fn order(n: &str, cap: usize) -> Option<usize> {
    n.parse::<usize>()
        .ok()
        .filter(|i| *i > 0 && *i <= cap)
        .map(|i| i - 1)
}
fn at(name: &str) -> Option<Point> {
    let mut col = 0;
    let split = name.find(|c: char| !c.is_ascii_alphabetic())?;
    if !(1..=3).contains(&split) {
        return None;
    }
    for b in name[..split].bytes() {
        col = col * 26 + usize::from(b.to_ascii_uppercase() - b'A' + 1)
    }
    if col > 16384 {
        return None;
    }
    Some((order(&name[split..], 1_048_576)?, col - 1))
}
fn joined(n: N<'_>) -> String {
    n.descendants()
        .filter(|e| e.tag_name().name() == "t")
        .filter_map(|e| e.text())
        .collect()
}
fn content(n: N<'_>, style: &Style, shared: &[String], epoch: bool) -> Result<String> {
    let text = child(n, "v").and_then(|v| v.text()).unwrap_or_default();
    if text.is_empty()
        && let Some(formula) = child(n, "f")
    {
        return Ok(format!("={}（无缓存结果）", formula.text().unwrap_or("")));
    }
    Ok(match n.attribute("t").unwrap_or("n") {
        "inlineStr" => joined(n),
        "s" => shared
            .get(text.parse::<usize>().map_err(|_| broken())?)
            .ok_or_else(broken)?
            .clone(),
        "b" => if text == "1" { "TRUE" } else { "FALSE" }.into(),
        "n" => {
            if let Ok(v) = text.parse::<f64>() {
                styles::serial(v, &style.format, epoch)
                    .unwrap_or_else(|| styles::number(v, text, &style.format))
            } else {
                text.into()
            }
        }
        _ => text.into(),
    })
}
fn bounds(root: N<'_>) -> Result<(Point, Vec<Merge>)> {
    let mut size = (1, 1);
    let mut merges = vec![];
    for n in root.descendants().filter(|n| n.is_element()) {
        match n.tag_name().name() {
            "mergeCell" => {
                let (a, b) = n
                    .attribute("ref")
                    .and_then(|x| x.split_once(':'))
                    .ok_or_else(broken)?;
                let ((r, c), (rr, cc)) = (at(a).ok_or_else(broken)?, at(b).ok_or_else(broken)?);
                if rr < r || cc < c {
                    return Err(broken());
                }
                if merges.len() >= 32768 {
                    return Err(limit());
                }
                merges.push([r, c, rr + 1, cc + 1]);
                size.0 = size.0.max(rr + 1);
                size.1 = size.1.max(cc + 1);
            }
            "c" => {
                if let Some((r, c)) = n.attribute("r").and_then(at) {
                    size.0 = size.0.max(r + 1);
                    size.1 = size.1.max(c + 1);
                }
            }
            _ => {}
        }
    }
    Ok((size, merges))
}
fn region(root: N<'_>, win: &Window<'_>, book: &mut Package, epoch: bool) -> Result {
    let (size, mut merges) = bounds(root)?;
    merges.retain(|m| win.crosses(*m));
    if merges.len() > 10000 {
        return Err(limit());
    }
    // 稀疏窗口只索引实际记录和跨块锚点；无须先为所有空白坐标构造样式。
    let anchors: BTreeSet<_> = merges.iter().map(|m| (m[0], m[1])).collect();
    let mut points = if win.sparse {
        anchors.clone()
    } else {
        win.points(size, &merges)
    };
    let mut cols = json!({});
    let mut rows = json!({});
    for r in win.from.0..win.to.0.min(size.0) {
        rows[r.to_string()] = json!(28)
    }
    for c in win.from.1..win.to.1.min(size.1) {
        cols[c.to_string()] = json!(96)
    }
    let mut cells = HashMap::new();
    for n in root.descendants().filter(|n| n.is_element()) {
        match n.tag_name().name() {
            "c" => {
                if let Some(p) = n.attribute("r").and_then(at)
                    && (win.visible(p) || anchors.contains(&p))
                {
                    if win.sparse {
                        points.insert(p);
                    }
                    cells.insert(p, n);
                }
            }
            "col" => {
                if let Some(c) = n.attribute("min").and_then(|s| order(s, 16384))
                    && cols.get(c.to_string()).is_some()
                    && let Some(width) = n
                        .attribute("width")
                        .and_then(|s| s.parse::<f64>().ok())
                        .filter(|x| x.is_finite() && *x > 0.)
                {
                    cols[c.to_string()] = json!((width * 7.).clamp(32., 600.))
                }
            }
            "row" => {
                if let Some(r) = n.attribute("r").and_then(|s| order(s, 1048576))
                    && rows.get(r.to_string()).is_some()
                    && let Some(ht) = n
                        .attribute("ht")
                        .and_then(|s| s.parse::<f64>().ok())
                        .filter(|x| x.is_finite() && *x > 0.)
                {
                    rows[r.to_string()] = json!((ht * 4. / 3.).clamp(26., 300.))
                }
            }
            _ => {}
        }
    }
    let styles = if book.contains("xl/styles.xml") {
        styles::parse(&book.text("xl/styles.xml", 4 * MB)?)?
    } else {
        vec![]
    };
    let fallback = Style {
        css: json!({"fontFamily":"Calibri","fontSize":11,"fontWeight":"normal","fontStyle":"normal","verticalAlign":"middle","whiteSpace":"pre"}),
        format: String::new(),
    };
    let shared = if book.contains("xl/sharedStrings.xml") {
        let src = book.text("xl/sharedStrings.xml", 16 * MB)?;
        let doc = xml(&src)?;
        children(doc.root_element(), "si")
            .map(joined)
            .collect::<Vec<_>>()
    } else {
        vec![]
    };
    let mut out = Vec::with_capacity(points.len());
    let mut bytes = 0;
    for p in points {
        let source = cells.get(&p);
        let index = source
            .and_then(|n| n.attribute("s")?.parse::<usize>().ok())
            .unwrap_or(0);
        let style = styles
            .get(index)
            .or_else(|| styles.first())
            .unwrap_or(&fallback);
        let value = if let Some(cell) = source {
            content(*cell, style, &shared, epoch)?
        } else {
            String::new()
        };
        if win.sparse
            && value.is_empty()
            && index == 0
            && !anchors.contains(&p)
            && !source.is_some_and(|n| child(*n, "f").is_some())
        {
            continue;
        }
        bytes += value.len();
        if bytes > 8 * MB {
            return Err(limit());
        }
        out.push(json!({"row":p.0,"col":p.1,"text":value,"style":style.css}))
    }
    Ok(json!({"cells":out,"merges":merges,"widths":cols,"heights":rows}))
}
fn xlsx(bytes: Vec<u8>, win: Option<Window<'_>>) -> Result {
    let mut book = Package::open(bytes)?;
    let refs = book.links("xl/workbook.xml")?;
    let raw = book.text("xl/workbook.xml", 2 * MB)?;
    let doc = xml(&raw)?;
    let epoch = child(doc.root_element(), "workbookPr")
        .is_some_and(|n| matches!(n.attribute("date1904"), Some("1" | "true")));
    let sheets = child(doc.root_element(), "sheets").ok_or_else(broken)?;
    let mut info = vec![];
    for row in children(sheets, "sheet") {
        let name = row.attribute("name").ok_or_else(broken)?;
        if win.as_ref().is_some_and(|w| w.sheet != name) {
            continue;
        }
        let file = refs
            .get(attr(row, "id").ok_or_else(broken)?)
            .ok_or_else(broken)?;
        if !file.starts_with("xl/worksheets/") {
            continue;
        }
        if info.len() >= 256 {
            return Err(limit());
        }
        let data = book.text(file, 24 * MB)?;
        let sheet = xml(&data)?;
        if let Some(w) = &win {
            return region(sheet.root_element(), w, &mut book, epoch);
        }
        let (size, _) = bounds(sheet.root_element())?;
        info.push(json!({"name":name,"rows":size.0,"cols":size.1}));
    }
    if win.is_some() {
        return Err(missing());
    }
    Ok(metadata(info))
}
fn csv_data(path: &Path, tab: bool, win: Option<Window<'_>>, bytes: Vec<u8>) -> Result {
    let n = bytes.len() as u64;
    let (bytes, _) = files::decode(bytes, n, n)?;
    let mut reader = csv::ReaderBuilder::new()
        .delimiter(if tab { b'\t' } else { b',' })
        .flexible(true)
        .has_headers(false)
        .from_reader(bytes.as_bytes());
    let (mut height, mut width) = (0, 0);
    let mut cells = vec![];
    for row in reader.records() {
        let row = row.map_err(|_| broken())?;
        if let Some(w) = &win {
            if height >= w.to.0 {
                break;
            }
            if height >= w.from.0 {
                for c in w.from.1..w.to.1.min(row.len()) {
                    if w.visible((height, c)) && (!w.sparse || !row[c].is_empty()) {
                        cells.push(json!({"row":height,"col":c,"text":&row[c],"style":{}}))
                    }
                }
            }
        }
        width = width.max(row.len());
        height += 1;
    }
    if win.is_some() {
        return Ok(json!({"cells":cells,"widths":{},"heights":{},"merges":[]}));
    }
    let name = path.file_stem().unwrap_or_default().to_string_lossy();
    Ok(json!({"sheets":[{"name":name,"rows":height,"cols":width}],"notice":""}))
}
pub fn handle(path: &Path, i: &Input, bytes: Vec<u8>) -> Result {
    let window = if i.route.ends_with("/region") {
        let sheet = files::required(i, "sheet")?;
        let row = i.inclusive("row", 0, i64::MAX)?.unwrap_or(0) as usize;
        let col = i.inclusive("col", 0, i64::MAX)?.unwrap_or(0) as usize;
        let rows = i.inclusive("rows", 1, 200)?.unwrap_or(200) as usize;
        let cols = i.inclusive("cols", 1, 50)?.unwrap_or(50) as usize;
        Some(Window {
            sheet,
            from: (row, col),
            sparse: i.flag("sparse")?,
            to: (row.saturating_add(rows), col.saturating_add(cols)),
        })
    } else {
        None
    };
    match path
        .extension()
        .unwrap_or_default()
        .to_string_lossy()
        .to_ascii_lowercase()
        .as_str()
    {
        "xlsx" => xlsx(bytes, window),
        "xls" => crate::legacy_sheet::read(bytes, window),
        "csv" => csv_data(path, false, window, bytes),
        "tsv" => csv_data(path, true, window, bytes),
        _ => Err(fail(415, "此文件不是支持的表格格式")),
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn addresses() {
        assert_eq!(at("B202"), Some((201, 1)));
        assert_eq!(at("XFD1048576"), Some((1048575, 16383)));
        assert_eq!(at("XFE1"), None)
    }
}
