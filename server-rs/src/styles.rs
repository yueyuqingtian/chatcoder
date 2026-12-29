//! 只投影 UI 使用的受限样式；单元格中的值不会被当作 CSS、脚本或公式执行。
use crate::{office::*, store::*};
use std::collections::HashMap;
#[derive(Clone, Default)]
pub struct Style {
    pub css: V,
    pub format: String,
}
pub fn builtin(index: usize) -> &'static str {
    match index {
        1 => "0",
        2 => "0.00",
        3 => "#,##0",
        4 => "#,##0.00",
        9 => "0%",
        10 => "0.00%",
        14..=22 | 45..=47 => "yyyy-mm-dd",
        37 | 38 => "#,##0",
        39 | 40 => "#,##0.00",
        _ => "General",
    }
}
pub fn palette(index: usize) -> Option<String> {
    const COLORS: [&str; 64] = [
        "000000", "FFFFFF", "FF0000", "00FF00", "0000FF", "FFFF00", "FF00FF", "00FFFF", "000000",
        "FFFFFF", "FF0000", "00FF00", "0000FF", "FFFF00", "FF00FF", "00FFFF", "800000", "008000",
        "000080", "808000", "800080", "008080", "C0C0C0", "808080", "9999FF", "993366", "FFFFCC",
        "CCFFFF", "660066", "FF8080", "0066CC", "CCCCFF", "000080", "FF00FF", "FFFF00", "00FFFF",
        "800080", "800000", "008080", "0000FF", "00CCFF", "CCFFFF", "CCFFCC", "FFFF99", "99CCFF",
        "FF99CC", "CC99FF", "FFCC99", "3366FF", "33CCCC", "99CC00", "FFCC00", "FF9900", "FF6600",
        "666699", "969696", "003366", "339966", "003300", "333300", "993300", "993366", "333399",
        "333333",
    ];
    COLORS.get(index).map(|c| format!("#{c}"))
}
fn color(n: N<'_>) -> Option<String> {
    if let Some(code) = n
        .attribute("rgb")
        .filter(|s| matches!(s.len(), 6 | 8) && s.bytes().all(|c| c.is_ascii_hexdigit()))
    {
        return Some(format!("#{}", &code[code.len() - 6..]));
    }
    palette(n.attribute("indexed")?.parse().ok()?)
}
fn num(node: N<'_>, key: &str) -> usize {
    node.attribute(key)
        .and_then(|v| v.parse().ok())
        .unwrap_or_default()
}
fn group<'a>(book: N<'a>, key: &'static str) -> Vec<N<'a>> {
    child(book, key)
        .into_iter()
        .flat_map(|n| n.children())
        .filter(|v| v.is_element())
        .collect()
}
fn on(n: N<'_>, key: &'static str) -> bool {
    child(n, key).is_some_and(|x| !matches!(x.attribute("val"), Some("0" | "false")))
}
pub fn parse(xml_text: &str) -> Result<Vec<Style>> {
    let doc = xml(xml_text)?;
    let book = doc.root_element();
    let formats: HashMap<_, _> = group(book, "numFmts")
        .into_iter()
        .filter_map(|n| Some((num(n, "numFmtId"), n.attribute("formatCode")?)))
        .collect();
    let fonts = group(book, "fonts");
    let fills = group(book, "fills");
    let borders = group(book, "borders");
    let mut styles = vec![];
    for entry in group(book, "cellXfs") {
        if styles.len() >= 8192 {
            return Err(limit());
        }
        let fmt = num(entry, "numFmtId");
        let format = formats
            .get(&fmt)
            .copied()
            .unwrap_or_else(|| builtin(fmt))
            .chars()
            .take(128)
            .collect();
        let mut css = json!({"fontWeight":"normal","fontStyle":"normal","verticalAlign":"middle","whiteSpace":"pre"});
        if let Some(&font) = fonts.get(num(entry, "fontId")) {
            if on(font, "b") {
                css["fontWeight"] = json!("bold")
            }
            if on(font, "i") {
                css["fontStyle"] = json!("italic")
            }
            if let Some(name) = child(font, "name")
                .and_then(|n| n.attribute("val"))
                .filter(|v| v.len() < 128)
            {
                css["fontFamily"] = json!(name)
            }
            if let Some(size) = child(font, "sz")
                .and_then(|n| n.attribute("val")?.parse::<f64>().ok())
                .filter(|x| x.is_finite())
            {
                css["fontSize"] = json!(size.clamp(1., 500.))
            }
            if let Some(value) = child(font, "color").and_then(color) {
                css["color"] = json!(value)
            }
        }
        if let Some(fill) = fills
            .get(num(entry, "fillId"))
            .and_then(|n| child(*n, "patternFill"))
            && fill.attribute("patternType") == Some("solid")
            && let Some(value) = child(fill, "fgColor").and_then(color)
        {
            css["backgroundColor"] = json!(value)
        }
        if let Some(border) = borders.get(num(entry, "borderId")) {
            for (k, key) in [
                ("left", "borderLeft"),
                ("top", "borderTop"),
                ("right", "borderRight"),
                ("bottom", "borderBottom"),
            ] {
                if let Some(side) = child(*border, k)
                    && side.attribute("style").is_some()
                {
                    let value = child(side, "color")
                        .and_then(color)
                        .unwrap_or_else(|| "#999999".into());
                    css[key] = json!(format!("1px solid {value}"))
                }
            }
        }
        if let Some(a) = child(entry, "alignment") {
            if let Some(h @ ("left" | "right" | "center" | "justify")) = a.attribute("horizontal") {
                css["textAlign"] = json!(h)
            }
            if let Some(v @ ("top" | "bottom")) = a.attribute("vertical") {
                css["verticalAlign"] = json!(v)
            }
            if matches!(a.attribute("wrapText"), Some("1" | "true")) {
                css["whiteSpace"] = json!("pre-wrap")
            }
        }
        styles.push(Style { css, format })
    }
    Ok(styles)
}
pub fn number(value: f64, raw: &str, format: &str) -> String {
    let fmt = format.split(';').next().unwrap_or("");
    let places = fmt.split_once('.').map_or(0, |(_, s)| {
        s.chars().take_while(|c| *c == '0').count().min(15)
    });
    if fmt.contains('%') {
        return format!("{:.*}%", places, value * 100.);
    }
    let symbol = ["¥", "$", "€", "£"]
        .into_iter()
        .find(|s| fmt.contains(s))
        .unwrap_or("");
    if !symbol.is_empty() || fmt.contains("0.00") || fmt.contains("#,##0") {
        let mut txt = format!("{value:.places$}");
        if fmt.contains(',') && value.is_finite() {
            let offset = usize::from(txt.starts_with('-'));
            let mut pos = txt.find('.').unwrap_or(txt.len());
            while pos > offset + 3 {
                pos -= 3;
                txt.insert(pos, ',')
            }
        }
        return format!("{symbol}{txt}");
    }
    raw.to_owned()
}
pub fn serial(value: f64, fmt: &str, epoch1904: bool) -> Option<String> {
    let lower = fmt.to_ascii_lowercase();
    if !lower.contains(['y', 'd', 'h']) || !value.is_finite() || !(0.0..3_000_000.).contains(&value)
    {
        return None;
    }
    let days = if epoch1904 {
        value + 1462.
    } else if value > 0. && value < 60. {
        value + 1.
    } else {
        value
    };
    let base = chrono::NaiveDate::from_ymd_opt(1899, 12, 30)?.and_hms_opt(0, 0, 0)?;
    let stamp = base.checked_add_signed(chrono::Duration::milliseconds(
        (days * 86_400_000.).round() as i64,
    ))?;
    Some(
        stamp
            .format(if value < 1. {
                "%H:%M:%S"
            } else {
                "%Y-%m-%d %H:%M:%S"
            })
            .to_string(),
    )
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn limited_formats() {
        assert_eq!(number(0.125, "0.125", "0.0%"), "12.5%");
        assert_eq!(number(1234.5, "1234.5", "$#,##0.00"), "$1,234.50");
        // openpyxl 读取 Excel 日期序号为 datetime，零时分秒也保留。
        assert_eq!(
            serial(45292., "yyyy-mm-dd", false).unwrap(),
            "2024-01-01 00:00:00"
        );
        assert_eq!(
            serial(45292.5, "yyyy-mm-dd", false).unwrap(),
            "2024-01-01 12:00:00"
        );
        assert_eq!(serial(0.5, "hh:mm", false).unwrap(), "12:00:00")
    }
}
