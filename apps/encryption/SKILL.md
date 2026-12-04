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
- An artifact's keys are made from its owner's key, so they first reach servers from something that holds that key:
  a device of the person's whose app is open or that runs `one serve run`, by itself, when a server that acts for them is waiting for the keys
  (`check`, every 10 minutes, and as a call finds no server that opens them), as a password manager shares a new vault
  to your other devices; or their passkey, on the sign-in page: Unlock with Passkey (`sign-in`'s
  `unlock_with_passkey`). A group's or the network's keys come only from an owner's passkey. After that, a server that holds them hands them to
  each server newly on the network's list, encrypted to its key, and takes them from one taken off it (`check`, every
  10 minutes), since being on that list is being one of the network's servers. A device gets its person's key that way too, or from a device of theirs that
  holds it, as they scan its QR code to let it in or to unlock their Vault there (`hand_over`): the code carries the
  new device's key, and the key is encrypted to it on the device that holds it, so nothing between them reads it, as
  Signal's and 1Password's device linking have it. Where the phone's own scanner read the code (or the system opened its link in the app), the key it
  carried is the only one the key is encrypted to, whatever the page, which the network serves, says (`client::scanned`). There the passkey opens its person's key, and with it a group's or the
  network's key that's encrypted to theirs (`wrapped`, one for each of its owners); lets in the device that asked
  (`ask`); and hands the keys of what's encrypted for them to every server that acts for them and is waiting, and
  takes them from one that no longer does, as a new epoch, signed by its owner. The page keeps what it encrypted with
  `store`, which nothing but a holder of the key can fill in. No agent hands a key over, a server only to another of the network's, and a device only to one its person named by scanning its code, or an artifact's keys to the network's servers that act for its person, as their passkey does.
- Every server that acts for whose it is should hold their key for it, since any of them may run its calls, and no
  other should. `key`'s `access` says, for each artifact encrypted for someone, its `epoch`, which servers hold it,
  which are waiting for it (`missing`) and which hold it and no longer act for them (`extra`), and it keeps a
  `one.encryption.access` record in the network's telemetry, `incomplete` while that's so (`check`, every 10 minutes). Sign In & Security shows a row for each key servers are
  waiting for, with Use Passkey, and the network's owners are notified once when a server starts waiting
  (`sign-in`'s `check`, which `check` calls). A job of someone's own that no server can open the key for is refused, not
  failed, and they are notified the same way, once; it runs again once a device of theirs or their passkey hands the key over. A call that no
  server can open says which are waiting.
- A server given the network's keys adds itself (an owner takes one off with `remove_server`):
  one that should hold someone's keys is handed them by another that holds them. Taking it off takes its slot out of
  the artifact at the next `check`, at the same epoch, so what's written after is under a key it held until its
  owner's passkey hands the keys over again, which starts a new one. What it read before, it read.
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
  servers verify a passkey's assertion before they take a key wouldn't stop that, so they don't. A device of yours hands
  what's waiting to the servers the network lists as acting for you without asking you, as a server hands keys to one
  newly listed and as your passkey would: that list is what all three trust. Trust the devices
  you let hold your key as you trust yourself; `tooling/keys.ts` does from one what a passkey does, for a network
  being built.
- When every passkey and device that held the key is gone, its person lets a new device in with their recovery
  key, which a device that holds the key shows them. Without it, or a passkey that unlocks it, nobody is let in
  again. A recovery key is a secret: never ask for one in a chat, and never repeat one.
- An assistant has no passkey, so it hands no key over: its person does, in Sign In & Security or the Vault.

An app keeps something encrypted by requiring this app:

    def requires, do: %{"encryption" => "to keep your notes unreadable"}

    def call("keep", %{"text" => text}, call) do
      encryption = OneCore.Call.app(call, "encryption")
      notes = encryption.encrypted(call, OneCore.Call.make(call, "notes"))
      OneCore.Artifact.write(notes, "note", encryption.secret(call, text))
      "Kept."
    end

- `encrypted(call, artifact)` gives the artifact, encrypted: `OneCore.Artifact` reads and writes it as any
  other, and what reaches the bucket is encrypted. On a server that wasn't chosen, the call ends there and a
  server that was runs it instead, so nothing after `encrypted` runs where the artifact can't be opened. A
  blob's name and size aren't hidden, so name blobs by what says nothing. The names under `keys/` are this
  app's.
- A database is encrypted by giving it the artifact: `database.transaction(%{call | own: notes, folder:
  Path.join(OneCore.Server.home(), OneCore.Artifact.name(notes))}, schema, fun)`. A server that wasn't chosen
  never opens it, so it takes no lease. The server writing it keeps a working copy on its own disk, as it does
  of any database. An app's scheduled jobs are kept in its own artifact's database, which then isn't the one
  to encrypt: keep what's encrypted in an artifact the app makes.
- What a person types that's secret is encrypted on their device, by an input that says so: `%{type: "string",
  format: "secret", unlocked_on: "unlocked_on"}`, where `unlocked_on` names a read-only tool of the app that
  answers `encryption.unlocked_on(call, artifact)`, all of it: the list of servers its owner chose comes with
  their signature, which a device checks before it encrypts to them. The app, `one` and an agent's MCP on a device
  all encrypt it before it's sent, and `encryption.secret(call, input)` opens it on a chosen server. So no hook, log or other
  server reads it. What arrives as it was typed is refused.
- An app answers the hook `encryption.artifacts` with the names of the artifacts it keeps encrypted for whoever it's
  asked for (`[OneCore.Artifact.name(OneCore.Call.make(call, "notes"))]`), so the passkey that first makes someone's
  key hands those to their servers too, before the app has used them.
- `servers(artifact)` lists the servers that hold its keys.
- Never answer with what's encrypted, raise it or log it: a tool's answer goes to agents and into what clients
  keep.
