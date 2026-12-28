#pragma once
#include <stddef.h>
#include <stdint.h>

/// What `core/crypto/pq` exports as `libone_pq.a`. A pointer must have room for the length its name or comment says, and may be
/// NULL when that length is 0. `core/crypto/src/lib.blood` has the same keys, signatures and sealed boxes, byte for byte.

#ifdef __cplusplus
extern "C" {
#endif

enum {
    /// Ed25519 (32), then ML-DSA-65 (1952).
    ONE_PQ_SIGN_PUBLIC_LEN = 1984,
    /// Ed25519's seed and public key (64), then ML-DSA-65's seed (32).
    ONE_PQ_SIGN_SECRET_LEN = 96,
    /// Ed25519 (64), then ML-DSA-65 (3309).
    ONE_PQ_SIGNATURE_LEN = 3373,
    ONE_PQ_BOX_PUBLIC_LEN = 1216,
    ONE_PQ_BOX_SECRET_LEN = 32,
    /// What sealing adds: the encapsulated key (1120) and the tag (16).
    ONE_PQ_SEAL_OVERHEAD = 1136,
    ONE_PQ_MLDSA65_PUBLIC_LEN = 1952,
    ONE_PQ_MLDSA65_SECRET_LEN = 32,
    ONE_PQ_MLDSA65_SIGNATURE_LEN = 3309,
    ONE_PQ_HASH_LEN = 32,
};

/// What every function but the `verify` ones answers. Those answer 1 for a good signature and 0 for any other.
enum {
    ONE_PQ_OK = 0,
    ONE_PQ_BAD_LENGTH = -1,
    ONE_PQ_FAILED = -2,
};

// Hybrid signatures: Ed25519 and ML-DSA-65 each sign the whole message, and both have to be right.
int32_t one_pq_hybrid_keypair(uint8_t *pk_1984, uint8_t *sk_96);
int32_t one_pq_hybrid_sign(const uint8_t *sk_96, const uint8_t *msg, size_t msg_len, uint8_t *sig_3373);
int32_t one_pq_hybrid_verify(const uint8_t *pk_1984, const uint8_t *msg, size_t msg_len, const uint8_t *sig_3373);

// Sealed boxes: HPKE with X-Wing, HKDF-SHA256 and AES-256-GCM. `out_len` may be NULL.
int32_t one_pq_xwing_keypair(uint8_t *pk_1216, uint8_t *sk_32);
int32_t one_pq_xwing_seal(const uint8_t *pk, size_t pk_len, const uint8_t *pt, size_t pt_len, uint8_t *out, size_t out_cap, size_t *out_len);
int32_t one_pq_xwing_open(const uint8_t *sk, size_t sk_len, const uint8_t *ct, size_t ct_len, uint8_t *out, size_t out_cap, size_t *out_len);

// ML-DSA-65 by itself.
int32_t one_pq_mldsa65_keypair(uint8_t *pk_1952, uint8_t *sk_32);
int32_t one_pq_mldsa65_sign(const uint8_t *sk_32, const uint8_t *msg, size_t msg_len, uint8_t *sig, size_t sig_len);
int32_t one_pq_mldsa65_verify(const uint8_t *pk_1952, const uint8_t *msg, size_t msg_len, const uint8_t *sig, size_t sig_len);

/// ECDSA with P-256 and SHA-256. `sig_der` is ASN.1 DER.
int32_t one_pq_p256_verify_der(const uint8_t *x_32, const uint8_t *y_32, const uint8_t *msg, size_t msg_len, const uint8_t *sig_der, size_t sig_len);

/// BLAKE2b-256 without a key, which `sha256_or_blake2b_hex` writes as hex.
int32_t one_pq_blake2b256(const uint8_t *data, size_t data_len, uint8_t *out_32);

#ifdef __cplusplus
}
#endif
