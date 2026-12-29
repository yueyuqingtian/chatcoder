//! Ta+3 旧版兼容的 SM3 PKCE。旧版桌面客户端使用 `ide-vscode` 与 SM3，
//! 不能复用通用 OAuth 回调中的 SHA-256 challenge。

use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};

pub(crate) fn challenge(verifier: &str) -> String {
    URL_SAFE_NO_PAD.encode(digest(verifier.as_bytes()))
}

fn rotl(value: u32, shift: u32) -> u32 {
    value.rotate_left(shift)
}

fn p0(value: u32) -> u32 {
    value ^ rotl(value, 9) ^ rotl(value, 17)
}

fn p1(value: u32) -> u32 {
    value ^ rotl(value, 15) ^ rotl(value, 23)
}

pub(crate) fn digest(input: &[u8]) -> [u8; 32] {
    const IV: [u32; 8] = [
        0x7380_166f,
        0x4914_b2b9,
        0x1724_42d7,
        0xda8a_0600,
        0xa96f_30bc,
        0x1631_38aa,
        0xe38d_ee4d,
        0xb0fb_0e4e,
    ];
    let bit_len = (input.len() as u64).saturating_mul(8);
    let mut padded = input.to_vec();
    padded.push(0x80);
    while padded.len() % 64 != 56 {
        padded.push(0);
    }
    padded.extend_from_slice(&bit_len.to_be_bytes());

    let mut state = IV;
    for block in padded.chunks_exact(64) {
        let mut w = [0u32; 68];
        for (i, word) in block.chunks_exact(4).take(16).enumerate() {
            w[i] = u32::from_be_bytes([word[0], word[1], word[2], word[3]]);
        }
        for j in 16..68 {
            w[j] = p1(w[j - 16] ^ w[j - 9] ^ rotl(w[j - 3], 15))
                ^ rotl(w[j - 13], 7)
                ^ w[j - 6];
        }
        let mut w1 = [0u32; 64];
        for j in 0..64 {
            w1[j] = w[j] ^ w[j + 4];
        }
        let (mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut h) = (
            state[0], state[1], state[2], state[3], state[4], state[5], state[6], state[7],
        );
        for j in 0..64 {
            let tj = if j < 16 { 0x79cc_4519 } else { 0x7a87_9d8a };
            let ff = if j < 16 {
                a ^ b ^ c
            } else {
                (a & b) | (a & c) | (b & c)
            };
            let gg = if j < 16 {
                e ^ f ^ g
            } else {
                (e & f) | ((!e) & g)
            };
            let ss1 = rotl(rotl(a, 12).wrapping_add(e).wrapping_add(rotl(tj, j as u32)), 7);
            let ss2 = ss1 ^ rotl(a, 12);
            let tt1 = ff.wrapping_add(d).wrapping_add(ss2).wrapping_add(w1[j]);
            let tt2 = gg.wrapping_add(h).wrapping_add(ss1).wrapping_add(w[j]);
            d = c;
            c = rotl(b, 9);
            b = a;
            a = tt1;
            h = g;
            g = rotl(f, 19);
            f = e;
            e = p0(tt2);
        }
        state[0] ^= a;
        state[1] ^= b;
        state[2] ^= c;
        state[3] ^= d;
        state[4] ^= e;
        state[5] ^= f;
        state[6] ^= g;
        state[7] ^= h;
    }
    let mut output = [0u8; 32];
    for (i, word) in state.iter().enumerate() {
        output[i * 4..i * 4 + 4].copy_from_slice(&word.to_be_bytes());
    }
    output
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sm3_empty_matches_standard_vector() {
        let actual = digest(b"")
            .iter()
            .map(|v| format!("{v:02x}"))
            .collect::<String>();
        assert_eq!(actual, "1ab21d8355cfa17f8e61194831e81a8f22bec8c728fefb747ed035eb5082aa2b");
    }
}
