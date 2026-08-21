use std::time::{SystemTime, UNIX_EPOCH};

pub fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

pub fn now_s() -> u64 {
    now_ms() / 1000
}

/// Error function approximation (Abramowitz & Stegun 7.1.26), max abs error ~1.5e-7.
pub fn erf(x: f64) -> f64 {
    let sign = if x < 0.0 { -1.0 } else { 1.0 };
    let x = x.abs();
    let t = 1.0 / (1.0 + 0.327_591_1 * x);
    let y = 1.0
        - (((((1.061_405_429 * t - 1.453_152_027) * t) + 1.421_413_741) * t - 0.284_496_736) * t
            + 0.254_829_592)
            * t
            * (-x * x).exp();
    sign * y
}

/// Standard normal CDF.
pub fn norm_cdf(x: f64) -> f64 {
    0.5 * (1.0 + erf(x / std::f64::consts::SQRT_2))
}

/// EIP-55 checksum encoding of a 20-byte address.
pub fn checksum_address(addr: &[u8; 20]) -> String {
    let lower = hex::encode(addr);
    let hash = keccak256(lower.as_bytes());
    let mut out = String::with_capacity(42);
    out.push_str("0x");
    for (i, c) in lower.chars().enumerate() {
        let nibble = (hash[i / 2] >> (if i % 2 == 0 { 4 } else { 0 })) & 0xf;
        if c.is_ascii_alphabetic() && nibble >= 8 {
            out.push(c.to_ascii_uppercase());
        } else {
            out.push(c);
        }
    }
    out
}

pub fn keccak256(data: &[u8]) -> [u8; 32] {
    use tiny_keccak::{Hasher, Keccak};
    let mut k = Keccak::v256();
    let mut out = [0u8; 32];
    k.update(data);
    k.finalize(&mut out);
    out
}

/// Parse an arbitrary-size decimal string (e.g. an ERC-1155 token id) into a
/// big-endian 32-byte word. Returns None on invalid input or overflow.
pub fn decimal_to_u256_be(s: &str) -> Option<[u8; 32]> {
    let s = s.trim();
    if s.is_empty() || !s.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let mut out = [0u8; 32];
    for b in s.bytes() {
        let digit = (b - b'0') as u16;
        let mut carry = digit;
        // out = out * 10 + digit, big-endian
        for byte in out.iter_mut().rev() {
            let v = (*byte as u16) * 10 + carry;
            *byte = (v & 0xff) as u8;
            carry = v >> 8;
        }
        if carry != 0 {
            return None; // overflow beyond 256 bits
        }
    }
    Some(out)
}

pub fn u64_to_u256_be(v: u64) -> [u8; 32] {
    let mut out = [0u8; 32];
    out[24..].copy_from_slice(&v.to_be_bytes());
    out
}

/// Lenient JSON number extraction: accepts numbers or numeric strings.
pub fn jnum(v: &serde_json::Value) -> Option<f64> {
    match v {
        serde_json::Value::Number(n) => n.as_f64(),
        serde_json::Value::String(s) => s.trim().parse::<f64>().ok(),
        _ => None,
    }
}

pub fn jstr(v: &serde_json::Value) -> Option<String> {
    match v {
        serde_json::Value::String(s) => Some(s.clone()),
        serde_json::Value::Number(n) => Some(n.to_string()),
        _ => None,
    }
}

/// Round a price to the given tick (e.g. 0.001), clamped to (tick, 1-tick).
pub fn round_to_tick(price: f64, tick: f64) -> f64 {
    let t = if tick > 0.0 { tick } else { 0.001 };
    let p = (price / t).round() * t;
    let p = (p * 1e6).round() / 1e6; // kill float dust
    p.clamp(t, 1.0 - t)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn norm_cdf_known_values() {
        assert!((norm_cdf(0.0) - 0.5).abs() < 1e-9);
        assert!((norm_cdf(1.959964) - 0.975).abs() < 1e-4);
        assert!((norm_cdf(-1.959964) - 0.025).abs() < 1e-4);
        assert!(norm_cdf(8.0) > 0.999999);
        assert!(norm_cdf(-8.0) < 1e-6);
    }

    #[test]
    fn keccak_empty_vector() {
        // keccak256("") — well-known vector
        assert_eq!(
            hex::encode(keccak256(b"")),
            "c5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470"
        );
    }

    #[test]
    fn checksum_known_address() {
        // EIP-55 reference vector
        let raw = hex::decode("5aaeb6053f3e94c9b9a09f33669435e7ef1beaed").unwrap();
        let mut a = [0u8; 20];
        a.copy_from_slice(&raw);
        assert_eq!(checksum_address(&a), "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed");
    }

    #[test]
    fn u256_decimal_parse() {
        let v = decimal_to_u256_be("1").unwrap();
        assert_eq!(v[31], 1);
        let v = decimal_to_u256_be("256").unwrap();
        assert_eq!(v[30], 1);
        assert_eq!(v[31], 0);
        // 77-digit token id must parse
        assert!(decimal_to_u256_be(
            "79790745352049378874585420346479094868414207799751915199287989408417510744278"
        )
        .is_some());
        // 2^256 overflows
        assert!(decimal_to_u256_be(
            "115792089237316195423570985008687907853269984665640564039457584007913129639936"
        )
        .is_none());
        // 2^256 - 1 fits
        assert!(decimal_to_u256_be(
            "115792089237316195423570985008687907853269984665640564039457584007913129639935"
        )
        .is_some());
    }

    #[test]
    fn tick_rounding() {
        assert!((round_to_tick(0.4812, 0.001) - 0.481).abs() < 1e-9);
        assert!((round_to_tick(0.5, 0.01) - 0.5).abs() < 1e-9);
        assert!((round_to_tick(0.0004, 0.001) - 0.001).abs() < 1e-9);
        assert!((round_to_tick(1.2, 0.01) - 0.99).abs() < 1e-9);
    }
}
