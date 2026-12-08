use sha2::{Digest, Sha256};
use std::time::{SystemTime, UNIX_EPOCH};

pub fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

pub fn random_hex(num_bytes: usize) -> String {
    let mut buf = vec![0u8; num_bytes];
    getrandom::fill(&mut buf).expect("OS CSPRNG unavailable");
    let mut out = String::with_capacity(num_bytes * 2);
    for byte in buf {
        use std::fmt::Write;
        let _ = write!(&mut out, "{:02x}", byte);
    }
    out
}

pub fn ct_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

pub fn hash_password(password: &str) -> (String, String) {
    let salt = random_hex(16);
    let digest = Sha256::digest(format!("{salt}:{password}").as_bytes());
    let mut hex = String::with_capacity(digest.len() * 2);
    for b in digest {
        use std::fmt::Write;
        let _ = write!(&mut hex, "{:02x}", b);
    }
    (salt, hex)
}

pub fn verify_password(password: &str, salt: &str, expected_hex: &str) -> bool {
    let digest = Sha256::digest(format!("{salt}:{password}").as_bytes());
    let mut actual = String::with_capacity(digest.len() * 2);
    for b in digest {
        use std::fmt::Write;
        let _ = write!(&mut actual, "{:02x}", b);
    }
    ct_eq(actual.as_bytes(), expected_hex.as_bytes())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn password_hash_and_verify() {
        let (salt, hash) = hash_password("correct-horse");
        assert!(verify_password("correct-horse", &salt, &hash));
        assert!(!verify_password("wrong", &salt, &hash));
    }

    #[test]
    fn constant_time_eq_checks_bytes_and_len() {
        assert!(ct_eq(b"abc", b"abc"));
        assert!(!ct_eq(b"abc", b"abd"));
        assert!(!ct_eq(b"abc", b"abcd"));
    }
}
