//! 有界只读 OOXML；关系只指向同包内部条目，禁止外部 URL、DTD、实体与任意文件解压。
use crate::store::*;
use roxmltree::{Document, Node, ParsingOptions};
use std::{
    collections::HashMap,
    io::{Cursor, Read},
};
pub const MB: usize = 1024 * 1024;
pub fn broken() -> Fault {
    fail(422, "表格已损坏、加密或格式不受支持")
}
pub fn limit() -> Fault {
    fail(413, "文档解压后过大，无法预览")
}
pub fn xml(raw: &str) -> Result<Document<'_>> {
    if raw.contains('\0') || raw.contains("<!DOCTYPE") || raw.contains("<!ENTITY") {
        return Err(broken());
    }
    Document::parse_with_options(
        raw.trim_start_matches('\u{feff}'),
        ParsingOptions {
            allow_dtd: false,
            nodes_limit: 800_000,
            ..Default::default()
        },
    )
    .map_err(|_| broken())
}
pub type N<'a> = Node<'a, 'a>;
pub fn children<'a>(node: N<'a>, key: &'static str) -> impl Iterator<Item = N<'a>> {
    node.children()
        .filter(move |n| n.is_element() && n.tag_name().name() == key)
}
pub fn child<'a>(node: N<'a>, key: &'static str) -> Option<N<'a>> {
    children(node, key).next()
}
pub fn attr<'a>(n: N<'a>, name: &str) -> Option<&'a str> {
    n.attributes().find(|a| a.name() == name).map(|a| a.value())
}
pub struct Package {
    zip: zip::ZipArchive<Cursor<Vec<u8>>>,
    left: usize,
}
impl Package {
    pub fn open(bytes: Vec<u8>) -> Result<Self> {
        let bad = || fail(422, "文档已损坏或加密，无法预览");
        let file = Cursor::new(bytes);
        let zip = zip::ZipArchive::new(file).map_err(|_| bad())?;
        if zip.len() > 8192 || zip.decompressed_size().is_none_or(|n| n > 100 * MB as u128) {
            return Err(limit());
        }
        Ok(Self {
            zip,
            left: 100 * MB,
        })
    }
    pub fn restrict_presentation(&mut self) -> Result<()> {
        // plan-fix24-8：兼容 WPS/Office 导出的大型企业模板（较多母版/媒体条目及偶发大小写重复元数据条目）。
        if self.zip.len() > 5000
            || self
                .zip
                .decompressed_size()
                .is_none_or(|n| n > 150 * MB as u128)
        {
            return Err(fail(413, "演示文稿资源过多，请使用外部应用打开"));
        }
        self.left = 60 * MB;
        Ok(())
    }
    fn resolve_name(&self, name: &str) -> Option<String> {
        if self.zip.index_for_name(name).is_some() {
            return Some(name.to_owned());
        }
        let target = name.replace('\\', "/");
        for i in 0..self.zip.len() {
            if let Some(Ok(entry)) = self.zip.name_for_index(i)
                && entry.replace('\\', "/").eq_ignore_ascii_case(&target)
            {
                return Some(entry.into_owned());
            }
        }
        None
    }
    pub fn contains(&self, name: &str) -> bool {
        self.resolve_name(name).is_some()
    }
    pub fn bytes(&mut self, name: &str, max: usize) -> Result<Vec<u8>> {
        let actual = self.resolve_name(name).ok_or_else(broken)?;
        let entry = self.zip.by_name(&actual).map_err(|_| broken())?;
        let limit_bytes = max.min(self.left);
        if entry.size() > limit_bytes as u64 {
            return Err(limit());
        }
        let mut buf = Vec::with_capacity(entry.size() as usize);
        entry
            .take((limit_bytes + 1) as u64)
            .read_to_end(&mut buf)
            .map_err(|_| broken())?;
        if buf.len() > limit_bytes {
            return Err(limit());
        }
        self.left -= buf.len();
        Ok(buf)
    }
    pub fn text(&mut self, name: &str, max: usize) -> Result<String> {
        String::from_utf8(self.bytes(name, max)?).map_err(|_| broken())
    }
    pub fn links(&mut self, name: &str) -> Result<HashMap<String, String>> {
        let (folder, file) = name.rsplit_once('/').ok_or_else(broken)?;
        let rel = format!("{folder}/_rels/{file}.rels");
        if !self.contains(&rel) {
            return Ok(HashMap::new());
        }
        let raw = self.text(&rel, 2 * MB)?;
        let book = xml(&raw)?;
        let mut out = HashMap::new();
        for item in children(book.root_element(), "Relationship") {
            if item.attribute("TargetMode").unwrap_or("Internal") != "Internal" {
                continue;
            }
            let (Some(id), Some(dest)) = (item.attribute("Id"), item.attribute("Target")) else {
                continue;
            };
            if let Some(value) = resolve(folder, dest) {
                out.insert(id.to_owned(), value);
            }
        }
        Ok(out)
    }
}
fn resolve(folder: &str, value: &str) -> Option<String> {
    // plan-fix24-8：WPS 导出的 .rels 偶发反斜杠路径（如 ..\media\image1.png），归一化后再校验越界。
    let normalized = value.replace('\\', "/");
    if normalized.is_empty() || normalized.contains([':', '\0']) || normalized.starts_with("//") {
        return None;
    }
    let mut target: Vec<_> = if normalized.starts_with('/') {
        vec![]
    } else {
        folder.split('/').collect()
    };
    for part in normalized.split('/') {
        match part {
            "." | "" => {}
            ".." => {
                target.pop()?;
            }
            s => target.push(s),
        }
    }
    if target.first() != folder.split('/').next().as_ref() {
        return None;
    }
    Some(target.join("/"))
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn local_parts() {
        assert_eq!(
            resolve("xl", "/xl/worksheets/sheet1.xml").as_deref(),
            Some("xl/worksheets/sheet1.xml")
        );
        assert_eq!(
            resolve("ppt/slides", "../media/a.png").as_deref(),
            Some("ppt/media/a.png")
        );
        assert_eq!(resolve("xl", "https://invalid.invalid/a"), None);
    }
}
