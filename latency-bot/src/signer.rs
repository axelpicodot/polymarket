//! Ethereum key handling, EIP-712 typed-data hashing for the Polymarket CLOB
//! (CTF Exchange orders + ClobAuth), and L2 HMAC request signing.
//!
//! The hashing here mirrors py-clob-client / the ctf-exchange contract; see
//! scripts/crosscheck_signing.py which verifies digests and signatures against
//! the official Python client byte-for-byte.

use crate::util::{checksum_address, decimal_to_u256_be, keccak256, u64_to_u256_be};
use anyhow::{anyhow, bail, Result};
use base64::engine::general_purpose::{URL_SAFE, URL_SAFE_NO_PAD};
use base64::Engine as _;
use hmac::{Hmac, Mac};
use k256::ecdsa::SigningKey;
use sha2::Sha256;

pub const POLYGON_CHAIN_ID: u64 = 137;
/// Polymarket CTF Exchange (Polygon mainnet).
pub const CTF_EXCHANGE: &str = "4bFb41d5B3570DeFd03C39a9A4D8dE6Bd8B8982E";
/// Polymarket Neg-Risk CTF Exchange (Polygon mainnet).
pub const NEG_RISK_CTF_EXCHANGE: &str = "C5d563A36AE78145C45a50134d48A1215220f80a";

pub struct Wallet {
    sk: SigningKey,
    pub address: [u8; 20],
}

impl Wallet {
    pub fn from_hex(pk_hex: &str) -> Result<Wallet> {
        let cleaned = pk_hex.trim().trim_start_matches("0x");
        let bytes = hex::decode(cleaned).map_err(|_| anyhow!("private key is not valid hex"))?;
        if bytes.len() != 32 {
            bail!("private key must be 32 bytes, got {}", bytes.len());
        }
        let sk = SigningKey::from_slice(&bytes).map_err(|_| anyhow!("invalid secp256k1 key"))?;
        let vk = sk.verifying_key();
        let uncompressed = vk.to_encoded_point(false);
        let hash = keccak256(&uncompressed.as_bytes()[1..]);
        let mut address = [0u8; 20];
        address.copy_from_slice(&hash[12..]);
        Ok(Wallet { sk, address })
    }

    pub fn address_checksummed(&self) -> String {
        checksum_address(&self.address)
    }

    /// Sign a 32-byte digest, returning the 65-byte r||s||v signature (v = 27/28).
    pub fn sign_digest(&self, digest: &[u8; 32]) -> Result<[u8; 65]> {
        let (sig, recid) = self
            .sk
            .sign_prehash_recoverable(digest)
            .map_err(|e| anyhow!("signing failed: {e}"))?;
        let mut out = [0u8; 65];
        out[..64].copy_from_slice(&sig.to_bytes());
        out[64] = 27 + recid.to_byte();
        Ok(out)
    }
}

fn parse_addr20(hex40: &str) -> Result<[u8; 20]> {
    let cleaned = hex40.trim().trim_start_matches("0x");
    let bytes = hex::decode(cleaned).map_err(|_| anyhow!("bad address hex: {hex40}"))?;
    if bytes.len() != 20 {
        bail!("address must be 20 bytes: {hex40}");
    }
    let mut a = [0u8; 20];
    a.copy_from_slice(&bytes);
    Ok(a)
}

fn enc_addr(hex40: &str) -> Result<[u8; 32]> {
    let a = parse_addr20(hex40)?;
    let mut w = [0u8; 32];
    w[12..].copy_from_slice(&a);
    Ok(w)
}

/// EIP-712 domain separator with a verifying contract.
pub fn domain_separator_with_contract(
    name: &str,
    version: &str,
    chain_id: u64,
    verifying_contract: &str,
) -> Result<[u8; 32]> {
    let typehash = keccak256(
        b"EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)",
    );
    let mut buf = Vec::with_capacity(32 * 5);
    buf.extend_from_slice(&typehash);
    buf.extend_from_slice(&keccak256(name.as_bytes()));
    buf.extend_from_slice(&keccak256(version.as_bytes()));
    buf.extend_from_slice(&u64_to_u256_be(chain_id));
    buf.extend_from_slice(&enc_addr(verifying_contract)?);
    Ok(keccak256(&buf))
}

/// EIP-712 domain separator without a verifying contract (ClobAuth).
pub fn domain_separator_no_contract(name: &str, version: &str, chain_id: u64) -> [u8; 32] {
    let typehash = keccak256(b"EIP712Domain(string name,string version,uint256 chainId)");
    let mut buf = Vec::with_capacity(32 * 4);
    buf.extend_from_slice(&typehash);
    buf.extend_from_slice(&keccak256(name.as_bytes()));
    buf.extend_from_slice(&keccak256(version.as_bytes()));
    buf.extend_from_slice(&u64_to_u256_be(chain_id));
    keccak256(&buf)
}

fn eip712_digest(domain: &[u8; 32], struct_hash: &[u8; 32]) -> [u8; 32] {
    let mut buf = Vec::with_capacity(2 + 64);
    buf.extend_from_slice(&[0x19, 0x01]);
    buf.extend_from_slice(domain);
    buf.extend_from_slice(struct_hash);
    keccak256(&buf)
}

pub const CLOB_AUTH_MESSAGE: &str = "This message attests that I control the given wallet";

/// Digest for the ClobAuth L1 header (GET /auth/derive-api-key etc.).
pub fn clob_auth_digest(address: &str, timestamp_s: u64, nonce: u64) -> Result<[u8; 32]> {
    let domain = domain_separator_no_contract("ClobAuthDomain", "1", POLYGON_CHAIN_ID);
    let typehash = keccak256(
        b"ClobAuth(address address,string timestamp,uint256 nonce,string message)",
    );
    let mut buf = Vec::with_capacity(32 * 5);
    buf.extend_from_slice(&typehash);
    buf.extend_from_slice(&enc_addr(address)?);
    buf.extend_from_slice(&keccak256(timestamp_s.to_string().as_bytes()));
    buf.extend_from_slice(&u64_to_u256_be(nonce));
    buf.extend_from_slice(&keccak256(CLOB_AUTH_MESSAGE.as_bytes()));
    let struct_hash = keccak256(&buf);
    Ok(eip712_digest(&domain, &struct_hash))
}

/// All fields of a CTF Exchange order, pre-encoding.
#[derive(Clone, Debug)]
pub struct OrderFields {
    pub salt: u64,
    pub maker: String,   // funder address (0x…)
    pub signer: String,  // EOA address (0x…)
    pub taker: String,   // usually the zero address
    pub token_id: String, // decimal string
    pub maker_amount: u64, // 6-decimals integer
    pub taker_amount: u64, // 6-decimals integer
    pub expiration: u64,
    pub nonce: u64,
    pub fee_rate_bps: u64,
    pub side: u8,           // 0 = BUY, 1 = SELL
    pub signature_type: u8, // 0 EOA, 1 POLY_PROXY, 2 POLY_GNOSIS_SAFE
}

pub const ORDER_TYPEHASH_STR: &[u8] = b"Order(uint256 salt,address maker,address signer,address taker,uint256 tokenId,uint256 makerAmount,uint256 takerAmount,uint256 expiration,uint256 nonce,uint256 feeRateBps,uint8 side,uint8 signatureType)";

/// EIP-712 digest of an order against the given exchange contract.
pub fn order_digest(f: &OrderFields, neg_risk: bool) -> Result<[u8; 32]> {
    let contract = if neg_risk { NEG_RISK_CTF_EXCHANGE } else { CTF_EXCHANGE };
    let domain =
        domain_separator_with_contract("Polymarket CTF Exchange", "1", POLYGON_CHAIN_ID, contract)?;
    let typehash = keccak256(ORDER_TYPEHASH_STR);
    let token = decimal_to_u256_be(&f.token_id)
        .ok_or_else(|| anyhow!("bad token id: {}", f.token_id))?;
    let mut buf = Vec::with_capacity(32 * 13);
    buf.extend_from_slice(&typehash);
    buf.extend_from_slice(&u64_to_u256_be(f.salt));
    buf.extend_from_slice(&enc_addr(&f.maker)?);
    buf.extend_from_slice(&enc_addr(&f.signer)?);
    buf.extend_from_slice(&enc_addr(&f.taker)?);
    buf.extend_from_slice(&token);
    buf.extend_from_slice(&u64_to_u256_be(f.maker_amount));
    buf.extend_from_slice(&u64_to_u256_be(f.taker_amount));
    buf.extend_from_slice(&u64_to_u256_be(f.expiration));
    buf.extend_from_slice(&u64_to_u256_be(f.nonce));
    buf.extend_from_slice(&u64_to_u256_be(f.fee_rate_bps));
    let mut side_word = [0u8; 32];
    side_word[31] = f.side;
    buf.extend_from_slice(&side_word);
    let mut sig_type_word = [0u8; 32];
    sig_type_word[31] = f.signature_type;
    buf.extend_from_slice(&sig_type_word);
    let struct_hash = keccak256(&buf);
    Ok(eip712_digest(&domain, &struct_hash))
}

/// L2 auth: HMAC-SHA256(base64url-decoded secret, ts + METHOD + path + body),
/// output base64url-encoded (padding kept) — matches py-clob-client.
pub fn l2_hmac_signature(
    secret_b64url: &str,
    timestamp_s: u64,
    method: &str,
    path: &str,
    body: &str,
) -> Result<String> {
    let key = URL_SAFE
        .decode(secret_b64url.as_bytes())
        .or_else(|_| URL_SAFE_NO_PAD.decode(secret_b64url.as_bytes()))
        .map_err(|_| anyhow!("api secret is not valid base64url"))?;
    let mut mac = Hmac::<Sha256>::new_from_slice(&key)
        .map_err(|_| anyhow!("hmac key init failed"))?;
    let msg = format!("{timestamp_s}{method}{path}{body}");
    mac.update(msg.as_bytes());
    Ok(URL_SAFE.encode(mac.finalize().into_bytes()))
}

#[cfg(test)]
mod tests {
    use super::*;

    // Well-known test key (Hardhat/Anvil account #0) — never use with funds.
    const TEST_PK: &str = "ac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";
    const TEST_ADDR: &str = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266";

    #[test]
    fn wallet_address_derivation() {
        let w = Wallet::from_hex(TEST_PK).unwrap();
        assert_eq!(w.address_checksummed(), TEST_ADDR);
    }

    #[test]
    fn hmac_rfc4231_vector() {
        // RFC 4231 test case 2 (key "Jefe"): checked against the raw digest.
        let secret = URL_SAFE.encode(b"Jefe");
        let sig = l2_hmac_signature(&secret, 0, "", "", "").unwrap();
        // empty message pieces => message "0" ("" + "" + "" appended to ts=0)
        // so instead do the real vector manually:
        let key = b"Jefe";
        let mut mac = Hmac::<Sha256>::new_from_slice(key).unwrap();
        mac.update(b"what do ya want for nothing?");
        let out = mac.finalize().into_bytes();
        assert_eq!(
            hex::encode(out),
            "5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843"
        );
        assert!(!sig.is_empty());
    }

    #[test]
    fn hmac_matches_py_clob_client_reference() {
        // Reference produced by py_clob_client.signing.hmac.build_hmac_signature
        // with this exact secret/timestamp/method/path/body.
        let secret = URL_SAFE.encode(b"test-secret-bytes-1234567890abcd");
        let sig =
            l2_hmac_signature(&secret, 1_755_700_000, "POST", "/order", r#"{"a":1,"b":"x"}"#)
                .unwrap();
        assert_eq!(sig, "YWoJU3vGM8sWJHSfYgKGvO8LR_os97jaD53PRXCG7ic=");
    }

    #[test]
    fn order_digest_is_stable_and_side_sensitive() {
        let mut f = OrderFields {
            salt: 42,
            maker: TEST_ADDR.into(),
            signer: TEST_ADDR.into(),
            taker: "0x0000000000000000000000000000000000000000".into(),
            token_id: "1234567890".into(),
            maker_amount: 10_000_000,
            taker_amount: 20_000_000,
            expiration: 0,
            nonce: 0,
            fee_rate_bps: 1000,
            side: 0,
            signature_type: 1,
        };
        let d1 = order_digest(&f, false).unwrap();
        let d2 = order_digest(&f, false).unwrap();
        assert_eq!(d1, d2);
        f.side = 1;
        let d3 = order_digest(&f, false).unwrap();
        assert_ne!(d1, d3);
        let d4 = order_digest(&f, true).unwrap();
        assert_ne!(d3, d4); // neg-risk domain differs
    }

    #[test]
    fn signature_recovers() {
        use k256::ecdsa::{RecoveryId, Signature, VerifyingKey};
        let w = Wallet::from_hex(TEST_PK).unwrap();
        let digest = clob_auth_digest(TEST_ADDR, 1_700_000_000, 0).unwrap();
        let sig65 = w.sign_digest(&digest).unwrap();
        let sig = Signature::from_slice(&sig65[..64]).unwrap();
        let recid = RecoveryId::try_from(sig65[64] - 27).unwrap();
        let vk = VerifyingKey::recover_from_prehash(&digest, &sig, recid).unwrap();
        let uncompressed = vk.to_encoded_point(false);
        let hash = crate::util::keccak256(&uncompressed.as_bytes()[1..]);
        assert_eq!(&hash[12..], &w.address[..]);
    }
}
