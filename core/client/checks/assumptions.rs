//! What a device relies on from the system it runs on and the network's edge as it decides whether to do what a server
//! asks of it (`src/signed.rs`, `src/transport.rs`), each with the doc that states it. Anything not here is the
//! environment's nondeterministic choice, and the code has to be right without it: a server, which may be hacked,
//! is one, and can drop, hold up, reorder, replay and make up anything it holds no key for.

pub struct Assumption {
    pub id: &'static str,
    /// What the doc says, in our words.
    pub says: &'static str,
    pub doc: &'static str,
    /// What the environment may then not do.
    pub rules_out: &'static str,
}

pub const ASSUMPTIONS: &[Assumption] = &[
    Assumption {
        id: "claim-exclusive",
        says: "open() with O_CREAT and O_EXCL fails with EEXIST if the file exists, checking and creating it in one step, which every process opening it shares.",
        doc: "https://pubs.opengroup.org/onlinepubs/9799919799/functions/open.html",
        rules_out: "two runs of a device (its app and a `one`) both claiming a call a server asked each of them for, so both doing it",
    },
    Assumption {
        id: "ed25519-unforgeable",
        says: "Ed25519 signatures are strongly unforgeable: without the private key nobody makes a signature that verifies over a message the key didn't sign.",
        doc: "https://www.rfc-editor.org/rfc/rfc8032#section-8",
        rules_out: "a server signing a call as one of its person's devices, which it holds no key of",
    },
    Assumption {
        id: "edge-tls",
        says: "What a device fetches from its network's address over HTTPS is what that address served: TLS authenticates the server by its certificate and protects what it sends.",
        doc: "https://www.rfc-editor.org/rfc/rfc8446#section-1",
        rules_out: "a server changing the list of its person's devices and grants the edge gives the device (`/sign-in/mine`)",
    },
    Assumption {
        id: "edge-lists-only-what-people-made",
        says: "A person's device is placed on their list only by the sign-in page or a code they let in from a device of theirs, each signed or seen by them (`core/edge/sign-in`), which runs on Cloudflare, not on a network's server.",
        doc: "https://developers.cloudflare.com/workers/reference/security-model/",
        rules_out: "a hacked server adding its own key as one of a person's devices",
    },
    Assumption {
        id: "edge-signs-only-whose-it-knows",
        says: "The edge signs a browser's or an assistant's call for the person whose session or token it is (`core/edge/sign-in/signed.ts`), with a key from its database's secret, which Cloudflare holds and no network server reads.",
        doc: "https://developers.cloudflare.com/d1/reference/data-security/",
        rules_out: "a hacked server signing a call as a person's browser",
    },
    Assumption {
        id: "codesign-developer-id",
        says: "`codesign --verify --strict --deep -R` checks every file of an app against its signature and that the signature meets the requirement: here, Apple's Developer ID chain with the team that signed the One App, which only that team's private key makes.",
        doc: "https://developer.apple.com/library/archive/documentation/Security/Conceptual/CodeSigningGuide/RequirementLang/RequirementLang.html",
        rules_out: "a hacked server having a Mac run a program of its own as an app's helper (`mcp_call`), by naming its own build",
    },
    Assumption {
        id: "codesign-identifier",
        says: "A code requirement's `identifier` clause holds only for code whose signature carries that identifier, which is sealed by the signature, so only the team that signed it chose it: each app's helper is signed with its own (`app.theone.<app>`, `tooling/mac-helper`).",
        doc: "https://developer.apple.com/library/archive/documentation/Security/Conceptual/CodeSigningGuide/RequirementLang/RequirementLang.html#//apple_ref/doc/uid/TP40005929-CH5-SW8",
        rules_out: "a hacked server having a Mac run one app's helper (Contacts') for a call its person signed for another app (iMessage)",
    },
    Assumption {
        id: "edge-servers-list",
        says: "The network's servers a person's keys are handed to are the ones the edge's Sign-In keeps in its database (`servers` in `core/edge/sign-in/signed.ts`), which grows only for an owner whose device signed `add_server`, and which the device reads from the edge over TLS (`edge-tls`); Sign-In and its database run on Cloudflare, not on a network's server, which may hold the bucket's keys and so its list.",
        doc: "https://developers.cloudflare.com/d1/reference/data-security/",
        rules_out: "a hacked server putting a server of its own on the list a device hands its person's keys to (`encryption::chosen`)",
    },
    Assumption {
        id: "edge-x-wing",
        says: "What a device fills in of the format `edge` is encrypted (HPKE, RFC 9180) to the X-Wing key the edge lists to it over TLS (`edge-tls`), signed by the edge's own key, from a secret only the edge holds; a phone's passkey request carries the AES-256-GCM key its answer comes back encrypted with, so neither the request nor the answer can be read or made by the server that passes them on.",
        doc: "https://www.rfc-editor.org/rfc/rfc9180.html#section-9.1",
        rules_out: "a hacked server reading the session a phone's passkey makes, changing the key its PRF output derives, or answering it with servers of its own",
    },
    Assumption {
        id: "iroh-quic-peer-auth",
        says: "iroh establishes QUIC connections with mutual TLS 1.3 authentication over Ed25519 keys, so `Connection::remote_id()` identifies the peer that proved possession of that private key and encrypts all streams end-to-end (even when datagrams traverse our Relay DO).",
        doc: "https://docs.rs/iroh/1.4.1/iroh/endpoint/struct.Connection.html#method.remote_id",
        rules_out: "an attacker or relay spoofing another device's `EndpointId` on an incoming `one/peer/1` connection or reading/modifying its frames",
    },
    Assumption {
        id: "durable-object-access-stamp-strong-consistency",
        says: "A Durable Object's storage is strongly consistent and its output gate holds a call's answer until what it wrote is durable, so once `Permissions.bump` answers, every later `Permissions.stamp` from any isolate, `/relay/members` too, returns the new stamp.",
        doc: "https://developers.cloudflare.com/durable-objects/api/storage-api/",
        rules_out: "a revoked device being accepted by an offline-returning peer that refreshes its signed member list from `/relay/members`",
    },
    Assumption {
        id: "keychain-same-signature",
        says: "A macOS login keychain item is readable without a prompt by the program that made it, and by one signed with the same designated requirement (a Developer ID team and identifier), which every build of `one` and of the One App is. A program signed otherwise asks its person.",
        doc: "https://developer.apple.com/documentation/security/keychain-items",
        rules_out: "a Mac's app or `one` asking its person for the keychain's password to read the device's key (`src/key.rs`)",
    },
    Assumption {
        id: "ios-keychain-group",
        says: "An iOS keychain item in an access group is readable by every program of the same team signed with that group in its `keychain-access-groups`, and is available after the first unlock when it's made `AfterFirstUnlock`, as the notification extension needs while the phone is locked.",
        doc: "https://developer.apple.com/documentation/security/sharing-access-to-keychain-items-among-a-collection-of-apps",
        rules_out: "an iPhone's notification extension or widgets not finding the device's key the app made, or finding it only while the phone is unlocked",
    },
    Assumption {
        id: "credential-manager-per-user",
        says: "Windows' Credential Manager keeps a generic credential for the user whose session wrote it, readable by any program running as that user.",
        doc: "https://learn.microsoft.com/en-us/windows/win32/secauthn/credentials-management",
        rules_out: "the app, `one` and the server of one Windows user reading different keys, or a prompt",
    },
    Assumption {
        id: "app-folder-private",
        says: "An Android app's files are readable only by that app (and by root): its own folder is where the device's key stays, as a file made with mode 0600.",
        doc: "https://developer.android.com/training/data-storage/app-specific",
        rules_out: "another app on the phone reading the device's key",
    },
];

// Not assumed, so the code is right without it:
// - That the device's clock is right: what it checks a call's time against is the edge's clock as it last heard it
//   (`auth::now`), and a call far from it is refused, never done.
// - That a server passes on what it was asked, or passes it once: a call it holds up past `FRESH` is refused, and one
//   it asks again is answered what it was the first time, or refused, never done twice.
