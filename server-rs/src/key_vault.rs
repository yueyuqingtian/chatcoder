//! plan-20261217-kernel：仅加解密本应用新建的凭据，额外绑定供应商和记录号。
//! Windows 当前用户的数据保护接口不需要另设 ChatCoder 登录。
use crate::store::*;
use base64::{Engine, engine::general_purpose::STANDARD};
use zeroize::Zeroizing;

pub const PREFIX: &str = "ccdp1:";
fn unavailable() -> Fault {
    fail(409, "无法访问本机凭据，请在保存它的 Windows 用户下重试")
}

#[cfg(windows)]
fn protect(data: &[u8], binding: &[u8], seal: bool) -> Result<Zeroizing<Vec<u8>>> {
    use windows_sys::Win32::{Foundation::LocalFree, Security::Cryptography::*};
    use zeroize::Zeroize;
    let blob = |bytes: &[u8]| CRYPT_INTEGER_BLOB {
        cbData: bytes.len() as u32,
        pbData: bytes.as_ptr().cast_mut(),
    };
    let source = blob(data);
    let entropy = blob(binding);
    let mut out = CRYPT_INTEGER_BLOB::default();
    use std::ptr::null;
    // 输入与附加熵在调用返回前借用，系统分配的输出在复制并擦除后交回 LocalFree。
    let ok = unsafe {
        if seal {
            CryptProtectData(
                &source,
                null(),
                &entropy,
                null(),
                null(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut out,
            )
        } else {
            CryptUnprotectData(
                &source,
                std::ptr::null_mut(),
                &entropy,
                null(),
                null(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut out,
            )
        }
    };
    if ok == 0 || out.pbData.is_null() {
        return Err(unavailable());
    }
    let bytes = unsafe { std::slice::from_raw_parts_mut(out.pbData, out.cbData as usize) };
    let result = Zeroizing::new(bytes.to_vec());
    bytes.zeroize();
    unsafe {
        LocalFree(out.pbData.cast());
    }
    Ok(result)
}
#[cfg(not(windows))]
fn protect(_: &[u8], _: &[u8], _: bool) -> Result<Zeroizing<Vec<u8>>> {
    Err(unavailable())
}

fn context(provider: i64, id: i64) -> String {
    format!("chatcoder/provider-key/v1/{provider}/{id}")
}
pub fn seal(provider: i64, id: i64, value: &str) -> Result<String> {
    if value.trim().is_empty() || value.len() > 4096 || value.chars().any(char::is_control) {
        return Err(fail(422, "密钥不能为空、包含控制字符或超过 4096 字节"));
    }
    let data = protect(value.as_bytes(), context(provider, id).as_bytes(), true)?;
    Ok(format!("{PREFIX}{}", STANDARD.encode(&*data)))
}
pub fn open(provider: i64, id: i64, record: &str) -> Result<Zeroizing<String>> {
    let encoded = record
        .strip_prefix(PREFIX)
        .filter(|v| v.len() <= 16384)
        .ok_or_else(unavailable)?;
    let bytes = STANDARD.decode(encoded).map_err(|_| unavailable())?;
    let clear = protect(&bytes, context(provider, id).as_bytes(), false)?;
    let key = std::str::from_utf8(&clear).map_err(|_| unavailable())?;
    Ok(Zeroizing::new(key.to_owned()))
}

// plan-20261217-kernel：数据库凭据与模型密钥不可互换，修改目标或用户后不得继续解密。
pub fn seal_db(context: &str, value: &str) -> Result<String> {
    let data = protect(value.as_bytes(), context.as_bytes(), true)?;
    Ok(format!("ccdb1:{}", STANDARD.encode(&*data)))
}
pub fn open_db(context: &str, record: &str) -> Result<Zeroizing<String>> {
    let encoded = record
        .strip_prefix("ccdb1:")
        .filter(|v| v.len() <= 16384)
        .ok_or_else(|| fail(409, "请为此连接重新设置本机数据库密码"))?;
    let bytes = STANDARD.decode(encoded).map_err(|_| unavailable())?;
    let clear = protect(&bytes, context.as_bytes(), false)?;
    Ok(Zeroizing::new(
        std::str::from_utf8(&clear)
            .map_err(|_| unavailable())?
            .to_owned(),
    ))
}

pub fn wrap_profile(context: &str, secret: &[u8]) -> Result<Zeroizing<Vec<u8>>> {
    if secret.is_empty() || secret.len() > 256 * 1024 {
        return Err(unavailable());
    }
    protect(secret, context.as_bytes(), true)
}
pub fn unwrap_profile(context: &str, cipher: &[u8]) -> Result<Zeroizing<Vec<u8>>> {
    if cipher.is_empty() || cipher.len() > 512 * 1024 {
        return Err(unavailable());
    }
    protect(cipher, context.as_bytes(), false)
}
pub fn room_history(context: &str, data: &[u8], seal: bool) -> Result<Zeroizing<Vec<u8>>> {
    if data.is_empty() || data.len() > 17 * 1024 * 1024 {
        return Err(unavailable());
    }
    protect(data, context.as_bytes(), seal)
}

#[cfg(windows)]
pub fn consent(provider: i64, id: i64) -> bool {
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        IDYES, MB_DEFBUTTON2, MB_ICONWARNING, MB_YESNO, MessageBoxW,
    };
    let msg = format!(
        "向当前工作台显示供应商 #{provider} 的凭据 #{id}？\n只在您刚刚主动要求查看时允许。"
    );
    let text = msg.encode_utf16().chain([0]).collect::<Vec<_>>();
    let title = "ChatCoder · 显示本机密钥\0"
        .encode_utf16()
        .collect::<Vec<_>>();
    // 两个缓冲区均为以零结束的 UTF-16；默认选择拒绝，关闭也不会释放明文。
    unsafe {
        MessageBoxW(
            std::ptr::null_mut(),
            text.as_ptr(),
            title.as_ptr(),
            MB_ICONWARNING | MB_YESNO | MB_DEFBUTTON2,
        ) == IDYES
    }
}
#[cfg(not(windows))]
pub fn consent(_: i64, _: i64) -> bool {
    false
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;
    #[test]
    fn vault_binds_new_records_only() {
        let blob = seal(1, 14, "synthetic-credential-14").unwrap();
        assert!(!blob.contains("synthetic"));
        assert_eq!(
            open(1, 14, &blob).unwrap().as_str(),
            "synthetic-credential-14"
        );
        assert!(open(1, 15, &blob).is_err());
        assert!(open(2, 14, &blob).is_err());
        assert!(open(1, 14, "unmanaged").is_err());
        assert!(seal(1, 14, "\r").is_err());
    }
}
