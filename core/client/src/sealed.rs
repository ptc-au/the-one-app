//! What's encrypted to a machine, by the Ed25519 key it's reached by, as Encryption encrypts to one
//! (`apps/encryption/client/native/src/cipher.rs`, whose doc says what each is made of): HPKE (RFC 9180) with X-Wing,
//! HKDF-SHA256 and AES-256-GCM, to the X-Wing key the machine derives from its own and publishes signed by it
//! (`x_wing`), starting with that suite's IDs; or, as before X-Wing, with X25519, HKDF-SHA256 and ChaCha20-Poly1305, to
//! that key's X25519 form, as libsodium and age do, for a machine on a build from before X-Wing, which says none. A
//! server encrypts to a device what it answered a write, which any server may hand back and only the device opens
//! (`OneCore.Writes`), and a Vault handle's secret: the device says its X-Wing key in the request (`_meta.x_wing`).

use anyhow::{Context, Result, anyhow};
use data_encoding::BASE64;
use hkdf::Hkdf;
use hpke::aead::{AesGcm256, ChaCha20Poly1305};
use hpke::kdf::HkdfSha256;
use hpke::kem::{X25519HkdfSha256, XWing};
use hpke::{Deserializable, Kem, OpModeR, OpModeS, Serializable};
use iroh::{PublicKey, SecretKey};
use sha2::Sha256;

type Encapped = <X25519HkdfSha256 as Kem>::EncappedKey;
type XWingEncapped = <XWing as Kem>::EncappedKey;

/// What's encrypted with X-Wing starts with: its HPKE suite's IDs, X-Wing (0x647a), HKDF-SHA256 and AES-256-GCM.
const X_WING: [u8; 6] = [0x64, 0x7a, 0x00, 0x01, 0x00, 0x02];

/// A machine's X-Wing private key, derived from its own.
fn x_wing_private(key: &SecretKey) -> <XWing as Kem>::PrivateKey {
    let mut seed = [0; 32];
    Hkdf::<Sha256>::new(None, &key.to_bytes()).expand(b"one/encryption/2/x-wing", &mut seed).expect("32 bytes fit");
    <XWing as Kem>::PrivateKey::from_bytes(&seed).expect("32 bytes")
}

/// This machine's X-Wing key as it publishes it, which what's encrypted to it is encrypted to: the key with its
/// Ed25519 signature of it, in base64.
pub fn x_wing(key: &SecretKey) -> String {
    let public = XWing::sk_to_pk(&x_wing_private(key)).to_bytes();
    let signature = key.sign(&[b"one/encryption/2/x-wing\n".as_slice(), &public].concat());
    BASE64.encode(&[public.as_slice(), &signature.to_bytes()].concat())
}

/// The X-Wing key that `published` (`x_wing`) says is the machine `machine`'s, which it signed.
fn x_wing_of(machine: &PublicKey, published: &str) -> Result<<XWing as Kem>::PublicKey> {
    let not = || anyhow!("that isn't an X-Wing key {machine} published");
    let bytes = BASE64.decode(published.as_bytes()).map_err(|_| not())?;
    let (public, signature) = bytes.split_at_checked(<XWing as Kem>::PublicKey::size()).ok_or_else(not)?;
    let signature = iroh::Signature::from_bytes(signature.try_into().map_err(|_| not())?);
    machine.verify(&[b"one/encryption/2/x-wing\n".as_slice(), public].concat(), &signature).map_err(|_| not())?;
    <XWing as Kem>::PublicKey::from_bytes(public).map_err(|_| not())
}

/// Encrypts `data` to the machine whose key is `to`, for what `about` says, which it's bound to: with the X-Wing key
/// it said (`x_wing`), checked to be signed by it, or with X25519, as before X-Wing, for one on an older build that
/// says none.
pub fn seal(to: &PublicKey, x_wing: Option<&str>, about: &str, data: &[u8]) -> Result<Vec<u8>> {
    if let Some(x_wing) = x_wing {
        let (encapped, sealed) =
            hpke::single_shot_seal::<AesGcm256, HkdfSha256, XWing>(&OpModeS::Base, &x_wing_of(to, x_wing)?, about.as_bytes(), data, b"")
                .map_err(|_| anyhow!("couldn't encrypt to that key"))?;
        return Ok([X_WING.as_slice(), &encapped.to_bytes(), &sealed].concat());
    }
    let to = <X25519HkdfSha256 as Kem>::PublicKey::from_bytes(to.as_verifying_key().to_montgomery().as_bytes())
        .map_err(|_| anyhow!("that isn't a key to encrypt to"))?;
    let (encapped, sealed) = hpke::single_shot_seal::<ChaCha20Poly1305, HkdfSha256, X25519HkdfSha256>(
        &OpModeS::Base,
        &to,
        about.as_bytes(),
        data,
        b"",
    )
    .map_err(|_| anyhow!("couldn't encrypt to that key"))?;
    Ok([encapped.to_bytes().as_slice(), &sealed].concat())
}

/// What was encrypted to this machine's `key` for what `about` says, with X-Wing or as before it. It opens with no
/// other key, for nothing else.
pub fn open(key: &SecretKey, about: &str, sealed: &[u8]) -> Result<Vec<u8>> {
    if let Some(sealed) = sealed.strip_prefix(X_WING.as_slice()).filter(|sealed| sealed.len() > XWingEncapped::size()) {
        let (encapped, sealed) = sealed.split_at(XWingEncapped::size());
        let encapped = XWingEncapped::from_bytes(encapped).map_err(|_| anyhow!("that isn't encrypted to a key"))?;
        return hpke::single_shot_open::<AesGcm256, HkdfSha256, XWing>(&OpModeR::Base, &x_wing_private(key), &encapped, about.as_bytes(), sealed, b"")
            .map_err(|_| anyhow!("this key doesn't open that"));
    }
    let (encapped, sealed) = sealed.split_at_checked(Encapped::size()).context("that isn't encrypted to a key")?;
    let own = <X25519HkdfSha256 as Kem>::PrivateKey::from_bytes(&key.as_signing_key().to_scalar_bytes())
        .map_err(|_| anyhow!("no key"))?;
    let encapped = Encapped::from_bytes(encapped).map_err(|_| anyhow!("that isn't encrypted to a key"))?;
    hpke::single_shot_open::<ChaCha20Poly1305, HkdfSha256, X25519HkdfSha256>(
        &OpModeR::Base,
        &own,
        &encapped,
        about.as_bytes(),
        sealed,
        b"",
    )
    .map_err(|_| anyhow!("this key doesn't open that"))
}
