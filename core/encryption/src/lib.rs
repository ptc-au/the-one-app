//! Encryption's native code in a client: what only a device does. A person's key is made on a device of theirs and never
//! leaves one unencrypted: it's kept encrypted to each device they let in. What a person types that's secret is
//! encrypted on the device for the servers that open what it's kept in, so nothing that carries a call can read it.
//!
//! None of that is a command of its own. A tool says which of its inputs a device fills in, by the input's `format`
//! in the tool's schema, and whatever calls the tool through a client (an app, the CLI, an agent over MCP) gets
//! them filled in the same way (`client::InputResolver`). These are the ones `Encrypts` fills in:
//!
//! - `secret`: the text given is encrypted for the servers that the app's tool named by `unlocked_on` lists.
//! - `passkey-keys`: the owner's key, encrypted to each of their passkeys that the app's tool named by `passkeys` lists
//!   with a key from its PRF output and that can't unlock it yet.
//! - `device-key`: the owner's key, encrypted to the device the input `device` names, whose QR code its person scanned.
//!
//! A device that holds its person's key derives each artifact's keys from it and opens and seals what's encrypted
//! there (`artifact_keys`): no server, and not the edge, opens an artifact's keys. A device hands its person's key to
//! another device only as they let it in by its QR code (`device-key`), and takes its own copy with the recovery key
//! (`recover`).
//!
//! What encryption is made of (`cipher`) is a server's too, so a server and a device do the same thing with the same
//! code.

pub mod cipher;
#[cfg(feature = "client")]
mod device;
#[cfg(feature = "client")]
pub use device::*;
