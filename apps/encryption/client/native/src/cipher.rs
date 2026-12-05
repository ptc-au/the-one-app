//! What encryption is made of, for a client and for a server's NIF (`apps/encryption/server/nif/encryption`), so
//! both do the same thing with the same code. Nothing here is a construction of our own:
//!
//! - **To a machine's key** (`seal`, `open`): HPKE (RFC 9180) in its base mode, with X-Wing (ML-KEM-768 and X25519,
//!   draft-connolly-cfrg-xwing-kem), HKDF-SHA256 and AES-256-GCM, so what's kept encrypted can't be opened by a
//!   quantum computer later. Every server and client has an Ed25519 key, the one it's reached by, which can't be an
//!   X-Wing key, so its X-Wing key is derived from it, and published with its Ed25519 signature (`x_wing`): what's
//!   encrypted to it is encrypted to that, checked by the key it's named by. What a machine has published it can open.
//! - **Before X-Wing**, what was encrypted to a machine was encrypted to its Ed25519 key's X25519 form, as libsodium
//!   and age do, with HPKE's X25519, HKDF-SHA256 and ChaCha20-Poly1305: `open` still opens that. What's encrypted
//!   with X-Wing starts with its HPKE suite's IDs (`X_WING`), and that from before with none.
//! - **An owner's key** is 32 random bytes, made on a device of theirs. It's shown to them once more as its
//!   recovery key, which is the key itself in base32 (RFC 4648).
//! - **An artifact's key** is derived from its owner's with HKDF-SHA256 (RFC 5869), from the artifact's name and
//!   an epoch: taking a server off an artifact starts a new epoch, whose key that server was never given.
//! - **A blob** (`encrypt`, `decrypt`) is encrypted with XChaCha20-Poly1305 under its artifact's newest key, with a
//!   random nonce, and says which epoch's. Its name in the bucket is authenticated with it, so a blob put in
//!   another's place doesn't open.
//! - **A notification** is encrypted to a key of its device's, derived from the device's own (`notifications`), so
//!   the push service that carries it reads nothing, and what shows it on a phone (its notification extension) holds
//!   only that key: with X-Wing where the device registered that key's (`seal`), or HPKE's X25519 where it registered
//!   none (`seal_x25519`), as an iPhone before iOS 26, whose CryptoKit has no X-Wing.
//!
//! What each is encrypted for (the `for_` functions) a server's app says too, in its Elixir, as what it hands the
//! NIF (`about`): the same text in both.

use anyhow::{Context, Result, anyhow, bail};
use chacha20poly1305::aead::{Aead, Generate, Payload};
use chacha20poly1305::{Key as BlobKey, KeyInit, XChaCha20Poly1305, XNonce};
use data_encoding::{BASE32_NOPAD, BASE64, HEXLOWER};
use hkdf::Hkdf;
use hpke::aead::{AesGcm256, ChaCha20Poly1305};
use hpke::kdf::HkdfSha256;
use hpke::kem::{X25519HkdfSha256, XWing};
use hpke::{Deserializable, Kem, OpModeR, OpModeS, Serializable};
use iroh_base::{PublicKey, SecretKey, Signature};
use sha2::Sha256;
use zeroize::Zeroizing;

/// A key: an owner's, or an artifact's for one epoch.
pub type Key = Zeroizing<[u8; 32]>;

/// What a blob starts with: how it's encrypted, so that can change, and then its key's epoch.
const BLOB: u8 = 1;
/// A blob's nonce, in bytes.
const NONCE: usize = 24;

/// What something encrypted to a machine is for, which HPKE binds it to: an owner's key for a device of theirs.
pub fn for_device(owner: &str, device: &str) -> String {
    format!("one/encryption/1/owner\n{owner}\n{device}")
}

/// An artifact's keys for a server chosen to open it.
pub fn for_server(artifact: &str, server: &str) -> String {
    format!("one/encryption/1/keys\n{artifact}\n{server}")
}

/// What a person typed on their device, for a server that opens what it's kept in.
pub fn for_secret(server: &str) -> String {
    format!("one/encryption/1/secret\n{server}")
}

/// A new owner's key, from the system's random numbers.
pub fn owner() -> Key {
    Zeroizing::new(BlobKey::generate().into())
}

fn derived(owner: &Key, what: &str) -> Key {
    let mut key = Zeroizing::new([0; 32]);
    Hkdf::<Sha256>::new(None, owner.as_slice()).expand(what.as_bytes(), key.as_mut_slice()).expect("32 bytes fit");
    key
}

/// An artifact's keys for every epoch up to `epochs`, the first first, from its owner's key.
pub fn artifact(owner: &Key, artifact: &str, epochs: u32) -> Vec<Key> {
    (1..=epochs).map(|epoch| derived(owner, &format!("one/encryption/1/artifact\n{artifact}\n{epoch}"))).collect()
}

/// The key an owner signs which servers open an artifact with, as each handover chooses them (`keys/chosen`).
pub fn signer(owner: &Key) -> SecretKey {
    SecretKey::from_bytes(&derived(owner, "one/encryption/1/signer"))
}

/// The key a device's notifications are encrypted to, from the device's own key. Its public half is what the device
/// registers with its push token.
pub fn notifications(device: &SecretKey) -> SecretKey {
    SecretKey::from_bytes(&derived(&Zeroizing::new(device.to_bytes()), "one/notifications/1/key"))
}

/// What a notification is encrypted for: the key it's encrypted to, by its name. A server seals it so
/// (`apps/notifications/server/notifications.ex`).
pub fn for_notification(to: &str) -> String {
    format!("one/notifications/1/notification\n{to}")
}

/// A notification as the device it was sent to opens it, with its own key.
pub fn open_notification(device: &SecretKey, sealed: &[u8]) -> Result<Zeroizing<Vec<u8>>> {
    let key = notifications(device);
    open(&key, &for_notification(&key.public().to_string()), sealed)
}

/// What tells an owner's key from another without giving it away: kept beside what's encrypted to their devices,
/// so a recovery key that was mistyped is found out on the device.
pub fn check(owner: &Key) -> String {
    HEXLOWER.encode(derived(owner, "one/encryption/1/check").as_slice())
}

/// An owner's key as its recovery key, which a person writes down: base32, in fours.
pub fn recovery(owner: &Key) -> String {
    let text = BASE32_NOPAD.encode(owner.as_slice());
    text.as_bytes().chunks(4).map(|four| String::from_utf8_lossy(four)).collect::<Vec<_>>().join("-")
}

/// The owner's key a recovery key is, however it was typed: in either case, with or without its hyphens and spaces.
pub fn recovered(text: &str) -> Result<Key> {
    let typed: String = text.chars().filter(|c| c.is_ascii_alphanumeric()).collect::<String>().to_ascii_uppercase();
    let bytes =
        Zeroizing::new(BASE32_NOPAD.decode(typed.as_bytes()).map_err(|_| anyhow!("That isn't a recovery key."))?);
    key(&bytes).map_err(|_| anyhow!("That isn't a recovery key."))
}

/// What encrypted with X-Wing starts with: its HPKE suite's IDs (RFC 9180 section 5.1), X-Wing's KEM (0x647a),
/// HKDF-SHA256 (0x0001) and AES-256-GCM (0x0002). What was encrypted before it starts with none.
pub const X_WING: [u8; 6] = [0x64, 0x7a, 0x00, 0x01, 0x00, 0x02];

type XWingKey = <XWing as Kem>::PublicKey;
type XWingEncapped = <XWing as Kem>::EncappedKey;
type X25519Encapped = <X25519HkdfSha256 as Kem>::EncappedKey;

/// Whether `sealed` was encrypted with X-Wing, by what it starts with.
pub fn is_x_wing(sealed: &[u8]) -> bool {
    sealed.starts_with(&X_WING) && sealed.len() > X_WING.len() + XWingEncapped::size()
}

/// The X-Wing key whose private key is `seed`, as X-Wing's own key generation has it: its 32 bytes are the key.
pub fn x_wing_public(seed: &Key) -> Vec<u8> {
    let private = <XWing as Kem>::PrivateKey::from_bytes(seed.as_slice()).expect("32 bytes");
    XWing::sk_to_pk(&private).to_bytes().to_vec()
}

/// A machine's X-Wing private key, derived from the Ed25519 one it's reached by.
fn machine_x_wing(key: &SecretKey) -> Key {
    derived(&Zeroizing::new(key.to_bytes()), "one/encryption/2/x-wing")
}

/// What a machine signs to say an X-Wing key is its own.
fn x_wing_signed(x_wing: &[u8]) -> Vec<u8> {
    [b"one/encryption/2/x-wing\n".as_slice(), x_wing].concat()
}

/// A machine's X-Wing key as it publishes it, for what's encrypted to it: the key with its Ed25519 signature of it,
/// in base64.
pub fn x_wing(key: &SecretKey) -> String {
    let public = x_wing_public(&machine_x_wing(key));
    let signature = key.sign(&x_wing_signed(&public));
    BASE64.encode(&[public.as_slice(), &signature.to_bytes()].concat())
}

/// The X-Wing key that `published` (`x_wing`) says is the machine `machine`'s, which it signed.
pub fn x_wing_of(machine: &PublicKey, published: &str) -> Result<XWingKey> {
    let not = || anyhow!("that isn't an X-Wing key {machine} published");
    let bytes = BASE64.decode(published.as_bytes()).map_err(|_| not())?;
    let (public, signature) = bytes.split_at_checked(XWingKey::size()).ok_or_else(not)?;
    let signature = Signature::from_bytes(signature.try_into().map_err(|_| not())?);
    machine.verify(&x_wing_signed(public), &signature).map_err(|_| not())?;
    XWingKey::from_bytes(public).map_err(|_| not())
}

/// Encrypts `data` to the machine whose key is `to`, for what `about` says, with the X-Wing key it published
/// (`x_wing`), which it's checked to have signed.
pub fn seal(to: &PublicKey, x_wing: &str, about: &str, data: &[u8]) -> Result<Vec<u8>> {
    sealed(&x_wing_of(to, x_wing)?, about, data)
}

/// Encrypts `data` to the X-Wing key `to`, a passkey's, for what `about` says.
pub fn seal_to(to: &[u8], about: &str, data: &[u8]) -> Result<Vec<u8>> {
    sealed(&XWingKey::from_bytes(to).map_err(|_| anyhow!("that isn't an X-Wing key"))?, about, data)
}

fn sealed(to: &XWingKey, about: &str, data: &[u8]) -> Result<Vec<u8>> {
    let (key, sealed) =
        hpke::single_shot_seal::<AesGcm256, HkdfSha256, XWing>(&OpModeS::Base, to, about.as_bytes(), data, b"")
            .map_err(|_| anyhow!("couldn't encrypt to that key"))?;
    Ok([X_WING.as_slice(), &key.to_bytes(), &sealed].concat())
}

/// Encrypts `data` to the X25519 form of the machine key `to`, for what `about` says: only a notification, which a
/// phone's notification extension opens with CryptoKit, whose X-Wing needs iOS 26.
pub fn seal_x25519(to: &PublicKey, about: &str, data: &[u8]) -> Result<Vec<u8>> {
    seal_x25519_to(to.as_verifying_key().to_montgomery().as_bytes(), about, data)
}

/// Encrypts `data` to the X25519 key `to` with HPKE as before X-Wing, for what `about` says: a passkey's whose PRF
/// output last derived one, which the sign-in page opens and encrypts again with X-Wing as it's next used.
pub fn seal_x25519_to(to: &[u8], about: &str, data: &[u8]) -> Result<Vec<u8>> {
    let to = <X25519HkdfSha256 as Kem>::PublicKey::from_bytes(to).map_err(|_| anyhow!("that isn't a key to encrypt to"))?;
    let (key, sealed) = hpke::single_shot_seal::<ChaCha20Poly1305, HkdfSha256, X25519HkdfSha256>(
        &OpModeS::Base,
        &to,
        about.as_bytes(),
        data,
        b"",
    )
    .map_err(|_| anyhow!("couldn't encrypt to that key"))?;
    Ok([key.to_bytes().as_slice(), &sealed].concat())
}

/// What was encrypted to this machine's `key`, for what `about` says, with X-Wing or as it was before. It doesn't open
/// with another key, or for anything else.
pub fn open(key: &SecretKey, about: &str, sealed: &[u8]) -> Result<Zeroizing<Vec<u8>>> {
    let not = || anyhow!("This key doesn't open that");
    if is_x_wing(sealed) {
        let (encapped, sealed) = sealed[X_WING.len()..].split_at(XWingEncapped::size());
        let own = <XWing as Kem>::PrivateKey::from_bytes(machine_x_wing(key).as_slice()).map_err(|_| not())?;
        let encapped = XWingEncapped::from_bytes(encapped).map_err(|_| not())?;
        return hpke::single_shot_open::<AesGcm256, HkdfSha256, XWing>(&OpModeR::Base, &own, &encapped, about.as_bytes(), sealed, b"")
            .map(Zeroizing::new)
            .map_err(|_| not());
    }
    let (encapped, sealed) = sealed.split_at_checked(X25519Encapped::size()).context("that isn't encrypted to a key")?;
    let own = Zeroizing::new(key.as_signing_key().to_scalar_bytes());
    let own = <X25519HkdfSha256 as Kem>::PrivateKey::from_bytes(own.as_slice()).map_err(|_| anyhow!("no key"))?;
    let encapped = X25519Encapped::from_bytes(encapped).map_err(|_| anyhow!("that isn't encrypted to a key"))?;
    hpke::single_shot_open::<ChaCha20Poly1305, HkdfSha256, X25519HkdfSha256>(
        &OpModeR::Base,
        &own,
        &encapped,
        about.as_bytes(),
        sealed,
        b"",
    )
    .map(Zeroizing::new)
    .map_err(|_| not())
}

/// A key from its 32 bytes.
pub fn key(bytes: &[u8]) -> Result<Key> {
    Ok(Zeroizing::new(bytes.try_into().map_err(|_| anyhow!("that isn't a key"))?))
}

/// An artifact's keys as they're handed to a server: one after another, the first epoch's first.
pub fn joined(keys: &[Key]) -> Zeroizing<Vec<u8>> {
    Zeroizing::new(keys.iter().flat_map(|key| key.iter().copied()).collect())
}

/// The keys that were handed over as `joined` gives them.
pub fn split(joined: &[u8]) -> Result<Vec<Key>> {
    if joined.is_empty() || !joined.len().is_multiple_of(32) {
        bail!("those aren't an artifact's keys")
    }
    joined.chunks(32).map(key).collect()
}

/// Encrypts a blob under its artifact's newest key. `name` is the blob's whole name in the bucket.
pub fn encrypt(keys: &[Key], name: &str, data: &[u8]) -> Result<Vec<u8>> {
    let key = keys.last().context("this server holds no key for that artifact")?;
    let nonce = XNonce::generate();
    let encrypted = XChaCha20Poly1305::new(key.as_slice().try_into().expect("32 bytes"))
        .encrypt(&nonce, Payload { msg: data, aad: name.as_bytes() })
        .map_err(|_| anyhow!("couldn't encrypt {name}"))?;
    let epoch = u32::try_from(keys.len()).expect("an artifact has few epochs");
    Ok([&[BLOB][..], &epoch.to_be_bytes(), &nonce, &encrypted].concat())
}

/// A blob as it was before `encrypt`. One that was changed, was written under another name, or is of an epoch this
/// server was never given, doesn't open.
pub fn decrypt(keys: &[Key], name: &str, blob: &[u8]) -> Result<Vec<u8>> {
    let not = || anyhow!("{name} isn't a blob this server's keys open");
    let (&[BLOB], rest) = blob.split_at_checked(1).ok_or_else(not)? else { return Err(not()) };
    let (epoch, rest) = rest.split_at_checked(4).ok_or_else(not)?;
    let (nonce, encrypted) = rest.split_at_checked(NONCE).ok_or_else(not)?;
    let epoch = u32::from_be_bytes(epoch.try_into().expect("4 bytes")) as usize;
    let key = epoch.checked_sub(1).and_then(|epoch| keys.get(epoch)).ok_or_else(not)?;
    XChaCha20Poly1305::new(key.as_slice().try_into().expect("32 bytes"))
        .decrypt(&XNonce::try_from(nonce).map_err(|_| not())?, Payload { msg: encrypted, aad: name.as_bytes() })
        .map_err(|_| not())
}
