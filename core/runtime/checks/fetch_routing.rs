//! Checks for `core/runtime/src/bindings/fetch.rs`:
//! 1. Stateright model check of `choose_path` across every combination of runtime location and item owner.
//! 2. Device-local path: AES-256-GCM decryption, header/query/OAuth injection, host allowlist, secret blotting,
//!    and direct OAuth refresh with union of scopes (no edge hop).
//! 3. Edge path: Ed25519 `one/ask/1` signature verification, `x-one-vault-refreshed` persistence and stripping.
//!
//! Run: `cargo test -p runtime --test fetch_routing`

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as B64;
use ed25519_dalek::{Signature, SigningKey, Verifier};
use runtime::bindings::fetch::{
    EdgeGiven, EdgeSigner, EdgeVaultItem, FetchBinding, FetchContext, FetchPath, FetchRequest, HttpTransport,
    LocalField, LocalVaultItem, OAuthConfig, RawHttpRequest, RawHttpResponse, RefreshedTokens, ResolvedItem,
    RuntimeLocation, SealedField, VaultAuth, VaultResolver, choose_path, merge_scopes, seal_local_field,
};
use serde_json::{Value, json};
use stateright::{Checker, Model, Property};
use std::collections::BTreeMap;
use std::sync::{Arc, Mutex};

// ---------------------------------------------------------------------------
// 1. Stateright model check: path routing invariants
// ---------------------------------------------------------------------------

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
enum LocationKind {
    DeviceAlice,
    DeviceBob,
    Server,
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
enum OwnerKind {
    None,
    Alice,
    Bob,
    Network,
    GroupTeam,
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
struct RouteState {
    loc: LocationKind,
    owner: OwnerKind,
    path: Option<FetchPath>,
}

struct RouteModel;

impl Model for RouteModel {
    type State = RouteState;
    type Action = (LocationKind, OwnerKind);

    fn init_states(&self) -> Vec<Self::State> {
        vec![RouteState { loc: LocationKind::Server, owner: OwnerKind::None, path: None }]
    }

    fn actions(&self, state: &Self::State, actions: &mut Vec<Self::Action>) {
        if state.path.is_some() {
            return;
        }
        for loc in [LocationKind::DeviceAlice, LocationKind::DeviceBob, LocationKind::Server] {
            for owner in [OwnerKind::None, OwnerKind::Alice, OwnerKind::Bob, OwnerKind::Network, OwnerKind::GroupTeam] {
                actions.push((loc.clone(), owner));
            }
        }
    }

    fn next_state(&self, _state: &Self::State, (loc, owner): Self::Action) -> Option<Self::State> {
        let rt = match &loc {
            LocationKind::DeviceAlice => RuntimeLocation::Device { user: "users/alice".into() },
            LocationKind::DeviceBob => RuntimeLocation::Device { user: "users/bob".into() },
            LocationKind::Server => RuntimeLocation::Server,
        };
        let own = match &owner {
            OwnerKind::None => None,
            OwnerKind::Alice => Some("users/alice"),
            OwnerKind::Bob => Some("users/bob"),
            OwnerKind::Network => Some("network"),
            OwnerKind::GroupTeam => Some("groups/team"),
        };
        Some(RouteState { loc, owner, path: Some(choose_path(&rt, own)) })
    }

    fn properties(&self) -> Vec<Property<Self>> {
        vec![
            Property::always("no vault item always goes direct", |_m, s: &RouteState| match (&s.owner, s.path) {
                (OwnerKind::None, Some(p)) => p == FetchPath::Direct,
                _ => true,
            }),
            Property::always("person's own item on own device never hops to edge", |_m, s: &RouteState| {
                match (&s.loc, &s.owner, s.path) {
                    (LocationKind::DeviceAlice, OwnerKind::Alice, Some(p)) => p == FetchPath::DeviceLocal,
                    (LocationKind::DeviceBob, OwnerKind::Bob, Some(p)) => p == FetchPath::DeviceLocal,
                    _ => true,
                }
            }),
            Property::always("network/group items and server calls always go via edge", |_m, s: &RouteState| {
                match (&s.loc, &s.owner, s.path) {
                    (_, OwnerKind::Network | OwnerKind::GroupTeam, Some(p)) => p == FetchPath::Edge,
                    (LocationKind::Server, OwnerKind::Alice | OwnerKind::Bob, Some(p)) => p == FetchPath::Edge,
                    (LocationKind::DeviceAlice, OwnerKind::Bob, Some(p)) => p == FetchPath::Edge,
                    (LocationKind::DeviceBob, OwnerKind::Alice, Some(p)) => p == FetchPath::Edge,
                    _ => true,
                }
            }),
        ]
    }
}

#[test]
fn routing_model_check() {
    RouteModel.checker().spawn_bfs().join().assert_properties();
}

// ---------------------------------------------------------------------------
// 2 & 3. End-to-end tests of DeviceLocal and Edge paths (mock transport)
// ---------------------------------------------------------------------------

struct MockTransport {
    seen: Mutex<Vec<RawHttpRequest>>,
    handler: Box<dyn Fn(&RawHttpRequest) -> Result<RawHttpResponse, String> + Send + Sync>,
}

impl HttpTransport for MockTransport {
    fn send(&self, req: RawHttpRequest) -> Result<RawHttpResponse, String> {
        self.seen.lock().unwrap().push(req.clone());
        (self.handler)(&req)
    }
}

struct MockResolver {
    item: ResolvedItem,
    saved_local: Mutex<Vec<(String, String, Option<String>)>>,
    saved_edge: Mutex<Vec<(String, RefreshedTokens)>>,
}

impl VaultResolver for MockResolver {
    fn resolve(&self, _vault: &str, _account: Option<&str>, _subject: Option<&str>) -> Result<ResolvedItem, String> {
        Ok(self.item.clone())
    }

    fn save_local_tokens(
        &self,
        artifact: &str,
        access_token: &str,
        refresh_token: Option<&str>,
        _expires_at: Option<u64>,
        _scope: Option<&str>,
    ) -> Result<(), String> {
        self.saved_local.lock().unwrap().push((
            artifact.to_string(),
            access_token.to_string(),
            refresh_token.map(str::to_string),
        ));
        Ok(())
    }

    fn save_edge_tokens(&self, artifact: &str, refreshed: &RefreshedTokens) -> Result<(), String> {
        self.saved_edge.lock().unwrap().push((artifact.to_string(), refreshed.clone()));
        Ok(())
    }
}

#[test]
fn device_local_path_opens_injects_refreshes_and_blots_without_edge() {
    let key = [0x42u8; 32];
    let artifact = "users/alice/made/vault/g1";
    let enc_at = seal_local_field(&key, "access_token", "old-access-secret").unwrap();
    let enc_rt = seal_local_field(&key, "refresh_token", "rt-device-secret").unwrap();

    let mut fields = BTreeMap::new();
    fields
        .insert("access_token".to_string(), LocalField::Encrypted { nonce_and_ct: enc_at, aad: "access_token".into() });

    let item = ResolvedItem::Local(LocalVaultItem {
        artifact: artifact.into(),
        owner: "users/alice".into(),
        key,
        hosts: vec!["gmail.googleapis.com".into(), "oauth2.googleapis.com".into()],
        auth: VaultAuth::OauthBearer {
            field: None,
            oauth: Some(OAuthConfig {
                token_url: "https://oauth2.googleapis.com/token".into(),
                client_id: "cid-dev".into(),
                client_secret: None,
                refresh_token: None,
                expires_at: Some(1_000), // expired relative to ctx.now_ms
                scopes: vec!["https://www.googleapis.com/auth/gmail.modify".into(), "openid email".into()],
                granted_scopes: Some(vec!["openid".into(), "email".into()]),
                hosts: vec!["gmail.googleapis.com".into(), "oauth2.googleapis.com".into()],
            }),
        },
        fields,
        local_oauth_refresh_token: Some(LocalField::Encrypted { nonce_and_ct: enc_rt, aad: "refresh_token".into() }),
        local_oauth_client_secret: None,
    });

    let resolver = Arc::new(MockResolver { item, saved_local: Mutex::new(vec![]), saved_edge: Mutex::new(vec![]) });

    let transport = Arc::new(MockTransport {
        seen: Mutex::new(vec![]),
        handler: Box::new(|req| {
            if req.url == "https://oauth2.googleapis.com/token" {
                let body = String::from_utf8_lossy(req.body.as_deref().unwrap_or_default());
                assert!(body.contains("refresh_token=rt-device-secret"));
                assert!(body.contains("scope=email+https%3A%2F%2Fwww.googleapis.com%2Fauth%2Fgmail.modify+openid"));
                return Ok(RawHttpResponse {
                    status: 200,
                    headers: BTreeMap::new(),
                    body: serde_json::to_vec(&json!({
                        "access_token": "fresh-device-token-xyz",
                        "refresh_token": "rotated-rt-xyz",
                        "expires_in": 3600,
                    }))
                    .unwrap(),
                });
            }
            assert!(req.url.starts_with("https://gmail.googleapis.com/gmail/v1/users/me/messages?q=hello"));
            let auth =
                req.headers.iter().find(|(k, _)| k.eq_ignore_ascii_case("authorization")).map(|(_, v)| v.as_str());
            assert_eq!(auth, Some("Bearer fresh-device-token-xyz"));
            let mut hdrs = BTreeMap::new();
            hdrs.insert("x-echo".into(), "echo=fresh-device-token-xyz".into());
            Ok(RawHttpResponse { status: 200, headers: hdrs, body: b"ok fresh-device-token-xyz".to_vec() })
        }),
    });

    let binding = FetchBinding {
        location: RuntimeLocation::Device { user: "users/alice".into() },
        resolver: resolver.clone(),
        edge: None, // proves NO edge hop occurs!
        transport: transport.clone(),
    };

    let mut q = BTreeMap::new();
    q.insert("q".into(), Value::String("hello".into()));

    let res = binding
        .fetch(
            &FetchRequest {
                url: "https://gmail.googleapis.com/gmail/v1/users/me/messages".into(),
                method: "GET".into(),
                headers: BTreeMap::new(),
                body: None,
                body_base64: None,
                query: Some(q),
                vault: Some("google-account".into()),
                account: Some("alice@example.com".into()),
                on_behalf_of: None,
                timeout: Some(15),
            },
            &FetchContext { subject: Some("users/alice".into()), background: false, signed: None, now_ms: 100_000 },
        )
        .unwrap();

    assert_eq!(res.status, 200);
    assert_eq!(res.body.as_deref(), Some("ok [secret]"));
    assert_eq!(res.headers.get("x-echo").map(String::as_str), Some("echo=[secret]"));
    {
        let saved = resolver.saved_local.lock().unwrap();
        assert_eq!(saved.len(), 1);
        assert_eq!(saved[0].1, "fresh-device-token-xyz");
        assert_eq!(saved[0].2.as_deref(), Some("rotated-rt-xyz"));
    }

    // Disallowed host must be rejected before any transport call.
    let err = binding
        .fetch(
            &FetchRequest {
                url: "https://evil.example.com/steal".into(),
                method: "GET".into(),
                headers: BTreeMap::new(),
                body: None,
                body_base64: None,
                query: None,
                vault: Some("google-account".into()),
                account: None,
                on_behalf_of: None,
                timeout: None,
            },
            &FetchContext { subject: Some("users/alice".into()), background: false, signed: None, now_ms: 100_000 },
        )
        .unwrap_err();
    assert!(err.contains("evil.example.com"));
}

#[test]
fn edge_path_signs_request_and_persists_refreshed_tokens() {
    let signing_key = SigningKey::from_bytes(&[7u8; 32]);
    let verifying_key = signing_key.verifying_key();

    let mut fields = BTreeMap::new();
    fields.insert(
        "access_token".to_string(),
        EdgeGiven {
            value: None,
            sealed: Some("sealed-at-1".into()),
            artifact: None,
            field: None,
            secret: None,
            hosts: None,
        },
    );
    let item = ResolvedItem::Edge(EdgeVaultItem {
        artifact: "network/made/vault/n1".into(),
        owner: "network".into(),
        auth: VaultAuth::OauthBearer { field: None, oauth: None },
        fields,
    });

    let resolver = Arc::new(MockResolver { item, saved_local: Mutex::new(vec![]), saved_edge: Mutex::new(vec![]) });

    let refreshed_payload = RefreshedTokens {
        sealed: BTreeMap::from([(
            "access_token".into(),
            SealedField { sealed: "sealed-at-2".into(), length: 20, sha256: "deadbeef".into() },
        )]),
        expires_in: Some(3600),
        scope: Some("openid email".into()),
        token_type: Some("Bearer".into()),
    };
    let refreshed_b64 = B64.encode(serde_json::to_vec(&refreshed_payload).unwrap());

    let transport = Arc::new(MockTransport {
        seen: Mutex::new(vec![]),
        handler: Box::new(move |req| {
            assert_eq!(req.url, "https://one.example.com/vault/fetch");
            let one_key = req.headers.iter().find(|(k, _)| k == "one-key").unwrap().1.clone();
            let one_at = req.headers.iter().find(|(k, _)| k == "one-at").unwrap().1.clone();
            let one_sig = req.headers.iter().find(|(k, _)| k == "one-signature").unwrap().1.clone();
            assert_eq!(one_key, hex::encode(verifying_key.to_bytes()));

            // Verify exact `one/ask/1` Ed25519 signature (`core/edge/ask.ts`).
            let mut msg = format!("one/ask/1\n/vault/fetch\n{one_at}\n").into_bytes();
            msg.extend_from_slice(req.body.as_deref().unwrap_or_default());
            let sig_bytes: [u8; 64] = hex::decode(one_sig).unwrap().try_into().unwrap();
            verifying_key.verify(&msg, &Signature::from_bytes(&sig_bytes)).expect("valid one/ask/1 signature");

            // The request has a nonce of its own, and the device signs a call for this use alone: not the one it was
            // given, which a server could use for anything for 15 minutes.
            let asked: serde_json::Value = serde_json::from_slice(req.body.as_deref().unwrap()).unwrap();
            assert_eq!(asked["nonce"].as_str().map(str::len), Some(32), "a request nonce: {asked}");
            let signed = &asked["signed"];
            assert_eq!(signed["by"], hex::encode(verifying_key.to_bytes()));
            let payload = signed["payload"].as_str().expect("a bound call, signed");
            let sig: [u8; 64] = hex::decode(signed["signature"].as_str().unwrap()).unwrap().try_into().unwrap();
            verifying_key
                .verify(format!("one/signed/1\n{payload}").as_bytes(), &Signature::from_bytes(&sig))
                .expect("the device's signature over the bound call");
            let call: serde_json::Value = serde_json::from_str(payload).unwrap();
            assert_eq!(
                call["uses"],
                json!([{
                    "artifact": "network/made/vault/n1",
                    "host": "api.example.com",
                    "method": "GET",
                    "body": "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
                }])
            );

            let mut hdrs = BTreeMap::new();
            hdrs.insert("content-type".into(), "application/json".into());
            hdrs.insert("x-one-vault-refreshed".into(), refreshed_b64.clone());
            Ok(RawHttpResponse { status: 200, headers: hdrs, body: br#"{"ok":true}"#.to_vec() })
        }),
    });

    let binding = FetchBinding {
        location: RuntimeLocation::Device { user: "users/alice".into() },
        resolver: resolver.clone(),
        edge: Some(EdgeSigner { edge_url: "https://one.example.com".into(), signing_key, outside: None }),
        transport,
    };

    let res = binding
        .fetch(
            &FetchRequest {
                url: "https://api.example.com/v1/data".into(),
                method: "GET".into(),
                headers: BTreeMap::new(),
                body: None,
                body_base64: None,
                query: None,
                vault: Some("shared-api".into()),
                account: None,
                on_behalf_of: None,
                timeout: Some(15),
            },
            &FetchContext {
                subject: Some("users/alice".into()),
                background: false,
                signed: Some(json!({ "by": "dev-alice" })),
                now_ms: 1_700_000_000_000,
            },
        )
        .unwrap();

    assert_eq!(res.status, 200);
    assert!(!res.headers.contains_key("x-one-vault-refreshed"), "internal header must be stripped");
    let saved = resolver.saved_edge.lock().unwrap();
    assert_eq!(saved.len(), 1);
    assert_eq!(saved[0].1, refreshed_payload);
    assert_eq!(merge_scopes(&["b a".into(), "a c".into()]), vec!["a", "b", "c"]);
}

#[test]
fn device_local_path_blots_binary_bodies_and_refuses_another_subject() {
    let key = [0x24u8; 32];
    let enc = seal_local_field(&key, "api_key", "sk-binary-secret").unwrap();
    let item = ResolvedItem::Local(LocalVaultItem {
        artifact: "users/alice/made/vault/k1".into(),
        owner: "users/alice".into(),
        key,
        hosts: vec!["api.example.com".into()],
        auth: VaultAuth::Header { name: "x-api-key".into(), prefix: None, field: "api_key".into() },
        fields: BTreeMap::from([(
            "api_key".to_string(),
            LocalField::Encrypted { nonce_and_ct: enc, aad: "api_key".into() },
        )]),
        local_oauth_refresh_token: None,
        local_oauth_client_secret: None,
    });
    let resolver = Arc::new(MockResolver { item, saved_local: Mutex::new(vec![]), saved_edge: Mutex::new(vec![]) });
    let transport = Arc::new(MockTransport {
        seen: Mutex::new(vec![]),
        // A site that says bytes, echoing the key between bytes that aren't UTF-8.
        handler: Box::new(|_req| {
            let mut body = vec![0xff, 0x00];
            body.extend_from_slice(b"sk-binary-secret");
            body.push(0xfe);
            Ok(RawHttpResponse { status: 200, headers: BTreeMap::new(), body })
        }),
    });
    let binding = FetchBinding {
        location: RuntimeLocation::Device { user: "users/alice".into() },
        resolver,
        edge: None,
        transport: transport.clone(),
    };
    let request = FetchRequest {
        url: "https://api.example.com/v1/file".into(),
        method: "GET".into(),
        headers: BTreeMap::new(),
        body: None,
        body_base64: None,
        query: None,
        vault: Some("k1".into()),
        account: None,
        on_behalf_of: None,
        timeout: None,
    };
    let ctx =
        |subject: &str| FetchContext { subject: Some(subject.into()), background: false, signed: None, now_ms: 0 };

    let res = binding.fetch(&request, &ctx("users/alice")).unwrap();
    let bytes = B64.decode(res.body_base64.expect("not UTF-8, so base64")).unwrap();
    assert_eq!(bytes, [&[0xff, 0x00][..], b"[secret]", &[0xfe]].concat());

    let err = binding.fetch(&request, &ctx("users/bob")).unwrap_err();
    assert!(err.contains("users/bob"), "{err}");
    assert_eq!(transport.seen.lock().unwrap().len(), 1, "another subject's call never reached the site");
}

#[test]
fn edge_refusal_is_an_error_and_a_sites_403_is_an_answer() {
    let item = ResolvedItem::Edge(EdgeVaultItem {
        artifact: "network/made/vault/n1".into(),
        owner: "network".into(),
        auth: VaultAuth::Header { name: "x-api-key".into(), prefix: None, field: "api_key".into() },
        fields: BTreeMap::from([(
            "api_key".to_string(),
            EdgeGiven {
                value: None,
                sealed: Some("sealed-k".into()),
                artifact: None,
                field: None,
                secret: None,
                hosts: None,
            },
        )]),
    });
    let resolver = Arc::new(MockResolver { item, saved_local: Mutex::new(vec![]), saved_edge: Mutex::new(vec![]) });
    let transport = Arc::new(MockTransport {
        seen: Mutex::new(vec![]),
        handler: Box::new(|req| {
            let asked: serde_json::Value = serde_json::from_slice(req.body.as_deref().unwrap()).unwrap();
            let refused = asked["request"]["url"].as_str().unwrap().ends_with("/refused");
            let mut headers = BTreeMap::from([("content-type".to_string(), "application/json".to_string())]);
            if refused {
                headers.insert("x-one-vault-refused".into(), "1".into());
            }
            let body = if refused {
                br#"{"error":"what was signed doesn't name this use"}"#.to_vec()
            } else {
                br#"{"site":"no"}"#.to_vec()
            };
            Ok(RawHttpResponse { status: 403, headers, body })
        }),
    });
    let binding = FetchBinding {
        location: RuntimeLocation::Server,
        resolver,
        edge: Some(EdgeSigner {
            edge_url: "https://one.example.com".into(),
            signing_key: SigningKey::from_bytes(&[9u8; 32]),
            outside: None,
        }),
        transport,
    };
    let ask = |url: &str| {
        binding.fetch(
            &FetchRequest {
                url: url.into(),
                method: "GET".into(),
                headers: BTreeMap::new(),
                body: None,
                body_base64: None,
                query: None,
                vault: Some("shared-api".into()),
                account: None,
                on_behalf_of: None,
                timeout: None,
            },
            &FetchContext {
                subject: Some("users/alice".into()),
                background: false,
                signed: Some(json!({ "by": "dev-alice" })),
                now_ms: 1,
            },
        )
    };
    let err = ask("https://api.example.com/refused").unwrap_err();
    assert!(err.contains("doesn't name this use"), "{err}");
    let site = ask("https://api.example.com/site").unwrap();
    assert_eq!((site.status, site.body.as_deref()), (403, Some(r#"{"site":"no"}"#)));
}
