//! plan-tr23-1 只允许同一次模型调用在尚未产生输出时重试，重试凭据不进入外部请求。
use super::{Binding, account_model, model_identity, revision_for, storage};
use crate::{store::*, ta3::Accounts};
use reqwest::header::HeaderMap;
use std::time::Duration;

pub(super) struct Receipt {
    pub(super) id: i64,
    pub(super) key: String,
    pub(super) catalogue: String,
}

pub(crate) struct Attempt {
    binding: Binding,
    db: Db,
    sid: i64,
    tid: i64,
    aid: i64,
    step: usize,
    receipt: Option<Receipt>,
    rejected: bool,
    refreshed: bool,
}

impl Attempt {
    pub(crate) fn new(
        (binding, db, tid): &(Binding, Db, i64),
        sid: i64,
        aid: i64,
        req: &V,
        authoritative_step: Option<usize>,
    ) -> Result<Self> {
        Ok(Self {
            binding: binding.clone(),
            db: db.clone(),
            sid,
            aid,
            tid: *tid,
            step: binding.step_with_override(req, authoritative_step)?,
            receipt: None,
            rejected: false,
            refreshed: false,
        })
    }

    pub(crate) fn reject_key(&mut self) -> bool {
        if self.refreshed || self.receipt.is_none() {
            return false;
        }
        self.rejected = true;
        true
    }

    pub(crate) async fn headers(&mut self, accounts: &Accounts) -> Result<HeaderMap> {
        if self.rejected {
            let old = self.receipt.as_ref().ok_or_else(super::unavailable)?;
            self.binding
                .refresh_key(accounts, &self.db, Some(old))
                .await?;
            self.refreshed = true;
        }
        let prior = self.receipt.as_ref().map(|r| r.id);
        let admit = || {
            self.binding
                .admit(&self.db, self.sid, self.tid, self.aid, self.step, prior)
        };
        let (headers, receipt) = match admit().await {
            Err(err) if err.1["code"] == "ta3_missing_dispatch" && !self.refreshed => {
                self.binding.refresh_key(accounts, &self.db, None).await?;
                self.refreshed = true;
                admit().await?
            }
            result => result?,
        };
        if self.rejected && self.receipt.as_ref().is_some_and(|r| r.key == receipt.key) {
            return Err(fail(
                401,
                "Ta+3 拒绝了模型密钥，同步后未取得新密钥，请核对模型权限",
            ));
        }
        self.rejected = false;
        self.receipt = Some(receipt);
        Ok(headers)
    }
}

impl Binding {
    async fn refresh_key(&self, accounts: &Accounts, db: &Db, old: Option<&Receipt>) -> Result<()> {
        // 同账号的并发 401 共用目录结果。排队期间若已有更新，直接让派发校验读取最新密钥。
        let pid = self.provider;
        let _lease = accounts.claim_for(pid, Duration::from_secs(90)).await?;
        if accounts.lock()?.flows.contains_key(&pid) {
            return Err(crate::ta3::busy());
        }
        let mid = self.model;
        let prior = self.clone();
        let (row, stamps) = db
            .run(false, move |c| {
                if let Some((current, _)) = account_model(c, mid)? {
                    if current.provider != pid || current.revision != prior.revision {
                        return Err(crate::ta3::changed());
                    }
                    return Ok((
                        storage::read(c, pid)?,
                        Some((current.key_stamp, current.catalogue_stamp)),
                    ));
                }
                // 只有仍能证明原登录代次和模型身份的发送才能补缺。退出、换组织、模型重建均直接停止。
                let (row, name, birth) = model_identity(c, mid)?.ok_or_else(super::unavailable)?;
                let login = row.open()?;
                let context = row.dispatch_context(mid, &name, &birth);
                if row.id != pid
                    || revision_for(&row, &context, &login.org, prior.format, &prior.url)
                        != prior.revision
                {
                    return Err(crate::ta3::changed());
                }
                Ok((row, None))
            })
            .await?;
        if let Some((key, catalogue)) = stamps {
            if old.is_none_or(|r| r.key != key || r.catalogue != catalogue) {
                return Ok(());
            }
        }
        let login = row.open()?;
        accounts.sync_scoped(db, row, login, false, true).await?;
        Ok(())
    }

    pub(crate) async fn resume_child(&mut self, db: &Db, history: usize) -> Result<()> {
        // 检查点可能来自上一回合，也可能是同回合一次已登记但失败的请求。只在服务端续跑入口对齐一次。
        let owner = self.owner.as_ref().ok_or_else(super::unavailable)?;
        let (tid, aid, _) = owner.child.ok_or_else(super::unavailable)?;
        let sid = owner.session;
        let admitted = db
            .run(false, move |c| {
                Ok(c.query_row(
                    "SELECT count(*) FROM audit_logs WHERE session_id=?1 AND turn_id=?2
                AND action='native.provider.child_read_step'
                AND CASE WHEN json_valid(detail) THEN json_extract(detail,'$.agent')=?3 ELSE 0 END",
                    params![sid, tid, aid],
                    |r| r.get::<_, i64>(0),
                )?)
            })
            .await?;
        let admitted = usize::try_from(admitted).map_err(|_| super::unavailable())?;
        self.resume = Some((history, admitted));
        Ok(())
    }
}

pub(super) fn check_receipt(
    c: &Connection,
    id: i64,
    sid: i64,
    tid: i64,
    aid: i64,
    child: bool,
) -> Result<()> {
    let current: Option<i64> = c.query_row(
        "SELECT max(id) FROM audit_logs WHERE session_id=?1 AND turn_id=?2 AND
           ((?3 AND action IN ('native.provider.child_read_step','native.provider.child')
             AND CASE WHEN json_valid(detail) THEN json_extract(detail,'$.agent')=?4 ELSE 0 END)
           OR (NOT ?3 AND action IN ('native.provider.dispatch','native.provider.tool_step','native.provider.plan_step')))",
        params![sid,tid,child,aid], |r|r.get(0))?;
    if current != Some(id) {
        return Err(fail(409, "Ta+3 当前步骤已变化，已停止重试"));
    }
    Ok(())
}
