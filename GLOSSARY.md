# Glossary

An app's own words are defined in that app's `SKILL.md`.

- **the One App**: the product's name, spelled with a lowercase "the" everywhere, even at the start of a sentence or a
  title, as iPhone and eBay keep their first letter: "open the One App", "the PTC App". "One App" alone, "The One App"
  and "one app" are wrong. Only the App Store listing, "One App to rule them all", is a different name.
- **Network**: one user's, one family's or one workplace's whole: its users, its bucket, its servers and its clients. A
  trusted boundary, not a social network. It is an artifact.
- **User**: someone in the network, as relation tuples name them, `users/<username>`. How they sign in is not part of who they are.
- **Username**: the name a user's addresses are under (`users/andre.vantonder`, `/git-repos/andre.vantonder/notes`), as
  GitHub's is: their email's name before the @ unless they choose another, which they or the network's owners change.
  Nobody else is given their old one. People see each other by name and email.
- **Group**: an artifact whose members share other artifacts. Being in one is a relation tuple: the group, `member`, and
  a user or another group.
- **Server**: a network-owned machine that runs the network's apps and answers its clients (a dedicated home/office
  machine or a Cloudflare Container). Servers act for the whole network; there are no per-user or per-group servers
  (personal devices bundle V8 to run their own local functions instead). It is an artifact, holding its key and how to
  reach it, and is a subject.
- **Active server**: the one server of a network that runs its work at a time: its calls, its Actors/databases, its
  scheduled jobs and its iroh relay. The edge names it, with an epoch that goes up each time another becomes it, and
  holds calls (`NETWORK_WAKING`) while it restarts onto an update; a standby takes over if it goes down.
- **Client**: what a user or their agent uses, on a phone, a computer or in a browser, or as the CLI or MCP. It bundles
  V8 to run device-placed functions locally, asks a server for the rest, caches answers, and keeps secrets safe on its
  device.
- **Presigner**: the edge's part that says who a network's servers are and whether a key is one of the network's own.
  Servers hold their network's bucket credentials themselves and send the bucket conditional requests directly.
- **Artifact**: a set of blobs together in the bucket, with who may do what to them. Everything a network keeps is
  built on top of one: files, a database, a git repo. Avoid: space.
- **Actor**: a single-threaded SQLite database and alarm holder (`core/runtime`) owned by one subject (a user, a group
  or the network), leased in the bucket and run by one runtime at a time, following Cloudflare Durable Objects' model.
- **App**: what you deploy and delete; it has zero or more app entrypoints. It's an artifact whose blobs are code,
  and provides any of: app entrypoints, widgets, tools (`query` and `mutation`), Actors, scheduled jobs, events, hooks,
  webhooks and an edge function. Its code comes from a git repo (in the network or an external git URL), built once into
  the network's bucket, and its version is a commit of it. Avoid: plugin, module, install.
- **Owner**: whoever something belongs to: a user, a group or the network, as an artifact's name says. Each owner has
  their own App Library (apps added for them) and Home Screen pages (pinned shortcuts and widgets from their App
  Library). Not the relation `owner`, which says who may share what an owner has.
- **App Store**: the network's full directory of available apps: apps from repos in the network you may see, plus
  external apps added from a git URL (anyone can paste a git URL to build it once into the network cache). Adding an
  app from the App Store puts it into an owner's App Library instantly. It's in the category `app-store`, which a client
  opens itself where there's no launcher yet to open it from.
- **App Library**: the apps added for You, your Groups, or Everyone, grouped by category. Keeps colleagues' apps in a
  large network from burying what you use. An app added from a git URL outside the network runs untrusted, and only
  for whoever's App Library has it, until an owner of the network trusts it.
- **App entrypoint**: an icon an app puts in the launcher (marked with `export const entrypoint = true`), with its name,
  category and page; people just see apps. It's on a Home Screen page or in an App Library, and in code it's an
  `entrypoint`.
- **Background app**: an app with no app entrypoint, such as Gmail: its tools, jobs and events work for other apps and
  agents. It's only in the App Library, under Background Apps, never on a Home Screen page.
- **Account**: a user's account at an outside service (a Gmail address, a WhatsApp number), which they sign an app
  in to so its tools act there as them. It's a word for people: what's kept is an item in their Vault, of a type the
  app registers, which Settings › Accounts lists. An account isn't an app entrypoint, and an app doesn't get one for
  having accounts.
- **Launcher**: the app every client opens first, which draws the rest. A network has exactly one, in the category
  `launcher`, and Home Screen is it.
- **Rail**: on a phone or a tablet, what's above every app, its way back to the Home Screen: a home line on the right
  edge over an app, iOS's home indicator on its side, which a finger pulls in to go home. A computer has none: its Home
  Screen comes up by its global shortcut instead.
- **App window**: on a computer (Mac, Windows, Linux), an app open in a window of its own, which the One App's one
  process draws natively, the app in a sandbox of its own: while one is open, the One App has one icon in the Dock
  or taskbar and one entry in Cmd-Tab or Alt-Tab, with every app's window under it, and on a Mac the menu bar is the
  front window's app's. It asks the network through the One App, which keeps the Home Screen, and each app's shortcut
  (`shortcuts`) opens it. Its title bar names its app, by its icon and name. In code, a native window.
- **Trusted**, **Untrusted**: where an app comes from says which. One from a repo in the network, or that an owner
  added from outside it, is trusted; any other is untrusted. A trusted app runs in a V8 isolate inside the server's
  runtime. An untrusted app runs in its own V8 isolate in a separate OS process under bubblewrap, with no network, no
  machine writes, and access only to bindings its declared `permissions` name. Avoid: sandboxed, sandbox mode.
- **Widget**: what an app shows on a Home Screen page at a glance. The app returns a layout from a fixed list of parts,
  in a phone's own sizes, and each client draws it. So one widget shows in the client, on a phone's own home screen, and
  to an agent as text. A control in one calls a tool.
- **Tool**: a named `query` or `mutation` an app defines, run in V8 on a server or on a device, where its bindings
  are. Apps, agents and scheduled jobs all call the same tools. Avoid: action.
- **Event**: a named signal an app emits (`env.EVENTS.emit`), delivered at least once to subscribers (`onEvent`).
- **Grant**: a signed permission (such as `vault_use`) authorizing a specific call or background job to use a protected
  capability without a live tap on the user's device.
- **Edge**: what of a network is always on and faces the internet, at the network's address: a Cloudflare Worker with
  the presigner, server presence/holding, the updater, the web client's files, the network's front door (its MCP
  endpoint, for its own devices, whoever signed in and a sharing link's holder, and `/llms.txt`), and each app's edge
  function.
- **Edge function**: a part of an app that runs at the network's address, for what comes in over the web: a page people
  sign in on, a call from an outside service. One runs for the whole network, with storage of its own there, and whoever
  sets up the edge puts it there with the edge's other pieces.
- **One Core**: what every app stands on: blobs, Actors/databases, untrusted sandboxing, Vault/encryption, telemetry,
  running apps in V8, and the interface they're written against. Small on purpose, and it works with no apps. Avoid:
  the core.
- **Package**: one piece built separately: the server, a client, or an app.
- **App hook**: a moment an app can be called at (`onHook`), such as a lifecycle event or telemetry export. Each states
  whether an app observes it, mutates it, validates it, or collects it, where one that can't answer is left out. One
  Core offers some, and an app offers its own (`<app>.<hook>`).
- **Soft delete**: what a network does with an artifact someone deletes: it's kept, as it was, so it can be restored
  for 30 days, and then purged, as Rails' and Laravel's soft deletes keep a row. An artifact is **active**, then
  **deleted**, **purging** while it's being deleted for good, and **purged**. Deleting an app deletes what it kept and
  made for whoever it runs for, together. People see it as Recently Deleted, the app's name.
- **Sharing link**: a subject that is whoever holds it, without signing in. Making one writes a relation tuple naming it.
- **Gateway**: sends each request at the network's address where its path says.
- **Relay**: n0's `iroh-relay`, run by the active network server to pass encrypted traffic between servers and clients
  when they can't reach each other directly. It can't read the traffic.
- **Network update**: how a network takes each build published to it, by itself: download, check, restart in place while
  the edge holds calls (`NETWORK_WAKING`). People see it as Software Update. Avoid: rollout, release (for what servers
  do; a release is what's published).
- **Scheduled job**: a tool call made by the clock (`schedule`).
- **Skill**: text for agents on when and how to use an app's tools, which an agent reads when it needs it. An app
  provides one as a file, and One Core has some of its own: building apps, adding them and the UI library.
