//! 旧版表单会先校验整批导入项，再按网址去重；不能把无效排序默认为零。
use super::{Bookmark, Result, V, address, fail, invalid, valid, value};

fn order(b: &V) -> Result<i64> {
    let Some(raw) = b.get("sort_order") else {
        return Ok(0);
    };
    let parsed = raw
        .as_i64()
        .or_else(|| raw.as_bool().map(i64::from))
        .or_else(|| {
            let s = raw.as_str()?.trim();
            let integer = match s.split_once('.') {
                Some((n, zeros)) if !zeros.is_empty() && zeros.bytes().all(|v| v == b'0') => n,
                None => s,
                _ => return None,
            };
            // 老版接受整数字符串中的分位下划线，但不接受连续下划线或位于首尾的下划线。
            let bytes = integer.as_bytes();
            if bytes.contains(&b'_') {
                for (i, ch) in bytes.iter().enumerate() {
                    if *ch == b'_'
                        && !(i > 0
                            && bytes[i - 1].is_ascii_digit()
                            && bytes.get(i + 1).is_some_and(u8::is_ascii_digit))
                    {
                        return None;
                    }
                }
                return integer.replace('_', "").parse::<i64>().ok();
            }
            integer.parse::<i64>().ok()
        })
        .or_else(|| {
            if !raw.is_f64() {
                return None;
            }
            let n = raw.as_f64()?;
            (n.fract() == 0.0 && n >= i64::MIN as f64 && n < -(i64::MIN as f64)).then_some(n as i64)
        });
    parsed.ok_or_else(|| invalid("body", "sort_order", "int_parsing", raw.clone()))
}

pub(super) fn parse(b: &V, importing: bool) -> Result<Bookmark<'_>> {
    if !b.is_object() {
        return Err(fail(422, "书签必须是对象"));
    }
    for key in ["url", "title", "folder"] {
        if b.get(key).is_some_and(V::is_null) {
            return Err(invalid("body", key, "string_type", V::Null));
        }
    }
    let url = value(b, "url", 2000)?.ok_or_else(|| invalid("body", "url", "missing", V::Null))?;
    if b["url"].as_str() == Some("") {
        return Err(invalid(
            "body",
            "url",
            "string_too_short",
            V::String(String::new()),
        ));
    }
    let title = value(b, "title", 300)?.filter(|s| !s.is_empty());
    let folder = value(b, "folder", 120)?;
    let icon = value(b, "favicon_url", 2000)?.filter(|s| !s.is_empty());
    let order = order(b)?;
    if !valid(url) {
        return Err(if importing {
            fail(400, "导入文件包含无效书签地址")
        } else {
            address()
        });
    }
    Ok(Bookmark {
        url,
        title,
        folder,
        keep_empty_folder: b["folder"] != "",
        icon,
        order,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn imported_sort_and_invalid_duplicate_are_not_silently_accepted() {
        for v in [
            json!("-17"),
            json!(-17),
            json!(-17.0),
            json!("-17.0"),
            json!("-1_7.00"),
        ] {
            let b = json!({"url":"https://test.invalid/import","sort_order":v});
            assert_eq!(parse(&b, true).unwrap().order, -17);
        }
        for v in [
            json!("invalid"),
            json!(8.5),
            json!("1__7"),
            V::Null,
            json!([]),
        ] {
            let b = json!({"url":"https://test.invalid/import","sort_order":v});
            assert!(parse(&b, true).is_err());
        }
    }
    /// 重复链接的最后一行不是清洗机制；前面的坏行也必须阻止整批写入。
    #[test]
    fn invalid_shadowed_row_is_rejected_before_any_insert() {
        use crate::browser::{IMPORT, import};
        use crate::{input::Input, store::Connection};
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(
            "CREATE TABLE browser_bookmarks (
            id INTEGER PRIMARY KEY, url TEXT UNIQUE, title TEXT, folder TEXT, favicon_url TEXT,
            sort_order INTEGER, created_at TEXT, updated_at TEXT
        )",
        )
        .unwrap();
        let invoke = |items| {
            import(
                &db,
                &Input {
                    route: IMPORT,
                    method: "POST".into(),
                    ids: Default::default(),
                    query: Default::default(),
                    body: json!({"items":items}),
                },
            )
        };
        let url = "https://local.invalid/book";
        let err = invoke(json!([
            {"url":"https://local.invalid/other"},
            {"url":url,"sort_order":"bad"},
            {"url":url,"sort_order":2}
        ]))
        .unwrap_err();
        assert_eq!(err.0.as_u16(), 422);
        let count = || {
            db.query_row("SELECT count(*) FROM browser_bookmarks", [], |r| {
                r.get::<_, i64>(0)
            })
            .unwrap()
        };
        assert_eq!(count(), 0);

        assert_eq!(
            invoke(json!([
                {"url":url,"title":"first"},
                {"url":url,"title":"pinned","sort_order":"-8"}
            ]))
            .unwrap(),
            json!({"imported":1})
        );
        assert_eq!(
            invoke(json!([{"url":url,"title":"do not replace"}])).unwrap(),
            json!({"imported":0})
        );
        let pinned = db
            .query_row("SELECT title,sort_order FROM browser_bookmarks", [], |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?))
            })
            .unwrap();
        assert_eq!(pinned, ("pinned".into(), -8));
        assert_eq!(count(), 1);
    }
}
