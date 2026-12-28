//! The C functions `one.core.crypto` needs that libsodium doesn't have. Nothing here is a construction of our own:
//!
//! - **X-Wing**: HPKE (RFC 9180) in its base mode, with X-Wing (ML-KEM-768 and X25519), HKDF-SHA256 and AES-256-GCM.
//!   `info` and `aad` are empty.
//! - **ML-DSA-65** (FIPS 204), pure, with an empty context. A secret key is always its 32-byte seed (`xi` in FIPS 204),
//!   never the expanded 4032 bytes: the seed gives the same key pair every time, and nothing else has to be stored.
//! - **P-256**: ECDSA with SHA-256, as WebAuthn's ES256 passkeys sign.
//!
//! The iPhone app has no libsodium, so it also gets what `one.core.crypto` does with it, byte for byte: hybrid keys and
//! signatures (`one_pq_hybrid_*`) and BLAKE2b-256. `clients/ios/Sources/OnePQ.h` declares everything for it.
//!
//! # Safety
//!
//! Every pointer must be valid for the length passed with it, or for the fixed length its function names. A pointer may
//! be null when its length is 0. What's written must not overlap what's read.
#![allow(clippy::missing_safety_doc)]

use blake2::digest::consts::U32;
use blake2::{Blake2b, Digest};
use hpke::aead::AesGcm256;
use hpke::kdf::HkdfSha256;
use hpke::kem::XWing;
use hpke::{Deserializable, Kem, OpModeR, OpModeS, Serializable};
use ml_dsa::{EncodedVerifyingKey, ExpandedSigningKey, Keypair, MlDsa65, Seed, Signature, SigningKey};
use p256::ecdsa::signature::Verifier;
use p256::ecdsa::{DerSignature, VerifyingKey};
use zeroize::Zeroizing;

const XWING_PK_LEN: usize = 1216;
const XWING_SK_LEN: usize = 32;
const XWING_ENC_LEN: usize = 1120;
/// The encapsulated key (1120 bytes), which comes first, and the AES-GCM tag (16), which comes last.
const XWING_OVERHEAD: usize = XWING_ENC_LEN + 16;

const MLDSA65_PK_LEN: usize = 1952;
const MLDSA65_SEED_LEN: usize = 32;
const MLDSA65_SIG_LEN: usize = 3309;

const ED25519_PK_LEN: usize = 32;
/// libsodium's form: the 32-byte seed and the public key.
const ED25519_SK_LEN: usize = 64;
const ED25519_SIG_LEN: usize = 64;
/// Ed25519 comes first in each of these, and ML-DSA-65 after it.
const HYBRID_PK_LEN: usize = ED25519_PK_LEN + MLDSA65_PK_LEN;
const HYBRID_SK_LEN: usize = ED25519_SK_LEN + MLDSA65_SEED_LEN;
const HYBRID_SIG_LEN: usize = ED25519_SIG_LEN + MLDSA65_SIG_LEN;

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

/// Makes a key pair from the system's random numbers: `pk_out` gets 1952 bytes, and `sk_out` the 32-byte seed.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn one_pq_mldsa65_keypair(pk_out: *mut u8, sk_out: *mut u8) -> i32 {
    let mut seed = Zeroizing::new([0u8; MLDSA65_SEED_LEN]);
    if getrandom::fill(seed.as_mut_slice()).is_err() { return FAILED }
    let key = SigningKey::<MlDsa65>::from_seed(<&Seed>::from(&*seed));
    unsafe {
        put(&key.verifying_key().encode(), pk_out);
        put(seed.as_slice(), sk_out);
    }
    OK
}

/// Writes the 3309-byte signature of `msg` by the key whose 32-byte seed is at `sk32`. `sig_len` is the room at `sig_out`
/// and must be exactly that. It's the hedged variant that FIPS 204 recommends, so signing twice gives two signatures.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn one_pq_mldsa65_sign(
    sk32: *const u8,
    msg: *const u8,
    msg_len: usize,
    sig_out: *mut u8,
    sig_len: usize,
) -> i32 {
    if sig_len != MLDSA65_SIG_LEN { return BAD_LENGTH }
    let (seed, msg) = unsafe { (bytes(sk32, MLDSA65_SEED_LEN), bytes(msg, msg_len)) };
    let Ok(seed) = <&Seed>::try_from(seed) else { return BAD_LENGTH };
    let key = ExpandedSigningKey::<MlDsa65>::from_seed(seed);
    let Ok(sig) = key.sign_randomized(msg, b"", &mut getrandom::SysRng) else { return FAILED };
    unsafe { put(&sig.encode(), sig_out) }
    OK
}

/// 1 if `sig` is the signature of `msg` by the 1952-byte key at `pk`, and 0 if it isn't, or has another length.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn one_pq_mldsa65_verify(
    pk: *const u8,
    msg: *const u8,
    msg_len: usize,
    sig: *const u8,
    sig_len: usize,
) -> i32 {
    let (pk, msg, sig) = unsafe { (bytes(pk, MLDSA65_PK_LEN), bytes(msg, msg_len), bytes(sig, sig_len)) };
    let Ok(pk) = <&EncodedVerifyingKey<MlDsa65>>::try_from(pk) else { return 0 };
    let Ok(sig) = Signature::<MlDsa65>::try_from(sig) else { return 0 };
    ml_dsa::VerifyingKey::<MlDsa65>::decode(pk).verify_with_context(msg, b"", &sig).into()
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

/// Makes a hybrid key pair from the system's random numbers. `pk_out` gets 1984 bytes: Ed25519 (32), then ML-DSA-65 (1952).
/// `sk_out` gets 96: Ed25519 as libsodium has it (the 32-byte seed and the public key), then ML-DSA-65's seed (32).
#[unsafe(no_mangle)]
pub unsafe extern "C" fn one_pq_hybrid_keypair(pk_out: *mut u8, sk_out: *mut u8) -> i32 {
    let mut seed = Zeroizing::new([0u8; ed25519_dalek::SECRET_KEY_LENGTH]);
    if getrandom::fill(seed.as_mut_slice()).is_err() { return FAILED }
    let key = ed25519_dalek::SigningKey::from_bytes(&seed);
    let pair = Zeroizing::new(key.to_keypair_bytes());
    unsafe {
        put(key.verifying_key().as_bytes(), pk_out);
        put(pair.as_slice(), sk_out);
        one_pq_mldsa65_keypair(pk_out.add(ED25519_PK_LEN), sk_out.add(ED25519_SK_LEN))
    }
}

/// Writes the 3373-byte signature of `msg` by the 96-byte key at `sk`: Ed25519 (64), then ML-DSA-65 (3309). Each signs the
/// whole message.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn one_pq_hybrid_sign(sk: *const u8, msg: *const u8, msg_len: usize, sig_out: *mut u8) -> i32 {
    let (sk, text) = unsafe { (bytes(sk, HYBRID_SK_LEN), bytes(msg, msg_len)) };
    let (pair, seed) = sk.split_at(ED25519_SK_LEN);
    // This also checks that the public half belongs to the seed. Signing with another one would give the seed away.
    let Ok(pair) = pair.try_into() else { return BAD_LENGTH };
    let Ok(key) = ed25519_dalek::SigningKey::from_keypair_bytes(pair) else { return FAILED };
    let sig = ed25519_dalek::Signer::sign(&key, text);
    unsafe {
        put(&sig.to_bytes(), sig_out);
        one_pq_mldsa65_sign(seed.as_ptr(), msg, msg_len, sig_out.add(ED25519_SIG_LEN), MLDSA65_SIG_LEN)
    }
}

/// 1 if both halves of the 3373-byte signature at `sig` are of `msg` by the 1984-byte key at `pk`, and 0 if either isn't.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn one_pq_hybrid_verify(pk: *const u8, msg: *const u8, msg_len: usize, sig: *const u8) -> i32 {
    let (pk, text, sig) = unsafe { (bytes(pk, HYBRID_PK_LEN), bytes(msg, msg_len), bytes(sig, HYBRID_SIG_LEN)) };
    let ((pk, pq_pk), (sig, pq_sig)) = (pk.split_at(ED25519_PK_LEN), sig.split_at(ED25519_SIG_LEN));
    let Ok(key) = ed25519_dalek::VerifyingKey::try_from(pk) else { return 0 };
    let Ok(sig) = ed25519_dalek::Signature::try_from(sig) else { return 0 };
    // Strict, because libsodium doesn't take weak keys either.
    if key.verify_strict(text, &sig).is_err() { return 0 }
    unsafe { one_pq_mldsa65_verify(pq_pk.as_ptr(), msg, msg_len, pq_sig.as_ptr(), pq_sig.len()) }
}

/// Writes the 32-byte BLAKE2b-256 of `data`, as libsodium's `crypto_generichash` without a key.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn one_pq_blake2b256(data: *const u8, data_len: usize, out: *mut u8) -> i32 {
    unsafe { put(&Blake2b::<U32>::digest(bytes(data, data_len)), out) }
    OK
}

#[cfg(test)]
mod tests;
