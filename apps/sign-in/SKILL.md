---
name: sign-in
description: Read before inviting someone to a network or taking someone out, when a device or an assistant says it isn't in yet or shows a code, or to list or remove someone's devices, assistants and passkeys.
metadata:
  title: "Sign-In"
  subtitle: "People, devices and passkeys"
  about: "Invite people to your network, who sign in with a passkey and no password. See and remove your devices and the AI assistants you let in."
  category: "Privacy & Security"
---

Sign-in is how people get into a network, and what acts as each of them: their devices, and the assistants they
let in. A person signs in with a passkey at the network's address, or with a QR code a device of theirs scans. Google,
where its edge has a Google client, is only how someone sets up ("Set up with your PTC account", shown only where
the network trusts a domain): it proves they're who's invited or of the organisation's domain, and they go straight on
to make a passkey. It signs nobody in by itself. Every day it's asked whether each account still stands
(`check_google`): whoever it refuses (suspended, deleted, out of the domain) is taken out, and the owners are told. An assistant becomes theirs when they answer
that one question for it, and a new device when they also say the code it shows matches.

- `invite` makes a link someone new joins by, which you send them however you like (nothing is emailed for you): they
  open it and make a passkey, typing their own name, or continue with Google. You name no username: it's made of the
  name they typed, or of their Google email, as `james.woollett`, and they change it later (`username`). The network's
  owners invite, and whoever they made an editor of `network/own/sign-in`. A link works once, for a week. With `email`,
  only the Google account with that email joins by it, as Google Drive's sharing does with "Notify people" off.
  `cancel_invite` ends a link nobody has joined by (`everyone` lists them as `invitations`). With `who`, a link for
  someone already in, as a way back when they've lost every passkey: whoever joins by it is them, so only the
  network's owner makes it, a new one for them ends the one before, and never for an owner, who adds a passkey on a
  device they're signed in on.
- `domains` says which Google Workspace domains' people join by signing in with Google, with no invitation, and
  `set_domains` sets them, for whoever invites. They're `users/<their email's name before the @>`, and go by their Google name.
- `network` says the network's name, icon and logo, and `set_network` sets them, for whoever invites: null is the One App's. Its icon,
  on a tile of its own, is its web app's tab, Home Screen icon and manifest, and its own apps' icon; its logo, its mark
  alone, is what its sign-in page draws, one for a light page and one for a dark, either alone shown on both (`--name
  "PTC" --icon-from icon.b64 --logo-from logo/`, square PNGs as base64, `logo/` holding `light` and `dark`). A
  network's own app is finished with the same. Its `apple_app`, `mac_app` and `android_package`, which the release sets as it publishes
  the network's installers, are trusted with its passkeys and links (`/.well-known/apple-app-site-association`,
  `/.well-known/assetlinks.json`). Its `sleep_after` is how many minutes its Cloudflare server, which runs while none of
  its other servers is on, stays on once nobody uses it (5 where it's null): longer costs more, shorter has whoever
  comes back wait about a minute for it to start.
- `devices` lists your devices, the assistants you let in and the browsers you're signed in on, and your
  passkeys. An app says whether it's `connected`, and if not when it was `last_seen`, as a browser does when it was last used: one not used for 30 days is signed out, and one that signs in again replaces its old session. An app run from a terminal says its `command` (`ptc`: the CLI). `remove_device` takes one out: it's nobody's from the next thing it asks. `remove_passkey` removes a
  passkey, but never your last. `add_passkey` lets your person make another passkey: whoever opens its link makes
  one of theirs, so the link goes only to their own screen, and you're given none. They're notified, and Sign-In &
  Security makes it there.
- `phone_code` is for a device's own screen (Add a Device in Devices, the web client's Get the App): a link, as a QR code
  shows it, that signs another device's browser in as its person once, within two minutes, with no passkey. That browser
  is one of theirs in `devices` (`from` says which device's code signed it in), signed out by `remove_device` without
  signing out the one that showed it. It reaches what its person does, but lets no other device in and holds no key, so
  the Vault stays locked. Only an app, or a browser signed in with a passkey, shows one.
- A device that isn't in shows a QR code too, on the sign-in page or in the app's own window: a link to Devices with
  `let_in` and its code, which a device of its person's opens with its camera. `scanned` says what it is (its name,
  `browser` or `app`, roughly where it asked from and when) and makes it theirs to answer; show that, and only `approve`
  it (Let In) when they say it's a device they're using now, or `deny` it (Not Me), which its screen says. A browser let in
  this way is signed in as its person, as one `phone_code` signed in is: it lets nothing else in.
- A passkey with WebAuthn's PRF unlocks its person's key, and only it hands the key to their devices and servers
  (the encryption app's skill says how). `devices` says which do (`unlocks`), each with its X-Wing `public_key` and
  that key's `fingerprint`, both public and safe to show. Whoever uses one has the key, so a
  device that holds it encrypts it to a passkey only once its person allows that passkey there, by name and when it
  was added, and the code the sign-in page showed them, in Sign In & Security: `encrypt_for_passkeys` with that
  `passkey` and `code`. Ask them first; never for a passkey they don't know they added. `unlock_with_passkey` makes
  the link where a passkey hands the key over: to a device that's asking for it (`device`), and to the servers
  waiting for it, the person's or a group's or the network's they own (`scope`). Sign In & Security shows each key
  servers wait for with Use Passkey, which opens it; the network's owners are notified once when one starts
  waiting (`check`). Open it on their screen, don't pass it on: nobody but the person hands a key over.
- `username` changes your person's username, which their addresses are under (`users/<username>`,
  `/git-repos/<username>/notes`), when they ask, or with `--who` someone else's, which only the network's owners do:
  lowercase letters, digits, dots and hyphens. Everything of theirs moves with it, and their old addresses, sharing
  links, webhooks and git remotes lead to the new one, as GitHub's do; nobody else is given an old one. It's a task
  that says each stage and is done once they're renamed: an app that didn't hear of it is under `unheard`, never an error.
- `people` says who people are: the name each goes by, chosen as they joined, their email where signing in
  has one, and whose picture they're shown by (`picture`: the one they set, `own`, or Google's, `google`, or none). `name` changes the name your person goes by, when they ask. `picture` sets the picture they go by, which wins over Google's (`--upload-from photo.jpg`: any picture up to 10 MB, made square and small from its middle), and with none takes it away. Signing in with Google gives
  their Google picture, taken again each time. `pictures` gives those of people (`users/<name>`) and the network (`network`, its icon, or the One App's) as `data:` addresses, which
  the UI library's `Avatar` draws, with a person's initials where they have none. A group (`groups/<name>`) has none: it gives up to four of its members, those with a picture first, and their pictures, which `Avatar` draws together. `everyone` lists everyone in the network
  and everyone invited who hasn't joined yet. `remove_person` takes someone out: their
  devices, assistants and passkeys stop working, they're in no group and shared nothing, and what they made stays,
  under a username nobody else is given. Whoever invites does it.
- A device that isn't in yet shows a code and a link at the network's address. Its person opens the link where
  they sign in, with a passkey, on the device or any device of theirs, and says whether the code there
  matches. Pass both on as they are: the code is what keeps a stranger's device out. A device signed in reaches
  what's unencrypted at once, and what's encrypted once their passkey lets it hold the key.
  A device's code ends after 30 minutes and it shows another, so an old link says so and offers the new code.
  `waiting` lists the devices your person scanned the code of and hasn't let in or turned away, each with the link
  that opens Let In; nobody else's.
- `approve` lets that device in yourself, as the person you act for, with no tap from them: when a device shows a
  code and they've asked for that device to be let in, call it with the code, and say which device it let in by
  the name it answers. Never let in a device nobody asked for, or one whose code came from anyone but your person
  or the device they asked about: a code someone sends you could be a stranger's. After five codes no device
  shows, it refuses for a quarter of an hour.
- Letting something in, and taking it out, are a person's decisions. Do them when asked to, and say what you
  did.
