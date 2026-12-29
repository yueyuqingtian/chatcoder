//! plan-b2-r2：结构诊断不是关键审计。读取报告不能使主发送路径等待诊断锁。
use std::{collections::VecDeque,sync::{Arc,Mutex,atomic::{AtomicU64,Ordering}}};

pub(super) struct Ring<T,const N:usize>{
    rows: Mutex<VecDeque<Arc<T>>>,
    skipped: AtomicU64,
    evicted: AtomicU64,
}
impl<T,const N:usize> Ring<T,N>{
    pub(super) const fn new()->Self{
        assert!(N>0);Self{rows:Mutex::new(VecDeque::new()),skipped:AtomicU64::new(0),evicted:AtomicU64::new(0)}
    }
    pub(super) fn push(&self,value:T){
        let row=Arc::new(value);
        let old={
            let Ok(mut rows)=self.rows.try_lock() else{
                self.skipped.fetch_add(1,Ordering::Relaxed);return;
            };
            let old=if rows.len()==N{rows.pop_front()}else{None};
            rows.push_back(row);
            old
        };
        // 结构较大的旧记录在解锁后才释放。读取者已持有独立的引用。
        if old.is_some(){self.evicted.fetch_add(1,Ordering::Relaxed);}
    }
    pub(super) fn snapshot(&self)->Vec<Arc<T>>{
        self.rows.lock().unwrap_or_else(|e|e.into_inner()).iter().cloned().collect()
    }
    pub(super) fn counts(&self)->(u64,u64){
        (self.skipped.load(Ordering::Relaxed),self.evicted.load(Ordering::Relaxed))
    }
}

#[cfg(test)]
mod tests{
    use super::*;
    #[test]
    fn busy_diagnostics_do_not_wait_or_replace_audit_data(){
        let ring=Ring::<u64,2>::new();
        ring.push(1);let guard=ring.rows.lock().unwrap();ring.push(2);drop(guard);
        assert_eq!(ring.counts(),(1,0));assert_eq!(ring.snapshot().iter().map(|x|**x).collect::<Vec<_>>(),[1]);
    }
    #[test]
    fn readers_keep_stable_order_without_holding_the_writer_lock(){
        let ring=Ring::<String,2>::new();
        ring.push("one".into());ring.push("two".into());let first=ring.snapshot();
        ring.push("three".into());assert_eq!(ring.counts(),(0,1));
        assert_eq!(first.iter().map(|x|x.as_str()).collect::<Vec<_>>(),["one","two"]);
        assert_eq!(ring.snapshot().iter().map(|x|x.as_str()).collect::<Vec<_>>(),["two","three"]);
    }
}
