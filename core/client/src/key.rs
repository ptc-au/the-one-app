//! The device's secret key, which is its identity. It's kept in the system's own secret store where there is one:
//! the macOS and iOS Keychain, Windows' Credential Manager. Anywhere else it's the file `key` in the home folder,
//! made with mode 0600. That's Linux, where the Secret Service isn't reliably there for every program of a device (a
//! server or an ssh session has no unlocked collection, which would split one device into two keys) and keeps a key
//! no better from the user's other programs than the file does, and Android, whose app folder only its app reads.
//!
//! Every program of a device (the app, `one`, `one mcp`, the server) reads the same key without a prompt: on a Mac
//! they're the same signed program, which a Keychain item trusts as the one that made it.

use std::fs;
use std::io::{ErrorKind, Write};
use std::path::Path;

use anyhow::{Context, Result, bail};
use iroh::SecretKey;
use keyring_core::{Entry, Error};

use crate::{auth, cache};

/// What the Keychain and Credential Manager list the key under: the home it's of, as one machine may hold several.
#[cfg(any(target_os = "macos", target_os = "ios", windows))]
const SERVICE: &str = "app.theone.client.key";

/// The key of the device kept in `home`, which is made on first use. A key still in the file `key` from before the
/// system's store was used moves into it, as it is, so the device keeps its id and stays signed in.
///
/// A key made anew drops the token kept beside it (`auth::forget_token`), which was made for the key before: no
/// network takes it with another (`This network doesn't know you`, for good). Nobody's, the device asks to be let
/// in, and the old key's device is left in the network's list until its token ends.
///
/// Two programs that start at once in a new home, as the app and a command can, take turns: the one that gets the
/// lock makes the key and the other then reads it.
pub fn key(home: &Path) -> Result<SecretKey> {
    fs::create_dir_all(home)?;
    // Opened for writing, as Windows locks only a file it can write.
    let lock = fs::OpenOptions::new().create(true).write(true).truncate(false).open(home.join("key.lock")).context("couldn't open key.lock")?;
    lock.lock().context("couldn't lock key.lock")?;
    let file = home.join("key");
    let from_file = read(&file)?;
    let Some(entry) = entry(home)? else {
        return match from_file {
            Some(key) => Ok(key),
            None => made(home, &file),
        };
    };
    match entry.get_secret() {
        Ok(bytes) => {
            if let Ok(bytes) = <[u8; 32]>::try_from(bytes) {
                remove(&file)?;
                return Ok(SecretKey::from_bytes(&bytes));
            }
        }
        Err(Error::NoEntry) => {}
        Err(error) => return Err(error).context("couldn't read the device's key from the system's secret store"),
    }
    let key = match from_file {
        Some(key) => key,
        None => {
            auth::forget_token(home)?;
            SecretKey::generate()
        }
    };
    entry.set_secret(&key.to_bytes()).context("couldn't keep the device's key in the system's secret store")?;
    if entry.get_secret().context("couldn't read back the device's key")? != key.to_bytes() {
        bail!("the system's secret store gave back another key than it was given");
    }
    remove(&file)?;
    Ok(key)
}

/// The key in `file`. A file that is one but holds no key, from a disk that failed, never will, so it's read as none.
fn read(file: &Path) -> Result<Option<SecretKey>> {
    match fs::read(file) {
        Ok(bytes) => Ok(<[u8; 32]>::try_from(bytes).ok().map(|bytes| SecretKey::from_bytes(&bytes))),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error).with_context(|| format!("couldn't read {}", file.display())),
    }
}

fn remove(file: &Path) -> Result<()> {
    match fs::remove_file(file) {
        Err(error) if error.kind() != ErrorKind::NotFound => Err(error).with_context(|| format!("couldn't remove {}", file.display())),
        _ => Ok(()),
    }
}

/// A new key in `file`, made whole under a name of its own and then given the file's name, so that no system that
/// dies in between leaves a file with nothing in it. `tempfile` makes it with mode 0600 and syncs the folder after.
fn made(home: &Path, file: &Path) -> Result<SecretKey> {
    auth::forget_token(home)?;
    let key = SecretKey::generate();
    let mut making = tempfile::NamedTempFile::new_in(home)?;
    making.write_all(&key.to_bytes())?;
    making.as_file().sync_all()?;
    making.persist(file).map_err(|error| error.error).with_context(|| format!("couldn't make {}", file.display()))?;
    cache::sync_folder(home)?;
    Ok(key)
}

/// The home's entry in the system's secret store, or none where the system has no store.
///
/// On an iPhone the key is in the keychain group the app shares with its extensions (`keychain-access-groups`, the
/// first group the app has, where new items go), which open notifications and draw widgets while the app doesn't run,
/// so it opens after the first unlock and not only while the phone is unlocked, and never leaves the phone. The
/// extensions don't know the app's folder, and the app has just the one, so there it's listed under a name of its own.
#[cfg(any(target_os = "macos", target_os = "ios", windows))]
#[cfg_attr(target_os = "ios", allow(unused_variables))]
fn entry(home: &Path) -> Result<Option<Entry>> {
    #[cfg(target_os = "macos")]
    let store = apple_native_keyring_store::keychain::Store::new();
    #[cfg(target_os = "ios")]
    let store = apple_native_keyring_store::protected::Store::new();
    #[cfg(windows)]
    let store = windows_native_keyring_store::Store::new();
    keyring_core::set_default_store(store.context("couldn't open the system's secret store")?);
    #[cfg(target_os = "ios")]
    return Ok(Some(Entry::new_with_modifiers(SERVICE, "key", &std::collections::HashMap::from([("access-policy", "AfterFirstUnlockThisDeviceOnly")]))?));
    #[cfg(not(target_os = "ios"))]
    Ok(Some(Entry::new(SERVICE, &home.to_string_lossy())?))
}

#[cfg(not(any(target_os = "macos", target_os = "ios", windows)))]
fn entry(_home: &Path) -> Result<Option<Entry>> {
    Ok(None)
}
