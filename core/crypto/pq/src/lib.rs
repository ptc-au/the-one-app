//! The C functions `one.core.crypto` needs that libsodium doesn't have. Nothing here is a construction of our own:
//!
//! - **X-Wing**: HPKE (RFC 9180) in its base mode, with X-Wing (ML-KEM-768 and X25519), HKDF-SHA256 and AES-256-GCM.
//!   `info` and `aad` are empty.
//! - **P-256**: ECDSA with SHA-256, as WebAuthn's ES256 passkeys sign.
//!
//! # Safety
//!
//! Every pointer must be valid for the length passed with it, or for the fixed length its function names. A pointer may
//! be null when its length is 0. What's written must not overlap what's read.
#![allow(clippy::missing_safety_doc)]

use hpke::aead::AesGcm256;
use hpke::kdf::HkdfSha256;
use hpke::kem::XWing;
use hpke::{Deserializable, Kem, OpModeR, OpModeS, Serializable};
use p256::ecdsa::signature::Verifier;
use p256::ecdsa::{DerSignature, VerifyingKey};
use zeroize::Zeroizing;

const XWING_PK_LEN: usize = 1216;
const XWING_SK_LEN: usize = 32;
const XWING_ENC_LEN: usize = 1120;
/// The encapsulated key (1120 bytes), which comes first, and the AES-GCM tag (16), which comes last.
const XWING_OVERHEAD: usize = XWING_ENC_LEN + 16;

const OK: i32 = 0;
/// A length is wrong, or `out` is too small.
const BAD_LENGTH: i32 = -1;
/// The key or ciphertext is wrong.
const FAILED: i32 = -2;

type PrivateKey = <XWing as Kem>::PrivateKey;
type PublicKey = <XWing as Kem>::PublicKey;
type EncappedKey = <XWing as Kem>::EncappedKey;

unsafe fn bytes<'a>(at: *const u8, len: usize) -> &'a [u8] {
    if len == 0 { &[] } else { unsafe { std::slice::from_raw_parts(at, len) } }
}

/// Copies `data` to `out`. The caller has checked that it fits.
unsafe fn put(data: &[u8], out: *mut u8) {
    if !data.is_empty() {
        unsafe { std::ptr::copy_nonoverlapping(data.as_ptr(), out, data.len()) }
    }
}

/// Makes a key pair from the system's random numbers: `pk_out` gets 1216 bytes, and `sk_out` the 32-byte seed.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn one_pq_xwing_keypair(pk_out: *mut u8, sk_out: *mut u8) -> i32 {
    let (sk, pk) = XWing::gen_keypair();
    let mut seed = Zeroizing::new([0u8; XWING_SK_LEN]);
    sk.write_exact(seed.as_mut_slice());
    unsafe {
        put(&pk.to_bytes(), pk_out);
        put(seed.as_slice(), sk_out);
    }
    OK
}

/// Writes `enc || ciphertext || tag`, which is `pt_len + XWING_OVERHEAD` bytes. `out_len` may be null.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn one_pq_xwing_seal(
    pk: *const u8,
    pk_len: usize,
    pt: *const u8,
    pt_len: usize,
    out: *mut u8,
    out_cap: usize,
    out_len: *mut usize,
) -> i32 {
    if pk_len != XWING_PK_LEN || pt_len.checked_add(XWING_OVERHEAD).is_none_or(|need| out_cap < need) {
        return BAD_LENGTH;
    }
    let (pk, pt) = unsafe { (bytes(pk, pk_len), bytes(pt, pt_len)) };
    let Ok(pk) = PublicKey::from_bytes(pk) else { return FAILED };
    let Ok((enc, ct)) = hpke::single_shot_seal::<AesGcm256, HkdfSha256, XWing>(&OpModeS::Base, &pk, b"", pt, b"") else {
        return FAILED;
    };
    unsafe {
        put(&enc.to_bytes(), out);
        put(&ct, out.add(XWING_ENC_LEN));
        if let Some(len) = out_len.as_mut() { *len = XWING_ENC_LEN + ct.len() }
    }
    OK
}

/// Opens what `one_pq_xwing_seal` wrote: `ct_len - XWING_OVERHEAD` bytes. `out_len` may be null.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn one_pq_xwing_open(
    sk: *const u8,
    sk_len: usize,
    ct: *const u8,
    ct_len: usize,
    out: *mut u8,
    out_cap: usize,
    out_len: *mut usize,
) -> i32 {
    if sk_len != XWING_SK_LEN || ct_len < XWING_OVERHEAD || out_cap < ct_len - XWING_OVERHEAD {
        return BAD_LENGTH;
    }
    let (sk, sealed) = unsafe { (bytes(sk, sk_len), bytes(ct, ct_len)) };
    let (enc, ct) = sealed.split_at(XWING_ENC_LEN);
    let (Ok(sk), Ok(enc)) = (PrivateKey::from_bytes(sk), EncappedKey::from_bytes(enc)) else { return FAILED };
    let Ok(pt) = hpke::single_shot_open::<AesGcm256, HkdfSha256, XWing>(&OpModeR::Base, &sk, &enc, b"", ct, b"") else {
        return FAILED;
    };
    let pt = Zeroizing::new(pt);
    unsafe {
        put(&pt, out);
        if let Some(len) = out_len.as_mut() { *len = pt.len() }
    }
    OK
}

/// 1 if `sig_der` (ASN.1 DER) is the ECDSA-SHA256 signature of `msg` by the key at `x32`, `y32` (32 bytes each, big
/// endian), and 0 if it isn't, or that isn't a point on the curve.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn one_pq_p256_verify_der(
    x32: *const u8,
    y32: *const u8,
    msg: *const u8,
    msg_len: usize,
    sig_der: *const u8,
    sig_len: usize,
) -> i32 {
    let (x, y, msg, sig) = unsafe { (bytes(x32, 32), bytes(y32, 32), bytes(msg, msg_len), bytes(sig_der, sig_len)) };
    // A SEC1 uncompressed point.
    let mut point = [4u8; 65];
    point[1..33].copy_from_slice(x);
    point[33..].copy_from_slice(y);
    let Ok(key) = VerifyingKey::from_sec1_bytes(&point) else { return 0 };
    let Ok(sig) = DerSignature::try_from(sig) else { return 0 };
    key.verify(msg, &sig).is_ok().into()
}
