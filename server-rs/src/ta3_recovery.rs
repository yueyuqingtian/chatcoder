//! plan-auth23-2 只在实际拒绝或缺少模型授权时恢复，状态读取保持纯本地。
use super::{Accounts, Snapshot, storage, wire};
use crate::store::*;
use std::time::Duration;

impl Accounts {
    pub(super) async fn renew(
        &self,
        db: &Db,
        row: Snapshot,
        login: storage::Login,
    ) -> Result<(Snapshot, storage::Login)> {
        let fresh = self.remote.refresh(&row, &login).await?;
        let copy = fresh.clone();
        let id = row.id;
        // 远端可能轮转刷新令牌，即使后续目录请求失败，也不能丢掉新令牌。
        let saved = db
            .run(true, move |c| {
                row.persist(c, Some(copy), true)?;
                storage::read(c, id)
            })
            .await?;
        self.lock()?.grants.remove(&id);
        Ok((saved, fresh))
    }

    async fn directory(
        &self,
        row: &Snapshot,
        login: &storage::Login,
        alternative: bool,
        allow_org_fallback: bool,
    ) -> Result<(String, wire::Catalog)> {
        tokio::time::timeout(
            Duration::from_secs(32),
            self.remote.models(row, login, alternative, allow_org_fallback),
        )
        .await
        .map_err(|_| fail(504, "Ta+3 同步目录超时（32s），请检查网络或代理设置"))?
    }

    pub(super) async fn sync_catalogue(
        &self,
        db: &Db,
        row: Snapshot,
        login: storage::Login,
        alternative: bool,
    ) -> Result {
        self.sync_scoped(db, row, login, alternative, false).await
    }

    pub(super) async fn sync_scoped(
        &self,
        db: &Db,
        row: Snapshot,
        login: storage::Login,
        alternative: bool,
        dispatch: bool,
    ) -> Result {
        let allow_fallback = !dispatch && !alternative;
        let (row, login, (org, models)) = match self.directory(&row, &login, alternative, allow_fallback).await {
            Err(Fault(code, _)) if code.as_u16() == 401 => {
                let (row, login) = self.renew(db, row, login).await?;
                let catalog = self.directory(&row, &login, alternative, allow_fallback).await?;
                (row, login, catalog)
            }
            other => (row, login, other?),
        };
        // plan-tr23-1 后台恢复只能沿用原组织，切换组织必须由用户发起。
        if dispatch && org != login.org {
            return Err(fail(403, "Ta+3 当前组织已变化，请核对组织后重新发送"));
        }
        self.lock()?.grants.remove(&row.id);
        db.run(true, move |c| row.sync(c, login, org, models)).await
    }

    pub(crate) async fn reconcile_labels(db: &Db) -> Result<()> {
        // plan-auth23-2 仅在本机解封成功后纠正旧徽标，不因暂时无法读取就注销账号。
        db.run(true,|c|{
            let mut stmt=c.prepare("SELECT p.id FROM providers p JOIN ta3_auth a ON a.provider_id=p.id
                WHERE p.api_format='ta3' AND coalesce(p.auth_status,'')<>'logged_in' AND a.access_token IS NOT NULL")?;
            let ids=stmt.query_map([],|r|r.get::<_,i64>(0))?.collect::<rusqlite::Result<Vec<_>>>()?;
            for id in ids {
                if let Ok(login)=storage::read(c,id).and_then(|row|row.open()) {
                    c.execute("UPDATE providers SET account_label=?,auth_status='logged_in' WHERE id=?",params![login.label,id])?;
                }
            }
            Ok(())
        }).await
    }

    pub(crate) async fn repair_catalogues(&self, db: Db) {
        let Ok(ids)=db.run(false,|c|{
            let mut query=c.prepare("SELECT DISTINCT p.id FROM providers p JOIN ta3_auth a ON a.provider_id=p.id
                LEFT JOIN models m ON m.provider_id=p.id WHERE p.api_format='ta3' AND p.is_active
                AND p.auth_status='logged_in' AND a.access_token IS NOT NULL AND (m.id IS NULL OR (m.api_format='ta3'
                AND m.is_active AND m.source_type='byok' AND coalesce(m.api_key,'')=''
                AND CASE WHEN json_valid(a.catalog) THEN json_extract(a.catalog,
                    '$.cc_ta3_dispatch_v1.\"'||m.id||'\"') IS NULL ELSE 0 END))")?;
            Ok(query.query_map([],|r|r.get::<_,i64>(0))?.collect::<rusqlite::Result<Vec<_>>>()?)
        }).await else {return};
        for id in ids {
            let Ok(_lease) = self.claim_read(id).await else {
                continue;
            };
            if self.lock().map_or(true, |s| s.flows.contains_key(&id)) {
                continue;
            }
            let Ok(row) = db.run(false, move |c| storage::read(c, id)).await else {
                continue;
            };
            if !storage::BASES.contains(&row.base.as_str()) {
                continue;
            }
            if let Ok(login) = row.open() {
                if let Err(Fault(status, _)) = self.sync_catalogue(&db, row, login, false).await {
                    eprintln!("Ta+3 目录恢复未完成，供应商 {id}，状态 {}", status.as_u16());
                }
            }
        }
    }
}
