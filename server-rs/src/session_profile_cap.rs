//! Host-scoped profile calls use a high-entropy opaque capability, distinct from the desktop bearer.
//! Only its SHA-256 verifier enters this process environment; child processes cannot reuse it.
//! The HTTP header is never forwarded to runtime plugins or CORS-enabled for renderer script.
use axum::http::HeaderMap;
use ring::digest::{digest,SHA256};
use std::sync::LazyLock;

const HEADER:&str="x-chatcoder-profile-capability";
fn hex64(b:&[u8])->bool {
    b.len()==64 && b.iter().all(|k|matches!(k,b'0'..=b'9'|b'a'..=b'f'))
}
fn verifier()->Option<[u8;32]> {
    let text=std::env::var("CHATCODER_PROFILE_CAP_SHA256").ok()?;
    if !hex64(text.as_bytes()){return None}
    let mut result=[0;32];
    for (n,byte) in result.iter_mut().enumerate(){*byte=u8::from_str_radix(&text[n*2..n*2+2],16).ok()?;}
    // Reusing the app-wide bearer would also grant this capability to unrelated windows.
    if std::env::var("CHATCODER_DESKTOP_TOKEN").ok().is_some_and(|v|
        digest(&SHA256,v.as_bytes()).as_ref()==result){return None}
    Some(result)
}
pub(crate) fn scoped_caller(headers:&HeaderMap)->bool{
    static AUTH:LazyLock<Option<[u8;32]>>=LazyLock::new(verifier);
    let Some(expected)=AUTH.as_ref() else{return false};
    let mut values=headers.get_all(HEADER).iter();
    let Some(got)=values.next() else{return false};
    if values.next().is_some() || !hex64(got.as_bytes()){return false}
    let value=digest(&SHA256,got.as_bytes());
    // Fixed-length verifier; the verifier itself has no authority and is never a credential.
    #[allow(deprecated)]
    ring::constant_time::verify_slices_are_equal(value.as_ref(),expected.as_slice()).is_ok()
}
