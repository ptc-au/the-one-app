use super::*;

fn unhex(text: &str) -> Vec<u8> {
    (0..text.len()).step_by(2).map(|i| u8::from_str_radix(&text[i..i + 2], 16).unwrap()).collect()
}

fn hybrid_keypair() -> (Vec<u8>, Vec<u8>) {
    let (mut pk, mut sk) = (vec![0; 1984], vec![0; 96]);
    assert_eq!(unsafe { one_pq_hybrid_keypair(pk.as_mut_ptr(), sk.as_mut_ptr()) }, OK);
    (pk, sk)
}

fn sign(sk: &[u8], msg: &[u8]) -> Vec<u8> {
    let mut sig = vec![0; 3373];
    assert_eq!(sk.len(), 96);
    assert_eq!(unsafe { one_pq_hybrid_sign(sk.as_ptr(), msg.as_ptr(), msg.len(), sig.as_mut_ptr()) }, OK);
    sig
}

fn verify(pk: &[u8], msg: &[u8], sig: &[u8]) -> bool {
    assert_eq!((pk.len(), sig.len()), (1984, 3373));
    unsafe { one_pq_hybrid_verify(pk.as_ptr(), msg.as_ptr(), msg.len(), sig.as_ptr()) == 1 }
}

/// The lengths that `core/crypto/src/lib.blood` has.
#[test]
fn lengths_are_those_of_core_crypto() {
    assert_eq!((HYBRID_PK_LEN, HYBRID_SK_LEN, HYBRID_SIG_LEN), (1984, 96, 3373));
    assert_eq!((XWING_PK_LEN, XWING_SK_LEN, XWING_OVERHEAD), (1216, 32, 1136));
}

#[test]
fn a_hybrid_signature_needs_both_halves() {
    let (pk, sk) = hybrid_keypair();
    for msg in [&b""[..], b"one-request:v1", &[7; 5000]] {
        let sig = sign(&sk, msg);
        assert!(verify(&pk, msg, &sig));
        // One changed bit in either half of the signature or of the key is enough.
        for at in [0, 63, 64, 3372] {
            let mut bad = sig.clone();
            bad[at] ^= 1;
            assert!(!verify(&pk, msg, &bad), "signature byte {at}");
        }
        for at in [0, 31, 32, 1983] {
            let mut bad = pk.clone();
            bad[at] ^= 1;
            assert!(!verify(&bad, msg, &sig), "key byte {at}");
        }
        assert!(!verify(&pk, b"something else", &sig));
    }
    // Two good halves by different people are not one signature.
    let (other_pk, other_sk) = hybrid_keypair();
    let (sig, other) = (sign(&sk, b"x"), sign(&other_sk, b"x"));
    assert!(!verify(&pk, b"x", &[&sig[..64], &other[64..]].concat()) && !verify(&pk, b"x", &[&other[..64], &sig[64..]].concat()));
    assert!(!verify(&other_pk, b"x", &sig) && pk != other_pk);
}

/// `lib.blood` takes a key and a signature apart at 64 and 32 bytes and gives each part to libsodium or to the ML-DSA-65
/// functions here. So each half has to be right by itself.
#[test]
fn each_half_is_what_core_crypto_makes() {
    let (pk, sk) = hybrid_keypair();
    // libsodium keeps the Ed25519 public key behind the seed.
    assert_eq!(pk[..32], sk[32..64]);
    let msg = b"hello";
    let sig = sign(&sk, msg);
    assert_eq!(unsafe { one_pq_mldsa65_verify(pk[32..].as_ptr(), msg.as_ptr(), msg.len(), sig[64..].as_ptr(), 3309) }, 1);
    let seed: &Seed = sk[64..].try_into().unwrap();
    assert_eq!(SigningKey::<MlDsa65>::from_seed(seed).verifying_key().encode()[..], pk[32..]);

    // RFC 8032, section 7.1, test 3.
    let seed = unhex("c5aa8df43f9f837bedb7442f31dcb7b166d38535076f094b85ce3a2e0b4458f7");
    let public = unhex("fc51cd8e6218a1a38da47ed00230f0580816ed13ba3303ac5deb911548908025");
    let known = "6291d657deec24024827e69c3abe01a30ce548a284743a445e3680d7db5ac3ac18ff9b538d16f290ae67f760984dc6594a7c15e9716ed28dc027beceea1ec40a";
    let mixed = [&seed[..], &public, &sk[64..]].concat();
    let sig = sign(&mixed, &[0xaf, 0x82]);
    assert_eq!(sig[..64], unhex(known));
    assert!(verify(&[&public[..], &pk[32..]].concat(), &[0xaf, 0x82], &sig));

    // A public key that isn't the seed's is refused.
    let mut torn = sk.clone();
    torn[40] ^= 1;
    let mut out = vec![0; 3373];
    assert_eq!(unsafe { one_pq_hybrid_sign(torn.as_ptr(), msg.as_ptr(), msg.len(), out.as_mut_ptr()) }, FAILED);
}

#[test]
fn a_sealed_box_opens_only_with_its_own_key() {
    let (mut pk, mut sk) = (vec![0; 1216], vec![0; 32]);
    let (mut other_pk, mut other_sk) = (vec![0; 1216], vec![0; 32]);
    unsafe {
        assert_eq!(one_pq_xwing_keypair(pk.as_mut_ptr(), sk.as_mut_ptr()), OK);
        assert_eq!(one_pq_xwing_keypair(other_pk.as_mut_ptr(), other_sk.as_mut_ptr()), OK);
    }
    let open = |sk: &[u8], sealed: &[u8]| {
        let (mut out, mut len) = (vec![0; sealed.len() - 1136], 0);
        let done = unsafe { one_pq_xwing_open(sk.as_ptr(), sk.len(), sealed.as_ptr(), sealed.len(), out.as_mut_ptr(), out.len(), &mut len) };
        (done == OK).then(|| out[..len].to_vec())
    };
    for text in [&b""[..], b"a password"] {
        let (mut sealed, mut len) = (vec![0; text.len() + 1136], 0);
        let done = unsafe { one_pq_xwing_seal(pk.as_ptr(), pk.len(), text.as_ptr(), text.len(), sealed.as_mut_ptr(), sealed.len(), &mut len) };
        assert_eq!((done, len), (OK, sealed.len()));
        assert_eq!(open(&sk, &sealed).as_deref(), Some(text));
        assert_eq!(open(&other_sk, &sealed), None);
        for at in [0, 1119, 1120, len - 1] {
            let mut bad = sealed.clone();
            bad[at] ^= 1;
            assert_eq!(open(&sk, &bad), None, "byte {at}");
        }
    }
}

#[test]
fn blake2b_is_libsodiums() {
    let mut out = [0; 32];
    // b2sum -l 256
    for (text, hash) in [("", "0e5751c026e543b2e8ab2eb06099daa1d1e5df47778f7787faab45cdf12fe3a8"), ("abc", "bddd813c634239723171ef3fee98579b94964e3bb1cb3e427262c8c068d52319")] {
        assert_eq!(unsafe { one_pq_blake2b256(text.as_ptr(), text.len(), out.as_mut_ptr()) }, OK);
        assert_eq!(out[..], unhex(hash));
    }
}
