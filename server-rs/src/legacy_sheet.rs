//! Excel 97-2003 的只读 BIFF8 样式投影。值交给 calamine；仅扫描 Workbook 流的显示属性。
use crate::{
    office::{MB, broken, limit},
    sheets::{Point, Window, metadata, missing},
    store::*,
    styles::{self, Style},
};
use calamine::{Data, Reader, Xls, XlsOptions};
use std::{
    collections::{BTreeSet, HashMap},
    io::{Cursor, Read},
};
fn word(row: &[u8], offset: usize) -> usize {
    row.get(offset..offset + 2)
        .map_or(0, |b| usize::from(u16::from_le_bytes([b[0], b[1]])))
}
fn label(data: &[u8], n: usize, at: usize) -> String {
    let Some(fmt) = data.get(at) else {
        return String::new();
    };
    let raw = &data[at + 1..];
    if fmt & 1 != 0 {
        String::from_utf16_lossy(
            &raw.as_chunks::<2>()
                .0
                .iter()
                .take(n.min(128))
                .map(|b| u16::from_le_bytes([b[0], b[1]]))
                .collect::<Vec<_>>(),
        )
    } else {
        raw.iter()
            .take(n.min(128))
            .map(|b| char::from(*b))
            .collect()
    }
}
#[derive(Default)]
struct Layout {
    dims: Point,
    styles: Vec<Style>,
    assignment: HashMap<Point, usize>,
    heights: HashMap<usize, f64>,
    widths: HashMap<usize, f64>,
}
fn rgb(key: usize, colors: &HashMap<usize, String>) -> Option<String> {
    colors
        .get(&key)
        .cloned()
        .or_else(|| styles::palette(key).map(|s| s.to_ascii_lowercase()))
}
fn format(
    row: &[u8],
    fonts: &[V],
    custom: &HashMap<usize, String>,
    colors: &HashMap<usize, String>,
) -> Style {
    let face = word(row, 0);
    let mut css = fonts
        .get(face - usize::from(face > 4))
        .cloned()
        .unwrap_or_else(|| json!({}));
    let align = row[6];
    if let Some(name) = match align & 7 {
        1 => Some("left"),
        2 => Some("center"),
        3 => Some("right"),
        _ => None,
    } {
        css["textAlign"] = json!(name)
    }
    css["whiteSpace"] = json!(if align & 8 > 0 { "pre-wrap" } else { "pre" });
    if row[17] >> 2 != 0
        && let Some(value) = rgb(word(row, 18) & 127, colors)
    {
        css["backgroundColor"] = json!(value)
    }
    let border = word(row, 10);
    for (index, attr) in ["borderLeft", "borderRight", "borderTop", "borderBottom"]
        .iter()
        .enumerate()
    {
        if border >> (index * 4) & 15 == 0 {
            continue;
        }
        let code = word(row, 12 + index / 2 * 2) >> (index % 2 * 7) & 127;
        let color = rgb(code, colors).unwrap_or_else(|| "#999999".into());
        css[*attr] = json!(format!("1px solid {color}"))
    }
    let key = word(row, 2);
    Style {
        css,
        format: custom
            .get(&key)
            .cloned()
            .unwrap_or_else(|| styles::builtin(key).into()),
    }
}
fn layout(bytes: &[u8], sheet: usize, points: &BTreeSet<Point>) -> Result<Layout> {
    let mut book = cfb::CompoundFile::open(Cursor::new(bytes)).map_err(|_| broken())?;
    let file = if book.is_stream("Workbook") {
        "Workbook"
    } else {
        "Book"
    };
    let stream = book.open_stream(file).map_err(|_| broken())?;
    let mut raw = vec![];
    stream
        .take((10 * MB + 1) as u64)
        .read_to_end(&mut raw)
        .map_err(|_| broken())?;
    if raw.len() > 10 * MB {
        return Err(limit());
    }
    let mut output = Layout::default();
    let mut fonts = vec![];
    let mut xfs = vec![];
    let mut formats = HashMap::new();
    let mut colors = HashMap::new();
    let mut pos = 0;
    let mut current = 0;
    let mut inside = false;
    let mut globals = true;
    while pos + 4 <= raw.len() {
        let code = word(&raw, pos);
        let size = word(&raw, pos + 2);
        pos += 4;
        let record = raw.get(pos..pos + size).ok_or_else(broken)?;
        pos += size;
        if code == 0x809 && word(record, 2) == 0x10 {
            inside = current == sheet;
            current += 1;
        }
        if code == 0xa {
            if inside {
                break;
            }
            globals = false;
            continue;
        }
        if globals {
            match code {
                0x31 if size >= 16 => {
                    if fonts.len() > 4096 {
                        return Err(limit());
                    }
                    let mut css = json!({"fontFamily":label(record,record[14]as usize,15),"fontSize":word(record,0)as f64/20.,
              "fontWeight":if word(record,6)>=700{"bold"}else{"normal"},
              "fontStyle":if word(record,2)&2>0{"italic"}else{"normal"}});
                    if let Some(color) = rgb(word(record, 4), &colors) {
                        css["color"] = json!(color)
                    }
                    fonts.push(css)
                }
                0x41e if size > 4 => {
                    formats.insert(word(record, 0), label(record, word(record, 2), 4));
                }
                0xe0 if size >= 20 => {
                    if xfs.len() > 8192 {
                        return Err(limit());
                    }
                    xfs.push(record)
                }
                0x92 if size > 2 => {
                    for (i, b) in record[2..].as_chunks::<4>().0.iter().take(56).enumerate() {
                        colors.insert(8 + i, format!("#{:02x}{:02x}{:02x}", b[0], b[1], b[2]));
                    }
                }
                _ => {}
            }
        } else if inside {
            let r = word(record, 0);
            let c = word(record, 2);
            match code {
                0x200 if size >= 12 => {
                    output.dims = (word(record, 4) + word(record, 6) * 65536, word(record, 10));
                }
                0x208 if size >= 8 => {
                    output.heights.insert(
                        r,
                        ((word(record, 6) & 0x7fff) as f64 / 20. * 4. / 3.).clamp(26., 300.),
                    );
                }
                0x7d if size >= 6 => {
                    for k in r..=c.min(255) {
                        output
                            .widths
                            .insert(k, (word(record, 4) as f64 / 256. * 7.).clamp(32., 600.));
                    }
                }
                0xbd | 0xbe if size >= 8 => {
                    let step = if code == 0xbd { 6 } else { 2 };
                    for col in c..=word(record, size - 2).min(255) {
                        if points.contains(&(r, col)) {
                            output
                                .assignment
                                .insert((r, col), word(record, 4 + step * (col - c)));
                        }
                    }
                }
                6 | 0xfd | 0x203 | 0x204 | 0x205 | 0x201 | 0x27e if points.contains(&(r, c)) => {
                    output.assignment.insert((r, c), word(record, 4));
                }
                _ => {}
            }
        }
    }
    output.styles = xfs
        .into_iter()
        .map(|row| format(row, &fonts, &formats, &colors))
        .collect();
    Ok(output)
}
fn show(cell: Option<&Data>, fmt: &str) -> String {
    match cell {
        Some(Data::Bool(v)) => if *v { "1" } else { "0" }.to_owned(),
        Some(Data::DateTime(dt)) => dt
            .as_datetime()
            .map(|d| d.format("%Y-%m-%d %H:%M:%S").to_string())
            .unwrap_or_default(),
        Some(Data::Int(v)) => styles::number(*v as f64, &format!("{v}.0"), fmt),
        Some(Data::Float(v)) => styles::number(*v, &format!("{v:?}"), fmt),
        Some(other) => other.to_string(),
        None => String::new(),
    }
}
pub fn read(bytes: Vec<u8>, window: Option<Window<'_>>) -> Result {
    let mut options = XlsOptions::default();
    options.max_cells = 1_000_000;
    let mut doc =
        Xls::new_with_options(Cursor::new(bytes.as_slice()), options).map_err(|_| broken())?;
    let mut info = vec![];
    for (idx, name) in doc.sheet_names().into_iter().enumerate() {
        if window.as_ref().is_some_and(|w| w.sheet != name) {
            continue;
        }
        let cells = doc.worksheet_range(&name).map_err(|_| broken())?;
        let mut dims = cells
            .end()
            .map_or((0, 0), |(r, c)| (r as usize + 1, c as usize + 1));
        let mut merged = vec![];
        for m in doc.merge_cells_by_sheet_id(idx).map_err(|_| broken())? {
            let rect = [
                m.start.0 as usize,
                m.start.1 as usize,
                m.end.0 as usize + 1,
                m.end.1 as usize + 1,
            ];
            dims.0 = dims.0.max(rect[2]);
            dims.1 = dims.1.max(rect[3]);
            if window.as_ref().is_some_and(|w| w.crosses(rect)) {
                merged.push(rect)
            }
        }
        if let Some(w) = &window {
            if merged.len() > 10000 {
                return Err(limit());
            }
            let points = w.points(dims, &merged);
            let anchors: BTreeSet<_> = merged.iter().map(|m| (m[0], m[1])).collect();
            let details = layout(&bytes, idx, &points)?;
            let mut out = vec![];
            let mut widths = json!({});
            let mut heights = json!({});
            let mut total = 0;
            for p in points {
                let id = details.assignment.get(&p).copied().unwrap_or(15);
                let default = Style::default();
                let style = details
                    .styles
                    .get(id)
                    .or_else(|| details.styles.first())
                    .unwrap_or(&default);
                let text = show(cells.get_value((p.0 as u32, p.1 as u32)), &style.format);
                if w.sparse
                    && text.is_empty()
                    && !details.assignment.contains_key(&p)
                    && !anchors.contains(&p)
                {
                    continue;
                }
                total += text.len();
                if total > 8 * MB {
                    return Err(limit());
                }
                out.push(json!({"row":p.0,"col":p.1,"text":text,"style":style.css}));
            }
            for row in w.from.0..w.to.0.min(dims.0) {
                heights[row.to_string()] = match details.heights.get(&row) {
                    Some(v) if *v <= 26. || *v >= 300. => json!(*v as usize),
                    Some(v) => json!(v),
                    None => json!(28),
                }
            }
            for col in w.from.1..w.to.1.min(dims.1) {
                widths[col.to_string()] = match details.widths.get(&col) {
                    Some(v) if *v <= 32. || *v >= 600. => json!(*v as usize),
                    Some(v) => json!(v),
                    None => json!(96),
                }
            }
            return Ok(json!({"cells":out,"merges":merged,"widths":widths,"heights":heights}));
        }
        info.push(json!({"name":name,"rows":dims.0,"cols":dims.1}));
    }
    if window.is_some() {
        return Err(missing());
    }
    Ok(metadata(info))
}
