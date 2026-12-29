//! FastAPI 按方法匹配；Axum 静态末段优先。仅补同父路径、原方法确实存在的末段遮蔽，
//! 始终复用原 handler、读写检查、事务、统计模板，不扩展实际可用方法。
use std::collections::{BTreeMap, BTreeSet};

type Text = &'static str;
pub struct Binding {
    pub route: crate::kernel::Route,
    pub actual: Text,
    pub extra: Option<(Text, Text)>,
}
pub fn bindings(registry: &crate::kernel::Registry) -> Vec<Binding> {
    let mut all = Vec::new();
    let mut dynamic = BTreeMap::<_, Vec<_>>::new();
    let mut fixed = BTreeMap::<_, BTreeSet<_>>::new();
    for &route in &registry.routes {
        let methods = route.methods;
        let path = route.path;
        all.push(Binding {
            route,
            actual: path,
            extra: None,
        });
        if methods == "WS" {
            continue;
        }
        let Some((stem, name)) = path.rsplit_once('/') else {
            continue;
        };
        if let Some(key) = name.strip_prefix('{').and_then(|s| s.strip_suffix('}')) {
            dynamic.entry(stem).or_default().push((route, key));
        } else {
            fixed
                .entry((stem, name, path))
                .or_default()
                .extend(methods.split_ascii_whitespace());
        }
    }
    for ((stem, name, actual), mut covered) in fixed {
        for &(route, key) in dynamic.get(stem).into_iter().flatten() {
            for methods in route.methods.split_ascii_whitespace() {
                if covered.insert(methods) {
                    all.push(Binding {
                        route: crate::kernel::Route { methods, ..route },
                        actual,
                        extra: Some((key, name)),
                    });
                }
            }
        }
    }
    all
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn static_siblings_preserve_method() {
        let all = bindings(&crate::kernel::Registry::builtin().unwrap());
        let mut seen = BTreeSet::new();
        for route in &all {
            for verb in route.route.methods.split_ascii_whitespace() {
                assert!(seen.insert((route.actual, verb)));
            }
            if let Some((_, word)) = route.extra {
                assert_eq!(route.actual.rsplit('/').next(), Some(word));
                assert!(
                    !route.route.path.starts_with("/api/preview/")
                        && !route.route.path.starts_with("/api/upload")
                );
                assert!(!crate::addon_tasks::accepts_upload(route.route.path));
            }
        }
        for (path, verb, dynamic) in [
            (
                "/api/memories/consolidate",
                "DELETE",
                "/api/memories/{memory_id}",
            ),
            (
                "/api/skills/repos/import",
                "DELETE",
                "/api/skills/repos/{repo_id}",
            ),
            (
                "/api/skills/repos/import",
                "POST",
                "/api/skills/repos/import",
            ),
            ("/api/microapps/import", "GET", "/api/microapps/{appId}"),
            ("/api/microapps/import", "POST", "/api/microapps/import"),
            (
                "/api/microapps/{appId}/validate",
                "DELETE",
                "/api/microapps/{appId}/{version}",
            ),
            (
                "/api/exec-policy/tools",
                "PATCH",
                "/api/exec-policy/{rule_id}",
            ),
            (
                "/api/sessions/mention-candidates",
                "GET",
                "/api/sessions/mention-candidates",
            ),
        ] {
            let binding = all
                .iter()
                .find(|r| {
                    r.actual == path && r.route.methods.split_ascii_whitespace().any(|v| v == verb)
                })
                .unwrap();
            assert_eq!(binding.route.path, dynamic);
        }
    }
}
