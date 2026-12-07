---
name: encryption
description: Read before an app keeps something that whoever stores the network's data mustn't read, and when a call says something is encrypted and no server may open it, or that a device doesn't hold someone's key.
metadata:
  title: "Encryption"
  subtitle: "Data only you can read"
  about: "Encrypts what your apps keep, so whoever stores your network's data can't read it. Your Vault is kept this way."
  category: Admin
---

Encryption keeps an artifact's blobs encrypted in the bucket, so whoever runs the bucket can't read them, and nor
can a server that doesn't act for its owner. The Vault keeps its items this way.

Its words:

- **Encrypted artifact**: an artifact whose blobs are encrypted before they're stored, so only holders of its key read
  it. For passwords and the keys that reach devices. Avoid: sealed.

- Someone's key is made the first time their passkey unlocks it, on the network's sign-in page, and kept only
  encrypted: to that passkey, to each device it lets in, and in their recovery key. No server ever holds it. A
  passkey can only do this with WebAuthn's PRF, whose output, which only the device it's used on ever has, derives a
  key the person's key is encrypted to; one without PRF says so in Sign In & Security, and Unlock with Passkey
  offers to make one that has it. Another passkey of theirs unlocks it once a device that holds the key encrypts it
  to that passkey, when its person allows it there (`sign-in`'s `encrypt_for_passkeys`).
- An artifact's keys are made from its owner's key, so only something that holds that key has them: a device of the
  person's, which derives them to open and encrypt what's in the artifact. No server and not the edge ever holds an
  artifact's keys, so a function that reads or writes what's encrypted (a Chrome profile, kept in the Vault) is placed on
  a device (`placement: "device"`), whose `env.BLOBS` opens and encrypts there, as it asks its server for the bytes.
- A device gets its person's key from a device of theirs that holds it, as they scan its QR code to let it in or to
  unlock their Vault there (`hand_over`): the code carries the new device's key, and the key is encrypted to it on the
  device that holds it, so nothing between them reads it, as Signal's and 1Password's device linking have it. Where the
  phone's own scanner read the code (or the system opened its link in the app), the key it carried is the only one the
  key is encrypted to, whatever the page, which the network serves, says (`client::scanned`). Or from their passkey, on
  the network's sign-in page, which opens its person's key, and with it a group's or the network's key that's encrypted
  to theirs (`wrapped`, one for each of its owners), and lets in the device that asked (`ask`). The page keeps what it
  encrypted with `store`, which nothing but a holder of the key can fill in. No agent hands a key over, and a device
  only to one its person named by scanning its code.
- Every key is handed over with HPKE's X-Wing (ML-KEM-768 with X25519), so a copy taken now can't be opened by a
  quantum computer later. A machine publishes an X-Wing key signed by its own (a server in `x_wings`, a device as it
  asks for a key or shows its code), and what's encrypted to it is encrypted to that, checked by its key; one whose
  build hasn't published one is handed nothing until it updates. A passkey's PRF output derives its X-Wing key. What
  was handed over before X-Wing, with X25519, still opens, and is encrypted again with X-Wing in its place as it's
  next used: a passkey's as it's next used on the sign-in page, a device's own as it next opens it, a group's or the
  network's as a passkey next opens it, and the servers' at the next `check`. A notification is still encrypted with
  X25519, which an iPhone's notification extension opens with CryptoKit, whose X-Wing needs iOS 26.
- What that trusts: whoever can use your passkey can open your key, the same as whoever can sign in as you. The PRF
  output and the key it opens stay on the device, in the sign-in page; what's kept, with the passkey, is the key it
  derives and your key encrypted to it, which no server opens. The PRF is asked with a salt of the network's own,
  so a passkey gives each network a different key. The page comes from the network's edge, so whoever can change
  the edge's code could take what a passkey opens there, as they could change the page you sign in on. And a device
  that holds a key unencrypted, as `one` on a computer does, can always hand it on, whatever servers check: making
  a server verifying a passkey's assertion wouldn't stop that. Trust the devices
  you let hold your key as you trust yourself; `tooling/keys.ts` does from one what a passkey does, for a network
  being built.
- When every passkey and device that held the key is gone, its person lets a new device in with their recovery
  key, which a device that holds the key shows them. Without it, or a passkey that unlocks it, nobody is let in
  again. A recovery key is a secret: never ask for one in a chat, and never repeat one.
- An assistant has no passkey, so it hands no key over: its person does, in Sign In & Security or the Vault.

What's kept encrypted is blobs, which a function placed on a device writes and reads, its `env.BLOBS` encrypting and opening
them there: a Vault item's contents (a Chrome profile) are, under the keys of the owner's `made/vault/items`. No server
opens an artifact's keys, so an app's database can't be encrypted (`encrypted` in its `defineApp` is refused when it's opened).

- A blob's name and size aren't hidden, so name blobs by what says nothing. The names under `keys/` are One Core's.
- What a person types that's secret is encrypted on their device, by an input that says so: `{ type: "string",
  format: "secret", unlocked_on: "unlocked_on" }`, where `unlocked_on` names a read-only tool of the app that answers
  what `env.APPS.call("encryption", "unlocked_on", { artifact })` does, all of it: the list of servers its owner chose
  comes with their signature, which a device checks before it encrypts to them. The app, `one` and an agent's MCP on a
  device all encrypt it before it's sent. So no hook, log or other server reads it. What arrives as it was typed is
  refused.
- An app answers the hook `encryption.artifacts` with the names of the artifacts it keeps encrypted for whoever it's
  asked for, so the passkey that first makes someone's key hands those to the edge too, before the app has used them.
- Never answer with what's encrypted, throw it or log it: a tool's answer goes to agents and into what clients keep.
