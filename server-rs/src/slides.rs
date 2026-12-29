//! PPTX/PPSX 静态预览：不加载外部关系，不播放嵌入对象。遵循幻灯片清单顺序而非 ZIP 文件名。
use crate::{office::*, store::*};
use base64::{Engine, engine::general_purpose::STANDARD};
use image::{ImageFormat, ImageReader};
use std::{collections::HashMap, io::Cursor, path::Path};
const REL: &str = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
type Box4 = [i64; 4];
fn invalid() -> Fault {
    fail(422, "文稿已损坏、加密，或不支持此文稿结构")
}
fn parse_num(raw: &str) -> Result<i64> {
    // plan-fix24-8：WPS 等导出器会在坐标/字号属性中写入浮点数字（如 "2000.0"），按有限值取整兼容。
    if let Ok(v) = raw.parse::<i64>() {
        return Ok(v);
    }
    let f = raw.parse::<f64>().map_err(|_| invalid())?;
    if !f.is_finite() {
        return Err(invalid());
    }
    Ok(f.round() as i64)
}
fn numeric(n: N<'_>, name: &str) -> Result<i64> {
    parse_num(n.attribute(name).unwrap_or("0"))
}
fn position(n: N<'_>) -> Option<Box4> {
    let p = child(n, "off")?;
    let dim = child(n, "ext")?;
    let x = numeric(p, "x").ok()?;
    let y = numeric(p, "y").ok()?;
    let w = numeric(dim, "cx").ok()?;
    let h = numeric(dim, "cy").ok()?;
    (w > 0
        && h > 0
        && x.unsigned_abs().max(y.unsigned_abs()) <= 200_000_000
        && w.max(h) <= 200_000_000)
        .then_some([x, y, w, h])
}
fn color(n: Option<N<'_>>, default: &str) -> String {
    n.and_then(|v| child(v, "solidFill"))
        .and_then(|v| child(v, "srgbClr"))
        .and_then(|v| v.attribute("val"))
        .filter(|s| s.len() == 6 && s.bytes().all(|b| b.is_ascii_hexdigit()))
        .map_or_else(|| default.to_owned(), |v| format!("#{v}"))
}
fn placeholder<'a>(shape: N<'a>) -> Option<&'a str> {
    let tag = child(child(child(shape, "nvSpPr")?, "nvPr")?, "ph")?;
    Some(tag.attribute("idx").unwrap_or("0"))
}
fn shape_box(shape: N<'_>) -> Option<Box4> {
    child(shape, "spPr")
        .and_then(|n| child(n, "xfrm"))
        .and_then(position)
        .or_else(|| child(shape, "xfrm").and_then(position))
}
fn local_image(bytes: &[u8]) -> Option<&'static str> {
    let fmt = image::guess_format(bytes).ok()?;
    let mime = match fmt {
        ImageFormat::Png => "image/png",
        ImageFormat::Jpeg => "image/jpeg",
        ImageFormat::Gif => "image/gif",
        ImageFormat::WebP => "image/webp",
        ImageFormat::Bmp => "image/bmp",
        _ => return None,
    };
    let make = || ImageReader::with_format(Cursor::new(bytes), fmt);
    let (w, h) = make().into_dimensions().ok()?;
    if u64::from(w) * u64::from(h) > 16_000_000 {
        return None;
    }
    let mut reader = make();
    let mut limits = image::Limits::default();
    limits.max_alloc = Some(64 * MB as u64);
    reader.limits(limits);
    reader.decode().ok()?;
    Some(mime)
}
struct Slides {
    pack: Package,
    media: V,
    bytes: usize,
    count: usize,
    layouts: HashMap<String, HashMap<String, Box4>>,
    xml_left: usize,
}
impl Slides {
    fn data(&mut self, name: &str) -> Result<String> {
        let text = self
            .pack
            .text(name, self.xml_left.min(4 * MB))
            .map_err(|err| {
                if err.0 == 413 {
                    fail(413, "文稿内容超过预览上限")
                } else {
                    invalid()
                }
            })?;
        self.xml_left -= text.len();
        if text.contains("<!DOCTYPE") || text.contains("<!ENTITY") || text.contains('\0') {
            return Err(fail(422, "演示文稿包含不支持的 XML 内容"));
        }
        Ok(text)
    }
    fn image(&mut self, key: &str) -> Option<String> {
        if self.media.get(key).is_some() {
            return Some(key.to_owned());
        }
        let lower = key.to_ascii_lowercase();
        if !lower.starts_with("ppt/media/") || !self.pack.contains(key) {
            return None;
        }
        let remain = (12 * MB).saturating_sub(self.bytes).min(4 * MB);
        if remain == 0 {
            return None;
        }
        let bytes = self.pack.bytes(key, remain).ok()?;
        self.bytes += bytes.len();
        let mime = local_image(&bytes)?;
        self.media[key] = json!(format!("data:{mime};base64,{}", STANDARD.encode(bytes)));
        Some(key.to_owned())
    }
    fn layout(&mut self, name: &str) -> Result<()> {
        if self.layouts.contains_key(name) || !self.pack.contains(name) {
            return Ok(());
        }
        let Ok(raw) = self.data(name) else {
            return Ok(());
        };
        let Ok(doc) = xml(&raw) else {
            return Ok(());
        };
        let mut placements = HashMap::new();
        for shape in doc.descendants().filter(|v| v.tag_name().name() == "sp") {
            if let (Some(index), Some(pos)) = (placeholder(shape), shape_box(shape)) {
                placements.insert(index.to_owned(), pos);
            }
        }
        self.layouts.insert(name.to_owned(), placements);
        Ok(())
    }
    fn collect_shapes(
        &mut self,
        container: N<'_>,
        assets: &HashMap<String, String>,
        layout: Option<&String>,
        width: i64,
        height: i64,
        items: &mut Vec<V>,
    ) -> Result<()> {
        for shape in container.children().filter(|n| n.is_element()) {
            let tag = shape.tag_name().name();
            if tag == "grpSp" {
                self.collect_shapes(shape, assets, layout, width, height, items)?;
                continue;
            }
            if matches!(tag, "nvGrpSpPr" | "grpSpPr") {
                continue;
            }
            self.count += 1;
            if self.count > 12000 {
                return Err(fail(413, "幻灯片对象过多，请使用外部应用打开"));
            }
            let mut lines = vec![];
            for p in shape.descendants().filter(|n| n.tag_name().name() == "p") {
                lines.push(
                    p.descendants()
                        .filter(|n| n.tag_name().name() == "t")
                        .filter_map(|n| n.text())
                        .collect::<String>(),
                );
            }
            let text = lines
                .join("\n")
                .trim()
                .chars()
                .take(12000)
                .collect::<String>();
            let picture = child(shape, "blipFill")
                .and_then(|n| child(n, "blip"))
                .and_then(|n| n.attribute((REL, "embed")))
                .and_then(|key| assets.get(key))
                .and_then(|name| self.image(name));
            let fill = color(child(shape, "spPr"), "");
            if text.is_empty() && picture.is_none() && fill.is_empty() {
                continue;
            }
            let idx = items.len() as i64;
            let [x, y, w, h] = shape_box(shape)
                .or_else(|| self.layouts.get(layout?)?.get(placeholder(shape)?).copied())
                .unwrap_or([
                    width / 16,
                    height * (1 + idx * 2) / 16,
                    width * 7 / 8,
                    height / 8,
                ]);
            let font = shape.descendants().find(|n| n.tag_name().name() == "rPr");
            let pt = font
                .and_then(|f| f.attribute("sz"))
                .and_then(|s| parse_num(s).ok())
                .unwrap_or(2000)
                .clamp(600, 12000)
                * 127;
            let bold = matches!(font.and_then(|f| f.attribute("b")), Some("1" | "true"));
            let align = match shape
                .descendants()
                .find(|n| n.tag_name().name() == "pPr")
                .and_then(|p| p.attribute("algn"))
            {
                Some("r") => "right",
                Some("ctr") => "center",
                _ => "left",
            };
            items.push(
                json!({"x":x,"y":y,"w":w,"h":h,"text":text,"fill":fill,"font":pt,"bold":bold,
                   "color":color(font,"#172033"),"image":picture,"align":align}),
            );
        }
        Ok(())
    }
    fn page(&mut self, name: &str, width: i64, height: i64) -> Result {
        if !name.to_ascii_lowercase().starts_with("ppt/slides/") {
            return Err(invalid());
        }
        let raw = self.data(name)?;
        let assets = self.pack.links(name).unwrap_or_default();
        let layout = assets
            .values()
            .filter(|v| v.to_ascii_lowercase().starts_with("ppt/slidelayouts/"))
            .min()
            .cloned();
        if let Some(ref lname) = layout {
            self.layout(lname)?;
        }
        let doc = xml(&raw).map_err(|_| invalid())?;
        let content = child(doc.root_element(), "cSld");
        let bg = color(
            content
                .and_then(|n| child(n, "bg"))
                .and_then(|n| child(n, "bgPr")),
            "#ffffff",
        );
        let mut items = vec![];
        if let Some(tree) = content.and_then(|n| child(n, "spTree")) {
            self.collect_shapes(tree, &assets, layout.as_ref(), width, height, &mut items)?;
        }
        Ok(json!({"items":items,"background":bg}))
    }
}
pub fn read(path: &Path, bytes: Vec<u8>) -> Result {
    let ext = path
        .extension()
        .unwrap_or_default()
        .to_string_lossy()
        .to_ascii_lowercase();
    if !matches!(ext.as_str(), "pptx" | "ppsx") {
        return Err(fail(415, "该格式暂不支持幻灯片预览"));
    }
    let mut pack = Package::open(bytes).map_err(|e| {
        if e.0 == 413 {
            fail(413, "演示文稿资源过多，请使用外部应用打开")
        } else {
            invalid()
        }
    })?;
    pack.restrict_presentation()?;
    let mut deck = Slides {
        pack,
        media: json!({}),
        bytes: 0,
        count: 0,
        layouts: HashMap::new(),
        xml_left: 48 * MB,
    };
    let body = deck.data("ppt/presentation.xml")?;
    let doc = xml(&body).map_err(|_| invalid())?;
    let refs = deck
        .pack
        .links("ppt/presentation.xml")
        .map_err(|_| invalid())?;
    let (w, h) = match child(doc.root_element(), "sldSz") {
        Some(size) => (numeric(size, "cx")?, numeric(size, "cy")?),
        None => (12192000, 6858000),
    };
    if !(1001..=100_000_000).contains(&w) || !(1001..=100_000_000).contains(&h) {
        return Err(invalid());
    }
    let mut pages = vec![];
    if let Some(list) = child(doc.root_element(), "sldIdLst") {
        let entries = children(list, "sldId").collect::<Vec<_>>();
        if entries.len() > 200 {
            return Err(fail(413, "文稿超过 200 页，请使用外部应用打开"));
        }
        for entry in entries {
            let key = entry.attribute((REL, "id")).ok_or_else(invalid)?;
            pages.push(deck.page(refs.get(key).ok_or_else(invalid)?, w, h)?)
        }
    }
    if pages.is_empty() {
        return Err(fail(422, "文稿中没有可查看的幻灯片"));
    }
    let mut result = json!({"width":w,"height":h});
    result["slides"] = V::Array(pages);
    result["media"] = deck.media;
    Ok(result)
}
