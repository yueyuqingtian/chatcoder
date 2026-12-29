use crate::store::*;
use std::collections::HashMap;

pub struct Input {
    pub route: &'static str,
    pub method: String,
    pub ids: HashMap<String, String>,
    pub query: HashMap<String, String>,
    pub body: V,
}
pub fn invalid(location: &str, key: &str, why: &str, got: V) -> Fault {
    let (message, ctx) = match why {
        "missing" => ("Field required".into(), None),
        "int_parsing" => (
            "Input should be a valid integer, unable to parse string as an integer".into(),
            None,
        ),
        "bool_parsing" => (
            "Input should be a valid boolean, unable to interpret input".into(),
            None,
        ),
        "list_type" => ("Input should be a valid list".into(), None),
        "string_type" => ("Input should be a valid string".into(), None),
        "string_too_short" => (
            "String should have at least 1 character".into(),
            Some(json!({"min_length":1})),
        ),
        "string_too_long" => (
            "String should have at most 200 characters".into(),
            Some(json!({"max_length":200})),
        ),
        _ => ("Invalid input".into(), None),
    };
    validation(location, key, got, why, message, ctx)
}
pub(crate) fn validation(
    loc: &str,
    key: &str,
    got: V,
    kind: &str,
    msg: String,
    ctx: Option<V>,
) -> Fault {
    let mut detail = json!({"loc":[loc,key],"input":got,"type":kind,"msg":msg});
    if let Some(v) = ctx {
        detail["ctx"] = v
    }
    Fault(
        axum::http::StatusCode::UNPROCESSABLE_ENTITY,
        json!({"code":"validation_error","message":"请求参数错误","detail":[detail]}),
    )
}
impl Input {
    pub fn id(&self, key: &str) -> Result<i64> {
        let got = self.ids.get(key).ok_or_else(|| fail(400, "缺少路径参数"))?;
        got.parse()
            .map_err(|_| invalid("path", key, "int_parsing", json!(got)))
    }
    pub fn int(&self, key: &str) -> Result<Option<i64>> {
        self.query
            .get(key)
            .map(|s| {
                s.parse()
                    .map_err(|_| invalid("query", key, "int_parsing", json!(s)))
            })
            .transpose()
    }
    pub fn bounds(&self, k: &str, lo: i64, hi: i64) -> Result<Option<i64>> {
        self.range(k, lo, hi, lo == 1)
    }
    pub fn inclusive(&self, k: &str, lo: i64, hi: i64) -> Result<Option<i64>> {
        self.range(k, lo, hi, false)
    }
    fn range(&self, k: &str, lo: i64, hi: i64, strict_zero: bool) -> Result<Option<i64>> {
        let val = self.int(k)?;
        if let Some(n) = val {
            if n < lo {
                return Err(validation(
                    "query",
                    k,
                    json!(self.query[k]),
                    if strict_zero {
                        "greater_than"
                    } else {
                        "greater_than_equal"
                    },
                    if strict_zero {
                        "Input should be greater than 0".to_string()
                    } else {
                        format!("Input should be greater than or equal to {lo}")
                    },
                    Some(if strict_zero {
                        json!({"gt":0})
                    } else {
                        json!({"ge":lo})
                    }),
                ));
            }
            if n > hi {
                return Err(validation(
                    "query",
                    k,
                    json!(self.query[k]),
                    "less_than_equal",
                    format!("Input should be less than or equal to {hi}"),
                    Some(json!({"le":hi})),
                ));
            }
        }
        Ok(val)
    }
    pub fn limit(&self, default: i64, hi: i64) -> Result<i64> {
        let val = self.int("limit")?.unwrap_or(default);
        if val < 1 {
            return Err(validation(
                "query",
                "limit",
                json!(self.query["limit"]),
                "greater_than_equal",
                "Input should be greater than or equal to 1".into(),
                Some(json!({"ge":1})),
            ));
        }
        self.bounds("limit", 1, hi)?;
        Ok(val)
    }
    pub fn flag(&self, key: &str) -> Result<bool> {
        let Some(v) = self.query.get(key) else {
            return Ok(false);
        };
        match v.to_lowercase().as_str() {
            "1" | "true" | "yes" | "on" | "t" | "y" => Ok(true),
            "0" | "false" | "no" | "off" | "f" | "n" => Ok(false),
            _ => Err(invalid("query", key, "bool_parsing", json!(v))),
        }
    }
    pub fn required(&self, k: &str) -> Result<&str> {
        self.body
            .get(k)
            .ok_or_else(|| invalid("body", k, "missing", self.body.clone()))?
            .as_str()
            .ok_or_else(|| invalid("body", k, "string_type", self.body[k].clone()))
    }
    pub fn text(&self, k: &str) -> Result<Option<&str>> {
        if self.body[k].is_null() {
            Ok(None)
        } else {
            self.required(k).map(Some)
        }
    }
    pub fn boolean(&self, k: &str) -> Result<Option<bool>> {
        if self.body[k].is_null() {
            Ok(None)
        } else {
            self.body[k]
                .as_bool()
                .map(Some)
                .ok_or_else(|| invalid("body", k, "bool_parsing", self.body[k].clone()))
        }
    }
    pub fn number(&self, k: &str) -> Result<Option<i64>> {
        let v = &self.body[k];
        if v.is_null() {
            return Ok(None);
        }
        v.as_i64()
            .or_else(|| v.as_str()?.parse().ok())
            .map(Some)
            .ok_or_else(|| invalid("body", k, "int_parsing", v.clone()))
    }
}
