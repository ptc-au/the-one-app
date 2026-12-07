//! Wire invariant: a call a device signs is one the network's edge accepts, and the other way round. `signed_call.json`
//! is what a device with a fixed key signs (`one/signed/1`, then the call's JSON, as `rpc.rs` signs a request) and what
//! the edge signs for a browser; `apps/sign-in/edge/wire.test.ts` checks the same file against the edge's code. If either
//! side changes what it signs or reads, one of the two tests fails.
use client::signed::{Asked, SIGNED, asked};
use iroh::{PublicKey, SecretKey};
use serde_json::Value;

fn fixture() -> Value {
    serde_json::from_str(include_str!("signed_call.json")).expect("signed_call.json is JSON")
}

fn key(fixture: &Value) -> SecretKey {
    let seed: Vec<u8> = data_encoding::HEXLOWER.decode(fixture["seed"].as_str().unwrap().as_bytes()).unwrap();
    SecretKey::from_bytes(&<[u8; 32]>::try_from(seed).unwrap())
}

/// Whether `signature` (hex) is `by`'s (hex) over `message`, as the device checks what a server passes on.
fn verified(by: &str, message: &str, signature: &str) -> bool {
    let (Ok(by), Ok(signature)) = (by.parse::<PublicKey>(), data_encoding::HEXLOWER.decode(signature.as_bytes())) else { return false };
    let Ok(signature) = <[u8; 64]>::try_from(signature) else { return false };
    by.verify(message.as_bytes(), &iroh::Signature::from_bytes(&signature)).is_ok()
}

#[test]
fn a_device_signs_what_the_edge_verifies() {
    let fixture = fixture();
    let key = key(&fixture);
    assert_eq!(key.public().to_string(), fixture["by"].as_str().unwrap(), "the device's id is its public key in hex");
    let payload = fixture["device"]["payload"].as_str().unwrap();
    let signature = key.sign(format!("{SIGNED}{payload}").as_bytes());
    assert_eq!(data_encoding::HEXLOWER.encode(&signature.to_bytes()), fixture["device"]["signature"].as_str().unwrap());
}

#[test]
fn the_device_accepts_what_the_edge_signs_and_refuses_what_it_changed() {
    let fixture = fixture();
    let by = fixture["by"].as_str().unwrap();
    for who in ["device", "edge"] {
        let signed = serde_json::json!({"by": by, "payload": fixture[who]["payload"], "signature": fixture[who]["signature"]});
        let Asked::Signed { by: signer, call } = asked(&signed, verified) else { panic!("{who}'s call isn't accepted") };
        assert_eq!(signer, by);
        assert_eq!(call.name, "remote-shell_run");
        assert_eq!(call.arguments["command"], "ls");
        assert_eq!(call.who.is_some(), who == "edge", "only the edge says whose call it signed");
        let changed = serde_json::json!({"by": by, "payload": fixture[who]["payload"].as_str().unwrap().replace("ls", "rm"), "signature": fixture[who]["signature"]});
        assert!(matches!(asked(&changed, verified), Asked::Forged), "{who}'s call changed is forged");
    }
}
